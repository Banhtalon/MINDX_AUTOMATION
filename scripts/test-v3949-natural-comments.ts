/**
 * KIỂM THỬ TOÀN DIỆN v3.9.49 — NHẬN XÉT AI TỰ NHIÊN PHÂN TẦNG (0 / 1 / >=2 LỖI),
 * TIÊU ĐỀ `Cần lưu ý:`, KHEN SAO / TOP 3 TỰ NHIÊN & QC GUARD / QUICK FIX
 *
 * Bao phủ đầy đủ:
 * - [NC-01] `buildClassroomToCommentMapping` xuất `Cần lưu ý:` (không còn `Cần chấn chỉnh:`), giữ nguyên thứ tự lỗi,
 *           Top 3 (<=3), Sao & điểm danh; `extractRecordedIssuesForPrompt` tương thích ngược 100% cả `Cần lưu ý:` & `Cần chấn chỉnh:`.
 * - [NC-02] Tầng 0 (`0` lỗi): văn xuôi tự nhiên, 0 `+ `, 0 `"thẳng thắn"`, 0 nhãn Quick Tag thô.
 * - [NC-03] Tầng 1 không đếm (`1` lỗi — Mẫu 1 `Đi học muộn` / `Chưa hoàn thành BTVN`): văn xuôi liền mạch, 0 `+ `,
 *           0 `"thẳng thắn"`, 0 `"một số thói quen"`, mở bọc `+ ` tự động, chống bỏ sót/nhãn trơ/bịa số lần/bịa lỗi thứ 2.
 * - [NC-04] Tầng 1 có đếm (`1` lỗi — Mẫu 2 Cách A `Nói chuyện riêng (2 lần)`): văn xuôi liền mạch, 0 `+ `,
 *           khóa chặt số lần `2 lần` kể cả khi AI đổi `2 -> 1`, `"nhiều lần"` hoặc bỏ số lần, hòa quyện Quick Tag tự nhiên.
 * - [NC-05] Tầng 2 (`>= 2` lỗi — Mẫu 3): câu dẫn ấm áp hợp tác (0 `"thẳng thắn"`), từng dòng `\n  + ` có ngữ cảnh ngắn gọn
 *           (không nhãn trơ `+ **Đi học muộn**`), 0 bỏ sót, khóa chặt số lần, 0 lỗi bịa.
 * - [NC-06] Kiểm tra nội dung 3 prompt (Batch, Diversify, Quick-Fix) + metadata `improvementsFormatMode` & `recordedIssuesMeta`
 *           (`attendance_preparation` vs `in_class_conduct`), Top 3 tự nhiên (cấm `"sao tiên tiến"`), 0 `"thẳng thắn"`, 0 rò PII.
 * - [NC-07] `inspectSessionCommentQc`, `validateAiQuickFixProposal` & `generateQuickFixProposal` (0 ghi SQLite):
 *           không báo giả `"thẳng thắn"` trên nhận xét cũ; chấp nhận viết lại văn xuôi 1 lỗi hợp lệ (KHÔNG báo `DROPPED_ISSUE_BULLET`);
 *           từ chối bỏ lỗi, phủ định lỗi, đổi/bịa số lần, bịa lỗi thứ 2, nhãn Quick Tag thô, rò PII, xung đột số lần văn xuôi vs ghi chú;
 *           và giữ khóa chặt `>= 2` lỗi (chấp nhận cả `(2 lần)` và `2 lần`).
 *
 * Chạy 100% cô lập trong `os.tmpdir()` — KHÔNG chạm dữ liệu thật trong `data/`.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3949-natural-comments-"));
  const tmpConfigDir = path.join(tmpRoot, "config");
  const tmpDbPath = path.join(tmpRoot, "test_v3949_natural_comments.db");
  const tmpRunningClassesPath = path.join(tmpRoot, "running_classes.json");
  fs.mkdirSync(tmpConfigDir, { recursive: true });

  const realConfigDir = path.join(process.cwd(), "data", "config");
  for (const cfgFile of ["courses_syllabus.json", "quick_tags.json"]) {
    const srcPath = path.join(realConfigDir, cfgFile);
    assert.ok(fs.existsSync(srcPath), `Phải tồn tại tệp cấu hình thật: ${srcPath}`);
    fs.copyFileSync(srcPath, path.join(tmpConfigDir, cfgFile));
  }

  process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
  process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
  process.env.MINDX_DB_PATH = tmpDbPath;
  process.env.MINDX_CONFIG_DIR = tmpConfigDir;
  process.env.MINDX_RUNNING_CLASSES_PATH = tmpRunningClassesPath;
  process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "TEST_V3949_DUMMY_KEY";

  const { closeDb, classSessionRepo, sessionFeedbackRepo, studentRepo } = await import(
    "../src/lib/db/sqlite"
  );
  const {
    buildClassroomToCommentMapping,
    reconcileTop3ClassMedals,
  } = await import("../src/lib/classroom/classroom-manager-helpers");
  const {
    extractPlusIssueLines,
    inspectSessionCommentQc,
    validateAiQuickFixProposal,
  } = await import("../src/lib/comments/comment-qc-guard");
  const {
    CommentGenerator,
    classifyRecordedIssueKind,
    extractRecordedIssuesForPrompt,
    normalizeCandidImprovementsWithPlusBullets,
  } = await import("../src/lib/gemini/comment-generator");

  try {
    console.log("🚀 BẮT ĐẦU KIỂM THỬ CÔ LẬP v3.9.49 NATURAL COMMENTS TẠI:", tmpRoot);

    // =========================================================================
    // [NC-01] Classroom Mapper Heading (`Cần lưu ý:`) & Legacy Backward-Compat
    // =========================================================================
    console.log("\n[NC-01] Kiểm tra tiêu đề `Cần lưu ý:` & tương thích ngược `Cần chấn chỉnh:`...");
    const mappedOneLate = buildClassroomToCommentMapping({
      classCode: "VT-C4K-JSA49",
      sessionNumber: 4,
      studentRow: {
        studentId: "S_LATE",
        fullName: "Nguyễn Minh Khôi",
        attendanceStatus: "LATE",
        stars: 4,
        medals: 1,
        praiseCounts: { phat_bieu: 2, lam_tot: 2, huy_hieu: 1 },
        issueCounts: { di_muon: 1 },
        teacherQuickNote: "",
      },
    });
    assert.ok(
      mappedOneLate.teacherNote.includes("Cần lưu ý:\n+ Đi học muộn"),
      `[NC-01] Mapper mới phải dùng 'Cần lưu ý:':\n${mappedOneLate.teacherNote}`
    );
    assert.equal(
      mappedOneLate.teacherNote.includes("Cần chấn chỉnh:"),
      false,
      "[NC-01] Mapper mới không còn xuất 'Cần chấn chỉnh:'"
    );
    assert.equal(mappedOneLate.attendanceStatus, "LATE");

    const mappedMulti = buildClassroomToCommentMapping({
      classCode: "VT-C4K-JSA49",
      sessionNumber: 4,
      studentRow: {
        studentId: "S_MULTI",
        fullName: "Trần Gia Huy",
        attendanceStatus: "LATE",
        stars: 2,
        medals: 0,
        praiseCounts: { phat_bieu: 2 },
        issueCounts: {
          roi_cho: 1,
          viec_rieng: 1,
          noi_chuyen: 2,
          di_muon: 1,
          chua_btvn: 1,
        },
        teacherQuickNote: "",
      },
    });
    assert.ok(
      mappedMulti.teacherNote.includes(
        "Cần lưu ý:\n+ Đi học muộn\n+ Chưa hoàn thành BTVN trước buổi học\n+ Nói chuyện riêng (2 lần)\n+ Làm việc riêng trong giờ (1 lần)\n+ Tự ý rời khỏi chỗ ngồi (1 lần)"
      ),
      `[NC-01] Thứ tự ISSUE_DISPLAY_ORDER phải giữ nguyên dưới 'Cần lưu ý:':\n${mappedMulti.teacherNote}`
    );

    // Top 3 cap (<= 3) intact
    const top3Check = reconcileTop3ClassMedals([
      { studentId: "A", fullName: "A", attendanceStatus: "PRESENT", stars: 6, medals: 0, praiseCounts: {}, issueCounts: {}, teacherQuickNote: "" },
      { studentId: "B", fullName: "B", attendanceStatus: "PRESENT", stars: 5, medals: 0, praiseCounts: {}, issueCounts: {}, teacherQuickNote: "" },
      { studentId: "C", fullName: "C", attendanceStatus: "PRESENT", stars: 4, medals: 0, praiseCounts: {}, issueCounts: {}, teacherQuickNote: "" },
      { studentId: "D", fullName: "D", attendanceStatus: "PRESENT", stars: 3, medals: 0, praiseCounts: {}, issueCounts: {}, teacherQuickNote: "" },
    ]);
    assert.equal(
      top3Check.reduce((acc, r) => acc + r.medals, 0),
      3,
      "[NC-01] Quy tắc tối đa 3 Huy hiệu Top 3 giữ nguyên"
    );

    // Backward-compat: new `Cần lưu ý:` vs legacy `Cần chấn chỉnh:` vs legacy comma format
    const extNew = extractRecordedIssuesForPrompt(
      "Cần lưu ý:\n+ Đi học muộn\n+ Nói chuyện riêng (2 lần)",
      ["✅ Tiếp thu tốt"],
      "LATE"
    );
    const extLegacyBlock = extractRecordedIssuesForPrompt(
      "Cần chấn chỉnh:\n+ Đi học muộn\n+ Nói chuyện riêng (2 lần)",
      ["✅ Tiếp thu tốt"],
      "LATE"
    );
    const extLegacyComma = extractRecordedIssuesForPrompt(
      "Cần lưu ý: đi học muộn, nói chuyện riêng (2 lần).",
      ["✅ Tiếp thu tốt"],
      "LATE"
    );
    assert.deepEqual(extNew.recordedIssues, ["Đi học muộn", "Nói chuyện riêng (2 lần)"]);
    assert.deepEqual(extLegacyBlock.recordedIssues, extNew.recordedIssues);
    assert.deepEqual(extLegacyComma.recordedIssues, extNew.recordedIssues);

    // Issue kind distinction
    assert.equal(classifyRecordedIssueKind("Đi học muộn"), "attendance_preparation");
    assert.equal(classifyRecordedIssueKind("Chưa hoàn thành BTVN trước buổi học"), "attendance_preparation");
    assert.equal(classifyRecordedIssueKind("Nói chuyện riêng (2 lần)"), "in_class_conduct");
    assert.equal(classifyRecordedIssueKind("Mất tập trung khi nghe giảng (1 lần)"), "in_class_conduct");
    assert.equal(classifyRecordedIssueKind("Làm việc riêng trong giờ (1 lần)"), "in_class_conduct");
    assert.equal(classifyRecordedIssueKind("Tự ý rời khỏi chỗ ngồi (1 lần)"), "in_class_conduct");
    assert.equal(classifyRecordedIssueKind("Quên mang sạc máy tính"), "other");
    console.log("  -> PASS NC-01.");

    // =========================================================================
    // [NC-02] Tier 0: 0 issues -> natural prose, 0 `+ `, 0 `"thẳng thắn"`
    // =========================================================================
    console.log("\n[NC-02] Kiểm tra Tầng 0 (0 lỗi) -> văn xuôi tự nhiên, 0 `+ `...");
    const extZero = extractRecordedIssuesForPrompt(
      "Trong giờ: hoàn thành tốt bài thực hành (2 lần) — đạt 2 sao.",
      ["✅ Tiếp thu tốt", "⌨️ Thao tác / Cú pháp còn chậm"],
      "PRESENT",
      { isRoboticsClass: false }
    );
    assert.deepEqual(extZero.recordedIssues, []);
    assert.equal(extZero.hasIssuesToCorrect, false);

    const zeroClean = normalizeCandidImprovementsWithPlusBullets(
      "Khi triển khai hàm xử lý sự kiện, con đã nắm ý tưởng nhưng nên luyện gõ lệnh đều tay hơn để giảm lỗi cú pháp nhỏ.",
      extZero
    );
    assert.equal(/^\s*\+\s+/m.test(zeroClean), false);
    assert.equal(/thẳng thắn/i.test(zeroClean), false);
    assert.ok(zeroClean.includes("luyện gõ lệnh đều tay hơn"));

    // P2 regression guard: normal pedagogical prose with `:` MUST be preserved 100% verbatim in Tier 0!
    const emptyZeroExtracted = {
      explicitClassroomBullets: [],
      recordedIssues: [],
      quickTagImprovementHints: [],
      hasIssuesToCorrect: false,
    };
    for (const colonPedagogicalSentence of [
      "Con cần cải thiện thêm ở các điểm: tốc độ gõ lệnh và cách đặt tên biến cho dễ hiểu.",
      "Để con tiến bộ hơn nữa, thầy gợi ý con luyện thêm: vòng lặp for lồng nhau và hàm có tham số.",
      "Để con làm chủ kiến thức hôm nay, con nên ôn lại hai nội dung chính: biến toàn cục và biến cục bộ.",
    ]) {
      assert.equal(
        normalizeCandidImprovementsWithPlusBullets(colonPedagogicalSentence, emptyZeroExtracted),
        colonPedagogicalSentence,
        `[NC-02/P2] Câu văn xuôi sư phạm có dấu ':' không được bị cắt phần trước dấu ':': ${colonPedagogicalSentence}`
      );
    }
    console.log("  -> PASS NC-02.");

    // =========================================================================
    // [NC-03] Tier 1 Uncounted (`Đi học muộn`, `Chưa hoàn thành BTVN`) — Mẫu 1
    // =========================================================================
    console.log("\n[NC-03] Kiểm tra Tầng 1 không đếm (Đi học muộn / Chưa hoàn thành BTVN) — Mẫu 1...");
    const extOneLate = extractRecordedIssuesForPrompt(
      "Cần lưu ý:\n+ Đi học muộn",
      ["✅ Tiếp thu tốt"],
      "LATE",
      { isRoboticsClass: false }
    );
    assert.deepEqual(extOneLate.recordedIssues, ["Đi học muộn"]);

    // 1. Owner's natural prose example passes through untouched!
    const sampleLateProse =
      "Hôm nay con **vào lớp hơi muộn** nên mất một chút thời gian bắt nhịp ở đầu buổi. Con cố gắng sắp xếp thời gian vào lớp đúng giờ hơn để theo kịp phần khởi động cùng cả lớp.";
    const normLateProse = normalizeCandidImprovementsWithPlusBullets(sampleLateProse, extOneLate);
    assert.equal(normLateProse, sampleLateProse, "[NC-03] Văn xuôi tự nhiên 'vào lớp hơi muộn' phải được giữ nguyên");
    assert.equal(/^\s*\+\s+/m.test(normLateProse), false);
    assert.equal(/thẳng thắn|một số thói quen/i.test(normLateProse), false);

    // 2. Accidental old bullet + `"thẳng thắn"` + `"một số thói quen"` -> unwrapped cleanly into prose!
    const oldStyleLate =
      "Để con học tập hiệu quả và tiến bộ rõ rệt hơn, thầy xin trao đổi thẳng thắn một số thói quen con cần khắc phục:\n  + **Đi học muộn** nên mất chút thời gian ổn định đầu buổi.";
    const unwrappedLate = normalizeCandidImprovementsWithPlusBullets(oldStyleLate, extOneLate);
    assert.equal(/^\s*\+\s+/m.test(unwrappedLate), false, `[NC-03] 1 lỗi không được có dòng +:\n${unwrappedLate}`);
    assert.equal(/thẳng thắn|một số thói quen/i.test(unwrappedLate), false, `[NC-03] Phải bỏ câu dẫn cứng nhắc:\n${unwrappedLate}`);
    assert.ok(/đi học muộn/i.test(unwrappedLate), `[NC-03] Phải giữ nguyên lỗi đi học muộn:\n${unwrappedLate}`);

    // 3. Omitted by AI -> deterministically injected as warm contextual prose (0 `+ `)
    const omittedLate = normalizeCandidImprovementsWithPlusBullets(
      "Con nên kiểm tra lại biến trước khi chạy chương trình.",
      extOneLate
    );
    assert.equal(/^\s*\+\s+/m.test(omittedLate), false);
    assert.ok(/đi học muộn/i.test(omittedLate) && omittedLate.includes("bắt nhịp"), `[NC-03] Tự bổ sung ngữ cảnh đi học muộn:\n${omittedLate}`);

    // 4. Bare label only (`Chưa hoàn thành BTVN`) -> enriched into warm contextual prose
    const extOneBtvn = extractRecordedIssuesForPrompt(
      "Cần lưu ý:\n+ Chưa hoàn thành BTVN trước buổi học",
      ["✅ Tiếp thu tốt"],
      "PRESENT"
    );
    const bareBtvn = normalizeCandidImprovementsWithPlusBullets("**Chưa hoàn thành BTVN**.", extOneBtvn);
    assert.equal(/^\s*\+\s+/m.test(bareBtvn), false);
    assert.ok(/chưa hoàn thành BTVN/i.test(bareBtvn) && bareBtvn.length > 50, `[NC-03] Không để nhãn BTVN trơ trọi:\n${bareBtvn}`);

    // 5. Hallucinated count & smuggled 2nd issue in prose -> cleaned!
    const hallucinatedLate = normalizeCandidImprovementsWithPlusBullets(
      "Hôm nay con **vào lớp hơi muộn 3 lần** và chơi game trong giờ học.",
      extOneLate
    );
    assert.equal(/3 lần/i.test(hallucinatedLate), false, `[NC-03] Phải bỏ số lần bịa:\n${hallucinatedLate}`);
    assert.equal(/chơi game/i.test(hallucinatedLate), false, `[NC-03] Phải bỏ lỗi bịa chơi game:\n${hallucinatedLate}`);
    assert.ok(/đi học muộn|vào lớp hơi muộn/i.test(hallucinatedLate));

    // 6. P2 regression guard: Tier-1 extra pedagogical sentence with `:` MUST NOT be truncated!
    const tier1ColonProse =
      "Hôm nay con **đi học muộn** nên mất khởi động. Để con bắt kịp các bạn, con nên ôn lại hai phần: biến và vòng lặp.";
    assert.equal(
      normalizeCandidImprovementsWithPlusBullets(tier1ColonProse, extOneLate),
      tier1ColonProse,
      "[NC-03/P2] Câu sư phạm có dấu ':' ở Tầng 1 phải được giữ nguyên 100%"
    );

    // 7. P3(a) guard: AI negates the single recorded issue ("không đi học muộn") -> replaced with factual single-issue sentence!
    const negatedLateProse = normalizeCandidImprovementsWithPlusBullets(
      "Hôm nay con không đi học muộn và rất tập trung.",
      extOneLate
    );
    assert.equal(/không đi học muộn/i.test(negatedLateProse), false, `[NC-03/P3a] Không được giữ câu AI phủ định lỗi gốc:\n${negatedLateProse}`);
    assert.ok(/đi học muộn/i.test(negatedLateProse) && !/^\s*\+\s+/m.test(negatedLateProse));

    // 8. Round 2 P2 guard: standalone list lead-in ending with `:` in Tier-1 pure prose MUST be dropped (never emit `:.`)!
    for (const standaloneLead of [
      "Một số hạn chế con cần lưu ý:",
      "Một số điểm con cần lưu ý:",
      "Con cần lưu ý điểm sau:",
      "Thầy có vài góp ý:",
    ]) {
      const outLeadStrip = normalizeCandidImprovementsWithPlusBullets(
        `${standaloneLead}\nHôm nay con **đi học muộn** nên mất khởi động.`,
        extOneLate
      );
      assert.equal(
        outLeadStrip,
        "Hôm nay con **đi học muộn** nên mất khởi động.",
        `[NC-03/R2-P2] Phải bỏ dòng dẫn liệt kê '${standaloneLead}' và không bao giờ sinh dấu ':.': ${outLeadStrip}`
      );
      assert.equal(outLeadStrip.includes(":."), false);
    }
    console.log("  -> PASS NC-03.");

    // =========================================================================
    // [NC-04] Tier 1 Counted (`Nói chuyện riêng (2 lần)`) — Mẫu 2 Cách A
    // =========================================================================
    console.log("\n[NC-04] Kiểm tra Tầng 1 có đếm (Nói chuyện riêng 2 lần) — Mẫu 2 Cách A...");
    const extOneTalk2 = extractRecordedIssuesForPrompt(
      "Cần lưu ý:\n+ Nói chuyện riêng (2 lần)",
      ["✅ Tiếp thu tốt", "⌨️ Thao tác / Cú pháp còn chậm"],
      "PRESENT",
      { isRoboticsClass: false }
    );
    assert.deepEqual(extOneTalk2.recordedIssues, ["Nói chuyện riêng (2 lần)"]);

    // 1. Owner's Mẫu 2 Cách A prose passes through untouched!
    const sampleTalkProse =
      "Trong giờ thực hành hôm nay con còn **nói chuyện riêng 2 lần** khiến nhịp làm bài bị ngắt quãng, đồng thời thao tác gõ câu lệnh điều kiện vẫn hơi chậm nên cần luyện thêm cho quen tay.";
    const normTalkProse = normalizeCandidImprovementsWithPlusBullets(sampleTalkProse, extOneTalk2);
    assert.equal(normTalkProse, sampleTalkProse);
    assert.equal(/^\s*\+\s+/m.test(normTalkProse), false);
    assert.equal(/thẳng thắn/i.test(normTalkProse), false);

    // 2. AI alters `2` -> `1` in prose -> deterministically repaired back to `2 lần`!
    const alteredTalk1 = normalizeCandidImprovementsWithPlusBullets(
      "Trong giờ thực hành hôm nay con còn **nói chuyện riêng 1 lần** khiến nhịp làm bài bị ngắt quãng.",
      extOneTalk2
    );
    assert.ok(alteredTalk1.includes("2 lần"), `[NC-04] Phải sửa ngược '1 lần' -> '2 lần':\n${alteredTalk1}`);
    assert.equal(alteredTalk1.includes("1 lần"), false);
    assert.equal(/^\s*\+\s+/m.test(alteredTalk1), false);

    // 3. AI softens `2` -> `"nhiều lần"` in prose -> deterministically repaired back to `2 lần`!
    const softenedTalkMany = normalizeCandidImprovementsWithPlusBullets(
      "Trong giờ thực hành hôm nay con còn **nói chuyện riêng nhiều lần** khiến nhịp làm bài bị ngắt quãng.",
      extOneTalk2
    );
    assert.ok(softenedTalkMany.includes("2 lần"), `[NC-04] Phải sửa ngược 'nhiều lần' -> '2 lần':\n${softenedTalkMany}`);
    assert.equal(/nhiều lần/i.test(softenedTalkMany), false);

    // 4. AI drops count completely in prose -> deterministically inserts `2 lần`!
    const droppedCountTalk = normalizeCandidImprovementsWithPlusBullets(
      "Trong giờ thực hành hôm nay con còn **nói chuyện riêng** khiến nhịp làm bài bị ngắt quãng.",
      extOneTalk2
    );
    assert.ok(droppedCountTalk.includes("2 lần"), `[NC-04] Phải tự bổ sung lại '2 lần':\n${droppedCountTalk}`);
    console.log("  -> PASS NC-04.");

    // =========================================================================
    // [NC-05] Tier 2 (`>= 2` issues) — Mẫu 3
    // =========================================================================
    console.log("\n[NC-05] Kiểm tra Tầng 2 (>= 2 lỗi) — Mẫu 3 (0 thẳng thắn, 0 nhãn trơ, 0 bỏ sót)...");
    const extThree = extractRecordedIssuesForPrompt(
      "Cần lưu ý:\n+ Đi học muộn\n+ Chưa hoàn thành BTVN trước buổi học\n+ Nói chuyện riêng (2 lần)",
      ["✅ Tiếp thu tốt"],
      "LATE",
      { isRoboticsClass: false }
    );

    // 1. Owner's warm collaborative lead-in preserved verbatim + bare bullets enriched + missing issue repaired!
    const warmLead =
      "Để con theo kịp tiến độ hoàn thiện sản phẩm tốt hơn, con cần khắc phục một số hạn chế trong buổi hôm nay:";
    const multiOut = normalizeCandidImprovementsWithPlusBullets(
      [
        warmLead,
        "  + **Đi học muộn**", // Bare label! Must be enriched with brief context!
        "  + **Nói chuyện riêng (1 lần)**", // Bare label + wrong count (1 -> 2)!
        // Omitted Chưa hoàn thành BTVN! Must be repaired!
        "  + **Tự ý rời khỏi chỗ ngồi (3 lần)** làm ảnh hưởng lớp.", // Hallucinated! Must be stripped!
      ].join("\n"),
      extThree
    );
    assert.ok(multiOut.startsWith(warmLead), `[NC-05] Phải giữ nguyên câu dẫn ấm áp hợp tác:\n${multiOut}`);
    assert.equal(/thẳng thắn/i.test(multiOut), false, `[NC-05] Tuyệt đối không có từ 'thẳng thắn':\n${multiOut}`);
    assert.equal(multiOut.includes("rời khỏi chỗ ngồi"), false, "[NC-05] Phải xóa lỗi bịa");

    const multiBullets = extractPlusIssueLines(multiOut);
    assert.equal(multiBullets.length, 3, `[NC-05] Phải có đủ đúng 3 dòng +:\n${multiOut}`);
    assert.ok(multiOut.includes("\n  + **Đi học muộn**"), `[NC-05] Phải giữ đúng thụt lề 2 dấu cách '\\n  + ':\n${multiOut}`);
    for (const b of multiBullets) {
      assert.ok(
        b.plainLabel.split(/\s+/).length >= 7,
        `[NC-05] Không dòng lỗi nào được là nhãn trơ trọi: "${b.plainLabel}"`
      );
    }
    assert.ok(multiOut.includes("Nói chuyện riêng (2 lần)"), `[NC-05] Phải sửa ngược (1 lần) -> (2 lần):\n${multiOut}`);
    assert.ok(multiOut.includes("Chưa hoàn thành BTVN"), `[NC-05] Phải bổ sung lỗi BTVN bị AI bỏ sót:\n${multiOut}`);

    // 2. Legacy `"thẳng thắn"` lead-in on `>= 2` issues MUST be stripped/replaced cleanly!
    const legacyLeadCleaned = normalizeCandidImprovementsWithPlusBullets(
      [
        "Để con học tập hiệu quả và tiến bộ rõ rệt hơn, thầy xin trao đổi thẳng thắn một số thói quen con cần khắc phục:",
        "  + **Đi học muộn** nên bỏ lỡ phần khởi động đầu buổi.",
        "  + **Chưa hoàn thành BTVN** nên cần ôn lại kiến thức buổi trước.",
        "  + **Nói chuyện riêng 2 lần** khiến nhịp thực hành bị ngắt quãng.",
      ].join("\n"),
      extThree
    );
    assert.equal(/thẳng thắn/i.test(legacyLeadCleaned), false, `[NC-05] Phải gỡ bỏ từ 'thẳng thắn':\n${legacyLeadCleaned}`);
    assert.ok(
      legacyLeadCleaned.includes("khắc phục một số hạn chế trong buổi hôm nay:"),
      `[NC-05] Câu dẫn mặc định phải là bản ấm áp hợp tác mới:\n${legacyLeadCleaned}`
    );
    assert.ok(
      legacyLeadCleaned.includes("Nói chuyện riêng 2 lần"),
      `[NC-05] Chấp nhận cách viết tự nhiên '2 lần' đúng số lần trên dòng lỗi:\n${legacyLeadCleaned}`
    );
    console.log("  -> PASS NC-05.");

    // =========================================================================
    // [NC-06] Batch + Diversify Prompts & Metadata (0 `"thẳng thắn"`, 0 PII)
    // =========================================================================
    console.log("\n[NC-06] Kiểm tra Batch Prompt, Diversify Prompt, metadata phân tầng & Top 3 tự nhiên...");
    const classId = "VT-C4K-JSA49";
    const sessionId = `${classId}_SESS_4`;
    classSessionRepo.upsert({
      classId,
      className: classId,
      sessionId,
      sessionNumber: 4,
      topic: "Thiết kế giao diện sản phẩm với Flexbox",
      date: "19/12/2026",
    });
    const batchRoster = [
      { studentId: "STU_49_0", fullName: "Nguyễn Minh Khôi" },
      { studentId: "STU_49_1", fullName: "Trần Bảo Ngọc" },
      { studentId: "STU_49_2", fullName: "Lê Hoàng Nam" },
      { studentId: "STU_49_3", fullName: "Phạm Gia Huy" },
    ];
    for (const s of batchRoster) {
      studentRepo.upsert({ studentId: s.studentId, classId, fullName: s.fullName, isActive: 1 });
    }

    const capturedPrompts: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: any, init?: any) => {
      const parsedBody = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
      const promptText = parsedBody?.contents?.[0]?.parts?.[0]?.text || "";
      capturedPrompts.push(promptText);

      // Trigger diversifyPrompt on call 1 by duplicating STUDENT_01 & STUDENT_02 strengths
      const payload =
        capturedPrompts.length === 1
          ? {
              feedbacks: [
                {
                  anonymousId: "STUDENT_01",
                  strengths:
                    "Con nắm rất vững bố cục **Flexbox**, hoàn thành gọn gàng phần khung giao diện và xuất sắc dẫn đầu lớp hôm nay với **6 sao thưởng** cùng **Huy hiệu Top 3**.",
                  improvements:
                    "Con có thể thử sức thêm hiệu ứng chuyển động mượt cho các nút bấm để giao diện sinh động hơn.",
                  actionPlan:
                    "Ba mẹ động viên con **thử tối ưu thêm bố cục hiển thị trên màn hình nhỏ** tại nhà.",
                  formattedFullComment:
                    "- **Điểm mạnh của học viên:** Con nắm rất vững bố cục **Flexbox**, hoàn thành gọn gàng phần khung giao diện và xuất sắc dẫn đầu lớp hôm nay với **6 sao thưởng** cùng **Huy hiệu Top 3**.\n\n- **Điểm cần cải thiện:** Con có thể thử sức thêm hiệu ứng chuyển động mượt cho các nút bấm để giao diện sinh động hơn.\n\n- **Lời khuyên:** Ba mẹ động viên con **thử tối ưu thêm bố cục hiển thị trên màn hình nhỏ** tại nhà.",
                },
                {
                  anonymousId: "STUDENT_02",
                  // Identical strengths on purpose to trigger diversifyPrompt!
                  strengths:
                    "Con nắm rất vững bố cục **Flexbox**, hoàn thành gọn gàng phần khung giao diện và xuất sắc dẫn đầu lớp hôm nay với **6 sao thưởng** cùng **Huy hiệu Top 3**.",
                  improvements:
                    "Hôm nay con **vào lớp hơi muộn** nên mất một chút thời gian bắt nhịp ở đầu buổi.",
                  actionPlan:
                    "Ba mẹ hỗ trợ con **sắp xếp thời gian vào lớp đúng giờ** và khích lệ con tiếp tục hoàn thiện **bố cục sản phẩm Flexbox**.",
                  formattedFullComment:
                    "- **Điểm mạnh của học viên:** Con nắm rất vững bố cục **Flexbox**, hoàn thành gọn gàng phần khung giao diện và xuất sắc dẫn đầu lớp hôm nay với **6 sao thưởng** cùng **Huy hiệu Top 3**.\n\n- **Điểm cần cải thiện:** Hôm nay con **vào lớp hơi muộn** nên mất một chút thời gian bắt nhịp ở đầu buổi.\n\n- **Lời khuyên:** Ba mẹ hỗ trợ con **sắp xếp thời gian vào lớp đúng giờ** và khích lệ con tiếp tục hoàn thiện **bố cục sản phẩm Flexbox**.",
                },
                {
                  anonymousId: "STUDENT_03",
                  strengths:
                    "Con biết cách căn chỉnh các khối bằng **Flexbox** và chủ động thử nghiệm màu sắc cho phần tiêu đề.",
                  improvements:
                    "Trong giờ thực hành hôm nay con còn **nói chuyện riêng 2 lần** khiến nhịp làm bài bị ngắt quãng.",
                  actionPlan:
                    "Ba mẹ nhắc con **giữ sự tập trung trong lúc thực hành** để hoàn thành sản phẩm trọn vẹn hơn.",
                  formattedFullComment:
                    "- **Điểm mạnh của học viên:** Con biết cách căn chỉnh các khối bằng **Flexbox** và chủ động thử nghiệm màu sắc cho phần tiêu đề.\n\n- **Điểm cần cải thiện:** Trong giờ thực hành hôm nay con còn **nói chuyện riêng 2 lần** khiến nhịp làm bài bị ngắt quãng.\n\n- **Lời khuyên:** Ba mẹ nhắc con **giữ sự tập trung trong lúc thực hành** để hoàn thành sản phẩm trọn vẹn hơn.",
                },
                {
                  anonymousId: "STUDENT_04",
                  strengths:
                    "Khi có thầy gợi ý từng bước, con đã tạo được khung **Flexbox cơ bản** theo đúng mẫu bài.",
                  improvements:
                    "Để con theo kịp tiến độ hoàn thiện sản phẩm tốt hơn, con cần khắc phục một số hạn chế trong buổi hôm nay:\n  + **Đi học muộn** nên bỏ lỡ phần ôn bài đầu giờ.\n  + **Chưa hoàn thành BTVN** trước buổi học nên cần củng cố lại kiến thức cũ.\n  + **Nói chuyện riêng (2 lần)** làm gián đoạn quá trình làm bài.",
                  actionPlan:
                    "Nhờ ba mẹ nhắc con **vào lớp đúng giờ**, **hoàn thành đủ BTVN** và rèn thói quen tập trung khi thực hành.",
                  formattedFullComment:
                    "- **Điểm mạnh của học viên:** Khi có thầy gợi ý từng bước, con đã tạo được khung **Flexbox cơ bản** theo đúng mẫu bài.\n\n- **Điểm cần cải thiện:** Để con theo kịp tiến độ hoàn thiện sản phẩm tốt hơn, con cần khắc phục một số hạn chế trong buổi hôm nay:\n  + **Đi học muộn** nên bỏ lỡ phần ôn bài đầu giờ.\n  + **Chưa hoàn thành BTVN** trước buổi học nên cần củng cố lại kiến thức cũ.\n  + **Nói chuyện riêng (2 lần)** làm gián đoạn quá trình làm bài.\n\n- **Lời khuyên:** Nhờ ba mẹ nhắc con **vào lớp đúng giờ**, **hoàn thành đủ BTVN** và rèn thói quen tập trung khi thực hành.",
                },
              ],
            }
          : {
              feedbacks: [
                {
                  anonymousId: "STUDENT_02",
                  strengths:
                    "Con xây dựng bố cục **Flexbox** rất chắc tay, tích cực giơ tay xây dựng bài và góp mặt trong **Top 3 học viên tiêu biểu** với **5 sao thưởng**.",
                  improvements:
                    "Hôm nay con **vào lớp hơi muộn** nên mất một chút thời gian bắt nhịp ở đầu buổi.",
                  actionPlan:
                    "Ba mẹ hỗ trợ con **sắp xếp thời gian vào lớp đúng giờ** và khích lệ con tiếp tục hoàn thiện **bố cục sản phẩm Flexbox**.",
                  formattedFullComment:
                    "- **Điểm mạnh của học viên:** Con xây dựng bố cục **Flexbox** rất chắc tay, tích cực giơ tay xây dựng bài và góp mặt trong **Top 3 học viên tiêu biểu** với **5 sao thưởng**.\n\n- **Điểm cần cải thiện:** Hôm nay con **vào lớp hơi muộn** nên mất một chút thời gian bắt nhịp ở đầu buổi.\n\n- **Lời khuyên:** Ba mẹ hỗ trợ con **sắp xếp thời gian vào lớp đúng giờ** và khích lệ con tiếp tục hoàn thiện **bố cục sản phẩm Flexbox**.",
                },
              ],
            };
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as any;

    let batchRes: Awaited<ReturnType<typeof CommentGenerator.generateBatchComments>> = [];
    try {
      batchRes = await CommentGenerator.generateBatchComments(
        {
          classId,
          classCode: classId,
          sessionId,
          sessionNumber: 4,
          topic: "Thiết kế giao diện sản phẩm với Flexbox",
          keyKnowledge: ["Display flex", "Căn chỉnh justify-content & align-items"],
        },
        [
          {
            studentId: "STU_49_0",
            fullName: "Nguyễn Minh Khôi",
            isActive: true,
            attendanceStatus: "PRESENT",
            quickTags: ["✅ Tiếp thu tốt", "💡 Vận dụng & Sáng tạo tốt"],
            teacherNote:
              "Trong giờ: phát biểu xây dựng bài (4 lần), hoàn thành tốt bài thực hành (2 lần) — đạt 6 sao (nhận Huy hiệu Top 3 học viên xuất sắc nhất lớp).",
          },
          {
            studentId: "STU_49_1",
            fullName: "Trần Bảo Ngọc",
            isActive: true,
            attendanceStatus: "LATE",
            quickTags: ["✅ Tiếp thu tốt", "🙋 Hăng hái phát biểu"],
            teacherNote:
              "Trong giờ: phát biểu xây dựng bài (3 lần), hoàn thành tốt bài thực hành (2 lần) — đạt 5 sao (nhận Huy hiệu Top 3 học viên xuất sắc nhất lớp).\nCần lưu ý:\n+ Đi học muộn",
          },
          {
            studentId: "STU_49_2",
            fullName: "Lê Hoàng Nam",
            isActive: true,
            attendanceStatus: "PRESENT",
            quickTags: ["✅ Tiếp thu tốt"],
            teacherNote: "Cần lưu ý:\n+ Nói chuyện riêng (2 lần)",
          },
          {
            studentId: "STU_49_3",
            fullName: "Phạm Gia Huy",
            isActive: true,
            attendanceStatus: "LATE",
            quickTags: ["🐢 Tiếp thu chậm"],
            teacherNote:
              "Cần lưu ý:\n+ Đi học muộn\n+ Chưa hoàn thành BTVN trước buổi học\n+ Nói chuyện riêng (2 lần)",
          },
        ]
      );
    } finally {
      globalThis.fetch = origFetch;
    }

    assert.equal(capturedPrompts.length, 2, "[NC-06] Phải gọi cả batch prompt và diversifyPrompt");
    for (const [idx, p] of capturedPrompts.entries()) {
      assert.equal(
        /thẳng\s+thắn/i.test(p),
        false,
        `[NC-06] Prompt #${idx + 1} TUYỆT ĐỐI không được chứa từ 'thẳng thắn'!`
      );
      assert.ok(
        p.includes("sao tiên tiến"),
        `[NC-06] Prompt #${idx + 1} phải nhắc cấm cụm từ bịa 'sao tiên tiến'`
      );
      for (const s of batchRoster) {
        assert.equal(p.includes(s.fullName), false, `[NC-06] Prompt #${idx + 1} không rò PII '${s.fullName}'`);
      }
    }

    const [mainPrompt] = capturedPrompts;
    assert.ok(mainPrompt.includes('"improvementsFormatMode": "PROSE_NO_ISSUES"'));
    assert.ok(mainPrompt.includes('"improvementsFormatMode": "SINGLE_ISSUE_NATURAL_PROSE"'));
    assert.ok(mainPrompt.includes('"improvementsFormatMode": "MULTI_ISSUE_SUB_BULLETS"'));
    assert.ok(mainPrompt.includes('"kind": "attendance_preparation"'));
    assert.ok(mainPrompt.includes('"kind": "in_class_conduct"'));

    const r0 = batchRes.find((r) => r.studentId === "STU_49_0")!;
    const r1 = batchRes.find((r) => r.studentId === "STU_49_1")!;
    const r2 = batchRes.find((r) => r.studentId === "STU_49_2")!;
    const r3 = batchRes.find((r) => r.studentId === "STU_49_3")!;

    assert.equal(/^\s*\+\s+/m.test(r0.improvements), false, "[NC-06] 0 lỗi -> 0 dòng +");
    assert.equal(/^\s*\+\s+/m.test(r1.improvements), false, "[NC-06] 1 lỗi Đi học muộn -> văn xuôi 0 dòng +");
    assert.ok(r1.improvements.includes("vào lớp hơi muộn"));
    assert.equal(/^\s*\+\s+/m.test(r2.improvements), false, "[NC-06] 1 lỗi Nói chuyện riêng 2 lần -> văn xuôi 0 dòng +");
    assert.ok(r2.improvements.includes("nói chuyện riêng 2 lần"));
    assert.equal(extractPlusIssueLines(r3.improvements).length, 3, "[NC-06] 3 lỗi -> đúng 3 dòng +");
    assert.equal(/thẳng thắn/i.test(r3.formattedFullComment), false);
    console.log("  -> PASS NC-06.");

    // =========================================================================
    // [NC-07] QC Guard & AI Quick Fix (1-issue prose rewrite + >=2-issue lock)
    // =========================================================================
    console.log("\n[NC-07] Kiểm tra QC Guard & validateAiQuickFixProposal / generateQuickFixProposal...");

    // 1. Legacy saved comment with `"thẳng thắn"` MUST NOT trigger false-positive NEGATIVE_TONE warning!
    const legacyCandidComment = [
      "- **Điểm mạnh của học viên:** Con hiểu tốt bài học Flexbox và hoàn thành bài thực hành cơ bản.",
      "",
      "- **Điểm cần cải thiện:** Để con học tập hiệu quả hơn, thầy xin trao đổi thẳng thắn một số thói quen con cần khắc phục:",
      "  + **Đi học muộn** nên mất chút thời gian bắt nhịp đầu giờ.",
      "  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
      "",
      "- **Lời khuyên:** Nhờ ba mẹ nhắc con **vào lớp đúng giờ** và **tập trung hơn trong giờ học**.",
    ].join("\n");
    const legacyQc = inspectSessionCommentQc({
      commentText: legacyCandidComment,
      attendanceStatus: "LATE",
      isActive: true,
      sessionNumber: 4,
      classCode: classId,
    });
    assert.equal(
      legacyQc.warnings.some((w) => w.code === "NEGATIVE_TONE"),
      false,
      "[NC-07] Không được báo cảnh báo giả NEGATIVE_TONE trên bản lưu cũ chứa 'thẳng thắn'"
    );

    // Harsh phrases STILL blocked!
    const harshQc = inspectSessionCommentQc({
      commentText: legacyCandidComment.replace(
        "Để con học tập hiệu quả hơn, thầy xin trao đổi thẳng thắn một số thói quen con cần khắc phục:",
        "Hôm nay ý thức kỷ luật của con chưa tốt, cần chấn chỉnh ngay:"
      ),
      attendanceStatus: "LATE",
      isActive: true,
      sessionNumber: 4,
      classCode: classId,
    });
    assert.ok(
      harshQc.warnings.some((w) => w.code === "NEGATIVE_TONE"),
      "[NC-07] Cụm từ nặng nề ('cần chấn chỉnh ngay', 'ý thức kỷ luật chưa tốt') vẫn phải bị cảnh báo"
    );

    // 2. Single-issue (1 locked issue) prose rewrite in `validateAiQuickFixProposal`
    const origOneTalkBullet = [
      "- **Điểm mạnh của học viên:** Con hiểu tốt mạch Đićn cơ bản và hoàn thành bài thực hành.",
      "",
      "- **Điểm cần cải thiện:** Thầy trao đổi:",
      "  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
      "",
      "- **Lời khuyên:** Ba mẹ nhắc con **giữ tập trung trong giờ thực hành**.",
    ].join("\n");

    // 2a. Valid prose rewrite (no `+ `, natural `2 lần`) -> ACCEPTED!
    const qf1ValidProse = validateAiQuickFixProposal({
      originalText: origOneTalkBullet,
      proposedText: [
        "- **Điểm mạnh của học viên:** Con hiểu tốt mạch Điện cơ bản và hoàn thành bài thực hành.",
        "",
        "- **Điểm cần cải thiện:** Trong giờ thực hành hôm nay con còn **nói chuyện riêng 2 lần** khiến nhịp làm bài bị ngắt quãng.",
        "",
        "- **Lời khuyên:** Ba mẹ nhắc con **giữ tập trung trong giờ thực hành**.",
      ].join("\n"),
      lockedIssues: ["Nói chuyện riêng (2 lần)"],
      targetFullName: "Lê Hoàng Nam",
      peerStudentNames: ["Nguyễn Minh Khôi", "Trần Bảo Ngọc"],
    });
    assert.equal(
      qf1ValidProse.valid,
      true,
      `[NC-07] Quick Fix viết lại 1 lỗi sang văn xuôi tự nhiên phải HỢP LỆ (lỗi: ${qf1ValidProse.reasons.join("; ")})`
    );

    // 2b. Valid prose rewrite for uncounted `Đi học muộn` (`vào lớp hơi muộn`) + benign mention of `bài tập về nhà` -> ACCEPTED!
    const origOneLateBullet = [
      "- **Điểm mạnh của học viên:** Con hoàn thành tốt bài mạch Đićn và phát biểu tích cực.",
      "",
      "- **Điểm cần cải thiện:** Thầy lưu ý:",
      "  + **Đi học muộn** nên bắt nhịp chậm đầu buổi.",
      "",
      "- **Lời khuyên:** Ba mẹ hỗ trợ con **vào lớp đúng giờ** và tiếp tục luyện tập tại nhà.",
    ].join("\n");
    const qf1LateValidProse = validateAiQuickFixProposal({
      originalText: origOneLateBullet,
      proposedText: [
        "- **Điểm mạnh của học viên:** Con hoàn thành tốt bài mạch Điện và phát biểu tích cực.",
        "",
        "- **Điểm cần cải thiện:** Hôm nay con **vào lớp hơi muộn** nên mất một chút thời gian bắt nhịp ở đầu buổi. Con cũng có thể xem lại bài tập về nhà nâng cao để thành thạo hơn.",
        "",
        "- **Lời khuyên:** Ba mẹ hỗ trợ con **vào lớp đúng giờ** và tiếp tục luyện tập tại nhà.",
      ].join("\n"),
      lockedIssues: ["Đi học muộn"],
      targetFullName: "Trần Bảo Ngọc",
    });
    assert.equal(
      qf1LateValidProse.valid,
      true,
      `[NC-07] Quick Fix viết lại 'vào lớp hơi muộn' + 'xem lại bài tập về nhà' phải HỢP LỆ (lỗi: ${qf1LateValidProse.reasons.join("; ")})`
    );

    // 2c. Dropped issue in 1-issue prose -> REJECTED (`DROPPED_ISSUE_BULLET`)
    const qf1Dropped = validateAiQuickFixProposal({
      originalText: origOneTalkBullet,
      proposedText: [
        "- **Điểm mạnh của học viên:** Con hiểu tốt mạch Điện cơ bản và hoàn thành bài thực hành.",
        "",
        "- **Điểm cần cải thiện:** Con cần chủ động rà soát kỹ hơn khi hoàn thiện bài tập.",
        "",
        "- **Lời khuyên:** Ba mẹ nhắc con **giữ tập trung trong giờ thực hành**.",
      ].join("\n"),
      lockedIssues: ["Nói chuyện riêng (2 lần)"],
    });
    assert.equal(qf1Dropped.valid, false);
    assert.ok(qf1Dropped.codes.includes("DROPPED_ISSUE_BULLET"));

    // 2d. Negated issue (`không nói chuyện riêng`) -> REJECTED (`DROPPED_ISSUE_BULLET`)
    const qf1Negated = validateAiQuickFixProposal({
      originalText: origOneTalkBullet,
      proposedText: [
        "- **Điểm mạnh của học viên:** Con hiểu tốt mạch Điện cơ bản và hoàn thành bài thực hành.",
        "",
        "- **Điểm cần cải thiện:** Hôm nay con không nói chuyện riêng 2 lần và học khá ổn.",
        "",
        "- **Lời khuyên:** Ba mẹ nhắc con **giữ tập trung trong giờ thực hành**.",
      ].join("\n"),
      lockedIssues: ["Nói chuyện riêng (2 lần)"],
    });
    assert.equal(qf1Negated.valid, false);
    assert.ok(qf1Negated.codes.includes("DROPPED_ISSUE_BULLET"));

    // 2d-bis (P3b): BTVN positive contradiction + benign second mention ("ôn lại bài tập về nhà") -> REJECTED!
    const origOneBtvnBullet = [
      "- **Điểm mạnh của học viên:** Con hiểu tốt mạch Đićn cơ bản và hoàn thành bài thực hành.",
      "",
      "- **Điểm cần cải thiện:** Thầy lưu ý:",
      "  + **Chưa hoàn thành BTVN trước buổi học** nên cần ôn lại bài cũ.",
      "",
      "- **Lời khuyên:** Ba mẹ nhắc con **hoàn thành BTVN đầy đủ** trước buổi học tới.",
    ].join("\n");
    const qf1BtvnContradict = validateAiQuickFixProposal({
      originalText: origOneBtvnBullet,
      proposedText: [
        "- **Điểm mạnh của học viên:** Con hiểu tốt mạch Điện cơ bản và hoàn thành bài thực hành.",
        "",
        "- **Điểm cần cải thiện:** Hôm nay con đã hoàn thành BTVN đầy đủ, con nên ôn lại bài tập về nhà phần vòng lặp.",
        "",
        "- **Lời khuyên:** Ba mẹ nhắc con **hoàn thành BTVN đầy đủ** trước buổi học tới.",
      ].join("\n"),
      lockedIssues: ["Chưa hoàn thành BTVN trước buổi học"],
    });
    assert.equal(
      qf1BtvnContradict.valid,
      false,
      "[NC-07/P3b] Mâu thuẫn 'đã hoàn thành BTVN đầy đủ' + 'ôn lại bài tập về nhà' phải bị từ chối!"
    );
    assert.ok(qf1BtvnContradict.codes.includes("DROPPED_ISSUE_BULLET"));

    // 2e. Altered count (`2 -> 1`, `2 -> nhiều lần`, omitted) in 1-issue prose -> REJECTED (`ALTERED_ISSUE_COUNT`)
    for (const badTalkPhrase of [
      "nói chuyện riêng 1 lần",
      "nói chuyện riêng nhiều lần",
      "nói chuyện riêng",
    ]) {
      const res = validateAiQuickFixProposal({
        originalText: origOneTalkBullet,
        proposedText: [
          "- **Điểm mạnh của học viên:** Con hiểu tốt mạch Điện cơ bản và hoàn thành bài thực hành.",
          "",
          `- **Điểm cần cải thiện:** Trong giờ thực hành hôm nay con còn **${badTalkPhrase}** khiến nhịp làm bài bị ngắt quãng.`,
          "",
          "- **Lời khuyên:** Ba mẹ nhắc con **giữ tập trung trong giờ thực hành**.",
        ].join("\n"),
        lockedIssues: ["Nói chuyện riêng (2 lần)"],
      });
      assert.equal(res.valid, false, `[NC-07] '${badTalkPhrase}' phải bị từ chối`);
      assert.ok(res.codes.includes("ALTERED_ISSUE_COUNT"), `[NC-07] '${badTalkPhrase}' phải trả ALTERED_ISSUE_COUNT`);
    }

    // 2f. Invented count on uncounted 1-issue prose (`vào lớp muộn 2 lần`) -> REJECTED (`ALTERED_ISSUE_COUNT`)
    const qf1InventedCount = validateAiQuickFixProposal({
      originalText: origOneLateBullet,
      proposedText: [
        "- **Điểm mạnh của học viên:** Con hoàn thành tốt bài mạch Điện và phát biểu tích cực.",
        "",
        "- **Điểm cần cải thiện:** Hôm nay con **vào lớp muộn 2 lần** nên mất thời gian bắt nhịp.",
        "",
        "- **Lời khuyên:** Ba mẹ hỗ trợ con **vào lớp đúng giờ**.",
      ].join("\n"),
      lockedIssues: ["Đi học muộn"],
    });
    assert.equal(qf1InventedCount.valid, false);
    assert.ok(qf1InventedCount.codes.includes("ALTERED_ISSUE_COUNT"));

    // 2g. Invented 2nd discipline issue in 1-issue prose (`chơi game` or `chưa hoàn thành BTVN`) -> REJECTED (`INVENTED_ISSUE_BULLET`)
    const qf1InventedSecond = validateAiQuickFixProposal({
      originalText: origOneLateBullet,
      proposedText: [
        "- **Điểm mạnh của học viên:** Con hoàn thành tốt bài mạch Điện và phát biểu tích cực.",
        "",
        "- **Điểm cần cải thiện:** Hôm nay con **vào lớp hơi muộn** và còn **chơi game** trong giờ thực hành.",
        "",
        "- **Lời khuyên:** Ba mẹ hỗ trợ con **vào lớp đúng giờ**.",
      ].join("\n"),
      lockedIssues: ["Đi học muộn"],
    });
    assert.equal(qf1InventedSecond.valid, false);
    assert.ok(qf1InventedSecond.codes.includes("INVENTED_ISSUE_BULLET"));

    // 2h. Raw Quick Tag label in prose -> REJECTED (`RETAINED_RAW_QUICK_TAG_LABEL`)
    const qf1RawTagProse = validateAiQuickFixProposal({
      originalText: origOneLateBullet,
      proposedText: [
        "- **Điểm mạnh của học viên:** Con hoàn thành tốt bài mạch Điện và phát biểu tích cực.",
        "",
        "- **Điểm cần cải thiện:** Hôm nay con **vào lớp hơi muộn** nên bắt nhịp chậm; ngoài ra **Thao tác / Cú pháp còn chậm** khi viết bài.",
        "",
        "- **Lời khuyên:** Ba mẹ hỗ trợ con **vào lớp đúng giờ**.",
      ].join("\n"),
      lockedIssues: ["Đi học muộn"],
    });
    assert.equal(qf1RawTagProse.valid, false);
    assert.ok(qf1RawTagProse.codes.includes("RETAINED_RAW_QUICK_TAG_LABEL"));

    // 2i. PII leak in 1-issue prose -> REJECTED (`LEAKED_PEER_NAME`, `LEAKED_PHONE`)
    const qf1PiiLeak = validateAiQuickFixProposal({
      originalText: origOneTalkBullet,
      proposedText: [
        "- **Điểm mạnh của học viên:** Con hiểu tốt mạch Điện cơ bản và hoàn thành bài thực hành.",
        "",
        "- **Điểm cần cải thiện:** Trong giờ thực hành hôm nay con còn **nói chuyện riêng 2 lần** với Nguyễn Minh Khôi.",
        "",
        "- **Lời khuyên:** Ba mẹ liên hệ 0912345678 để phối hợp cùng thầy.",
      ].join("\n"),
      lockedIssues: ["Nói chuyện riêng (2 lần)"],
      targetFullName: "Lê Hoàng Nam",
      peerStudentNames: ["Nguyễn Minh Khôi"],
    });
    assert.equal(qf1PiiLeak.valid, false);
    assert.ok(qf1PiiLeak.codes.includes("LEAKED_PEER_NAME"));
    assert.ok(qf1PiiLeak.codes.includes("LEAKED_PHONE"));

    // 3. Multi-issue (`>= 2` locked issues): accepts BOTH `(2 lần)` and `2 lần`, rejects altered/missing/invented!
    const origMulti = [
      "- **Điểm mạnh của học viên:** Con hiểu tốt phần mạch Đićn cơ bản.",
      "",
      "- **Điểm cần cải thiện:** Hôm nay ý thức kỷ luật của con chưa tốt, cần chấn chỉnh ngay:",
      "  + **Đi học muộn** nên bắt nhịp chậm.",
      "  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
      "",
      "- **Lời khuyên:** Ba mẹ nhắc con **đi học đúng giờ** và **giữ tập trung**.",
    ].join("\n");

    const qfMultiPlainCountOk = validateAiQuickFixProposal({
      originalText: origMulti,
      proposedText: [
        "- **Điểm mạnh của học viên:** Con hiểu tốt phần mạch Điện cơ bản.",
        "",
        "- **Điểm cần cải thiện:** Để con theo kịp tiến độ học tập tốt hơn, con cần khắc phục một số hạn chế trong buổi hôm nay:",
        "  + **Đi học muộn** nên bắt nhịp chậm đầu buổi.",
        "  + **Nói chuyện riêng 2 lần** làm gián đoạn nhịp học.",
        "",
        "- **Lời khuyên:** Ba mẹ nhắc con **đi học đúng giờ** và **giữ tập trung**.",
      ].join("\n"),
      lockedIssues: ["Đi học muộn", "Nói chuyện riêng (2 lần)"],
    });
    assert.equal(
      qfMultiPlainCountOk.valid,
      true,
      `[NC-07] >=2 lỗi chấp nhận cả '2 lần' không ngoặc (lỗi: ${qfMultiPlainCountOk.reasons.join("; ")})`
    );

    const qfMultiAlteredReject = validateAiQuickFixProposal({
      originalText: origMulti,
      proposedText: [
        "- **Điểm mạnh của học viên:** Con hiểu tốt phần mạch Điện cơ bản.",
        "",
        "- **Điểm cần cải thiện:** Để con theo kịp tiến độ học tập tốt hơn, con cần khắc phục một số hạn chế trong buổi hôm nay:",
        "  + **Đi học muộn** nên bắt nhịp chậm đầu buổi.",
        "  + **Nói chuyện riêng 1 lần** làm gián đoạn nhịp học.",
        "",
        "- **Lời khuyên:** Ba mẹ nhắc con **đi học đúng giờ** và **giữ tập trung**.",
      ].join("\n"),
      lockedIssues: ["Đi học muộn", "Nói chuyện riêng (2 lần)"],
    });
    assert.equal(qfMultiAlteredReject.valid, false);
    assert.ok(qfMultiAlteredReject.codes.includes("ALTERED_ISSUE_COUNT"));

    // 4. E2E `CommentGenerator.generateQuickFixProposal`:
    //    (a) 1-issue prose rewrite succeeds with 0 SQLite writes & 0 `"thẳng thắn"` in quickFixPrompt!
    //    (b) 1-issue prose draft count conflict (`2 lần` in prose vs `(4 lần)` in teacherNote) rejects with 0 Gemini calls!
    sessionFeedbackRepo.upsert({
      classId,
      sessionId,
      studentId: "STU_49_2",
      attendanceStatus: "PRESENT",
      quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
      teacherNote: "Cần lưu ý:\n+ Nói chuyện riêng (2 lần)",
      strengths: "ORIG_S",
      improvements: "ORIG_I",
      actionPlan: "ORIG_A",
      finalText: origOneTalkBullet,
      status: "DRAFT",
      versionMetaJson: JSON.stringify({ rowVer: 1, fields: {} }),
    });
    const dbSnapBefore = JSON.stringify(sessionFeedbackRepo.findOne(classId, sessionId, "STU_49_2"));

    let capturedQfPrompt = "";
    let qfGeminiCalls = 0;
    globalThis.fetch = (async (_input: any, init?: any) => {
      qfGeminiCalls++;
      const parsedBody = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
      capturedQfPrompt = parsedBody?.contents?.[0]?.parts?.[0]?.text || "";
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      strengths: "Con hiểu tốt mạch Điện cơ bản và hoàn thành bài thực hành.",
                      improvements:
                        "Trong giờ thực hành hôm nay con còn **nói chuyện riêng 2 lần** khiến nhịp làm bài bị ngắt quãng.",
                      actionPlan: "Ba mẹ nhắc con **giữ tập trung trong giờ thực hành**.",
                      formattedFullComment:
                        "- **Điểm mạnh của học viên:** Con hiểu tốt mạch Điện cơ bản và hoàn thành bài thực hành.\n\n- **Điểm cần cải thiện:** Trong giờ thực hành hôm nay con còn **nói chuyện riêng 2 lần** khiến nhịp làm bài bị ngắt quãng.\n\n- **Lời khuyên:** Ba mẹ nhắc con **giữ tập trung trong giờ thực hành**.",
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as any;

    try {
      const e2eQfOk = await CommentGenerator.generateQuickFixProposal({
        classId,
        classCode: classId,
        sessionId,
        sessionNumber: 4,
        topic: "Thiết kế giao diện sản phẩm với Flexbox",
        student: {
          studentId: "STU_49_2",
          fullName: "Lê Hoàng Nam",
          isActive: true,
          attendanceStatus: "PRESENT",
          quickTags: ["✅ Tiếp thu tốt"],
          teacherNote: "Cần lưu ý:\n+ Nói chuyện riêng (2 lần)",
          currentCommentText: origOneTalkBullet,
          expectedRowVer: 1,
        },
        allClassStudentNames: batchRoster.map((s) => s.fullName),
      });
      assert.equal(e2eQfOk.success, true, `[NC-07 E2E] Quick Fix văn xuôi 1 lỗi phải thành công: ${e2eQfOk.rejectedReason}`);
      assert.equal(qfGeminiCalls, 1);
      assert.equal(/thẳng\s+thắn/i.test(capturedQfPrompt), false, "[NC-07 E2E] quickFixPrompt không được chứa 'thẳng thắn'");
      assert.ok(capturedQfPrompt.includes('"improvementsFormatMode": "SINGLE_ISSUE_NATURAL_PROSE"'));
      assert.equal(/^\s*\+\s+/m.test(e2eQfOk.proposal?.improvements || ""), false);

      // 1-issue prose draft count conflict (`2 lần` in prose vs `(4 lần)` in teacherNote) -> 0 Gemini calls!
      const proseConflictDraft = [
        "- **Điểm mạnh của học viên:** Con hiểu tốt mạch Đićn cơ bản và hoàn thành bài thực hành.",
        "",
        "- **Điểm cần cải thiện:** Trong giờ thực hành hôm nay con còn **nói chuyện riêng 2 lần** khiến nhịp làm bài bị ngắt quãng.",
        "",
        "- **Lời khuyên:** Ba mẹ nhắc con **giữ tập trung trong giờ thực hành**.",
      ].join("\n");
      const e2eProseConflict = await CommentGenerator.generateQuickFixProposal({
        classId,
        classCode: classId,
        sessionId,
        sessionNumber: 4,
        topic: "Thiết kế giao diện sản phẩm với Flexbox",
        student: {
          studentId: "STU_49_2",
          fullName: "Lê Hoàng Nam",
          isActive: true,
          attendanceStatus: "PRESENT",
          quickTags: ["✅ Tiếp thu tốt"],
          teacherNote: "Cần lưu ý:\n+ Nói chuyện riêng (4 lần)",
          currentCommentText: proseConflictDraft,
          expectedRowVer: 1,
        },
      });
      assert.equal(e2eProseConflict.success, false);
      assert.ok(e2eProseConflict.rejectedCodes?.includes("ISSUE_COUNT_CONFLICT_WITH_NOTE"));
      assert.equal(qfGeminiCalls, 1, "[NC-07 E2E] Xung đột số lần văn xuôi 1 lỗi vs ghi chú phải dừng với 0 gọi Gemini");
    } finally {
      globalThis.fetch = origFetch;
    }

    const dbSnapAfter = JSON.stringify(sessionFeedbackRepo.findOne(classId, sessionId, "STU_49_2"));
    assert.equal(dbSnapAfter, dbSnapBefore, "[NC-07 E2E] generateQuickFixProposal tuyệt đối 0 ghi SQLite!");
    console.log("  -> PASS NC-07.");

    console.log("\n✅ TẤT CẢ KIỂM THỬ v3.9.49 NATURAL COMMENTS [NC-01..NC-07] ĐỀU PASS 100%!");
  } finally {
    closeDb();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error("❌ KIỂM THỬ v3.9.49 NATURAL COMMENTS THẤT BẠI:", err);
  process.exit(1);
});
