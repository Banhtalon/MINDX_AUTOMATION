/**
 * KIỂM THỬ TOÀN DIỆN v3.9.42 — ISOMORPHIC QC GUARD, CHECKPOINT 7/9 ĐNL, PII SCRUBBING & AI QUICK-FIX PREVIEW
 *
 * Bao phủ đầy đủ các mã ca kiểm thử:
 * - [Q05] `inspectSuspiciousCharacters`: chuẩn hóa NFC trước (0 báo nhầm tiếng Việt NFD), bỏ qua URL, mã/file
 *         (`*.sb3`, `*.py`, `PyQt6`, `CSS`, `C++`, `getElementById`, `__init__`, `HTML`, `JSON`), `allowedNames`,
 *         bắt `Đićn`, `ć`, `č`, `ł`, `\uFFFD`, ký tự điều khiển, lộ `STUDENT_01` / `STUDENT_PEER`.
 * - [Q03] `inspectSessionCommentQc`: bỏ qua học sinh `ABSENT` buổi thường, học sinh `isActive === false`, Buổi 14;
 *         phân loại đúng `TEXT_FIXABLE` vs `SCORE_SYNC` vs `INFO`; `inspectSessionSummaryQc` kiểm tra ô Summary riêng.
 * - [Q02/Q01/Q25] Checkpoint: `0` điểm LT/TH là điểm hợp lệ (KHÔNG báo thiếu), LEGO 7 tiêu chí ĐNL KHÔNG báo thiếu LT/TH
 *         và bỏ qua hoàn toàn 2 khóa thừa; 4–5★ cho phép gợi ý nâng cao nhưng bắt chê yếu/thiếu/cần khắc phục;
 *         1–2★ bắt nếu chưa nêu trong Cải thiện/Lời khuyên; `competencyBreakdown` đủ 7 (LEGO) / 9 (Coding/Robotics) kèm `source`.
 * - [Q04] Mẫu 1 làm mềm câu dẫn/kết sư phạm hợp tác nhưng khóa cứng 100% dòng `+ ` và `(X lần)`; không cho AI bịa `+ `
 *         khi học sinh 0 lỗi; từ chối đề xuất AI sửa nhanh khi rơi lỗi, đổi `(2 lần)` -> `(1 lần)` hoặc `"một lần"`,
 *         đổi tiêu đề điểm Checkpoint, thêm `"thường xuyên vi phạm"`, hoặc thiếu 1 trong 3 gạch đầu dòng bắt buộc.
 * - [Q29] `scrubPeerNamesAndContacts` ẩn danh tên mục tiêu, toàn bộ tên bạn cùng lớp (đầy đủ & rút gọn), SĐT `0\d{8,10}`/`+84\d{8,10}`,
 *         email; API `POST /api/session-comments/generate-ai` (`mode: "quick_fix"`) trả về preview + `contextPin`
 *         và KHÔNG BAO GIỜ ghi đè SQLite.
 *
 * Chạy 100% cô lập trong `os.tmpdir()` — KHÔNG chạm dữ liệu thật trong `data/`.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3942-ai-qc-"));
  const tmpConfigDir = path.join(tmpRoot, "config");
  const tmpDbPath = path.join(tmpRoot, "test_v3942_ai_qc.db");
  const tmpRunningClassesPath = path.join(tmpRoot, "running_classes.json");
  fs.mkdirSync(tmpConfigDir, { recursive: true });

  const realConfigDir = path.join(process.cwd(), "data", "config");
  for (const cfgFile of ["courses_syllabus.json", "quick_tags.json"]) {
    const srcPath = path.join(realConfigDir, cfgFile);
    if (fs.existsSync(srcPath)) {
      fs.copyFileSync(srcPath, path.join(tmpConfigDir, cfgFile));
    }
  }

  process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
  process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
  process.env.MINDX_DB_PATH = tmpDbPath;
  process.env.MINDX_CONFIG_DIR = tmpConfigDir;
  process.env.MINDX_RUNNING_CLASSES_PATH = tmpRunningClassesPath;
  process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "TEST_V3942_DUMMY_KEY";

  const { closeDb, classSessionRepo, sessionFeedbackRepo, studentRepo } = await import(
    "../src/lib/db/sqlite"
  );
  const {
    SUSPICIOUS_CHAR_LABEL,
    inspectSessionCommentQc,
    inspectSessionSummaryQc,
    inspectSuspiciousCharacters,
    validateAiQuickFixProposal,
  } = await import("../src/lib/comments/comment-qc-guard");
  const {
    CommentGenerator,
    buildCheckpointCompetencyBreakdown,
    extractRecordedIssuesForPrompt,
    normalizeCandidImprovementsWithPlusBullets,
    scrubPeerNamesAndContacts,
  } = await import("../src/lib/gemini/comment-generator");
  const { POST: generateAiPOST } = await import(
    "../src/app/api/session-comments/generate-ai/route"
  );

  try {
    console.log("🚀 BẮT ĐẦU KIỂM THỬ v3.9.42 AI QC GUARD (Cô lập tại):", tmpRoot);

    // =========================================================================
    // [PURITY] Isomorphic purity & Next.js API route export guard
    // =========================================================================
    console.log("\n[PURITY] Kiểm tra comment-qc-guard.ts 0 Node import & generate-ai/route.ts 0 non-route export...");
    const qcGuardSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/lib/comments/comment-qc-guard.ts"),
      "utf8"
    );
    assert.equal(
      /from\s+["'](?:node:|fs|path|crypto|os|better-sqlite3|\.\.\/db\/)/m.test(qcGuardSource),
      false,
      "[PURITY] comment-qc-guard.ts TUYỆT ĐỐI không được import module Node-only hoặc DB!"
    );

    const routeSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/app/api/session-comments/generate-ai/route.ts"),
      "utf8"
    );
    const exportedDecls = Array.from(
      routeSource.matchAll(/^\s*export\s+(?:async\s+)?(?:function|const|let|var|class|type|interface)\s+([A-Za-z0-9_]+)/gm)
    ).map((m) => m[1]);
    assert.deepEqual(
      exportedDecls,
      ["POST"],
      `[PURITY] generate-ai/route.ts chỉ được export POST (thực tế: ${exportedDecls.join(", ")})`
    );
    console.log("  -> PASS PURITY.");

    // =========================================================================
    // [Q05] Suspicious Characters: NFD Vietnamese, Code Tokens, URLs, Đićn, Leaks
    // =========================================================================
    console.log("\n[Q05] Kiểm tra inspectSuspiciousCharacters (NFD, code/URL, allowedNames, Đićn, leaks)...");
    const validVietnameseNfd = (
      "- **Điểm mạnh của học viên:** Con nắm vững kiến thức tiếng Việt có dấu đầy đủ như ă, â, đ, ê, ô, ơ, ư, ệ, ằ, ữ, ỹ và hoàn thành bài rất tốt.\n\n" +
      "- **Điểm cần cải thiện:** Con chú ý kiểm tra tệp *.sb3, *.py, PyQt6, HTML, CSS, C++, JSON, getElementById, __init__ và tài liệu tại https://docs.google.com/document/d/1AbC_ć?tab=1.\n\n" +
      "- **Lời khuyên:** Ba mẹ động viên con ôn luyện thêm 15 phút mỗi ngày."
    ).normalize("NFD");

    const nfdCheck = inspectSuspiciousCharacters(validVietnameseNfd);
    assert.equal(nfdCheck.hasSuspiciousChars, false, "[Q05] Tiếng Việt tổ hợp NFD + code/URL phải có 0 cảnh báo giả");
    assert.equal(nfdCheck.hasLeakedTokens, false, "[Q05] Không lộ token ẩn danh");
    assert.equal(nfdCheck.label, SUSPICIOUS_CHAR_LABEL);

    // Allowed foreign student names should not trigger false positives
    const foreignNameCheck = inspectSuspiciousCharacters(
      "Con phối hợp tốt với nhóm (Zoë và Müller hỗ trợ kỹ thuật).",
      { allowedNames: ["Zoë Müller", "Łukasz Kowalski"] }
    );
    assert.equal(
      foreignNameCheck.hasSuspiciousChars,
      false,
      "[Q05] Tên nước ngoài nằm trong allowedNames không được báo nhầm"
    );

    // Garbled foreign diacritics like Đićn, ł, č, ń, ś, ź, ż MUST be caught
    const garbledCheck = inspectSuspiciousCharacters(
      "Con thiết kế mạch Đićn và lập trình động cơ chạy ổn định."
    );
    assert.equal(garbledCheck.hasSuspiciousChars, true, "[Q05] Phải bắt được ký tự lỗi Đićn");
    assert.ok(garbledCheck.suspiciousTokens.includes("Đićn"), "[Q05] Phải nêu đúng từ lỗi Đićn");
    assert.equal(garbledCheck.label, "Nghi vấn ký tự lạ/chính tả");

    const moreGarbled = inspectSuspiciousCharacters("Thao tác čhính xác với łớp và ńội dung śẵn źõ żõ.");
    assert.equal(moreGarbled.hasSuspiciousChars, true, "[Q05] Phải bắt được č/ł/ń/ś/ź/ż");
    assert.ok(moreGarbled.suspiciousTokens.length >= 5);

    const replCheck = inspectSuspiciousCharacters("Nội dung bị lỗi mã hóa \uFFFD khi lưu.");
    assert.equal(replCheck.hasSuspiciousChars, true);
    assert.equal(replCheck.hasReplacementChar, true);

    const ctrlCheck = inspectSuspiciousCharacters("Nội dung chứa ký tự ẩn\u0007.");
    assert.equal(ctrlCheck.hasSuspiciousChars, true);
    assert.equal(ctrlCheck.hasControlChar, true);

    const leakCheck = inspectSuspiciousCharacters(
      "Học viên STUDENT_01 phối hợp cùng STUDENT_PEER rất tích cực."
    );
    assert.equal(leakCheck.hasLeakedTokens, true);
    assert.deepEqual(leakCheck.leakedTokens, ["STUDENT_01", "STUDENT_PEER"]);
    console.log("  -> PASS Q05.");

    // =========================================================================
    // [Q03] Absent Regular, Inactive, Session 14 Skipped + Summary QC
    // =========================================================================
    console.log("\n[Q03] Kiểm tra bỏ qua HS vắng buổi thường, HS đã nghỉ, Buổi 14 & Summary QC...");
    const absentRegular = inspectSessionCommentQc({
      commentText: "",
      attendanceStatus: "ABSENT",
      isActive: true,
      sessionNumber: 3,
      classCode: "VT-C4K-CSA04",
      isCheckpointSession: false,
    });
    assert.equal(absentRegular.skipped, true, "[Q03] HS vắng buổi thường phải được bỏ qua");
    assert.deepEqual(absentRegular.warnings, [], "[Q03] HS vắng buổi thường không được cảnh báo thiếu 3 mục");
    assert.equal(absentRegular.hasTextFixableIssue, false);

    const inactiveStudent = inspectSessionCommentQc({
      commentText: "",
      attendanceStatus: "PRESENT",
      isActive: false,
      sessionNumber: 3,
      classCode: "VT-C4K-CSA04",
    });
    assert.equal(inactiveStudent.skipped, true, "[Q03] HS isActive=false phải được bỏ qua");
    assert.deepEqual(inactiveStudent.warnings, []);
    assert.equal(inactiveStudent.hasTextFixableIssue, false);

    const session14Skip = inspectSessionCommentQc({
      commentText: "Ngắn",
      attendanceStatus: "PRESENT",
      isActive: true,
      sessionNumber: 14,
      classCode: "VT-C4K-CSA04",
    });
    assert.equal(session14Skip.skipped, true, "[Q03] Buổi 14 có biểu mẫu riêng phải được bỏ qua");
    assert.deepEqual(session14Skip.warnings, []);

    // Summary QC helper (class-level)
    const emptySummaryQc = inspectSessionSummaryQc("   ");
    assert.equal(emptySummaryQc.hasWarning, true);
    assert.equal(emptySummaryQc.warnings[0].code, "SUMMARY_EMPTY");

    const shortSummaryQc = inspectSessionSummaryQc("Bài 3");
    assert.equal(shortSummaryQc.hasWarning, true);
    assert.equal(shortSummaryQc.warnings[0].code, "SUMMARY_TOO_SHORT");

    const garbledSummaryQc = inspectSessionSummaryQc("Bài 3: Mạch Đićn cơ bản và lập trình cảm biến");
    assert.equal(garbledSummaryQc.hasWarning, true);
    assert.ok(garbledSummaryQc.warnings.some((w) => w.code === "SUMMARY_SUSPICIOUS_CHARS"));

    const cleanSummaryQc = inspectSessionSummaryQc("Bài 3: Lập trình vòng lặp for và xử lý danh sách trong Python.");
    assert.equal(cleanSummaryQc.hasWarning, false);
    console.log("  -> PASS Q03.");

    // =========================================================================
    // [Q02 / Q01 / Q25] Checkpoint QC: 0 score != missing, LEGO 7 specs, 4-5★ vs 1-2★
    // =========================================================================
    console.log("\n[Q02/Q01/Q25] Kiểm tra Checkpoint QC (điểm 0 hợp lệ, LEGO 7 ô, mâu thuẫn 4-5★, 1-2★ chưa nêu)...");
    const cleanCodingComment = [
      "📊 **Kết quả Checkpoint 1:** Lý thuyết **0.0/5.0** | Thực hành **0.0/5.0** | Điểm năng lực **3.78/5.0**",
      "- **Điểm mạnh của học viên:** Con hoàn thành đúng yêu cầu bài tập cơ bản, thao tác máy tính khá nhanh và hợp tác nhóm tích cực.",
      "",
      "- **Điểm cần cải thiện:** Con có thể thử thêm một cách giải sáng tạo hơn khi mở rộng bài toán; cần ôn lại kiến thức tại lớp và luyện tập thêm bài tập về nhà (BTVN) đều đặn.",
      "",
      "- **Lời khuyên:** Ba mẹ đồng hành cùng con **ôn lại kiến thức nền tảng** và **làm đầy đủ BTVN mỗi tuần** để cải thiện kết quả ở chặng tiếp theo.",
    ].join("\n");

    const zeroScoreCodingQc = inspectSessionCommentQc({
      commentText: cleanCodingComment,
      attendanceStatus: "PRESENT",
      isActive: true,
      sessionNumber: 5,
      classCode: "VT-C4K-CSA04",
      isCheckpointSession: true,
      checkpointData: {
        cpStage: 1,
        isRobotics: false,
        isLego: false,
        theoryScore: 0,
        practiceScore: 0,
        competencyScores: {
          knowledgeInClass: 2,
          knowledgeSelfStudy: 3,
          skillCommunication: 4,
          skillComputerUse: 4,
          skillProblemSolving: 3,
          skillCreativity: 5, // 5★ with enrichment "Con có thể thử thêm một cách giải sáng tạo hơn" -> MUST NOT contradict!
          skillComputational: 3,
          attitudeHomework: 2,
          attitudeInClass: 4,
        },
        competencyAverage: 3.33,
      },
    });
    assert.equal(
      zeroScoreCodingQc.warnings.some((w) => w.code === "CHECKPOINT_SCORE_MISSING"),
      false,
      "[Q02] Điểm LT=0 và TH=0 là điểm hợp lệ, TUYỆT ĐỐI không được báo thiếu!"
    );
    assert.equal(
      zeroScoreCodingQc.warnings.some((w) => w.code === "CHECKPOINT_STAR_CONTRADICTION"),
      false,
      "[Q02] Gợi ý nâng cao ở tiêu chí 5★ ('Con có thể thử thêm một cách giải sáng tạo hơn') KHÔNG được báo mâu thuẫn!"
    );
    assert.equal(
      zeroScoreCodingQc.warnings.some((w) => w.code === "CHECKPOINT_LOW_STAR_UNMENTIONED"),
      false,
      "[Q02] Tiêu chí 2★ (kiến thức tại lớp & BTVN) đã được đề cập -> không cảnh báo"
    );

    // Non-LEGO with NULL practiceScore -> SCORE_SYNC warning ONLY (hasTextFixableIssue = false!)
    const missingThCodingQc = inspectSessionCommentQc({
      commentText: cleanCodingComment,
      attendanceStatus: "PRESENT",
      isActive: true,
      sessionNumber: 5,
      classCode: "VT-C4K-CSA04",
      isCheckpointSession: true,
      checkpointData: {
        cpStage: 1,
        isRobotics: false,
        theoryScore: 4.0,
        practiceScore: null,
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
      },
    });
    const missingScoreWarn = missingThCodingQc.warnings.find(
      (w) => w.code === "CHECKPOINT_SCORE_MISSING"
    );
    assert.ok(missingScoreWarn, "[Q02] Lớp thường thiếu điểm TH (null) phải cảnh báo CHECKPOINT_SCORE_MISSING");
    assert.equal(missingScoreWarn.category, "SCORE_SYNC", "[Q02] Thiếu điểm phải thuộc loại SCORE_SYNC (không hiện nút AI sửa nhanh)");
    assert.equal(missingThCodingQc.hasScoreSyncIssue, true);
    assert.equal(missingThCodingQc.hasTextFixableIssue, false);

    // LEGO class (7 specs ONLY): null LT/TH NEVER flagged, stale extra keys (attitudeHomework: 1, knowledgeSelfStudy: 5) IGNORED!
    const legoComment = [
      "📊 **Kết quả Checkpoint 1:** Điểm năng lực **4.29/5.0**",
      "- **Điểm mạnh của học viên:** Con lắp ráp mô hình LEGO chắc chắn, phối hợp nhóm tốt và giữ thái độ học tập tích cực.",
      "",
      "- **Điểm cần cải thiện:** Con còn yếu tư duy sáng tạo mô hình khi tự thiết kế chi tiết mới; phần tự học chưa tốt.",
      "",
      "- **Lời khuyên:** Ba mẹ khuyến khích con quan sát thêm các cơ cấu chuyển động quen thuộc quanh nhà.",
    ].join("\n");

    const legoQc = inspectSessionCommentQc({
      commentText: legoComment,
      attendanceStatus: "PRESENT",
      isActive: true,
      sessionNumber: 5,
      classCode: "VT-ROB4B01",
      isCheckpointSession: true,
      checkpointData: {
        cpStage: 1,
        isRobotics: true,
        isLego: true,
        theoryScore: null,
        practiceScore: null,
        competencyScores: {
          knowledgeInClass: 5,
          knowledgeSelfStudy: 5, // Stale non-LEGO key -> MUST be ignored for LEGO!
          skillCommunication: 4,
          skillComputerUse: 4,
          skillProblemSolving: 2, // 2★ unmentioned in Improvements/ActionPlan -> MUST warn!
          skillCreativity: 5, // 5★ contradicted by "còn yếu tư duy sáng tạo" -> MUST warn!
          skillComputational: 4,
          attitudeHomework: 1, // Stale non-LEGO key -> MUST be ignored for LEGO!
          attitudeInClass: 5,
        },
        competencyAverage: 4.14,
      },
    });
    assert.equal(
      legoQc.warnings.some((w) => w.code === "CHECKPOINT_SCORE_MISSING"),
      false,
      "[Q02] Lớp LEGO tuyệt đối không được báo thiếu điểm LT/TH"
    );
    assert.equal(
      legoQc.warnings.some((w) => w.competencyKey === "attitudeHomework" || w.competencyKey === "knowledgeSelfStudy"),
      false,
      "[Q25] Lớp LEGO chỉ kiểm tra đúng 7 tiêu chí, bỏ qua sạch 2 khóa không thuộc LEGO"
    );
    assert.ok(
      legoQc.warnings.some(
        (w) => w.code === "CHECKPOINT_STAR_CONTRADICTION" && w.competencyKey === "skillCreativity"
      ),
      "[Q02] Phải bắt mâu thuẫn 5★ 'tư duy sáng tạo' khi nhận xét viết 'còn yếu tư duy sáng tạo'"
    );
    assert.ok(
      legoQc.warnings.some(
        (w) => w.code === "CHECKPOINT_LOW_STAR_UNMENTIONED" && w.competencyKey === "skillProblemSolving"
      ),
      "[Q02] Phải bắt tiêu chí 2★ 'giải quyết vấn đề' chưa được đề cập trong Cải thiện/Lời khuyên"
    );

    // Also verify buildCheckpointCompetencyBreakdown strictly outputs 7 for LEGO and 9 for Coding
    const legoBreakdown = buildCheckpointCompetencyBreakdown(
      {
        cpStage: 1,
        isRobotics: true,
        isLego: true,
        theoryScore: null,
        practiceScore: null,
        competencyScores: {
          knowledgeInClass: 5,
          knowledgeSelfStudy: 1,
          skillCommunication: 4,
          skillComputerUse: 4,
          skillProblemSolving: 2,
          skillCreativity: 5,
          skillComputational: 3,
          attitudeHomework: 1,
          attitudeInClass: 5,
        },
        competencyAverage: 4.0,
        competencySourceByKey: {
          knowledgeInClass: "LMS_CONFIRMED",
          skillProblemSolving: "MANUAL_UI",
        },
        competencySource: "AUTO_SUGGESTED",
      },
      "VT-ROB4B01",
      true
    );
    assert.equal(legoBreakdown.length, 7, "[Q25] LEGO breakdown phải đúng 7 tiêu chí");
    assert.equal(
      legoBreakdown.some((b) => b.key === "attitudeHomework" || b.key === "knowledgeSelfStudy"),
      false
    );
    assert.equal(legoBreakdown.find((b) => b.key === "knowledgeInClass")?.source, "LMS_CONFIRMED");
    assert.equal(legoBreakdown.find((b) => b.key === "skillProblemSolving")?.band, "low_1_2");
    assert.equal(legoBreakdown.find((b) => b.key === "skillProblemSolving")?.source, "MANUAL_UI");
    assert.equal(legoBreakdown.find((b) => b.key === "skillComputational")?.band, "medium_3");
    assert.equal(legoBreakdown.find((b) => b.key === "skillComputational")?.source, "AUTO_SUGGESTED");

    const codingBreakdown = buildCheckpointCompetencyBreakdown(
      {
        cpStage: 1,
        isRobotics: false,
        theoryScore: 4.5,
        practiceScore: 4.0,
        competencyScores: {
          knowledgeInClass: 5,
          knowledgeSelfStudy: 4,
          skillCommunication: 4,
          skillComputerUse: 4,
          skillProblemSolving: 3,
          skillCreativity: 5,
          skillComputational: 4,
          attitudeHomework: 2,
          attitudeInClass: 5,
        },
        competencyAverage: 4.0,
        lmsCompetencyScores: {
          knowledgeInClass: 5,
          knowledgeSelfStudy: 4,
          skillCommunication: 4,
          skillComputerUse: 4,
          skillProblemSolving: 3,
          skillCreativity: 5,
          skillComputational: 4,
          attitudeHomework: 2,
          attitudeInClass: 5,
        },
      },
      "VT-C4K-CSA04",
      false
    );
    assert.equal(codingBreakdown.length, 9, "[Q25] Coding breakdown phải đúng 9 tiêu chí");
    assert.ok(codingBreakdown.every((b) => b.source === "LMS_CONFIRMED"));
    console.log("  -> PASS Q02/Q01/Q25.");

    // =========================================================================
    // [Q04] Soften Mẫu 1 + Deterministic Count Lock + Zero Invented Issues
    // =========================================================================
    console.log("\n[Q04] Kiểm tra normalizeCandidImprovementsWithPlusBullets (làm mềm dẫn, khóa (X lần), cấm bịa +)...");
    const extracted2 = extractRecordedIssuesForPrompt(
      "Cần chấn chỉnh:\n+ Đi học muộn\n+ Nói chuyện riêng (2 lần)\n+ Làm việc riêng trong giờ (1 lần)",
      ["👀 Mất tập trung"],
      "LATE"
    );
    const repaired = normalizeCandidImprovementsWithPlusBullets(
      [
        "Hôm nay ý thức kỷ luật và sự chuẩn bị bài của con chưa tốt, cần chấn chỉnh ngay:",
        "  + **Đi học muộn** làm con vào lớp trễ.",
        "  + **Nói chuyện riêng (1 lần)** khi thầy đang giảng.", // AI altered 2 lần -> 1 lần!
        "  + **Tự ý rời khỏi chỗ ngồi (3 lần)** làm ảnh hưởng lớp.", // AI hallucinated violation!
      ].join("\n"),
      extracted2
    );
    assert.equal(
      /cần chấn chỉnh ngay|ý thức kỷ luật.*chưa tốt/i.test(repaired),
      false,
      `[Q04] Phải làm mềm câu dẫn nặng nề:\n${repaired}`
    );
    assert.ok(
      repaired.includes("Nói chuyện riêng (2 lần)"),
      `[Q04] Phải khóa phục hồi đúng '(2 lần)':\n${repaired}`
    );
    assert.equal(
      repaired.includes("Nói chuyện riêng (1 lần)"),
      false,
      "[Q04] Không được giữ số lần sai (1 lần)"
    );
    assert.ok(
      repaired.includes("Làm việc riêng trong giờ (1 lần)"),
      `[Q04] Phải giữ đủ lỗi bị AI bỏ sót:\n${repaired}`
    );
    assert.equal(
      repaired.includes("rời khỏi chỗ ngồi"),
      false,
      `[Q04] Phải loại bỏ lỗi vi phạm bị AI tự bịa:\n${repaired}`
    );

    // Spotless student (0 issues): AI tries to invent "+ " bullets -> MUST strip!
    const spotlessExtracted = extractRecordedIssuesForPrompt(
      "Con làm bài đầy đủ và tích cực.",
      ["✅ Tiếp thu tốt"],
      "PRESENT"
    );
    assert.equal(spotlessExtracted.hasIssuesToCorrect, false);
    const strippedSpotless = normalizeCandidImprovementsWithPlusBullets(
      "Con cần lưu ý:\n  + **Mất tập trung (1 lần)** khi làm bài.",
      spotlessExtracted
    );
    assert.equal(
      /^\s*\+\s+/m.test(strippedSpotless),
      false,
      `[Q04] Học sinh 0 lỗi không được có dòng + bịa:\n${strippedSpotless}`
    );
    console.log("  -> PASS Q04 (post-processing).");

    // =========================================================================
    // [Q29] scrubPeerNamesAndContacts & End-to-End API `mode: "quick_fix"`
    // =========================================================================
    console.log("\n[Q29 & Q04] Kiểm tra scrubPeerNamesAndContacts & API generate-ai mode='quick_fix'...");
    const allNames = [
      "Nguyễn Hoàng Anh",
      "Trần Minh Khôi",
      "Lê Ngọc Bảo Trâm",
      "Phạm Đức Huy",
    ];
    const scrubbedSample = scrubPeerNamesAndContacts(
      "Con Nguyễn Hoàng Anh hay nói chuyện với Trần Minh Khôi và bạn Bảo Trâm; SĐT mẹ 0912345678, số khác 091234567 hoặc +84987654321, email phuhuynh.test@gmail.com, ngày 17/12/2026.",
      "Nguyễn Hoàng Anh",
      "STUDENT_01",
      allNames
    );
    assert.equal(scrubbedSample.includes("Nguyễn Hoàng Anh"), false, "[Q29] Phải ẩn danh tên mục tiêu");
    assert.equal(scrubbedSample.includes("Trần Minh Khôi"), false, "[Q29] Phải ẩn danh họ tên bạn cùng lớp");
    assert.equal(scrubbedSample.includes("Minh Khôi"), false, "[Q29] Phải ẩn danh tên ngắn bạn cùng lớp");
    assert.equal(scrubbedSample.includes("Bảo Trâm"), false, "[Q29] Phải ẩn danh tên đệm+tên bạn cùng lớp");
    assert.equal(scrubbedSample.includes("0912345678"), false, "[Q29] Phải ẩn SĐT 10 số");
    assert.equal(scrubbedSample.includes("091234567"), false, "[Q29] Phải ẩn SĐT 9 số");
    assert.equal(scrubbedSample.includes("+84987654321"), false, "[Q29] Phải ẩn SĐT +84");
    assert.equal(scrubbedSample.includes("phuhuynh.test@gmail.com"), false, "[Q29] Phải ẩn email");
    assert.ok(scrubbedSample.includes("17/12/2026"), "[Q29] Ngày tháng hợp lệ không bị xóa nhầm thành SĐT");

    // Seed isolated SQLite DB for API tests
    const classId = "VT-C4K-CSA42";
    const sessionNum = 5;
    const sessionId = `${classId}_SESS_${sessionNum}`;
    classSessionRepo.upsert({
      classId,
      className: classId,
      sessionId,
      sessionNumber: sessionNum,
      topic: "Checkpoint 1 - Lập trình Python",
      date: "17/12/2026",
    });
    for (const [idx, fullName] of allNames.entries()) {
      studentRepo.upsert({
        studentId: `STU_${idx + 1}`,
        classId,
        fullName,
        isActive: 1,
      });
    }

    const origCheckpointHeader =
      "📊 **Kết quả Checkpoint 1:** Lý thuyết **4.0/5.0** | Thực hành **4.5/5.0** | Điểm năng lực **4.11/5.0**";
    const originalFlawedComment = [
      origCheckpointHeader,
      "- **Điểm mạnh của học viên:** Con hiểu tốt bài học Đićn tử và lập trình Python cùng bạn Minh Khôi.",
      "",
      "- **Điểm cần cải thiện:** Hôm nay ý thức kỷ luật của con chưa tốt, cần chấn chỉnh ngay:",
      "  + **Đi học muộn** nên vào lớp trễ.",
      "  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
      "",
      "- **Lời khuyên:** Ba mẹ liên hệ thầy qua 0912345678 hoặc abc@mindx.vn để phối hợp cùng con.",
    ].join("\n");

    const origCpData = {
      cpStage: 1 as const,
      isRobotics: false,
      isLego: false,
      theoryScore: 4.0,
      practiceScore: 4.5,
      competencyScores: {
        knowledgeInClass: 4,
        knowledgeSelfStudy: 4,
        skillCommunication: 4,
        skillComputerUse: 4,
        skillProblemSolving: 4,
        skillCreativity: 5,
        skillComputational: 4,
        attitudeHomework: 4,
        attitudeInClass: 4,
      },
      competencyAverage: 4.11,
      source: "LMS_SYNC" as const,
    };

    sessionFeedbackRepo.upsert({
      classId,
      sessionId,
      studentId: "STU_1",
      attendanceStatus: "LATE",
      quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt", "👀 Mất tập trung"]),
      teacherNote:
        "Cần chấn chỉnh:\n+ Đi học muộn\n+ Nói chuyện riêng (2 lần)\nGhi chú riêng: ngồi cạnh Trần Minh Khôi, mẹ số 0912345678.",
      strengths: "ORIGINAL_STRENGTHS",
      improvements: "ORIGINAL_IMPROVEMENTS",
      actionPlan: "ORIGINAL_ACTION",
      finalText: originalFlawedComment,
      status: "DRAFT",
      checkpointDataJson: JSON.stringify(origCpData),
      versionMetaJson: JSON.stringify({ rowVer: 3, fields: {} }),
    });

    const dbSnapshotBefore = JSON.stringify(
      sessionFeedbackRepo.findOne(classId, sessionId, "STU_1")
    );

    const localHeaders = { host: "127.0.0.1:3000", "Content-Type": "application/json" };
    const callQuickFixApi = async (mockGeminiPayload: Record<string, any>) => {
      let capturedBody = "";
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (_input: any, init?: any) => {
        capturedBody = typeof init?.body === "string" ? init.body : "";
        return new Response(
          JSON.stringify({
            candidates: [
              { content: { parts: [{ text: JSON.stringify(mockGeminiPayload) }] } },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as any;
      try {
        const res = await generateAiPOST(
          new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
              mode: "quick_fix",
              session: {
                classId,
                classCode: classId,
                sessionId,
                sessionNumber: sessionNum,
                topic: "Checkpoint 1 - Lập trình Python",
                isCheckpointSession: true,
              },
              student: {
                studentId: "STU_1",
                fullName: "Nguyễn Hoàng Anh",
                isActive: true,
                attendanceStatus: "LATE",
                currentCommentText: originalFlawedComment,
                checkpointData: origCpData,
              },
            }),
          })
        );
        const json = await res.json();
        return { status: res.status, json, capturedBody };
      } finally {
        globalThis.fetch = origFetch;
      }
    };

    // Case 1: Clean valid quick-fix proposal -> HTTP 200, 0 PII sent to Gemini, 0 DB mutation!
    const goodFix = await callQuickFixApi({
      strengths: "Con hiểu tốt bài học **Điện tử và lập trình Python**, thao tác thực hành vững vàng.",
      improvements:
        "Để con học tập hiệu quả và tiến bộ rõ rệt hơn, thầy xin trao đổi thẳng thắn một số thói quen con cần khắc phục:\n  + **Đi học muộn** nên vào lớp trễ.\n  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
      actionPlan:
        "Nhờ ba mẹ nhắc con **đi học đúng giờ** và **duy trì sự tập trung trong giờ học** để phát huy tối đa năng lực.",
      formattedFullComment:
        "- **Điểm mạnh của học viên:** Con hiểu tốt bài học **Điện tử và lập trình Python**, thao tác thực hành vững vàng.\n\n- **Điểm cần cải thiện:** Để con học tập hiệu quả và tiến bộ rõ rệt hơn, thầy xin trao đổi thẳng thắn một số thói quen con cần khắc phục:\n  + **Đi học muộn** nên vào lớp trễ.\n  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.\n\n- **Lời khuyên:** Nhờ ba mẹ nhắc con **đi học đúng giờ** và **duy trì sự tập trung trong giờ học** để phát huy tối đa năng lực.",
    });

    assert.equal(goodFix.status, 200, `[Q29] Quick-fix hợp lệ phải trả 200 (thực tế: ${JSON.stringify(goodFix.json)})`);
    assert.equal(goodFix.json.success, true);
    assert.ok(goodFix.json.proposal.formattedFullComment.startsWith(origCheckpointHeader));
    assert.ok(goodFix.json.proposal.formattedFullComment.includes("Nói chuyện riêng (2 lần)"));
    assert.equal(goodFix.json.proposal.formattedFullComment.includes("Đićn"), false);
    assert.deepEqual(goodFix.json.remainingWarnings, []);
    assert.equal(goodFix.json.contextPin.expectedRowVer, 3);
    assert.equal(goodFix.json.contextPin.studentId, "STU_1");

    // Verify ZERO PII leaked in Gemini prompt (Q29)
    for (const secret of [
      "Nguyễn Hoàng Anh",
      "Trần Minh Khôi",
      "Minh Khôi",
      "Lê Ngọc Bảo Trâm",
      "Bảo Trâm",
      "Phạm Đức Huy",
      "0912345678",
      "abc@mindx.vn",
    ]) {
      assert.equal(
        goodFix.capturedBody.includes(secret),
        false,
        `[Q29] TUYỆT ĐỐI không được gửi '${secret}' lên Gemini trong mode quick_fix!`
      );
    }

    // Case 2: Mocked Gemini DROPS an issue (`Đi học muộn`) -> REJECTED 422!
    const droppedIssueFix = await callQuickFixApi({
      strengths: "Con hiểu tốt bài học **Điện tử và lập trình Python**.",
      improvements:
        "Để con học tập hiệu quả hơn, thầy trao đổi thẳng thắn:\n  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
      actionPlan: "Nhờ ba mẹ nhắc con **tập trung hơn trong giờ**.",
      formattedFullComment: "IGNORED_REBUILT_FROM_PARTS",
    });
    assert.equal(droppedIssueFix.status, 422);
    assert.equal(droppedIssueFix.json.success, false);
    assert.equal(droppedIssueFix.json.rejected, true);
    assert.ok(droppedIssueFix.json.rejectedCodes.includes("DROPPED_ISSUE_BULLET"));

    // Case 3: Mocked Gemini changes `(2 lần)` -> `(1 lần)` -> REJECTED 422!
    const alteredCountNumFix = await callQuickFixApi({
      strengths: "Con hiểu tốt bài học **Điện tử và lập trình Python**.",
      improvements:
        "Để con học tập hiệu quả hơn, thầy trao đổi thẳng thắn:\n  + **Đi học muộn** nên vào lớp trễ.\n  + **Nói chuyện riêng (1 lần)** làm gián đoạn nhịp học.",
      actionPlan: "Nhờ ba mẹ nhắc con **đi học đúng giờ** và **tập trung hơn**.",
      formattedFullComment: "IGNORED_REBUILT_FROM_PARTS",
    });
    assert.equal(alteredCountNumFix.status, 422);
    assert.equal(alteredCountNumFix.json.rejected, true);
    assert.ok(alteredCountNumFix.json.rejectedCodes.includes("ALTERED_ISSUE_COUNT"));

    // Case 4: Mocked Gemini converts `(2 lần)` -> `"một lần"` in words -> REJECTED 422!
    const alteredCountWordFix = await callQuickFixApi({
      strengths: "Con hiểu tốt bài học **Điện tử và lập trình Python**.",
      improvements:
        "Để con học tập hiệu quả hơn, thầy trao đổi thẳng thắn:\n  + **Đi học muộn** nên vào lớp trễ.\n  + **Nói chuyện riêng một lần** làm gián đoạn nhịp học.",
      actionPlan: "Nhờ ba mẹ nhắc con **đi học đúng giờ** và **tập trung hơn**.",
      formattedFullComment: "IGNORED_REBUILT_FROM_PARTS",
    });
    assert.equal(alteredCountWordFix.status, 422);
    assert.ok(alteredCountWordFix.json.rejectedCodes.includes("ALTERED_ISSUE_COUNT"));

    // Case 5: Mocked Gemini leaks peer name `"Trần Minh Khôi"` -> REJECTED 422!
    const leakedPeerFix = await callQuickFixApi({
      strengths: "Con hiểu tốt bài học **Điện tử và lập trình Python**.",
      improvements:
        "Để con học tập hiệu quả hơn, thầy trao đổi thẳng thắn:\n  + **Đi học muộn** nên vào lớp trễ.\n  + **Nói chuyện riêng (2 lần)** với Trần Minh Khôi làm gián đoạn nhịp học.",
      actionPlan: "Nhờ ba mẹ nhắc con **đi học đúng giờ** và **tập trung hơn**.",
      formattedFullComment: "IGNORED_REBUILT_FROM_PARTS",
    });
    assert.equal(leakedPeerFix.status, 422);
    assert.ok(leakedPeerFix.json.rejectedCodes.includes("LEAKED_PEER_NAME"));

    // Case 6: Mocked Gemini introduces `"thường xuyên vi phạm"` -> REJECTED 422!
    const harshIntroFix = await callQuickFixApi({
      strengths: "Con hiểu tốt bài học **Điện tử và lập trình Python**.",
      improvements:
        "Con thường xuyên vi phạm nội quy lớp học như sau:\n  + **Đi học muộn** nên vào lớp trễ.\n  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
      actionPlan: "Nhờ ba mẹ nhắc con **đi học đúng giờ** và **tập trung hơn**.",
      formattedFullComment: "IGNORED_REBUILT_FROM_PARTS",
    });
    assert.equal(harshIntroFix.status, 422);
    assert.ok(harshIntroFix.json.rejectedCodes.includes("EXAGGERATED_NEGATIVE_PHRASE"));

    // Case 7: Mocked Gemini tampers Checkpoint header score (`4.0/5.0` -> `5.0/5.0`) -> REJECTED 422!
    const tamperedHeaderFix = await callQuickFixApi({
      strengths: "Con hiểu tốt bài học **Điện tử và lập trình Python**.",
      improvements:
        "Để con học tập hiệu quả hơn, thầy trao đổi thẳng thắn:\n  + **Đi học muộn** nên vào lớp trễ.\n  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
      actionPlan: "Nhờ ba mẹ nhắc con **đi học đúng giờ**.",
      formattedFullComment:
        "📊 **Kết quả Checkpoint 1:** Lý thuyết **5.0/5.0** | Thực hành **4.5/5.0** | Điểm năng lực **4.11/5.0**\n- **Điểm mạnh của học viên:** Con hiểu tốt bài học **Điện tử và lập trình Python**.\n\n- **Điểm cần cải thiện:** Để con học tập hiệu quả hơn, thầy trao đổi thẳng thắn:\n  + **Đi học muộn** nên vào lớp trễ.\n  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.\n\n- **Lời khuyên:** Nhờ ba mẹ nhắc con **đi học đúng giờ**.",
    });
    assert.equal(tamperedHeaderFix.status, 422);
    assert.ok(tamperedHeaderFix.json.rejectedCodes.includes("CHECKPOINT_HEADER_ALTERED"));

    // Case 8: Mocked Gemini leaks `STUDENT_01`, phone, or email -> REJECTED 422!
    const leakedTokenAndPhone = validateAiQuickFixProposal({
      originalText: originalFlawedComment,
      proposedText: [
        origCheckpointHeader,
        "- **Điểm mạnh của học viên:** Học viên STUDENT_01 hiểu tốt bài học Python.",
        "",
        "- **Điểm cần cải thiện:** Để con tiến bộ hơn:",
        "  + **Đi học muộn** nên vào lớp trễ.",
        "  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
        "",
        "- **Lời khuyên:** Ba mẹ gọi 0912345678 hoặc gửi test@mindx.vn.",
      ].join("\n"),
      targetFullName: "Nguyễn Hoàng Anh",
      peerStudentNames: ["Trần Minh Khôi"],
    });
    assert.equal(leakedTokenAndPhone.valid, false);
    assert.ok(leakedTokenAndPhone.codes.includes("LEAKED_ANONYMIZATION_TOKEN"));
    assert.ok(leakedTokenAndPhone.codes.includes("LEAKED_PHONE"));
    assert.ok(leakedTokenAndPhone.codes.includes("LEAKED_EMAIL"));

    // Case 9: Mocked Gemini omits `Lời khuyên` bullet -> REJECTED 422!
    const missingBulletFix = await callQuickFixApi({
      strengths: "Con hiểu tốt bài học **Điện tử và lập trình Python**.",
      improvements:
        "Để con tiến bộ hơn:\n  + **Đi học muộn** nên vào lớp trễ.\n  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
      actionPlan: "",
      formattedFullComment:
        "- **Điểm mạnh của học viên:** Con hiểu tốt bài học **Điện tử và lập trình Python**.\n\n- **Điểm cần cải thiện:** Để con tiến bộ hơn:\n  + **Đi học muộn** nên vào lớp trễ.\n  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
    });
    assert.equal(missingBulletFix.status, 422);
    assert.ok(missingBulletFix.json.rejectedCodes.includes("MISSING_MANDATORY_BULLETS"));

    // Verify SQLite DB row stayed 100% UNCHANGED across ALL quick_fix calls!
    const dbSnapshotAfter = JSON.stringify(
      sessionFeedbackRepo.findOne(classId, sessionId, "STU_1")
    );
    assert.equal(
      dbSnapshotAfter,
      dbSnapshotBefore,
      "[Q29] mode='quick_fix' TUYỆT ĐỐI không được ghi hay thay đổi bản ghi SQLite!"
    );

    // =========================================================================
    // [BATCH-COMPAT] Batch mode Checkpoint prompt (LEGO 7 specs & Coding 9 specs)
    // =========================================================================
    console.log("\n[BATCH-COMPAT] Kiểm tra batch mode tương thích ngược & prompt Checkpoint 7/9 ĐNL...");
    const legoClassId = "VT-ROB4B99";
    const legoSessId = `${legoClassId}_SESS_5`;
    classSessionRepo.upsert({
      classId: legoClassId,
      className: legoClassId,
      sessionId: legoSessId,
      sessionNumber: 5,
      topic: "Checkpoint 1 LEGO",
      date: "17/12/2026",
    });
    studentRepo.upsert({
      studentId: "LEGO_S1",
      classId: legoClassId,
      fullName: "Phạm Gia Bảo",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "LEGO_PEER",
      classId: legoClassId,
      fullName: "Vũ Nhật Quang",
      isActive: 1,
    });

    let capturedLegoPrompt = "";
    const origFetchBatch = globalThis.fetch;
    globalThis.fetch = (async (_input: any, init?: any) => {
      capturedLegoPrompt = typeof init?.body === "string" ? init.body : "";
      const payload = {
        feedbacks: [
          {
            anonymousId: "STUDENT_01",
            strengths: "Con lắp ráp mô hình LEGO chắc chắn và hợp tác tốt.",
            improvements: "Con có thể thử thêm một cách lắp khung nâng cao.",
            actionPlan: "Ba mẹ khích lệ con **tự khám phá thêm cơ cấu bánh răng** tại nhà.",
            formattedFullComment:
              "- **Điểm mạnh của học viên:** Con lắp ráp mô hình LEGO chắc chắn và hợp tác tốt.\n\n- **Điểm cần cải thiện:** Con có thể thử thêm một cách lắp khung nâng cao.\n\n- **Lời khuyên:** Ba mẹ khích lệ con **tự khám phá thêm cơ cấu bánh răng** tại nhà.",
          },
        ],
      };
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as any;

    try {
      const batchRes = await generateAiPOST(
        new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
          method: "POST",
          headers: localHeaders,
          body: JSON.stringify({
            session: {
              classId: legoClassId,
              classCode: legoClassId,
              sessionId: legoSessId,
              sessionNumber: 5,
              topic: "Checkpoint 1 LEGO",
              isCheckpointSession: true,
            },
            students: [
              {
                studentId: "LEGO_S1",
                fullName: "Phạm Gia Bảo",
                isActive: true,
                attendanceStatus: "PRESENT",
                quickTags: ["🔧 Lắp ráp đúng mẫu", "🤝 Hợp tác nhóm tốt"],
                teacherNote: "Con hợp tác vui vẻ với Vũ Nhật Quang, mẹ SĐT 0987654321.",
                checkpointData: {
                  cpStage: 1,
                  isRobotics: true,
                  isLego: true,
                  theoryScore: null,
                  practiceScore: null,
                  competencyScores: {
                    knowledgeInClass: 5,
                    knowledgeSelfStudy: 1, // non-LEGO key -> MUST NOT enter breakdown!
                    skillCommunication: 5,
                    skillComputerUse: 4,
                    skillProblemSolving: 4,
                    skillCreativity: 5,
                    skillComputational: 4,
                    attitudeHomework: 1, // non-LEGO key -> MUST NOT enter breakdown!
                    attitudeInClass: 5,
                  },
                  competencyAverage: 4.57,
                  source: "AUTO_PROCESS",
                },
              },
            ],
          }),
        })
      );
      assert.equal(batchRes.status, 200);
      const batchJson = await batchRes.json();
      assert.equal(batchJson.success, true);
      assert.equal(batchJson.data.length, 1);
      assert.equal(batchJson.data[0].status, "DRAFT");
      assert.ok(
        batchJson.data[0].formattedFullComment.includes("📊 **Kết quả Checkpoint 1:** Điểm năng lực **4.57/5.0**"),
        "[BATCH-COMPAT] LEGO Checkpoint phải gắn header không có LT/TH"
      );

      // Parse captured Gemini prompt text and inspect breakdown + PII scrubbing
      const promptBody = JSON.parse(capturedLegoPrompt);
      const promptText: string = promptBody?.contents?.[0]?.parts?.[0]?.text || capturedLegoPrompt;
      assert.equal(promptText.includes("Phạm Gia Bảo"), false, "[Q29] Batch prompt không lộ tên mục tiêu");
      assert.equal(promptText.includes("Vũ Nhật Quang"), false, "[Q29] Batch prompt không lộ tên bạn cùng lớp");
      assert.equal(promptText.includes("0987654321"), false, "[Q29] Batch prompt không lộ SĐT");
      assert.ok(promptText.includes('"competencyCount": 7'), "[Q25] LEGO prompt phải gửi đúng 7 tiêu chí ĐNL");
      assert.equal(
        promptText.includes('"attitudeHomework"'),
        false,
        "[Q25] LEGO prompt tuyệt đối không được chứa attitudeHomework"
      );
      assert.equal(
        promptText.includes('"theoryScoreScale5"'),
        false,
        "[Q02] LEGO prompt tuyệt đối không truyền theoryScoreScale5"
      );
    } finally {
      globalThis.fetch = origFetchBatch;
    }
    console.log("  -> PASS BATCH-COMPAT.");

    // =========================================================================
    // [ADVERSARIAL] Additional Edge Cases (V368-03 compat, API guards, peer collision safety)
    // =========================================================================
    console.log("\n[ADVERSARIAL] Kiểm tra hồi quy V368-03, biên validateAiQuickFixProposal & rào chặn API...");

    // 1. Mixed explicit classroom note + constructive QuickTag (v3.9.43):
    //    `recordedIssues` locks ONLY explicit classroom violations (NEVER raw Quick Tag labels);
    //    missing explicit classroom violations are still deterministically repaired!
    const mixedExtracted = extractRecordedIssuesForPrompt(
      "Cần chấn chỉnh:\n+ Đi học muộn",
      ["👀 Mất tập trung"],
      "LATE"
    );
    assert.deepEqual(
      mixedExtracted.recordedIssues,
      ["Đi học muộn"],
      "[ADVERSARIAL] recordedIssues chỉ được chứa lỗi kỷ luật thực tế, KHÔNG đưa nhãn Quick Tag vào recordedIssues"
    );
    assert.equal(
      mixedExtracted.quickTagImprovementHints.length,
      1,
      "[ADVERSARIAL] Thẻ góp ý 👀 Mất tập trung phải đi vào quickTagImprovementHints"
    );
    const mixedFixed = normalizeCandidImprovementsWithPlusBullets(
      "Con cần rút kinh nghiệm buổi sau:\n  + **Đi học muộn** nên bắt nhịp chậm.",
      mixedExtracted
    );
    assert.ok(
      /đi học muộn/i.test(mixedFixed) &&
        !/^\s*\+\s+/m.test(mixedFixed) &&
        !mixedFixed.includes("+ **Mất tập trung**"),
      `[ADVERSARIAL] Mixed note (1 lỗi) + QuickTag giữ 'đi học muộn' dạng văn xuôi (0 dòng +) và KHÔNG ép chèn '+ **Mất tập trung**':\n${mixedFixed}`
    );

    // Deterministic missing-error repair MUST remain 100% strict for real explicit classroom violations
    const multiExplicitExtracted = extractRecordedIssuesForPrompt(
      "Cần chấn chỉnh:\n+ Đi học muộn\n+ Làm việc riêng trong giờ (1 lần)",
      ["⌨️ Thao tác / Cú pháp còn chậm"],
      "LATE"
    );
    assert.equal(multiExplicitExtracted.recordedIssues.length, 2);
    const multiExplicitFixed = normalizeCandidImprovementsWithPlusBullets(
      "Để con học tập hiệu quả hơn, thầy trao đổi thẳng thắn:\n  + **Đi học muộn** nên bắt nhịp chậm.",
      multiExplicitExtracted
    );
    assert.ok(
      multiExplicitFixed.includes("Đi học muộn") &&
        multiExplicitFixed.includes("\n  + **Làm việc riêng trong giờ (1 lần)**") &&
        !multiExplicitFixed.includes("Thao tác / Cú pháp còn chậm"),
      `[ADVERSARIAL] Lỗi kỷ luật bị AI bỏ sót phải được tự động bổ sung đủ 100% mà không chèn nhãn Quick Tag:\n${multiExplicitFixed}`
    );

    // 2. validateAiQuickFixProposal adversarial cases
    const inventedBulletRes = validateAiQuickFixProposal({
      originalText:
        "- **Điểm mạnh của học viên:** Con học tốt và chủ động làm bài.\n\n- **Điểm cần cải thiện:** Con có thể thử thêm bài nâng cao.\n\n- **Lời khuyên:** Ba mẹ khích lệ con duy trì phong độ.",
      proposedText:
        "- **Điểm mạnh của học viên:** Con học tốt và chủ động làm bài.\n\n- **Điểm cần cải thiện:** Thầy trao đổi thêm:\n  + **Mất tập trung (1 lần)** trong giờ.\n\n- **Lời khuyên:** Ba mẹ khích lệ con duy trì phong độ.",
    });
    assert.equal(inventedBulletRes.valid, false);
    assert.ok(inventedBulletRes.codes.includes("INVENTED_ISSUE_BULLET"));

    const inventedCountRes = validateAiQuickFixProposal({
      originalText:
        "- **Điểm mạnh của học viên:** Con nắm bài khá tốt.\n\n- **Điểm cần cải thiện:** Thầy trao đổi:\n  + **Đi học muộn** nên vào lớp trễ.\n\n- **Lời khuyên:** Nhờ ba mẹ nhắc con đi đúng giờ.",
      proposedText:
        "- **Điểm mạnh của học viên:** Con nắm bài khá tốt.\n\n- **Điểm cần cải thiện:** Thầy trao đổi:\n  + **Đi học muộn (3 lần)** nên vào lớp trễ.\n\n- **Lời khuyên:** Nhờ ba mẹ nhắc con đi đúng giờ.",
    });
    assert.equal(inventedCountRes.valid, false);
    assert.ok(inventedCountRes.codes.includes("ALTERED_ISSUE_COUNT"));

    const deletedHeaderRes = validateAiQuickFixProposal({
      originalText: originalFlawedComment,
      proposedText: [
        "- **Điểm mạnh của học viên:** Con hiểu tốt bài học Điện tử và Python.",
        "",
        "- **Điểm cần cải thiện:** Để con tiến bộ hơn:",
        "  + **Đi học muộn** nên vào lớp trễ.",
        "  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
        "",
        "- **Lời khuyên:** Ba mẹ nhắc con đi học đúng giờ.",
      ].join("\n"),
    });
    assert.equal(deletedHeaderRes.valid, false);
    assert.ok(deletedHeaderRes.codes.includes("CHECKPOINT_HEADER_DELETED"));

    // Common Vietnamese words ("tập trung", "thông minh", "an toàn") must NOT false-positive against peer names "Nguyễn Minh An" / "Trần Quốc Trung"
    const commonWordsSafeRes = validateAiQuickFixProposal({
      originalText:
        "- **Điểm mạnh của học viên:** Con học tập thông minh, tập trung và thao tác an toàn.\n\n- **Điểm cần cải thiện:** Con duy trì mức trung bình khá và rèn thêm bài mở rộng.\n\n- **Lời khuyên:** Ba mẹ khích lệ con ôn bài đều đặn.",
      proposedText:
        "- **Điểm mạnh của học viên:** Con học tập thông minh, tập trung cao và thao tác an toàn trên máy.\n\n- **Điểm cần cải thiện:** Con duy trì nhịp học ổn định từ mức trung bình khá lên mức giỏi.\n\n- **Lời khuyên:** Ba mẹ khích lệ con ôn bài đều đặn mỗi tuần.",
      targetFullName: "Lê Gia Bảo",
      peerStudentNames: ["Nguyễn Minh An", "Trần Quốc Trung", "Phạm Hoàng Minh"],
    });
    assert.equal(
      commonWordsSafeRes.valid,
      true,
      `[ADVERSARIAL] Từ tiếng Việt thông dụng không được báo nhầm rò tên bạn: ${commonWordsSafeRes.reasons.join("; ")}`
    );

    // 3. API quick_fix guards: Session 14 -> 400; non-local host -> 403; SCORE_SYNC-only -> 422 with 0 Gemini calls!
    const s14QuickFixRes = await generateAiPOST(
      new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
        method: "POST",
        headers: localHeaders,
        body: JSON.stringify({
          mode: "quick_fix",
          session: {
            classId,
            classCode: classId,
            sessionId: `${classId}_SESS_14`,
            sessionNumber: 14,
            topic: "Buổi 14 SPCK",
          },
          student: { studentId: "STU_1", fullName: "Nguyễn Hoàng Anh", currentCommentText: "Test" },
        }),
      })
    );
    assert.equal(s14QuickFixRes.status, 400, "[ADVERSARIAL] Buổi 14 phải trả 400");

    const remoteHostRes = await generateAiPOST(
      new Request("http://evil.example.com/api/session-comments/generate-ai", {
        method: "POST",
        headers: { host: "evil.example.com", "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "quick_fix", session: {}, student: {} }),
      })
    );
    assert.equal(remoteHostRes.status, 403, "[ADVERSARIAL] Host không phải localhost phải bị chặn 403");

    const scoreSyncOnlyCp = {
      ...origCpData,
      practiceScore: null, // SCORE_SYNC warning only, 0 TEXT_FIXABLE warnings!
    };
    sessionFeedbackRepo.upsert({
      classId,
      sessionId,
      studentId: "STU_2",
      attendanceStatus: "PRESENT",
      quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
      teacherNote: "",
      strengths: "Con hoàn thành đúng yêu cầu bài tập cơ bản.",
      improvements: "Con có thể thử thêm một cách giải sáng tạo hơn.",
      actionPlan: "Ba mẹ đồng hành cùng con ôn tập.",
      finalText: cleanCodingComment,
      status: "DRAFT",
      checkpointDataJson: JSON.stringify(scoreSyncOnlyCp),
      versionMetaJson: JSON.stringify({ rowVer: 1, fields: {} }),
    });

    let geminiCallsForScoreSyncOnly = 0;
    const origFetchGuard = globalThis.fetch;
    globalThis.fetch = (async () => {
      geminiCallsForScoreSyncOnly++;
      throw new Error("SHOULD_NOT_CALL_GEMINI");
    }) as any;
    try {
      const scoreSyncOnlyRes = await generateAiPOST(
        new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
          method: "POST",
          headers: localHeaders,
          body: JSON.stringify({
            mode: "quick_fix",
            session: {
              classId,
              classCode: classId,
              sessionId,
              sessionNumber: sessionNum,
              topic: "Checkpoint 1 - Lập trình Python",
              isCheckpointSession: true,
            },
            student: {
              studentId: "STU_2",
              fullName: "Trần Minh Khôi",
              isActive: true,
              attendanceStatus: "PRESENT",
              quickTags: ["✅ Tiếp thu tốt"],
              teacherNote: "",
              currentCommentText: cleanCodingComment,
              checkpointData: scoreSyncOnlyCp,
              expectedRowVer: 1,
            },
          }),
        })
      );
      assert.equal(scoreSyncOnlyRes.status, 422);
      const scoreSyncJson = await scoreSyncOnlyRes.json();
      assert.ok(scoreSyncJson.rejectedCodes.includes("NO_TEXT_FIXABLE_WARNING"));
      assert.equal(
        geminiCallsForScoreSyncOnly,
        0,
        "[ADVERSARIAL] Khi chỉ có cảnh báo SCORE_SYNC phải dừng ngay, 0 gọi Gemini!"
      );
    } finally {
      globalThis.fetch = origFetchGuard;
    }
    console.log("  -> PASS ADVERSARIAL.");

    console.log("\n✅ TẤT CẢ KIỂM THỬ v3.9.42 AI QC GUARD [PURITY, Q05, Q03, Q02/Q01/Q25, Q04, Q29, BATCH-COMPAT, ADVERSARIAL] ĐỀU PASS 100%!");
  } finally {
    closeDb();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error("❌ KIỂM THỬ v3.9.42 AI QC GUARD THẤT BẠI:", err);
  process.exit(1);
});
