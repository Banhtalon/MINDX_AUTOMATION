/**
 * REGRESSION TEST: Read-after-Write HTML Inline-Tag, Entity & Plain-Text Normalization
 *
 * Bao phủ đầy đủ lỗi thực tế VT-JSA16 Buổi 1 (từ v3.9.2) và toàn bộ ca kiểm định F01..F04:
 * - Thẻ định dạng nội tuyến (`<strong>`, `<span>`, `<em>`, `<b>`, `<i>`, `<u>`, `<a>`, `<code>`, `<kbd>`, `<abbr>`, ...)
 *   strip về `""` (không sinh khoảng trắng thừa trước `:`, `,`, `.`).
 * - Thuộc tính chứa `>` trong nháy (`title="a > b"`), `<br class="x">`, zero-width `\u200b` / `\ufeff`, thẻ hoa/nhiều dòng.
 * - Giải mã HTML entity 1 lượt duy nhất (không double-decode `&amp;lt;`), chặn surrogate/out-of-range không văng `RangeError`.
 * - [F01] `renderStudentLetterHtml` + `uploadSession14EvalViaApi` không nhân đôi thư & đối chiếu VERIFIED với code Web (`<div>`, `<section>`, `a < b && c > d`, `&lt;br&gt;`).
 * - [F01] `uploadSessionCommentsViaApi` (`syncSlotMeta: true`) không ghi thừa Summary/Homework khi đã khớp.
 * - [F02] `normalizeLmsCommentHtmlForCompare` dùng chung cho `save-comments.ts` không văng `RangeError` và không sót `<p class="...">` / `<code>`.
 * - [F03] `stripLmsHtmlToDisplayLines` & `ClassSyncer.syncLmsSlotCompletionToSqlite` tự phục hồi `FAILED` -> `VERIFIED` với `&#x27;`, `&#34;`, `&amp;lt;div&amp;gt;`.
 * - Negative security: Read-after-Write VẪN chặn 100% khi LMS cắt/sai dù chỉ 1 ký tự.
 *
 * Chạy 100% cô lập trong `os.tmpdir()` — KHÔNG chạm `data/` thật.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const REAL_DATA_FILES = [
  path.resolve(process.cwd(), "data", "mindx_bot.db"),
  path.resolve(process.cwd(), "data", "running_classes.json"),
  path.resolve(process.cwd(), "data", "config", "lms_class_ids.json"),
  path.resolve(process.cwd(), "data", "config", "courses_syllabus.json"),
  path.resolve(process.cwd(), "data", "config", "quick_tags.json"),
];

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function makeFakeJwt(email: string): string {
  const h = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
  const p = Buffer.from(
    JSON.stringify({
      email,
      exp: Math.floor(Date.now() / 1000) + 7200,
      user_id: "uid_html_compare_test",
    })
  ).toString("base64url");
  return `${h}.${p}.${crypto.randomBytes(8).toString("base64url")}`;
}

async function main() {
  const baselineHashes = REAL_DATA_FILES.map((fp) => ({
    path: fp,
    sha256: sha256File(fp),
  }));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-raw-html-cmp-"));
  const tmpConfigDir = path.join(tmpRoot, "config");
  const tmpTokenDir = path.join(tmpRoot, "tokens");
  const tmpRoleStateDir = path.join(tmpRoot, "role-state");
  const tmpDbPath = path.join(tmpRoot, "mindx_raw_html_cmp.db");
  const tmpRunningClassesPath = path.join(tmpRoot, "running_classes.json");
  const tmpLmsClassIdsPath = path.join(tmpConfigDir, "lms_class_ids.json");
  fs.mkdirSync(tmpConfigDir, { recursive: true });
  fs.mkdirSync(tmpTokenDir, { recursive: true });
  fs.mkdirSync(tmpRoleStateDir, { recursive: true });

  const realConfigDir = path.join(process.cwd(), "data", "config");
  for (const cfgFile of ["courses_syllabus.json", "quick_tags.json"]) {
    const srcPath = path.join(realConfigDir, cfgFile);
    if (fs.existsSync(srcPath)) {
      fs.copyFileSync(srcPath, path.join(tmpConfigDir, cfgFile));
    }
  }

  const teacherToken = makeFakeJwt("teacher.rawhtml@mindx.net.vn");
  fs.writeFileSync(
    path.join(tmpTokenDir, "lms_token_teacher.json"),
    JSON.stringify({
      role: "TEACHER",
      username: "teacher.rawhtml@mindx.net.vn",
      email: "teacher.rawhtml@mindx.net.vn",
      userId: "uid_teacher_rawhtml",
      firebaseApiKey: "AIzaDummyRawHtml",
      idToken: teacherToken,
      refreshToken: "refresh_rawhtml",
      expiresAtMs: Date.now() + 3600_000,
      updatedAt: new Date().toISOString(),
    }),
    "utf8"
  );

  (process.env as Record<string, string | undefined>).NODE_ENV = "test";
  process.env.MINDX_DB_PATH = tmpDbPath;
  process.env.MINDX_CONFIG_DIR = tmpConfigDir;
  process.env.MINDX_RUNNING_CLASSES_PATH = tmpRunningClassesPath;
  process.env.MINDX_LMS_CLASS_IDS_PATH = tmpLmsClassIdsPath;
  process.env.MINDX_ROLE_STATE_DIR = tmpRoleStateDir;
  process.env.MINDX_LMS_TOKEN_DIR = tmpTokenDir;
  process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
  process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
  process.env.MINDX_ALLOW_TEST_HOSTS = "1";
  process.env.MINDX_LMS_API_READ = "true";
  process.env.MINDX_LMS_API_WRITE = "true";

  const {
    calculateSha256,
    classSessionRepo,
    closeDb,
    extractCheckpointCoreSnapshotHash,
    getDb,
    session14EvalRepo,
    sessionFeedbackRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const {
    normalizeLmsCommentHtmlForCompare,
    normalizePlainTextForEval,
    normalizeRawPlainTextForEval,
    stripLmsHtmlToDisplayLines,
  } = await import("../src/lib/lms/html-text-normalizer");
  const {
    uploadSession14EvalViaApi,
    uploadSessionCommentsViaApi,
  } = await import("../src/lib/lms/lms-write-client");
  const { stripHtmlTagsToPlainText } = await import(
    "../src/lib/playwright/session14-eval-uploader"
  );
  const { ClassSyncer } = await import("../src/lib/playwright/sync-class");
  const {
    COMPETENCY_AREA_SPECS,
    calculateCompetencyAverageForClassPure,
  } = await import("../src/lib/checkpoint/competency-specs");

  let server: http.Server | null = null;

  try {
    // -------------------------------------------------------------------------
    // PART 1: Unit assertions (VT-JSA16 + F02 + F03 + F04 edge cases)
    // -------------------------------------------------------------------------
    const jsaPatterns: Array<{ name: string; html: string; expected: string }> = [
      {
        name: "VT-JSA16 colon after </strong> (+ Mất tập trung:)",
        html: "<p>+ <strong>Mất tập trung</strong>: Con bị phân tâm trong giờ nghe giảng.</p>",
        expected: "+ Mất tập trung: Con bị phân tâm trong giờ nghe giảng.",
      },
      {
        name: "VT-JSA16 colon after </strong> (+ Thao tác / Cú pháp còn chậm:)",
        html: "<p>+ <strong>Thao tác / Cú pháp còn chậm</strong>: Tốc độ gõ lệnh chưa theo kịp.</p>",
        expected: "+ Thao tác / Cú pháp còn chậm: Tốc độ gõ lệnh chưa theo kịp.",
      },
      {
        name: "VT-JSA16 comma immediately after </strong> (Grid Placement.,)",
        html: "<p>Với phần <strong>Grid Placement.</strong>, con thể hiện khả năng nắm bắt tốt.</p>",
        expected: "Với phần Grid Placement., con thể hiện khả năng nắm bắt tốt.",
      },
      {
        name: "VT-JSA16 period immediately after </strong> (display Grid..)",
        html: "<p>Con vận dụng phần <strong>display Grid.</strong>.</p><p>- <strong>Điểm cần cải thiện:</strong> Cần tập trung hơn.</p>",
        expected: "Con vận dụng phần display Grid.. - Điểm cần cải thiện: Cần tập trung hơn.",
      },
      {
        name: "All inline tags (incl. kbd/abbr/var/cite/time/label) touching punctuation",
        html: '<p>(<b>A</b>), <em class="x">B</em>; <i>C</i>: <u>D</u>! <s>E</s>? <strike>F</strike>. <span style="color:rgb(0,0,0)">G</span>: <a href="https://mindx.edu.vn">H</a>, <code>&lt;div&gt;</code>. <font color="black">I</font>: <kbd>Ctrl</kbd>+<abbr title="HyperText">HTML</abbr>; <var>x</var>=<time>10h</time>.</p>',
        expected: "(A), B; C: D! E? F. G: H, <div>. I: Ctrl+HTML; x=10h.",
      },
      {
        name: "F04: Quoted '>' inside attribute, <br class='x'>, uppercase/multiline tags, zero-width \\u200b/\\ufeff",
        html: '<P class="ql-align-left"><A title="a > b">Grid</A>:\u200b <STRONG\nclass="b">OK</STRONG>.<br class="ql-break"/>\ufeff<SPAN data-expr="x > 0">Done</SPAN>!</P>',
        expected: "Grid: OK. Done!",
      },
      {
        name: "Block tags preserve word/line separation",
        html: '<div class="ql-editor"><p class="ql-align-justify">Dòng 1</p><ul><li><strong>Mục 1</strong>: Ý A</li><li><strong>Mục 2</strong>: Ý B</li></ul><p>Dòng 3<br/>Dòng 4</p></div>',
        expected: "Dòng 1 Mục 1: Ý A Mục 2: Ý B Dòng 3 Dòng 4",
      },
      {
        name: "Single-pass HTML entity decoding (no double-decode &amp;lt;)",
        html: "<p>Biểu diễn &amp;lt;div&amp;gt; và a &lt; b &amp;&amp; c &gt; d, &apos;ok&apos; &#39;ok2&#39; &#x27;ok3&#x27; &quot;q&quot; &#34;q2&#34; &nbsp; &#160; &#xa0; &#10; &#273;&#x1ebf;</p>",
        expected: `Biểu diễn &lt;div&gt; và a < b && c > d, 'ok' 'ok2' 'ok3' "q" "q2" đế`,
      },
      {
        name: "F02: Invalid/surrogate/out-of-range numeric entities do not throw RangeError",
        html: '<p class="ql-align-justify">Safe <code>&#55296;</code> &#99999999; &#0; &amp;lt;b&amp;gt; end</p>',
        expected: "Safe &#55296; &#99999999; &#0; &lt;b&gt; end",
      },
    ];

    for (const tc of jsaPatterns) {
      const actualEval = normalizePlainTextForEval(tc.html);
      assert.equal(actualEval, tc.expected, `[normalizePlainTextForEval] FAILED: ${tc.name}`);

      const actualS14 = stripHtmlTagsToPlainText(tc.html)
        .normalize("NFC")
        .replace(/\*\*([^*\n]+)\*\*/g, "$1")
        .replace(/\s+/g, " ")
        .trim();
      assert.equal(actualS14, tc.expected, `[stripHtmlTagsToPlainText] FAILED: ${tc.name}`);
    }

    // F01: normalizeRawPlainTextForEval MUST preserve literal tags & entities
    assert.equal(
      normalizeRawPlainTextForEval("Con dùng <div>, <section>, a < b && c > d và &lt;br&gt; **OK**:\u200b tốt"),
      "Con dùng <div>, <section>, a < b && c > d và &lt;br&gt; OK: tốt"
    );
    // F02: normalizeLmsCommentHtmlForCompare strips leading `- Đánh giá chung:` & handles malformed entities
    assert.equal(
      normalizeLmsCommentHtmlForCompare(
        '<p class="ql-align-justify">- Đánh giá chung: Con dùng <code>&lt;div&gt;</code>: tốt &#99999999; &amp;lt;b&amp;gt;</p>'
      ),
      "Con dùng <div>: tốt &#99999999; &lt;b&gt;"
    );
    // F03: stripLmsHtmlToDisplayLines preserves single-newline paragraphs & single-pass entity decoding
    assert.equal(
      stripLmsHtmlToDisplayLines(
        '<p class="ql-align-left">- <strong>Điểm mạnh:</strong> Con dùng &#x27;CSS&#x27; &amp;lt;div&amp;gt; &#273;&#x1ebf;</p><p>- <strong>Lời khuyên:</strong> Tốt &#34;Grid&#34;</p>'
      ),
      `- Điểm mạnh: Con dùng 'CSS' &lt;div&gt; đế\n- Lời khuyên: Tốt "Grid"`
    );
    console.log(
      `[PASS] Part 1: ${jsaPatterns.length}/${jsaPatterns.length} unit cases + F01/F02/F03/F04 normalizer invariants`
    );

    // -------------------------------------------------------------------------
    // PART 2: Full E2E (B1 + syncSlotMeta idempotency + CP1 B5 + Session 14 Web code + ClassSyncer F03)
    // -------------------------------------------------------------------------
    const classId = "VT-JSA16";
    const lmsClassId = "699911112222333344445555";
    const sessionIdB1 = `${classId}_SESS_01`;
    const sessionIdB5 = `${classId}_SESS_05`;

    const students = [
      {
        id: "STU_THE_ANH",
        lmsId: "lms_stu_the_anh",
        attB1: "att_b1_the_anh",
        name: "Lê Xuân Thế Anh",
        commentB1: [
          "- **Điểm mạnh của học viên:** Trong buổi học về Hệ thống lưới trong thiết kế giao diện, với phần **Grid Placement.**, con thể hiện khả năng nắm bắt kiến thức rất tốt và làm bài đầy đủ.",
          "- **Điểm cần cải thiện:** Tuy nhiên, con vẫn còn một số vấn đề cần khắc phục ngay:",
          "  + **Thao tác / Cú pháp còn chậm**: Tốc độ gõ lệnh và sắp xếp cấu trúc của con chưa theo kịp nhịp chung.",
          "- **Lời khuyên:** Ba mẹ hãy đôn đốc con dành thêm thời gian luyện tập gõ phím và ôn lại cú pháp CSS Grid tại nhà.",
        ].join("\n"),
      },
      {
        id: "STU_HOANG_BACH",
        lmsId: "lms_stu_hoang_bach",
        attB1: "att_b1_hoang_bach",
        name: "Nguyễn Hoàng Bách",
        commentB1: [
          "- **Điểm mạnh của học viên:** Trong buổi học hôm nay, con nắm bắt tốt và vận dụng phần **Thực hành xây dựng dự án Mondrian-Style Painting.** vào bài làm.",
          "- **Điểm cần cải thiện:** Tuy nhiên, tinh thần kỷ luật chưa thực sự ổn định, thầy lưu ý con:",
          "  + **Mất tập trung**: Con bị phân tâm trong giờ nghe giảng và thực hành.",
          "- **Lời khuyên:** Gia đình nên nhắc nhở con giữ tập trung trong suốt buổi học để đạt kết quả cao hơn.",
        ].join("\n"),
      },
      {
        id: "STU_HUU_PHUOC",
        lmsId: "lms_stu_huu_phuoc",
        attB1: "att_b1_huu_phuoc",
        name: "Nguyễn Hữu Phước",
        commentB1: [
          "- **Điểm mạnh của học viên:** Với chủ đề Hệ thống lưới, con nắm vững kiến thức trọng tâm và hoàn thiện tốt phần **display Grid.**.",
          "- **Điểm cần cải thiện:** Con cần rèn thêm sự tập trung để không bỏ lỡ hướng dẫn.",
          "- **Lời khuyên:** Ba mẹ động viên con ôn tập thêm bài thực hành tại nhà.",
        ].join("\n"),
      },
      {
        id: "STU_LE_MINH",
        lmsId: "lms_stu_le_minh",
        attB1: "att_b1_le_minh",
        name: "Nguyễn Lê Minh",
        commentB1: [
          "- **Điểm mạnh của học viên:** Con hoàn thành tốt bài thực hành **Mondrian-Style Painting.**.",
          "- **Điểm cần cải thiện:** Con cần cẩn thận hơn khi viết thẻ `<div>` và kiểm tra điều kiện `a < b && c > d` trong 'CSS & HTML' (\"Grid\").",
          "- **Lời khuyên:** Ba mẹ khuyến khích con đọc kỹ yêu cầu trước khi nộp bài.",
        ].join("\n"),
      },
      {
        id: "STU_TRUNCATED_NEG",
        lmsId: "lms_stu_truncated_neg",
        attB1: "att_b1_truncated_neg",
        name: "Trần Kiểm Thử Lỗi",
        commentB1: [
          "- **Điểm mạnh của học viên:** Con nắm chắc phần **CSS Grid**: hoàn thành tốt các bài tập trên lớp.",
          "- **Điểm cần cải thiện:** Con cần tăng tốc độ thực hành và kiểm tra lại mã nguồn trước khi nộp.",
          "- **Lời khuyên:** Gia đình hỗ trợ con ôn lại các thuộc tính căn chỉnh lưới.",
        ].join("\n"),
      },
    ];

    for (const s of students) {
      studentRepo.upsert({
        studentId: s.id,
        classId,
        fullName: s.name,
        isActive: 1,
      });
    }

    classSessionRepo.upsert({
      sessionId: sessionIdB1,
      classId,
      className: classId,
      sessionNumber: 1,
      topic: "Thẻ <div> và <span>",
      date: "2026-11-29",
    });
    classSessionRepo.upsert({
      sessionId: sessionIdB5,
      classId,
      className: classId,
      sessionNumber: 5,
      topic: "Checkpoint 1",
      date: "2026-12-27",
    });

    for (const s of students) {
      sessionFeedbackRepo.upsert({
        classId,
        sessionId: sessionIdB1,
        studentId: s.id,
        attendanceStatus: "PRESENT",
        quickTagsJson: JSON.stringify(["Tiếp thu tốt"]),
        teacherNote: "",
        finalText: s.commentB1,
        contentHash: calculateSha256(s.commentB1),
        status: "APPROVED",
      });
    }

    // Seed Checkpoint Buổi 5 for STU_THE_ANH
    const cpComment = [
      "📊 **Kết quả Checkpoint 1:** Lý thuyết **4.5/5.0** | Thực hành **4.0/5.0** | Điểm năng lực **4.22/5.0**",
      "- **Điểm mạnh của học viên:** Con hoàn thành tốt bài kiểm tra với **Grid Layout.**, giữ vững phong độ suốt chặng 1.",
      "- **Điểm cần cải thiện:** Thầy lưu ý thêm:",
      "  + **Mất tập trung**: Đôi lúc con còn mất tập trung nhẹ ở cuối giờ.",
      "- **Lời khuyên:** Ba mẹ động viên con phát huy và tập trung hơn ở chặng tiếp theo.",
    ].join("\n");
    const cpScoresObj: Record<string, number> = {};
    for (let i = 0; i < COMPETENCY_AREA_SPECS.length; i++) {
      cpScoresObj[COMPETENCY_AREA_SPECS[i].key] = i % 3 === 0 ? 5 : 4;
    }
    const cpBase = {
      cpStage: 1 as const,
      isRobotics: false,
      theoryScore: 4.5,
      practiceScore: 4.0,
      competencyScores: cpScoresObj as any,
      competencyAverage: calculateCompetencyAverageForClassPure(cpScoresObj as any, classId),
    };
    const cpSnapHash = extractCheckpointCoreSnapshotHash(JSON.stringify(cpBase));
    sessionFeedbackRepo.upsert({
      classId,
      sessionId: sessionIdB5,
      studentId: "STU_THE_ANH",
      attendanceStatus: "PRESENT",
      quickTagsJson: JSON.stringify(["Tiếp thu tốt", "Mất tập trung"]),
      teacherNote: "",
      finalText: cpComment,
      contentHash: calculateSha256(cpComment),
      status: "APPROVED",
      checkpointDataJson: JSON.stringify({ ...cpBase, approvedSnapshotHash: cpSnapHash }),
    });

    // Seed Session 14 evaluation with literal Web code (`<div>`, `<section>`, `a < b && c > d`, `&lt;br&gt;`) [F01]
    const s14Comp = cpScoresObj as any;
    const s14Demo = {
      algorithm: 1.4,
      creativity: 0.9,
      communication: 0.5,
      problemSolving: 0.9,
      computerSkills: 0.9,
    };
    const s14Learned = [
      "- **Điểm Demo:** 4.6 điểm",
      "- **Điểm Năng lực:** 4.33 điểm",
      "Con làm chủ bố cục **CSS Grid**: biết tổ chức thẻ <div> và <section>, xử lý điều kiện a < b && c > d và hiển thị chuỗi &lt;br&gt; chính xác.",
    ].join("\n");
    const s14Suggestions =
      "Con cần rà soát kỹ thẻ <span> đóng/mở khi kết hợp **Flexbox**, và kiểm tra biểu thức x <= y trước khi nộp bài.";
    const s14Future =
      "Ba mẹ khuyến khích con tiếp tục thực hành dự án Web với **JavaScript ES6.** ở khóa kế tiếp.";
    session14EvalRepo.saveDraft({
      classId,
      studentId: "STU_THE_ANH",
      competencyScores: s14Comp,
      demoScores: s14Demo,
      learnedFromMindx: s14Learned,
      suggestionsFromMindx: s14Suggestions,
      futureDirection: s14Future,
    });
    const s14Appr = session14EvalRepo.approveDraft(classId, "STU_THE_ANH");
    assert.equal(s14Appr.success, true, `approveDraft failed: ${JSON.stringify(s14Appr)}`);

    // Mock GraphQL state
    const slot1Attendance: any[] = students.map((s) => ({
      _id: s.attB1,
      status: "ATTENDED",
      comment: "",
      student: { id: s.lmsId, fullName: s.name },
      commentByAreas: [
        {
          commentAreaId: "area_general_b1",
          type: "CONTENT",
          grade: 0,
          content: "",
        },
      ],
    }));

    const originalCheckpointArea = {
      commentAreaId: "area_cp_lt_th",
      type: "CHECKPOINT",
      grade: 0,
      content: "",
      checkpoint: {
        checkpointScore: 4.5,
        practiceScore: 4.0,
        checkpointQuestions: [
          { id: "q1", title: "Câu 1", result: true, score: 2.5 },
          { id: "q2", title: "Câu 2", result: true, score: 2.0 },
        ],
      },
    };
    const originalCompNoteArea = {
      commentAreaId: "area_comp_note_1",
      type: "CONTENT",
      grade: 0,
      content: "<p>Ghi chú năng lực gốc không được đụng vào</p>",
    };
    const slot5Attendance: any[] = [
      {
        _id: "att_b5_the_anh",
        status: "ATTENDED",
        comment: "",
        student: { id: "lms_stu_the_anh", fullName: "Lê Xuân Thế Anh" },
        commentByAreas: [
          structuredClone(originalCheckpointArea),
          structuredClone(originalCompNoteArea),
          {
            commentAreaId: "area_general_b5",
            type: "CONTENT",
            grade: 0,
            content: "",
          },
          ...COMPETENCY_AREA_SPECS.map((spec) => ({
            commentAreaId: spec.commentAreaId,
            type: "RATE",
            grade: 0,
            content: "",
          })),
        ],
      },
    ];

    const demoDetails = [
      { id: "demo_alg", title: "Tư duy thuật toán", maxScore: 1.5 },
      { id: "demo_cre", title: "Sáng tạo", maxScore: 1.0 },
      { id: "demo_com", title: "Giao tiếp", maxScore: 0.5 },
      { id: "demo_ps", title: "Giải quyết vấn đề", maxScore: 1.0 },
      { id: "demo_cs", title: "Kỹ năng máy tính", maxScore: 1.0 },
    ];
    const slot14Attendance: any[] = [
      {
        _id: "att_b14_the_anh",
        status: "ATTENDED",
        comment: "",
        student: { id: "lms_stu_the_anh", fullName: "Lê Xuân Thế Anh" },
        commentByAreas: [
          ...COMPETENCY_AREA_SPECS.map((spec) => ({
            commentAreaId: spec.commentAreaId,
            type: "RATE",
            grade: 0,
            content: "",
          })),
          {
            commentAreaId: "area_demo_b14",
            type: "DEMO",
            courseProcessDemoId: "demo_proc_b14",
            grade: 0,
            content: "",
            demoQuestions: demoDetails.map((d) => ({
              courseProcessDemoDetailId: d.id,
              title: d.title,
              score: 0,
              maxScore: d.maxScore,
            })),
          },
        ],
      },
    ];

    let storedStudentLetter: any = {
      id: "letter_s14_the_anh",
      studentId: "lms_stu_the_anh",
      classId: lmsClassId,
      status: "DRAFT",
      content:
        "<p>Chào @studentFullName,</p><h3>Đã học</h3>@learnedFromMindx<h3>Gợi ý</h3>@suggestionsFromMindx<h3>Định hướng</h3>@futureDirection",
      sourceContent:
        "<p>Chào @studentFullName,</p><h3>Đã học</h3>@learnedFromMindx<h3>Gợi ý</h3>@suggestionsFromMindx<h3>Định hướng</h3>@futureDirection",
      macros: [],
    };
    let slotMetaUpdateCalls = 0;

    const classDocState: any = {
      id: lmsClassId,
      name: classId,
      centre: { id: "centre_vt", name: "Vũng Tàu" },
      course: { id: "course_jsa", name: "JSA - Web Advance" },
      courseProcessId: "cp_proc_jsa",
      courseProcess: {
        id: "cp_proc_jsa",
        checkpointSessions: [
          {
            session: 5,
            evaluations: [
              {
                id: "eval_cp1",
                title: "Đánh giá năng lực CP1",
                commentAreas: [
                  { id: "area_general_b5", name: "Đánh giá chung", type: "CONTENT" },
                  { id: "area_comp_note_1", name: "Nhận xét năng lực chi tiết", type: "CONTENT" },
                  ...COMPETENCY_AREA_SPECS.map((spec) => ({
                    id: spec.commentAreaId,
                    name: spec.labelVi,
                    type: "RATE",
                  })),
                ],
              },
            ],
          },
        ],
        finalSession: {
          finalEvaluations: [
            {
              id: "eval_final_14",
              title: "Đánh giá cuối khóa",
              commentAreas: COMPETENCY_AREA_SPECS.map((spec) => ({
                id: spec.commentAreaId,
                name: spec.labelVi,
                type: "RATE",
              })),
            },
          ],
          demo: {
            id: "demo_proc_b14",
            details: demoDetails,
          },
        },
      },
      students: students.map((s) => ({
        activeInClass: true,
        student: { id: s.lmsId, fullName: s.name },
      })),
      slots: [
        {
          _id: "slot_id_1",
          index: 0,
          // Already matching BÀI 1 summary (topic + keyKnowledge) & homework containing literal Web code [F01]
          summary:
            "<p>BÀI 1: THẺ &lt;DIV&gt; VÀ &lt;SPAN&gt;</p><p>Nắm vững &lt;section&gt; &amp; a &lt; b</p>",
          homework: "<p>Thực hành &lt;form&gt; và &amp;nbsp; trên LMS</p>",
          studentAttendance: slot1Attendance,
        },
        {
          _id: "slot_id_5",
          index: 4,
          summary: "<p>BÀI 5: CHECKPOINT 1</p>",
          homework: "<p>Ôn tập</p>",
          studentAttendance: slot5Attendance,
        },
        {
          _id: "slot_id_14",
          index: 13,
          summary: "<p>Tổng kết khóa học</p>",
          homework: "",
          studentAttendance: slot14Attendance,
        },
      ],
    };

    function transformServerStoredHtml(studentLmsId: string, rawHtml: string): string {
      if (studentLmsId === "lms_stu_truncated_neg") {
        // Real corruption: server dropped the last sentence!
        return rawHtml.replace(/Gia đình hỗ trợ con ôn lại các thuộc tính căn chỉnh lưới\./, "");
      }
      if (studentLmsId === "lms_stu_le_minh") {
        return rawHtml
          .replace(/<p>/g, '<p class="ql-align-left">')
          .replace(
            /<strong>/g,
            '<strong style="font-weight:bold"><span style="color:rgb(0,0,0)">\u200b'
          )
          .replace(/<\/strong>/g, "</span></strong>")
          .replace(/'/g, "&#39;")
          .replace(/ (?=và)/g, "&nbsp;");
      }
      return rawHtml;
    }

    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        try {
          const parsed = JSON.parse(body || "{}");
          const op = String(parsed.operationName || "");
          const vars = parsed.variables || {};

          if (op === "UpdateSlotComment") {
            const payload = vars.payload || {};
            const slot = classDocState.slots.find((sl: any) => sl._id === payload.slotId);
            if (!payload.studentComment) {
              slotMetaUpdateCalls++;
              if (slot) {
                if (payload.summary !== undefined) slot.summary = payload.summary;
                if (payload.homework !== undefined) slot.homework = payload.homework;
              }
            } else if (slot) {
              const sc = payload.studentComment;
              const att = slot.studentAttendance.find(
                (a: any) => a._id === sc.studentAttendanceId
              );
              if (att) {
                if (sc.content !== undefined) {
                  att.comment = transformServerStoredHtml(sc.studentId, String(sc.content || ""));
                }
                if (Array.isArray(sc.byAreas)) {
                  att.commentByAreas = sc.byAreas.map((a: any) => {
                    if (
                      String(a?.type || "").toUpperCase() === "CONTENT" &&
                      (a.commentAreaId === "area_general_b1" ||
                        a.commentAreaId === "area_general_b5")
                    ) {
                      return {
                        ...a,
                        content: transformServerStoredHtml(sc.studentId, String(a.content || "")),
                      };
                    }
                    return a;
                  });
                }
              }
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ data: { updateSlotComment: { success: true } } }));
            return;
          }

          if (op === "FindOneByCriteria") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ data: { findOneByCriteria: storedStudentLetter } }));
            return;
          }

          if (op === "UpdateStudentLetters" || op === "CreateStudentLetters") {
            const input = vars.input || vars.payload || {};
            storedStudentLetter = {
              ...storedStudentLetter,
              content: input.content ?? storedStudentLetter.content,
              sourceContent: input.sourceContent ?? storedStudentLetter.sourceContent,
              macros: input.macros ?? storedStudentLetter.macros,
            };
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                data: {
                  [op === "UpdateStudentLetters"
                    ? "updateStudentLetters"
                    : "createStudentLetters"]: storedStudentLetter,
                },
              })
            );
            return;
          }

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: { classesById: classDocState } }));
        } catch (err: any) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ errors: [{ message: err?.message || "Mock error" }] }));
        }
      });
    });

    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    const mockEndpoint = `http://127.0.0.1:${addr.port}/graphql`;

    // Part 2A: Buổi 1 batch + syncSlotMeta idempotency [F01]
    const b1Res = await uploadSessionCommentsViaApi({
      classId,
      classCode: classId,
      sessionId: sessionIdB1,
      topic: "Thẻ <div> và <span>",
      keyKnowledge: ["Nắm vững <section> & a < b"],
      homeworkBrief: "Thực hành <form> và &nbsp; trên LMS",
      syncSlotMeta: true,
      lmsClassIdOverride: lmsClassId,
      graphqlEndpoint: mockEndpoint,
      authTokenOverride: teacherToken,
      preferApiWrite: true,
    });

    assert.equal(
      slotMetaUpdateCalls,
      0,
      `[F01] Summary/Homework with literal HTML/entity already matched — expected 0 redundant updates, got ${slotMetaUpdateCalls}`
    );
    assert.equal(b1Res.savedCount, 4, `Expected 4 verified on B1, got ${JSON.stringify(b1Res)}`);
    assert.equal(b1Res.verifiedCount, 4);
    assert.equal(b1Res.failedCount, 1);

    for (const passId of ["STU_THE_ANH", "STU_HOANG_BACH", "STU_HUU_PHUOC", "STU_LE_MINH"]) {
      const item = b1Res.results.find((r) => r.studentId === passId);
      assert.ok(
        item?.success && item?.verified,
        `Expected ${passId} VERIFIED, got ${JSON.stringify(item)}`
      );
      const dbRow = sessionFeedbackRepo.findOne(classId, sessionIdB1, passId);
      assert.equal(dbRow?.status, "VERIFIED", `DB row for ${passId} must be VERIFIED`);
    }

    const negItem = b1Res.results.find((r) => r.studentId === "STU_TRUNCATED_NEG");
    assert.ok(negItem && !negItem.success && !negItem.verified, "Corrupted server text MUST fail");
    assert.match(
      String(negItem.error || ""),
      /\[Read-after-Write\]/,
      "Corrupted server text MUST report [Read-after-Write] error"
    );
    const negDbRow = sessionFeedbackRepo.findOne(classId, sessionIdB1, "STU_TRUNCATED_NEG");
    assert.equal(negDbRow?.status, "FAILED", "Corrupted student DB status must be FAILED");
    console.log(
      "[PASS] Part 2A: Buổi 1 API E2E — 4/4 VT-JSA16 verified, 0 redundant syncSlotMeta writes [F01], 1/1 real truncation strictly REJECTED"
    );

    // Part 2B: Checkpoint Buổi 5 test
    const b5Res = await uploadSessionCommentsViaApi({
      classId,
      classCode: classId,
      sessionId: sessionIdB5,
      lmsClassIdOverride: lmsClassId,
      graphqlEndpoint: mockEndpoint,
      authTokenOverride: teacherToken,
      preferApiWrite: true,
    });

    assert.equal(b5Res.verifiedCount, 1, `Expected CP1 verified=1, got ${JSON.stringify(b5Res)}`);
    assert.equal(b5Res.failedCount, 0);
    const savedCpArea = slot5Attendance[0].commentByAreas.find(
      (a: any) => a.commentAreaId === "area_cp_lt_th"
    );
    assert.deepEqual(savedCpArea.checkpoint, originalCheckpointArea.checkpoint);
    const savedNoteArea = slot5Attendance[0].commentByAreas.find(
      (a: any) => a.commentAreaId === "area_comp_note_1"
    );
    assert.equal(savedNoteArea.content, originalCompNoteArea.content);
    console.log(
      "[PASS] Part 2B: Checkpoint Buổi 5 API E2E — bold+colon/comma + 9 [ĐNL] VERIFIED & LT/TH preserved 100%"
    );

    // Part 2C: Session 14 StudentLetter with Web code (`<div>`, `<section>`, `a < b && c > d`, `&lt;br&gt;`) [F01]
    const s14Res = await uploadSession14EvalViaApi({
      classId,
      studentIds: ["STU_THE_ANH"],
      uploadClassSummary: false,
      lmsClassIdOverride: lmsClassId,
      graphqlEndpoint: mockEndpoint,
      authTokenOverride: teacherToken,
    });
    assert.equal(
      s14Res.verifiedCount,
      1,
      `[F01] Session 14 Web-code letter must VERIFY, got ${JSON.stringify(s14Res)}`
    );
    assert.equal(s14Res.failedCount, 0);
    const divMatches = (String(storedStudentLetter.content).match(/&lt;div&gt;/g) || []).length;
    const sectionMatches = (String(storedStudentLetter.content).match(/&lt;section&gt;/g) || [])
      .length;
    assert.equal(
      divMatches,
      1,
      `[F01] StudentLetter must NOT duplicate <div> (expected 1, got ${divMatches})`
    );
    assert.equal(
      sectionMatches,
      1,
      `[F01] StudentLetter must NOT duplicate <section> (expected 1, got ${sectionMatches})`
    );
    console.log(
      "[PASS] Part 2C: Session 14 StudentLetter E2E [F01] — Web code verified 1/1 with ZERO duplication"
    );

    // Part 2D: ClassSyncer syncLmsSlotCompletionToSqlite auto-recovery with &#x27; / &#34; / &amp;lt; [F03]
    const syncStuId = "STU_SYNC_F03";
    const syncText =
      '- **Điểm mạnh của học viên:** Con dùng \'CSS\' với thẻ &lt;div&gt; và "Grid" rất đế.\n- **Lời khuyên:** Duy trì tốt.';
    studentRepo.upsert({
      studentId: syncStuId,
      classId,
      fullName: "Phạm Đồng Bộ",
      isActive: 1,
    });
    sessionFeedbackRepo.upsert({
      classId,
      sessionId: sessionIdB1,
      studentId: syncStuId,
      attendanceStatus: "PRESENT",
      finalText: syncText,
      contentHash: calculateSha256(syncText),
      status: "FAILED",
      errorMessage: "Giả lập lỗi trước khi đồng bộ",
    });
    const f03LmsHtml =
      '<p class="ql-align-left">- <strong>Điểm mạnh của học viên:</strong> Con dùng &#x27;CSS&#x27; với thẻ &amp;lt;div&amp;gt; và &#34;Grid&#34; rất &#273;&#x1ebf;.</p><p>- <strong>Lời khuyên:</strong> Duy trì tốt.</p>';
    const syncSlots = [
      {
        _id: "slot_id_1",
        index: 0,
        studentAttendance: [
          {
            _id: "att_sync_f03",
            status: "ATTENDED",
            comment: f03LmsHtml,
            student: { id: syncStuId, fullName: "Phạm Đồng Bộ" },
            commentByAreas: [
              {
                commentAreaId: "67b54307f79c7bc326e017ff",
                type: "CONTENT",
                grade: 0,
                content: f03LmsHtml,
              },
            ],
          },
        ],
      },
    ];
    ClassSyncer.syncLmsSlotCompletionToSqlite({
      db: getDb(),
      classId,
      students: studentRepo.findByClass(classId, true),
      slots: syncSlots,
      preferLmsVerified: true,
    });
    const syncedRow = sessionFeedbackRepo.findOne(classId, sessionIdB1, syncStuId);
    assert.equal(
      syncedRow?.status,
      "VERIFIED",
      `[F03] ClassSyncer must recover FAILED row to VERIFIED with &#x27;/&#34;/&amp;lt;, got ${syncedRow?.status}`
    );
    console.log(
      "[PASS] Part 2D: ClassSyncer E2E [F03] — FAILED row auto-recovered to VERIFIED with &#x27;/&#34;/&amp;lt;/&#273;"
    );

    // =========================================================================
    // Part 2E: Fresh regular session empty commentByAreas [] regression (GI38 / CSA04-HB fix)
    // =========================================================================
    const gqlQueriesMod = await import("../src/lib/lms/lms-graphql-queries");
    assert.ok(
      /courseProcess\s*\{[\s\S]*defaultCommentAreas\s*\{\s*id\s+name\s+type\s*\}/.test(
        gqlQueriesMod.LMS_GET_CLASS_WRITE_CONTEXT_QUERY
      ),
      "[2E-6] LMS_GET_CLASS_WRITE_CONTEXT_QUERY must select courseProcess.defaultCommentAreas { id name type }"
    );
    assert.ok(
      /courseProcess\s*\{[\s\S]*specificSessions\s*\{\s*session\s+commentAreas\s*\{\s*id\s+name\s+type\s*\}\s*\}/.test(
        gqlQueriesMod.LMS_GET_CLASS_WRITE_CONTEXT_QUERY
      ),
      "[2E-6] LMS_GET_CLASS_WRITE_CONTEXT_QUERY must select courseProcess.specificSessions"
    );

    const gi38ClassId = "VT-C4K-GI38";
    const gi38LmsClassId = "lms_gi38_fresh_test";
    const gi38Sess1 = `${gi38ClassId}_SESS_01`;
    const gi38Sess2 = `${gi38ClassId}_SESS_02`;
    const gi38Comment =
      "- **Điểm mạnh của học viên:** Con bắt nhịp rất tốt với nội dung buổi 1.\n- **Điểm cần cải thiện:** Chú ý đến lớp đúng giờ hơn.\n- **Lời khuyên:** Ba mẹ nhắc con xuất phát sớm hơn.";
    const gi38Hash = calculateSha256(gi38Comment);

    const freshStudents = [
      { id: "STU_GI38_DEFAULT", lmsId: "lms_gi38_s1", name: "Hoàng Long" },
      { id: "STU_GI38_SPECIFIC", lmsId: "lms_gi38_s2", name: "Nguyễn Tuấn Kiệt" },
      { id: "STU_GI38_SIBLING", lmsId: "lms_gi38_s3", name: "Ngô Trung Tín" },
      { id: "STU_GI38_FALLBACK", lmsId: "lms_gi38_s4", name: "Nguyễn Mạnh Đức" },
      { id: "STU_GI38_NEG_DROP", lmsId: "lms_gi38_s5", name: "Trần Nguyễn An Nhiên" },
    ];
    for (const s of freshStudents) {
      studentRepo.upsert({
        studentId: s.id,
        classId: gi38ClassId,
        fullName: s.name,
        isActive: 1,
      });
    }

    let gi38Mode: "default" | "specific" | "fallback_sibling" | "fallback_canonical" | "drop_areas" =
      "default";
    const gi38CapturedMutations: Array<{ studentId: string; content: string; byAreas: any[] }> = [];
    let gi38ClassState: any = null;

    const resetGi38State = (mode: typeof gi38Mode) => {
      gi38Mode = mode;
      gi38CapturedMutations.length = 0;
      gi38ClassState = {
        id: gi38LmsClassId,
        name: gi38ClassId,
        status: "RUNNING",
        centre: { id: "ctr_gi38" },
        course: { id: "crs_gi", name: "Game Creator Intensive", shortName: "GI" },
        courseProcessId: "cp_gi38",
        courseProcess: {
          id: "cp_gi38",
          name: "GI Process",
          defaultCommentAreas: [
            { id: "67b54307f79c7bc326e017ff", name: "Đánh giá chung", type: "CONTENT" },
          ],
          specificSessions:
            mode === "specific"
              ? [
                  {
                    session: 2,
                    commentAreas: [
                      {
                        id: "spec_sess2_general_id",
                        name: "Đánh giá chung buổi 2",
                        type: "CONTENT",
                      },
                    ],
                  },
                ]
              : [],
          finalSession: null,
          checkpointSessions: [],
        },
        students: freshStudents.map((s) => ({
          activeInClass: true,
          student: { id: s.lmsId, fullName: s.name },
        })),
        slots: [
          {
            _id: "gi38_slot_1",
            index: 0,
            summary: "",
            homework: "",
            studentAttendance: [
              ...freshStudents.map((s) => ({
                _id: `att_${s.lmsId}_b1`,
                status: "ATTENDED",
                comment: "",
                student: { id: s.lmsId, fullName: s.name },
                commentByAreas: [],
              })),
              ...(mode === "fallback_sibling"
                ? [
                    {
                      _id: "att_sibling_ok",
                      status: "LATE_ARRIVED",
                      comment: "- Đánh giá chung: <p>Bạn nghỉ</p>",
                      student: { id: "lms_sibling_ok", fullName: "Bùi Doãn Cường" },
                      commentByAreas: [
                        {
                          commentAreaId: "sibling_custom_area_id",
                          type: "CONTENT",
                          grade: 0,
                          content: "<p>Bạn nghỉ</p>",
                        },
                      ],
                    },
                  ]
                : []),
            ],
          },
          {
            _id: "gi38_slot_2",
            index: 1,
            summary: "",
            homework: "",
            studentAttendance: freshStudents.map((s) => ({
              _id: `att_${s.lmsId}_b2`,
              status: "ATTENDED",
              comment: "",
              student: { id: s.lmsId, fullName: s.name },
              commentByAreas: [],
            })),
          },
        ],
      };
    };

    const gi38Server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        try {
          const parsed = JSON.parse(body || "{}");
          const op = String(parsed.operationName || "");
          const vars = parsed.variables || {};

          if (op === "GetClassWriteContext") {
            if (gi38Mode === "fallback_sibling" || gi38Mode === "fallback_canonical") {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ errors: [{ message: "Simulated GetClassWriteContext error" }] }));
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ data: { classesById: gi38ClassState } }));
            return;
          }

          if (op === "GetClassById" || op === "GetClassByIdSafe") {
            const { courseProcess: _omitCp, ...noCpDoc } = gi38ClassState;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ data: { classesById: noCpDoc } }));
            return;
          }

          if (op === "UpdateSlotComment") {
            const payload = vars.payload || {};
            const sc = payload.studentComment;
            const slot = gi38ClassState.slots.find((sl: any) => sl._id === payload.slotId);
            if (sc && slot) {
              gi38CapturedMutations.push({
                studentId: sc.studentId,
                content: String(sc.content || ""),
                byAreas: Array.isArray(sc.byAreas) ? sc.byAreas : [],
              });
              const att = slot.studentAttendance.find(
                (a: any) => a._id === sc.studentAttendanceId
              );
              if (att) {
                att.comment = String(sc.content || "");
                att.commentByAreas =
                  gi38Mode === "drop_areas"
                    ? []
                    : Array.isArray(sc.byAreas)
                      ? sc.byAreas
                      : [];
              }
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ data: { classes: { updateSlotComment: { id: gi38LmsClassId } } } }));
            return;
          }

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: {} }));
        } catch (err: any) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ errors: [{ message: String(err?.message || err) }] }));
        }
      });
    });

    await new Promise<void>((resolve) => gi38Server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const gi38Addr = gi38Server.address();
      const gi38Port = typeof gi38Addr === "object" && gi38Addr ? gi38Addr.port : 0;
      const gi38Endpoint = `http://127.0.0.1:${gi38Port}/graphql`;

      // (2E-1) Fresh regular session (commentByAreas: []) resolves from courseProcess.defaultCommentAreas
      resetGi38State("default");
      sessionFeedbackRepo.upsert({
        classId: gi38ClassId,
        sessionId: gi38Sess1,
        studentId: "STU_GI38_DEFAULT",
        attendanceStatus: "PRESENT",
        finalText: gi38Comment,
        contentHash: gi38Hash,
        status: "APPROVED",
      });
      const r2e1 = await uploadSessionCommentsViaApi({
        classId: gi38ClassId,
        classCode: gi38ClassId,
        sessionId: gi38Sess1,
        studentId: "STU_GI38_DEFAULT",
        lmsClassIdOverride: gi38LmsClassId,
        graphqlEndpoint: gi38Endpoint,
        authTokenOverride: "mock-token",
        preferApiWrite: true,
      });
      assert.equal(r2e1.verifiedCount, 1, "[2E-1] Fresh regular session must VERIFIED");
      assert.equal(gi38CapturedMutations.length, 1);
      assert.equal(
        gi38CapturedMutations[0].byAreas.length,
        1,
        "[2E-1] Must send 1 CONTENT area in byAreas (never empty [])"
      );
      assert.equal(gi38CapturedMutations[0].byAreas[0].commentAreaId, "67b54307f79c7bc326e017ff");
      assert.equal(gi38CapturedMutations[0].byAreas[0].type, "CONTENT");
      assert.equal(gi38CapturedMutations[0].byAreas[0].grade, 0);
      assert.ok(String(gi38CapturedMutations[0].byAreas[0].content || "").includes("Điểm mạnh"));

      // (2E-2) specificSessions matching sessionNumber overrides defaultCommentAreas
      resetGi38State("specific");
      sessionFeedbackRepo.upsert({
        classId: gi38ClassId,
        sessionId: gi38Sess2,
        studentId: "STU_GI38_SPECIFIC",
        attendanceStatus: "PRESENT",
        finalText: gi38Comment,
        contentHash: gi38Hash,
        status: "APPROVED",
      });
      const r2e2 = await uploadSessionCommentsViaApi({
        classId: gi38ClassId,
        classCode: gi38ClassId,
        sessionId: gi38Sess2,
        studentId: "STU_GI38_SPECIFIC",
        lmsClassIdOverride: gi38LmsClassId,
        graphqlEndpoint: gi38Endpoint,
        authTokenOverride: "mock-token",
        preferApiWrite: true,
      });
      assert.equal(r2e2.verifiedCount, 1, "[2E-2] specificSessions regular session must VERIFIED");
      assert.equal(
        gi38CapturedMutations[0].byAreas[0].commentAreaId,
        "spec_sess2_general_id",
        "[2E-2] Must prefer specificSessions CONTENT ID over defaultCommentAreas"
      );

      // (2E-3a) Fallback without courseProcess -> picks sibling CONTENT area ID
      resetGi38State("fallback_sibling");
      sessionFeedbackRepo.upsert({
        classId: gi38ClassId,
        sessionId: gi38Sess1,
        studentId: "STU_GI38_SIBLING",
        attendanceStatus: "PRESENT",
        finalText: gi38Comment,
        contentHash: gi38Hash,
        status: "APPROVED",
      });
      const r2e3a = await uploadSessionCommentsViaApi({
        classId: gi38ClassId,
        classCode: gi38ClassId,
        sessionId: gi38Sess1,
        studentId: "STU_GI38_SIBLING",
        lmsClassIdOverride: gi38LmsClassId,
        graphqlEndpoint: gi38Endpoint,
        authTokenOverride: "mock-token",
        preferApiWrite: true,
      });
      assert.equal(r2e3a.verifiedCount, 1, "[2E-3a] Fallback with sibling must VERIFIED");
      assert.equal(
        gi38CapturedMutations[0].byAreas[0].commentAreaId,
        "sibling_custom_area_id",
        "[2E-3a] Must pick sibling student's CONTENT area ID when courseProcess is unavailable"
      );

      // (2E-3b) Fallback without courseProcess and no siblings -> canonical 67b54307f79c7bc326e017ff
      resetGi38State("fallback_canonical");
      sessionFeedbackRepo.upsert({
        classId: gi38ClassId,
        sessionId: gi38Sess1,
        studentId: "STU_GI38_FALLBACK",
        attendanceStatus: "PRESENT",
        finalText: gi38Comment,
        contentHash: gi38Hash,
        status: "APPROVED",
      });
      const r2e3b = await uploadSessionCommentsViaApi({
        classId: gi38ClassId,
        classCode: gi38ClassId,
        sessionId: gi38Sess1,
        studentId: "STU_GI38_FALLBACK",
        lmsClassIdOverride: gi38LmsClassId,
        graphqlEndpoint: gi38Endpoint,
        authTokenOverride: "mock-token",
        preferApiWrite: true,
      });
      assert.equal(r2e3b.verifiedCount, 1, "[2E-3b] Canonical fallback must VERIFIED");
      assert.equal(
        gi38CapturedMutations[0].byAreas[0].commentAreaId,
        "67b54307f79c7bc326e017ff",
        "[2E-3b] Must fall back to canonical MindX general CONTENT area ID"
      );

      // (2E-4) Negative Read-after-Write: server saves outer comment but drops commentByAreas to [] -> MUST FAIL CLOSED
      resetGi38State("drop_areas");
      sessionFeedbackRepo.upsert({
        classId: gi38ClassId,
        sessionId: gi38Sess1,
        studentId: "STU_GI38_NEG_DROP",
        attendanceStatus: "PRESENT",
        finalText: gi38Comment,
        contentHash: gi38Hash,
        status: "APPROVED",
      });
      const r2e4 = await uploadSessionCommentsViaApi({
        classId: gi38ClassId,
        classCode: gi38ClassId,
        sessionId: gi38Sess1,
        studentId: "STU_GI38_NEG_DROP",
        lmsClassIdOverride: gi38LmsClassId,
        graphqlEndpoint: gi38Endpoint,
        authTokenOverride: "mock-token",
        preferApiWrite: true,
      });
      assert.equal(r2e4.verifiedCount, 0, "[2E-4] Dropped commentByAreas MUST NOT verify");
      assert.equal(r2e4.failedCount, 1, "[2E-4] Dropped commentByAreas MUST fail closed");
      assert.ok(
        String(r2e4.results[0]?.error || "").includes("commentByAreas"),
        `[2E-4] Error message must mention commentByAreas, got: ${r2e4.results[0]?.error}`
      );
      assert.equal(
        sessionFeedbackRepo.findOne(gi38ClassId, gi38Sess1, "STU_GI38_NEG_DROP")?.status,
        "FAILED",
        "[2E-4] DB status must be FAILED when inner commentByAreas is missing"
      );

      // (2E-5) ClassSyncer demotion for outer-only LMS comment (commentByAreas: [])
      // 5a: VERIFIED with intact hash -> demotes to APPROVED
      sessionFeedbackRepo.upsert({
        classId: gi38ClassId,
        sessionId: gi38Sess1,
        studentId: "STU_GI38_DEFAULT",
        attendanceStatus: "PRESENT",
        finalText: gi38Comment,
        contentHash: gi38Hash,
        status: "VERIFIED",
        verifiedAt: "2026-11-30 07:55:47",
      });
      // 5b: VERIFIED with drifted hash -> demotes to DRAFT
      sessionFeedbackRepo.upsert({
        classId: gi38ClassId,
        sessionId: gi38Sess1,
        studentId: "STU_GI38_SPECIFIC",
        attendanceStatus: "PRESENT",
        finalText: gi38Comment,
        contentHash: "drifted_hash_mismatch",
        status: "VERIFIED",
        verifiedAt: "2026-11-30 07:55:47",
      });
      // 5c: No local DB record for STU_GI38_NEW_REMOTE -> creates DRAFT with outer text
      studentRepo.upsert({
        studentId: "STU_GI38_NEW_REMOTE",
        classId: gi38ClassId,
        fullName: "Võ Nguyễn Bảo Anh",
        isActive: 1,
      });

      ClassSyncer.syncLmsSlotCompletionToSqlite({
        db: getDb(),
        classId: gi38ClassId,
        students: studentRepo.findByClass(gi38ClassId, true),
        preferLmsVerified: true,
        slots: [
          {
            _id: "gi38_slot_1",
            index: 0,
            studentAttendance: [
              {
                status: "ATTENDED",
                comment: `<p>${gi38Comment}</p>`,
                student: { id: "STU_GI38_DEFAULT", fullName: "Hoàng Long" },
                commentByAreas: [],
              },
              {
                status: "ATTENDED",
                comment: `<p>${gi38Comment}</p>`,
                student: { id: "STU_GI38_SPECIFIC", fullName: "Nguyễn Tuấn Kiệt" },
                commentByAreas: [],
              },
              {
                status: "LATE_ARRIVED",
                comment: "<p>- <strong>Điểm mạnh:</strong> Con học tốt buổi 1.</p>",
                student: { id: "STU_GI38_NEW_REMOTE", fullName: "Võ Nguyễn Bảo Anh" },
                commentByAreas: [],
              },
            ],
          },
        ],
      });

      const demotedApproved = sessionFeedbackRepo.findOne(gi38ClassId, gi38Sess1, "STU_GI38_DEFAULT");
      assert.equal(demotedApproved?.status, "APPROVED", "[2E-5a] Intact VERIFIED must demote to APPROVED");
      assert.equal(demotedApproved?.finalText, gi38Comment, "[2E-5a] finalText must remain intact");
      assert.equal(demotedApproved?.contentHash, gi38Hash, "[2E-5a] contentHash must remain intact");
      assert.equal(demotedApproved?.verifiedAt ?? null, null, "[2E-5a] verifiedAt must be cleared");

      const demotedDraft = sessionFeedbackRepo.findOne(gi38ClassId, gi38Sess1, "STU_GI38_SPECIFIC");
      assert.equal(demotedDraft?.status, "DRAFT", "[2E-5b] Hash-drifted VERIFIED must demote to DRAFT");
      assert.equal(demotedDraft?.verifiedAt ?? null, null);

      const createdDraft = sessionFeedbackRepo.findOne(gi38ClassId, gi38Sess1, "STU_GI38_NEW_REMOTE");
      assert.equal(createdDraft?.status, "DRAFT", "[2E-5c] Missing local row with outer-only LMS comment must insert DRAFT");
      assert.equal(createdDraft?.attendanceStatus, "LATE", "[2E-5c] Must preserve LATE attendance");
      assert.ok(
        String(createdDraft?.finalText || "").includes("Con học tốt buổi 1"),
        "[2E-5c] Must preserve outer comment text in DRAFT"
      );

      console.log(
        "[PASS] Part 2E: Fresh regular session empty commentByAreas [] fix [2E-1..6] PASSED 100%!"
      );
    } finally {
      await new Promise<void>((resolve) => gi38Server.close(() => resolve()));
    }

    // Part 3: Verify 100% SHA-256 preservation of real data/
    for (const b of baselineHashes) {
      const afterHash = sha256File(b.path);
      assert.equal(afterHash, b.sha256, `REAL DATA FILE MODIFIED: ${b.path}`);
    }
    console.log("[PASS] Part 3: 5/5 real data/ files SHA-256 100% unchanged");
    console.log("ALL REGRESSION TESTS PASSED!");
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    try {
      closeDb();
    } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
