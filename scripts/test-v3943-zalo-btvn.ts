import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3943-zalo-btvn-"));
const tempConfigDir = path.join(tempDir, "config");
fs.mkdirSync(tempConfigDir, { recursive: true });

process.env.MINDX_DB_PATH = path.join(tempDir, "test.db");
process.env.MINDX_DATA_DIR = tempDir;
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.ALLOWED_LOCAL_DIRS = tempDir;

async function main() {
  console.log("=== BỘ KIỂM THỬ CÔ LẬP v3.9.43: ZALO (ITEM 3) + BTVN THEO SỐ BÀI THỰC HÀNH (ITEM 4) ===");

  const { closeDb, getDb, studentRepo, scoreMatrixRepo } = await import("../src/lib/db/sqlite");
  const { ScoreScraper } = await import("../src/lib/playwright/scrape-scores");
  const {
    evaluateZaloHomeworkCellStatus,
    extractPracticeTaskIndex,
    formatBtvnStudentWithTasks,
  } = await import("../src/lib/report-card/homework-completion-helpers");
  const { lookupPreviousSessionUnsubmittedBtvn } = await import(
    "../src/lib/homework/lms-btvn-lookup"
  );
  const {
    DEFAULT_ROBOTICS_ZALO_TEMPLATE,
    DEFAULT_STANDARD_ZALO_TEMPLATE,
    buildAutoZaloBroadcastText,
    buildBtvnPart2,
  } = await import("../src/lib/zalo/zalo-summary");

  try {
    // =========================================================================
    // SUITE 1 — ITEM 3: Remove initial generic Zalo feedback line for ALL classes
    // =========================================================================
    console.log("\n[1] Kiểm tra Item 3: Bỏ câu nhận xét chung mặc định ở Đoạn 1 cho MỌI lớp (Coding + Robotics)...");

    // 1a. Default template constants
    assert.equal(
      DEFAULT_STANDARD_ZALO_TEMPLATE.includes("{{generalFeedback}}"),
      false,
      "DEFAULT_STANDARD_ZALO_TEMPLATE phải bỏ {{generalFeedback}}"
    );
    assert.equal(/\n[ \t]*\n/.test(DEFAULT_STANDARD_ZALO_TEMPLATE), false);
    {
      const lines = DEFAULT_STANDARD_ZALO_TEMPLATE.split("\n");
      const attIdx = lines.findIndex((l) => l.includes("- Lớp sĩ số {{attendanceCount}}"));
      assert.ok(attIdx >= 0);
      assert.equal(
        lines[attIdx + 1],
        "📘 NỘI DUNG BUỔI HỌC:",
        "Sau '- Lớp sĩ số' phải đi thẳng tới '📘 NỘI DUNG BUỔI HỌC:'"
      );
    }

    assert.equal(
      DEFAULT_ROBOTICS_ZALO_TEMPLATE.includes("🌟 TÌNH HÌNH HỌC TẬP"),
      false,
      "DEFAULT_ROBOTICS_ZALO_TEMPLATE phải bỏ '🌟 TÌNH HÌNH HỌC TẬP'"
    );
    assert.equal(
      DEFAULT_ROBOTICS_ZALO_TEMPLATE.includes("{{roboticsGeneralFeedback}}"),
      false,
      "DEFAULT_ROBOTICS_ZALO_TEMPLATE phải bỏ '{{roboticsGeneralFeedback}}'"
    );
    assert.equal(/\n[ \t]*\n/.test(DEFAULT_ROBOTICS_ZALO_TEMPLATE), false);
    {
      const lines = DEFAULT_ROBOTICS_ZALO_TEMPLATE.split("\n");
      const knowIdx = lines.findIndex((l) => l.includes("{{roboticsKeyKnowledge}}"));
      assert.ok(knowIdx >= 0);
      assert.equal(
        lines[knowIdx + 1],
        "🏡 BÀI TẬP VỀ NHÀ",
        "Robotics template phải đi thẳng từ kiến thức tới '🏡 BÀI TẬP VỀ NHÀ'"
      );
    }

    // 1b. Coding classes (empty roster, tagged roster, with/without includeGeneralUpdate, S14, explicit override)
    const codingEmpty = buildAutoZaloBroadcastText({
      classCode: "VT-C4K-JSA15",
      sessionNumber: 3,
      sessionDate: "16/12/2026",
      students: [],
      includeGeneralUpdate: false,
    });
    assert.equal(
      codingEmpty.includes("Lớp đã hoàn thành nội dung buổi học theo kế hoạch."),
      false,
      "Coding empty roster KHÔNG được có câu nhận xét chung mặc định ở Đoạn 1"
    );
    assert.equal(
      codingEmpty.includes("Các con tham gia học tập tích cực"),
      false,
      "Coding empty roster KHÔNG được có câu tích cực mặc định ở Đoạn 1"
    );
    {
      const lines = codingEmpty.split("\n");
      const attIdx = lines.findIndex((l) => l.startsWith("- Lớp sĩ số "));
      assert.ok(attIdx >= 0);
      assert.equal(lines[attIdx + 1], "📘 NỘI DUNG BUỔI HỌC:");
    }

    const codingTaggedWithGeneralUpdate = buildAutoZaloBroadcastText({
      classCode: "VT-C4K-JSA15",
      sessionNumber: 3,
      sessionDate: "16/12/2026",
      students: [
        {
          studentId: "S1",
          fullName: "Nguyễn Minh Quân",
          isActive: true,
          attendanceStatus: "PRESENT",
          quickTags: ["🌟 Tiếp thu nhanh & Sáng tạo"],
        },
        {
          studentId: "S2",
          fullName: "Trần Hoàng Long",
          isActive: true,
          attendanceStatus: "PRESENT",
          quickTags: ["✅ Hoàn thành tốt"],
        },
      ],
      includeGeneralUpdate: true,
    });
    assert.equal(
      codingTaggedWithGeneralUpdate.includes("Các con tham gia học tập tích cực và hoàn thành các nội dung thực hành"),
      false,
      "Coding có thẻ tích cực cũng KHÔNG có câu mở đầu chung chung ở Đoạn 1"
    );
    assert.equal(
      codingTaggedWithGeneralUpdate.includes("Lớp đã hoàn thành nội dung buổi học theo kế hoạch."),
      false
    );
    {
      const lines = codingTaggedWithGeneralUpdate.split("\n");
      const attIdx = lines.findIndex((l) => l.startsWith("- Lớp sĩ số "));
      assert.ok(attIdx >= 0);
      assert.equal(lines[attIdx + 1], "📘 NỘI DUNG BUỔI HỌC:");
    }
    assert.ok(
      codingTaggedWithGeneralUpdate.includes("🌟 CẬP NHẬT TÌNH HÌNH CHUNG:"),
      "Đoạn 2 '🌟 CẬP NHẬT TÌNH HÌNH CHUNG:' vẫn hoạt động bình thường, 0 trùng lặp"
    );
    assert.ok(codingTaggedWithGeneralUpdate.includes("Minh Quân"));

    // Coding explicit generalFeedbackOverride still works ONLY when non-empty
    const codingOverride = buildAutoZaloBroadcastText({
      classCode: "VT-C4K-JSA15",
      sessionNumber: 3,
      sessionDate: "16/12/2026",
      generalFeedbackOverride: "  Lớp hôm nay thực hành rất chủ động. ",
      includeGeneralUpdate: false,
    });
    {
      const lines = codingOverride.split("\n");
      const attIdx = lines.findIndex((l) => l.startsWith("- Lớp sĩ số "));
      assert.equal(lines[attIdx + 1], "- Lớp hôm nay thực hành rất chủ động.");
      assert.equal(lines[attIdx + 2], "📘 NỘI DUNG BUỔI HỌC:");
    }

    const codingWhitespaceOverride = buildAutoZaloBroadcastText({
      classCode: "VT-C4K-JSA15",
      sessionNumber: 3,
      sessionDate: "16/12/2026",
      generalFeedbackOverride: "  -   ",
      includeGeneralUpdate: false,
    });
    {
      const lines = codingWhitespaceOverride.split("\n");
      const attIdx = lines.findIndex((l) => l.startsWith("- Lớp sĩ số "));
      assert.equal(lines[attIdx + 1], "📘 NỘI DUNG BUỔI HỌC:");
    }

    // 1c. Robotics & LEGO classes (regular, tagged + includeGeneralUpdate, S14, explicit override)
    for (const robCode of ["VT-C4K-SEMIA06", "VT-ROB-ARMI13", "VT-KIRO03", "VT-KIND-ROB4I01"]) {
      const robDefault = buildAutoZaloBroadcastText({
        classCode: robCode,
        sessionNumber: 3,
        sessionDate: "16/12/2026",
        currentTopic: "Cảm biến siêu âm",
        currentKeyKnowledge: ["Lắp ráp cảm biến", "Lập trình vòng lặp và điều kiện với cảm biến"],
        students: [
          {
            studentId: "R1",
            fullName: "Nguyễn Bảo Nam",
            isActive: true,
            attendanceStatus: "PRESENT",
            quickTags: ["🌟 Tiếp thu nhanh"],
          },
        ],
        includeGeneralUpdate: true,
      });
      assert.equal(
        robDefault.includes("🌟 TÌNH HÌNH HỌC TẬP"),
        false,
        `${robCode}: Mặc định KHÔNG được xuất '🌟 TÌNH HÌNH HỌC TẬP'`
      );
      assert.equal(
        robDefault.includes("Trong buổi học số"),
        false,
        `${robCode}: Mặc định KHÔNG được xuất đoạn văn mẫu 'Trong buổi học số ...'`
      );
      const lines = robDefault.split("\n");
      const lastBulletIdx = lines.findIndex((l) => l.startsWith("🔹 Lập trình vòng lặp"));
      assert.ok(lastBulletIdx >= 0);
      assert.equal(
        lines[lastBulletIdx + 1],
        "🏡 BÀI TẬP VỀ NHÀ",
        `${robCode}: Phải đi thẳng từ kiến thức tới '🏡 BÀI TẬP VỀ NHÀ'`
      );
      assert.ok(
        robDefault.includes("🌟 CẬP NHẬT TÌNH HÌNH CHUNG:"),
        `${robCode}: Đoạn 2 '🌟 CẬP NHẬT TÌNH HÌNH CHUNG:' vẫn hiển thị sạch sẽ`
      );
    }

    const robS14 = buildAutoZaloBroadcastText({
      classCode: "VT-C4K-SEMIA06",
      sessionNumber: 14,
      sessionDate: "16/12/2026",
      currentTopic: "Bảo vệ dự án cuối khóa",
      currentKeyKnowledge: ["Thuyết trình mô hình robot"],
      includeGeneralUpdate: false,
    });
    assert.equal(robS14.includes("🌟 TÌNH HÌNH HỌC TẬP"), false);
    {
      const lines = robS14.split("\n");
      const knowIdx = lines.findIndex((l) => l.includes("🔹 Thuyết trình mô hình robot"));
      assert.ok(knowIdx >= 0);
      assert.equal(lines[knowIdx + 1], "🎓 TỔNG KẾT KHÓA HỌC");
    }

    const robOverride = buildAutoZaloBroadcastText({
      classCode: "VT-C4K-SEMIA06",
      sessionNumber: 3,
      sessionDate: "16/12/2026",
      currentKeyKnowledge: ["Lắp ráp cơ cấu kẹp"],
      generalFeedbackOverride: "Nhóm lắp ráp phối hợp rất ăn ý.",
      includeGeneralUpdate: false,
    });
    {
      const lines = robOverride.split("\n");
      const knowIdx = lines.findIndex((l) => l.includes("🔹 Lắp ráp cơ cấu kẹp"));
      assert.equal(lines[knowIdx + 1], "🌟 TÌNH HÌNH HỌC TẬP");
      assert.equal(lines[knowIdx + 2], "Nhóm lắp ráp phối hợp rất ăn ý.");
      assert.equal(lines[knowIdx + 3], "🏡 BÀI TẬP VỀ NHÀ");
    }

    const robBlankOverride = buildAutoZaloBroadcastText({
      classCode: "VT-C4K-SEMIA06",
      sessionNumber: 3,
      sessionDate: "16/12/2026",
      currentKeyKnowledge: ["Lắp ráp cơ cấu kẹp"],
      generalFeedbackOverride: "   ",
      includeGeneralUpdate: false,
    });
    assert.equal(robBlankOverride.includes("🌟 TÌNH HÌNH HỌC TẬP"), false);

    console.log("  -> [PASS] Suite 1: Item 3 (Coding + Robotics + LEGO + S14 + override).");

    // =========================================================================
    // SUITE 2 — ITEM 4: Helpers & Cell Evaluator Per-Task Numbers (Practice Only)
    // =========================================================================
    console.log("\n[2] Kiểm tra Item 4 (unit): formatBtvnStudentWithTasks + evaluateZaloHomeworkCellStatus...");

    assert.equal(formatBtvnStudentWithTasks("Hoàng Long", [1]), "Hoàng Long (bài 1)");
    assert.equal(formatBtvnStudentWithTasks("Minh Quân", [2, 1, 2]), "Minh Quân (bài 1, bài 2)");
    assert.equal(formatBtvnStudentWithTasks("Minh Quân", []), "Minh Quân");
    assert.equal(formatBtvnStudentWithTasks("Minh Quân", undefined), "Minh Quân");
    assert.equal(
      formatBtvnStudentWithTasks("Minh Quân", [0, -1, Number.NaN, 1.5]),
      "Minh Quân",
      "Không tạo '()' khi mảng chỉ chứa giá trị không hợp lệ"
    );
    assert.equal(
      formatBtvnStudentWithTasks("  Nguyễn Minh An  ", [3, 1]),
      "Nguyễn Minh An (bài 1, bài 3)"
    );

    assert.equal(extractPracticeTaskIndex({ taskIndex: 2, category: "PRACTICE_TASK1" }, 1), 2);
    assert.equal(extractPracticeTaskIndex({ category: "PRACTICE_TASK2" }, 1), 2);
    assert.equal(extractPracticeTaskIndex({ category: "PRACTICE" }, 3), null);

    // 2a. Single-task redo (order-invariant)
    const redoForward = evaluateZaloHomeworkCellStatus(
      {
        status: "GRADED",
        observationKind: "EXPLICIT_STATUS",
        practiceTasks: [
          { taskIndex: 1, category: "PRACTICE_TASK1", status: "REDO_REQUESTED", rawLmsStatus: "REDO" },
          { taskIndex: 2, category: "PRACTICE_TASK2", status: "GRADED", rawLmsStatus: "MARKED", score: 90 },
        ],
      },
      { expectedPracticeTaskIndices: [1, 2] }
    );
    const redoReverse = evaluateZaloHomeworkCellStatus(
      {
        status: "GRADED",
        observationKind: "EXPLICIT_STATUS",
        practiceTasks: [
          { taskIndex: 2, category: "PRACTICE_TASK2", status: "GRADED", rawLmsStatus: "MARKED", score: 90 },
          { taskIndex: 1, category: "PRACTICE_TASK1", status: "REDO_REQUESTED", rawLmsStatus: "REDO" },
        ],
      },
      { expectedPracticeTaskIndices: [1, 2] }
    );
    assert.equal(redoForward.status, "REDO_REQUESTED");
    assert.deepEqual(redoForward.redoTaskIndices, [1]);
    assert.equal(redoForward.unsubmittedTaskIndices, undefined);
    assert.deepEqual(redoReverse.redoTaskIndices, [1]);

    // 2b. 2-task explicit unsubmitted with empty practiceTasks -> [1, 2]
    const unsubAll2 = evaluateZaloHomeworkCellStatus(
      {
        status: "NOT_SUBMITTED",
        observationKind: "EXPLICIT_NOT_SUBMITTED",
        expectedPracticeTaskCount: 2,
      },
      { expectedPracticeTasks: 2, expectedPracticeTaskIndices: [1, 2] }
    );
    assert.equal(unsubAll2.status, "NOT_SUBMITTED");
    assert.deepEqual(unsubAll2.unsubmittedTaskIndices, [1, 2]);
    assert.equal(formatBtvnStudentWithTasks("Minh Quân", unsubAll2.unsubmittedTaskIndices), "Minh Quân (bài 1, bài 2)");

    // 2c. Partial 1/2 done + Task 2 explicit NOT_SUBMITTED -> [2]
    const partialTask2Unsub = evaluateZaloHomeworkCellStatus(
      {
        status: "GRADED",
        observationKind: "EXPLICIT_STATUS",
        practiceTasks: [
          { taskIndex: 1, category: "PRACTICE_TASK1", status: "GRADED", rawLmsStatus: "MARKED", score: 90 },
          { taskIndex: 2, category: "PRACTICE_TASK2", status: "NOT_SUBMITTED", rawLmsStatus: "NOT_SUBMITTED" },
        ],
      },
      { expectedPracticeTasks: 2, expectedPracticeTaskIndices: [1, 2] }
    );
    assert.equal(partialTask2Unsub.status, "NOT_SUBMITTED");
    assert.deepEqual(partialTask2Unsub.unsubmittedTaskIndices, [2]);
    assert.equal(formatBtvnStudentWithTasks("Lan Anh", partialTask2Unsub.unsubmittedTaskIndices), "Lan Anh (bài 2)");

    // 2d. Mixed cell: Task 1 REDO + Task 2 EXPLICIT_NOT_SUBMITTED (order-invariant!)
    const mixedFwd = evaluateZaloHomeworkCellStatus(
      {
        status: "REDO_REQUESTED",
        observationKind: "EXPLICIT_STATUS",
        practiceTasks: [
          { category: "PRACTICE_TASK1", status: "REDO_REQUESTED", rawLmsStatus: "REDO" },
          { category: "PRACTICE_TASK2", status: "NOT_SUBMITTED", rawLmsStatus: "NOT_SUBMITTED" },
        ],
      },
      { expectedPracticeTaskIndices: [1, 2] }
    );
    const mixedRev = evaluateZaloHomeworkCellStatus(
      {
        status: "REDO_REQUESTED",
        observationKind: "EXPLICIT_STATUS",
        practiceTasks: [
          { category: "PRACTICE_TASK2", status: "NOT_SUBMITTED", rawLmsStatus: "NOT_SUBMITTED" },
          { category: "PRACTICE_TASK1", status: "REDO_REQUESTED", rawLmsStatus: "REDO" },
        ],
      },
      { expectedPracticeTaskIndices: [1, 2] }
    );
    assert.equal(mixedFwd.status, "REDO_REQUESTED");
    assert.deepEqual(mixedFwd.redoTaskIndices, [1]);
    assert.deepEqual(mixedFwd.unsubmittedTaskIndices, [2]);
    assert.equal(mixedRev.status, "REDO_REQUESTED");
    assert.deepEqual(mixedRev.redoTaskIndices, [1]);
    assert.deepEqual(mixedRev.unsubmittedTaskIndices, [2]);

    // 2e. Missing expected practice task (Task 2 absent from practiceTasks) -> NEEDS_REVIEW with needsReviewTaskIndices=[2]
    const missingTask2 = evaluateZaloHomeworkCellStatus(
      {
        status: "GRADED",
        observationKind: "EXPLICIT_STATUS",
        practiceTasks: [
          { taskIndex: 1, category: "PRACTICE_TASK1", status: "GRADED", rawLmsStatus: "MARKED", score: 100 },
        ],
      },
      { expectedPracticeTasks: 2, expectedPracticeTaskIndices: [1, 2] }
    );
    assert.equal(missingTask2.status, "NEEDS_REVIEW");
    assert.equal(missingTask2.reason, "MISSING_EXPECTED_PRACTICE_TASKS");
    assert.deepEqual(missingTask2.needsReviewTaskIndices, [2]);

    // Duplicate Task 1 entries MUST NOT fool expected [1, 2] check!
    const dupTask1 = evaluateZaloHomeworkCellStatus(
      {
        status: "GRADED",
        observationKind: "EXPLICIT_STATUS",
        practiceTasks: [
          { taskIndex: 1, category: "PRACTICE_TASK1", status: "GRADED", rawLmsStatus: "MARKED", score: 100 },
          { taskIndex: 1, category: "PRACTICE_TASK1", status: "GRADED", rawLmsStatus: "MARKED", score: 100 },
        ],
      },
      { expectedPracticeTasks: 2, expectedPracticeTaskIndices: [1, 2] }
    );
    assert.equal(dupTask1.status, "NEEDS_REVIEW");
    assert.equal(dupTask1.reason, "MISSING_EXPECTED_PRACTICE_TASKS");
    assert.deepEqual(dupTask1.needsReviewTaskIndices, [2]);

    // 2f. Unverified IN_PROGRESS on Task 2 -> NEEDS_REVIEW with needsReviewTaskIndices=[2]
    const inProgTask2 = evaluateZaloHomeworkCellStatus(
      {
        status: "GRADED",
        observationKind: "EXPLICIT_STATUS",
        practiceTasks: [
          { taskIndex: 1, category: "PRACTICE_TASK1", status: "GRADED", rawLmsStatus: "MARKED", score: 90 },
          { taskIndex: 2, category: "PRACTICE_TASK2", status: "NOT_SUBMITTED", rawLmsStatus: "IN_PROGRESS" },
        ],
      },
      { expectedPracticeTasks: 2, expectedPracticeTaskIndices: [1, 2] }
    );
    assert.equal(inProgTask2.status, "NEEDS_REVIEW");
    assert.equal(inProgTask2.reason, "PRACTICE_TASK_IN_PROGRESS_UNVERIFIED");
    assert.deepEqual(inProgTask2.needsReviewTaskIndices, [2]);

    // 2g. DOM-only cell without expected task info -> NO fabricated (bài 1)
    const domOnlyUnsub = evaluateZaloHomeworkCellStatus({
      status: "NOT_SUBMITTED",
      observationKind: "EXPLICIT_NOT_SUBMITTED",
      rawText: "Chưa nộp",
    });
    assert.equal(domOnlyUnsub.status, "NOT_SUBMITTED");
    assert.equal(domOnlyUnsub.unsubmittedTaskIndices, undefined);
    assert.equal(formatBtvnStudentWithTasks("Ngọc Hân", domOnlyUnsub.unsubmittedTaskIndices), "Ngọc Hân");

    const domOnlyRedo = evaluateZaloHomeworkCellStatus({
      status: "REDO_REQUESTED",
      observationKind: "EXPLICIT_STATUS",
      rawText: "Yêu cầu làm lại",
    });
    assert.equal(domOnlyRedo.status, "REDO_REQUESTED");
    assert.equal(domOnlyRedo.redoTaskIndices, undefined);

    // 2h. Missing Quiz -> NEEDS_REVIEW (MISSING_QUIZ_SCORE), ZERO practice task indices attached
    const missingQuizOnly = evaluateZaloHomeworkCellStatus(
      {
        status: "GRADED",
        observationKind: "EXPLICIT_STATUS",
        quizScore: null,
        practiceTasks: [
          { taskIndex: 1, status: "GRADED", rawLmsStatus: "MARKED", score: 90 },
          { taskIndex: 2, status: "GRADED", rawLmsStatus: "MARKED", score: 95 },
        ],
      },
      { requireQuiz: true, expectedPracticeTasks: 2, expectedPracticeTaskIndices: [1, 2] }
    );
    assert.equal(missingQuizOnly.status, "NEEDS_REVIEW");
    assert.equal(missingQuizOnly.reason, "MISSING_QUIZ_SCORE");
    assert.equal(missingQuizOnly.missingQuiz, true);
    assert.equal(missingQuizOnly.needsReviewTaskIndices, undefined);

    console.log("  -> [PASS] Suite 2: Unit helper + cell evaluator per-task resolution.");

    // =========================================================================
    // SUITE 3 — ITEM 4 E2E: lookupPreviousSessionUnsubmittedBtvn + buildBtvnPart2
    // =========================================================================
    console.log("\n[3] Kiểm tra Item 4 (E2E): lookupPreviousSessionUnsubmittedBtvn + mixed cell + Z-name + 0 Quiz text...");

    const clsId = "VT-C4K-JSA_V3943";
    const rosterSeed = [
      { studentId: "S1", fullName: "Nguyễn Minh Quân", isActive: 1 },
      { studentId: "S2", fullName: "Trần Hoàng Long", isActive: 1 },
      { studentId: "S3", fullName: "Lê Lan Anh", isActive: 1 },
      { studentId: "S4", fullName: "Phạm Gia Huy", isActive: 1 },
      { studentId: "S5", fullName: "Vũ Bảo Châu", isActive: 1 },
      { studentId: "S6", fullName: "Đỗ Tuấn Kiệt", isActive: 1 },
      { studentId: "S7", fullName: "Bùi Đức Mạnh", isActive: 1 },
      { studentId: "S_OFF", fullName: "Đoàn Văn Nghỉ", isActive: 0 },
    ];
    for (const s of rosterSeed) {
      studentRepo.upsert({ ...s, classId: clsId });
    }

    scoreMatrixRepo.save(clsId, {
      success: true,
      columns: [
        {
          colIndex: 0,
          columnId: "HW1",
          lessonId: "HW1",
          title: "Homework 1",
          sessionNumber: 1,
          lessonType: "REVIEW_AND_PRACTICE",
        },
      ],
      rows: [
        // S1: 0 practice tasks submitted, explicit not submitted, quiz=null -> Minh Quân (bài 1, bài 2) ONLY (NO Quiz text!)
        {
          studentId: "S1",
          fullName: "Nguyễn Minh Quân",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "NOT_SUBMITTED",
              score: null,
              maxScore: 100,
              quizScore: null,
              hasQuizTask: true,
              expectedPracticeTaskCount: 2,
              observationKind: "EXPLICIT_NOT_SUBMITTED",
              rawText: "Chưa nộp",
            },
          },
        },
        // S2: Mixed cell -> Task 1 REDO + Task 2 EXPLICIT_NOT_SUBMITTED
        {
          studentId: "S2",
          fullName: "Trần Hoàng Long",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "REDO_REQUESTED",
              score: null,
              maxScore: 100,
              quizScore: null,
              hasQuizTask: true,
              expectedPracticeTaskCount: 2,
              observationKind: "EXPLICIT_STATUS",
              practiceTasks: [
                { taskIndex: 1, category: "PRACTICE_TASK1", status: "REDO_REQUESTED", rawLmsStatus: "REDO" },
                { taskIndex: 2, category: "PRACTICE_TASK2", status: "NOT_SUBMITTED", rawLmsStatus: "NOT_SUBMITTED" },
              ],
            },
          },
        },
        // S3: Task 1 GRADED + Task 2 EXPLICIT_NOT_SUBMITTED -> Lan Anh (bài 2)
        {
          studentId: "S3",
          fullName: "Lê Lan Anh",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "GRADED",
              score: 90,
              maxScore: 100,
              quizScore: 80,
              hasQuizTask: true,
              expectedPracticeTaskCount: 2,
              observationKind: "EXPLICIT_STATUS",
              practiceTasks: [
                { taskIndex: 1, category: "PRACTICE_TASK1", status: "GRADED", rawLmsStatus: "MARKED", score: 90 },
                { taskIndex: 2, category: "PRACTICE_TASK2", status: "NOT_SUBMITTED", rawLmsStatus: "NOT_SUBMITTED" },
              ],
            },
          },
        },
        // S4: Task 1 GRADED + Task 2 REDO -> Gia Huy (bài 2)
        {
          studentId: "S4",
          fullName: "Phạm Gia Huy",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "GRADED",
              score: 85,
              maxScore: 100,
              quizScore: 90,
              hasQuizTask: true,
              expectedPracticeTaskCount: 2,
              observationKind: "EXPLICIT_STATUS",
              practiceTasks: [
                { taskIndex: 1, category: "PRACTICE_TASK1", status: "GRADED", rawLmsStatus: "MARKED", score: 85 },
                { taskIndex: 2, category: "PRACTICE_TASK2", status: "REDO_REQUESTED", rawLmsStatus: "REDO" },
              ],
            },
          },
        },
        // S5: All done (2 practice + quiz)
        {
          studentId: "S5",
          fullName: "Vũ Bảo Châu",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "GRADED",
              score: 95,
              maxScore: 100,
              quizScore: 95,
              hasQuizTask: true,
              expectedPracticeTaskCount: 2,
              observationKind: "EXPLICIT_STATUS",
              practiceTasks: [
                { taskIndex: 1, category: "PRACTICE_TASK1", status: "GRADED", rawLmsStatus: "MARKED", score: 95 },
                { taskIndex: 2, category: "PRACTICE_TASK2", status: "GRADED", rawLmsStatus: "MARKED", score: 95 },
              ],
            },
          },
        },
        // S6: Task 1 GRADED + Task 2 unverified IN_PROGRESS -> needsReviewStudents with taskIndices: [2]
        {
          studentId: "S6",
          fullName: "Đỗ Tuấn Kiệt",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "GRADED",
              score: 90,
              maxScore: 100,
              quizScore: 90,
              hasQuizTask: true,
              expectedPracticeTaskCount: 2,
              observationKind: "EXPLICIT_STATUS",
              practiceTasks: [
                { taskIndex: 1, category: "PRACTICE_TASK1", status: "GRADED", rawLmsStatus: "MARKED", score: 90 },
                { taskIndex: 2, category: "PRACTICE_TASK2", status: "NOT_SUBMITTED", rawLmsStatus: "IN_PROGRESS" },
              ],
            },
          },
        },
        // S7: Both practice done, missing Quiz -> needsReviewStudents (MISSING_QUIZ_SCORE), NO Zalo Quiz mention
        {
          studentId: "S7",
          fullName: "Bùi Đức Mạnh",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "GRADED",
              score: 100,
              maxScore: 100,
              quizScore: null,
              hasQuizTask: true,
              expectedPracticeTaskCount: 2,
              observationKind: "EXPLICIT_STATUS",
              practiceTasks: [
                { taskIndex: 1, category: "PRACTICE_TASK1", status: "GRADED", rawLmsStatus: "MARKED", score: 100 },
                { taskIndex: 2, category: "PRACTICE_TASK2", status: "GRADED", rawLmsStatus: "MARKED", score: 100 },
              ],
            },
          },
        },
        // Inactive student
        {
          studentId: "S_OFF",
          fullName: "Đoàn Văn Nghỉ",
          isActive: false,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "NOT_SUBMITTED",
              score: null,
              maxScore: 100,
              observationKind: "EXPLICIT_NOT_SUBMITTED",
              rawText: "Chưa nộp",
            },
          },
        },
      ],
      scrapedAt: "2026-12-17T08:00:00Z",
    });

    const res = await lookupPreviousSessionUnsubmittedBtvn({
      classId: clsId,
      sessionNumber: 2,
      cacheOnly: true,
    });

    assert.equal(res.status, "NEEDS_REVIEW");
    assert.deepEqual(res.doneStudentIds, ["S5"]);
    // studentRepo.findByClass orders alphabetically by fullName: Lê Lan Anh (S3), Nguyễn Minh Quân (S1), Phạm Gia Huy (S4), Trần Hoàng Long (S2)
    assert.deepEqual(res.unsubmittedStudentIds, ["S3", "S1", "S2"]);
    assert.deepEqual(res.unsubmittedRawNames, [
      "Lê Lan Anh",
      "Nguyễn Minh Quân",
      "Trần Hoàng Long",
    ]);
    assert.deepEqual(res.unsubmittedDisplayNames, [
      "Lan Anh (bài 2)",
      "Minh Quân (bài 1, bài 2)",
      "Hoàng Long (bài 2)",
    ]);
    assert.deepEqual(res.unsubmittedShortNames, res.unsubmittedDisplayNames);

    assert.deepEqual(res.redoStudentIds, ["S4", "S2"]);
    assert.deepEqual(res.redoRawNames, ["Phạm Gia Huy", "Trần Hoàng Long"]);
    assert.deepEqual(res.redoDisplayNames, ["Gia Huy (bài 2)", "Hoàng Long (bài 1)"]);

    assert.equal(res.needsReviewStudents.length, 2);
    const nrS6 = res.needsReviewStudents.find((s) => s.studentId === "S6");
    const nrS7 = res.needsReviewStudents.find((s) => s.studentId === "S7");
    assert.ok(nrS6);
    assert.equal(nrS6.reason, "PRACTICE_TASK_IN_PROGRESS_UNVERIFIED");
    assert.deepEqual(nrS6.taskIndices, [2]);
    assert.ok(nrS7);
    assert.equal(nrS7.reason, "MISSING_QUIZ_SCORE");
    assert.equal(nrS7.taskIndices, undefined);

    assert.ok(
      res.part2Text.includes(
        "- Những bạn chưa nộp bài: Lan Anh (bài 2), Minh Quân (bài 1, bài 2), Hoàng Long (bài 2)"
      ),
      `Unexpected part2Text:\n${res.part2Text}`
    );
    assert.ok(
      res.part2Text.includes(
        "- Những bạn cần bổ sung/hoàn thiện lại bài: Gia Huy (bài 2), Hoàng Long (bài 1)"
      ),
      `Unexpected part2Text:\n${res.part2Text}`
    );
    assert.equal(res.part2Text.includes("*"), false, "0 ký tự '*' trong Zalo Part 2");
    assert.equal(/trắc nghiệm|quiz/i.test(res.part2Text), false, "CẤM ghi 'trắc nghiệm' hoặc 'Quiz' trong Zalo Part 2");
    assert.equal(res.part2Text.includes("Tuấn Kiệt"), false);
    assert.equal(res.part2Text.includes("Đức Mạnh"), false);
    assert.equal(res.part2Text.includes("Văn Nghỉ"), false);
    assert.equal(res.part2Text.includes("()"), false);

    // 3b. Z-name disambiguation + duplicate identical full name protection WITH task numbers
    const zCls = "VT-C4K-JSA_ZTASK";
    studentRepo.upsert({ studentId: "Z1", classId: zCls, fullName: "Nguyễn Minh An", isActive: 1 });
    studentRepo.upsert({ studentId: "Z2", classId: zCls, fullName: "Lê Minh An", isActive: 1 });
    studentRepo.upsert({ studentId: "Z_DUP_1", classId: zCls, fullName: "Trần Quốc Bảo", isActive: 1 });
    studentRepo.upsert({ studentId: "Z_DUP_2", classId: zCls, fullName: "Trần Quốc Bảo", isActive: 1 });
    scoreMatrixRepo.save(zCls, {
      success: true,
      columns: [
        { colIndex: 0, columnId: "HW1", title: "Homework 1", sessionNumber: 1, lessonType: "REVIEW_AND_PRACTICE" },
      ],
      rows: [
        {
          studentId: "Z1",
          fullName: "Nguyễn Minh An",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "GRADED",
              score: 100,
              maxScore: 100,
              observationKind: "EXPLICIT_STATUS",
              expectedPracticeTaskCount: 2,
              practiceTasks: [
                { taskIndex: 1, status: "NOT_SUBMITTED", rawLmsStatus: "NOT_SUBMITTED" },
                { taskIndex: 2, status: "GRADED", rawLmsStatus: "MARKED", score: 100 },
              ],
            },
          },
        },
        {
          studentId: "Z2",
          fullName: "Lê Minh An",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "REDO_REQUESTED",
              score: null,
              maxScore: 100,
              observationKind: "EXPLICIT_STATUS",
              expectedPracticeTaskCount: 2,
              practiceTasks: [
                { taskIndex: 1, status: "GRADED", rawLmsStatus: "MARKED", score: 90 },
                { taskIndex: 2, status: "REDO_REQUESTED", rawLmsStatus: "REDO" },
              ],
            },
          },
        },
        {
          studentId: "Z_DUP_1",
          fullName: "Trần Quốc Bảo",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "REDO_REQUESTED",
              score: null,
              maxScore: 100,
              observationKind: "EXPLICIT_STATUS",
              expectedPracticeTaskCount: 2,
              practiceTasks: [
                { taskIndex: 1, status: "REDO_REQUESTED", rawLmsStatus: "REDO" },
                { taskIndex: 2, status: "NOT_SUBMITTED", rawLmsStatus: "NOT_SUBMITTED" },
              ],
            },
          },
        },
        {
          studentId: "Z_DUP_2",
          fullName: "Trần Quốc Bảo",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "GRADED",
              score: 100,
              maxScore: 100,
              observationKind: "EXPLICIT_STATUS",
              expectedPracticeTaskCount: 2,
              practiceTasks: [
                { taskIndex: 1, status: "GRADED", rawLmsStatus: "MARKED", score: 100 },
                { taskIndex: 2, status: "GRADED", rawLmsStatus: "MARKED", score: 100 },
              ],
            },
          },
        },
      ],
      scrapedAt: "2026-12-17T08:00:00Z",
    });

    const zRes = await lookupPreviousSessionUnsubmittedBtvn({
      classId: zCls,
      sessionNumber: 2,
      cacheOnly: true,
    });
    assert.deepEqual(zRes.unsubmittedDisplayNames, ["Nguyễn Minh An (bài 1)"]);
    assert.deepEqual(zRes.redoDisplayNames, ["Lê Minh An (bài 2)"]);
    assert.equal(zRes.part2Text.includes("Z_DUP_1"), false, "0 lộ studentId lên Zalo");
    assert.equal(zRes.part2Text.includes("Quốc Bảo"), false, "Trùng họ tên đầy đủ phải đưa sang needsReview");
    const dupNr = zRes.needsReviewStudents.find((s) => s.studentId === "Z_DUP_1");
    assert.ok(dupNr);
    assert.equal(dupNr.reason, "DUPLICATE_FULL_NAME_IN_CLASS");
    assert.deepEqual(dupNr.taskIndices, [1, 2]);

    // 3c. DOM-only class without task count -> clean display names without `()`
    const domCls = "VT-C4K-JSA_DOMONLY";
    studentRepo.upsert({ studentId: "D1", classId: domCls, fullName: "Phạm Ngọc Hân", isActive: 1 });
    studentRepo.upsert({ studentId: "D2", classId: domCls, fullName: "Vũ Nhật Nam", isActive: 1 });
    scoreMatrixRepo.save(domCls, {
      success: true,
      columns: [
        { colIndex: 0, columnId: "HW1", title: "Homework 1", sessionNumber: 1, lessonType: "REVIEW_AND_PRACTICE" },
      ],
      rows: [
        {
          studentId: "D1",
          fullName: "Phạm Ngọc Hân",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "NOT_SUBMITTED",
              score: null,
              maxScore: 100,
              observationKind: "EXPLICIT_NOT_SUBMITTED",
              rawText: "Chưa nộp",
            },
          },
        },
        {
          studentId: "D2",
          fullName: "Vũ Nhật Nam",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "REDO_REQUESTED",
              score: null,
              maxScore: 100,
              observationKind: "EXPLICIT_STATUS",
              rawText: "Yêu cầu làm lại",
            },
          },
        },
      ],
      scrapedAt: "2026-12-17T08:00:00Z",
    });

    const domRes = await lookupPreviousSessionUnsubmittedBtvn({
      classId: domCls,
      sessionNumber: 2,
      cacheOnly: true,
    });
    assert.deepEqual(domRes.unsubmittedDisplayNames, ["Ngọc Hân"]);
    assert.deepEqual(domRes.redoDisplayNames, ["Nhật Nam"]);
    assert.equal(domRes.part2Text.includes("("), false, "Ô DOM không rõ số bài KHÔNG được chế '(bài 1)'");

    // 3d. Direct buildBtvnPart2 with both preformattedNames=true and preformattedNames=false
    const part2Pre = buildBtvnPart2({
      unsubmittedNames: ["Minh Quân (bài 1, bài 2)", "Hoàng Long (bài 2)"],
      redoNames: ["Hoàng Long (bài 1)"],
      preformattedNames: true,
    });
    assert.ok(part2Pre.includes("- Những bạn chưa nộp bài: Minh Quân (bài 1, bài 2), Hoàng Long (bài 2)"));
    assert.ok(part2Pre.includes("- Những bạn cần bổ sung/hoàn thiện lại bài: Hoàng Long (bài 1)"));
    assert.equal(part2Pre.includes("*"), false);

    const part2Auto = buildBtvnPart2({
      unsubmittedNames: [
        "Nguyễn Minh An (bài 1)",
        "Lê Minh An (bài 2)",
        "Đức Tuấn (bài 2)",
        "Trần Hoàng Long (bài 2)",
      ],
      redoNames: ["Trần Hoàng Long (bài 1)"],
      preformattedNames: false,
    });
    assert.ok(
      part2Auto.includes(
        "- Những bạn chưa nộp bài: Nguyễn Minh An (bài 1), Lê Minh An (bài 2), Đức Tuấn (bài 2), Hoàng Long (bài 2)"
      ),
      `buildBtvnPart2(preformattedNames=false) phải giữ đúng tên 2 chữ, khử trùng họ tên & giữ cùng học sinh mixed-cell:\n${part2Auto}`
    );
    assert.ok(part2Auto.includes("- Những bạn cần bổ sung/hoàn thiện lại bài: Hoàng Long (bài 1)"));

    // 3e. Duplicate-row conflict when 2 rows for same student disagree ONLY on redoTaskIndices (order-invariant!)
    const dupTaskCls = "VT-C4K-JSA_DUPTASK";
    studentRepo.upsert({ studentId: "DT1", classId: dupTaskCls, fullName: "Lê Minh Khôi", isActive: 1 });
    const dtRow1 = {
      studentId: "DT1",
      fullName: "Lê Minh Khôi",
      isActive: true,
      cells: {
        HW1: {
          columnId: "HW1",
          sessionNumber: 1,
          status: "REDO_REQUESTED",
          observationKind: "EXPLICIT_STATUS",
          expectedPracticeTaskCount: 2,
          practiceTasks: [
            { taskIndex: 1, status: "REDO_REQUESTED", rawLmsStatus: "REDO" },
            { taskIndex: 2, status: "GRADED", rawLmsStatus: "MARKED", score: 90 },
          ],
        },
      },
    };
    const dtRow2 = {
      studentId: "DT1",
      fullName: "Lê Minh Khôi",
      isActive: true,
      cells: {
        HW1: {
          columnId: "HW1",
          sessionNumber: 1,
          status: "REDO_REQUESTED",
          observationKind: "EXPLICIT_STATUS",
          expectedPracticeTaskCount: 2,
          practiceTasks: [
            { taskIndex: 1, status: "GRADED", rawLmsStatus: "MARKED", score: 90 },
            { taskIndex: 2, status: "REDO_REQUESTED", rawLmsStatus: "REDO" },
          ],
        },
      },
    };
    const seedRaw = (rows: unknown[]) => {
      getDb()
        .prepare(
          `INSERT INTO score_matrix_cache (classId, matrixJson, updatedAt)
           VALUES (?, ?, datetime('now', 'localtime'))
           ON CONFLICT(classId) DO UPDATE SET matrixJson = excluded.matrixJson, updatedAt = datetime('now', 'localtime')`
        )
        .run(
          dupTaskCls,
          JSON.stringify({
            success: true,
            columns: [{ colIndex: 0, columnId: "HW1", title: "Homework 1", sessionNumber: 1, lessonType: "REVIEW_AND_PRACTICE" }],
            rows,
            scrapedAt: "2026-12-17T08:00:00Z",
          })
        );
    };
    seedRaw([dtRow1, dtRow2]);
    const dtFwd = await lookupPreviousSessionUnsubmittedBtvn({ classId: dupTaskCls, sessionNumber: 2, cacheOnly: true });
    seedRaw([dtRow2, dtRow1]);
    const dtRev = await lookupPreviousSessionUnsubmittedBtvn({ classId: dupTaskCls, sessionNumber: 2, cacheOnly: true });
    assert.equal(dtFwd.status, "NEEDS_REVIEW");
    assert.equal(dtRev.status, "NEEDS_REVIEW");
    assert.equal(dtFwd.needsReviewStudents[0]?.reason, "DUPLICATE_ROW_CONFLICT");
    assert.equal(dtRev.needsReviewStudents[0]?.reason, "DUPLICATE_ROW_CONFLICT");
    assert.deepEqual(dtFwd.redoDisplayNames, []);
    assert.deepEqual(dtRev.redoDisplayNames, []);

    // 3f. ScoreScraper.buildQuickMatrixFromSubmissionGql -> lookupPreviousSessionUnsubmittedBtvn real pipeline
    const gqlCls = "VT-C4K-JSA_GQLPIPE";
    studentRepo.upsert({ studentId: "G1", classId: gqlCls, fullName: "Nguyễn Minh Quân", isActive: 1, lmsStudentId: "G1" });
    studentRepo.upsert({ studentId: "G2", classId: gqlCls, fullName: "Trần Hoàng Long", isActive: 1, lmsStudentId: "G2" });
    studentRepo.upsert({ studentId: "G3", classId: gqlCls, fullName: "Vũ Bảo Châu", isActive: 1, lmsStudentId: "G3" });
    const gqlMat = await ScoreScraper.buildQuickMatrixFromSubmissionGql({
      classId: gqlCls,
      classCode: gqlCls,
      submissionGqlData: {
        lessons: [{ id: "L1", name: "Homework 1", type: "REVIEW_AND_PRACTICE", displayOrder: 1 }],
        students: [
          { id: "G1", studentUid: "G1", displayName: "Nguyễn Minh Quân", lessonIds: ["L1"] },
          { id: "G2", studentUid: "G2", displayName: "Trần Hoàng Long", lessonIds: ["L1"] },
          { id: "G3", studentUid: "G3", displayName: "Vũ Bảo Châu", lessonIds: ["L1"] },
        ],
        submissions: [
          // G3 did both practice tasks + quiz
          { id: "sub1", studentUid: "G3", lessonId: "L1", category: "PRACTICE_TASK1", type: "UPLOAD_FILE", status: "MARKED", score: 100, submittedCount: 1 },
          { id: "sub2", studentUid: "G3", lessonId: "L1", category: "PRACTICE_TASK2", type: "UPLOAD_FILE", status: "MARKED", score: 95, submittedCount: 1 },
          { id: "sub3", studentUid: "G3", lessonId: "L1", category: "QUIZ", type: "QUIZ", status: "MARKED", score: 90, submittedCount: 1 },
          // G2 did task 1 REDO, task 2 MARKED
          { id: "sub4", studentUid: "G2", lessonId: "L1", category: "PRACTICE_TASK1", type: "UPLOAD_FILE", status: "REDO", submittedCount: 1 },
          { id: "sub5", studentUid: "G2", lessonId: "L1", category: "PRACTICE_TASK2", type: "UPLOAD_FILE", status: "MARKED", score: 85, submittedCount: 1 },
          // G1 submitted 0 tasks -> explicit not submitted for both tasks [1, 2]
        ],
      },
    });
    scoreMatrixRepo.save(gqlCls, gqlMat);
    const gqlLookup = await lookupPreviousSessionUnsubmittedBtvn({
      classId: gqlCls,
      sessionNumber: 2,
      cacheOnly: true,
    });
    assert.equal(gqlLookup.status, "OK");
    assert.deepEqual(gqlLookup.doneStudentIds, ["G3"]);
    assert.deepEqual(gqlLookup.unsubmittedDisplayNames, ["Minh Quân (bài 1, bài 2)"]);
    assert.deepEqual(gqlLookup.redoDisplayNames, ["Hoàng Long (bài 1)"]);
    assert.ok(gqlLookup.part2Text.includes("- Những bạn chưa nộp bài: Minh Quân (bài 1, bài 2)"));
    assert.ok(gqlLookup.part2Text.includes("- Những bạn cần bổ sung/hoàn thiện lại bài: Hoàng Long (bài 1)"));
    assert.equal(/trắc nghiệm|quiz/i.test(gqlLookup.part2Text), false);

    console.log("  -> [PASS] Suite 3: Full E2E BTVN lookup + mixed cells + Z-name + GQL pipeline.");

    // =========================================================================
    // SUITE 4 — ROUND 1 REGRESSION PROBES (B1, B2, B3, B4, B5, B9)
    // =========================================================================
    console.log("\n[4] Kiểm tra hồi quy Round 1 Probes (B1, B2, B3, B4, B5, B9)...");

    // Probe B9: Cell-level REDO_REQUESTED with `practiceTasks.length === 0` & multi-task expected [1, 2]
    // MUST NOT fabricate `redoTaskIndices: [1, 2]` (e.g. `gradedCountText: "1/2"` has 1 already graded!).
    const b9MultiTaskRedo = evaluateZaloHomeworkCellStatus(
      {
        status: "REDO_REQUESTED",
        observationKind: "EXPLICIT_STATUS",
        gradedCountText: "1/2",
        rawText: "Yêu cầu làm lại",
      },
      { expectedPracticeTasks: 2, expectedPracticeTaskIndices: [1, 2] }
    );
    assert.equal(b9MultiTaskRedo.status, "REDO_REQUESTED");
    assert.equal(
      b9MultiTaskRedo.redoTaskIndices,
      undefined,
      "[Probe B9] Cell-level REDO không có practiceTasks trên cột 2 bài TUYỆT ĐỐI không được chế redoTaskIndices=[1, 2]"
    );
    assert.equal(
      formatBtvnStudentWithTasks("Hoàng Long", b9MultiTaskRedo.redoTaskIndices),
      "Hoàng Long"
    );

    // Contrast: single-task column (`expectedPracticeTaskIndices: [1]`) CAN cleanly keep `[1]`
    const b9SingleTaskRedo = evaluateZaloHomeworkCellStatus(
      {
        status: "REDO_REQUESTED",
        observationKind: "EXPLICIT_STATUS",
        rawText: "Yêu cầu làm lại",
      },
      { expectedPracticeTasks: 1, expectedPracticeTaskIndices: [1] }
    );
    assert.equal(b9SingleTaskRedo.status, "REDO_REQUESTED");
    assert.deepEqual(b9SingleTaskRedo.redoTaskIndices, [1]);

    // Helper for seeding single/multi-student probe classes cleanly
    const seedProbeClass = (
      probeClassId: string,
      students: Array<{ studentId: string; fullName: string; isActive?: number }>,
      rows: unknown[]
    ) => {
      for (const s of students) {
        studentRepo.upsert({
          studentId: s.studentId,
          classId: probeClassId,
          fullName: s.fullName,
          isActive: s.isActive ?? 1,
        });
      }
      getDb()
        .prepare(
          `INSERT INTO score_matrix_cache (classId, matrixJson, updatedAt)
           VALUES (?, ?, datetime('now', 'localtime'))
           ON CONFLICT(classId) DO UPDATE SET matrixJson = excluded.matrixJson, updatedAt = datetime('now', 'localtime')`
        )
        .run(
          probeClassId,
          JSON.stringify({
            success: true,
            columns: [
              {
                colIndex: 0,
                columnId: "HW1",
                title: "Homework 1",
                sessionNumber: 1,
                lessonType: "REVIEW_AND_PRACTICE",
              },
            ],
            rows,
            scrapedAt: "2026-12-17T08:00:00Z",
          })
        );
    };

    // Probe B1: Mixed cell T1=REDO + T2=IN_PROGRESS (unverified) — order-invariant!
    const b1EvalFwd = evaluateZaloHomeworkCellStatus(
      {
        status: "REDO_REQUESTED",
        observationKind: "EXPLICIT_STATUS",
        practiceTasks: [
          { taskIndex: 1, category: "PRACTICE_TASK1", status: "REDO_REQUESTED", rawLmsStatus: "REDO" },
          { taskIndex: 2, category: "PRACTICE_TASK2", status: "NOT_SUBMITTED", rawLmsStatus: "IN_PROGRESS" },
        ],
      },
      { expectedPracticeTasks: 2, expectedPracticeTaskIndices: [1, 2] }
    );
    const b1EvalRev = evaluateZaloHomeworkCellStatus(
      {
        status: "REDO_REQUESTED",
        observationKind: "EXPLICIT_STATUS",
        practiceTasks: [
          { taskIndex: 2, category: "PRACTICE_TASK2", status: "NOT_SUBMITTED", rawLmsStatus: "IN_PROGRESS" },
          { taskIndex: 1, category: "PRACTICE_TASK1", status: "REDO_REQUESTED", rawLmsStatus: "REDO" },
        ],
      },
      { expectedPracticeTasks: 2, expectedPracticeTaskIndices: [1, 2] }
    );
    for (const ev of [b1EvalFwd, b1EvalRev]) {
      assert.equal(ev.status, "REDO_REQUESTED");
      assert.deepEqual(ev.redoTaskIndices, [1]);
      assert.deepEqual(ev.needsReviewTaskIndices, [2]);
      assert.equal(ev.needsReviewReason, "PRACTICE_TASK_IN_PROGRESS_UNVERIFIED");
    }

    const b1Cls = "VT-C4K-JSA_PROBE_B1";
    seedProbeClass(
      b1Cls,
      [{ studentId: "B1_S1", fullName: "Trần Hoàng Long" }],
      [
        {
          studentId: "B1_S1",
          fullName: "Trần Hoàng Long",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "REDO_REQUESTED",
              observationKind: "EXPLICIT_STATUS",
              expectedPracticeTaskCount: 2,
              practiceTasks: [
                { taskIndex: 1, status: "REDO_REQUESTED", rawLmsStatus: "REDO" },
                { taskIndex: 2, status: "NOT_SUBMITTED", rawLmsStatus: "IN_PROGRESS" },
              ],
            },
          },
        },
      ]
    );
    const b1Res = await lookupPreviousSessionUnsubmittedBtvn({
      classId: b1Cls,
      sessionNumber: 2,
      cacheOnly: true,
    });
    assert.equal(b1Res.status, "NEEDS_REVIEW", "[Probe B1] Mixed REDO + IN_PROGRESS phải trả NEEDS_REVIEW");
    assert.equal(b1Res.needsTeacherConfirm, true, "[Probe B1] needsTeacherConfirm phải là true");
    assert.deepEqual(b1Res.redoDisplayNames, ["Hoàng Long (bài 1)"]);
    assert.equal(b1Res.needsReviewStudents.length, 1);
    assert.equal(b1Res.needsReviewStudents[0].studentId, "B1_S1");
    assert.equal(b1Res.needsReviewStudents[0].reason, "PRACTICE_TASK_IN_PROGRESS_UNVERIFIED");
    assert.deepEqual(b1Res.needsReviewStudents[0].taskIndices, [2]);
    assert.equal(b1Res.part2Text.includes("bài 2"), false, "[Probe B1] Không được đẩy bài 2 chưa xác minh ra Zalo");

    // Probe B2: Mixed cell T1=REDO + T2 missing from practiceTasks when class expects [1, 2]
    const b2Cls = "VT-C4K-JSA_PROBE_B2";
    seedProbeClass(
      b2Cls,
      [
        { studentId: "B2_S1", fullName: "Trần Hoàng Long" },
        { studentId: "B2_S2", fullName: "Vũ Bảo Châu" },
      ],
      [
        {
          studentId: "B2_S1",
          fullName: "Trần Hoàng Long",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "REDO_REQUESTED",
              observationKind: "EXPLICIT_STATUS",
              practiceTasks: [
                { taskIndex: 1, status: "REDO_REQUESTED", rawLmsStatus: "REDO" },
              ],
            },
          },
        },
        {
          studentId: "B2_S2",
          fullName: "Vũ Bảo Châu",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "GRADED",
              observationKind: "EXPLICIT_STATUS",
              expectedPracticeTaskCount: 2,
              practiceTasks: [
                { taskIndex: 1, status: "GRADED", rawLmsStatus: "MARKED", score: 100 },
                { taskIndex: 2, status: "GRADED", rawLmsStatus: "MARKED", score: 100 },
              ],
            },
          },
        },
      ]
    );
    const b2Res = await lookupPreviousSessionUnsubmittedBtvn({
      classId: b2Cls,
      sessionNumber: 2,
      cacheOnly: true,
    });
    assert.equal(b2Res.status, "NEEDS_REVIEW", "[Probe B2] T1=REDO + thiếu T2 phải trả NEEDS_REVIEW");
    assert.equal(b2Res.needsTeacherConfirm, true);
    assert.deepEqual(b2Res.redoDisplayNames, ["Hoàng Long (bài 1)"]);
    assert.equal(b2Res.needsReviewStudents.length, 1);
    assert.equal(b2Res.needsReviewStudents[0].studentId, "B2_S1");
    assert.equal(b2Res.needsReviewStudents[0].reason, "MISSING_EXPECTED_PRACTICE_TASKS");
    assert.deepEqual(b2Res.needsReviewStudents[0].taskIndices, [2]);

    // Probe B3: Mixed cell T1=EXPLICIT_NOT_SUBMITTED + T2 missing from practiceTasks when class expects [1, 2]
    const b3Cls = "VT-C4K-JSA_PROBE_B3";
    seedProbeClass(
      b3Cls,
      [
        { studentId: "B3_S1", fullName: "Trần Hoàng Long" },
        { studentId: "B3_S2", fullName: "Vũ Bảo Châu" },
      ],
      [
        {
          studentId: "B3_S1",
          fullName: "Trần Hoàng Long",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "NOT_SUBMITTED",
              observationKind: "EXPLICIT_NOT_SUBMITTED",
              practiceTasks: [
                { taskIndex: 1, status: "NOT_SUBMITTED", rawLmsStatus: "NOT_SUBMITTED" },
              ],
            },
          },
        },
        {
          studentId: "B3_S2",
          fullName: "Vũ Bảo Châu",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "GRADED",
              observationKind: "EXPLICIT_STATUS",
              expectedPracticeTaskCount: 2,
              practiceTasks: [
                { taskIndex: 1, status: "GRADED", rawLmsStatus: "MARKED", score: 100 },
                { taskIndex: 2, status: "GRADED", rawLmsStatus: "MARKED", score: 100 },
              ],
            },
          },
        },
      ]
    );
    const b3Res = await lookupPreviousSessionUnsubmittedBtvn({
      classId: b3Cls,
      sessionNumber: 2,
      cacheOnly: true,
    });
    assert.equal(b3Res.status, "NEEDS_REVIEW", "[Probe B3] T1=EXPLICIT_NOT_SUBMITTED + thiếu T2 phải trả NEEDS_REVIEW");
    assert.equal(b3Res.needsTeacherConfirm, true);
    assert.deepEqual(b3Res.unsubmittedDisplayNames, ["Hoàng Long (bài 1)"]);
    assert.equal(b3Res.needsReviewStudents.length, 1);
    assert.equal(b3Res.needsReviewStudents[0].studentId, "B3_S1");
    assert.equal(b3Res.needsReviewStudents[0].reason, "MISSING_EXPECTED_PRACTICE_TASKS");
    assert.deepEqual(b3Res.needsReviewStudents[0].taskIndices, [2]);

    // Probe B4: Duplicate identical full name with T1=REDO + T2=IN_PROGRESS (and NOT_SUBMITTED + T2 missing)
    const b4Cls = "VT-C4K-JSA_PROBE_B4";
    seedProbeClass(
      b4Cls,
      [
        { studentId: "B4_DUP1", fullName: "Trần Quốc Bảo" },
        { studentId: "B4_DUP2", fullName: "Trần Quốc Bảo" },
      ],
      [
        {
          studentId: "B4_DUP1",
          fullName: "Trần Quốc Bảo",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "REDO_REQUESTED",
              observationKind: "EXPLICIT_STATUS",
              expectedPracticeTaskCount: 2,
              practiceTasks: [
                { taskIndex: 1, status: "REDO_REQUESTED", rawLmsStatus: "REDO" },
                { taskIndex: 2, status: "NOT_SUBMITTED", rawLmsStatus: "IN_PROGRESS" },
              ],
            },
          },
        },
        {
          studentId: "B4_DUP2",
          fullName: "Trần Quốc Bảo",
          isActive: true,
          cells: {
            HW1: {
              columnId: "HW1",
              sessionNumber: 1,
              status: "NOT_SUBMITTED",
              observationKind: "EXPLICIT_NOT_SUBMITTED",
              practiceTasks: [
                { taskIndex: 1, status: "NOT_SUBMITTED", rawLmsStatus: "NOT_SUBMITTED" },
              ],
            },
          },
        },
      ]
    );
    const b4Res = await lookupPreviousSessionUnsubmittedBtvn({
      classId: b4Cls,
      sessionNumber: 2,
      cacheOnly: true,
    });
    assert.equal(b4Res.status, "NEEDS_REVIEW");
    assert.equal(b4Res.needsTeacherConfirm, true);
    assert.deepEqual(b4Res.redoDisplayNames, []);
    assert.deepEqual(b4Res.unsubmittedDisplayNames, []);
    const b4Dup1 = b4Res.needsReviewStudents.find((s) => s.studentId === "B4_DUP1");
    const b4Dup2 = b4Res.needsReviewStudents.find((s) => s.studentId === "B4_DUP2");
    assert.ok(b4Dup1);
    assert.equal(b4Dup1.reason, "DUPLICATE_FULL_NAME_IN_CLASS");
    assert.deepEqual(b4Dup1.taskIndices, [1, 2], "[Probe B4] Trùng họ tên REDO+IN_PROGRESS phải gộp đủ taskIndices [1, 2]");
    assert.ok(b4Dup2);
    assert.equal(b4Dup2.reason, "DUPLICATE_FULL_NAME_IN_CLASS");
    assert.deepEqual(b4Dup2.taskIndices, [1, 2], "[Probe B4] Trùng họ tên NOT_SUBMITTED+missing T2 phải gộp đủ taskIndices [1, 2]");

    // Probe B5: Duplicate score rows for same LMS_S1 — Row 1 (T1=REDO, T2=MARKED) vs Row 2 (T1=REDO, T2=IN_PROGRESS)
    // Order-invariant (`[Row1, Row2]` and `[Row2, Row1]`) -> DUPLICATE_ROW_CONFLICT!
    const b5Cls = "VT-C4K-JSA_PROBE_B5";
    const b5Row1 = {
      studentId: "LMS_S1",
      fullName: "Lê Minh Khôi",
      isActive: true,
      cells: {
        HW1: {
          columnId: "HW1",
          sessionNumber: 1,
          status: "REDO_REQUESTED",
          observationKind: "EXPLICIT_STATUS",
          expectedPracticeTaskCount: 2,
          practiceTasks: [
            { taskIndex: 1, status: "REDO_REQUESTED", rawLmsStatus: "REDO" },
            { taskIndex: 2, status: "GRADED", rawLmsStatus: "MARKED", score: 90 },
          ],
        },
      },
    };
    const b5Row2 = {
      studentId: "LMS_S1",
      fullName: "Lê Minh Khôi",
      isActive: true,
      cells: {
        HW1: {
          columnId: "HW1",
          sessionNumber: 1,
          status: "REDO_REQUESTED",
          observationKind: "EXPLICIT_STATUS",
          expectedPracticeTaskCount: 2,
          practiceTasks: [
            { taskIndex: 1, status: "REDO_REQUESTED", rawLmsStatus: "REDO" },
            { taskIndex: 2, status: "NOT_SUBMITTED", rawLmsStatus: "IN_PROGRESS" },
          ],
        },
      },
    };
    seedProbeClass(b5Cls, [{ studentId: "LMS_S1", fullName: "Lê Minh Khôi" }], [b5Row1, b5Row2]);
    const b5Fwd = await lookupPreviousSessionUnsubmittedBtvn({
      classId: b5Cls,
      sessionNumber: 2,
      cacheOnly: true,
    });
    seedProbeClass(b5Cls, [{ studentId: "LMS_S1", fullName: "Lê Minh Khôi" }], [b5Row2, b5Row1]);
    const b5Rev = await lookupPreviousSessionUnsubmittedBtvn({
      classId: b5Cls,
      sessionNumber: 2,
      cacheOnly: true,
    });
    for (const [dir, out] of [
      ["forward", b5Fwd],
      ["reverse", b5Rev],
    ] as const) {
      assert.equal(out.status, "NEEDS_REVIEW", `[Probe B5 ${dir}] Phải trả NEEDS_REVIEW`);
      assert.equal(out.needsTeacherConfirm, true, `[Probe B5 ${dir}] needsTeacherConfirm phải là true`);
      assert.equal(out.needsReviewStudents.length, 1);
      assert.equal(out.needsReviewStudents[0].reason, "DUPLICATE_ROW_CONFLICT", `[Probe B5 ${dir}] Phải bắt DUPLICATE_ROW_CONFLICT`);
      assert.deepEqual(out.redoDisplayNames, [], `[Probe B5 ${dir}] Dòng trùng xung đột phải bị cách ly khỏi redoDisplayNames`);
      assert.equal(out.part2Text, "", `[Probe B5 ${dir}] Không xuất Zalo cho dòng trùng xung đột`);
    }

    console.log("  -> [PASS] Suite 4: Round 1 Regression Probes (B1, B2, B3, B4, B5, B9).");
    console.log("\n✅ TOÀN BỘ KIỂM THỬ v3.9.43 (ITEM 3 + ITEM 4 + PROBES B1-B5, B9) ĐẠT 100%!");
  } finally {
    try {
      closeDb();
    } catch {}
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error("❌ TEST FAILED:", err);
  process.exit(1);
});
