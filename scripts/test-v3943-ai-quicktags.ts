/**
 * KIỂM THỬ CÔ LẬP v3.9.43 — DIỄN ĐẠT TỰ NHIÊN `Điểm cần cải thiện` KHÔNG DÁN NGUYÊN VĂN TÊN QUICK TAG
 *
 * Bao phủ đầy đủ:
 * - [QT-01] Constructive Quick Tags đơn lẻ (6 thẻ Coding + Robotics + alias cũ):
 *           `recordedIssues === []`, `hasIssuesToCorrect === false`, `quickTagImprovementHints` mang ý nghĩa sư phạm
 *           tự nhiên KHÔNG chứa nguyên văn nhãn nút, `normalizeCandidImprovementsWithPlusBullets` ra văn xuôi tự nhiên
 *           không câu dẫn kỷ luật và không có `+ **Thao tác / Cú pháp còn chậm**`.
 * - [QT-02] Chỉ chọn Constructive Quick Tag + `teacherNote` trống:
 *           `CommentGenerator.generateBatchComments` KHÔNG trả về `INSUFFICIENT_INFO`, trả `DRAFT` sạch sẽ.
 * - [QT-03] Trường hợp kết hợp (Constructive Quick Tag + lỗi kỷ luật thực tế `Cần chấn chỉnh:\n+ Nói chuyện riêng (2 lần)`):
 *           `recordedIssues` chỉ khóa đúng `Nói chuyện riêng (2 lần)` (khôi phục `(2 lần)` nếu AI sửa nhầm),
 *           TUYỆT ĐỐI KHÔNG chèn `+ **Thao tác / Cú pháp còn chậm**`, và tự chuyển `+ **Thao tác / Cú pháp còn chậm**: ...`
 *           bị AI viết nhầm thành văn xuôi tự nhiên.
 * - [QT-04] Lỗi kỷ luật thật (`+ Mất tập trung khi nghe giảng (2 lần)`) & ghi chú tự do (`Ghi chú riêng: hay mất tập trung`)
 *           vẫn được giữ trong `recordedIssues` và khóa cứng 100% số lần `(2 lần)`.
 * - [QT-05] Kiểm tra cả 3 prompt (`generateBatchComments`, `diversifyPrompt`, `generateQuickFixProposal`) + Checkpoint
 *           `processStats.topImprovementTags`: cấm rõ ràng việc chép nguyên văn tên Quick Tag vào `Điểm cần cải thiện`,
 *           đưa ý nghĩa sư phạm qua `improvementFocusHints`, không rò rỉ PII.
 * - [QT-06] Hậu xử lý `stripVerbatimQuickTagLabelsFromImprovements` & `normalizeCandidImprovementsWithPlusBullets`:
 *           làm sạch tiêu đề `**Thao tác / Cú pháp còn chậm**: ...`, `**Tiếp thu chậm**: ...`, `**Mất tập trung**: ...`,
 *           `**Lắp ráp cần hỗ trợ**: ...`, `**Lập trình cần hỗ trợ**: ...`, `**Cần nhắc tập trung**: ...`, nhãn có `/`,
 *           giữ nguyên văn xuôi tự nhiên có từ "mất tập trung" viết thường, và vẫn chặn sạch `+ ` kỷ luật bịa (`Q04`).
 * - [QT-07] Đồng bộ `comment-qc-guard.ts` (`isLegacyVerbatimQuickTagPlusLine`, `validateAiQuickFixProposal`) &
 *           `generateQuickFixProposal` preview (`0` ghi SQLite): cho phép dọn bản nháp cũ có `+ **Thao tác / Cú pháp còn chậm**: ...`
 *           về văn xuôi tự nhiên trong khi vẫn khóa chặt 100% lỗi kỷ luật thật & `(X lần)` và chặn AI bịa `+ ` mới.
 *
 * Chạy 100% cô lập trong `os.tmpdir()` — KHÔNG chạm dữ liệu thật trong `data/`.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3943-ai-quicktags-"));
  const tmpConfigDir = path.join(tmpRoot, "config");
  const tmpDbPath = path.join(tmpRoot, "test_v3943_ai_quicktags.db");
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
  process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "TEST_V3943_DUMMY_KEY";

  const { closeDb, classSessionRepo, sessionFeedbackRepo, studentRepo } = await import(
    "../src/lib/db/sqlite"
  );
  const {
    extractPlusIssueLines,
    isLegacyVerbatimQuickTagPlusLine,
    validateAiQuickFixProposal,
  } = await import("../src/lib/comments/comment-qc-guard");
  const {
    CommentGenerator,
    extractRecordedIssuesForPrompt,
    normalizeCandidImprovementsWithPlusBullets,
    stripVerbatimQuickTagLabelsFromImprovements,
  } = await import("../src/lib/gemini/comment-generator");

  try {
    console.log("🚀 BẮT ĐẦU KIỂM THỬ CÔ LẬP v3.9.43 AI QUICK TAGS TẠI:", tmpRoot);

    // =========================================================================
    // [QT-01] Constructive Quick Tags ALONE (all 6 Coding + Robotics + legacy)
    // =========================================================================
    console.log("\n[QT-01] Kiểm tra 6 Quick Tag góp ý đơn lẻ (Coding + Robotics) & alias cũ...");
    const constructiveCases: Array<{
      tag: string;
      rawLabel: string;
      isRobotics: boolean;
      expectedHintFragment: string;
    }> = [
      {
        tag: "⌨️ Thao tác / Cú pháp còn chậm",
        rawLabel: "Thao tác / Cú pháp còn chậm",
        isRobotics: false,
        expectedHintFragment: "triển khai câu lệnh",
      },
      {
        tag: "👀 Mất tập trung",
        rawLabel: "Mất tập trung",
        isRobotics: false,
        expectedHintFragment: "phân tâm",
      },
      {
        tag: "🐢 Tiếp thu chậm",
        rawLabel: "Tiếp thu chậm",
        isRobotics: false,
        expectedHintFragment: "hướng dẫn từng bước",
      },
      {
        tag: "🔩 Lắp ráp cần hỗ trợ",
        rawLabel: "Lắp ráp cần hỗ trợ",
        isRobotics: true,
        expectedHintFragment: "kết cấu cơ khí",
      },
      {
        tag: "🧩 Lập trình cần hỗ trợ",
        rawLabel: "Lập trình cần hỗ trợ",
        isRobotics: true,
        expectedHintFragment: "luồng lệnh điều khiển",
      },
      {
        tag: "👀 Cần nhắc tập trung",
        rawLabel: "Cần nhắc tập trung",
        isRobotics: true,
        expectedHintFragment: "nguyên lý",
      },
      {
        tag: "🔩 Lắp ráp còn chậm / Nhầm chốt",
        rawLabel: "Lắp ráp còn chậm / Nhầm chốt",
        isRobotics: true,
        expectedHintFragment: "kết cấu cơ khí",
      },
      {
        tag: "🔌 Lập trình / Đấu mạch còn lúng túng",
        rawLabel: "Lập trình / Đấu mạch còn lúng túng",
        isRobotics: true,
        expectedHintFragment: "luồng lệnh điều khiển",
      },
    ];

    for (const tc of constructiveCases) {
      const extracted = extractRecordedIssuesForPrompt("", [tc.tag], "PRESENT", {
        isRoboticsClass: tc.isRobotics,
      });
      assert.deepEqual(
        extracted.explicitClassroomBullets,
        [],
        `[QT-01] '${tc.tag}' không được vào explicitClassroomBullets`
      );
      assert.deepEqual(
        extracted.recordedIssues,
        [],
        `[QT-01] '${tc.tag}' TUYỆT ĐỐI không được đẩy vào recordedIssues`
      );
      assert.equal(
        extracted.hasIssuesToCorrect,
        false,
        `[QT-01] '${tc.tag}' đơn lẻ phải có hasIssuesToCorrect === false`
      );
      assert.equal(
        extracted.quickTagImprovementHints.length,
        1,
        `[QT-01] '${tc.tag}' phải sinh đúng 1 quickTagImprovementHint`
      );
      const hint = extracted.quickTagImprovementHints[0];
      assert.ok(
        hint.toLowerCase().includes(tc.expectedHintFragment),
        `[QT-01] Hint của '${tc.tag}' phải phản ánh ý nghĩa sư phạm ('${tc.expectedHintFragment}'): ${hint}`
      );
      assert.equal(
        hint.toLowerCase().includes(tc.rawLabel.toLowerCase()),
        false,
        `[QT-01] Hint của '${tc.tag}' không được chứa nguyên văn nhãn thẻ '${tc.rawLabel}': ${hint}`
      );

      // Natural prose passes through untouched without discipline lead-in or `+ ` bullets
      const naturalSentence =
        "Khi triển khai cấu trúc điều kiện switch - case, con đã nắm được ý tưởng nhưng thao tác gõ lệnh còn hơi chậm, cần luyện thêm để quen tay.";
      const normalizedNatural = normalizeCandidImprovementsWithPlusBullets(naturalSentence, extracted);
      assert.equal(normalizedNatural, naturalSentence);
      assert.equal(/^\s*\+\s+/m.test(normalizedNatural), false);
      assert.equal(/thầy xin trao đổi thẳng thắn một số thói quen/i.test(normalizedNatural), false);
    }

    // Positive tags must NOT enter `quickTagImprovementHints` or `recordedIssues`
    const positiveOnly = extractRecordedIssuesForPrompt(
      "",
      ["✅ Tiếp thu tốt", "📝 Làm bài tập đầy đủ", "💡 Vận dụng & Sáng tạo tốt"],
      "PRESENT",
      { isRoboticsClass: false }
    );
    assert.deepEqual(positiveOnly.recordedIssues, []);
    assert.deepEqual(positiveOnly.quickTagImprovementHints, []);
    assert.equal(positiveOnly.hasIssuesToCorrect, false);
    console.log("  -> PASS QT-01.");

    // =========================================================================
    // [QT-02] Constructive Quick Tag ONLY (empty note) MUST NOT return INSUFFICIENT_INFO
    // =========================================================================
    console.log("\n[QT-02] Kiểm tra chỉ chọn Quick Tag góp ý (ghi chú trống) KHÔNG ra INSUFFICIENT_INFO...");
    const classId = "VT-C4K-CSA43";
    const sessionId = `${classId}_SESS_4`;
    classSessionRepo.upsert({
      classId,
      className: classId,
      sessionId,
      sessionNumber: 4,
      topic: "Cấu trúc điều kiện switch - case và vòng lặp",
      date: "17/12/2026",
    });
    studentRepo.upsert({
      studentId: "STU_QT1",
      classId,
      fullName: "Nguyễn Minh Khôi",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "STU_QT2",
      classId,
      fullName: "Trần Gia Hân",
      isActive: 1,
    });

    const capturedBatchPrompts: string[] = [];
    const origFetchBatch = globalThis.fetch;
    globalThis.fetch = (async (_input: any, init?: any) => {
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      const bodyParsed = JSON.parse(bodyStr);
      const promptText = bodyParsed?.contents?.[0]?.parts?.[0]?.text || bodyStr;
      capturedBatchPrompts.push(promptText);

      // First call returns duplicate-triggering comments so we ALSO capture & verify `diversifyPrompt`!
      const payload =
        capturedBatchPrompts.length === 1
          ? {
              feedbacks: [
                {
                  anonymousId: "STUDENT_01",
                  strengths:
                    "Con đã hiểu được nguyên lý hoạt động của cấu trúc điều kiện **switch - case** và hoàn thành các ví dụ cơ bản trên lớp theo hướng dẫn của thầy.",
                  // Simulate AI accidentally writing a verbatim Quick Tag heading + discipline bullet!
                  improvements:
                    "Để con học tập hiệu quả và tiến bộ rõ rệt hơn, thầy xin trao đổi thẳng thắn một số thói quen con cần khắc phục:\n  + **Thao tác / Cú pháp còn chậm**: Khi triển khai cấu trúc điều kiện switch - case, con đã nắm được ý tưởng nhưng thao tác gõ lệnh và sắp xếp các nhánh điều kiện còn khá chậm, cần luyện thêm để quen tay.",
                  actionPlan:
                    "Ba mẹ khuyến khích con **tự gõ lại bài thực hành switch - case** khoảng 15 phút tại nhà để tăng độ thuần thục cú pháp.",
                  formattedFullComment:
                    "- **Điểm mạnh của học viên:** Con đã hiểu được nguyên lý hoạt động của cấu trúc điều kiện **switch - case** và hoàn thành các ví dụ cơ bản trên lớp theo hướng dẫn của thầy.\n\n- **Điểm cần cải thiện:** **Thao tác / Cú pháp còn chậm**: Khi triển khai cấu trúc điều kiện switch - case, con đã nắm được ý tưởng nhưng thao tác gõ lệnh còn chậm.\n\n- **Lời khuyên:** Ba mẹ khuyến khích con **tự gõ lại bài thực hành switch - case** khoảng 15 phút tại nhà để tăng độ thuần thục cú pháp.",
                },
                {
                  anonymousId: "STUDENT_02",
                  // Identical text on purpose to trigger Layer 4 `diversifyPrompt`!
                  strengths:
                    "Con đã hiểu được nguyên lý hoạt động của cấu trúc điều kiện **switch - case** và hoàn thành các ví dụ cơ bản trên lớp theo hướng dẫn của thầy.",
                  improvements:
                    "Khi triển khai cấu trúc điều kiện switch - case, con đã nắm được ý tưởng nhưng thao tác gõ lệnh còn chậm.",
                  actionPlan:
                    "Ba mẹ khuyến khích con **tự gõ lại bài thực hành switch - case** khoảng 15 phút tại nhà để tăng độ thuần thục cú pháp.",
                  formattedFullComment:
                    "- **Điểm mạnh của học viên:** Con đã hiểu được nguyên lý hoạt động của cấu trúc điều kiện **switch - case** và hoàn thành các ví dụ cơ bản trên lớp theo hướng dẫn của thầy.\n\n- **Điểm cần cải thiện:** Khi triển khai cấu trúc điều kiện switch - case, con đã nắm được ý tưởng nhưng thao tác gõ lệnh còn chậm.\n\n- **Lời khuyên:** Ba mẹ khuyến khích con **tự gõ lại bài thực hành switch - case** khoảng 15 phút tại nhà để tăng độ thuần thục cú pháp.",
                },
              ],
            }
          : {
              feedbacks: [
                {
                  anonymousId: "STUDENT_02",
                  strengths:
                    "Trong giờ thực hành hôm nay, con chủ động theo dõi ví dụ mẫu và biết cách phân nhánh trường hợp trong bài toán **switch - case**.",
                  improvements:
                    "Khi chuyển đổi từ ý tưởng sang câu lệnh cụ thể, con nên luyện thêm tốc độ gõ phím và kiểm tra kỹ từ khóa break ở mỗi nhánh điều kiện.",
                  actionPlan:
                    "Gia đình có thể nhắc con **luyện tập thêm 2 bài nhỏ về rẽ nhánh** để thao tác nhanh và chắc tay hơn.",
                  formattedFullComment:
                    "- **Điểm mạnh của học viên:** Trong giờ thực hành hôm nay, con chủ động theo dõi ví dụ mẫu và biết cách phân nhánh trường hợp trong bài toán **switch - case**.\n\n- **Điểm cần cải thiện:** Khi chuyển đổi từ ý tưởng sang câu lệnh cụ thể, con nên luyện thêm tốc độ gõ phím và kiểm tra kỹ từ khóa break ở mỗi nhánh điều kiện.\n\n- **Lời khuyên:** Gia đình có thể nhắc con **luyện tập thêm 2 bài nhỏ về rẽ nhánh** để thao tác nhanh và chắc tay hơn.",
                },
              ],
            };
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as any;

    let batchOut: Awaited<ReturnType<typeof CommentGenerator.generateBatchComments>> = [];
    try {
      batchOut = await CommentGenerator.generateBatchComments(
        {
          classId,
          classCode: classId,
          sessionId,
          sessionNumber: 4,
          topic: "Cấu trúc điều kiện switch - case và vòng lặp",
          keyKnowledge: ["Cấu trúc switch - case", "Lệnh break và default"],
        },
        [
          {
            studentId: "STU_QT1",
            fullName: "Nguyễn Minh Khôi",
            isActive: true,
            attendanceStatus: "PRESENT",
            quickTags: ["⌨️ Thao tác / Cú pháp còn chậm"],
            teacherNote: "", // Empty note! Constructive tag alone MUST NOT be INSUFFICIENT_INFO!
          },
          {
            studentId: "STU_QT2",
            fullName: "Trần Gia Hân",
            isActive: true,
            attendanceStatus: "PRESENT",
            quickTags: ["🐢 Tiếp thu chậm", "👀 Mất tập trung"],
            teacherNote: "",
          },
        ]
      );
    } finally {
      globalThis.fetch = origFetchBatch;
    }

    assert.equal(batchOut.length, 2, "[QT-02] Cả 2 học viên chỉ có thẻ góp ý phải được xử lý");
    for (const r of batchOut) {
      assert.equal(
        r.status,
        "DRAFT",
        `[QT-02] Học viên '${r.fullName}' chỉ chọn Quick Tag góp ý KHÔNG được trả INSUFFICIENT_INFO (thực tế: ${r.status})`
      );
    }

    const qt1Out = batchOut.find((r) => r.studentId === "STU_QT1")!;
    assert.equal(
      /Thao tác\s*\/\s*Cú pháp còn chậm/i.test(qt1Out.improvements),
      false,
      `[QT-02] improvements phải xóa sạch nhãn gốc 'Thao tác / Cú pháp còn chậm':\n${qt1Out.improvements}`
    );
    assert.equal(
      /^\s*\+\s+/m.test(qt1Out.improvements),
      false,
      `[QT-02] Học viên chỉ có Quick Tag góp ý không được có dòng + kỷ luật:\n${qt1Out.improvements}`
    );
    assert.equal(
      /thầy xin trao đổi thẳng thắn một số thói quen/i.test(qt1Out.improvements),
      false,
      `[QT-02] Không được chèn câu dẫn kỷ luật khi recordedIssues rỗng:\n${qt1Out.improvements}`
    );
    assert.ok(
      qt1Out.improvements.includes("Khi triển khai cấu trúc điều kiện switch - case"),
      `[QT-02] Phải giữ nguyên câu giải thích tự nhiên gắn bài học:\n${qt1Out.improvements}`
    );
    assert.equal(
      /Thao tác\s*\/\s*Cú pháp còn chậm/i.test(qt1Out.formattedFullComment),
      false,
      `[QT-02] formattedFullComment cũng phải sạch hoàn toàn nhãn Quick Tag:\n${qt1Out.formattedFullComment}`
    );
    console.log("  -> PASS QT-02.");

    // =========================================================================
    // [QT-03 & QT-04] Mixed Case & Explicit Classroom/Free-Note Locking
    // =========================================================================
    console.log("\n[QT-03 & QT-04] Kiểm tra trường hợp kết hợp (Quick Tag + lỗi kỷ luật thật) & ghi chú tự do...");
    const mixedCase = extractRecordedIssuesForPrompt(
      "Cần chấn chỉnh:\n+ Nói chuyện riêng (2 lần)",
      ["✅ Tiếp thu tốt", "⌨️ Thao tác / Cú pháp còn chậm"],
      "PRESENT",
      { isRoboticsClass: false }
    );
    assert.deepEqual(mixedCase.recordedIssues, ["Nói chuyện riêng (2 lần)"]);
    assert.equal(mixedCase.hasIssuesToCorrect, true);
    assert.equal(mixedCase.quickTagImprovementHints.length, 1);

    // AI alters `(2 lần)` -> `(1 lần)` AND accidentally writes `+ **Thao tác / Cú pháp còn chậm**: ...`
    // Under v3.9.49: single recorded issue unwraps cleanly into natural flowing prose (0 `+ `, 0 `"thẳng thắn"`),
    // deterministically restores exact `2 lần`, strips raw Quick Tag label, and keeps pedagogical explanation!
    const mixedNormalized = normalizeCandidImprovementsWithPlusBullets(
      [
        "Để con học tập hiệu quả hơn, thầy xin trao đổi thẳng thắn một số thói quen con cần khắc phục:",
        "  + **Nói chuyện riêng (1 lần)** làm gián đoạn nhịp học.",
        "  + **Thao tác / Cú pháp còn chậm**: Khi triển khai vòng lặp for, con gõ lệnh còn hơi chậm.",
      ].join("\n"),
      mixedCase
    );
    assert.ok(
      /nói chuyện riêng\s*\(?2 lần\)?/i.test(mixedNormalized),
      `[QT-03] Phải khóa phục hồi đúng '2 lần':\n${mixedNormalized}`
    );
    assert.equal(
      /1 lần/i.test(mixedNormalized),
      false,
      "[QT-03] Không được giữ số lần sai (1 lần)"
    );
    assert.equal(
      /Thao tác\s*\/\s*Cú pháp còn chậm/i.test(mixedNormalized),
      false,
      `[QT-03] Không được giữ nhãn '+ **Thao tác / Cú pháp còn chậm**':\n${mixedNormalized}`
    );
    assert.equal(
      /thẳng thắn/i.test(mixedNormalized),
      false,
      `[QT-03] Không được giữ từ 'thẳng thắn':\n${mixedNormalized}`
    );
    assert.ok(
      mixedNormalized.includes("Khi triển khai vòng lặp for, con gõ lệnh còn hơi chậm."),
      `[QT-03] Ý giải thích tự nhiên của thẻ góp ý được giữ lại gọn trong văn xuôi:\n${mixedNormalized}`
    );
    const mixedPlusLines = extractPlusIssueLines(mixedNormalized);
    assert.equal(
      mixedPlusLines.length,
      0,
      `[QT-03] Học viên chỉ có đúng 1 lỗi kỷ luật phải trình bày dạng văn xuôi tự nhiên (0 dòng +, thực tế: ${mixedPlusLines.length}):\n${mixedNormalized}`
    );

    // Explicit classroom distraction with `(2 lần)` + free-text teacher note remain 100% locked!
    const explicitDistraction = extractRecordedIssuesForPrompt(
      "Cần chấn chỉnh:\n+ Mất tập trung khi nghe giảng (2 lần)",
      ["👀 Mất tập trung"],
      "PRESENT"
    );
    assert.deepEqual(explicitDistraction.recordedIssues, ["Mất tập trung khi nghe giảng (2 lần)"]);
    assert.equal(explicitDistraction.hasIssuesToCorrect, true);
    const explicitDistractionFixed = normalizeCandidImprovementsWithPlusBullets(
      "Thầy trao đổi thẳng thắn:\n  + **Mất tập trung khi nghe giảng (1 lần)** khi thầy giảng.",
      explicitDistraction
    );
    assert.ok(
      /mất tập trung.*2 lần/i.test(explicitDistractionFixed) &&
        !/1 lần/i.test(explicitDistractionFixed),
      `[QT-04] Lỗi kỷ luật thật mất tập trung (2 lần) phải được khóa cứng:\n${explicitDistractionFixed}`
    );
    assert.equal(
      /^\s*\+\s+/m.test(explicitDistractionFixed),
      false,
      `[QT-04] 1 lỗi kỷ luật phải là văn xuôi tự nhiên (0 dòng +):\n${explicitDistractionFixed}`
    );
    assert.equal(
      /thẳng thắn/i.test(explicitDistractionFixed),
      false,
      `[QT-04] Không được giữ từ 'thẳng thắn':\n${explicitDistractionFixed}`
    );

    const freeNoteDistraction = extractRecordedIssuesForPrompt(
      "Ghi chú riêng: con hay mất tập trung trong giờ và chưa làm BTVN.",
      ["✅ Tiếp thu tốt"],
      "PRESENT"
    );
    assert.equal(freeNoteDistraction.hasIssuesToCorrect, true);
    assert.ok(
      freeNoteDistraction.recordedIssues.includes("Chưa hoàn thành BTVN trước buổi học") &&
        freeNoteDistraction.recordedIssues.includes("Mất tập trung khi nghe giảng"),
      `[QT-04] Lỗi từ FREE_NOTE_ISSUE_HINTS của ghi chú GV phải được giữ nguyên: ${JSON.stringify(freeNoteDistraction.recordedIssues)}`
    );
    console.log("  -> PASS QT-03 & QT-04.");

    // =========================================================================
    // [QT-05] Prompt Inspection (`generateBatchComments`, `diversifyPrompt`, Checkpoint `topImprovementTags`)
    // =========================================================================
    console.log("\n[QT-05] Kiểm tra nội dung 2 prompt batch + diversify & Checkpoint topImprovementTags...");
    assert.equal(capturedBatchPrompts.length, 2, "[QT-05] Phải bắt được cả prompt chính và diversifyPrompt");
    const [mainPrompt, diversifyPrompt] = capturedBatchPrompts;

    for (const [label, promptText] of [
      ["mainPrompt", mainPrompt],
      ["diversifyPrompt", diversifyPrompt],
    ] as const) {
      assert.ok(
        promptText.includes("TUYỆT ĐỐI KHÔNG đưa nguyên văn tên") &&
          promptText.includes("Thao tác / Cú pháp còn chậm") &&
          promptText.includes("improvementFocusHints"),
        `[QT-05] ${label} phải chứa luật cấm dán nguyên văn tên Quick Tag và dùng improvementFocusHints`
      );
      assert.equal(promptText.includes("Nguyễn Minh Khôi"), false, `[QT-05] ${label} không rò PII`);
      assert.equal(promptText.includes("Trần Gia Hân"), false, `[QT-05] ${label} không rò PII`);
    }

    // Extract the JSON roster payload inside mainPrompt to confirm constructive raw tag labels are NOT inside roster JSON!
    const rosterStartMarker = "### DANH SÁCH DỮ LIỆU ĐÁNH GIÁ (ANONYMIZED STUDENTS):";
    const rosterEndMarker = "### ĐỊNH DẠNG ĐẦU RA BẮT BUỘC:";
    const rosterJsonSlice = mainPrompt.slice(
      mainPrompt.indexOf(rosterStartMarker) + rosterStartMarker.length,
      mainPrompt.indexOf(rosterEndMarker)
    );
    const parsedRoster = JSON.parse(rosterJsonSlice.trim());
    assert.equal(parsedRoster.length, 2);
    assert.deepEqual(parsedRoster[0].recordedIssues, [], "[QT-05] STUDENT_01 recordedIssues phải rỗng");
    assert.equal(parsedRoster[0].hasIssuesToCorrect, false);
    assert.deepEqual(parsedRoster[0].quickTags, [], "[QT-05] STUDENT_01 quickTags không chứa nhãn nút góp ý");
    assert.equal(parsedRoster[0].improvementFocusHints.length, 1);
    assert.equal(
      rosterJsonSlice.includes("Thao tác / Cú pháp còn chậm"),
      false,
      "[QT-05] JSON anonymousRoster không được truyền nguyên văn nhãn nút 'Thao tác / Cú pháp còn chậm'"
    );
    assert.equal(
      rosterJsonSlice.includes("Tiếp thu chậm"),
      false,
      "[QT-05] JSON anonymousRoster không được truyền nguyên văn nhãn nút 'Tiếp thu chậm'"
    );

    // Checkpoint session: `topImprovementTags` in `processStats` must also map to pedagogical hints (no raw labels)
    const cpSessId = `${classId}_SESS_5`;
    classSessionRepo.upsert({
      classId,
      className: classId,
      sessionId: cpSessId,
      sessionNumber: 5,
      topic: "Checkpoint 1 - Lập trình cơ bản",
      date: "24/12/2026",
    });
    let capturedCpPrompt = "";
    globalThis.fetch = (async (_input: any, init?: any) => {
      const bodyParsed = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
      capturedCpPrompt = bodyParsed?.contents?.[0]?.parts?.[0]?.text || "";
      const payload = {
        feedbacks: [
          {
            anonymousId: "STUDENT_01",
            strengths: "Con nắm chắc nguyên lý vòng lặp và hoàn thành tốt bài thực hành.",
            improvements: "Khi viết chương trình dài hơn, con cần luyện thêm tốc độ gõ lệnh và rà soát cú pháp.",
            actionPlan: "Ba mẹ động viên con **luyện tập thêm bài rẽ nhánh và vòng lặp** tại nhà.",
            formattedFullComment:
              "- **Điểm mạnh của học viên:** Con nắm chắc nguyên lý vòng lặp và hoàn thành tốt bài thực hành.\n\n- **Điểm cần cải thiện:** Khi viết chương trình dài hơn, con cần luyện thêm tốc độ gõ lệnh và rà soát cú pháp.\n\n- **Lời khuyên:** Ba mẹ động viên con **luyện tập thêm bài rẽ nhánh và vòng lặp** tại nhà.",
          },
        ],
      };
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as any;
    try {
      await CommentGenerator.generateBatchComments(
        {
          classId,
          classCode: classId,
          sessionId: cpSessId,
          sessionNumber: 5,
          topic: "Checkpoint 1 - Lập trình cơ bản",
          isCheckpointSession: true,
        },
        [
          {
            studentId: "STU_QT1",
            fullName: "Nguyễn Minh Khôi",
            isActive: true,
            attendanceStatus: "PRESENT",
            quickTags: ["✅ Tiếp thu tốt", "⌨️ Thao tác / Cú pháp còn chậm"],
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
                skillComputational: 3,
                attitudeHomework: 4,
                attitudeInClass: 4,
              },
              competencyAverage: 3.89,
              processSummary: {
                stageStartSession: 1,
                stageEndSession: 4,
                priorSessionsObserved: 4,
                presentCount: 4,
                lateCount: 0,
                absentCount: 0,
                totalStars: 8,
                totalMedals: 1,
                topStrengthTags: ["✅ Tiếp thu tốt"],
                topImprovementTags: ["⌨️ Thao tác / Cú pháp còn chậm", "👀 Mất tập trung"],
                homeworkSummary: { completionRatePct: 100, avgScore100: 90 } as any,
              } as any,
            } as any,
          },
        ]
      );
    } finally {
      globalThis.fetch = origFetchBatch;
    }
    const cpRosterSlice = capturedCpPrompt.slice(
      capturedCpPrompt.indexOf(rosterStartMarker) + rosterStartMarker.length,
      capturedCpPrompt.indexOf(rosterEndMarker)
    );
    assert.equal(
      cpRosterSlice.includes("Thao tác / Cú pháp còn chậm"),
      false,
      "[QT-05] Checkpoint topImprovementTags cũng không được truyền nguyên văn nhãn nút Quick Tag"
    );
    assert.ok(
      cpRosterSlice.includes("triển khai câu lệnh"),
      "[QT-05] Checkpoint topImprovementTags phải chuyển sang ý nghĩa sư phạm"
    );
    console.log("  -> PASS QT-05.");

    // =========================================================================
    // [QT-06] Post-processing: stripVerbatimQuickTagLabelsFromImprovements & Q04 Strictness
    // =========================================================================
    console.log("\n[QT-06] Kiểm tra hậu xử lý dọn nhãn Quick Tag bị AI viết nhầm & giữ chặt Q04...");
    const headingCleanCases: Array<[string, string]> = [
      [
        "**Thao tác / Cú pháp còn chậm**: Khi triển khai switch - case, con gõ lệnh còn chậm.",
        "Khi triển khai switch - case, con gõ lệnh còn chậm.",
      ],
      [
        "**Tiếp thu chậm:** con cần thêm thời gian đọc kỹ yêu cầu đề bài.",
        "Con cần thêm thời gian đọc kỹ yêu cầu đề bài.",
      ],
      [
        "**Mất tập trung** — đôi lúc con còn nhìn ra ngoài khi thầy hướng dẫn.",
        "Đôi lúc con còn nhìn ra ngoài khi thầy hướng dẫn.",
      ],
      [
        "🔩 **Lắp ráp cần hỗ trợ**: khi gắn trục bánh răng, con cần thầy gợi ý từng bước.",
        "Khi gắn trục bánh răng, con cần thầy gợi ý từng bước.",
      ],
      [
        "🧩 **Lập trình cần hỗ trợ** - con cần luyện thêm cách nối khối lệnh động cơ.",
        "Con cần luyện thêm cách nối khối lệnh động cơ.",
      ],
      [
        "👀 **Cần nhắc tập trung**: đôi khi con còn mải thử linh kiện riêng.",
        "Đôi khi con còn mải thử linh kiện riêng.",
      ],
      [
        "Con còn gặp khó khăn do **Thao tác / Cú pháp còn chậm** khi viết lệnh vòng lặp.",
        "Con còn gặp khó khăn do thao tác và cú pháp còn chậm khi viết lệnh vòng lặp.",
      ],
    ];
    for (const [input, expected] of headingCleanCases) {
      const actual = stripVerbatimQuickTagLabelsFromImprovements(input);
      assert.equal(actual, expected, `[QT-06] Dọn nhãn thất bại cho: ${input}`);
    }

    // Natural prose mentioning lowercase "mất tập trung" MUST NOT be mangled!
    const naturalVietnameseProse =
      "Trong lúc chuyển sang phần bài tập mở rộng, đôi khi con hơi mất tập trung nên bỏ sót dấu chấm phẩy cuối dòng lệnh.";
    assert.equal(
      stripVerbatimQuickTagLabelsFromImprovements(naturalVietnameseProse),
      naturalVietnameseProse,
      "[QT-06] Văn xuôi tự nhiên có từ 'mất tập trung' viết thường phải được giữ nguyên"
    );

    // Bare Quick Tag only -> fallback cleanly to pedagogical hint prose (never empty!)
    const tagOnlyExtracted = extractRecordedIssuesForPrompt(
      "",
      ["⌨️ Thao tác / Cú pháp còn chậm"],
      "PRESENT"
    );
    const bareTagNormalized = normalizeCandidImprovementsWithPlusBullets(
      "  + **Thao tác / Cú pháp còn chậm**.",
      tagOnlyExtracted
    );
    assert.ok(bareTagNormalized.length > 25, "[QT-06] Fallback từ thẻ trần không được rỗng");
    assert.equal(/Thao tác\s*\/\s*Cú pháp còn chậm/i.test(bareTagNormalized), false);
    assert.equal(/^\s*\+\s+/m.test(bareTagNormalized), false);

    // Q04 strictness: constructive-tag-only student MUST STILL strip hallucinated classroom `+ ` violations!
    const hallucinatedDisciplineOut = normalizeCandidImprovementsWithPlusBullets(
      [
        "Để con học tập hiệu quả hơn, thầy trao đổi thẳng thắn:",
        "  + **Đi học muộn** nên vào lớp trễ.",
        "  + **Mất tập trung (1 lần)** trong giờ học.",
        "  + **Thao tác / Cú pháp còn chậm**: Khi viết vòng lặp while, con nên luyện gõ đều tay hơn.",
      ].join("\n"),
      tagOnlyExtracted
    );
    assert.equal(hallucinatedDisciplineOut.includes("Đi học muộn"), false, "[QT-06/Q04] Phải xóa lỗi Đi học muộn bịa");
    assert.equal(hallucinatedDisciplineOut.includes("(1 lần)"), false, "[QT-06/Q04] Phải xóa lỗi đếm (1 lần) bịa");
    assert.equal(/^\s*\+\s+/m.test(hallucinatedDisciplineOut), false, "[QT-06/Q04] Không được còn dòng +");
    assert.equal(
      hallucinatedDisciplineOut,
      "Khi viết vòng lặp while, con nên luyện gõ đều tay hơn.",
      "[QT-06] Giữ đúng phần giải thích tự nhiên sau khi dọn hết lỗi bịa và nhãn thẻ"
    );
    console.log("  -> PASS QT-06.");

    // =========================================================================
    // [QT-07] QC Guard Alignment & Quick-Fix Preview on Legacy Drafts
    // =========================================================================
    console.log("\n[QT-07] Kiểm tra comment-qc-guard.ts & generateQuickFixProposal với bản nháp cũ...");
    const legacyTagLine = extractPlusIssueLines(
      "  + **Thao tác / Cú pháp còn chậm**: Tốc độ gõ mạch Đićn còn chậm."
    )[0];
    assert.equal(isLegacyVerbatimQuickTagPlusLine(legacyTagLine), true);

    const countedDisciplineLine = extractPlusIssueLines(
      "  + **Mất tập trung khi nghe giảng (1 lần)** khi thầy hướng dẫn."
    )[0];
    assert.equal(isLegacyVerbatimQuickTagPlusLine(countedDisciplineLine), false);

    const legacyOriginalDraft = [
      "- **Điểm mạnh của học viên:** Con hiểu tốt nguyên lý mạch Đićn cơ bản và hoàn thành phần nối dây.",
      "",
      "- **Điểm cần cải thiện:** Thầy trao đổi một số điểm con cần khắc phục:",
      "  + **Thao tác / Cú pháp còn chậm**: Khi triển khai cấu trúc điều kiện, con gõ lệnh còn chậm.",
      "",
      "- **Lời khuyên:** Ba mẹ nhắc con **luyện tập thêm các bài rẽ nhánh** tại nhà.",
    ].join("\n");

    const cleanedProseProposal = [
      "- **Điểm mạnh của học viên:** Con hiểu tốt nguyên lý mạch Điện cơ bản và hoàn thành phần nối dây.",
      "",
      "- **Điểm cần cải thiện:** Khi triển khai cấu trúc điều kiện, con đã nắm ý tưởng nhưng thao tác gõ lệnh còn hơi chậm, cần luyện thêm cho quen tay.",
      "",
      "- **Lời khuyên:** Ba mẹ nhắc con **luyện tập thêm các bài rẽ nhánh** tại nhà.",
    ].join("\n");

    const legacyCleanupValid = validateAiQuickFixProposal({
      originalText: legacyOriginalDraft,
      proposedText: cleanedProseProposal,
      lockedIssues: [],
      targetFullName: "Nguyễn Minh Khôi",
    });
    assert.equal(
      legacyCleanupValid.valid,
      true,
      `[QT-07] Quick Fix dọn dòng cũ '+ **Thao tác / Cú pháp còn chậm**:' sang văn xuôi phải HỢP LỆ (lý do lỗi nếu có: ${legacyCleanupValid.reasons.join("; ")})`
    );

    // Mixed legacy draft: cleaning Quick Tag line is ALLOWED, but dropping/altering real classroom violation MUST STILL FAIL!
    const mixedLegacyDraft = [
      "- **Điểm mạnh của học viên:** Con hoàn thành mạch Đićn đúng hướng dẫn.",
      "",
      "- **Điểm cần cải thiện:** Thầy trao đổi thẳng thắn:",
      "  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
      "  + **Thao tác / Cú pháp còn chậm**: Con viết câu lệnh điều kiện còn hơi chậm.",
      "",
      "- **Lời khuyên:** Ba mẹ nhắc con **giữ trật tự và luyện thêm tốc độ viết code**.",
    ].join("\n");

    const mixedCleanupOk = validateAiQuickFixProposal({
      originalText: mixedLegacyDraft,
      proposedText: [
        "- **Điểm mạnh của học viên:** Con hoàn thành mạch Điện đúng hướng dẫn.",
        "",
        "- **Điểm cần cải thiện:** Khi viết câu lệnh điều kiện, con nên luyện thêm tốc độ gõ cho quen tay. Bên cạnh đó, thầy trao đổi thẳng thắn:",
        "  + **Nói chuyện riêng (2 lần)** làm gián đoạn nhịp học.",
        "",
        "- **Lời khuyên:** Ba mẹ nhắc con **giữ trật tự và luyện thêm tốc độ viết code**.",
      ].join("\n"),
      lockedIssues: ["Nói chuyện riêng (2 lần)"],
    });
    assert.equal(mixedCleanupOk.valid, true, "[QT-07] Giữ Nói chuyện riêng (2 lần) + dọn Quick Tag phải hợp lệ");

    const mixedDroppedRealViolation = validateAiQuickFixProposal({
      originalText: mixedLegacyDraft,
      proposedText: cleanedProseProposal,
      lockedIssues: ["Nói chuyện riêng (2 lần)"],
    });
    assert.equal(mixedDroppedRealViolation.valid, false, "[QT-07] Làm mất lỗi thật Nói chuyện riêng phải BỊ TỪ CHỐI");
    assert.ok(mixedDroppedRealViolation.codes.includes("DROPPED_ISSUE_BULLET"));

    // Inventing `+ **Thao tác / Cú pháp còn chậm**: ...` on a spotless draft MUST STILL BE REJECTED!
    const spotlessDraft = [
      "- **Điểm mạnh của học viên:** Con hoàn thành mạch Đićn nhanh và chính xác.",
      "",
      "- **Điểm cần cải thiện:** Con có thể thử thêm các bài mở rộng nâng cao.",
      "",
      "- **Lời khuyên:** Ba mẹ khuyến khích con tiếp tục phát huy phong độ học tập.",
    ].join("\n");
    const inventedTagBulletReject = validateAiQuickFixProposal({
      originalText: spotlessDraft,
      proposedText: [
        "- **Điểm mạnh của học viên:** Con hoàn thành mạch Điện nhanh và chính xác.",
        "",
        "- **Điểm cần cải thiện:** Thầy lưu ý thêm:",
        "  + **Thao tác / Cú pháp còn chậm**: Con cần gõ nhanh hơn.",
        "",
        "- **Lời khuyên:** Ba mẹ khuyến khích con tiếp tục phát huy phong độ học tập.",
      ].join("\n"),
      lockedIssues: [],
    });
    assert.equal(inventedTagBulletReject.valid, false, "[QT-07] Tự bịa '+ **Thao tác / Cú pháp còn chậm**' phải BỊ TỪ CHỐI");
    assert.ok(inventedTagBulletReject.codes.includes("INVENTED_ISSUE_BULLET"));

    // End-to-end `CommentGenerator.generateQuickFixProposal` on legacy draft: verifies prompt + 0 SQLite write!
    sessionFeedbackRepo.upsert({
      classId,
      sessionId,
      studentId: "STU_QT1",
      attendanceStatus: "PRESENT",
      quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt", "⌨️ Thao tác / Cú pháp còn chậm"]),
      teacherNote: "",
      strengths: "ORIG_S",
      improvements: "ORIG_I",
      actionPlan: "ORIG_A",
      finalText: legacyOriginalDraft,
      status: "DRAFT",
      versionMetaJson: JSON.stringify({ rowVer: 1, fields: {} }),
    });
    const dbBeforeQf = JSON.stringify(sessionFeedbackRepo.findOne(classId, sessionId, "STU_QT1"));

    let capturedQuickFixPrompt = "";
    globalThis.fetch = (async (_input: any, init?: any) => {
      const bodyParsed = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
      capturedQuickFixPrompt = bodyParsed?.contents?.[0]?.parts?.[0]?.text || "";
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      strengths:
                        "Con hiểu tốt nguyên lý mạch Điện cơ bản và hoàn thành phần nối dây.",
                      improvements:
                        "Khi triển khai cấu trúc điều kiện, con đã nắm ý tưởng nhưng thao tác gõ lệnh còn hơi chậm, cần luyện thêm cho quen tay.",
                      actionPlan: "Ba mẹ nhắc con **luyện tập thêm các bài rẽ nhánh** tại nhà.",
                      formattedFullComment: cleanedProseProposal,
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
      const qfRes = await CommentGenerator.generateQuickFixProposal({
        classId,
        classCode: classId,
        sessionId,
        sessionNumber: 4,
        topic: "Cấu trúc điều kiện switch - case",
        student: {
          studentId: "STU_QT1",
          fullName: "Nguyễn Minh Khôi",
          isActive: true,
          attendanceStatus: "PRESENT",
          quickTags: ["✅ Tiếp thu tốt", "⌨️ Thao tác / Cú pháp còn chậm"],
          teacherNote: "",
          currentCommentText: legacyOriginalDraft,
          expectedRowVer: 1,
        },
        allClassStudentNames: ["Nguyễn Minh Khôi", "Trần Gia Hân"],
      });
      assert.equal(
        qfRes.success,
        true,
        `[QT-07] Quick Fix preview dọn bản nháp cũ phải thành công (rejected: ${qfRes.rejectedReason})`
      );
      assert.ok(
        capturedQuickFixPrompt.includes("KHÔNG DÁN NGUYÊN VĂN TÊN QUICK TAG") &&
          capturedQuickFixPrompt.includes('"lockedIssues": []') &&
          capturedQuickFixPrompt.includes("improvementFocusHints"),
        "[QT-07] Quick-fix prompt phải có luật cấm dán nguyên văn Quick Tag và lockedIssues=[]"
      );
      assert.equal(capturedQuickFixPrompt.includes("Nguyễn Minh Khôi"), false);
      assert.equal(capturedQuickFixPrompt.includes("Trần Gia Hân"), false);
    } finally {
      globalThis.fetch = origFetchBatch;
    }

    const dbAfterQf = JSON.stringify(sessionFeedbackRepo.findOne(classId, sessionId, "STU_QT1"));
    assert.equal(dbAfterQf, dbBeforeQf, "[QT-07] generateQuickFixProposal tuyệt đối không ghi SQLite!");
    console.log("  -> PASS QT-07.");

    // =========================================================================
    // [QT-08 / Probe A3-E2E] Explicit Uncounted Classroom Note `+ Mất tập trung: ...` Lock
    // =========================================================================
    console.log("\n[QT-08 / Probe A3-E2E] Kiểm tra khóa chặt ghi chú thực tế '+ Mất tập trung: ...' khi AI Quick Fix...");

    // 1. Narrowed `isLegacyVerbatimQuickTagPlusLine` behavior
    assert.equal(
      isLegacyVerbatimQuickTagPlusLine(
        extractPlusIssueLines("  + **Mất tập trung**: hay quay ngang nhìn bạn trong giờ.")[0]
      ),
      false,
      "[A3-E2E] Ghi chú thực tế '+ **Mất tập trung**: hay quay ngang nhìn bạn trong giờ' KHÔNG được coi là legacy Quick Tag"
    );
    assert.equal(
      isLegacyVerbatimQuickTagPlusLine(
        extractPlusIssueLines("  + **👀 Mất tập trung**: con cần tập trung hơn.")[0]
      ),
      true,
      "[A3-E2E] Thẻ cũ có emoji '👀 Mất tập trung' vẫn dọn được khi không đếm lần"
    );
    assert.equal(
      isLegacyVerbatimQuickTagPlusLine(
        extractPlusIssueLines(
          "  + **Mất tập trung** ảnh hưởng trực tiếp đến tiến độ học tập trên lớp."
        )[0]
      ),
      true,
      "[A3-E2E] Dòng tự động chèn cũ 'Mất tập trung ảnh hưởng trực tiếp đến tiến độ học tập' vẫn dọn được khi không nằm trong lockedIssues"
    );
    assert.equal(
      isLegacyVerbatimQuickTagPlusLine(
        extractPlusIssueLines(
          "  + **Mất tập trung**: con đôi lúc còn phân tâm khi nghe giảng."
        )[0]
      ),
      true,
      "[A3-E2E] Cụm hint cũ 'Mất tập trung: con đôi lúc còn phân tâm' vẫn dọn được khi không nằm trong lockedIssues"
    );
    assert.equal(
      isLegacyVerbatimQuickTagPlusLine(extractPlusIssueLines("  + **Mất tập trung**.")[0]),
      true,
      "[A3-E2E] Nhãn trần 'Mất tập trung.' không có mô tả riêng vẫn dọn được khi không nằm trong lockedIssues"
    );

    const a3OriginalDraft = [
      "- **Điểm mạnh của học viên:** Con hiểu tốt nguyên lý mạch Đićn và hoàn thành bài thực hành cơ bản.",
      "",
      "- **Điểm cần cải thiện:** Để con học tập hiệu quả hơn, thầy xin trao đổi thẳng thắn:",
      "  + **Đi học muộn** nên vào lớp trễ nhịp khởi động.",
      "  + **Mất tập trung**: hay quay ngang nhìn bạn trong giờ.",
      "",
      "- **Lời khuyên:** Nhờ ba mẹ nhắc con **đi học đúng giờ** và **tập trung theo dõi bài giảng**.",
    ].join("\n");

    const a3DroppedDistractionProposal = [
      "- **Điểm mạnh của học viên:** Con hiểu tốt nguyên lý mạch Điện và hoàn thành bài thực hành cơ bản.",
      "",
      "- **Điểm cần cải thiện:** Để con học tập hiệu quả hơn, thầy xin trao đổi thẳng thắn:",
      "  + **Đi học muộn** nên vào lớp trễ nhịp khởi động.",
      "",
      "- **Lời khuyên:** Nhờ ba mẹ nhắc con **đi học đúng giờ** và **tập trung theo dõi bài giảng**.",
    ].join("\n");

    const a3KeptBothProposal = [
      "- **Điểm mạnh của học viên:** Con hiểu tốt nguyên lý mạch Điện và hoàn thành bài thực hành cơ bản.",
      "",
      "- **Điểm cần cải thiện:** Để con học tập hiệu quả hơn, thầy xin trao đổi thẳng thắn:",
      "  + **Đi học muộn** nên vào lớp trễ nhịp khởi động.",
      "  + **Mất tập trung**: hay quay ngang nhìn bạn trong giờ.",
      "",
      "- **Lời khuyên:** Nhờ ba mẹ nhắc con **đi học đúng giờ** và **tập trung theo dõi bài giảng**.",
    ].join("\n");

    // 2. Direct standalone `validateAiQuickFixProposal` (even with `lockedIssues: []`) MUST reject dropping `+ **Mất tập trung**: ...`
    const a3DirectDropRes = validateAiQuickFixProposal({
      originalText: a3OriginalDraft,
      proposedText: a3DroppedDistractionProposal,
      lockedIssues: [],
      targetFullName: "Nguyễn Minh Khôi",
    });
    assert.equal(
      a3DirectDropRes.valid,
      false,
      "[A3-E2E] validateAiQuickFixProposal độc lập PHẢI từ chối khi làm mất '+ **Mất tập trung**: hay quay ngang...'"
    );
    assert.ok(
      a3DirectDropRes.codes.includes("DROPPED_ISSUE_BULLET"),
      `[A3-E2E] Mã từ chối phải chứa DROPPED_ISSUE_BULLET (thực tế: ${a3DirectDropRes.codes.join(", ")})`
    );

    const a3DirectKeepRes = validateAiQuickFixProposal({
      originalText: a3OriginalDraft,
      proposedText: a3KeptBothProposal,
      lockedIssues: [],
      targetFullName: "Nguyễn Minh Khôi",
    });
    assert.equal(
      a3DirectKeepRes.valid,
      true,
      `[A3-E2E] validateAiQuickFixProposal phải chấp nhận khi giữ đủ 2 lỗi (lý do nếu fail: ${a3DirectKeepRes.reasons.join("; ")})`
    );

    // 3. E2E `CommentGenerator.generateQuickFixProposal` (Probe A3-E2E + union guard on legacy auto-injected line)
    const a3TeacherNote = "Cần chấn chỉnh:\n+ Đi học muộn\n+ Mất tập trung: hay quay ngang nhìn bạn trong giờ";
    sessionFeedbackRepo.upsert({
      classId,
      sessionId,
      studentId: "STU_QT1",
      attendanceStatus: "LATE",
      quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
      teacherNote: a3TeacherNote,
      strengths: "ORIG_S",
      improvements: "ORIG_I",
      actionPlan: "ORIG_A",
      finalText: a3OriginalDraft,
      status: "DRAFT",
      versionMetaJson: JSON.stringify({ rowVer: 2, fields: {} }),
    });
    const dbBeforeA3 = JSON.stringify(sessionFeedbackRepo.findOne(classId, sessionId, "STU_QT1"));

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      strengths:
                        "Con hiểu tốt nguyên lý mạch Điện và hoàn thành bài thực hành cơ bản.",
                      improvements:
                        "Để con học tập hiệu quả hơn, thầy xin trao đổi thẳng thắn:\n  + **Đi học muộn** nên vào lớp trễ nhịp khởi động.",
                      actionPlan:
                        "Nhờ ba mẹ nhắc con **đi học đúng giờ** và **tập trung theo dõi bài giảng**.",
                      formattedFullComment: a3DroppedDistractionProposal,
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
      const a3E2eDropRes = await CommentGenerator.generateQuickFixProposal({
        classId,
        classCode: classId,
        sessionId,
        sessionNumber: 4,
        topic: "Cấu trúc điều kiện switch - case",
        student: {
          studentId: "STU_QT1",
          fullName: "Nguyễn Minh Khôi",
          isActive: true,
          attendanceStatus: "LATE",
          quickTags: ["✅ Tiếp thu tốt"],
          teacherNote: a3TeacherNote,
          currentCommentText: a3OriginalDraft,
          expectedRowVer: 2,
        },
        allClassStudentNames: ["Nguyễn Minh Khôi", "Trần Gia Hân"],
      });
      assert.equal(a3E2eDropRes.success, false, "[A3-E2E] Quick Fix làm mất '+ **Mất tập trung**' PHẢI thất bại");
      assert.equal(a3E2eDropRes.rejected, true, "[A3-E2E] Quick Fix làm mất '+ **Mất tập trung**' PHẢI bị từ chối");
      assert.ok(
        a3E2eDropRes.rejectedCodes?.includes("DROPPED_ISSUE_BULLET"),
        `[A3-E2E] Phải trả mã DROPPED_ISSUE_BULLET (thực tế: ${JSON.stringify(a3E2eDropRes.rejectedCodes)})`
      );

      // Even if the old draft had legacy auto-injected wording alongside `+ **Đi học muộn**`,
      // unioning `extractedFromNote.recordedIssues` MUST STILL lock `+ Mất tập trung: ...` from `teacherNote`!
      const a3LegacyWordingDraft = a3OriginalDraft.replace(
        "  + **Mất tập trung**: hay quay ngang nhìn bạn trong giờ.",
        "  + **Mất tập trung** ảnh hưởng trực tiếp đến tiến độ học tập trên lớp."
      );
      const a3UnionLockRes = await CommentGenerator.generateQuickFixProposal({
        classId,
        classCode: classId,
        sessionId,
        sessionNumber: 4,
        topic: "Cấu trúc điều kiện switch - case",
        student: {
          studentId: "STU_QT1",
          fullName: "Nguyễn Minh Khôi",
          isActive: true,
          attendanceStatus: "LATE",
          quickTags: ["✅ Tiếp thu tốt"],
          teacherNote: a3TeacherNote,
          currentCommentText: a3LegacyWordingDraft,
          expectedRowVer: 2,
        },
        allClassStudentNames: ["Nguyễn Minh Khôi", "Trần Gia Hân"],
      });
      assert.equal(a3UnionLockRes.success, false, "[A3-E2E/Union] Union với teacherNote phải khóa kể cả khi draft dùng mẫu cũ");
      assert.equal(a3UnionLockRes.rejected, true);
      assert.ok(a3UnionLockRes.rejectedCodes?.includes("DROPPED_ISSUE_BULLET"));
    } finally {
      globalThis.fetch = origFetchBatch;
    }

    // Valid E2E proposal keeping BOTH issues must succeed!
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      strengths:
                        "Con hiểu tốt nguyên lý mạch Điện và hoàn thành bài thực hành cơ bản.",
                      improvements:
                        "Để con học tập hiệu quả hơn, thầy xin trao đổi thẳng thắn:\n  + **Đi học muộn** nên vào lớp trễ nhịp khởi động.\n  + **Mất tập trung**: hay quay ngang nhìn bạn trong giờ.",
                      actionPlan:
                        "Nhờ ba mẹ nhắc con **đi học đúng giờ** và **tập trung theo dõi bài giảng**.",
                      formattedFullComment: a3KeptBothProposal,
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
      const a3E2eKeepRes = await CommentGenerator.generateQuickFixProposal({
        classId,
        classCode: classId,
        sessionId,
        sessionNumber: 4,
        topic: "Cấu trúc điều kiện switch - case",
        student: {
          studentId: "STU_QT1",
          fullName: "Nguyễn Minh Khôi",
          isActive: true,
          attendanceStatus: "LATE",
          quickTags: ["✅ Tiếp thu tốt"],
          teacherNote: a3TeacherNote,
          currentCommentText: a3OriginalDraft,
          expectedRowVer: 2,
        },
        allClassStudentNames: ["Nguyễn Minh Khôi", "Trần Gia Hân"],
      });
      assert.equal(
        a3E2eKeepRes.success,
        true,
        `[A3-E2E] Quick Fix giữ đủ 2 lỗi và sửa Đićn->Điện phải thành công (rejected: ${a3E2eKeepRes.rejectedReason})`
      );
      assert.equal(a3E2eKeepRes.rejected, false);
      assert.ok(a3E2eKeepRes.proposal?.formattedFullComment.includes("Mất tập trung"));
      assert.ok(a3E2eKeepRes.proposal?.formattedFullComment.includes("Đi học muộn"));
    } finally {
      globalThis.fetch = origFetchBatch;
    }

    const dbAfterA3 = JSON.stringify(sessionFeedbackRepo.findOne(classId, sessionId, "STU_QT1"));
    assert.equal(dbAfterA3, dbBeforeA3, "[A3-E2E] generateQuickFixProposal tuyệt đối không ghi SQLite!");
    console.log("  -> PASS QT-08 / Probe A3-E2E.");

    console.log("\n✅ TẤT CẢ KIỂM THỬ v3.9.43 AI QUICK TAGS [QT-01..QT-08 / A3-E2E] ĐỀU PASS 100%!");
  } finally {
    closeDb();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error("❌ KIỂM THỬ v3.9.43 AI QUICK TAGS THẤT BẠI:", err);
  process.exit(1);
});
