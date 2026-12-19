/**
 * KIỂM THỬ CÔ LẬP v3.9.44 — ĐÓNG TRỌN BỘ NHÓM AUDIT G1a–d, G2a/b/qa/qb, G3a–d, G4, G5a/b & UI-4 (SERVER HALF)
 *
 * Bao phủ đầy đủ:
 * - [G1a–G1d] Tách nhận xét kỹ năng/nhịp độ ("lúng túng", "làm bài chậm") khỏi lỗi kỷ luật;
 *             thu hẹp luật "nói chuyện" (bỏ qua mô tả Scratch "hai nhân vật nói chuyện với nhau" / "sprite");
 *             mở rộng phát hiện phủ định ("không hề", "không hề có", "chẳng", "chưa từng", "không có biểu hiện", ...).
 * - [G2a/G2b/G2qa/G2qb] Chặn AI bịa dòng `+ ` không thuộc danh mục (`+ **Gian lận khi kiểm tra (3 lần)**`),
 *             chặn nhồi lỗi gộp 2 danh mục (`+ **Nói chuyện riêng (2 lần)** và chơi game`),
 *             đồng thời bảo toàn 100% ghi chú đặc thù hợp lệ của GV (`+ Quên mang sạc máy tính`).
 * - [G3a–G3d] Trích xuất số lần `(\d+) lần` từ ghi chú tự do (`G3a`), chặn xung đột số lần giữa bản nháp và ghi chú GV
 *             bằng mã `ISSUE_COUNT_CONFLICT_WITH_NOTE` với 0 lượt gọi Gemini (`G3b`),
 *             tách sạch dòng gộp đảo số lần (`G3c`), và khử trùng lặp/từ chối dòng lặp sai số lần (`G3d`).
 * - [G4] Tự động dựng lại đủ 3 gạch đầu dòng chuẩn khi AI cắt cụt `formattedFullComment` (cả buổi thường & Checkpoint).
 * - [G5a/G5b] Từ chối `RETAINED_RAW_QUICK_TAG_LABEL` nếu AI Quick Fix giữ nguyên nhãn Quick Tag thô dưới dạng `+ `;
 *             xóa hoàn toàn dòng Quick Tag sai hệ (`Lắp ráp cần hỗ trợ` / `Lập trình cần hỗ trợ` trong lớp Coding JSA).
 * - [UI-4 Server] `POST /api/session-comments/generate-ai` (`mode: "quick_fix"`) trả ngay `HTTP 409`
 *             (`DRAFT_CONTENT_CONFLICT`, 0 gọi Gemini) khi `currentCommentText` / `teacherNote` / `quickTags` / `checkpointData`
 *             lệch `dbPins` trong SQLite kể cả khi `expectedRowVer` trùng khớp; đồng thời hỗ trợ chuẩn trường hợp
 *             `dbRecord.finalText` rỗng với văn bản ghép 3 phần khớp SQLite.
 *
 * Chạy 100% cô lập trong `os.tmpdir()` — KHÔNG chạm dữ liệu thật trong `data/`.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3944-ai-guard-"));
  const tmpConfigDir = path.join(tmpRoot, "config");
  const tmpDbPath = path.join(tmpRoot, "test_v3944_ai_guard.db");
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
  process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "TEST_V3944_DUMMY_KEY";

  const { closeDb, classSessionRepo, sessionFeedbackRepo, studentRepo } = await import(
    "../src/lib/db/sqlite"
  );
  const {
    extractPlusIssueLines,
    parseThreeBulletComment,
    validateAiQuickFixProposal,
  } = await import("../src/lib/comments/comment-qc-guard");
  const {
    CommentGenerator,
    extractRecordedIssuesForPrompt,
    normalizeCandidImprovementsWithPlusBullets,
  } = await import("../src/lib/gemini/comment-generator");
  const { POST: generateAiPOST } = await import(
    "../src/app/api/session-comments/generate-ai/route"
  );

  try {
    console.log("🚀 BẮT ĐẦU KIỂM THỬ CÔ LẬP v3.9.44 AI GUARD TẠI:", tmpRoot);

    // =========================================================================
    // [G1a–G1d] Free-note extraction precision: pace/skill, talking, negation & empty-config fallback
    // =========================================================================
    console.log("\n[G1a–G1d] Kiểm tra lọc lỗi ghi chú tự do (G1a, G1b, G1c, G1d + fallback quickTags rỗng)...");

    // G1a: Skill remark "lúng túng" MUST NOT create a discipline violation
    const g1a = extractRecordedIssuesForPrompt(
      "Con rất chăm chỉ nhưng còn lúng túng khi viết vòng lặp.",
      ["⌨️ Thao tác / Cú pháp còn chậm"],
      "PRESENT",
      { isRoboticsClass: false }
    );
    assert.deepEqual(g1a.recordedIssues, [], `[G1a] 'lúng túng' không được tạo lỗi kỷ luật: ${JSON.stringify(g1a.recordedIssues)}`);
    assert.equal(g1a.hasIssuesToCorrect, false);
    const g1aNorm = normalizeCandidImprovementsWithPlusBullets(
      "Khi viết vòng lặp, con còn hơi lúng túng ở bước xác định điều kiện dừng.",
      g1a
    );
    assert.equal(/^\s*\+\s+/m.test(g1aNorm), false, "[G1a] Không được tạo gạch đầu dòng + kỷ luật");
    assert.equal(g1aNorm.includes("chưa nghiêm túc"), false);

    // Also verify empty quickTagCategories fallback behaves cleanly
    const g1aEmptyFallback = extractRecordedIssuesForPrompt(
      "Con rất chăm chỉ nhưng còn lúng túng khi viết vòng lặp.",
      ["⌨️ Thao tác / Cú pháp còn chậm"],
      "PRESENT",
      { isRoboticsClass: false, quickTagCategories: [] }
    );
    assert.deepEqual(g1aEmptyFallback.recordedIssues, []);
    assert.equal(g1aEmptyFallback.quickTagImprovementHints.length, 1);

    // G1b: Pace remark "làm bài chậm" MUST NOT create a discipline violation
    const g1b = extractRecordedIssuesForPrompt(
      "Con làm bài chậm nhưng luôn rất nghiêm túc.",
      ["🐢 Tiếp thu chậm"],
      "PRESENT",
      { isRoboticsClass: false }
    );
    assert.deepEqual(g1b.recordedIssues, [], `[G1b] 'làm bài chậm' không được tạo lỗi kỷ luật: ${JSON.stringify(g1b.recordedIssues)}`);
    assert.equal(g1b.hasIssuesToCorrect, false);

    // Control: genuine attitude violation still triggers
    const g1bControl = extractRecordedIssuesForPrompt(
      "Con chưa nghiêm túc trong giờ thực hành.",
      [],
      "PRESENT"
    );
    assert.ok(
      g1bControl.recordedIssues.includes("Tốc độ và thái độ thực hành chưa nghiêm túc"),
      "[G1b Control] 'chưa nghiêm túc' thật vẫn phải được ghi nhận"
    );

    // G1c: Scratch lesson descriptions about characters talking NEVER trigger talking misconduct
    const g1cScratch = extractRecordedIssuesForPrompt(
      "Con đã biết cách cho hai nhân vật nói chuyện với nhau trong Scratch.",
      ["✅ Tiếp thu tốt"],
      "PRESENT",
      { isRoboticsClass: false }
    );
    assert.deepEqual(g1cScratch.recordedIssues, [], `[G1c] Mô tả bài Scratch không được bị nhận nhầm là nói chuyện riêng: ${JSON.stringify(g1cScratch.recordedIssues)}`);

    const g1cCharacterWithFriend = extractRecordedIssuesForPrompt(
      "Con lập trình cho nhân vật nói chuyện với bạn và sprite nói chuyện riêng trên sân khấu.",
      ["✅ Tiếp thu tốt"],
      "PRESENT",
      { isRoboticsClass: false }
    );
    assert.deepEqual(
      g1cCharacterWithFriend.recordedIssues,
      [],
      `[G1c] Có tiền tố 'nhân vật' / 'sprite' không được báo nói chuyện riêng: ${JSON.stringify(g1cCharacterWithFriend.recordedIssues)}`
    );

    // Control: genuine classroom talking phrases MUST still trigger
    for (const genuineTalkingNote of [
      "Con nói chuyện riêng trong giờ.",
      "Con trao đổi riêng khi thầy đang giảng.",
      "Con nói chuyện trong giờ làm ảnh hưởng lớp.",
      "Con hay nói chuyện lúc thực hành.",
      "Con mải nói chuyện với bạn bên cạnh.",
      "Con nói chuyện với bạn khi thầy hướng dẫn.",
    ]) {
      const hit = extractRecordedIssuesForPrompt(genuineTalkingNote, [], "PRESENT");
      assert.ok(
        hit.recordedIssues.some((i) => i.includes("Nói chuyện riêng trong giờ")),
        `[G1c Control] Phải bắt được lỗi thật '${genuineTalkingNote}': ${JSON.stringify(hit.recordedIssues)}`
      );
    }

    // G1d: Expanded negation detection + ADV-02-G1c-3 ("tự ý rời khỏi chỗ ngồi" negation) + P2 #3 NFD parity
    for (const negatedNote of [
      "Con không hề nói chuyện riêng.",
      "Con không hề có nói chuyện riêng.",
      "Con không hề có biểu hiện mất tập trung.",
      "Con chẳng làm việc riêng trong giờ.",
      "Con chưa từng đi học muộn.",
      "Con không có biểu hiện mất tập trung.",
      "Con không còn nói chuyện riêng.",
      "Con không nói chuyện trong giờ.",
      "Con đã hết mất tập trung, đỡ làm việc riêng, bớt nói chuyện riêng.",
      // ADV-02-G1c-3: Optional "tự ý" prefix MUST NOT defeat negation!
      "Con không hề tự ý rời khỏi chỗ ngồi.",
      "Con không tự ý rời chỗ.",
      "Con đã hết tự ý đi lại tự do.",
      // P2 #3: NFD & mixed NFD/NFC negation must produce zero false positives
      "Con không hề ".normalize("NFD") + "nói chuyện riêng.",
      "Con không hề tự ý rời khỏi chỗ ngồi.".normalize("NFD"),
    ]) {
      const negRes = extractRecordedIssuesForPrompt(negatedNote, ["✅ Tiếp thu tốt"], "PRESENT");
      assert.deepEqual(
        negRes.recordedIssues,
        [],
        `[G1d/ADV-02-G1c-3/NFD] Câu phủ định '${negatedNote}' phải cho recordedIssues = [] (thực tế: ${JSON.stringify(negRes.recordedIssues)})`
      );
    }

    // ADV-02-G1c-3 Control: positive "tự ý rời khỏi chỗ ngồi" MUST still match (with & without count)
    const g1cLeavingSeatPos = extractRecordedIssuesForPrompt(
      "Con tự ý rời khỏi chỗ ngồi.",
      [],
      "PRESENT"
    );
    assert.deepEqual(
      g1cLeavingSeatPos.recordedIssues,
      ["Tự ý rời khỏi chỗ ngồi"],
      `[ADV-02-G1c-3 Control] Câu khẳng định 'tự ý rời khỏi chỗ ngồi' vẫn phải khớp: ${JSON.stringify(g1cLeavingSeatPos.recordedIssues)}`
    );
    const g1cLeavingSeatCount = extractRecordedIssuesForPrompt(
      "Con tự ý rời khỏi chỗ ngồi (2 lần).",
      [],
      "PRESENT"
    );
    assert.deepEqual(
      g1cLeavingSeatCount.recordedIssues,
      ["Tự ý rời khỏi chỗ ngồi (2 lần)"],
      `[ADV-02-G1c-3 Control] Phải giữ nguyên số lần (2 lần): ${JSON.stringify(g1cLeavingSeatCount.recordedIssues)}`
    );

    // P2 #3: Direct NFD teacherNote & NFD quickTags MUST produce identical NFC output!
    const p2NfdNote = extractRecordedIssuesForPrompt(
      "Con nói chuyện riêng (3 lần).".normalize("NFD"),
      ["⌨️ Thao tác / Cú pháp còn chậm".normalize("NFD")],
      "PRESENT",
      { isRoboticsClass: false }
    );
    const p2NfcNote = extractRecordedIssuesForPrompt(
      "Con nói chuyện riêng (3 lần).",
      ["⌨️ Thao tác / Cú pháp còn chậm"],
      "PRESENT",
      { isRoboticsClass: false }
    );
    assert.deepEqual(
      p2NfdNote.recordedIssues,
      ["Nói chuyện riêng trong giờ (3 lần)"],
      `[P2 #3 NFD] Ghi chú NFD phải trích xuất đủ lỗi & số lần: ${JSON.stringify(p2NfdNote.recordedIssues)}`
    );
    assert.deepEqual(
      p2NfdNote,
      p2NfcNote,
      "[P2 #3 NFD] Kết quả extractRecordedIssuesForPrompt giữa NFD và NFC phải khớp 100%"
    );
    console.log("  -> PASS G1a–G1d + ADV-02-G1c-3 + P2 #3 NFD.");

    // =========================================================================
    // [G2a, G2b, G2qa, G2qb] Anti-smuggling & uncategorized hallucination guard + custom teacher note
    // =========================================================================
    console.log("\n[G2a/G2b/G2qa/G2qb] Kiểm tra chặn nhồi lỗi/bịa lỗi không danh mục & giữ ghi chú tùy chỉnh...");

    // G2a: Uncategorized hallucinated `+ **Gian lận khi kiểm tra (3 lần)**` stripped in normalize
    const g2Extracted = extractRecordedIssuesForPrompt(
      "Cần chấn chỉnh:\n+ Nói chuyện riêng (2 lần)",
      ["✅ Tiếp thu tốt"],
      "PRESENT",
      { isRoboticsClass: false }
    );
    const g2aNorm = normalizeCandidImprovementsWithPlusBullets(
      [
        "Để con học tập hiệu quả hơn, thầy trao đổi thẳng thắn:",
        "  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
        "  + **Gian lận khi kiểm tra (3 lần)** ảnh hưởng tính trung thực.",
      ].join("\n"),
      g2Extracted
    );
    assert.ok(
      /nói chuyện riêng\s*\(?2 lần\)?/i.test(g2aNorm),
      `[G2a] Phải giữ lỗi thật nói chuyện riêng 2 lần:\n${g2aNorm}`
    );
    assert.equal(g2aNorm.includes("Gian lận"), false, `[G2a] Phải xóa sạch dòng bịa không thuộc danh mục:\n${g2aNorm}`);
    assert.equal(extractPlusIssueLines(g2aNorm).length, 0, "[G2a] 1 lỗi phải ở dạng văn xuôi (0 dòng +)");

    // Valid custom teacher note (`+ Quên mang sạc máy tính`) MUST be 100% preserved!
    const customNoteExtracted = extractRecordedIssuesForPrompt(
      "Cần chấn chỉnh:\n+ Quên mang sạc máy tính",
      ["✅ Tiếp thu tốt"],
      "PRESENT",
      { isRoboticsClass: false }
    );
    assert.deepEqual(customNoteExtracted.recordedIssues, ["Quên mang sạc máy tính"]);
    const customNoteNorm = normalizeCandidImprovementsWithPlusBullets(
      [
        "Để con học tập hiệu quả hơn, thầy trao đổi thẳng thắn:",
        "  + **Quên mang sạc máy tính** nên máy hết pin giữa buổi.",
        "  + **Gian lận khi kiểm tra (3 lần)** trong giờ làm bài.",
      ].join("\n"),
      customNoteExtracted
    );
    assert.ok(
      /quên mang sạc máy tính/i.test(customNoteNorm),
      `[G2a Custom] Ghi chú hợp lệ của GV '+ Quên mang sạc máy tính' phải được bảo toàn 100%:\n${customNoteNorm}`
    );
    assert.equal(
      customNoteNorm.includes("Gian lận"),
      false,
      `[G2a Custom] Lỗi bịa không nằm trong requiredBullets vẫn phải bị xóa:\n${customNoteNorm}`
    );
    assert.equal(extractPlusIssueLines(customNoteNorm).length, 0, "[G2a Custom] 1 lỗi phải ở dạng văn xuôi (0 dòng +)");

    // G2b: Combined 2-rule smuggling (`Nói chuyện riêng (2 lần) và chơi game`) stripped in normalize
    const g2bNorm = normalizeCandidImprovementsWithPlusBullets(
      [
        "Để con học tập hiệu quả hơn, thầy trao đổi thẳng thắn:",
        "  + **Nói chuyện riêng (2 lần)** và chơi game trong giờ học.",
      ].join("\n"),
      g2Extracted
    );
    assert.equal(g2bNorm.includes("chơi game"), false, `[G2b] Phải chặn nhồi 'chơi game' vào dòng nói chuyện riêng:\n${g2bNorm}`);
    assert.ok(
      /nói chuyện riêng\s*\(?2 lần\)?/i.test(g2bNorm),
      `[G2b] Phải giữ lại sạch lỗi nói chuyện riêng 2 lần:\n${g2bNorm}`
    );
    assert.equal(extractPlusIssueLines(g2bNorm).length, 0, "[G2b] 1 lỗi phải ở dạng văn xuôi (0 dòng +)");

    // G2qa: `validateAiQuickFixProposal` rejects uncategorized hallucination (`+ **Gian lận khi kiểm tra (3 lần)**`)
    const origWithTalking = [
      "- **Điểm mạnh của học viên:** Con hiểu tốt bài học Đićn tử.",
      "",
      "- **Điểm cần cải thiện:** Để con tiến bộ hơn, thầy trao đổi thẳng thắn:",
      "  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
      "",
      "- **Lời khuyên:** Nhờ ba mẹ nhắc con **giữ trật tự trên lớp**.",
    ].join("\n");

    const g2qaRes = validateAiQuickFixProposal({
      originalText: origWithTalking,
      proposedText: [
        "- **Điểm mạnh của học viên:** Con hiểu tốt bài học Điện tử.",
        "",
        "- **Điểm cần cải thiện:** Để con tiến bộ hơn, thầy trao đổi thẳng thắn:",
        "  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
        "  + **Gian lận khi kiểm tra (3 lần)** làm ảnh hưởng kết quả.",
        "",
        "- **Lời khuyên:** Nhờ ba mẹ nhắc con **giữ trật tự trên lớp**.",
      ].join("\n"),
      lockedIssues: ["Nói chuyện riêng (2 lần)"],
    });
    assert.equal(g2qaRes.valid, false, "[G2qa] Phải từ chối lỗi không danh mục bị AI bịa");
    assert.ok(g2qaRes.codes.includes("INVENTED_ISSUE_BULLET"));

    // Custom teacher note in `lockedItems` MUST pass `validateAiQuickFixProposal`!
    const origWithCustomNote = [
      "- **Điểm mạnh của học viên:** Con hiểu tốt bài học Đićn tử.",
      "",
      "- **Điểm cần cải thiện:** Để con học tập hiệu quả hơn, thầy trao đổi thẳng thắn:",
      "  + **Quên mang sạc máy tính** nên bị gián đoạn phần thực hành.",
      "",
      "- **Lời khuyên:** Nhờ ba mẹ nhắc con **chuẩn bị đầy đủ sạc máy tính** trước khi đi học.",
    ].join("\n");
    const customNoteQfValid = validateAiQuickFixProposal({
      originalText: origWithCustomNote,
      proposedText: origWithCustomNote.replace("Đićn", "Điện"),
      lockedIssues: ["Quên mang sạc máy tính"],
    });
    assert.equal(
      customNoteQfValid.valid,
      true,
      `[G2qa Custom] Ghi chú tùy chỉnh '+ Quên mang sạc máy tính' có trong lockedItems phải HỢP LỆ (lỗi: ${customNoteQfValid.reasons.join("; ")})`
    );

    // G2qb: `validateAiQuickFixProposal` checks ALL rules on a line and rejects `"nói chuyện riêng và chơi game"`
    const g2qbRes = validateAiQuickFixProposal({
      originalText: origWithTalking,
      proposedText: [
        "- **Điểm mạnh của học viên:** Con hiểu tốt bài học Điện tử.",
        "",
        "- **Điểm cần cải thiện:** Để con tiến bộ hơn, thầy trao đổi thẳng thắn:",
        "  + **Nói chuyện riêng (2 lần)** và chơi game trong giờ học.",
        "",
        "- **Lời khuyên:** Nhờ ba mẹ nhắc con **giữ trật tự trên lớp**.",
      ].join("\n"),
      lockedIssues: ["Nói chuyện riêng (2 lần)"],
    });
    assert.equal(g2qbRes.valid, false, "[G2qb] Phải từ chối dòng nhồi thêm 'và chơi game'");
    assert.ok(g2qbRes.codes.includes("INVENTED_ISSUE_BULLET"));
    console.log("  -> PASS G2a, G2b, G2qa, G2qb.");

    // =========================================================================
    // [G3a–G3d] Numeric count extraction, draft-vs-note conflict, swapped merge & dedup
    // =========================================================================
    console.log("\n[G3a–G3d] Kiểm tra trích xuất số lần (G3a), xung đột nháp vs ghi chú (G3b), gộp đảo số (G3c) & trùng lặp (G3d)...");

    // G3a: Free-text count extraction (with and without parentheses + no cross-issue count stealing)
    const g3aParen = extractRecordedIssuesForPrompt("Con nói chuyện riêng (3 lần).", [], "PRESENT");
    assert.deepEqual(g3aParen.recordedIssues, ["Nói chuyện riêng trong giờ (3 lần)"]);

    const g3aPlain = extractRecordedIssuesForPrompt("Con nói chuyện riêng 3 lần trong giờ.", [], "PRESENT");
    assert.deepEqual(g3aPlain.recordedIssues, ["Nói chuyện riêng trong giờ (3 lần)"]);

    const g3aNoSteal = extractRecordedIssuesForPrompt(
      "Con nói chuyện riêng và làm việc riêng (3 lần).",
      [],
      "PRESENT"
    );
    assert.ok(g3aNoSteal.recordedIssues.includes("Nói chuyện riêng trong giờ"));
    assert.ok(g3aNoSteal.recordedIssues.includes("Làm việc riêng trong giờ (3 lần)"));
    assert.equal(
      g3aNoSteal.recordedIssues.some((x) => x.includes("Nói chuyện riêng trong giờ (3 lần)")),
      false,
      "[G3a] Không được lấy nhầm số lần của lỗi phía sau sang lỗi phía trước"
    );

    // G3b: Draft has (2 lần) vs teacherNote has (4 lần) -> immediate reject `ISSUE_COUNT_CONFLICT_WITH_NOTE` with 0 Gemini calls!
    const classId = "VT-C4K-JSA44";
    const sessionId = `${classId}_SESS_04`;
    classSessionRepo.upsert({
      classId,
      className: classId,
      sessionId,
      sessionNumber: 4,
      topic: "Vòng lặp và sự kiện trong JavaScript",
      date: "17/12/2026",
    });
    studentRepo.upsert({
      studentId: "STU_44_1",
      classId,
      fullName: "Nguyễn Gia Minh",
      isActive: 1,
    });

    let g3bGeminiCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      g3bGeminiCalls++;
      throw new Error("SHOULD_NOT_CALL_GEMINI_ON_G3B_CONFLICT");
    }) as any;
    try {
      const g3bStructured = await CommentGenerator.generateQuickFixProposal({
        classId,
        classCode: classId,
        sessionId,
        sessionNumber: 4,
        topic: "Vòng lặp và sự kiện trong JavaScript",
        student: {
          studentId: "STU_44_1",
          fullName: "Nguyễn Gia Minh",
          isActive: true,
          attendanceStatus: "PRESENT",
          quickTags: ["✅ Tiếp thu tốt"],
          teacherNote: "Cần chấn chỉnh:\n+ Nói chuyện riêng (4 lần)",
          currentCommentText: origWithTalking, // has (2 lần)
          expectedRowVer: 1,
        },
      });
      assert.equal(g3bStructured.success, false, "[G3b] Xung đột (2 lần) vs (4 lần) phải bị từ chối");
      assert.equal(g3bStructured.rejected, true);
      assert.ok(
        g3bStructured.rejectedCodes?.includes("ISSUE_COUNT_CONFLICT_WITH_NOTE"),
        `[G3b] Phải trả mã ISSUE_COUNT_CONFLICT_WITH_NOTE (thực tế: ${JSON.stringify(g3bStructured.rejectedCodes)})`
      );
      assert.equal(g3bGeminiCalls, 0, "[G3b] Phải dừng ngay trước khi gọi Gemini");

      // Also verify G3a + G3b combined: free-text teacherNote "Con nói chuyện riêng 4 lần." vs draft "(2 lần)"!
      const g3bFreeNote = await CommentGenerator.generateQuickFixProposal({
        classId,
        classCode: classId,
        sessionId,
        sessionNumber: 4,
        topic: "Vòng lặp và sự kiện trong JavaScript",
        student: {
          studentId: "STU_44_1",
          fullName: "Nguyễn Gia Minh",
          isActive: true,
          attendanceStatus: "PRESENT",
          quickTags: ["✅ Tiếp thu tốt"],
          teacherNote: "Con nói chuyện riêng 4 lần.",
          currentCommentText: origWithTalking, // has (2 lần)
          expectedRowVer: 1,
        },
      });
      assert.equal(g3bFreeNote.success, false);
      assert.ok(g3bFreeNote.rejectedCodes?.includes("ISSUE_COUNT_CONFLICT_WITH_NOTE"));
      assert.equal(g3bGeminiCalls, 0);
    } finally {
      globalThis.fetch = origFetch;
    }

    // G3c: Merged line with swapped counts (`Nói chuyện riêng (3 lần) và làm việc riêng (2 lần)`) -> split into 2 clean lines with exact counts!
    const g3cExtracted = extractRecordedIssuesForPrompt(
      "Cần chấn chỉnh:\n+ Nói chuyện riêng (2 lần)\n+ Làm việc riêng trong giờ (3 lần)",
      ["✅ Tiếp thu tốt"],
      "PRESENT"
    );
    const g3cNorm = normalizeCandidImprovementsWithPlusBullets(
      [
        "Để con học tập hiệu quả hơn, thầy trao đổi thẳng thắn:",
        "  + **Nói chuyện riêng (3 lần)** và làm việc riêng (2 lần) trong giờ.",
      ].join("\n"),
      g3cExtracted
    );
    const g3cLines = extractPlusIssueLines(g3cNorm);
    assert.equal(g3cLines.length, 2, `[G3c] Phải tách thành đúng 2 dòng riêng biệt:\n${g3cNorm}`);
    assert.ok(
      g3cLines.some((l) => /nói chuyện riêng/i.test(l.plainLabel) && l.count === 2),
      `[G3c] Dòng nói chuyện riêng phải mang đúng (2 lần):\n${g3cNorm}`
    );
    assert.ok(
      g3cLines.some((l) => /làm việc riêng/i.test(l.plainLabel) && l.count === 3),
      `[G3c] Dòng làm việc riêng phải mang đúng (3 lần):\n${g3cNorm}`
    );

    // G3d: Duplicate bullets for same issue with `(2 lần)` & `(5 lần)` -> deduplicated into clean 1-issue prose with exact `2 lần` in normalize AND rejected in validateAiQuickFixProposal!
    const g3dNorm = normalizeCandidImprovementsWithPlusBullets(
      [
        "Để con học tập hiệu quả hơn, thầy trao đổi thẳng thắn:",
        "  + **Nói chuyện riêng (5 lần)** khi thầy đang giảng.",
        "  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
      ].join("\n"),
      g2Extracted
    );
    const g3dLines = extractPlusIssueLines(g3dNorm);
    assert.equal(g3dLines.length, 0, `[G3d] 1 lỗi phải khử trùng lặp thành văn xuôi tự nhiên (0 dòng +):\n${g3dNorm}`);
    assert.ok(/nói chuyện riêng\s*\(?2 lần\)?/i.test(g3dNorm), `[G3d] Nội dung giữ lại phải có đúng 2 lần:\n${g3dNorm}`);
    assert.equal(/5 lần/i.test(g3dNorm), false, `[G3d] Không được còn 5 lần:\n${g3dNorm}`);

    const g3dQfRejectParen = validateAiQuickFixProposal({
      originalText: origWithTalking,
      proposedText: [
        "- **Điểm mạnh của học viên:** Con hiểu tốt bài học Điện tử.",
        "",
        "- **Điểm cần cải thiện:** Để con tiến bộ hơn, thầy trao đổi thẳng thắn:",
        "  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
        "  + **Nói chuyện riêng (5 lần)** khi thầy giảng.",
        "",
        "- **Lời khuyên:** Nhờ ba mẹ nhắc con **giữ trật tự trên lớp**.",
      ].join("\n"),
      lockedIssues: ["Nói chuyện riêng (2 lần)"],
    });
    assert.equal(g3dQfRejectParen.valid, false, "[G3d] Phải từ chối khi có dòng phụ mang (5 lần)");
    assert.ok(g3dQfRejectParen.codes.includes("ALTERED_ISSUE_COUNT"));

    const g3dQfRejectNoParen = validateAiQuickFixProposal({
      originalText: origWithTalking,
      proposedText: [
        "- **Điểm mạnh của học viên:** Con hiểu tốt bài học Điện tử.",
        "",
        "- **Điểm cần cải thiện:** Để con tiến bộ hơn, thầy trao đổi thẳng thắn:",
        "  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
        "  + **Nói chuyện riêng 5 lần** khi thầy giảng.",
        "",
        "- **Lời khuyên:** Nhờ ba mẹ nhắc con **giữ trật tự trên lớp**.",
      ].join("\n"),
      lockedIssues: ["Nói chuyện riêng (2 lần)"],
    });
    assert.equal(g3dQfRejectNoParen.valid, false, "[G3d] Phải từ chối cả dòng phụ mang '5 lần' không ngoặc");
    assert.ok(g3dQfRejectNoParen.codes.includes("ALTERED_ISSUE_COUNT"));
    console.log("  -> PASS G3a–G3d.");

    // =========================================================================
    // [G4] Truncated `formattedFullComment` rebuild (regular + Checkpoint)
    // =========================================================================
    console.log("\n[G4] Kiểm tra dựng lại đủ 3 mục khi AI cắt cụt formattedFullComment (buổi thường & Checkpoint)...");
    const cpSessionId = `${classId}_SESS_05`;
    classSessionRepo.upsert({
      classId,
      className: classId,
      sessionId: cpSessionId,
      sessionNumber: 5,
      topic: "Checkpoint 1 - JavaScript",
      date: "24/12/2026",
    });

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      feedbacks: [
                        {
                          anonymousId: "STUDENT_01",
                          strengths: "Con nắm vững vòng lặp và xử lý sự kiện chuột rất tốt.",
                          improvements:
                            "Con có thể thử sức thêm các bài tập mở rộng để tăng tốc độ viết mã.",
                          actionPlan:
                            "Ba mẹ khích lệ con **luyện tập thêm 2 bài nhỏ về vòng lặp** tại nhà.",
                          // Truncated formattedFullComment — missing BOTH `Điểm cần cải thiện` & `Lời khuyên`!
                          formattedFullComment:
                            "- **Điểm mạnh của học viên:** Con nắm vững vòng lặp và xử lý sự kiện chuột rất tốt.",
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )) as any;

    try {
      const g4Regular = await CommentGenerator.generateBatchComments(
        {
          classId,
          classCode: classId,
          sessionId,
          sessionNumber: 4,
          topic: "Vòng lặp và sự kiện trong JavaScript",
        },
        [
          {
            studentId: "STU_44_1",
            fullName: "Nguyễn Gia Minh",
            isActive: true,
            attendanceStatus: "PRESENT",
            quickTags: ["✅ Tiếp thu tốt"],
            teacherNote: "Con học ổn định.",
          },
        ]
      );
      assert.equal(g4Regular.length, 1);
      assert.equal(g4Regular[0].status, "DRAFT");
      const parsedG4Reg = parseThreeBulletComment(g4Regular[0].formattedFullComment);
      assert.equal(
        parsedG4Reg.hasAllThreeBullets,
        true,
        `[G4 Regular] formattedFullComment bị cắt cụt phải được dựng lại đủ 3 mục:\n${g4Regular[0].formattedFullComment}`
      );
      assert.ok(parsedG4Reg.improvements.includes("bài tập mở rộng"));
      assert.ok(parsedG4Reg.actionPlan.includes("vòng lặp"));

      // Checkpoint session: must rebuild all 3 bullets AND re-attach Checkpoint score header!
      const g4Checkpoint = await CommentGenerator.generateBatchComments(
        {
          classId,
          classCode: classId,
          sessionId: cpSessionId,
          sessionNumber: 5,
          topic: "Checkpoint 1 - JavaScript",
          isCheckpointSession: true,
        },
        [
          {
            studentId: "STU_44_1",
            fullName: "Nguyễn Gia Minh",
            isActive: true,
            attendanceStatus: "PRESENT",
            quickTags: ["✅ Tiếp thu tốt"],
            teacherNote: "Con làm bài kiểm tra tốt.",
            checkpointData: {
              cpStage: 1,
              isRobotics: false,
              isLego: false,
              theoryScore: 4.5,
              practiceScore: 4.0,
              competencyScores: {
                knowledgeInClass: 4,
                knowledgeSelfStudy: 4,
                skillCommunication: 4,
                skillComputerUse: 4,
                skillProblemSolving: 4,
                skillCreativity: 4,
                skillComputational: 4,
                attitudeHomework: 4,
                attitudeInClass: 4,
              },
              competencyAverage: 4.0,
            } as any,
          },
        ]
      );
      assert.equal(g4Checkpoint.length, 1);
      assert.equal(g4Checkpoint[0].status, "DRAFT");
      const parsedG4Cp = parseThreeBulletComment(g4Checkpoint[0].formattedFullComment);
      assert.equal(
        parsedG4Cp.hasAllThreeBullets,
        true,
        `[G4 Checkpoint] formattedFullComment phải dựng lại đủ 3 mục:\n${g4Checkpoint[0].formattedFullComment}`
      );
      assert.ok(
        g4Checkpoint[0].formattedFullComment.startsWith(
          "📊 **Kết quả Checkpoint 1:** Lý thuyết **4.5/5.0** | Thực hành **4.0/5.0** | Điểm năng lực **4.00/5.0**"
        ),
        `[G4 Checkpoint] Phải gắn lại dòng tiêu đề điểm Checkpoint ở đầu:\n${g4Checkpoint[0].formattedFullComment}`
      );
    } finally {
      globalThis.fetch = origFetch;
    }
    console.log("  -> PASS G4.");

    // =========================================================================
    // [G5a, G5b] Retained raw Quick Tag rejection & off-track Quick Tag stripping
    // =========================================================================
    console.log("\n[G5a & G5b] Kiểm tra chặn giữ nhãn Quick Tag thô (G5a) & xóa dòng Quick Tag sai hệ (G5b)...");

    // G5a: AI retains uncounted legacy Quick Tag `+ ` line -> REJECT `RETAINED_RAW_QUICK_TAG_LABEL`!
    const legacyTagDraft = [
      "- **Điểm mạnh của học viên:** Con hiểu tốt bài học Đićn tử.",
      "",
      "- **Điểm cần cải thiện:** Thầy trao đổi một số điểm con cần khắc phục:",
      "  + **Thao tác / Cú pháp còn chậm**: Con viết câu lệnh còn chậm.",
      "",
      "- **Lời khuyên:** Ba mẹ nhắc con luyện tập thêm tại nhà.",
    ].join("\n");
    const g5aRetained = validateAiQuickFixProposal({
      originalText: legacyTagDraft,
      proposedText: legacyTagDraft.replace("Đićn", "Điện"),
      lockedIssues: [],
    });
    assert.equal(g5aRetained.valid, false, "[G5a] Giữ nguyên dòng '+ **Thao tác / Cú pháp còn chậm**:' phải BỊ TỪ CHỐI");
    assert.ok(
      g5aRetained.codes.includes("RETAINED_RAW_QUICK_TAG_LABEL"),
      `[G5a] Mã từ chối phải chứa RETAINED_RAW_QUICK_TAG_LABEL (thực tế: ${JSON.stringify(g5aRetained.codes)})`
    );

    // G5a mixed draft: keeps real violation + lazily keeps raw Quick Tag bullet -> REJECT `RETAINED_RAW_QUICK_TAG_LABEL`!
    const mixedLegacyDraft = [
      "- **Điểm mạnh của học viên:** Con hiểu tốt bài học Đićn tử.",
      "",
      "- **Điểm cần cải thiện:** Thầy trao đổi thẳng thắn:",
      "  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
      "  + **Thao tác / Cú pháp còn chậm**: Con viết lệnh còn chậm.",
      "",
      "- **Lời khuyên:** Ba mẹ nhắc con giữ trật tự và luyện thêm.",
    ].join("\n");
    const g5aMixedRetained = validateAiQuickFixProposal({
      originalText: mixedLegacyDraft,
      proposedText: mixedLegacyDraft.replace("Đićn", "Điện"),
      lockedIssues: ["Nói chuyện riêng (2 lần)"],
    });
    assert.equal(g5aMixedRetained.valid, false);
    assert.ok(g5aMixedRetained.codes.includes("RETAINED_RAW_QUICK_TAG_LABEL"));

    // G5b: Off-track Robotics Quick Tag bullet in Coding class (`JSA`, `isRoboticsClass: false`) MUST BE STRIPPED COMPLETELY!
    const codingOnlyTag = extractRecordedIssuesForPrompt(
      "",
      ["⌨️ Thao tác / Cú pháp còn chậm"],
      "PRESENT",
      { isRoboticsClass: false }
    );
    const g5bCodingSpotless = normalizeCandidImprovementsWithPlusBullets(
      [
        "Để con học tập hiệu quả hơn, thầy lưu ý:",
        "  + **Lắp ráp cần hỗ trợ**: Con cần chú ý vị trí bánh răng khi lắp robot.",
        "  + **Lập trình cần hỗ trợ**: Con cần kiểm tra kết nối động cơ robot.",
      ].join("\n"),
      codingOnlyTag
    );
    assert.equal(
      g5bCodingSpotless.includes("bánh răng"),
      false,
      `[G5b] Phải xóa sạch nội dung bịa Robotics ('bánh răng') trong lớp Coding:\n${g5bCodingSpotless}`
    );
    assert.equal(
      g5bCodingSpotless.includes("động cơ robot"),
      false,
      `[G5b] Phải xóa sạch dòng Robotics 'Lập trình cần hỗ trợ' trong lớp Coding:\n${g5bCodingSpotless}`
    );
    assert.equal(/^\s*\+\s+/m.test(g5bCodingSpotless), false);
    assert.ok(g5bCodingSpotless.length > 20, "[G5b] Phải fallback về câu văn sư phạm Coding tự nhiên");

    // G5b with real classroom violation too (off-track tag must NOT fold into `leadLine`!)
    const codingMixed = extractRecordedIssuesForPrompt(
      "Cần chấn chỉnh:\n+ Nói chuyện riêng (2 lần)",
      ["⌨️ Thao tác / Cú pháp còn chậm"],
      "PRESENT",
      { isRoboticsClass: false }
    );
    const g5bCodingMixed = normalizeCandidImprovementsWithPlusBullets(
      [
        "Để con học tập hiệu quả hơn, thầy trao đổi thẳng thắn:",
        "  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
        "  + **Lắp ráp cần hỗ trợ**: Con cần chú ý vị trí bánh răng khi lắp robot.",
      ].join("\n"),
      codingMixed
    );
    assert.ok(/nói chuyện riêng\s*\(?2 lần\)?/i.test(g5bCodingMixed));
    assert.equal(
      /^\s*\+\s+/m.test(g5bCodingMixed),
      false,
      `[G5b Mixed] 1 lỗi phải ở dạng văn xuôi tự nhiên:\n${g5bCodingMixed}`
    );
    assert.equal(
      g5bCodingMixed.includes("bánh răng"),
      false,
      `[G5b Mixed] Dòng Robotics sai hệ tuyệt đối không được gộp vào leadLine lớp Coding:\n${g5bCodingMixed}`
    );

    // G5b symmetric: Coding tag hallucinated in Robotics class (`isRoboticsClass: true`) MUST BE STRIPPED!
    const roboticsOnlyTag = extractRecordedIssuesForPrompt(
      "",
      ["🔩 Lắp ráp cần hỗ trợ"],
      "PRESENT",
      { isRoboticsClass: true }
    );
    const g5bRobotics = normalizeCandidImprovementsWithPlusBullets(
      [
        "  + **Thao tác / Cú pháp còn chậm**: Con viết thẻ HTML và CSS còn chậm.",
        "  + **Lắp ráp cần hỗ trợ**: Khi gắn trục bánh răng, con cần thầy hướng dẫn từng bước.",
      ].join("\n"),
      roboticsOnlyTag
    );
    assert.equal(g5bRobotics.includes("HTML"), false, `[G5b Robotics] Phải xóa dòng Coding sai hệ:\n${g5bRobotics}`);
    assert.ok(
      g5bRobotics.includes("Khi gắn trục bánh răng"),
      `[G5b Robotics] Phải giữ lại văn xuôi tự nhiên của đúng thẻ Robotics đã chọn:\n${g5bRobotics}`
    );
    console.log("  -> PASS G5a & G5b.");

    // =========================================================================
    // [UI-4 Server] `POST /api/session-comments/generate-ai` (`mode: "quick_fix"`) 409 Content Pin Guard
    // =========================================================================
    console.log("\n[UI-4 Server] Kiểm tra generate-ai trả HTTP 409 DRAFT_CONTENT_CONFLICT khi client lệch SQLite dbPins...");
    const ui4StuId = "STU_UI4_1";
    studentRepo.upsert({
      studentId: ui4StuId,
      classId,
      fullName: "Lê Minh Quân",
      isActive: 1,
    });
    const tabBNewText = [
      "- **Điểm mạnh của học viên:** Bản B mới của GV đã cập nhật đầy đủ về mạch Đićn tử.",
      "",
      "- **Điểm cần cải thiện:** Con cần rà soát kỹ các bước thực hành.",
      "",
      "- **Lời khuyên:** Ba mẹ đồng hành cùng con ôn tập bài tại nhà.",
    ].join("\n");
    const tabAStaleText = [
      "- **Điểm mạnh của học viên:** Bản A cũ bị lỗi Đićn tử chưa kịp tải lại.",
      "",
      "- **Điểm cần cải thiện:** Con cần rà soát kỹ hơn.",
      "",
      "- **Lời khuyên:** Ba mẹ nhắc con ôn bài.",
    ].join("\n");

    sessionFeedbackRepo.upsert({
      classId,
      sessionId,
      studentId: ui4StuId,
      attendanceStatus: "PRESENT",
      quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
      teacherNote: "Ghi chú mới từ Tab B",
      strengths: "Bản B mới của GV",
      improvements: "Con cần rà soát kỹ các bước thực hành.",
      actionPlan: "Ba mẹ đồng hành cùng con ôn tập bài tại nhà.",
      finalText: tabBNewText,
      status: "DRAFT",
      checkpointDataJson: "{}",
      versionMetaJson: JSON.stringify({ rowVer: 2, fields: {} }),
    });

    const localHeaders = { host: "127.0.0.1:3000", "Content-Type": "application/json" };
    let ui4GeminiCalls = 0;
    globalThis.fetch = (async () => {
      ui4GeminiCalls++;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      strengths: "Con hiểu tốt bài học Điện tử và lập trình rất tập trung.",
                      improvements: "Con cần rà soát kỹ các bước thực hành.",
                      actionPlan: "Ba mẹ đồng hành cùng con ôn tập bài tại nhà.",
                      formattedFullComment:
                        "- **Điểm mạnh của học viên:** Con hiểu tốt bài học Điện tử và lập trình rất tập trung.\n\n- **Điểm cần cải thiện:** Con cần rà soát kỹ các bước thực hành.\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con ôn tập bài tại nhà.",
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
      // 1. Tab A sends matching expectedRowVer=2 paired with Tab A's OLD text -> MUST return HTTP 409 DRAFT_CONTENT_CONFLICT with 0 Gemini calls!
      const staleTextRes = await generateAiPOST(
        new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
          method: "POST",
          headers: localHeaders,
          body: JSON.stringify({
            mode: "quick_fix",
            session: {
              classId,
              classCode: classId,
              sessionId,
              sessionNumber: 4,
              topic: "Vòng lặp và sự kiện trong JavaScript",
            },
            student: {
              studentId: ui4StuId,
              fullName: "Lê Minh Quân",
              isActive: true,
              attendanceStatus: "PRESENT",
              quickTags: ["✅ Tiếp thu tốt"],
              teacherNote: "Ghi chú mới từ Tab B",
              currentCommentText: tabAStaleText, // MISMATCH with SQLite tabBNewText!
              expectedRowVer: 2, // MATCHES SQLite rowVer!
              status: "DRAFT",
              reconciliationAlert: null,
            },
          }),
        })
      );
      const staleTextJson = await staleTextRes.json();
      assert.equal(staleTextRes.status, 409, `[UI-4] Lệch currentCommentText dù trùng expectedRowVer phải trả 409 (got ${staleTextRes.status})`);
      assert.equal(staleTextJson.success, false);
      assert.equal(staleTextJson.conflict, true);
      assert.equal(staleTextJson.reason, "DRAFT_CONTENT_CONFLICT");
      assert.equal(ui4GeminiCalls, 0, "[UI-4] Phải chặn trước khi gọi Gemini (0 calls)");

      // 2. Stale teacherNote with matching expectedRowVer -> HTTP 409 DRAFT_CONTENT_CONFLICT, 0 Gemini calls!
      const staleNoteRes = await generateAiPOST(
        new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
          method: "POST",
          headers: localHeaders,
          body: JSON.stringify({
            mode: "quick_fix",
            session: { classId, classCode: classId, sessionId, sessionNumber: 4, topic: "JS" },
            student: {
              studentId: ui4StuId,
              fullName: "Lê Minh Quân",
              isActive: true,
              attendanceStatus: "PRESENT",
              quickTags: ["✅ Tiếp thu tốt"],
              teacherNote: "Ghi chú cũ từ Tab A",
              currentCommentText: tabBNewText,
              expectedRowVer: 2,
            },
          }),
        })
      );
      const staleNoteJson = await staleNoteRes.json();
      assert.equal(staleNoteRes.status, 409);
      assert.equal(staleNoteJson.reason, "DRAFT_CONTENT_CONFLICT");
      assert.equal(ui4GeminiCalls, 0);

      // 3. Stale quickTags with matching expectedRowVer -> HTTP 409 DRAFT_CONTENT_CONFLICT, 0 Gemini calls!
      const staleTagsRes = await generateAiPOST(
        new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
          method: "POST",
          headers: localHeaders,
          body: JSON.stringify({
            mode: "quick_fix",
            session: { classId, classCode: classId, sessionId, sessionNumber: 4, topic: "JS" },
            student: {
              studentId: ui4StuId,
              fullName: "Lê Minh Quân",
              isActive: true,
              attendanceStatus: "PRESENT",
              quickTags: ["🐢 Tiếp thu chậm"],
              teacherNote: "Ghi chú mới từ Tab B",
              currentCommentText: tabBNewText,
              expectedRowVer: 2,
            },
          }),
        })
      );
      const staleTagsJson = await staleTagsRes.json();
      assert.equal(staleTagsRes.status, 409);
      assert.equal(staleTagsJson.reason, "DRAFT_CONTENT_CONFLICT");
      assert.equal(ui4GeminiCalls, 0);

      // 4. Stale checkpointData with matching expectedRowVer -> HTTP 409 DRAFT_CONTENT_CONFLICT, 0 Gemini calls!
      const staleCpRes = await generateAiPOST(
        new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
          method: "POST",
          headers: localHeaders,
          body: JSON.stringify({
            mode: "quick_fix",
            session: { classId, classCode: classId, sessionId, sessionNumber: 4, topic: "JS" },
            student: {
              studentId: ui4StuId,
              fullName: "Lê Minh Quân",
              isActive: true,
              attendanceStatus: "PRESENT",
              quickTags: ["✅ Tiếp thu tốt"],
              teacherNote: "Ghi chú mới từ Tab B",
              currentCommentText: tabBNewText,
              checkpointData: { cpStage: 1, theoryScore: 3.0, practiceScore: 4.0, competencyScores: null },
              expectedRowVer: 2,
            },
          }),
        })
      );
      const staleCpJson = await staleCpRes.json();
      assert.equal(staleCpRes.status, 409);
      assert.equal(staleCpJson.reason, "DRAFT_CONTENT_CONFLICT");
      assert.equal(ui4GeminiCalls, 0);

      // 5. Empty dbRecord.finalText: synthesized 3-part text matches (200), mismatched text rejects (409)!
      const ui4EmptyStuId = "STU_UI4_EMPTY";
      studentRepo.upsert({
        studentId: ui4EmptyStuId,
        classId,
        fullName: "Phạm Bảo Châu",
        isActive: 1,
      });
      sessionFeedbackRepo.upsert({
        classId,
        sessionId,
        studentId: ui4EmptyStuId,
        attendanceStatus: "PRESENT",
        quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
        teacherNote: "Ổn định",
        strengths: "Con hiểu tốt Đićn tử cơ bản.",
        improvements: "Con cần kiểm tra kỹ lỗi chính tả.",
        actionPlan: "Ba mẹ nhắc con luyện tập đều đặn.",
        finalText: "",
        status: "DRAFT",
        checkpointDataJson: "{}",
        versionMetaJson: JSON.stringify({ rowVer: 1, fields: {} }),
      });

      const badSynthRes = await generateAiPOST(
        new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
          method: "POST",
          headers: localHeaders,
          body: JSON.stringify({
            mode: "quick_fix",
            session: { classId, classCode: classId, sessionId, sessionNumber: 4, topic: "JS" },
            student: {
              studentId: ui4EmptyStuId,
              fullName: "Phạm Bảo Châu",
              isActive: true,
              attendanceStatus: "PRESENT",
              quickTags: ["✅ Tiếp thu tốt"],
              teacherNote: "Ổn định",
              currentCommentText: tabAStaleText,
              expectedRowVer: 1,
            },
          }),
        })
      );
      assert.equal(badSynthRes.status, 409, "[UI-4 Empty] Văn bản lệch bản ghép 3 phần vẫn phải trả 409");
      assert.equal(ui4GeminiCalls, 0);

      const goodSynthText = [
        "- **Điểm mạnh của học viên:** Con hiểu tốt Đićn tử cơ bản.",
        "",
        "- **Điểm cần cải thiện:** Con cần kiểm tra kỹ lỗi chính tả.",
        "",
        "- **Lời khuyên:** Ba mẹ nhắc con luyện tập đều đặn.",
      ].join("\n");
      const goodSynthRes = await generateAiPOST(
        new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
          method: "POST",
          headers: localHeaders,
          body: JSON.stringify({
            mode: "quick_fix",
            session: { classId, classCode: classId, sessionId, sessionNumber: 4, topic: "JS" },
            student: {
              studentId: ui4EmptyStuId,
              fullName: "Phạm Bảo Châu",
              isActive: true,
              attendanceStatus: "PRESENT",
              quickTags: ["✅ Tiếp thu tốt"],
              teacherNote: "Ổn định",
              currentCommentText: goodSynthText,
              expectedRowVer: 1,
            },
          }),
        })
      );
      assert.equal(goodSynthRes.status, 200, "[UI-4 Empty] Bản ghép 3 phần khớp đúng SQLite phải trả 200");
      assert.equal(ui4GeminiCalls, 1);

      // 6. [ADV-01h] Omitted currentCommentText against saved draft (clean finalText OR empty finalText with 3 parts)
      //    + forged client `qcWarnings` MUST return HTTP 409 DRAFT_CONTENT_CONFLICT with 0 Gemini calls!
      const ui4CleanStuId = "STU_UI4_CLEAN";
      const cleanTabBText = [
        "- **Điểm mạnh của học viên:** Bản B mới của GV đã hoàn chỉnh và trình bày rõ ràng, mạch lạc.",
        "",
        "- **Điểm cần cải thiện:** Con cần rà soát kỹ các bước thực hành trước khi nộp bài.",
        "",
        "- **Lời khuyên:** Ba mẹ đồng hành cùng con ôn tập bài học đều đặn tại nhà.",
      ].join("\n");
      studentRepo.upsert({
        studentId: ui4CleanStuId,
        classId,
        fullName: "Đặng Quốc Khánh",
        isActive: 1,
      });
      sessionFeedbackRepo.upsert({
        classId,
        sessionId,
        studentId: ui4CleanStuId,
        attendanceStatus: "PRESENT",
        quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
        teacherNote: "Con học ổn định.",
        strengths: "Bản B mới của GV đã hoàn chỉnh và trình bày rõ ràng, mạch lạc.",
        improvements: "Con cần rà soát kỹ các bước thực hành trước khi nộp bài.",
        actionPlan: "Ba mẹ đồng hành cùng con ôn tập bài học đều đặn tại nhà.",
        finalText: cleanTabBText,
        status: "DRAFT",
        checkpointDataJson: "{}",
        versionMetaJson: JSON.stringify({ rowVer: 2, fields: {} }),
      });

      const forgedWarnings = [
        {
          code: "SUSPICIOUS_CHAR",
          category: "TEXT_FIXABLE",
          severity: "warning",
          label: "Nghi vấn ký tự lạ/chính tả",
          message: "Forged stale warning from Tab A",
        },
      ];

      // 6a: Omitted currentCommentText + matching expectedRowVer=2 + forged qcWarnings -> HTTP 409 DRAFT_CONTENT_CONFLICT, 0 Gemini calls!
      const omittedDraftRes = await generateAiPOST(
        new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
          method: "POST",
          headers: localHeaders,
          body: JSON.stringify({
            mode: "quick_fix",
            session: { classId, classCode: classId, sessionId, sessionNumber: 4, topic: "JS" },
            student: {
              studentId: ui4CleanStuId,
              fullName: "Đặng Quốc Khánh",
              isActive: true,
              attendanceStatus: "PRESENT",
              quickTags: ["✅ Tiếp thu tốt"],
              teacherNote: "Con học ổn định.",
              expectedRowVer: 2,
              status: "DRAFT",
            },
            qcWarnings: forgedWarnings,
          }),
        })
      );
      const omittedDraftJson = await omittedDraftRes.json();
      assert.equal(
        omittedDraftRes.status,
        409,
        `[ADV-01h] Thiếu currentCommentText khi DB đã có bản nháp phải trả 409 (got ${omittedDraftRes.status})`
      );
      assert.equal(omittedDraftJson.conflict, true);
      assert.equal(omittedDraftJson.reason, "DRAFT_CONTENT_CONFLICT");
      assert.equal(ui4GeminiCalls, 1, "[ADV-01h] Tuyệt đối 0 lượt gọi Gemini khi thiếu currentCommentText");

      // 6b: Omitted currentCommentText against dbRecord with empty finalText but saved 3 parts -> HTTP 409 DRAFT_CONTENT_CONFLICT, 0 Gemini calls!
      const omitted3PartsRes = await generateAiPOST(
        new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
          method: "POST",
          headers: localHeaders,
          body: JSON.stringify({
            mode: "quick_fix",
            session: { classId, classCode: classId, sessionId, sessionNumber: 4, topic: "JS" },
            student: {
              studentId: ui4EmptyStuId,
              fullName: "Phạm Bảo Châu",
              isActive: true,
              attendanceStatus: "PRESENT",
              quickTags: ["✅ Tiếp thu tốt"],
              teacherNote: "Ổn định",
              expectedRowVer: 1,
            },
            qcWarnings: forgedWarnings,
          }),
        })
      );
      const omitted3PartsJson = await omitted3PartsRes.json();
      assert.equal(omitted3PartsRes.status, 409);
      assert.equal(omitted3PartsJson.reason, "DRAFT_CONTENT_CONFLICT");
      assert.equal(ui4GeminiCalls, 1);

      // 6c: Supplied matching CLEAN currentCommentText + forged client qcWarnings -> HTTP 422 NO_TEXT_FIXABLE_WARNING, 0 Gemini calls!
      const forgedWarningsOnCleanRes = await generateAiPOST(
        new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
          method: "POST",
          headers: localHeaders,
          body: JSON.stringify({
            mode: "quick_fix",
            session: { classId, classCode: classId, sessionId, sessionNumber: 4, topic: "JS" },
            student: {
              studentId: ui4CleanStuId,
              fullName: "Đặng Quốc Khánh",
              isActive: true,
              attendanceStatus: "PRESENT",
              quickTags: ["✅ Tiếp thu tốt"],
              teacherNote: "Con học ổn định.",
              currentCommentText: cleanTabBText,
              expectedRowVer: 2,
              status: "DRAFT",
            },
            qcWarnings: forgedWarnings,
          }),
        })
      );
      const forgedWarningsOnCleanJson = await forgedWarningsOnCleanRes.json();
      assert.equal(
        forgedWarningsOnCleanRes.status,
        422,
        `[ADV-01h] Client giả mạo qcWarnings trên bản nháp sạch phải bị từ chối 422 (got ${forgedWarningsOnCleanRes.status})`
      );
      assert.equal(forgedWarningsOnCleanJson.rejected, true);
      assert.ok(
        forgedWarningsOnCleanJson.rejectedCodes?.includes("NO_TEXT_FIXABLE_WARNING"),
        `[ADV-01h] Phải trả NO_TEXT_FIXABLE_WARNING (got ${JSON.stringify(forgedWarningsOnCleanJson.rejectedCodes)})`
      );
      assert.equal(ui4GeminiCalls, 1, "[ADV-01h] Tuyệt đối 0 lượt gọi Gemini khi bản nháp sạch có qcWarnings giả");
    } finally {
      globalThis.fetch = origFetch;
    }
    console.log("  -> PASS UI-4 Server.");

    console.log("\n✅ TẤT CẢ KIỂM THỬ CÔ LẬP v3.9.44 AI GUARD [G1a–d, G2a/b/qa/qb, G3a–d, G4, G5a/b, UI-4] ĐỀU PASS 100%!");
  } finally {
    closeDb();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error("❌ KIỂM THỬ v3.9.44 AI GUARD THẤT BẠI:", err);
  process.exit(1);
});
