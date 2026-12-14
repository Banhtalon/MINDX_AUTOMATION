/**
 * KIỂM THỬ TỰ ĐỘNG v3.6.6:
 * - V366-01: Chuẩn hóa bố cục nhận xét SPCK Buổi 12 & 13 (2 dòng mở đầu Tên + Dự án & Tiến độ thực tế,
 *            [ĐÃ LÀM ĐƯỢC], [CẦN HOÀN THIỆN TIẾP], tùy chọn [THUYẾT TRÌNH THỬ]); triệt tiêu câu khen
 *            thái độ rập khuôn khi không có ghi chú thái độ; lọc sạch tiêu đề mặc định "SPCK <Tên>".
 * - V366-02: Chuẩn hóa bố cục nhận xét SPCK Buổi 14 đồng bộ ([THUYẾT TRÌNH & SLIDE], [ĐIỂM NỔI BẬT CỦA SẢN PHẨM],
 *            [ĐIỂM CẦN HOÀN THIỆN THÊM]); ẩn mục thuyết trình khi thiếu dữ kiện; giữ nguyên Thư từ MindX 3 ô & ẩn danh PII.
 * - V366-03: Hậu kiểm Web theo từng dòng '+' (cắt sạch dòng bịa mà giữ dòng hợp lệ) + INSUFFICIENT_INFO giữ nguyên bản cũ.
 *
 * Chạy 100% cô lập trong `os.tmpdir()` — không chạm dữ liệu thật.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-spck-v366-"));
  const tempCfgDir = path.join(tempRoot, "config");
  const tempClassDir = path.join(tempRoot, "PTA13_SPCK");
  const webClassDir = path.join(tempRoot, "JSB16_SPCK");
  fs.mkdirSync(tempCfgDir, { recursive: true });
  fs.mkdirSync(tempClassDir, { recursive: true });
  fs.mkdirSync(webClassDir, { recursive: true });

  process.env.MINDX_DB_PATH = path.join(tempRoot, "test_v366.db");
  process.env.MINDX_CONFIG_DIR = tempCfgDir;
  process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
  process.env.MINDX_ALLOWED_EXTRA_PATHS = tempRoot;
  process.env.GEMINI_API_KEY = "AIzaDummyTestKeyV366_NeverLive";

  const { getDb, session14EvalRepo, spckSessionRepo, spckUploadRepo, studentRepo } =
    await import("../src/lib/db/sqlite");
  const {
    SpckCommentGenerator,
    detectExplicitAttitudeNote,
    extractRawBulletItems,
    formatSpckBulletSection,
    resolveCleanSpckHeaderTopic,
    stripGenericAttitudeClichéForStage1,
  } = await import("../src/lib/gemini/spck-comment");
  const { Session14CourseSummaryGenerator, normalizeTeacherSelfReferenceToGiaoVien } =
    await import("../src/lib/gemini/session14-course-summary");
  const { GoogleGenerativeAI } = await import("@google/generative-ai");
  const origGetModel = GoogleGenerativeAI.prototype.getGenerativeModel;

  try {
    console.log("🚀 BẮT ĐẦU KIỂM THỬ v3.6.6 TRONG:", tempRoot);
    const db = getDb();

    const ptaClassId = "VT-C4K-PTA13";
    const stuId = "STU_AN_01";
    const fullName = "Bùi Tú An";
    const stuDir = path.join(tempClassDir, fullName);
    fs.mkdirSync(stuDir, { recursive: true });
    fs.writeFileSync(
      path.join(stuDir, "main.py"),
      "class PlayerCard:\n    pass\n",
      "utf8"
    );

    for (const sNum of [12, 13, 14]) {
      db.prepare(
        `INSERT INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, ?, '2026-11-20')`
      ).run(`${ptaClassId}_SESS_${sNum}`, ptaClassId, ptaClassId, sNum);
    }

    studentRepo.upsert({
      studentId: stuId,
      classId: ptaClassId,
      fullName,
      isActive: 1,
    });
    spckUploadRepo.upsert({
      classId: ptaClassId,
      studentId: stuId,
      isConfirmedByTeacher: 1,
      projectTitle: "Ứng dụng quản lý thông tin bóng đá (PyQt6)",
      localFolderPath: stuDir,
      attachmentsJson: JSON.stringify([path.join(stuDir, "main.py")]),
      screenshotsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      status: "DRAFT",
    });

    // =========================================================================
    // V366-01: Bố cục Buổi 12 & 13 + Triệt tiêu câu khen thái độ + Làm sạch tiêu đề
    // =========================================================================
    console.log("\n[V366-01] Kiểm tra bố cục Buổi 12 & 13 và lọc câu khen thái độ rập khuôn...");
    let mockPayload: Record<string, unknown> = {
      attitudeSummary:
        "STUDENT_01 đã thể hiện tinh thần học tập tập trung, nghiêm túc và chủ động hoàn thiện 12 màn hình giao diện PyQt6.",
      productAndDesignEvaluation:
        "+ Thiết kế đồng bộ 12 màn hình trên Qt Designer với phối màu xanh thể thao (Trang chủ, Danh sách cầu thủ).\n+ Xây dựng các lớp OOP kết nối sự kiện chuyển màn hình mượt mà.",
      technicalApplicationEvaluation:
        "+ Kết nối nốt sự kiện mở chi tiết từng trang hồ sơ cầu thủ.\n+ Tích hợp tệp dữ liệu JSON và hộp thoại QMessageBox kiểm tra nhập liệu.",
      presentationEvaluation:
        "Con trình bày tự tin trước lớp.",
    };

    GoogleGenerativeAI.prototype.getGenerativeModel = function () {
      return {
        generateContent: async () => ({
          response: {
            text: () => JSON.stringify(mockPayload),
          },
        }),
      } as any;
    };

    const res12 = await SpckCommentGenerator.generateBatchSpckComments(
      { classId: ptaClassId, sessionNumber: 12 },
      [
        {
          studentId: stuId,
          fullName,
          projectTitle: "Ứng dụng quản lý thông tin bóng đá (PyQt6)",
          localFolderPath: stuDir,
          attachments: [path.join(stuDir, "main.py")],
          quickTags: [
            "✅ Đã thiết kế được các màn hình chính trên Qt Designer",
            "🔧 Cần hoàn thiện thêm sự kiện & dữ liệu JSON ở buổi 13",
          ],
          teacherNote: "Cần căn chỉnh nút bấm ở màn hình phụ.",
          includePresentation: false,
        },
      ]
    );

    assert.strictEqual(res12.length, 1);
    assert.strictEqual(res12[0].status, "WAITING_APPROVAL");
    const c12 = res12[0].formattedTeacherComment;
    const c12Lines = c12.split("\n");
    assert.strictEqual(
      c12Lines[0],
      "Bùi Tú An — Dự án: Ứng dụng quản lý thông tin bóng đá (PyQt6)."
    );
    assert.ok(
      !/tinh thần học tập|tập trung|nghiêm túc|chủ động/i.test(c12Lines[1]),
      `Dòng 2 Buổi 12 khi không có ghi chú thái độ vẫn bị khen rập khuôn: ${c12Lines[1]}`
    );
    assert.ok(
      c12Lines[1].includes("12 màn hình giao diện PyQt6"),
      `Dòng 2 phải giữ lại thông tin tiến độ thực tế: ${c12Lines[1]}`
    );
    assert.ok(c12.includes("\n\n[ĐÃ LÀM ĐƯỢC]\n+ Thiết kế đồng bộ 12 màn hình"));
    assert.ok(c12.includes("\n\n[CẦN HOÀN THIỆN TIẾP]\n+ Kết nối nốt sự kiện mở chi tiết"));
    assert.ok(!c12.includes("[THUYẾT TRÌNH"));
    assert.ok(!/thuyết trình|Buổi 12|GĐ1|\*\*/i.test(c12));

    // Check pure cliché replacement + default projectTitle ("SPCK Bùi Tú An - Buổi 12") fallback to inferredTopicTitle
    mockPayload = {
      inferredTopicTitle: "Quản lý danh sách cầu thủ bóng đá",
      attitudeSummary: "STUDENT_01 làm bài rất nghiêm túc, tích cực và chăm chỉ.",
      productAndDesignEvaluation: "+ Dựng được trang chủ và danh sách cầu thủ cơ bản.",
      technicalApplicationEvaluation: "+ Bổ sung thêm các trang hồ sơ chi tiết cầu thủ.",
      presentationEvaluation: "",
    };
    const res12Cliché = await SpckCommentGenerator.generateBatchSpckComments(
      { classId: ptaClassId, sessionNumber: 12 },
      [
        {
          studentId: stuId,
          fullName,
          projectTitle: "SPCK Bùi Tú An - Buổi 12",
          localFolderPath: stuDir,
          attachments: [path.join(stuDir, "main.py")],
          quickTags: ["✅ Đã thiết kế được các màn hình chính trên Qt Designer"],
          teacherNote: "",
          includePresentation: false,
        },
      ]
    );
    const c12ClichéLines = res12Cliché[0].formattedTeacherComment.split("\n");
    assert.strictEqual(
      c12ClichéLines[0],
      "Bùi Tú An — Dự án: Quản lý danh sách cầu thủ bóng đá."
    );
    assert.ok(!/SPCK Bùi Tú An|nghiêm túc|chăm chỉ|tích cực/i.test(c12ClichéLines.slice(0, 2).join(" ")));

    // Check explicit teacher attitude note IS preserved honestly
    mockPayload = {
      attitudeSummary: "STUDENT_01 còn mất tập trung khi ngồi máy nên tiến độ còn chậm, mới dựng được trang chủ.",
      productAndDesignEvaluation: "+ Dựng được khung trang chủ ứng dụng PyQt6.",
      technicalApplicationEvaluation: "+ Cần đẩy nhanh tốc độ hoàn thành các màn hình chính.",
      presentationEvaluation: "",
    };
    const res12Honest = await SpckCommentGenerator.generateBatchSpckComments(
      { classId: ptaClassId, sessionNumber: 12 },
      [
        {
          studentId: stuId,
          fullName,
          projectTitle: "Ứng dụng quản lý thông tin bóng đá (PyQt6)",
          localFolderPath: stuDir,
          attachments: [path.join(stuDir, "main.py")],
          quickTags: ["⏳ Tiến độ dựng giao diện hơi chậm"],
          teacherNote: "Con còn mất tập trung, cần nhắc nhở nhiều.",
          includePresentation: false,
        },
      ]
    );
    assert.ok(
      res12Honest[0].formattedTeacherComment.split("\n")[1].includes("còn mất tập trung"),
      "Khi giáo viên có ghi chú thái độ thật thì phải giữ lại nhận xét đó"
    );

    // Approve Session 12 so Session 13 detects prior evidence + enable [THUYẾT TRÌNH THỬ]
    spckSessionRepo.approveSessionDraft(ptaClassId, stuId, 12);
    mockPayload = {
      attitudeSummary:
        "So với Buổi 12, sản phẩm đã mở rộng hoàn chỉnh lên 12 màn hình giao diện.",
      productAndDesignEvaluation:
        "+ Bổ sung đầy đủ các trang hồ sơ cầu thủ Haaland, Harry Kane, Modric.\n+ Kết nối chuyển đổi màn hình mượt mà.",
      technicalApplicationEvaluation:
        "+ Bổ sung kiểm tra nhập liệu bằng QMessageBox ở các màn hình phụ.",
      presentationEvaluation: "+ Trình bày thử to rõ, nêu được ý tưởng chính của sản phẩm.",
    };
    const res13 = await SpckCommentGenerator.generateBatchSpckComments(
      { classId: ptaClassId, sessionNumber: 13 },
      [
        {
          studentId: stuId,
          fullName,
          projectTitle: "Ứng dụng quản lý thông tin bóng đá (PyQt6) - Buổi 13",
          localFolderPath: stuDir,
          attachments: [path.join(stuDir, "main.py")],
          quickTags: [
            "✅ Đã hoàn thiện luồng chính",
            "🗣️ Trình bày tự tin, to rõ, mạch lạc",
          ],
          teacherNote: "Tiến bộ rõ rệt so với buổi trước.",
          includePresentation: true,
        },
      ]
    );
    const c13 = res13[0].formattedTeacherComment;
    assert.strictEqual(res13[0].hasPriorSession12Evidence, true);
    assert.ok(c13.startsWith("Bùi Tú An — Dự án: Ứng dụng quản lý thông tin bóng đá (PyQt6).\n"));
    assert.ok(c13.includes("\n\n[ĐÃ LÀM ĐƯỢC]\n+ "));
    assert.ok(c13.includes("\n\n[CẦN HOÀN THIỆN TIẾP]\n+ "));
    assert.ok(c13.includes("\n\n[THUYẾT TRÌNH THỬ]\n+ Trình bày thử to rõ"));
    assert.ok(!/Buổi 12|Buổi 13|\*\*/i.test(c13));
    console.log("  -> PASS [V366-01].");

    // =========================================================================
    // V366-02: Bố cục Buổi 14 đồng bộ + ẩn/hiện thuyết trình + liên thông Thư từ MindX
    // =========================================================================
    console.log("\n[V366-02] Kiểm tra bố cục Buổi 14 ([THUYẾT TRÌNH & SLIDE] / [ĐIỂM NỔI BẬT...] / [ĐIỂM CẦN HOÀN THIỆN THÊM])...");
    session14EvalRepo.saveDraft({
      classId: ptaClassId,
      studentId: stuId,
      demoRawTotalScore: 4.75,
      demoScores: {
        algorithm: 1.5,
        creativity: 0.9,
        communication: 0.5,
        problemSolving: 0.9,
        computerSkills: 0.95,
      },
      competencyScores: {
        knowledgeSelfStudy: 5,
        knowledgeInClass: 5,
        skillCommunication: 5,
        skillComputerUse: 4,
        skillProblemSolving: 5,
        skillCreativity: 5,
        skillComputational: 4,
        attitudeHomework: 5,
        attitudeInClass: 5,
      },
    });

    mockPayload = {
      attitudeSummary:
        "Em đã hoàn thiện tốt dự án cuối khóa và đạt Giải Nhất trong buổi bảo vệ Buổi 14 (GĐ2).",
      presentationEvaluation:
        "+ Slide giới thiệu có bố cục rõ ràng, hình ảnh trực quan.\n+ Thầy/cô khuyến khích em tìm hiểu sâu hơn nguyên lý hoạt động của từng màn hình.",
      productAndDesignEvaluation:
        "+ Thiết kế trọn vẹn 12 màn hình giao diện trên Qt Designer với phối màu xanh thể thao đồng bộ.\n+ Vận dụng vững OOP và Signal/Slot kết nối mượt mà.",
      technicalApplicationEvaluation:
        "+ Căn chỉnh lại kích thước chữ và nút bấm trên màn hình phụ cho cân đối hơn.",
    };
    const res14Pres = await SpckCommentGenerator.generateBatchSpckComments(
      { classId: ptaClassId, sessionNumber: 14 },
      [
        {
          studentId: stuId,
          fullName,
          projectTitle: "Ứng dụng quản lý thông tin bóng đá (PyQt6)",
          localFolderPath: stuDir,
          attachments: [path.join(stuDir, "main.py")],
          quickTags: [
            "🗣️ Trình bày tự tin, to rõ, mạch lạc",
            "🏆 Vận dụng vững OOP và giao diện PyQt6",
          ],
          teacherNote: "",
          includePresentation: true,
        },
      ]
    );
    const c14 = res14Pres[0].formattedTeacherComment;
    assert.ok(c14.startsWith("Bùi Tú An — Dự án: Ứng dụng quản lý thông tin bóng đá (PyQt6).\n"));
    const idxPres = c14.indexOf("\n\n[THUYẾT TRÌNH & SLIDE]\n+ ");
    const idxHigh = c14.indexOf("\n\n[ĐIỂM NỔI BẬT CỦA SẢN PHẨM]\n+ ");
    const idxImp = c14.indexOf("\n\n[ĐIỂM CẦN HOÀN THIỆN THÊM]\n+ ");
    assert.ok(idxPres > 0 && idxHigh > idxPres && idxImp > idxHigh, `Thứ tự khối Buổi 14 sai: ${c14}`);
    assert.ok(c14.includes("Giáo viên khuyến khích em"), "Buổi 14 phải tự chuẩn hóa 'Thầy/cô' -> 'Giáo viên'");
    assert.ok(!/Buổi 14|GĐ2|Giai đoạn 2|thầy\/cô|\*\*/i.test(c14), `Bị sót từ cấm ở Buổi 14: ${c14}`);

    // Without presentation evidence: omit [THUYẾT TRÌNH & SLIDE]
    const res14NoPres = await SpckCommentGenerator.generateBatchSpckComments(
      { classId: ptaClassId, sessionNumber: 14 },
      [
        {
          studentId: stuId,
          fullName,
          projectTitle: "Ứng dụng quản lý thông tin bóng đá (PyQt6)",
          localFolderPath: stuDir,
          attachments: [path.join(stuDir, "main.py")],
          quickTags: ["🏆 Hoàn thành tốt các màn hình giao diện PyQt6"],
          teacherNote: "",
          includePresentation: false,
        },
      ]
    );
    const c14NoPres = res14NoPres[0].formattedTeacherComment;
    assert.ok(!c14NoPres.includes("[THUYẾT TRÌNH & SLIDE]"));
    assert.ok(c14NoPres.includes("\n\n[ĐIỂM NỔI BẬT CỦA SẢN PHẨM]\n+ "));
    assert.ok(c14NoPres.includes("\n\n[ĐIỂM CẦN HOÀN THIỆN THÊM]\n+ "));

    // Verify Session14CourseSummaryGenerator consumes structured s14 teacherComment with 0 PII leak
    // First re-save c14 with presentation as Session 14 draft
    spckSessionRepo.saveSessionDraft({
      classId: ptaClassId,
      studentId: stuId,
      sessionNumber: 14,
      teacherComment: c14,
      quickTagsJson: JSON.stringify(["🗣️ Trình bày tự tin, to rõ, mạch lạc"]),
      draftStatus: "WAITING_APPROVAL",
    });
    let capturedLetterPrompt = "";
    GoogleGenerativeAI.prototype.getGenerativeModel = function () {
      return {
        generateContent: async (promptText: string) => {
          capturedLetterPrompt = String(promptText);
          return {
            response: {
              text: () =>
                JSON.stringify({
                  knowledgeParagraph1: "Trong suốt khóa học, giáo viên đánh giá cao STUDENT_SHORT_01.",
                  knowledgeParagraph2: "Em cần rèn luyện kỹ năng tự kiểm thử mã nguồn.",
                  knowledgeParagraph3: "Đối với dự án cuối khóa, STUDENT_SHORT_01 hoàn thiện đầy đủ chức năng.",
                  softSkillsParagraph1: "STUDENT_SHORT_01 hợp tác tích cực trên lớp.",
                  softSkillsParagraph2: "Trong phần thuyết trình, slide rõ ràng và tự tin.",
                  personalParagraph1: "STUDENT_SHORT_01 đạt thành tích nổi bật trong lớp.",
                  personalParagraph2: "Giáo viên khuyến khích STUDENT_SHORT_01 phát huy tốt ở chặng tiếp theo.",
                  suggestionsFromMindx: "Em nên duy trì thói quen kiểm thử kỹ từng trường hợp biên.",
                  futureDirection: "Giáo viên khuyến khích STUDENT_SHORT_01 tiếp tục theo học khóa PTI.",
                }),
            },
          };
        },
      } as any;
    };
    const letterRes = await Session14CourseSummaryGenerator.generateBatch(ptaClassId, [
      { studentId: stuId, fullName },
    ]);
    assert.strictEqual(letterRes.length, 1);
    assert.strictEqual(letterRes[0].status, "SUCCESS");
    assert.ok(
      !capturedLetterPrompt.includes("Bùi Tú An") && !capturedLetterPrompt.includes("Tú An"),
      "Prompt Thư từ MindX phải ẩn danh 100% tên học sinh kể cả khi đọc nhận xét SPCK định dạng mới"
    );
    assert.ok(letterRes[0].learnedFromMindx.includes("Về kiến thức chuyên môn:"));
    assert.ok(letterRes[0].learnedFromMindx.includes("Điểm Demo: 4.75 điểm"));
    console.log("  -> PASS [V366-02].");

    // =========================================================================
    // V366-03: Hậu kiểm từng dòng '+' trên lớp Web & INSUFFICIENT_INFO giữ nguyên
    // =========================================================================
    console.log("\n[V366-03] Kiểm tra hậu kiểm Web từng dòng '+' và giữ nguyên INSUFFICIENT_INFO...");
    const jsbClassId = "VT-C4K-JSB16";
    const jsbStuDir = path.join(webClassDir, "Phạm Gia Bảo");
    fs.mkdirSync(jsbStuDir, { recursive: true });
    fs.writeFileSync(
      path.join(jsbStuDir, "index.html"),
      `<!DOCTYPE html><html><body><nav><a href="#menu">Thực đơn</a></nav><main><h1>Tiệm Bánh Ngọt</h1></main></body></html>`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(jsbStuDir, "style.css"),
      `body { font-family: Arial; }`,
      "utf8"
    );
    studentRepo.upsert({
      studentId: "STU_BAO",
      classId: jsbClassId,
      fullName: "Phạm Gia Bảo",
      isActive: 1,
    });
    spckUploadRepo.upsert({
      classId: jsbClassId,
      studentId: "STU_BAO",
      isConfirmedByTeacher: 1,
      projectTitle: "Website Tiệm Bánh Ngọt",
      localFolderPath: jsbStuDir,
      attachmentsJson: JSON.stringify([
        path.join(jsbStuDir, "index.html"),
        path.join(jsbStuDir, "style.css"),
      ]),
      screenshotsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      status: "DRAFT",
    });

    mockPayload = {
      attitudeSummary:
        "Ở đợt kiểm tra tiến độ này, sản phẩm đã hoàn thành phần khung trang chủ và thanh điều hướng.",
      productAndDesignEvaluation:
        "+ Xây dựng phần trang chủ HTML5/CSS3 với thanh điều hướng Thực đơn rõ ràng.\n+ Tích hợp Bootstrap 5, giỏ hàng shopping cart, LocalStorage và Firebase Authentication mượt mà.",
      technicalApplicationEvaluation:
        "+ Bổ sung thêm các trang sản phẩm chi tiết cho từng loại bánh.\n+ Sử dụng Fetch API tải dữ liệu động từ máy chủ ở bước tiếp theo.",
      presentationEvaluation: "",
    };
    GoogleGenerativeAI.prototype.getGenerativeModel = function () {
      return {
        generateContent: async () => ({
          response: {
            text: () => JSON.stringify(mockPayload),
          },
        }),
      } as any;
    };

    const webRes = await SpckCommentGenerator.generateBatchSpckComments(
      { classId: jsbClassId, sessionNumber: 12 },
      [
        {
          studentId: "STU_BAO",
          fullName: "Phạm Gia Bảo",
          projectTitle: "Website Tiệm Bánh Ngọt",
          localFolderPath: jsbStuDir,
          attachments: [
            path.join(jsbStuDir, "index.html"),
            path.join(jsbStuDir, "style.css"),
          ],
          quickTags: ["✅ Đã dựng xong khung giao diện các trang chính và thanh điều hướng"],
          teacherNote: "",
          includePresentation: false,
        },
      ]
    );
    const webComment = webRes[0].formattedTeacherComment;
    assert.ok(webComment.includes("+ Xây dựng phần trang chủ HTML5/CSS3 với thanh điều hướng Thực đơn rõ ràng."));
    assert.ok(webComment.includes("+ Bổ sung thêm các trang sản phẩm chi tiết cho từng loại bánh."));
    assert.ok(
      !/Bootstrap|giỏ hàng|shopping cart|LocalStorage|Firebase|Fetch API/i.test(webComment),
      `Hậu kiểm phải xóa sạch đúng những dòng '+' bịa đặt: ${webComment}`
    );

    // Check INSUFFICIENT_INFO preserves structured comment verbatim
    const insRes = await SpckCommentGenerator.generateBatchSpckComments(
      { classId: jsbClassId, sessionNumber: 12 },
      [
        {
          studentId: "STU_BAO",
          fullName: "Phạm Gia Bảo",
          quickTags: [],
          teacherNote: "",
        },
      ]
    );
    assert.strictEqual(insRes[0].status, "INSUFFICIENT_INFO");
    assert.strictEqual(insRes[0].formattedTeacherComment, webComment);
    assert.strictEqual(insRes[0].preservedExistingComment, true);
    console.log("  -> PASS [V366-03].");

    // =========================================================================
    // V366-04: Giao diện StudentRow (whitespace-pre-line + rows={9}), chuẩn hóa xưng hô Unicode & version 3.6.6
    // =========================================================================
    console.log("\n[V366-04] Kiểm tra UI StudentRow (2 dòng mở đầu + rows={9}), Unicode 'Thầy/cô' & version 3.6.6...");
    const repoRoot = process.cwd();
    const studentRowSrc = fs.readFileSync(
      path.join(repoRoot, "src", "components", "final-project", "StudentRow.tsx"),
      "utf8"
    );
    assert.ok(
      studentRowSrc.includes("spck-clean-comment-preview") &&
        studentRowSrc.includes("line-clamp-2 leading-snug whitespace-pre-line"),
      "StudentRow preview phải bật whitespace-pre-line để xuống 2 dòng mở đầu rõ ràng"
    );
    assert.ok(
      /<textarea[\s\S]*?rows=\{9\}/.test(studentRowSrc),
      "Khung textarea bình luận SPCK trong StudentRow phải mở rộng lên rows={9}"
    );

    const pkgJson = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")
    );
    const { APP_VERSION_LABEL } = await import("../src/lib/app-version");
    const layoutSrc = fs.readFileSync(
      path.join(repoRoot, "src", "app", "layout.tsx"),
      "utf8"
    );
    const navbarSrc = fs.readFileSync(
      path.join(repoRoot, "src", "components", "top-navbar.tsx"),
      "utf8"
    );
    assert.match(String(pkgJson.version || ""), /^3\.(?:6\.(?:[6-9]|\d{2,})|[7-9]\.\d+|\d{2,}\.\d+)$/);
    assert.match(APP_VERSION_LABEL, /^v3\.(?:6\.(?:[6-9]|\d{2,})|[7-9]\.\d+|\d{2,}\.\d+)$/);
    assert.ok(
      /\(v3\.(?:6\.(?:[6-9]|\d{2,})|[7-9]\.\d+|\d{2,}\.\d+)\)/.test(layoutSrc) ||
        layoutSrc.includes("MindX Automation Bot (${APP_VERSION_LABEL})")
    );
    assert.ok(
      /MindX Bot v3\.(?:6\.(?:[6-9]|\d{2,})|[7-9]\.\d+|\d{2,}\.\d+)/.test(navbarSrc) ||
        navbarSrc.includes("MindX Bot {APP_VERSION_LABEL}")
    );

    assert.strictEqual(
      normalizeTeacherSelfReferenceToGiaoVien(
        "Thầy/cô khuyến khích em và thầy cô ghi nhận nỗ lực."
      ),
      "Giáo viên khuyến khích em và giáo viên ghi nhận nỗ lực."
    );
    console.log("  -> PASS [V366-04].");

    // =========================================================================
    // V366-05: Hồi quy toàn bộ 6 phát hiện Neon High Round 1 (V366-F01 -> V366-F06)
    // =========================================================================
    console.log("\n[V366-05] Kiểm tra hồi quy F01..F06 (Markdown '**', 'lưới/lười', ngoặc rỗng, 'Thầy/cô/cô bé', tên có dấu & viết hoa Dòng 2)...");
    // F01: Bold Markdown prefix & inline multi-bullet splitting (F06)
    const boldExtracted = extractRawBulletItems(
      "**Thiết kế trang chủ:** Bố cục Quán Cà Phê rõ ràng.\n**Tính năng:** Xử lý sự kiện mượt."
    );
    assert.deepStrictEqual(boldExtracted, [
      "Thiết kế trang chủ: Bố cục Quán Cà Phê rõ ràng.",
      "Tính năng: Xử lý sự kiện mượt.",
    ]);
    assert.ok(!formatSpckBulletSection("[ĐIỂM NỔI BẬT CỦA SẢN PHẨM]", boldExtracted).includes("**"));
    assert.deepStrictEqual(
      extractRawBulletItems("+ Dựng trang chủ. + Kết nối CSS."),
      ["Dựng trang chủ.", "Kết nối CSS."]
    );

    // F02: "lưới" (CSS Grid) vs "lười"
    assert.strictEqual(
      detectExplicitAttitudeNote([], "Cần căn chỉnh lại bố cục dạng lưới (CSS Grid) cho đều hơn."),
      false,
      "Từ kỹ thuật 'lưới' không được nhận nhầm thành 'lười'"
    );
    assert.strictEqual(
      detectExplicitAttitudeNote([], "Con còn hơi lười làm bài tập ở nhà."),
      true,
      "Từ 'lười' phải kích hoạt chế độ cho phép nhận xét thái độ"
    );

    // F03: Parenthesized suffixes should not leave empty () or ( - )
    assert.strictEqual(
      resolveCleanSpckHeaderTopic({
        rawProjectTitle: "Website Quán Cà Phê (Buổi 14)",
        fullName: "Lê Minh Tú",
        productNoun: "Website",
      }),
      "Website Quán Cà Phê"
    );
    assert.strictEqual(
      resolveCleanSpckHeaderTopic({
        rawProjectTitle: "Dự án: Website Tiệm Bánh (Buổi 12 - GĐ1)",
        fullName: "Lê Minh Tú",
        productNoun: "Website",
      }),
      "Website Tiệm Bánh"
    );

    // F04: COMPOUND_AFTER_THAY_CO_REGEX must preserve "cô bé", "cô chủ", "thầy đồ", "nhận thấy"
    assert.strictEqual(
      normalizeTeacherSelfReferenceToGiaoVien(
        "Nhân vật cô bé và cô chủ trong game gặp thầy đồ rất sinh động, giáo viên nhận thấy em tiến bộ."
      ),
      "Nhân vật cô bé và cô chủ trong game gặp thầy đồ rất sinh động, giáo viên nhận thấy em tiến bộ."
    );

    // F04 + E2E Session 14: standalone "Thầy"/"Cô" -> "Giáo viên", clean (Buổi 14) title, zero **
    mockPayload = {
      attitudeSummary: "Thầy đánh giá cao dự án cuối khóa của STUDENT_01.",
      productAndDesignEvaluation: "**Thiết kế giao diện:** Bố cục rõ ràng, trực quan.",
      technicalApplicationEvaluation: "+ Tiếp tục tối ưu hiệu năng khi chuyển màn hình.",
      presentationEvaluation: "Cô khen ngợi slide trình bày rất rõ ràng.",
    };
    const tuClassId = "VT-C4K-PTA14";
    const tuStuId = "STU_TU_01";
    studentRepo.upsert({
      studentId: tuStuId,
      classId: tuClassId,
      fullName: "Lê Minh Tú",
      isActive: 1,
    });
    const res14F04 = await SpckCommentGenerator.generateBatchSpckComments(
      { classId: tuClassId, sessionNumber: 14 },
      [
        {
          studentId: tuStuId,
          fullName: "Lê Minh Tú",
          projectTitle: "Website Quán Cà Phê (Buổi 14)",
          quickTags: ["🗣️ Trình bày tự tin, to rõ, mạch lạc"],
          teacherNote: "",
          includePresentation: true,
        },
      ]
    );
    const c14F04 = res14F04[0].formattedTeacherComment;
    assert.ok(c14F04.startsWith("Lê Minh Tú — Dự án: Website Quán Cà Phê.\n"), c14F04);
    assert.ok(!c14F04.includes("()"), c14F04);
    assert.ok(!c14F04.includes("**"), c14F04);
    assert.ok(!/(?<![\p{L}\p{N}_])(?:Thầy|Cô)(?![\p{L}\p{N}_])/u.test(c14F04), c14F04);
    assert.ok(c14F04.includes("Giáo viên đánh giá cao") && c14F04.includes("Giáo viên khen ngợi"), c14F04);

    // F05: Non-ASCII ending name ("Lê Minh Tú"), pronoun ("Con"), "chăm chỉ", "hăng hái/siêng năng"
    const s1Tu = stripGenericAttitudeClichéForStage1(
      "Lê Minh Tú đã thể hiện tinh thần học tập tập trung, nghiêm túc, chăm chỉ và hoàn thiện 12 màn hình PyQt6.",
      "Lê Minh Tú",
      "Lê Minh Tú",
      false,
      false
    );
    assert.ok(s1Tu.includes("12 màn hình PyQt6") && !/tập trung|nghiêm túc|chăm chỉ/i.test(s1Tu), s1Tu);

    const s1Con = stripGenericAttitudeClichéForStage1(
      "Con đã thể hiện tinh thần học tập rất tích cực để xây dựng trang chủ.",
      "Lê Minh Tú",
      "Lê Minh Tú",
      false,
      false
    );
    assert.ok(s1Con.includes("xây dựng trang chủ") && !/tích cực|tinh thần/i.test(s1Con), s1Con);

    const s1Sieng = stripGenericAttitudeClichéForStage1(
      "Lê Minh Tú học tập rất hăng hái và siêng năng.",
      "Lê Minh Tú",
      "Lê Minh Tú",
      false,
      false
    );
    assert.ok(!/hăng hái|siêng năng/i.test(s1Sieng), s1Sieng);

    // F06: Session 13 without prior Session 12 comparison keeps uppercase Line 2 start
    mockPayload = {
      attitudeSummary:
        "So với buổi 12, sản phẩm đã bổ sung thêm trang menu đồ uống và bố cục rõ ràng hơn.",
      productAndDesignEvaluation: "+ Hoàn thiện trang chủ với bố cục dạng lưới cân đối.",
      technicalApplicationEvaluation: "+ Bổ sung thêm các trang con cho thực đơn.",
      presentationEvaluation: "",
    };
    const res13F06 = await SpckCommentGenerator.generateBatchSpckComments(
      { classId: jsbClassId, sessionNumber: 13 },
      [
        {
          studentId: "STU_BAO",
          fullName: "Phạm Gia Bảo",
          projectTitle: "Website Tiệm Bánh (Buổi 12 - GĐ1)",
          localFolderPath: jsbStuDir,
          attachments: [
            path.join(jsbStuDir, "index.html"),
            path.join(jsbStuDir, "style.css"),
          ],
          quickTags: ["✅ Đã hoàn thiện luồng chính"],
          teacherNote: "Cần căn chỉnh lại bố cục dạng lưới (CSS Grid) cho đều hơn.",
          includePresentation: false,
        },
      ]
    );
    const line2F06 = res13F06[0].formattedTeacherComment.split("\n")[1] || "";
    assert.ok(
      /^\p{Lu}/u.test(line2F06) && res13F06[0].formattedTeacherComment.startsWith("Phạm Gia Bảo — Dự án: Website Tiệm Bánh.\n"),
      `Dòng 2 sau khi cắt so sánh B12 giả phải viết hoa chữ cái đầu: '${line2F06}'`
    );
    console.log("  -> PASS [V366-05].");

    // =========================================================================
    // V366-06: Hồi quy lỗi thực tế VT-C4K-GI34 (lastVerifiedAt chặn WAITING_APPROVAL,
    //          Session 14 VERIFIED gọi lãng phí Gemini, và opt-in allowOverwriteVerified + concurrent guard)
    // =========================================================================
    console.log(
      "\n[V366-06] Kiểm tra hồi quy GI34 (demoted WAITING_APPROVAL có lastVerifiedAt, pre-call skip VERIFIED = 0 Gemini call, allowOverwriteVerified + Rule 4 + concurrent edit)..."
    );
    const { POST: spckGenerateAiPost } = await import("../src/app/api/spck/generate-ai/route");
    const { POST: s14GenerateAiPost } = await import(
      "../src/app/api/spck/session14-eval/generate-ai/route"
    );
    const makeLocalPost = (url: string, body: unknown) =>
      new Request(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          host: "127.0.0.1:3000",
          origin: "http://127.0.0.1:3000",
        },
        body: JSON.stringify(body),
      });

    const giClassId = "VT-C4K-GI34";
    const giDemotedId = "GI34_DEMOTED";
    const giVerifiedId = "GI34_VERIFIED";
    const giSavingId = "GI34_SAVING";
    for (const [id, name] of [
      [giDemotedId, "Đỗ Tấn Phát"],
      [giVerifiedId, "Võ Hải Nhật Khang"],
      [giSavingId, "Hoàng Huy Thuận"],
    ]) {
      studentRepo.upsert({
        studentId: id,
        classId: giClassId,
        fullName: name,
        isActive: 1,
      });
    }

    const giThumbPath = path.join(tempRoot, "gi34_thumb.png");
    fs.writeFileSync(
      giThumbPath,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
        "base64"
      )
    );

    // Seed GI34_DEMOTED: verified yesterday, then teacher edited Quick Tags today -> draftStatus = WAITING_APPROVAL while lastVerifiedAt remains non-null
    spckSessionRepo.saveSessionDraft({
      classId: giClassId,
      studentId: giDemotedId,
      sessionNumber: 14,
      localFolderPath: stuDir,
      thumbnailPath: giThumbPath,
      screenshotsJson: JSON.stringify([giThumbPath]),
      isConfirmedByTeacher: 1,
      projectTitle: "Game Phiêu Lưu Mê Cung - Đỗ Tấn Phát",
      teacherComment: "Nhận xét cũ hôm qua",
      quickTagsJson: JSON.stringify(["✅ Đã hoàn thiện luồng chính"]),
      draftStatus: "WAITING_APPROVAL",
    });
    const appDemoted = spckSessionRepo.approveSessionDraft(giClassId, giDemotedId, 14);
    assert.strictEqual(appDemoted.success, true, appDemoted.reason || "approveSessionDraft failed");
    spckUploadRepo.markVerified(
      giClassId,
      giDemotedId,
      appDemoted.record.approvedContentHash,
      14,
      "LMS_GI34_DEMOTED"
    );
    // Teacher edits Quick Tags today -> demotes to WAITING_APPROVAL, preserves lastVerifiedAt
    const demotedAfterTagEdit = spckSessionRepo.saveSessionDraft({
      classId: giClassId,
      studentId: giDemotedId,
      sessionNumber: 14,
      quickTagsJson: JSON.stringify([
        "🗣️ Trình bày tự tin, to rõ, mạch lạc",
        "✅ Đã hoàn thiện luồng chính",
      ]),
    });
    assert.strictEqual(demotedAfterTagEdit.record.draftStatus, "WAITING_APPROVAL");
    assert.strictEqual(demotedAfterTagEdit.record.approvedContentHash, "");
    assert.ok(
      Boolean(demotedAfterTagEdit.record.lastVerifiedAt),
      "Historical lastVerifiedAt phải được giữ nguyên sau khi hạ về WAITING_APPROVAL"
    );

    // Seed GI34_VERIFIED: VERIFIED yesterday (both SPCK S14 & Session 14 eval)
    spckSessionRepo.saveSessionDraft({
      classId: giClassId,
      studentId: giVerifiedId,
      sessionNumber: 14,
      localFolderPath: stuDir,
      thumbnailPath: giThumbPath,
      screenshotsJson: JSON.stringify([giThumbPath]),
      isConfirmedByTeacher: 1,
      projectTitle: "Game Chiến Binh Rồng - Võ Hải Nhật Khang",
      teacherComment: "Nhận xét SPCK đã nộp hôm qua",
      quickTagsJson: JSON.stringify(["🗣️ Trình bày tự tin, to rõ, mạch lạc"]),
      draftStatus: "WAITING_APPROVAL",
    });
    const appVer = spckSessionRepo.approveSessionDraft(giClassId, giVerifiedId, 14);
    assert.strictEqual(appVer.success, true, appVer.reason || "approveSessionDraft failed");
    spckUploadRepo.markVerified(
      giClassId,
      giVerifiedId,
      appVer.record.approvedContentHash,
      14,
      "LMS_GI34_VER"
    );
    const verLastVerifiedAtBefore = spckSessionRepo.findOne(giClassId, giVerifiedId, 14)!.lastVerifiedAt;
    assert.ok(verLastVerifiedAtBefore);

    session14EvalRepo.saveDraft({
      classId: giClassId,
      studentId: giVerifiedId,
      demoScores: {
        algorithm: 1.375,
        creativity: 0.875,
        communication: 0.5,
        problemSolving: 0.75,
        computerSkills: 0.75,
      },
      learnedFromMindx:
        "Về kiến thức chuyên môn:\nKhang học tốt.\nKết quả đánh giá:\n- Điểm Demo: 4.25/5.0\n- Điểm Năng lực: 4.44/5.0\nVề kỹ năng mềm:\nTự tin.\nNhận xét cá nhân:\nRất tốt.",
      suggestionsFromMindx: "Tiếp tục phát huy.",
      futureDirection: "Khuyến khích lên khóa tiếp theo.",
      teacherNote: "Hoàn thành tốt sản phẩm cuối khóa.",
    });
    const appS14Ver = session14EvalRepo.approveDraft(giClassId, giVerifiedId);
    assert.strictEqual(appS14Ver.success, true);
    session14EvalRepo.markVerified(giClassId, giVerifiedId, appS14Ver.record.contentHash);
    const s14VerBefore = session14EvalRepo.findOne(giClassId, giVerifiedId)!;
    assert.strictEqual(s14VerBefore.status, "VERIFIED");
    assert.ok(s14VerBefore.contentHash);
    assert.ok(s14VerBefore.verifiedAt);

    // Seed GI34_SAVING: currently SAVING
    spckSessionRepo.saveSessionDraft({
      classId: giClassId,
      studentId: giSavingId,
      sessionNumber: 14,
      isConfirmedByTeacher: 1,
      projectTitle: "Game Đua Xe - Hoàng Huy Thuận",
      teacherComment: "Đang nộp lên LMS",
      quickTagsJson: JSON.stringify(["✅ Đã hoàn thiện luồng chính"]),
    });
    db.prepare(
      `UPDATE spck_session_submissions SET draftStatus = 'SAVING', approvedContentHash = 'HASH_SAVING'
       WHERE classId = ? AND studentId = ? AND sessionNumber = 14`
    ).run(giClassId, giSavingId);

    // 1) Demoted WAITING_APPROVAL SPCK row with historical lastVerifiedAt MUST regenerate cleanly!
    //    Meanwhile VERIFIED row with default allowOverwriteVerified=false MUST skip with 0 Gemini calls & skippedBecauseVerified=true!
    let geminiCallCount = 0;
    GoogleGenerativeAI.prototype.getGenerativeModel = function () {
      return {
        generateContent: async () => {
          geminiCallCount += 1;
          return {
            response: {
              text: () =>
                JSON.stringify({
                  attitudeSummary: "Dự án hoàn thiện trọn vẹn với hệ thống màn chơi mượt mà.",
                  productAndDesignEvaluation: "+ Nhân vật, bản đồ và hệ thống tính điểm hoạt động ổn định.",
                  technicalApplicationEvaluation: "+ Có thể mở rộng thêm màn chơi thử thách ở khóa tiếp theo.",
                  presentationEvaluation: "+ Trình bày tự tin, minh họa trực tiếp sản phẩm rõ ràng.",
                }),
            },
          };
        },
      } as any;
    };

    const giDefaultSpckRes = await spckGenerateAiPost(
      makeLocalPost("http://127.0.0.1:3000/api/spck/generate-ai", {
        classId: giClassId,
        sessionNumber: 14,
        students: [
          {
            studentId: giDemotedId,
            quickTags: ["🗣️ Trình bày tự tin, to rõ, mạch lạc", "✅ Đã hoàn thiện luồng chính"],
            teacherNote: "Cập nhật nhận xét sau khi sửa thẻ đánh giá.",
            includePresentation: true,
          },
          {
            studentId: giVerifiedId,
            quickTags: ["🗣️ Trình bày tự tin, to rõ, mạch lạc"],
            teacherNote: "Không nên gọi AI vì đang VERIFIED.",
            includePresentation: true,
          },
        ],
      })
    );
    const giDefaultSpckJson = await giDefaultSpckRes.json();
    assert.strictEqual(giDefaultSpckJson.success, true);
    assert.strictEqual(
      geminiCallCount,
      1,
      "[GI34-01] Chỉ gọi Gemini đúng 1 lần cho GI34_DEMOTED (0 lần cho GI34_VERIFIED)!"
    );
    const demotedAiOut = giDefaultSpckJson.results.find((r: any) => r.studentId === giDemotedId);
    const verifiedSkipOut = giDefaultSpckJson.results.find((r: any) => r.studentId === giVerifiedId);
    assert.strictEqual(
      Boolean(demotedAiOut.staleIgnored),
      false,
      "[GI34-01] Dòng WAITING_APPROVAL đã hạ trạng thái có lastVerifiedAt lịch sử KHÔNG được bị chặn staleIgnored!"
    );
    assert.ok(
      demotedAiOut.formattedTeacherComment.includes("hệ thống màn chơi mượt mà"),
      "[GI34-01] Phải lưu nhận xét AI mới cho dòng WAITING_APPROVAL có lastVerifiedAt lịch sử"
    );
    const demotedDbAfter = spckSessionRepo.findOne(giClassId, giDemotedId, 14)!;
    assert.strictEqual(demotedDbAfter.draftStatus, "WAITING_APPROVAL");
    assert.strictEqual(demotedDbAfter.approvedContentHash, "");
    assert.ok(demotedDbAfter.lastVerifiedAt, "Phải giữ nguyên mốc lịch sử lastVerifiedAt");

    assert.strictEqual(verifiedSkipOut.staleIgnored, true);
    assert.strictEqual(
      verifiedSkipOut.skippedBecauseVerified,
      true,
      "[GI34-01] Dòng VERIFIED bị bỏ qua mặc định phải gắn skippedBecauseVerified = true"
    );
    assert.strictEqual(
      spckSessionRepo.findOne(giClassId, giVerifiedId, 14)!.draftStatus,
      "VERIFIED"
    );

    // 2) Default allowOverwriteVerified=false on VERIFIED Session 14 eval MUST skip BEFORE calling Gemini (0 calls!)
    geminiCallCount = 0;
    const giDefaultS14Res = await s14GenerateAiPost(
      makeLocalPost("http://127.0.0.1:3000/api/spck/session14-eval/generate-ai", {
        classId: giClassId,
        students: [
          {
            studentId: giVerifiedId,
            teacherNote: "Kiểm tra bỏ qua VERIFIED trước khi gọi Gemini.",
          },
        ],
      })
    );
    const giDefaultS14Json = await giDefaultS14Res.json();
    assert.strictEqual(giDefaultS14Json.success, true);
    assert.strictEqual(
      geminiCallCount,
      0,
      "[GI34-02] Session 14 eval đang VERIFIED với allowOverwriteVerified=false tuyệt đối KHÔNG được gọi Gemini (0 call)!"
    );
    assert.strictEqual(giDefaultS14Json.results[0].status, "CONFLICT");
    assert.strictEqual(giDefaultS14Json.results[0].preservedExisting, true);
    assert.strictEqual(giDefaultS14Json.results[0].skippedBecauseVerified, true);
    assert.match(
      giDefaultS14Json.results[0].errorMessage,
      /VERIFIED.*Giữ nguyên bản hiện tại/i
    );
    const s14StillVer = session14EvalRepo.findOne(giClassId, giVerifiedId)!;
    assert.strictEqual(s14StillVer.status, "VERIFIED");
    assert.strictEqual(s14StillVer.contentHash, s14VerBefore.contentHash);
    assert.strictEqual(s14StillVer.verifiedAt, s14VerBefore.verifiedAt);

    // 3) Explicit allowOverwriteVerified=true on VERIFIED SPCK + SAVING row:
    //    - VERIFIED regenerates cleanly -> WAITING_APPROVAL, approvedContentHash='', spck_uploads.contentHash='', lastVerifiedAt preserved!
    //    - SAVING is STILL blocked with 0 Gemini calls!
    geminiCallCount = 0;
    const giOverwriteSpckRes = await spckGenerateAiPost(
      makeLocalPost("http://127.0.0.1:3000/api/spck/generate-ai", {
        classId: giClassId,
        sessionNumber: 14,
        allowOverwriteVerified: true,
        students: [
          {
            studentId: giVerifiedId,
            allowOverwriteVerified: true,
            quickTags: ["🗣️ Trình bày tự tin, to rõ, mạch lạc"],
            teacherNote: "Giáo viên xác nhận cho AI soạn lại bản đã nộp.",
            includePresentation: true,
          },
          {
            studentId: giSavingId,
            allowOverwriteVerified: true,
            quickTags: ["✅ Đã hoàn thiện luồng chính"],
            teacherNote: "Đang SAVING tuyệt đối không được ghi đè.",
          },
        ],
      })
    );
    const giOverwriteSpckJson = await giOverwriteSpckRes.json();
    assert.strictEqual(giOverwriteSpckJson.success, true);
    assert.strictEqual(
      geminiCallCount,
      1,
      "[GI34-03] Chỉ gọi Gemini cho GI34_VERIFIED (0 lần cho GI34_SAVING)!"
    );
    const verRegenOut = giOverwriteSpckJson.results.find((r: any) => r.studentId === giVerifiedId);
    const savingSkipOut = giOverwriteSpckJson.results.find((r: any) => r.studentId === giSavingId);
    assert.strictEqual(Boolean(verRegenOut.staleIgnored), false);
    assert.strictEqual(verRegenOut.status, "WAITING_APPROVAL");
    const verSpckAfter = spckSessionRepo.findOne(giClassId, giVerifiedId, 14)!;
    const verSharedAfter = spckUploadRepo.findOne(giClassId, giVerifiedId)!;
    assert.strictEqual(verSpckAfter.draftStatus, "WAITING_APPROVAL");
    assert.strictEqual(verSpckAfter.approvedContentHash, "");
    assert.strictEqual(verSharedAfter.contentHash, "");
    assert.strictEqual(
      verSharedAfter.verifiedAt,
      null,
      "[GI34-P2-01] Khi hạ VERIFIED -> WAITING_APPROVAL (updateSharedPool: true) phải xóa sạch spck_uploads.verifiedAt"
    );
    assert.strictEqual(
      verSpckAfter.lastVerifiedAt,
      verLastVerifiedAtBefore,
      "[GI34-03] Phải bảo toàn mốc lịch sử lastVerifiedAt sau khi AI soạn lại bản VERIFIED"
    );
    assert.strictEqual(savingSkipOut.staleIgnored, true);
    assert.strictEqual(Boolean(savingSkipOut.skippedBecauseVerified), false);
    assert.strictEqual(spckSessionRepo.findOne(giClassId, giSavingId, 14)!.draftStatus, "SAVING");

    // 4) Explicit allowOverwriteVerified=true on VERIFIED Session 14 eval -> demotes to WAITING_APPROVAL, contentHash='', verifiedAt=null!
    geminiCallCount = 0;
    GoogleGenerativeAI.prototype.getGenerativeModel = function () {
      return {
        generateContent: async () => {
          geminiCallCount += 1;
          return {
            response: {
              text: () =>
                JSON.stringify({
                  knowledgeParagraph1: "Trong khóa học, giáo viên ghi nhận STUDENT_SHORT_01 tiếp thu tốt các kiến thức GameMaker.",
                  knowledgeParagraph2: "STUDENT_SHORT_01 cần tiếp tục rèn luyện kiểm thử kỹ logic va chạm trong game.",
                  knowledgeParagraph3: "Đối với dự án cuối khóa, STUDENT_SHORT_01 hoàn thiện đầy đủ màn chơi và âm thanh.",
                  softSkillsParagraph1: "STUDENT_SHORT_01 hợp tác tích cực với giáo viên trong suốt khóa học.",
                  softSkillsParagraph2: "Trong phần thuyết trình, slide của STUDENT_SHORT_01 rõ ràng và mạch lạc.",
                  personalParagraph1: "Giáo viên đánh giá cao nỗ lực hoàn thiện sản phẩm của STUDENT_SHORT_01.",
                  personalParagraph2: "Giáo viên khuyến khích STUDENT_SHORT_01 tiếp tục phát huy tinh thần chủ động.",
                  suggestionsFromMindx: "Giáo viên khuyến khích STUDENT_SHORT_01 duy trì thói quen kiểm thử kỹ mã nguồn trước khi hoàn thiện sản phẩm.",
                  futureDirection: "STUDENT_SHORT_01 có nền tảng tốt và sẵn sàng bước sang các khóa học lập trình nâng cao tiếp theo.",
                }),
            },
          };
        },
      } as any;
    };
    const giOverwriteS14Res = await s14GenerateAiPost(
      makeLocalPost("http://127.0.0.1:3000/api/spck/session14-eval/generate-ai", {
        classId: giClassId,
        allowOverwriteVerified: true,
        students: [
          {
            studentId: giVerifiedId,
            allowOverwriteVerified: true,
            teacherNote: "Soạn lại Thư tổng kết 3 phần sau khi giáo viên xác nhận.",
          },
        ],
      })
    );
    const giOverwriteS14Json = await giOverwriteS14Res.json();
    assert.strictEqual(giOverwriteS14Json.success, true);
    assert.strictEqual(geminiCallCount, 1);
    assert.strictEqual(giOverwriteS14Json.results[0].status, "SUCCESS");
    const s14AfterRegen = session14EvalRepo.findOne(giClassId, giVerifiedId)!;
    assert.strictEqual(s14AfterRegen.status, "WAITING_APPROVAL");
    assert.strictEqual(s14AfterRegen.contentHash, "");
    assert.strictEqual(
      s14AfterRegen.verifiedAt,
      null,
      "[GI34-04] Khi hạ VERIFIED -> WAITING_APPROVAL phải xóa sạch verifiedAt (Rule 4)"
    );
    assert.ok(s14AfterRegen.draftVersion > s14VerBefore.draftVersion);

    // 5) Concurrent edit guard when allowOverwriteVerified=true (BOTH SPCK & Session 14 eval MUST abort on concurrent draftVersion bump!)
    // Re-verify GI34_VERIFIED for both SPCK and Session 14 eval first
    const reAppSpck = spckSessionRepo.approveSessionDraft(giClassId, giVerifiedId, 14);
    assert.strictEqual(reAppSpck.success, true);
    spckUploadRepo.markVerified(giClassId, giVerifiedId, reAppSpck.record.approvedContentHash, 14, "LMS_GI34_VER2");
    const reAppS14 = session14EvalRepo.approveDraft(giClassId, giVerifiedId);
    assert.strictEqual(reAppS14.success, true);
    session14EvalRepo.markVerified(giClassId, giVerifiedId, reAppS14.record.contentHash);

    // 5a) Concurrent edit during SPCK AI with allowOverwriteVerified=true
    let enteredSpckAi!: () => void;
    let releaseSpckAi!: () => void;
    const enteredSpckPromise = new Promise<void>((r) => (enteredSpckAi = r));
    const pauseSpckPromise = new Promise<void>((r) => (releaseSpckAi = r));
    GoogleGenerativeAI.prototype.getGenerativeModel = function () {
      return {
        generateContent: async () => {
          enteredSpckAi();
          await pauseSpckPromise;
          return {
            response: {
              text: () =>
                JSON.stringify({
                  attitudeSummary: "STALE_SPCK_AI_TEXT sản phẩm hoàn thiện khá đầy đủ.",
                  productAndDesignEvaluation: "+ STALE_PRODUCT đã hoàn thiện màn chơi và giao diện chính.",
                  technicalApplicationEvaluation: "+ STALE_TECH cần tối ưu thêm hiệu ứng âm thanh.",
                  presentationEvaluation: "+ STALE_PRES trình bày rõ ràng nội dung dự án.",
                }),
            },
          };
        },
      } as any;
    };
    const pendingSpckRace = SpckCommentGenerator.generateBatchSpckComments(
      { classId: giClassId, sessionNumber: 14, allowOverwriteVerified: true },
      [
        {
          studentId: giVerifiedId,
          fullName: "Võ Hải Nhật Khang",
          allowOverwriteVerified: true,
          quickTags: ["🗣️ Trình bày tự tin, to rõ, mạch lạc"],
          teacherNote: "Kiểm tra race allowOverwriteVerified.",
          includePresentation: true,
        },
      ]
    );
    await enteredSpckPromise;
    spckSessionRepo.saveSessionDraft({
      classId: giClassId,
      studentId: giVerifiedId,
      sessionNumber: 14,
      teacherComment: "TEACHER_CONCURRENT_SPCK_EDIT",
    });
    releaseSpckAi();
    const spckRaceOut = await pendingSpckRace;
    assert.strictEqual(
      spckRaceOut[0].staleIgnored,
      true,
      "[GI34-05a] Sửa đồng thời khi allowOverwriteVerified=true phải bị chặn staleIgnored=true!"
    );
    assert.strictEqual(
      spckSessionRepo.findOne(giClassId, giVerifiedId, 14)!.teacherComment,
      "TEACHER_CONCURRENT_SPCK_EDIT"
    );

    // 5b) Concurrent edit during Session 14 Eval AI with allowOverwriteVerified=true
    let enteredS14Ai!: () => void;
    let releaseS14Ai!: () => void;
    const enteredS14Promise = new Promise<void>((r) => (enteredS14Ai = r));
    const pauseS14Promise = new Promise<void>((r) => (releaseS14Ai = r));
    GoogleGenerativeAI.prototype.getGenerativeModel = function () {
      return {
        generateContent: async () => {
          enteredS14Ai();
          await pauseS14Promise;
          return {
            response: {
              text: () =>
                JSON.stringify({
                  knowledgeParagraph1: "STALE_1",
                  knowledgeParagraph2: "STALE_2",
                  knowledgeParagraph3: "STALE_3",
                  softSkillsParagraph1: "STALE_4",
                  softSkillsParagraph2: "STALE_5",
                  personalParagraph1: "STALE_6",
                  personalParagraph2: "STALE_7",
                  suggestionsFromMindx: "STALE_SUGG",
                  futureDirection: "STALE_FUTURE",
                }),
            },
          };
        },
      } as any;
    };
    const verS14ForRace = session14EvalRepo.findOne(giClassId, giVerifiedId)!;
    assert.strictEqual(verS14ForRace.status, "VERIFIED");
    const pendingS14Race = Session14CourseSummaryGenerator.generateBatch(
      giClassId,
      [
        {
          studentId: giVerifiedId,
          fullName: "Võ Hải Nhật Khang",
          expectedVersion: verS14ForRace.draftVersion,
          allowOverwriteVerified: true,
          teacherNote: "Kiểm tra race S14 allowOverwriteVerified.",
        },
      ],
      { allowOverwriteVerified: true }
    );
    await enteredS14Promise;
    session14EvalRepo.saveDraft({
      classId: giClassId,
      studentId: giVerifiedId,
      futureDirection: "TEACHER_CONCURRENT_S14_FUTURE",
    });
    releaseS14Ai();
    const s14RaceOut = await pendingS14Race;
    assert.strictEqual(
      s14RaceOut[0].status,
      "CONFLICT",
      "[GI34-05b] Sửa đồng thời khi allowOverwriteVerified=true phải trả về CONFLICT!"
    );
    assert.strictEqual(
      Boolean(s14RaceOut[0].skippedBecauseVerified),
      false,
      "[GI34-05b] Xung đột sửa đồng thời không được gắn nhầm skippedBecauseVerified!"
    );
    assert.strictEqual(
      session14EvalRepo.findOne(giClassId, giVerifiedId)!.futureDirection,
      "TEACHER_CONCURRENT_S14_FUTURE"
    );

    // 6) [P1-01] Stale caller expectedVersion MUST be rejected BEFORE calling Gemini AND before route auto-mutations!
    const { buildEnrichedClassSpckRecords } = await import("../src/lib/spck/spck-list-helpers");
    const tabBBefore = spckSessionRepo.findOne(giClassId, giVerifiedId, 14)!;
    const staleExpectedVerFromTabA = tabBBefore.draftVersion;
    const tabBEdit = spckSessionRepo.saveSessionDraft({
      classId: giClassId,
      studentId: giVerifiedId,
      sessionNumber: 14,
      projectTitle: "GI-34 - Võ Hải Nhật Khang",
      teacherComment: "TEACHER_TAB_B_EDIT",
      quickTagsJson: JSON.stringify([]),
      draftStatus: "WAITING_APPROVAL",
    });
    assert.ok(tabBEdit.record.draftVersion > staleExpectedVerFromTabA);
    const tabBVersionAfterEdit = tabBEdit.record.draftVersion;

    geminiCallCount = 0;
    GoogleGenerativeAI.prototype.getGenerativeModel = function () {
      return {
        generateContent: async () => {
          geminiCallCount += 1;
          return {
            response: {
              text: () =>
                JSON.stringify({
                  attitudeSummary: "SHOULD_NEVER_RUN_STALE_VERSION",
                  productAndDesignEvaluation: "+ SHOULD_NEVER_RUN_PRODUCT",
                  technicalApplicationEvaluation: "+ SHOULD_NEVER_RUN_TECH",
                  presentationEvaluation: "+ SHOULD_NEVER_RUN_PRES",
                }),
            },
          };
        },
      } as any;
    };
    const staleVerRouteRes = await spckGenerateAiPost(
      makeLocalPost("http://127.0.0.1:3000/api/spck/generate-ai", {
        classId: giClassId,
        sessionNumber: 14,
        allowOverwriteVerified: true,
        autoSuggestQuickTags: true,
        students: [
          {
            studentId: giVerifiedId,
            expectedVersion: staleExpectedVerFromTabA,
            quickTags: ["🗣️ Trình bày tự tin, to rõ, mạch lạc"],
            teacherNote: "Tab A stale overwrite attempt.",
            includePresentation: true,
          },
        ],
      })
    );
    const staleVerRouteJson = await staleVerRouteRes.json();
    assert.strictEqual(staleVerRouteJson.success, true);
    assert.strictEqual(
      geminiCallCount,
      0,
      "[GI34-P1-01] expectedVersion cũ phải bị chặn TRƯỚC khi gọi Gemini (0 Gemini calls)!"
    );
    assert.strictEqual(staleVerRouteJson.results[0].staleIgnored, true);
    assert.strictEqual(Boolean(staleVerRouteJson.results[0].skippedBecauseVerified), false);
    const afterStaleVerSession = spckSessionRepo.findOne(giClassId, giVerifiedId, 14)!;
    assert.strictEqual(
      afterStaleVerSession.teacherComment,
      "TEACHER_TAB_B_EDIT",
      "[GI34-P1-01] Phải giữ nguyên 100% bản sửa của Tab B!"
    );
    assert.strictEqual(
      afterStaleVerSession.draftVersion,
      tabBVersionAfterEdit,
      "[GI34-P1-01] Route tuyệt đối không được auto-mutate projectTitle/quickTagsJson khi expectedVersion đã cũ!"
    );

    // 7) [P2-01] Demoting VERIFIED SPCK row with updateSharedPool: false MUST ALSO clear spck_uploads.verifiedAt & buildEnrichedClassSpckRecords().verifiedAt!
    const reAppP2 = spckSessionRepo.approveSessionDraft(giClassId, giVerifiedId, 14);
    assert.strictEqual(reAppP2.success, true, reAppP2.reason || "reAppP2 failed");
    spckUploadRepo.markVerified(
      giClassId,
      giVerifiedId,
      reAppP2.record.approvedContentHash,
      14,
      "LMS_GI34_P2_01"
    );
    assert.ok(
      spckUploadRepo.findOne(giClassId, giVerifiedId)!.verifiedAt,
      "[GI34-P2-01] Precondition: verifiedAt phải khác null khi đang VERIFIED"
    );
    const demoteNoShared = spckSessionRepo.saveSessionDraft({
      classId: giClassId,
      studentId: giVerifiedId,
      sessionNumber: 14,
      teacherComment: "Nhận xét mới sau khi hạ với updateSharedPool=false",
      draftStatus: "WAITING_APPROVAL",
      updateSharedPool: false,
    });
    assert.strictEqual(demoteNoShared.record.draftStatus, "WAITING_APPROVAL");
    assert.strictEqual(demoteNoShared.record.approvedContentHash, "");
    assert.ok(
      demoteNoShared.record.lastVerifiedAt,
      "[GI34-P2-01] Mốc lịch sử lastVerifiedAt trên spck_session_submissions vẫn phải được bảo toàn"
    );
    const sharedAfterNoSharedDemote = spckUploadRepo.findOne(giClassId, giVerifiedId)!;
    assert.strictEqual(sharedAfterNoSharedDemote.status, "WAITING_APPROVAL");
    assert.strictEqual(sharedAfterNoSharedDemote.contentHash, "");
    assert.strictEqual(
      sharedAfterNoSharedDemote.verifiedAt,
      null,
      "[GI34-P2-01] Khi hạ VERIFIED -> WAITING_APPROVAL với updateSharedPool=false phải xóa sạch spck_uploads.verifiedAt!"
    );
    const enrichedAfterNoShared = buildEnrichedClassSpckRecords(giClassId, 14).find(
      (r: any) => r.studentId === giVerifiedId
    );
    assert.strictEqual(
      (enrichedAfterNoShared as any)?.verifiedAt ?? null,
      null,
      "[GI34-P2-01] buildEnrichedClassSpckRecords().verifiedAt phải bằng null sau khi hạ VERIFIED!"
    );

    console.log("  -> PASS [V366-06].");

    console.log("\n✅ TẤT CẢ 6/6 NHÓM KIỂM THỬ v3.6.6 + GI34 ĐỀU PASS 100%!");
  } finally {
    GoogleGenerativeAI.prototype.getGenerativeModel = origGetModel;
    try {
      getDb().close();
    } catch {
      // ignore
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("❌ TEST FAILED:", err);
  process.exitCode = 1;
});
