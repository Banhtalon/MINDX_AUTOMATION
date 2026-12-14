/**
 * MINDX AUTOMATION BOT - VERIFICATION SUITE FOR v3.9.12 (Demo Sheet AI 503 Recovery)
 * 100% isolated in `os.tmpdir()` (zero mutations to live `data/mindx_bot.db` or `data/running_classes.json`):
 * - [D503-01] `dedupeDemoCandidateFiles`: omits redundant `spck_lms_trim_*.zip` when real `.yyz`/code exists
 *             (including Windows case-insensitive dedupe), and preserves `spck_lms_trim_*.zip` when sole code source.
 * - [D503-02] `estimateImagePartsDecodedBytes` & `selectRecoveryImageParts`: preserves <= 1.5 MB images,
 *             drops > 1.5 MB to text-only when code/link exists, keeps lightest <= 1.5 MB image for visual-only Robotics.
 * - [D503-03] End-to-end Pass 2 recovery + heavy-image text-only fallback simulating `VT-C4K-GI34` (`Võ Hải Nhật Khang`).
 * - [D503-04] Permanent `HTTP 401` guard (strictly 1 call, no Pass 2), double-pass 503 failure zero-secret/PII hygiene,
 *             and structured `skippedStudents` across `NO_PROJECT_EVIDENCE`, `PARSE_ERROR`, `AI_ERROR`.
 * - [D503-05] Stop Bot (`shouldAbort`) immediate abort (< 200ms) during Pass 2 cooldown & Pass 2 call, 0 unhandledRejection.
 * - [D503-06] End-to-end `createAndUploadClassDemoSheetToDrive` with mock Drive/Sheets server + Playwright:
 *             verifies `job_logs` INFO/WARN entries, zero secret leaks, `resolveDefaultDemoSheetUrlForClass` SUCCESS URL intact,
 *             and `aiSkippedStudents` / `aiRecoveredInSecondPassCount` returned in `CreateDemoSheetResult`.
 * - [D503-07] P2-06 regression guards: image-only 2 MiB + Pass-1 503 never calls Gemini with 0 evidence or reports false recovery;
 *             empty `criteria: []` and invalid/mismatched row numbers (Pass 1 & Pass 2) never increment `preScoredCount`/
 *             `recoveredInSecondPassCount`, keep defaults un-overwritten (`isAiScored: false`), and populate `skippedStudents`.
 * - [D503-08] P2-06 video/zero-evidence closure: 0-byte `empty.mp4` only and non-empty local `.mp4` only (0 frames/code/links)
 *             trigger 0 Gemini calls (`NO_PROJECT_EVIDENCE`), never emit fake YouTube count or unlock `CONDITIONAL_VIDEO_OR_LINK`,
 *             never bypass Pass-2 heavy-image guard, while real YouTube URL / parsed code / valid non-zero image score normally.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { chromium, type Browser, type BrowserContext } from "playwright";

const ROOT = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3912-test-"));
const tempConfigDir = path.join(tempRoot, "config");
const tempSpckRoot = path.join(tempRoot, "spck_root");
const tempSubDir = path.join(tempRoot, "temp_submissions");

fs.mkdirSync(path.join(tempConfigDir, "demo-sheet-templates"), { recursive: true });
fs.mkdirSync(tempSpckRoot, { recursive: true });
fs.mkdirSync(tempSubDir, { recursive: true });

// Copy GI.xlsx, CSI.xlsx, PTA.xlsx & default logo read-only into isolated temp config dir
const liveTemplatesDir = path.join(ROOT, "data", "config", "demo-sheet-templates");
for (const tplName of ["GI.xlsx", "CSI.xlsx", "PTA.xlsx"]) {
  const src = path.join(liveTemplatesDir, tplName);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(tempConfigDir, "demo-sheet-templates", tplName));
  }
}
const liveDefaultLogo = path.join(ROOT, "data", "config", "default-spck-thumbnail.png");
if (fs.existsSync(liveDefaultLogo)) {
  fs.copyFileSync(liveDefaultLogo, path.join(tempConfigDir, "default-spck-thumbnail.png"));
}

process.env.MINDX_DB_PATH = path.join(tempRoot, "mindx_v3912_test.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.GEMINI_API_KEY = "AIzaDummyTestKeyV3912_NeverLive";

const BASE_PNG_BYTES = fs.readFileSync(path.join(tempConfigDir, "default-spck-thumbnail.png"));

function makeSizedPngBuffer(targetBytes: number): Buffer {
  if (BASE_PNG_BYTES.length >= targetBytes) {
    return Buffer.from(BASE_PNG_BYTES);
  }
  const pad = Buffer.alloc(targetBytes - BASE_PNG_BYTES.length, 0x41);
  return Buffer.concat([BASE_PNG_BYTES, pad]);
}

function makeYyzBuffer(marker: string): Buffer {
  const zip = new AdmZip();
  zip.addFile(
    "KhangGame.yyp",
    Buffer.from(
      JSON.stringify({
        name: "KhangGame",
        resources: [
          { id: { name: "Obj_player", path: "objects/Obj_player/Obj_player.yy" } },
          { id: { name: "rm_level1", path: "rooms/rm_level1/rm_level1.yy" } },
        ],
      }),
      "utf8"
    )
  );
  zip.addFile(
    "objects/Obj_player/Step_0.gml",
    Buffer.from(
      `// ${marker}\nhspeed = (keyboard_check(vk_right) - keyboard_check(vk_left)) * 4;\nvspeed = (keyboard_check(vk_down) - keyboard_check(vk_up)) * 4;\n`,
      "utf8"
    )
  );
  return zip.toBuffer();
}

async function main() {
  const unhandledRejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  let server: http.Server | null = null;
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;

  const { getDb, spckUploadRepo, studentRepo } = await import("../src/lib/db/sqlite");
  const {
    DEMO_SHEET_HEAVY_IMAGE_FALLBACK_BYTES,
    dedupeDemoCandidateFiles,
    estimateImagePartDecodedBytes,
    estimateImagePartsDecodedBytes,
    extractDemoTemplateRubricStructure,
    generateDemoSheetAiPreScoresForClass,
    selectRecoveryImageParts,
  } = await import("../src/lib/gemini/spck-demo-sheet-scorer");
  const {
    createAndUploadClassDemoSheetToDrive,
    formatDemoSheetSkippedStudentLabel,
    getSavedCourseTemplatePath,
  } = await import("../src/lib/playwright/spck-demo-sheet");
  const {
    CODING_SPCK_COURSE_FOLDER_MAP,
    DEFAULT_SPCK_DRIVE_FOLDER_URL,
  } = await import("../src/lib/playwright/spck-drive-uploader");
  const { resolveDefaultDemoSheetUrlForClass } = await import(
    "../src/lib/local-files/spck-demo-score-reader"
  );

  try {
    // =========================================================================
    // [D503-01] dedupeDemoCandidateFiles
    // =========================================================================
    console.log("\n[D503-01] Kiểm tra dedupeDemoCandidateFiles (khử trùng spck_lms_trim_*.zip)...");
    const dedupeDir = path.join(tempSpckRoot, "dedupe_case");
    fs.mkdirSync(dedupeDir, { recursive: true });
    const yyzPath = path.join(dedupeDir, "spck Khang.yyz");
    const slidePath = path.join(dedupeDir, "slide_demo.pptx");
    const trimZipPath = path.join(tempSubDir, "spck_lms_trim_vo_hai_nhat_khang_1234abcd.zip");
    const missingYyzPath = path.join(dedupeDir, "deleted_old_game.yyz");
    fs.writeFileSync(yyzPath, makeYyzBuffer("ORIG_YYZ_ONLY"));
    fs.writeFileSync(slidePath, "dummy-slide", "utf8");
    fs.writeFileSync(trimZipPath, makeYyzBuffer("TRIM_ZIP_DUPLICATE"));

    // 1a. Real .yyz in folderFiles + trim zip in dbAttachments + exact & case-differing duplicates
    const dedupedExact = dedupeDemoCandidateFiles([yyzPath, slidePath], [yyzPath, trimZipPath]);
    assert.deepEqual(dedupedExact, [yyzPath, slidePath]);
    const dedupedWithYyz = dedupeDemoCandidateFiles(
      [yyzPath, slidePath],
      [yyzPath.toUpperCase(), trimZipPath]
    );
    if (process.platform === "win32") {
      assert.deepEqual(dedupedWithYyz, [yyzPath, slidePath]);
    } else {
      assert.deepEqual(dedupedWithYyz, [yyzPath, slidePath, yyzPath.toUpperCase()]);
    }
    assert.equal(
      dedupedWithYyz.some((p) => /spck_lms_trim_/i.test(p)),
      false,
      "Phải bỏ spck_lms_trim_*.zip khi đã có tệp .yyz gốc trong thư mục!"
    );

    // 1b. Folder only has slide (.pptx) + dbAttachments has trim zip -> MUST keep trim zip
    const dedupedSlideOnly = dedupeDemoCandidateFiles([slidePath], [trimZipPath]);
    assert.deepEqual(dedupedSlideOnly, [slidePath, trimZipPath]);

    // 1c. Folder empty + dbAttachments has deleted .yyz (non-existent) + existing trim zip -> MUST keep trim zip
    const dedupedMissingOrig = dedupeDemoCandidateFiles([], [missingYyzPath, trimZipPath]);
    assert.equal(
      dedupedMissingOrig.includes(trimZipPath),
      true,
      "Phải giữ spck_lms_trim_*.zip khi tệp .yyz trong dbAttachments không còn tồn tại trên đĩa!"
    );

    // 1d. Folder empty + dbAttachments has 0-byte .yyz or local .mp4 + existing trim zip -> MUST keep trim zip
    const zeroYyzPath = path.join(dedupeDir, "empty_broken.yyz");
    const localMp4Path = path.join(dedupeDir, "raw_demo.mp4");
    fs.writeFileSync(zeroYyzPath, Buffer.alloc(0));
    fs.writeFileSync(localMp4Path, Buffer.alloc(1024, 0x11));
    const dedupedZeroYyz = dedupeDemoCandidateFiles([], [zeroYyzPath, trimZipPath]);
    assert.equal(
      dedupedZeroYyz.includes(trimZipPath),
      true,
      "Phải giữ spck_lms_trim_*.zip khi tệp .yyz trong dbAttachments rỗng 0 byte!"
    );
    const dedupedMp4Only = dedupeDemoCandidateFiles([], [localMp4Path, trimZipPath]);
    assert.equal(
      dedupedMp4Only.includes(trimZipPath),
      true,
      "Phải giữ spck_lms_trim_*.zip khi dbAttachments chỉ có tệp video .mp4!"
    );
    console.log("  -> PASS [D503-01].");

    // =========================================================================
    // [D503-02] estimateImagePartsDecodedBytes & selectRecoveryImageParts
    // =========================================================================
    console.log("\n[D503-02] Kiểm tra estimateImagePartsDecodedBytes & selectRecoveryImageParts...");
    const makeImgPart = (bytes: number) => ({
      inlineData: {
        data: Buffer.alloc(bytes, 0x55).toString("base64"),
        mimeType: "image/png",
      },
    });
    const img300k = makeImgPart(300 * 1024);
    const img500k = makeImgPart(500 * 1024);
    const img2m = makeImgPart(2 * 1024 * 1024);

    assert.equal(estimateImagePartDecodedBytes(img300k.inlineData.data), 300 * 1024);
    assert.equal(estimateImagePartsDecodedBytes([img300k, img500k]), 800 * 1024);
    assert.equal(DEMO_SHEET_HEAVY_IMAGE_FALLBACK_BYTES, Math.round(1.5 * 1024 * 1024));

    // 2a. Total <= 1.5 MB -> unchanged
    const lightRes = selectRecoveryImageParts({
      imageParts: [img300k, img500k],
      hasCodeOrLinkEvidence: true,
    });
    assert.equal(lightRes.droppedHeavyImages, false);
    assert.equal(lightRes.parts.length, 2);
    assert.equal(lightRes.hasRemainingEvidence, true);

    // 2b. Total > 1.5 MB + code evidence -> drop all images (text-only)
    const heavyCodeRes = selectRecoveryImageParts({
      imageParts: [img2m, img300k],
      hasCodeOrLinkEvidence: true,
    });
    assert.equal(heavyCodeRes.droppedHeavyImages, true);
    assert.equal(heavyCodeRes.parts.length, 0);
    assert.equal(heavyCodeRes.hasRemainingEvidence, true);

    // 2c. Total > 1.5 MB + NO code evidence (visual-only Robotics) -> keep 1 lightest <= 1.5 MB image
    const heavyVisualRes = selectRecoveryImageParts({
      imageParts: [img2m, img500k, img300k],
      hasCodeOrLinkEvidence: false,
    });
    assert.equal(heavyVisualRes.droppedHeavyImages, true);
    assert.equal(heavyVisualRes.parts.length, 1);
    assert.equal(heavyVisualRes.hasRemainingEvidence, true);
    assert.equal(
      estimateImagePartDecodedBytes(heavyVisualRes.parts[0].inlineData.data),
      300 * 1024
    );

    // 2d. Total > 1.5 MB + NO code evidence + all images > 1.5 MB -> drop to [] with hasRemainingEvidence: false
    const allHeavyVisualRes = selectRecoveryImageParts({
      imageParts: [img2m],
      hasCodeOrLinkEvidence: false,
    });
    assert.equal(allHeavyVisualRes.droppedHeavyImages, true);
    assert.equal(allHeavyVisualRes.parts.length, 0);
    assert.equal(allHeavyVisualRes.hasRemainingEvidence, false);

    // 2e. 0-byte empty image part + NO code evidence -> filtered out with hasRemainingEvidence: false
    const zeroByteImgRes = selectRecoveryImageParts({
      imageParts: [{ inlineData: { data: "", mimeType: "image/png" } }],
      hasCodeOrLinkEvidence: false,
    });
    assert.equal(zeroByteImgRes.parts.length, 0);
    assert.equal(zeroByteImgRes.originalBytes, 0);
    assert.equal(zeroByteImgRes.hasRemainingEvidence, false);
    console.log("  -> PASS [D503-02].");

    // =========================================================================
    // [D503-03] End-to-end Pass 2 recovery + heavy-image text-only fallback (GI34 repro)
    // =========================================================================
    console.log("\n[D503-03] Tái hiện VT-C4K-GI34 (Võ Hải Nhật Khang): Pass 2 chấm bù nhẹ + khử trùng trim zip...");
    const giClassId = "VT-C4K-GI34";
    const giClassDir = path.join(tempSpckRoot, "GI34");
    const lightStuDir = path.join(giClassDir, "Trần Minh Anh");
    const khangDir = path.join(giClassDir, "Võ Hải Nhật Khang");
    fs.mkdirSync(lightStuDir, { recursive: true });
    fs.mkdirSync(khangDir, { recursive: true });

    const lightYyz = path.join(lightStuDir, "game_minh_anh.yyz");
    const lightThumb = path.join(lightStuDir, "thumb_light.png");
    fs.writeFileSync(lightYyz, makeYyzBuffer("MINH_ANH_YYZ"));
    fs.writeFileSync(lightThumb, makeSizedPngBuffer(120 * 1024));

    const khangYyz = path.join(khangDir, "spck Khang.yyz");
    const khangTrimZip = path.join(tempSubDir, "spck_lms_trim_vo_hai_nhat_khang_b9199cc3.zip");
    const khangHeavyThumb = path.join(khangDir, "cover_heavy.png");
    const khangShot = path.join(khangDir, "room1_shot.png");
    fs.writeFileSync(khangYyz, makeYyzBuffer("ORIG_YYZ_MARKER_ALPHA"));
    fs.writeFileSync(khangTrimZip, makeYyzBuffer("TRIM_ZIP_MARKER_OMEGA"));
    fs.writeFileSync(khangHeavyThumb, makeSizedPngBuffer(1_750_000)); // ~1.75 MB (> 1.5 MB, < 4 MB)
    fs.writeFileSync(khangShot, makeSizedPngBuffer(220_000)); // ~220 KB

    const giTabs = [
      {
        studentId: "STU_VT-C4K-GI34_TRAN_MINH_ANH",
        fullName: "Trần Minh Anh",
        tabName: "Trần Minh Anh",
      },
      {
        studentId: "STU_VT-C4K-GI34_VO_HAI_NHAT_KHANG",
        fullName: "Võ Hải Nhật Khang",
        tabName: "Võ Hải Nhật Khang",
      },
    ];
    for (const s of giTabs) {
      studentRepo.upsert({ classId: giClassId, ...s, isActive: 1 });
    }
    spckUploadRepo.upsert({
      classId: giClassId,
      studentId: giTabs[0].studentId,
      localFolderPath: lightStuDir,
      isConfirmedByTeacher: 1,
      projectTitle: "Phiêu lưu rừng xanh",
      thumbnailPath: lightThumb,
      screenshotsJson: JSON.stringify([lightThumb]),
      attachmentsJson: JSON.stringify([lightYyz]),
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      status: "VERIFIED",
    });
    spckUploadRepo.upsert({
      classId: giClassId,
      studentId: giTabs[1].studentId,
      localFolderPath: khangDir,
      isConfirmedByTeacher: 1,
      projectTitle: "Cuộc chiến hành tinh",
      thumbnailPath: khangHeavyThumb,
      screenshotsJson: JSON.stringify([khangShot]),
      attachmentsJson: JSON.stringify([khangTrimZip]),
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      status: "VERIFIED",
    });

    const giTplPath = getSavedCourseTemplatePath(giClassId)!;
    assert.ok(giTplPath && fs.existsSync(giTplPath), "GI.xlsx template must exist");
    const giTplBuf = fs.readFileSync(giTplPath);

    const khangCallImageCounts: number[] = [];
    const capturedGiPrompts: Array<{ token: string; prompt: string }> = [];
    const origWarnMute = console.warn;
    console.warn = () => {};
    let giAiRes: Awaited<ReturnType<typeof generateDemoSheetAiPreScoresForClass>>;
    try {
      giAiRes = await generateDemoSheetAiPreScoresForClass({
        classId: giClassId,
        studentTabs: giTabs,
        templateBuffer: giTplBuf,
        localClassFolderPath: giClassDir,
        _testRetryOptions: {
          maxRetries: 1,
          recoveryMaxRetries: 1,
          baseDelayMs: 5,
          maxDelayMs: 10,
          interStudentDelayMs: 0,
          recoveryCooldownMs: 5,
        },
        _testAiScorerOverride: async ({
          anonymousToken,
          promptText,
          imagePartsCount,
          scorableCriteria,
        }) => {
          capturedGiPrompts.push({ token: anonymousToken, prompt: promptText });
          if (anonymousToken === "STUDENT_02") {
            khangCallImageCounts.push(imagePartsCount);
            if (imagePartsCount > 0) {
              throw new Error(
                "[503 ] This model is currently experiencing high demand. Please try again later."
              );
            }
          }
          return {
            criteria: scorableCriteria.slice(0, 2).map((c) => ({
              rowNumber: c.rowNumber,
              rating: "Hoàn thành",
              evidenceNote: "Obj_player dùng hspeed/vspeed rõ ràng trong Step_0.gml.",
            })),
            bgkQuestions: [
              "Hỏi: Khi nhấn đồng thời mũi tên trái và phải trong Step_0.gml, hspeed bằng bao nhiêu? -> Gợi ý đáp án mong đợi: Bằng 0 nên nhân vật đứng yên.",
            ],
          };
        },
      });
    } finally {
      console.warn = origWarnMute;
    }

    assert.ok(capturedGiPrompts.length >= 2);
    for (const entry of capturedGiPrompts) {
      assert.equal(
        /Nhật Khang|Võ Hải|Minh Anh|Trần Minh/i.test(entry.prompt),
        false,
        `PII leaked in prompt for ${entry.token}`
      );
    }
    const khangPrompts = capturedGiPrompts.filter((e) => e.token === "STUDENT_02");
    assert.ok(khangPrompts.length === 3, `Expected 3 calls for STUDENT_02, got ${khangPrompts.length}`);
    assert.ok(
      khangPrompts[0].prompt.includes("ORIG_YYZ_MARKER_ALPHA"),
      "Phải đọc được tệp .yyz gốc của Khang"
    );
    assert.equal(
      khangPrompts[0].prompt.includes("TRIM_ZIP_MARKER_OMEGA"),
      false,
      "Không được đọc trùng tệp spck_lms_trim_*.zip khi đã có .yyz gốc!"
    );
    assert.equal(
      /spck_lms_trim_/i.test(khangPrompts[0].prompt),
      false,
      "Prompt không được chứa đường dẫn tệp spck_lms_trim_*.zip thừa!"
    );

    assert.equal(giAiRes.preScoredCount, 2, "Phải chấm đủ 2/2 HV sau Lượt 2 chấm bù nhẹ!");
    assert.equal(giAiRes.skippedCount, 0);
    assert.equal(giAiRes.recoveredInSecondPassCount, 1);
    assert.equal(giAiRes.textOnlyFallbackCount, 1);
    assert.deepEqual(giAiRes.skippedStudents, []);
    // Pass 1: 2 calls with 2 images (1 initial + 1 retry), Pass 2: 1 call with 0 images (text-only)
    assert.deepEqual(khangCallImageCounts, [2, 2, 0]);
    assert.equal(giAiRes.byTabName["Võ Hải Nhật Khang"].bgkQuestions.length, 1);
    console.log("  -> PASS [D503-03].");

    // =========================================================================
    // [D503-04] Permanent HTTP 401 guard + Double-pass 503 zero-secret hygiene + 3 skip reasons
    // =========================================================================
    console.log("\n[D503-04] Kiểm tra HTTP 401 fail-fast (1 lần gọi), 503 trượt 2 lượt sạch bí mật & đủ 3 lý do bỏ qua...");
    const mixClassId = "VT-C4K-GI99";
    const mixDir = path.join(tempSpckRoot, "GI99");
    const s1Dir = path.join(mixDir, "HV Một");
    const s2Dir = path.join(mixDir, "HV Hai");
    const s3Dir = path.join(mixDir, "HV Ba Rỗng");
    const s4Dir = path.join(mixDir, "HV Bốn Lỗi File");
    for (const d of [s1Dir, s2Dir, s3Dir, s4Dir]) fs.mkdirSync(d, { recursive: true });

    fs.writeFileSync(path.join(s1Dir, "game1.yyz"), makeYyzBuffer("S1_CODE"));
    fs.writeFileSync(path.join(s2Dir, "game2.yyz"), makeYyzBuffer("S2_CODE"));
    fs.writeFileSync(path.join(s4Dir, "corrupt.sb3"), Buffer.from("NOT_A_VALID_ZIP_FILE"));

    const mixTabs = [
      { studentId: "MIX_S1", fullName: "Nguyễn Văn Một", tabName: "Nguyễn Văn Một" },
      { studentId: "MIX_S2", fullName: "Lê Thị Hai", tabName: "Lê Thị Hai" },
      { studentId: "MIX_S3", fullName: "Phạm Quốc Ba", tabName: "Phạm Quốc Ba" },
      { studentId: "MIX_S4", fullName: "Trần Gia Bốn", tabName: "Trần Gia Bốn" },
    ];
    for (const s of mixTabs) {
      studentRepo.upsert({ classId: mixClassId, ...s, isActive: 1 });
    }
    spckUploadRepo.upsert({
      classId: mixClassId,
      studentId: "MIX_S1",
      localFolderPath: s1Dir,
      isConfirmedByTeacher: 1,
      attachmentsJson: JSON.stringify([path.join(s1Dir, "game1.yyz")]),
      status: "DRAFT",
    });
    spckUploadRepo.upsert({
      classId: mixClassId,
      studentId: "MIX_S2",
      localFolderPath: s2Dir,
      isConfirmedByTeacher: 1,
      attachmentsJson: JSON.stringify([path.join(s2Dir, "game2.yyz")]),
      status: "DRAFT",
    });
    spckUploadRepo.upsert({
      classId: mixClassId,
      studentId: "MIX_S3",
      localFolderPath: s3Dir,
      isConfirmedByTeacher: 1,
      status: "DRAFT",
    });
    spckUploadRepo.upsert({
      classId: mixClassId,
      studentId: "MIX_S4",
      localFolderPath: s4Dir,
      isConfirmedByTeacher: 1,
      attachmentsJson: JSON.stringify([path.join(s4Dir, "corrupt.sb3")]),
      status: "DRAFT",
    });

    const mixCallsByToken = new Map<string, number>();
    const capturedWarns: string[] = [];
    const origWarn4 = console.warn;
    console.warn = (...args: unknown[]) => {
      capturedWarns.push(args.map((a) => String(a)).join(" "));
    };
    let mixRes: Awaited<ReturnType<typeof generateDemoSheetAiPreScoresForClass>>;
    try {
      mixRes = await generateDemoSheetAiPreScoresForClass({
        classId: mixClassId,
        studentTabs: mixTabs,
        templateBuffer: giTplBuf,
        localClassFolderPath: mixDir,
        _testRetryOptions: {
          maxRetries: 1,
          recoveryMaxRetries: 1,
          baseDelayMs: 5,
          maxDelayMs: 10,
          interStudentDelayMs: 0,
          recoveryCooldownMs: 0,
        },
        _testAiScorerOverride: async ({ anonymousToken }) => {
          mixCallsByToken.set(anonymousToken, (mixCallsByToken.get(anonymousToken) || 0) + 1);
          if (anonymousToken === "STUDENT_01") {
            const err: any = new Error("Unauthorized SECRET_API_KEY_401_CANARY");
            err.status = 401;
            throw err;
          }
          throw new Error(
            "[503 ] experiencing high demand SECRET_CANARY_DO_NOT_LEAK"
          );
        },
      });
    } finally {
      console.warn = origWarn4;
    }

    assert.equal(mixCallsByToken.get("STUDENT_01"), 1, "HTTP 401 chỉ được gọi đúng 1 lần (không Lượt 2)!");
    assert.equal(mixCallsByToken.get("STUDENT_02"), 4, "503 phải chạy Lượt 1 (1+1) + Lượt 2 (1+1) = 4 lần!");
    assert.equal(mixRes.preScoredCount, 0);
    assert.equal(mixRes.skippedCount, 4);
    assert.equal(mixRes.skipReasons.aiErrorCount, 2);
    assert.equal(mixRes.skipReasons.noEvidenceCount, 1);
    assert.equal(mixRes.skipReasons.parseErrorCount, 1);

    const byStuId = new Map(mixRes.skippedStudents.map((s) => [s.studentId, s]));
    assert.equal(byStuId.get("MIX_S1")?.reason, "AI_ERROR");
    assert.equal(byStuId.get("MIX_S1")?.errorSummary, "HTTP 401 (auth_error)");
    assert.equal(byStuId.get("MIX_S2")?.reason, "AI_ERROR");
    assert.equal(byStuId.get("MIX_S2")?.errorSummary, "HTTP 503 (high_demand)");
    assert.equal(byStuId.get("MIX_S3")?.reason, "NO_PROJECT_EVIDENCE");
    assert.equal(byStuId.get("MIX_S4")?.reason, "PARSE_ERROR");

    const allWarnText = capturedWarns.join("\n");
    const serializedSkip = JSON.stringify(mixRes.skippedStudents);
    const serializedTabs = JSON.stringify(mixRes.byTabName);
    for (const canary of ["SECRET_CANARY_DO_NOT_LEAK", "SECRET_API_KEY_401_CANARY"]) {
      assert.equal(allWarnText.includes(canary), false, `console.warn rò rỉ ${canary}`);
      assert.equal(serializedSkip.includes(canary), false, `skippedStudents rò rỉ ${canary}`);
      assert.equal(serializedTabs.includes(canary), false, `byTabName rò rỉ ${canary}`);
    }
    assert.equal(/Nguyễn Văn Một|Lê Thị Hai/i.test(allWarnText), false, "console.warn không được lộ tên học viên!");
    assert.equal(
      formatDemoSheetSkippedStudentLabel(byStuId.get("MIX_S2")!),
      "Lê Thị Hai (HTTP 503 (high_demand))"
    );
    console.log("  -> PASS [D503-04].");

    // =========================================================================
    // [D503-05] Stop Bot abort during Pass 2 cooldown & Pass 2 in-flight call
    // =========================================================================
    console.log("\n[D503-05] Kiểm tra Stop Bot cắt ngang tức thì (< 200ms) ở Pass 2 cooldown & Pass 2 call...");
    // 5a. Abort during Pass 2 cooldown
    let abortCooldown = false;
    let abortTriggeredAt5a = 0;
    let calls5a = 0;
    const origWarn5 = console.warn;
    console.warn = () => {};
    try {
      const start5a = Date.now();
      await assert.rejects(
        () =>
          generateDemoSheetAiPreScoresForClass({
            classId: giClassId,
            studentTabs: [giTabs[1]],
            templateBuffer: giTplBuf,
            localClassFolderPath: giClassDir,
            _testRetryOptions: {
              maxRetries: 0,
              recoveryCooldownMs: 2500,
              shouldAbort: () => abortCooldown,
            },
            _testAiScorerOverride: async () => {
              calls5a += 1;
              setTimeout(() => {
                abortTriggeredAt5a = Date.now();
                abortCooldown = true;
              }, 25);
              throw new Error("[503 ] experiencing high demand");
            },
          }),
        /Dừng khẩn cấp|Stop Bot/i
      );
      const finishedAt5a = Date.now();
      const elapsed5a = finishedAt5a - start5a;
      assert.equal(calls5a, 1);
      assert.ok(abortTriggeredAt5a > 0, "Stop Bot cooldown trigger must have fired");
      const abortCutOff5a = finishedAt5a - abortTriggeredAt5a;
      assert.ok(
        abortCutOff5a < 200,
        `Stop Bot cooldown cut-off quá chậm sau khi kích hoạt: ${abortCutOff5a}ms`
      );
      assert.ok(
        elapsed5a < 1500,
        `Stop Bot cooldown abort tổng thời gian quá chậm (phải cắt trước cooldown 2500ms): ${elapsed5a}ms`
      );

      // 5b. Abort during Pass 2 in-flight AI call
      let abortPass2Call = false;
      let abortTriggeredAt5b = 0;
      let calls5b = 0;
      const start5b = Date.now();
      await assert.rejects(
        () =>
          generateDemoSheetAiPreScoresForClass({
            classId: giClassId,
            studentTabs: [giTabs[1]],
            templateBuffer: giTplBuf,
            localClassFolderPath: giClassDir,
            _testRetryOptions: {
              maxRetries: 0,
              recoveryMaxRetries: 0,
              recoveryCooldownMs: 0,
              shouldAbort: () => abortPass2Call,
            },
            _testAiScorerOverride: async () => {
              calls5b += 1;
              if (calls5b === 1) {
                throw new Error("[503 ] experiencing high demand");
              }
              setTimeout(() => {
                abortTriggeredAt5b = Date.now();
                abortPass2Call = true;
              }, 25);
              await new Promise((r) => setTimeout(r, 1500));
              return { criteria: [], bgkQuestions: [] };
            },
          }),
        /Dừng khẩn cấp|Stop Bot/i
      );
      const finishedAt5b = Date.now();
      const elapsed5b = finishedAt5b - start5b;
      assert.equal(calls5b, 2);
      assert.ok(abortTriggeredAt5b > 0, "Stop Bot in-flight Pass 2 trigger must have fired");
      const abortCutOff5b = finishedAt5b - abortTriggeredAt5b;
      assert.ok(
        abortCutOff5b < 200,
        `Stop Bot in-flight Pass 2 cut-off quá chậm sau khi kích hoạt: ${abortCutOff5b}ms`
      );
      assert.ok(
        elapsed5b < 1000,
        `Stop Bot in-flight Pass 2 tổng thời gian quá chậm (phải cắt trước sleep 1500ms): ${elapsed5b}ms`
      );
    } finally {
      console.warn = origWarn5;
    }
    console.log("  -> PASS [D503-05].");

    // =========================================================================
    // [D503-06] End-to-end createAndUploadClassDemoSheetToDrive Live Log + URL Lookup
    // =========================================================================
    console.log("\n[D503-06] Kiểm tra end-to-end createAndUploadClassDemoSheetToDrive (Live Log INFO/WARN + giữ sạch SUCCESS URL)...");
    interface MockItem {
      id: string;
      parentId: string;
      name: string;
      isFolder: boolean;
      mimeType: string;
      tabs: string[];
      trashed?: boolean;
    }
    const items = new Map<string, MockItem>();
    let seq = 1;
    const nextId = (p: string) => `${p}_1234567890123456_${seq++}`;
    const extractTabs = (buf: Buffer): string[] => {
      const wb = new AdmZip(buf).readAsText("xl/workbook.xml");
      return Array.from(wb.matchAll(/<sheet\b[^>]*?\bname="([^"]+)"/gi)).map((m) => m[1]);
    };

    let baseUrl = "";
    server = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "POST" && u.pathname === "/api/create-sheet") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const { parentId } = JSON.parse(body);
          const id = nextId("GSHEET");
          items.set(id, {
            id,
            parentId,
            name: "Bảng tính không có tiêu đề",
            isFolder: false,
            mimeType: "application/vnd.google-apps.spreadsheet",
            tabs: ["Trang tính1"],
          });
          res.end(JSON.stringify({ id, editUrl: `${baseUrl}/spreadsheets/d/${id}/edit` }));
        });
        return;
      }
      if (req.method === "POST" && u.pathname === "/api/import-replace") {
        const sheetId = u.searchParams.get("sheetId") || "";
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const buf = Buffer.concat(chunks);
          const it = items.get(sheetId);
          if (it) it.tabs = extractTabs(buf);
          res.end(JSON.stringify({ tabs: it?.tabs || [] }));
        });
        return;
      }
      if (req.method === "POST" && u.pathname === "/api/rename") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const { sheetId, title } = JSON.parse(body);
          const it = items.get(sheetId);
          if (it) it.name = title;
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      if (req.method === "POST" && u.pathname === "/api/trash") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const { id } = JSON.parse(body);
          const it = items.get(id);
          if (it) it.trashed = true;
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      if (req.method === "GET" && u.pathname === "/picker-frame") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!DOCTYPE html><html><body>
          <div role="tab" id="tab-upload">Tải lên</div>
          <input type="file" id="picker-file" />
          <script>
            document.getElementById('picker-file').addEventListener('change', async (e) => {
              const f = e.target.files[0];
              if (!f) return;
              const buf = await f.arrayBuffer();
              window.parent.postMessage({ type: 'UPLOADED', bytes: Array.from(new Uint8Array(buf)) }, '*');
            });
          </script>
        </body></html>`);
        return;
      }
      const editMatch = u.pathname.match(/^\/spreadsheets\/d\/([^/]+)\/edit$/);
      if (req.method === "GET" && editMatch) {
        const sheetId = editMatch[1];
        const it = items.get(sheetId);
        if (!it) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!DOCTYPE html><html><body>
          <div id="docs-title-widget"><input class="docs-title-input" value="${it.name}" /></div>
          <span id="docs-save-indicator-badge" aria-label="Đã lưu vào Drive">Đã lưu vào Drive</span>
          <div id="docs-file-menu">Tệp</div>
          <div id="file-menu" style="display:none;">
            <div class="goog-menuitem" role="menuitem" id="mi-import">Nhập</div>
          </div>
          <div id="picker-host"></div>
          <div id="import-dlg" role="dialog" style="display:none;">
            <div>Vị trí nhập</div>
            <select><option value="new">Tạo mới</option><option value="replace">Thay thế bảng tính</option></select>
            <button type="button" name="import-data" id="btn-import">Nhập dữ liệu</button>
          </div>
          <div id="tabs">${it.tabs.map((t) => `<span class="docs-sheet-tab-name">${t}</span>`).join("")}</div>
          <script>
            const sheetId = ${JSON.stringify(sheetId)};
            let uploaded = null;
            const titleEl = document.querySelector('.docs-title-input');
            titleEl.addEventListener('keydown', async (e) => {
              if (e.key === 'Enter') {
                await fetch('/api/rename', { method: 'POST', body: JSON.stringify({ sheetId, title: titleEl.value }) });
              }
            });
            document.getElementById('docs-file-menu').onclick = () => {
              document.getElementById('file-menu').style.display = 'block';
            };
            document.getElementById('mi-import').onclick = () => {
              document.getElementById('file-menu').style.display = 'none';
              document.getElementById('picker-host').innerHTML = '<iframe src="/picker-frame"></iframe>';
            };
            window.addEventListener('message', (ev) => {
              if (ev.data?.type === 'UPLOADED') {
                uploaded = new Uint8Array(ev.data.bytes);
                document.getElementById('import-dlg').style.display = 'block';
              }
            });
            document.getElementById('btn-import').onclick = async () => {
              const r = await fetch('/api/import-replace?sheetId=' + sheetId, { method: 'POST', body: uploaded });
              const d = await r.json();
              document.getElementById('import-dlg').style.display = 'none';
              document.getElementById('tabs').innerHTML = d.tabs.map(t => '<span class="docs-sheet-tab-name">' + t + '</span>').join('');
            };
          </script>
        </body></html>`);
        return;
      }
      const folderMatch = u.pathname.match(/^\/drive\/folders\/([^/]+)$/);
      if (req.method === "GET" && folderMatch) {
        const folderId = folderMatch[1];
        const children = Array.from(items.values()).filter(
          (i) => i.parentId === folderId && !i.trashed
        );
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!DOCTYPE html><html><body>
          <button guidedhelpid="new_menu_button" aria-label="Mới" id="btn-new">+ Mới</button>
          <div id="new-menu" role="menu" style="display:none;">
            <div role="menuitem" id="mi-gs" style="width:200px;height:28px;">Google Trang tính</div>
          </div>
          <div id="dlg-shared" role="dialog" style="display:none;">
            <button type="button" id="btn-shared">Tạo và chia sẻ</button>
          </div>
          <main role="main">
            ${children
              .map((c) => {
                const t = c.isFolder
                  ? "folder"
                  : c.mimeType === "application/vnd.google-apps.spreadsheet"
                  ? "spreadsheet"
                  : "file";
                return `<div data-target="doc" data-id="${c.id}" data-type="${t}" data-mime-type="${c.mimeType}"><div data-id="${c.id}">${c.name}</div></div>`;
              })
              .join("")}
          </main>
          <script>
            const folderId = ${JSON.stringify(folderId)};
            document.getElementById('btn-new').onclick = () => {
              document.getElementById('new-menu').style.display = 'block';
            };
            document.getElementById('mi-gs').onclick = () => {
              document.getElementById('new-menu').style.display = 'none';
              document.getElementById('dlg-shared').style.display = 'block';
            };
            document.getElementById('btn-shared').onclick = async () => {
              document.getElementById('dlg-shared').style.display = 'none';
              const r = await fetch('/api/create-sheet', { method: 'POST', body: JSON.stringify({ parentId: folderId }) });
              window.open((await r.json()).editUrl, '_blank');
            };
          </script>
        </body></html>`);
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    browser = await chromium.launch({ headless: true });
    context = await browser.newContext();
    const page = await context.newPage();

    const giCourseFolderId = CODING_SPCK_COURSE_FOLDER_MAP.GI;
    const giClassFolderId = nextId("CLASSFOLDER");
    items.set(giClassFolderId, {
      id: giClassFolderId,
      parentId: giCourseFolderId,
      name: giClassId,
      isFolder: true,
      mimeType: "application/vnd.google-apps.folder",
      tabs: [],
    });

    // Note: studentTabs order from buildStudentTabsForClass is sorted by Vietnamese locale:
    // "Trần Minh Anh" (STUDENT_01) -> fails 503 permanently with secret canary
    // "Võ Hải Nhật Khang" (STUDENT_02) -> fails Pass 1 (2 heavy images), recovers Pass 2 (0 images)
    const origWarn6 = console.warn;
    console.warn = () => {};
    let demoSheetResult: Awaited<ReturnType<typeof createAndUploadClassDemoSheetToDrive>>;
    try {
      demoSheetResult = await createAndUploadClassDemoSheetToDrive({
        classId: giClassId,
        driveFolderUrl: DEFAULT_SPCK_DRIVE_FOLDER_URL,
        localClassFolderPath: giClassDir,
        enableAiPreScore: true,
        _testRetryOptions: {
          maxRetries: 1,
          recoveryMaxRetries: 1,
          baseDelayMs: 5,
          maxDelayMs: 10,
          interStudentDelayMs: 0,
          recoveryCooldownMs: 0,
        },
        _testAiScorerOverride: async ({ anonymousToken, imagePartsCount, scorableCriteria }) => {
          if (anonymousToken === "STUDENT_01") {
            throw new Error(
              "[503 ] experiencing high demand LIVE_LOG_SECRET_CANARY_888"
            );
          }
          if (anonymousToken === "STUDENT_02" && imagePartsCount > 0) {
            throw new Error("[503 ] experiencing high demand");
          }
          return {
            criteria: scorableCriteria.slice(0, 1).map((c) => ({
              rowNumber: c.rowNumber,
              rating: "Tốt",
              evidenceNote: "Code Step_0.gml chạy ổn định.",
            })),
            bgkQuestions: ["Hỏi: Luồng điều khiển? -> Gợi ý đáp án mong đợi: hspeed/vspeed."],
          };
        },
        _testHarness: { page, driveBaseUrl: baseUrl, sheetsBaseUrl: baseUrl },
      });
    } finally {
      console.warn = origWarn6;
    }

    assert.equal(demoSheetResult.aiPreScoredCount, 1);
    assert.equal(demoSheetResult.aiSkippedCount, 1);
    assert.equal(demoSheetResult.aiRecoveredInSecondPassCount, 1);
    assert.equal(demoSheetResult.aiSkippedStudents?.length, 1);
    assert.equal(demoSheetResult.aiSkippedStudents?.[0]?.fullName, "Trần Minh Anh");
    assert.equal(demoSheetResult.aiSkippedStudents?.[0]?.errorSummary, "HTTP 503 (high_demand)");

    const logs = getDb()
      .prepare(
        `SELECT level, message, detailsJson FROM job_logs WHERE classId = ? AND jobType = 'SPCK_DEMO_SHEET' ORDER BY id ASC`
      )
      .all(giClassId) as Array<{ level: string; message: string; detailsJson?: string | null }>;

    const infoLog = logs.find((l) => l.level === "INFO" && /chấm bù thành công lượt 2/i.test(l.message));
    const warnLog = logs.find((l) => l.level === "WARN" && /bỏ qua 1\/2 HV/i.test(l.message));
    const successLog = logs.find((l) => l.level === "SUCCESS");

    assert.ok(infoLog, `Thiếu log INFO chấm bù lượt 2 trong job_logs: ${JSON.stringify(logs)}`);
    assert.ok(
      infoLog.message.includes("ảnh > 1,5 MB"),
      `Log INFO phải ghi rõ đã hạ chế độ nhẹ do ảnh > 1,5 MB: ${infoLog.message}`
    );
    assert.ok(warnLog, `Thiếu log WARN học viên bị bỏ qua trong job_logs: ${JSON.stringify(logs)}`);
    assert.ok(
      warnLog.message.includes("Trần Minh Anh") && warnLog.message.includes("HTTP 503 (high_demand)"),
      `Log WARN phải ghi rõ tên HV & lỗi an toàn: ${warnLog.message}`
    );
    assert.equal(
      JSON.stringify(logs).includes("LIVE_LOG_SECRET_CANARY_888"),
      false,
      "job_logs tuyệt đối không được rò rỉ chuỗi bí mật raw exception!"
    );
    assert.ok(successLog, "Thiếu log SUCCESS sau khi tạo Sheet");
    assert.ok(
      successLog.message.includes("Trần Minh Anh (HTTP 503 (high_demand))"),
      `Log SUCCESS nên ghi gọn danh sách bỏ qua: ${successLog.message}`
    );

    const resolvedUrl = resolveDefaultDemoSheetUrlForClass(giClassId);
    assert.equal(
      resolvedUrl,
      demoSheetResult.googleSheetUrl,
      `resolveDefaultDemoSheetUrlForClass bị lệch: ${resolvedUrl} !== ${demoSheetResult.googleSheetUrl}`
    );

    await new Promise((r) => setTimeout(r, 150));
    assert.equal(unhandledRejections.length, 0, "Không được phát sinh unhandledRejection!");
    console.log("  -> PASS [D503-06].");

    // =========================================================================
    // [D503-07] P2-06 Regression: Zero-Evidence Pass-2 Guard & Valid Criteria Gate
    // =========================================================================
    console.log(
      "\n[D503-07] Kiểm tra P2-06: chặn gọi AI rỗng bằng chứng (ảnh đơn 2 MiB + 503) & cổng tiêu chí AI hợp lệ (Pass 1 & Pass 2)..."
    );
    const p206ClassId = "VT-C4K-GI88";
    const p206Dir = path.join(tempSpckRoot, "GI88_P206");
    const imgOnlyDir = path.join(p206Dir, "Nguyễn Ảnh Nặng");
    const imgMixedDir = path.join(p206Dir, "Lê Ảnh Kèm Nhẹ");
    const codeCritDir = path.join(p206Dir, "Trần Mã Nguồn");
    for (const d of [imgOnlyDir, imgMixedDir, codeCritDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const solo2MbImg = path.join(imgOnlyDir, "robot_model_2mb.png");
    fs.writeFileSync(solo2MbImg, makeSizedPngBuffer(2 * 1024 * 1024));

    const mixed2MbImg = path.join(imgMixedDir, "robot_heavy_2mb.png");
    const mixedLightImg = path.join(imgMixedDir, "robot_light_250k.png");
    fs.writeFileSync(mixed2MbImg, makeSizedPngBuffer(2 * 1024 * 1024));
    fs.writeFileSync(mixedLightImg, makeSizedPngBuffer(250 * 1024));

    const codeYyz = path.join(codeCritDir, "game_valid.yyz");
    fs.writeFileSync(codeYyz, makeYyzBuffer("P206_VALID_CODE"));

    const imgOnlyTab = {
      studentId: "P206_IMG_ONLY",
      fullName: "Nguyễn Ảnh Nặng",
      tabName: "Nguyễn Ảnh Nặng",
    };
    const imgMixedTab = {
      studentId: "P206_IMG_MIXED",
      fullName: "Lê Ảnh Kèm Nhẹ",
      tabName: "Lê Ảnh Kèm Nhẹ",
    };
    const codeCritTab = {
      studentId: "P206_CODE_CRIT",
      fullName: "Trần Mã Nguồn",
      tabName: "Trần Mã Nguồn",
    };
    for (const s of [imgOnlyTab, imgMixedTab, codeCritTab]) {
      studentRepo.upsert({ classId: p206ClassId, ...s, isActive: 1 });
    }
    spckUploadRepo.upsert({
      classId: p206ClassId,
      studentId: imgOnlyTab.studentId,
      localFolderPath: imgOnlyDir,
      isConfirmedByTeacher: 1,
      projectTitle: "Robot Tự Hành",
      thumbnailPath: solo2MbImg,
      screenshotsJson: JSON.stringify([solo2MbImg]),
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      status: "DRAFT",
    });
    spckUploadRepo.upsert({
      classId: p206ClassId,
      studentId: imgMixedTab.studentId,
      localFolderPath: imgMixedDir,
      isConfirmedByTeacher: 1,
      projectTitle: "Robot Hai Ảnh",
      thumbnailPath: mixed2MbImg,
      screenshotsJson: JSON.stringify([mixedLightImg]),
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      status: "DRAFT",
    });
    spckUploadRepo.upsert({
      classId: p206ClassId,
      studentId: codeCritTab.studentId,
      localFolderPath: codeCritDir,
      isConfirmedByTeacher: 1,
      projectTitle: "Game Tiêu Chí",
      attachmentsJson: JSON.stringify([codeYyz]),
      screenshotsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      status: "DRAFT",
    });

    const giRubricStruct = extractDemoTemplateRubricStructure(giTplBuf);
    const liveJudgeRow = giRubricStruct.criteriaRows.find(
      (r) => r.scorability === "LIVE_JUDGE_ONLY"
    );
    assert.ok(liveJudgeRow, "GI template must have a LIVE_JUDGE_ONLY row");

    const origWarn7 = console.warn;
    const warns7: string[] = [];
    console.warn = (...args: unknown[]) => {
      warns7.push(args.map((a) => String(a)).join(" "));
    };
    try {
      // 7a. Image-only student with a single 2 MiB image + Pass-1 503:
      //     Pass 2 MUST NOT call Gemini with 0 evidence; cleanly hand off in skippedStudents without false recovery.
      const imgOnlyCalls: number[] = [];
      const res7a = await generateDemoSheetAiPreScoresForClass({
        classId: p206ClassId,
        studentTabs: [imgOnlyTab],
        templateBuffer: giTplBuf,
        localClassFolderPath: p206Dir,
        _testRetryOptions: {
          maxRetries: 1,
          recoveryMaxRetries: 1,
          baseDelayMs: 5,
          maxDelayMs: 10,
          interStudentDelayMs: 0,
          recoveryCooldownMs: 0,
        },
        _testAiScorerOverride: async ({ imagePartsCount }) => {
          imgOnlyCalls.push(imagePartsCount);
          if (imagePartsCount > 0) {
            throw new Error(
              "[503 ] experiencing high demand SECRET_CANARY_IMG_ONLY_503"
            );
          }
          // Even if called blindly with 0 images, return empty criteria to prove we NEVER reach here
          return { criteria: [], bgkQuestions: [] };
        },
      });

      assert.deepEqual(
        imgOnlyCalls,
        [1, 1],
        `HV chỉ có 1 ảnh 2 MiB chỉ được gọi ở Pass 1 (1+1 lần với 1 ảnh), cấm gọi Pass 2 với 0 bằng chứng! Got: ${JSON.stringify(imgOnlyCalls)}`
      );
      assert.equal(res7a.preScoredCount, 0);
      assert.equal(res7a.recoveredInSecondPassCount, 0);
      assert.equal(res7a.textOnlyFallbackCount, 0);
      assert.equal(res7a.skippedCount, 1);
      assert.equal(res7a.skipReasons.aiErrorCount, 1);
      assert.equal(res7a.skippedStudents.length, 1);
      assert.equal(res7a.skippedStudents[0].studentId, imgOnlyTab.studentId);
      assert.equal(res7a.skippedStudents[0].reason, "AI_ERROR");
      assert.ok(
        String(res7a.skippedStudents[0].errorSummary || "").includes("HTTP 503 (high_demand)") &&
          String(res7a.skippedStudents[0].errorSummary || "").includes(
            "heavy_image_no_fallback_evidence"
          ),
        `errorSummary phải nêu rõ 503 + thiếu bằng chứng sau khi bỏ ảnh nặng: ${res7a.skippedStudents[0].errorSummary}`
      );
      const tab7a = res7a.byTabName[imgOnlyTab.tabName];
      assert.equal(tab7a.skippedReason, "AI_ERROR");
      assert.deepEqual(tab7a.bgkQuestions, []);
      for (const ann of Object.values(tab7a.criteriaByRow)) {
        assert.equal(ann.isAiScored, false);
        assert.equal(ann.rating, "Tốt");
      }
      assert.equal(
        JSON.stringify({ warns7, skipped: res7a.skippedStudents, tab7a }).includes(
          "SECRET_CANARY_IMG_ONLY_503"
        ),
        false,
        "Không được rò rỉ bí mật trong log/skippedStudents ở nhánh ảnh đơn 2 MiB!"
      );
      assert.equal(
        /Nguyễn Ảnh Nặng/i.test(warns7.join("\n")),
        false,
        "console.warn không được lộ tên học viên!"
      );

      // 7b. Mock AI returning empty `criteria: []` — Pass 1 AND Pass 2 (after Pass-1 503)
      let emptyP1Calls = 0;
      const res7bPass1 = await generateDemoSheetAiPreScoresForClass({
        classId: p206ClassId,
        studentTabs: [codeCritTab],
        templateBuffer: giTplBuf,
        localClassFolderPath: p206Dir,
        _testRetryOptions: {
          maxRetries: 1,
          recoveryMaxRetries: 1,
          baseDelayMs: 5,
          maxDelayMs: 10,
          interStudentDelayMs: 0,
          recoveryCooldownMs: 0,
        },
        _testAiScorerOverride: async () => {
          emptyP1Calls += 1;
          return {
            criteria: [],
            bgkQuestions: ["Hỏi: Câu hỏi giả lập? -> Gợi ý đáp án mong đợi: Không được tính đã chấm."],
          };
        },
      });
      assert.equal(emptyP1Calls, 1, "Pass 1 trả criteria: [] chỉ gọi 1 lần (không xếp vào Lượt 2)!");
      assert.equal(res7bPass1.preScoredCount, 0);
      assert.equal(res7bPass1.recoveredInSecondPassCount, 0);
      assert.equal(res7bPass1.skippedCount, 1);
      assert.equal(res7bPass1.skipReasons.aiErrorCount, 1);
      assert.equal(res7bPass1.skippedStudents.length, 1);
      assert.equal(res7bPass1.skippedStudents[0].studentId, codeCritTab.studentId);
      assert.equal(res7bPass1.skippedStudents[0].reason, "AI_ERROR");
      assert.equal(
        res7bPass1.skippedStudents[0].errorSummary,
        "no_valid_ai_criteria (empty_criteria)"
      );
      const tab7bP1 = res7bPass1.byTabName[codeCritTab.tabName];
      assert.equal(tab7bP1.skippedReason, "AI_ERROR");
      assert.deepEqual(tab7bP1.bgkQuestions, []);
      for (const ann of Object.values(tab7bP1.criteriaByRow)) {
        assert.equal(ann.isAiScored, false);
        assert.equal(ann.rating, "Tốt");
      }

      let emptyP2Calls = 0;
      const res7bPass2 = await generateDemoSheetAiPreScoresForClass({
        classId: p206ClassId,
        studentTabs: [codeCritTab],
        templateBuffer: giTplBuf,
        localClassFolderPath: p206Dir,
        _testRetryOptions: {
          maxRetries: 0,
          recoveryMaxRetries: 1,
          baseDelayMs: 5,
          maxDelayMs: 10,
          interStudentDelayMs: 0,
          recoveryCooldownMs: 0,
        },
        _testAiScorerOverride: async () => {
          emptyP2Calls += 1;
          if (emptyP2Calls === 1) {
            throw new Error("[503 ] experiencing high demand");
          }
          return { criteria: [], bgkQuestions: [] };
        },
      });
      assert.equal(emptyP2Calls, 2, "Pass 1 (503) + Pass 2 (criteria: []) = đúng 2 lần gọi!");
      assert.equal(res7bPass2.preScoredCount, 0);
      assert.equal(res7bPass2.recoveredInSecondPassCount, 0);
      assert.equal(res7bPass2.textOnlyFallbackCount, 0);
      assert.equal(res7bPass2.skippedCount, 1);
      assert.equal(res7bPass2.skipReasons.aiErrorCount, 1);
      assert.equal(res7bPass2.skippedStudents.length, 1);
      assert.equal(res7bPass2.skippedStudents[0].studentId, codeCritTab.studentId);
      assert.equal(res7bPass2.skippedStudents[0].reason, "AI_ERROR");
      assert.equal(
        res7bPass2.skippedStudents[0].errorSummary,
        "no_valid_ai_criteria (empty_criteria)"
      );
      for (const ann of Object.values(res7bPass2.byTabName[codeCritTab.tabName].criteriaByRow)) {
        assert.equal(ann.isAiScored, false);
        assert.equal(ann.rating, "Tốt");
      }

      // 7c. Mock AI returning invalid/mismatched row numbers & invalid rating — Pass 1 AND Pass 2
      let badRowsP1Calls = 0;
      const res7cPass1 = await generateDemoSheetAiPreScoresForClass({
        classId: p206ClassId,
        studentTabs: [codeCritTab],
        templateBuffer: giTplBuf,
        localClassFolderPath: p206Dir,
        _testRetryOptions: {
          maxRetries: 0,
          recoveryMaxRetries: 0,
          baseDelayMs: 5,
          maxDelayMs: 10,
          interStudentDelayMs: 0,
          recoveryCooldownMs: 0,
        },
        _testAiScorerOverride: async ({ scorableCriteria }) => {
          badRowsP1Calls += 1;
          return {
            criteria: [
              { rowNumber: 999, rating: "Hoàn thành", evidenceNote: "Dòng không tồn tại." },
              {
                rowNumber: liveJudgeRow.rowNumber,
                rating: "Chưa đạt",
                evidenceNote: "Không được phép chấm dòng LIVE_JUDGE_ONLY.",
              },
              {
                rowNumber: scorableCriteria[0].rowNumber,
                rating: "INVALID_RATING_VALUE" as any,
                evidenceNote: "Mức điểm không hợp lệ.",
              },
            ],
            bgkQuestions: ["Hỏi: Không được lưu khi 0 tiêu chí hợp lệ? -> Đáp án: Đúng."],
          };
        },
      });
      assert.equal(badRowsP1Calls, 1);
      assert.equal(res7cPass1.preScoredCount, 0);
      assert.equal(res7cPass1.recoveredInSecondPassCount, 0);
      assert.equal(res7cPass1.skippedCount, 1);
      assert.equal(res7cPass1.skipReasons.aiErrorCount, 1);
      assert.equal(res7cPass1.skippedStudents.length, 1);
      assert.equal(
        res7cPass1.skippedStudents[0].errorSummary,
        "no_valid_ai_criteria (invalid_criteria_rows)"
      );
      const tab7cP1 = res7cPass1.byTabName[codeCritTab.tabName];
      assert.equal(tab7cP1.skippedReason, "AI_ERROR");
      assert.deepEqual(tab7cP1.bgkQuestions, []);
      assert.equal(tab7cP1.criteriaByRow[liveJudgeRow.rowNumber].rating, "Tốt");
      for (const ann of Object.values(tab7cP1.criteriaByRow)) {
        assert.equal(ann.isAiScored, false);
        assert.equal(ann.rating, "Tốt");
      }

      let badRowsP2Calls = 0;
      const res7cPass2 = await generateDemoSheetAiPreScoresForClass({
        classId: p206ClassId,
        studentTabs: [codeCritTab],
        templateBuffer: giTplBuf,
        localClassFolderPath: p206Dir,
        _testRetryOptions: {
          maxRetries: 0,
          recoveryMaxRetries: 0,
          baseDelayMs: 5,
          maxDelayMs: 10,
          interStudentDelayMs: 0,
          recoveryCooldownMs: 0,
        },
        _testAiScorerOverride: async () => {
          badRowsP2Calls += 1;
          if (badRowsP2Calls === 1) {
            throw new Error("[503 ] experiencing high demand");
          }
          return {
            criteria: [
              { rowNumber: 888, rating: "Chưa đạt", evidenceNote: "Lệch số dòng." },
              { rowNumber: -1, rating: "Hoàn thành", evidenceNote: "Số dòng âm." },
            ],
            bgkQuestions: [],
          };
        },
      });
      assert.equal(badRowsP2Calls, 2);
      assert.equal(res7cPass2.preScoredCount, 0);
      assert.equal(res7cPass2.recoveredInSecondPassCount, 0);
      assert.equal(res7cPass2.textOnlyFallbackCount, 0);
      assert.equal(res7cPass2.skippedCount, 1);
      assert.equal(res7cPass2.skipReasons.aiErrorCount, 1);
      assert.equal(res7cPass2.skippedStudents.length, 1);
      assert.equal(res7cPass2.skippedStudents[0].studentId, codeCritTab.studentId);
      assert.equal(res7cPass2.skippedStudents[0].reason, "AI_ERROR");
      assert.equal(
        res7cPass2.skippedStudents[0].errorSummary,
        "no_valid_ai_criteria (invalid_criteria_rows)"
      );
      for (const ann of Object.values(res7cPass2.byTabName[codeCritTab.tabName].criteriaByRow)) {
        assert.equal(ann.isAiScored, false);
        assert.equal(ann.rating, "Tốt");
      }

      // 7d. Positive check: visual-only student with 1 heavy (2 MiB) + 1 light (250 KB) image + Pass-1 503
      //     keeps the 1 light image in Pass 2 and validly recovers when real criteria are scored.
      const mixedImageCounts: number[] = [];
      const res7d = await generateDemoSheetAiPreScoresForClass({
        classId: p206ClassId,
        studentTabs: [imgMixedTab],
        templateBuffer: giTplBuf,
        localClassFolderPath: p206Dir,
        _testRetryOptions: {
          maxRetries: 0,
          recoveryMaxRetries: 0,
          baseDelayMs: 5,
          maxDelayMs: 10,
          interStudentDelayMs: 0,
          recoveryCooldownMs: 0,
        },
        _testAiScorerOverride: async ({ imagePartsCount, scorableCriteria }) => {
          mixedImageCounts.push(imagePartsCount);
          if (mixedImageCounts.length === 1) {
            throw new Error("[503 ] experiencing high demand");
          }
          return {
            criteria: [
              {
                rowNumber: scorableCriteria[0].rowNumber,
                rating: "Hoàn thành",
                evidenceNote: "Quan sát rõ kết cấu robot trong ảnh nhẹ.",
              },
            ],
            bgkQuestions: [
              "Hỏi: Cơ cấu di chuyển hoạt động ra sao? -> Gợi ý đáp án mong đợi: Truyền động bánh răng.",
            ],
          };
        },
      });
      assert.deepEqual(mixedImageCounts, [2, 1]);
      assert.equal(res7d.preScoredCount, 1);
      assert.equal(res7d.recoveredInSecondPassCount, 1);
      assert.equal(res7d.textOnlyFallbackCount, 0);
      assert.equal(res7d.skippedCount, 0);
      assert.deepEqual(res7d.skippedStudents, []);
      assert.equal(
        Object.values(res7d.byTabName[imgMixedTab.tabName].criteriaByRow).filter(
          (a) => a.isAiScored
        ).length,
        1
      );
    } finally {
      console.warn = origWarn7;
    }
    console.log("  -> PASS [D503-07].");

    // =========================================================================
    // [D503-08] P2-06 Closure: 0-byte empty.mp4 & unsent local .mp4 zero-evidence guard
    // =========================================================================
    console.log(
      "\n[D503-08] Kiểm tra P2-06: chặn 0-byte empty.mp4 & .mp4 cục bộ không gửi AI (0 lần gọi AI, 0 fake YouTube, không mở khóa video criteria)..."
    );
    const vidClassId = "VT-C4K-GI87";
    const vidPtaClassId = "VT-C4K-PTA87";
    const vidRootDir = path.join(tempSpckRoot, "P206_VIDEO_GUARD");
    const emptyMp4Dir = path.join(vidRootDir, "NguyenBaoLong");
    const nonEmptyMp4Dir = path.join(vidRootDir, "LeDucManh");
    const heavyImgPlusMp4Dir = path.join(vidRootDir, "PhamMinhKhoi");
    const codePlusEmptyMp4Dir = path.join(vidRootDir, "TranQuocHuy");
    const codePlusRealMp4Dir = path.join(vidRootDir, "VuNgocHan");
    const ytOnlyDir = path.join(vidRootDir, "DangMinhQuan");
    const codeOnlyDir = path.join(vidRootDir, "HoangGiaKhanh");
    const imgOnlyValidDir = path.join(vidRootDir, "BuiThanhTruc");
    for (const d of [
      emptyMp4Dir,
      nonEmptyMp4Dir,
      heavyImgPlusMp4Dir,
      codePlusEmptyMp4Dir,
      codePlusRealMp4Dir,
      ytOnlyDir,
      codeOnlyDir,
      imgOnlyValidDir,
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }

    // 0-byte empty.mp4 ONLY
    fs.writeFileSync(path.join(emptyMp4Dir, "empty.mp4"), Buffer.alloc(0));
    // Non-empty local .mp4 ONLY (64 KB, no frames, no code, no links)
    fs.writeFileSync(path.join(nonEmptyMp4Dir, "demo_gameplay.mp4"), Buffer.alloc(64 * 1024, 0x22));
    // 2 MiB heavy image + non-empty local .mp4 (no code, no links)
    const heavyImgWithMp4Path = path.join(heavyImgPlusMp4Dir, "cover_2mb.png");
    fs.writeFileSync(heavyImgWithMp4Path, makeSizedPngBuffer(2 * 1024 * 1024));
    fs.writeFileSync(path.join(heavyImgPlusMp4Dir, "demo.mp4"), Buffer.alloc(32 * 1024, 0x33));
    // Real code + 0-byte empty.mp4
    const codeEmptyMp4Py = path.join(codePlusEmptyMp4Dir, "main.py");
    fs.writeFileSync(codeEmptyMp4Py, "def play():\n    return 'ok'\n", "utf8");
    fs.writeFileSync(path.join(codePlusEmptyMp4Dir, "empty.mp4"), Buffer.alloc(0));
    // Real code + non-empty local .mp4
    const codeRealMp4Py = path.join(codePlusRealMp4Dir, "main.py");
    fs.writeFileSync(codeRealMp4Py, "def calculate_score(x):\n    return x * 2\n", "utf8");
    fs.writeFileSync(path.join(codePlusRealMp4Dir, "local_demo.mp4"), Buffer.alloc(48 * 1024, 0x44));
    // Real code only
    const codeOnlyPy = path.join(codeOnlyDir, "app.py");
    fs.writeFileSync(codeOnlyPy, "def greet():\n    print('Hello MindX')\n", "utf8");
    // Valid non-zero image only
    const validImgPath = path.join(imgOnlyValidDir, "preview.png");
    fs.writeFileSync(validImgPath, makeSizedPngBuffer(180 * 1024));

    const emptyMp4Tab = {
      studentId: "VID_EMPTY_MP4",
      fullName: "Nguyễn Bảo Long",
      tabName: "Nguyễn Bảo Long",
    };
    const nonEmptyMp4Tab = {
      studentId: "VID_LOCAL_MP4",
      fullName: "Lê Đức Mạnh",
      tabName: "Lê Đức Mạnh",
    };
    const heavyImgPlusMp4Tab = {
      studentId: "VID_HEAVY_IMG_MP4",
      fullName: "Phạm Minh Khôi",
      tabName: "Phạm Minh Khôi",
    };
    for (const s of [emptyMp4Tab, nonEmptyMp4Tab, heavyImgPlusMp4Tab]) {
      studentRepo.upsert({ classId: vidClassId, ...s, isActive: 1 });
    }
    spckUploadRepo.upsert({
      classId: vidClassId,
      studentId: emptyMp4Tab.studentId,
      localFolderPath: emptyMp4Dir,
      isConfirmedByTeacher: 1,
      attachmentsJson: "[]",
      screenshotsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      status: "DRAFT",
    });
    spckUploadRepo.upsert({
      classId: vidClassId,
      studentId: nonEmptyMp4Tab.studentId,
      localFolderPath: nonEmptyMp4Dir,
      isConfirmedByTeacher: 1,
      attachmentsJson: "[]",
      screenshotsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      status: "DRAFT",
    });
    spckUploadRepo.upsert({
      classId: vidClassId,
      studentId: heavyImgPlusMp4Tab.studentId,
      localFolderPath: heavyImgPlusMp4Dir,
      isConfirmedByTeacher: 1,
      thumbnailPath: heavyImgWithMp4Path,
      screenshotsJson: JSON.stringify([heavyImgWithMp4Path]),
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      status: "DRAFT",
    });

    const ptaTplPath = getSavedCourseTemplatePath(vidPtaClassId);
    if (!ptaTplPath || !fs.existsSync(ptaTplPath)) {
      throw new Error("PTA.xlsx template must exist");
    }
    const ptaTplBuf = fs.readFileSync(ptaTplPath);
    const ptaRubricStruct = extractDemoTemplateRubricStructure(ptaTplBuf);
    const ptaVideoRow = ptaRubricStruct.criteriaRows.find(
      (r) => r.scorability === "CONDITIONAL_VIDEO_OR_LINK"
    );
    if (!ptaVideoRow) {
      throw new Error("PTA template must contain a CONDITIONAL_VIDEO_OR_LINK row");
    }
    const ptaVideoRowNumber: number = ptaVideoRow.rowNumber;

    const codePlusEmptyMp4Tab = {
      studentId: "PTA_CODE_EMPTY_MP4",
      fullName: "Trần Quốc Huy",
      tabName: "Trần Quốc Huy",
    };
    const codePlusRealMp4Tab = {
      studentId: "PTA_CODE_REAL_MP4",
      fullName: "Vũ Ngọc Hân",
      tabName: "Vũ Ngọc Hân",
    };
    const ytOnlyTab = {
      studentId: "PTA_YT_ONLY",
      fullName: "Đặng Minh Quân",
      tabName: "Đặng Minh Quân",
    };
    const codeOnlyTab = {
      studentId: "PTA_CODE_ONLY",
      fullName: "Hoàng Gia Khánh",
      tabName: "Hoàng Gia Khánh",
    };
    const imgOnlyValidTab = {
      studentId: "PTA_IMG_ONLY",
      fullName: "Bùi Thanh Trúc",
      tabName: "Bùi Thanh Trúc",
    };
    for (const s of [
      codePlusEmptyMp4Tab,
      codePlusRealMp4Tab,
      ytOnlyTab,
      codeOnlyTab,
      imgOnlyValidTab,
    ]) {
      studentRepo.upsert({ classId: vidPtaClassId, ...s, isActive: 1 });
    }
    spckUploadRepo.upsert({
      classId: vidPtaClassId,
      studentId: codePlusEmptyMp4Tab.studentId,
      localFolderPath: codePlusEmptyMp4Dir,
      isConfirmedByTeacher: 1,
      attachmentsJson: JSON.stringify([codeEmptyMp4Py]),
      screenshotsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      status: "DRAFT",
    });
    spckUploadRepo.upsert({
      classId: vidPtaClassId,
      studentId: codePlusRealMp4Tab.studentId,
      localFolderPath: codePlusRealMp4Dir,
      isConfirmedByTeacher: 1,
      attachmentsJson: JSON.stringify([codeRealMp4Py]),
      screenshotsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      status: "DRAFT",
    });
    spckUploadRepo.upsert({
      classId: vidPtaClassId,
      studentId: ytOnlyTab.studentId,
      localFolderPath: ytOnlyDir,
      isConfirmedByTeacher: 1,
      attachmentsJson: "[]",
      screenshotsJson: "[]",
      youtubeUrlsJson: JSON.stringify(["https://www.youtube.com/watch?v=realDemo01"]),
      relatedLinksJson: "[]",
      status: "DRAFT",
    });
    spckUploadRepo.upsert({
      classId: vidPtaClassId,
      studentId: codeOnlyTab.studentId,
      localFolderPath: codeOnlyDir,
      isConfirmedByTeacher: 1,
      attachmentsJson: JSON.stringify([codeOnlyPy]),
      screenshotsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      status: "DRAFT",
    });
    spckUploadRepo.upsert({
      classId: vidPtaClassId,
      studentId: imgOnlyValidTab.studentId,
      localFolderPath: imgOnlyValidDir,
      isConfirmedByTeacher: 1,
      thumbnailPath: validImgPath,
      screenshotsJson: JSON.stringify([validImgPath]),
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      status: "DRAFT",
    });

    const origWarn8 = console.warn;
    console.warn = () => {};
    try {
      // 8a. Folder with ONLY 0-byte empty.mp4 + mock AI returning valid row 8 -> 0 Gemini calls, NO_PROJECT_EVIDENCE
      let emptyMp4AiCalls = 0;
      const res8a = await generateDemoSheetAiPreScoresForClass({
        classId: vidClassId,
        studentTabs: [emptyMp4Tab],
        templateBuffer: giTplBuf,
        localClassFolderPath: vidRootDir,
        _testRetryOptions: { maxRetries: 0, recoveryMaxRetries: 0, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
        _testAiScorerOverride: async () => {
          emptyMp4AiCalls += 1;
          return {
            criteria: [{ rowNumber: 8, rating: "Hoàn thành", evidenceNote: "Không bao giờ được phép gọi." }],
            bgkQuestions: ["Hỏi: Không hợp lệ -> Đáp án: Không hợp lệ."],
          };
        },
      });
      assert.equal(emptyMp4AiCalls, 0, "0-byte empty.mp4 tuyệt đối không được gọi Gemini!");
      assert.equal(res8a.preScoredCount, 0);
      assert.equal(res8a.skippedCount, 1);
      assert.equal(res8a.skipReasons.noEvidenceCount, 1);
      assert.equal(res8a.skippedStudents.length, 1);
      assert.equal(res8a.skippedStudents[0].reason, "NO_PROJECT_EVIDENCE");
      assert.equal(res8a.byTabName[emptyMp4Tab.tabName].skippedReason, "NO_PROJECT_EVIDENCE");
      for (const ann of Object.values(res8a.byTabName[emptyMp4Tab.tabName].criteriaByRow)) {
        assert.equal(ann.isAiScored, false);
        assert.equal(ann.rating, "Tốt");
      }

      // 8b. Folder with ONLY non-empty local .mp4 (no frames, no code, no links) + mock AI returning valid row 8 -> 0 Gemini calls
      let localMp4AiCalls = 0;
      const res8b = await generateDemoSheetAiPreScoresForClass({
        classId: vidClassId,
        studentTabs: [nonEmptyMp4Tab],
        templateBuffer: giTplBuf,
        localClassFolderPath: vidRootDir,
        _testRetryOptions: { maxRetries: 0, recoveryMaxRetries: 0, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
        _testAiScorerOverride: async () => {
          localMp4AiCalls += 1;
          return {
            criteria: [{ rowNumber: 8, rating: "Hoàn thành", evidenceNote: "Không bao giờ được phép gọi." }],
            bgkQuestions: ["Hỏi: Không hợp lệ -> Đáp án: Không hợp lệ."],
          };
        },
      });
      assert.equal(localMp4AiCalls, 0, "Thư mục chỉ có .mp4 cục bộ không trích khung hình tuyệt đối không được gọi Gemini!");
      assert.equal(res8b.preScoredCount, 0);
      assert.equal(res8b.skippedCount, 1);
      assert.equal(res8b.skipReasons.noEvidenceCount, 1);
      assert.equal(res8b.skippedStudents.length, 1);
      assert.equal(res8b.skippedStudents[0].reason, "NO_PROJECT_EVIDENCE");
      assert.equal(res8b.byTabName[nonEmptyMp4Tab.tabName].skippedReason, "NO_PROJECT_EVIDENCE");

      // 8c. 2 MiB heavy image + local non-empty .mp4 + Pass-1 503 -> Pass 2 MUST skip (local .mp4 is NOT code/link fallback!)
      const heavyImgMp4Calls: number[] = [];
      const res8c = await generateDemoSheetAiPreScoresForClass({
        classId: vidClassId,
        studentTabs: [heavyImgPlusMp4Tab],
        templateBuffer: giTplBuf,
        localClassFolderPath: vidRootDir,
        _testRetryOptions: { maxRetries: 0, recoveryMaxRetries: 0, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
        _testAiScorerOverride: async ({ imagePartsCount }) => {
          heavyImgMp4Calls.push(imagePartsCount);
          if (imagePartsCount > 0) {
            throw new Error("[503 ] experiencing high demand");
          }
          return {
            criteria: [{ rowNumber: 8, rating: "Hoàn thành", evidenceNote: "Không được chạy Pass 2 với 0 ảnh." }],
            bgkQuestions: [],
          };
        },
      });
      assert.deepEqual(
        heavyImgMp4Calls,
        [1],
        `Ảnh 2 MiB + .mp4 cục bộ chỉ được gọi Pass 1 (1 ảnh), cấm chạy Pass 2 với 0 ảnh! Got: ${JSON.stringify(heavyImgMp4Calls)}`
      );
      assert.equal(res8c.preScoredCount, 0);
      assert.equal(res8c.recoveredInSecondPassCount, 0);
      assert.equal(res8c.skippedCount, 1);
      assert.ok(
        String(res8c.skippedStudents[0]?.errorSummary || "").includes("heavy_image_no_fallback_evidence")
      );

      // 8d. Real code + 0-byte empty.mp4 AND Real code + non-empty local .mp4 on PTA template:
      //     0 fake YouTube count in prompt AND CONDITIONAL_VIDEO_OR_LINK stays locked at default "Tốt"!
      const ptaLocalVideoPrompts: Array<{ token: string; promptText: string; scorableRows: number[] }> = [];
      const res8d = await generateDemoSheetAiPreScoresForClass({
        classId: vidPtaClassId,
        studentTabs: [codePlusEmptyMp4Tab, codePlusRealMp4Tab],
        templateBuffer: ptaTplBuf,
        localClassFolderPath: vidRootDir,
        _testRetryOptions: { maxRetries: 0, recoveryMaxRetries: 0, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
        _testAiScorerOverride: async ({ anonymousToken, promptText, scorableCriteria }) => {
          ptaLocalVideoPrompts.push({
            token: anonymousToken,
            promptText,
            scorableRows: scorableCriteria.map((c) => c.rowNumber),
          });
          return {
            criteria: [
              {
                rowNumber: scorableCriteria[0].rowNumber,
                rating: "Hoàn thành",
                evidenceNote: "Đã có hàm chính rõ ràng trong main.py.",
              },
            ],
            bgkQuestions: ["Hỏi: Luồng hàm chính? -> Gợi ý đáp án mong đợi: Trả về kết quả tính toán."],
          };
        },
      });
      assert.equal(res8d.preScoredCount, 2);
      assert.equal(res8d.skippedCount, 0);
      assert.equal(ptaLocalVideoPrompts.length, 2);
      for (const rec of ptaLocalVideoPrompts) {
        assert.equal(
          /video demo YouTube/i.test(rec.promptText),
          false,
          `Không được báo giả 'video demo YouTube' cho .mp4 cục bộ (${rec.token}):\n${rec.promptText}`
        );
        assert.ok(
          rec.promptText.includes("Video/Link trải nghiệm=CHƯA CÓ"),
          `Trạng thái tư liệu không được bật Video/Link trải nghiệm cho .mp4 cục bộ (${rec.token})`
        );
        assert.equal(
          rec.scorableRows.includes(ptaVideoRowNumber),
          false,
          `Row ${ptaVideoRowNumber} (CONDITIONAL_VIDEO_OR_LINK) không được mở khóa bởi .mp4 cục bộ (${rec.token})`
        );
      }
      for (const tab of [codePlusEmptyMp4Tab, codePlusRealMp4Tab]) {
        const videoAnn = res8d.byTabName[tab.tabName].criteriaByRow[ptaVideoRowNumber];
        assert.equal(videoAnn.isAiScored, false);
        assert.equal(videoAnn.rating, "Tốt");
      }

      // 8e. Sanity checks: real YouTube URL, parsed code only, and valid non-zero image only ALL score normally
      const sanityCalls: Array<{ token: string; promptText: string; imagePartsCount: number; scorableRows: number[] }> = [];
      const res8e = await generateDemoSheetAiPreScoresForClass({
        classId: vidPtaClassId,
        studentTabs: [ytOnlyTab, codeOnlyTab, imgOnlyValidTab],
        templateBuffer: ptaTplBuf,
        localClassFolderPath: vidRootDir,
        _testRetryOptions: { maxRetries: 0, recoveryMaxRetries: 0, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
        _testAiScorerOverride: async ({ anonymousToken, promptText, imagePartsCount, scorableCriteria }) => {
          sanityCalls.push({
            token: anonymousToken,
            promptText,
            imagePartsCount,
            scorableRows: scorableCriteria.map((c) => c.rowNumber),
          });
          return {
            criteria: [
              {
                rowNumber: scorableCriteria[0].rowNumber,
                rating: "Tốt",
                evidenceNote: "Bằng chứng sản phẩm đầy đủ, rõ ràng.",
              },
            ],
            bgkQuestions: ["Hỏi: Tính năng chính hoạt động thế nào? -> Gợi ý đáp án mong đợi: Theo kịch bản thiết kế."],
          };
        },
      });
      assert.equal(res8e.preScoredCount, 3, "Cả YouTube thật, code hợp lệ và ảnh hợp lệ đều phải chấm bình thường!");
      assert.equal(res8e.skippedCount, 0);
      assert.equal(sanityCalls.length, 3);
      // STUDENT_01 = ytOnlyTab
      assert.ok(sanityCalls[0].promptText.includes("1 video demo YouTube"));
      assert.ok(sanityCalls[0].promptText.includes("https://www.youtube.com/watch?v=realDemo01"));
      assert.ok(sanityCalls[0].scorableRows.includes(ptaVideoRowNumber));
      // STUDENT_02 = codeOnlyTab
      assert.ok(sanityCalls[1].promptText.includes("Hello MindX"));
      assert.equal(sanityCalls[1].imagePartsCount, 0);
      // STUDENT_03 = imgOnlyValidTab
      assert.equal(sanityCalls[2].imagePartsCount, 1);
    } finally {
      console.warn = origWarn8;
    }
    console.log("  -> PASS [D503-08].");

    console.log("\n🎉 TẤT CẢ KIỂM THỬ v3.9.12 (D503-01 -> D503-08) ĐỀU PASS 100%!");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    try {
      getDb().close();
    } catch {
      // ignore
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("❌ V3912 TEST FAILED:", err);
  process.exitCode = 1;
});
