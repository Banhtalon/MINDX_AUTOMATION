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

// Copy GI.xlsx & default logo read-only into isolated temp config dir
const liveTemplatesDir = path.join(ROOT, "data", "config", "demo-sheet-templates");
for (const tplName of ["GI.xlsx", "CSI.xlsx"]) {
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

    // 1a. Real .yyz in folderFiles + trim zip in dbAttachments + case-differing duplicate
    const dedupedWithYyz = dedupeDemoCandidateFiles(
      [yyzPath, slidePath],
      [yyzPath.toUpperCase(), trimZipPath]
    );
    assert.deepEqual(dedupedWithYyz, [yyzPath, slidePath]);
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

    // 2b. Total > 1.5 MB + code evidence -> drop all images (text-only)
    const heavyCodeRes = selectRecoveryImageParts({
      imageParts: [img2m, img300k],
      hasCodeOrLinkEvidence: true,
    });
    assert.equal(heavyCodeRes.droppedHeavyImages, true);
    assert.equal(heavyCodeRes.parts.length, 0);

    // 2c. Total > 1.5 MB + NO code evidence (visual-only Robotics) -> keep 1 lightest <= 1.5 MB image
    const heavyVisualRes = selectRecoveryImageParts({
      imageParts: [img2m, img500k, img300k],
      hasCodeOrLinkEvidence: false,
    });
    assert.equal(heavyVisualRes.droppedHeavyImages, true);
    assert.equal(heavyVisualRes.parts.length, 1);
    assert.equal(
      estimateImagePartDecodedBytes(heavyVisualRes.parts[0].inlineData.data),
      300 * 1024
    );

    // 2d. Total > 1.5 MB + NO code evidence + all images > 1.5 MB -> drop to []
    const allHeavyVisualRes = selectRecoveryImageParts({
      imageParts: [img2m],
      hasCodeOrLinkEvidence: false,
    });
    assert.equal(allHeavyVisualRes.droppedHeavyImages, true);
    assert.equal(allHeavyVisualRes.parts.length, 0);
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
                abortCooldown = true;
              }, 25);
              throw new Error("[503 ] experiencing high demand");
            },
          }),
        /Dừng khẩn cấp|Stop Bot/i
      );
      const elapsed5a = Date.now() - start5a;
      assert.equal(calls5a, 1);
      assert.ok(elapsed5a < 200, `Stop Bot cooldown abort quá chậm: ${elapsed5a}ms`);

      // 5b. Abort during Pass 2 in-flight AI call
      let abortPass2Call = false;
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
                abortPass2Call = true;
              }, 25);
              await new Promise((r) => setTimeout(r, 1500));
              return { criteria: [], bgkQuestions: [] };
            },
          }),
        /Dừng khẩn cấp|Stop Bot/i
      );
      const elapsed5b = Date.now() - start5b;
      assert.equal(calls5b, 2);
      assert.ok(elapsed5b < 200, `Stop Bot in-flight Pass 2 abort quá chậm: ${elapsed5b}ms`);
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

    console.log("\n🎉 TẤT CẢ KIỂM THỬ v3.9.12 (D503-01 -> D503-06) ĐỀU PASS 100%!");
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
