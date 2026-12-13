import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-resubmitted-v398-"));
  const tmpDbPath = path.join(tmpRoot, "test.db");
  const tmpDataDir = path.join(tmpRoot, "data");
  const tmpConfigDir = path.join(tmpDataDir, "config");
  fs.mkdirSync(tmpConfigDir, { recursive: true });

  process.env.MINDX_DB_PATH = tmpDbPath;
  process.env.MINDX_DATA_DIR = tmpDataDir;
  process.env.MINDX_CONFIG_DIR = tmpConfigDir;

  const {
    closeDb,
    studentRepo,
    scoreMatrixRepo,
    homeworkSubmissionRepo,
    computeHomeworkContentHash,
    computeSubmissionVersionToken,
  } = await import("../src/lib/db/sqlite");
  const {
    ScoreScraper,
    isLmsSubmittedStatus,
  } = await import("../src/lib/playwright/scrape-scores");
  const { SubmissionDownloader } = await import("../src/lib/playwright/download-submissions");
  const { GET: getSubmissionsRoute } = await import(
    "../src/app/api/homework-grader/submissions/route"
  );
  const { POST: approveSubmissionsRoute } = await import(
    "../src/app/api/homework-grader/approve/route"
  );
  const { computeAdminClassAudits } = await import(
    "../src/lib/admin-center/admin-lms-scanner"
  );
  const {
    HomeworkAiGrader,
    extractTeacherCallName,
    polishTeacherFeedbackHtml,
    sanitizeFeedbackHtml,
  } = await import("../src/lib/gemini/homework-grader");
  const geminiClientMod = await import("../src/lib/gemini/client");
  const { HomeworkGradeWorker } = await import("../src/lib/playwright/grade-worker");
  const {
    setLmsBootstrapHandlerForTest,
    setLmsHttpTransportForTest,
  } = await import("../src/lib/lms/lms-http-client");
  const { BrowserManager } = await import("../src/lib/playwright/browser-manager");
  const { authService } = await import("../src/lib/playwright/auth");
  const { LmsHelpers } = await import("../src/lib/playwright/lms-helpers");
  const { chromium } = await import("playwright");

  let mockBrowser: any = null;

  const testClassId = "VT-C4K-GI38-TEST";
  const testTempSubDir = path.join(process.cwd(), "temp_submissions", testClassId);

  try {
    console.log("🚀 Bắt đầu bộ kiểm thử hồi quy trạng thái RE_SUBMITTED (v3.9.7+)...");

    // =========================================================================
    // [RESUB-01] Helper isLmsSubmittedStatus & parseScoreCell DOM fallback
    // =========================================================================
    assert.equal(isLmsSubmittedStatus("SUBMITTED"), true);
    assert.equal(isLmsSubmittedStatus("RE_SUBMITTED"), true);
    assert.equal(isLmsSubmittedStatus("RESUBMITTED"), true);
    assert.equal(isLmsSubmittedStatus(" re_submitted "), true);
    assert.equal(isLmsSubmittedStatus("MARKED"), false);
    assert.equal(isLmsSubmittedStatus("REDO"), false);
    assert.equal(isLmsSubmittedStatus("IN_PROGRESS"), false);
    assert.equal(isLmsSubmittedStatus(""), false);
    assert.equal(isLmsSubmittedStatus(null), false);

    assert.equal(
      ScoreScraper.parseScoreCell("Re-submitted", "col1", 1).status,
      "SUBMITTED_UNGRADED"
    );
    assert.equal(
      ScoreScraper.parseScoreCell("Resubmitted", "col1", 1).status,
      "SUBMITTED_UNGRADED"
    );
    const reSubWithOldZero = ScoreScraper.parseScoreCell("RE_SUBMITTED 0/100", "col1", 1);
    assert.equal(reSubWithOldZero.status, "SUBMITTED_UNGRADED");
    assert.equal(reSubWithOldZero.score, null);
    assert.equal(
      ScoreScraper.parseScoreCell("Đã nộp lại", "col1", 1).status,
      "SUBMITTED_UNGRADED"
    );
    assert.equal(
      ScoreScraper.parseScoreCell("Chưa nộp", "col1", 1).status,
      "NOT_SUBMITTED"
    );
    assert.equal(
      ScoreScraper.parseScoreCell("Chưa nộp lại", "col1", 1).status,
      "REDO_REQUESTED"
    );
    assert.equal(
      ScoreScraper.parseScoreCell("Not resubmitted", "col1", 1).status,
      "REDO_REQUESTED"
    );
    assert.equal(
      ScoreScraper.parseScoreCell("Not re-submitted", "col1", 1).status,
      "REDO_REQUESTED"
    );
    assert.equal(
      ScoreScraper.parseScoreCell("Not re_submitted", "col1", 1).status,
      "REDO_REQUESTED"
    );
    assert.equal(
      ScoreScraper.parseScoreCell("Request resubmit", "col1", 1).status,
      "REDO_REQUESTED"
    );
    assert.equal(
      ScoreScraper.parseScoreCell("Request re-submit", "col1", 1).status,
      "REDO_REQUESTED"
    );
    assert.equal(
      ScoreScraper.parseScoreCell("Yêu cầu làm lại", "col1", 1).status,
      "REDO_REQUESTED"
    );
    assert.equal(
      ScoreScraper.parseScoreCell("Yêu cầu nộp lại", "col1", 1).status,
      "REDO_REQUESTED"
    );
    assert.equal(
      ScoreScraper.parseScoreCell("Yêu cầu học sinh nộp lại", "col1", 1).status,
      "REDO_REQUESTED"
    );
    assert.equal(
      ScoreScraper.parseScoreCell("Cần nộp lại", "col1", 1).status,
      "REDO_REQUESTED"
    );
    console.log("  -> [RESUB-01] PASS (isLmsSubmittedStatus + parseScoreCell DOM fallback)");

    // =========================================================================
    // [RESUB-02] Reproduce VT-C4K-GI38 BTVN 1 (Hoàng Long RE_SUBMITTED, Ngô Trung Tín REDO,
    //            real unsubmitted IN_PROGRESS, 2-task MARKED + RE_SUBMITTED, Quiz RE_SUBMITTED)
    // =========================================================================
    const lesson1Id = "670759cd9398191f654e137d";
    const lesson2Id = "670759cd9398191f654e137e";
    const cp1Id = "6abb9103a481fe8e33ab0160";
    const lmsClassId = "a07743e90a565dba6f08c3b4";

    studentRepo.upsert({
      studentId: "STU_GI38_HOANG_LONG",
      classId: testClassId,
      fullName: "Hoàng Long",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "STU_GI38_NGO_TRUNG_TIN",
      classId: testClassId,
      fullName: "Ngô Trung Tín",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "STU_GI38_CHUA_NOP",
      classId: testClassId,
      fullName: "Trần Chưa Nộp",
      isActive: 1,
    });

    const submissionGqlData = {
      lessons: [
        {
          id: lesson1Id,
          name: "Homework 1 - Master Game maker",
          type: "REVIEW_AND_PRACTICE",
          isActive: 1,
          displayOrder: 1,
        },
        {
          id: lesson2Id,
          name: "Homework 2 - Xử lý va chạm",
          type: "REVIEW_AND_PRACTICE",
          isActive: 1,
          displayOrder: 2,
        },
        {
          id: cp1Id,
          name: "KIỂM TRA ĐỊNH KỲ LẦN 1",
          type: "CHECKPOINT",
          isActive: 1,
          displayOrder: 8,
        },
      ],
      students: [
        { id: "uid_long", studentUid: "uid_long", displayName: "Hoàng Long" },
        { id: "uid_tin", studentUid: "uid_tin", displayName: "Ngô Trung Tín" },
        { id: "uid_chuanop", studentUid: "uid_chuanop", displayName: "Trần Chưa Nộp" },
      ],
      submissions: [
        // Hoàng Long: BTVN 1 QUIZ (MARKED 40) + PRACTICE_TASK1 (RE_SUBMITTED after REDO)
        {
          id: "sub_long_quiz1",
          type: "QUIZ",
          category: "QUIZ",
          status: "MARKED",
          score: 40,
          submittedCount: 10,
          classId: lmsClassId,
          lessonId: lesson1Id,
          studentUid: "uid_long",
          submittedAt: "Sun Dec 06 2026 10:01:39 GMT+0000",
          content: {},
        },
        {
          id: "6b0b10117d9e9774ce45b896",
          type: "UPLOAD_FILE",
          category: "PRACTICE_TASK1",
          status: "RE_SUBMITTED",
          note: "<p>Chưa đủ yêu cầu</p>",
          score: 0,
          submittedCount: 2,
          classId: lmsClassId,
          lessonId: lesson1Id,
          studentUid: "uid_long",
          submittedAt: "Sun Dec 06 2026 10:10:02 GMT+0000",
          content: {
            attachments: ["uploads/1796556104684-material_1.yyz"],
          },
        },
        // Hoàng Long: BTVN 2 dual-task (TASK1 MARKED 80, TASK2 RE_SUBMITTED with old score 70) + QUIZ RE_SUBMITTED 90
        {
          id: "sub_long_quiz2",
          type: "QUIZ",
          category: "QUIZ",
          status: "RE_SUBMITTED",
          score: 90,
          submittedCount: 2,
          classId: lmsClassId,
          lessonId: lesson2Id,
          studentUid: "uid_long",
          submittedAt: "Sun Dec 06 2026 10:20:00 GMT+0000",
          content: {},
        },
        {
          id: "sub_long_hw2_t1",
          type: "UPLOAD_FILE",
          category: "PRACTICE_TASK1",
          status: "MARKED",
          score: 80,
          submittedCount: 1,
          classId: lmsClassId,
          lessonId: lesson2Id,
          studentUid: "uid_long",
          submittedAt: "Sun Dec 06 2026 10:21:00 GMT+0000",
          content: { attachments: ["uploads/1796556200000-t1.yyz"] },
        },
        {
          id: "sub_long_hw2_t2",
          type: "UPLOAD_FILE",
          category: "PRACTICE_TASK2",
          status: "RE_SUBMITTED",
          score: 70,
          submittedCount: 3,
          classId: lmsClassId,
          lessonId: lesson2Id,
          studentUid: "uid_long",
          submittedAt: "Sun Dec 06 2026 10:25:00 GMT+0000",
          content: { attachments: ["uploads/1796556250000-t2.yyz"] },
        },
        // Hoàng Long: CP1 RE_SUBMITTED practice + MARKED quiz
        {
          id: "sub_long_cp1_quiz",
          type: "QUIZ",
          category: "QUIZ",
          status: "MARKED",
          score: 80,
          submittedCount: 1,
          classId: lmsClassId,
          lessonId: cp1Id,
          studentUid: "uid_long",
          submittedAt: "Sun Dec 06 2026 11:00:00 GMT+0000",
          content: {},
        },
        {
          id: "sub_long_cp1_prac",
          type: "UPLOAD_FILE",
          category: "PRACTICE_TASK1",
          status: "RE_SUBMITTED",
          score: 0,
          submittedCount: 2,
          classId: lmsClassId,
          lessonId: cp1Id,
          studentUid: "uid_long",
          submittedAt: "Sun Dec 06 2026 11:05:00 GMT+0000",
          content: { attachments: ["uploads/1796556300000-cp1.yyz"] },
        },
        // Ngô Trung Tín: REDO (chưa nộp lại)
        {
          id: "6b0b10127d9e9774ce45b8cd",
          type: "UPLOAD_FILE",
          category: "PRACTICE_TASK1",
          status: "REDO",
          note: "<p>Chưa đủ yêu cầu</p>",
          score: 0,
          submittedCount: 1,
          classId: lmsClassId,
          lessonId: lesson1Id,
          studentUid: "uid_tin",
          submittedAt: "Sun Dec 06 2026 11:03:24 GMT+0000",
          content: {
            attachments: ["uploads/1796554982580-Homework_1.yyz"],
          },
        },
        // Trần Chưa Nộp: IN_PROGRESS với 0 tệp và không submittedAt
        {
          id: "sub_chuanop_hw1",
          type: "UPLOAD_FILE",
          category: "PRACTICE_TASK1",
          status: "IN_PROGRESS",
          score: 0,
          submittedCount: 0,
          classId: lmsClassId,
          lessonId: lesson1Id,
          studentUid: "uid_chuanop",
          submittedAt: "",
          content: { attachments: [] },
        },
      ],
    };

    const matrix = await ScoreScraper.buildQuickMatrixFromSubmissionGql({
      classId: testClassId,
      classCode: testClassId,
      lmsClassId,
      submissionGqlData,
    });

    const longRow = matrix.rows.find((r) => r.fullName === "Hoàng Long");
    const tinRow = matrix.rows.find((r) => r.fullName === "Ngô Trung Tín");
    const emptyRow = matrix.rows.find((r) => r.fullName === "Trần Chưa Nộp");
    assert.ok(longRow, "Phải có dòng Hoàng Long");
    assert.ok(tinRow, "Phải có dòng Ngô Trung Tín");
    assert.ok(emptyRow, "Phải có dòng Trần Chưa Nộp");

    // Verify Hoàng Long BTVN 1 is SUBMITTED_UNGRADED (NOT NOT_SUBMITTED!)
    const longHw1 = longRow.cells[lesson1Id];
    assert.equal(longHw1.status, "SUBMITTED_UNGRADED");
    assert.equal(longHw1.score, null);
    assert.equal(longHw1.quizScore, 40);
    assert.equal(longHw1.submissionId, "6b0b10117d9e9774ce45b896");
    assert.equal(longHw1.practiceTasks?.[0]?.status, "SUBMITTED_UNGRADED");
    assert.deepEqual(longHw1.attachments, ["uploads/1796556104684-material_1.yyz"]);

    // Verify Hoàng Long BTVN 2 dual-task & QUIZ RE_SUBMITTED
    const longHw2 = longRow.cells[lesson2Id];
    assert.equal(longHw2.quizScore, 90);
    assert.equal(longHw2.status, "GRADED");
    assert.equal(longHw2.score, 80); // Only MARKED task contributes to graded score
    assert.equal(longHw2.practiceTasks?.[0]?.status, "GRADED");
    assert.equal(longHw2.practiceTasks?.[1]?.status, "SUBMITTED_UNGRADED");
    assert.equal(longHw2.practiceTasks?.[1]?.score, null);

    // Verify Ngô Trung Tín stays REDO_REQUESTED & Trần Chưa Nộp stays NOT_SUBMITTED
    assert.equal(tinRow.cells[lesson1Id].status, "REDO_REQUESTED");
    assert.equal(emptyRow.cells[lesson1Id].status, "NOT_SUBMITTED");
    console.log("  -> [RESUB-02] PASS (ScoreScraper maps RE_SUBMITTED -> SUBMITTED_UNGRADED)");

    // =========================================================================
    // [RESUB-03] extractReportCardSnapshotFromGql recognizes RE_SUBMITTED on CP1 & Quiz
    // =========================================================================
    const snap = ScoreScraper.extractReportCardSnapshotFromGql({
      classId: testClassId,
      classCode: testClassId,
      lmsClassId,
      submissionGqlData,
      classByIdGqlData: {
        id: lmsClassId,
        name: testClassId,
        students: [
          { activeInClass: true, student: { id: "uid_long", fullName: "Hoàng Long" } },
          { activeInClass: true, student: { id: "uid_tin", fullName: "Ngô Trung Tín" } },
          { activeInClass: true, student: { id: "uid_chuanop", fullName: "Trần Chưa Nộp" } },
        ],
        slots: [
          {
            _id: "slot5_cp1",
            index: 4,
            studentAttendance: [
              {
                student: { id: "uid_long", fullName: "Hoàng Long" },
                status: "PRESENT",
                commentByAreas: [
                  {
                    type: "CHECKPOINT",
                    checkpointEvaluation: {
                      theoryScore: 4,
                      practiceScore: 0,
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
      existingStudents: studentRepo.findByClass(testClassId, false),
    });
    const snapLong = snap.students.find((s) => s.fullName === "Hoàng Long");
    assert.ok(snapLong, "Snapshot phải có Hoàng Long");
    assert.equal(snapLong.btvnScores[2]?.theoryRaw, 90, "Quiz RE_SUBMITTED phải đọc được điểm");
    assert.equal(snapLong.stageScores.cp1Theory, 4, "CP1 theory 80/100 -> 4.0/5");
    assert.equal(
      snapLong.stageScores.cp1Practice,
      null,
      "CP1 practice RE_SUBMITTED chưa chấm phải giữ null thay vì bị slot practiceScore=0 ép về 0đ"
    );
    console.log("  -> [RESUB-03] PASS (extractReportCardSnapshotFromGql handles RE_SUBMITTED)");

    // =========================================================================
    // [RESUB-04] GET /api/homework-grader/submissions puts Hoàng Long in submissions (NOT absent)
    // =========================================================================
    scoreMatrixRepo.save(testClassId, matrix);
    const req = new Request(
      `http://127.0.0.1:3000/api/homework-grader/submissions?classId=${encodeURIComponent(
        testClassId
      )}&sessionId=${encodeURIComponent(`${testClassId}_SESS_01`)}&lessonId=${encodeURIComponent(
        lesson1Id
      )}&lessonKind=HOMEWORK`,
      { headers: { host: "127.0.0.1:3000" } }
    );
    const res = await getSubmissionsRoute(req);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);

    const apiLongSub = body.data.submissions.find(
      (s: any) => s.submissionId === "6b0b10117d9e9774ce45b896"
    );
    assert.ok(apiLongSub, "Hoàng Long phải nằm trong danh sách submissions");
    assert.equal(apiLongSub.fullName, "Hoàng Long");
    assert.equal(apiLongSub.originalFileName, "material_1.yyz");
    assert.equal(apiLongSub.decision, "GRADE");
    assert.equal(apiLongSub.status, "PENDING");
    assert.equal(apiLongSub.quizScore, 40);
    assert.equal(apiLongSub.lmsCellStatus, "SUBMITTED_UNGRADED");

    const absentNames = body.data.absentOrUnsubmittedStudents.map((s: any) => s.fullName);
    assert.ok(!absentNames.includes("Hoàng Long"), "Hoàng Long KHÔNG được rơi vào absentStudents");
    assert.ok(absentNames.includes("Trần Chưa Nộp"), "Trần Chưa Nộp phải ở absentStudents");
    console.log("  -> [RESUB-04] PASS (GET /api/homework-grader/submissions surfaces Hoàng Long)");

    // =========================================================================
    // [RESUB-05] SubmissionDownloader unlocks previously VERIFIED REDO when student resubmits
    //            (both changed fileHash and identical fileHash), while still preserving APPROVED GRADE
    // =========================================================================
    const sampleBufV1 = Buffer.from("print('hello v1')\n", "utf8");
    const sampleBufV2 = Buffer.from("print('hello v2 fixed')\n", "utf8");
    const hashV1 = crypto.createHash("sha256").update(sampleBufV1).digest("hex");

    // Seed Hoàng Long as previously VERIFIED REDO with real contentHash & hashV1
    const seedVerifiedRedo: any = {
      classId: testClassId,
      sessionId: `${testClassId}_SESS_01`,
      studentId: "STU_GI38_HOANG_LONG",
      submissionId: "6b0b10117d9e9774ce45b896",
      originalFileName: "old.py",
      localFilePath: "",
      fileHash: hashV1,
      parseStatus: "PARSED",
      parseErrorReason: null,
      criteriaGradesJson: "[]",
      calculatedScore: 0,
      teacherOverrideScore: 0,
      decision: "REDO",
      feedbackHtml: "<p>Chưa đủ yêu cầu</p>",
      contentHash: "",
      status: "VERIFIED",
      verifiedAt: new Date().toISOString(),
      errorMessage: null,
    };
    seedVerifiedRedo.contentHash = computeHomeworkContentHash(seedVerifiedRedo);
    homeworkSubmissionRepo.upsert(seedVerifiedRedo);
    assert.equal(
      homeworkSubmissionRepo.findBySubmissionId("6b0b10117d9e9774ce45b896")?.status,
      "VERIFIED",
      "Seed VERIFIED REDO phải lưu đúng trạng thái VERIFIED"
    );

    const origDownload = (SubmissionDownloader as any).downloadViaPresignedUrl;
    let mockDownloadBuf = sampleBufV1; // Case A: student re-uploaded identical bytes after REDO
    (SubmissionDownloader as any).downloadViaPresignedUrl = async () => mockDownloadBuf;

    try {
      // Rewrite attachment name to .py so parser succeeds cleanly in temp_submissions
      const pyMatrix = structuredClone(matrix);
      const longPyCell = pyMatrix.rows.find((r: any) => r.fullName === "Hoàng Long")!.cells[lesson1Id];
      longPyCell.attachments = ["uploads/1796556104684-solution.py"];
      longPyCell.practiceTasks![0].attachments = ["uploads/1796556104684-solution.py"];
      scoreMatrixRepo.save(testClassId, pyMatrix);

      const dlSameBytes = await SubmissionDownloader.downloadLessonSubmissions({
        classId: testClassId,
        classCode: testClassId,
        sessionId: `${testClassId}_SESS_01`,
        lessonId: lesson1Id,
        lessonKind: "HOMEWORK",
        sessionNumber: 1,
        studentId: "STU_GI38_HOANG_LONG",
        forceScrapeMatrix: false,
      });
      assert.equal(dlSameBytes.success, true);
      const afterSameBytes = homeworkSubmissionRepo.findBySubmissionId("6b0b10117d9e9774ce45b896");
      assert.ok(afterSameBytes);
      assert.equal(afterSameBytes.status, "PENDING", "VERIFIED REDO -> RE_SUBMITTED phải mở khóa về PENDING");
      assert.equal(afterSameBytes.decision, "GRADE", "VERIFIED REDO -> RE_SUBMITTED phải reset decision về GRADE");
      assert.equal(afterSameBytes.verifiedAt, null);

      // Case B: student had WAITING_APPROVAL REDO with hashV1, then uploads NEW file (hashV2)
      homeworkSubmissionRepo.upsert({
        ...afterSameBytes,
        decision: "REDO",
        status: "WAITING_APPROVAL",
        feedbackHtml: "<p>Old REDO draft</p>",
      });
      mockDownloadBuf = sampleBufV2;
      const dlNewBytes = await SubmissionDownloader.downloadLessonSubmissions({
        classId: testClassId,
        classCode: testClassId,
        sessionId: `${testClassId}_SESS_01`,
        lessonId: lesson1Id,
        lessonKind: "HOMEWORK",
        sessionNumber: 1,
        studentId: "STU_GI38_HOANG_LONG",
        forceScrapeMatrix: false,
      });
      assert.equal(dlNewBytes.success, true);
      const afterNewBytes = homeworkSubmissionRepo.findBySubmissionId("6b0b10117d9e9774ce45b896");
      assert.ok(afterNewBytes);
      assert.equal(afterNewBytes.status, "PENDING");
      assert.equal(afterNewBytes.decision, "GRADE", "Đổi fileHash mới phải reset decision REDO -> GRADE");
      assert.equal(afterNewBytes.feedbackHtml, "");

      // Case C: normal APPROVED GRADE with identical fileHash MUST stay preserved!
      const approvedGradeRec: any = {
        ...afterNewBytes,
        decision: "GRADE",
        calculatedScore: 95,
        feedbackHtml: "<p>Đã chấm rất tốt</p>",
        contentHash: "",
        status: "APPROVED",
      };
      approvedGradeRec.contentHash = computeHomeworkContentHash(approvedGradeRec);
      homeworkSubmissionRepo.upsert(approvedGradeRec);
      const dlPreserveApproved = await SubmissionDownloader.downloadLessonSubmissions({
        classId: testClassId,
        classCode: testClassId,
        sessionId: `${testClassId}_SESS_01`,
        lessonId: lesson1Id,
        lessonKind: "HOMEWORK",
        sessionNumber: 1,
        studentId: "STU_GI38_HOANG_LONG",
        forceScrapeMatrix: false,
      });
      assert.equal(dlPreserveApproved.success, true);
      const afterPreserve = homeworkSubmissionRepo.findBySubmissionId("6b0b10117d9e9774ce45b896");
      assert.equal(afterPreserve?.status, "APPROVED");
      assert.equal(afterPreserve?.contentHash, approvedGradeRec.contentHash);
      assert.equal(afterPreserve?.calculatedScore, 95);

      // Case D: teacher locally APPROVED a REDO (not yet VERIFIED on LMS) with same fileHash -> MUST stay preserved!
      const approvedRedoRec: any = {
        ...afterNewBytes,
        decision: "REDO",
        calculatedScore: 15,
        feedbackHtml: "<p>Làm lại vì thiếu yêu cầu</p>",
        contentHash: "",
        status: "APPROVED",
      };
      approvedRedoRec.contentHash = computeHomeworkContentHash(approvedRedoRec);
      homeworkSubmissionRepo.upsert(approvedRedoRec);
      const dlPreserveUnpushedRedo = await SubmissionDownloader.downloadLessonSubmissions({
        classId: testClassId,
        classCode: testClassId,
        sessionId: `${testClassId}_SESS_01`,
        lessonId: lesson1Id,
        lessonKind: "HOMEWORK",
        sessionNumber: 1,
        studentId: "STU_GI38_HOANG_LONG",
        forceScrapeMatrix: false,
      });
      assert.equal(dlPreserveUnpushedRedo.success, true);
      const afterUnpushedRedo = homeworkSubmissionRepo.findBySubmissionId("6b0b10117d9e9774ce45b896");
      assert.equal(afterUnpushedRedo?.status, "APPROVED");
      assert.equal(afterUnpushedRedo?.decision, "REDO");
    } finally {
      (SubmissionDownloader as any).downloadViaPresignedUrl = origDownload;
    }
    console.log("  -> [RESUB-05] PASS (SubmissionDownloader unlocks REDO->RE_SUBMITTED & preserves APPROVED GRADE)");

    // =========================================================================
    // [RESUB-06] Admin Center scanner counts RE_SUBMITTED as submitted + ungraded (NOT missing)
    // =========================================================================
    const nowMs = new Date("2026-12-06T12:00:00Z").getTime();
    const adminAudit = computeAdminClassAudits({
      centerCode: "205ALHP",
      nowMs,
      rawClassMeta: {
        classCode: testClassId,
        lmsClassId,
        courseName: "C4K-GI",
        status: "RUNNING",
        mainTeacher: "Dương Anh Quang",
      },
      classByIdData: {
        id: lmsClassId,
        name: testClassId,
        status: "RUNNING",
        students: [
          { activeInClass: true, student: { id: "uid_long", fullName: "Hoàng Long" } },
          { activeInClass: true, student: { id: "uid_tin", fullName: "Ngô Trung Tín" } },
        ],
        slots: [
          {
            _id: "slot1",
            index: 0,
            startTime: "2026-11-29T08:00:00Z",
            endTime: "2026-11-29T10:00:00Z",
            summary: "Buổi 1",
            studentAttendance: [
              { student: { id: "uid_long", fullName: "Hoàng Long" }, status: "PRESENT", comment: "Tốt" },
              { student: { id: "uid_tin", fullName: "Ngô Trung Tín" }, status: "PRESENT", comment: "Tốt" },
            ],
            teachers: [{ teacher: { fullName: "Dương Anh Quang" }, isActive: true }],
          },
          {
            _id: "slot2",
            index: 1,
            startTime: "2026-12-06T08:00:00Z",
            endTime: "2026-12-06T10:00:00Z",
            summary: "Buổi 2",
            studentAttendance: [
              { student: { id: "uid_long", fullName: "Hoàng Long" }, status: "PRESENT", comment: "Tốt" },
              { student: { id: "uid_tin", fullName: "Ngô Trung Tín" }, status: "PRESENT", comment: "Tốt" },
            ],
            teachers: [{ teacher: { fullName: "Dương Anh Quang" }, isActive: true }],
          },
        ],
      },
      submissionGqlData: {
        lessons: [
          {
            id: lesson1Id,
            name: "Homework 1 - Master Game maker",
            type: "REVIEW_AND_PRACTICE",
            isActive: 1,
            displayOrder: 1,
          },
        ],
        students: [
          { id: "uid_long", studentUid: "uid_long", displayName: "Hoàng Long" },
          { id: "uid_tin", studentUid: "uid_tin", displayName: "Ngô Trung Tín" },
        ],
        submissions: [
          {
            id: "6b0b10117d9e9774ce45b896",
            category: "PRACTICE_TASK1",
            status: "RE_SUBMITTED",
            submittedCount: 2,
            classId: lmsClassId,
            lessonId: lesson1Id,
            studentUid: "uid_long",
            submittedAt: "Sun Dec 06 2026 10:10:02 GMT+0000",
            content: { attachments: ["uploads/1796556104684-material_1.yyz"] },
          },
          {
            id: "6b0b10127d9e9774ce45b8cd",
            category: "PRACTICE_TASK1",
            status: "REDO",
            submittedCount: 1,
            classId: lmsClassId,
            lessonId: lesson1Id,
            studentUid: "uid_tin",
            submittedAt: "Sun Dec 06 2026 11:03:24 GMT+0000",
            content: { attachments: ["uploads/1796554982580-Homework_1.yyz"] },
          },
        ],
      },
      studentWorks: [],
    });

    const btvnAudit = JSON.parse(adminAudit.btvnSummaryJson);
    assert.equal(btvnAudit.submittedCount, 2, "Cả Hoàng Long (RE_SUBMITTED) và Ngô Trung Tín (REDO) đều đã nộp");
    assert.equal(btvnAudit.ungradedCellsCount, 1, "Hoàng Long (RE_SUBMITTED) phải tính là 1 bài chưa chấm");
    assert.equal(btvnAudit.redoCellsCount, 1, "Ngô Trung Tín (REDO) tính là 1 bài yêu cầu làm lại");
    assert.equal(btvnAudit.notSubmittedCellsCount, 0, "Không được tính RE_SUBMITTED vào notSubmittedCellsCount");
    console.log("  -> [RESUB-06] PASS (Admin Center counts RE_SUBMITTED as submitted + ungraded)");

    // =========================================================================
    // [RESUB-07] UI absent message adapts to BTVN vs Checkpoint
    // =========================================================================
    const panelSrc = fs.readFileSync(
      path.join(process.cwd(), "src", "components", "checkpoint-grader-panel.tsx"),
      "utf8"
    );
    assert.ok(
      panelSrc.includes("Nghỉ / Chưa nộp bài thực hành Checkpoint — Hệ thống tự động bỏ qua (không chấm 0đ)"),
      "Phải giữ thông báo Checkpoint khi chấm Checkpoint"
    );
    assert.ok(
      panelSrc.includes("Nghỉ / Chưa nộp bài thực hành BTVN — Hệ thống tự động bỏ qua (không chấm 0đ)"),
      "Phải hiển thị thông báo BTVN khi chấm BTVN thường"
    );
    console.log("  -> [RESUB-07] PASS (UI absent label distinguishes BTVN vs Checkpoint)");

    // =========================================================================
    // [RESUB-08] SubmissionDownloader batch skips REDO_REQUESTED (explicit single still downloads)
    //            + POST /api/homework-grader/approve skips REDO_REQUESTED+GRADE in approveAll
    // =========================================================================
    scoreMatrixRepo.save(testClassId, matrix);
    const origDlBatch = (SubmissionDownloader as any).downloadViaPresignedUrl;
    (SubmissionDownloader as any).downloadViaPresignedUrl = async () =>
      Buffer.from("print('batch ok')\n", "utf8");
    try {
      const pyDualMatrix = structuredClone(matrix);
      const longPy = pyDualMatrix.rows.find((r: any) => r.fullName === "Hoàng Long")!.cells[lesson1Id];
      longPy.attachments = ["uploads/1796556104684-long.py"];
      longPy.practiceTasks![0].attachments = ["uploads/1796556104684-long.py"];
      const tinPy = pyDualMatrix.rows.find((r: any) => r.fullName === "Ngô Trung Tín")!.cells[lesson1Id];
      tinPy.attachments = ["uploads/1796554982580-tin.py"];
      tinPy.practiceTasks![0].attachments = ["uploads/1796554982580-tin.py"];
      scoreMatrixRepo.save(testClassId, pyDualMatrix);

      // Batch mode MUST download Hoàng Long (SUBMITTED_UNGRADED) and SKIP Ngô Trung Tín (REDO_REQUESTED)
      const batchDl = await SubmissionDownloader.downloadLessonSubmissions({
        classId: testClassId,
        classCode: testClassId,
        sessionId: `${testClassId}_SESS_01`,
        lessonId: lesson1Id,
        lessonKind: "HOMEWORK",
        sessionNumber: 1,
        forceScrapeMatrix: false,
      });
      assert.equal(batchDl.success, true);
      const batchSubIds = batchDl.items.map((it) => it.submissionId);
      assert.ok(batchSubIds.includes("6b0b10117d9e9774ce45b896"), "Batch phải tải Hoàng Long (RE_SUBMITTED)");
      assert.ok(
        !batchSubIds.includes("6b0b10127d9e9774ce45b8cd"),
        "Batch phải bỏ qua Ngô Trung Tín (REDO_REQUESTED)"
      );

      // Explicit single-student download STILL works for Ngô Trung Tín
      const singleDlTin = await SubmissionDownloader.downloadLessonSubmissions({
        classId: testClassId,
        classCode: testClassId,
        sessionId: `${testClassId}_SESS_01`,
        lessonId: lesson1Id,
        lessonKind: "HOMEWORK",
        sessionNumber: 1,
        studentId: "STU_GI38_NGO_TRUNG_TIN",
        forceScrapeMatrix: false,
      });
      assert.equal(singleDlTin.success, true);
      assert.equal(singleDlTin.items.length, 1);
      assert.equal(singleDlTin.items[0].submissionId, "6b0b10127d9e9774ce45b8cd");

      // Prepare both as WAITING_APPROVAL with GRADE decision and run approveAll
      const longDbRec = homeworkSubmissionRepo.findBySubmissionId("6b0b10117d9e9774ce45b896")!;
      const tinDbRec = homeworkSubmissionRepo.findBySubmissionId("6b0b10127d9e9774ce45b8cd")!;
      const crit100 = [
        {
          criterionId: "C1",
          criterionName: "Chức năng",
          earnedPoints: 80,
          maxPoints: 100,
          evidenceSnippet: "print('batch ok')",
          deductionReason: "Tốt",
        },
      ];
      const feedbackLong = "<p>Bài làm của Hoàng Long tốt, đạt 80/100 điểm.</p>";
      const feedbackTin = "<p>Bài làm của Ngô Trung Tín đạt 80/100 điểm.</p>";
      homeworkSubmissionRepo.upsert({
        ...longDbRec,
        criteriaGradesJson: JSON.stringify(crit100),
        calculatedScore: 80,
        teacherOverrideScore: null,
        decision: "GRADE",
        feedbackHtml: feedbackLong,
        contentHash: "",
        status: "WAITING_APPROVAL",
        verifiedAt: null,
        errorMessage: null,
        _freshlyGraded: true,
      } as any);
      homeworkSubmissionRepo.upsert({
        ...tinDbRec,
        criteriaGradesJson: JSON.stringify(crit100),
        calculatedScore: 80,
        teacherOverrideScore: null,
        decision: "GRADE",
        feedbackHtml: feedbackTin,
        contentHash: "",
        status: "WAITING_APPROVAL",
        verifiedAt: null,
        errorMessage: null,
        _freshlyGraded: true,
      } as any);

      const approveReq = new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
        method: "POST",
        headers: {
          host: "127.0.0.1:3000",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          classId: testClassId,
          sessionId: `${testClassId}_SESS_01`,
          lessonId: lesson1Id,
          lessonKind: "HOMEWORK",
          approveAll: true,
          reviewedSubmissions: [
            {
              submissionId: longDbRec.submissionId,
              fileHash: longDbRec.fileHash,
              submissionVersionToken: computeSubmissionVersionToken(longDbRec),
              feedbackHtml: feedbackLong,
              decision: "GRADE",
              teacherOverrideScore: null,
              criteriaGrades: crit100,
            },
            {
              submissionId: tinDbRec.submissionId,
              fileHash: tinDbRec.fileHash,
              submissionVersionToken: computeSubmissionVersionToken(tinDbRec),
              feedbackHtml: feedbackTin,
              decision: "GRADE",
              teacherOverrideScore: null,
              criteriaGrades: crit100,
            },
          ],
        }),
      });
      const approveRes = await approveSubmissionsRoute(approveReq);
      assert.equal(approveRes.status, 200);
      const approveJson = await approveRes.json();
      assert.equal(approveJson.success, true);
      assert.deepEqual(approveJson.data.approvedIds, ["6b0b10117d9e9774ce45b896"]);
      const tinSkipped = approveJson.data.skippedIds.find(
        (x: any) => x.submissionId === "6b0b10127d9e9774ce45b8cd"
      );
      assert.ok(tinSkipped, "approveAll phải bỏ qua Ngô Trung Tín (REDO_REQUESTED + GRADE)");
      assert.match(tinSkipped.reason, /Yêu cầu làm lại \(REDO\)/i);

      // Switching Ngô Trung Tín to decision="REDO" MUST be approved cleanly by approveAll
      const feedbackTinRedo = "<p>Con cần hoàn thiện thêm yêu cầu bài tập rồi nộp lại nhé.</p>";
      homeworkSubmissionRepo.upsert({
        ...homeworkSubmissionRepo.findBySubmissionId("6b0b10127d9e9774ce45b8cd")!,
        decision: "REDO",
        feedbackHtml: feedbackTinRedo,
        status: "WAITING_APPROVAL",
      });
      const approveRedoReq = new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
        method: "POST",
        headers: {
          host: "127.0.0.1:3000",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          classId: testClassId,
          sessionId: `${testClassId}_SESS_01`,
          lessonId: lesson1Id,
          lessonKind: "HOMEWORK",
          approveAll: true,
          reviewedSubmissions: [
            {
              submissionId: tinDbRec.submissionId,
              fileHash: tinDbRec.fileHash,
              submissionVersionToken: computeSubmissionVersionToken(tinDbRec),
              feedbackHtml: feedbackTinRedo,
              decision: "REDO",
              teacherOverrideScore: null,
              criteriaGrades: crit100,
            },
          ],
        }),
      });
      const approveRedoRes = await approveSubmissionsRoute(approveRedoReq);
      const approveRedoJson = await approveRedoRes.json();
      assert.equal(approveRedoRes.status, 200);
      assert.ok(
        approveRedoJson.data.approvedIds.includes("6b0b10127d9e9774ce45b8cd"),
        "approveAll phải duyệt được khi giáo viên chọn decision=REDO"
      );
    } finally {
      (SubmissionDownloader as any).downloadViaPresignedUrl = origDlBatch;
    }
    console.log("  -> [RESUB-08] PASS (Batch download & approveAll handle REDO_REQUESTED cleanly)");

    // =========================================================================
    // [RESUB-09] Playwright HomeworkGradeWorker:
    //   9A: Delayed #tabpanel-3 render (1400ms empty -> renders Hoàng Long) -> Item #1 VERIFIED!
    //   9B: Batch mode skips REDO_REQUESTED+GRADE (Ngô Trung Tín) while verifying Hoàng Long!
    //   9C: Single push on Ngô Trung Tín with GRADE when LMS disables MARK radio -> clear Vietnamese error!
    //   9D: Single push on Ngô Trung Tín with REDO -> VERIFIED!
    // =========================================================================
    mockBrowser = await chromium.launch({ headless: true });
    const mockCtx = await mockBrowser.newContext();
    const mockPage = await mockCtx.newPage();

    const gqlCapturedOps: Array<{ op: string; id: string; score?: string }> = [];
    await mockPage.route("https://lms-api.mindx.edu.vn/**", async (route: any) => {
      const postData = route.request().postData() || "{}";
      const parsed = JSON.parse(postData);
      const op = String(parsed.operationName || "");
      const payload = parsed.variables?.payload || {};
      gqlCapturedOps.push({ op, id: String(payload.id || ""), score: payload.score });
      if (op === "MarkStudentSubmission") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            data: {
              studentHomework: {
                markStudentSubmission: {
                  id: payload.id,
                  score: Number(payload.score),
                  status: "MARKED",
                  note: payload.note,
                  classId: lmsClassId,
                  lessonId: lesson1Id,
                  studentUid: "uid_long",
                },
              },
            },
          }),
        });
        return;
      }
      if (op === "RequestRedoSubmission") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            data: {
              studentHomework: {
                requestRedoSubmission: {
                  id: payload.id,
                  score: 0,
                  status: "REDO",
                  note: payload.note,
                  classId: lmsClassId,
                  lessonId: lesson1Id,
                  studentUid: "uid_tin",
                },
              },
            },
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    });

    await mockPage.route("https://lms.mindx.edu.vn/**", async (route: any) => {
      await route.fulfill({ status: 200, contentType: "text/html", body: "<html><body></body></html>" });
    });

    const renderDelayedLmsBoard = async (delayMs: number) => {
      await mockPage.goto("https://lms.mindx.edu.vn/admin/classes");
      await mockPage.setContent(`
        <div aria-labelledby="class-detail" class="MuiDrawer-paperAnchorRight">
          <div role="tablist">
            <button role="tab" id="tab-0" aria-selected="false">General</button>
            <button role="tab" id="tab-3" aria-selected="true">Submission</button>
          </div>
          <div id="tabpanel-3"><div id="grid-host">Loading...</div></div>
        </div>
        <div id="mui-dialog-host"></div>
        <script>
          (() => {
            window.__state = {
              long: { id: '6b0b10117d9e9774ce45b896', name: 'Hoàng Long', file: '1796556104684-long.py', status: 'RE_SUBMITTED', score: 0, noteHtml: '<p>Chưa đủ yêu cầu</p>', expanded: false },
              tin: { id: '6b0b10127d9e9774ce45b8cd', name: 'Ngô Trung Tín', file: '1796554982580-tin.py', status: 'REDO', score: 0, noteHtml: '<p>Chưa đủ yêu cầu</p>', expanded: false },
            };
            function closeModal() { document.getElementById('mui-dialog-host').innerHTML = ''; }
            function renderCell(key) {
              const st = window.__state[key];
              const c1 = document.getElementById('cell-' + key);
              if (!c1) return;
              if (!st.expanded) {
                c1.textContent = st.status === 'MARKED'
                  ? (st.score + '/100')
                  : st.status === 'REDO'
                  ? 'Not resubmitted'
                  : 'Submitted(1/1)';
                c1.onclick = () => { st.expanded = true; renderCell(key); };
              } else {
                const statusLbl = st.status === 'MARKED'
                  ? (st.score + '/100')
                  : st.status === 'REDO'
                  ? 'Redo Requested --/100'
                  : 'Resubmitted (#2) --/100';
                const btnLbl = st.status === 'RE_SUBMITTED' ? 'Mark' : 'Update';
                c1.innerHTML = '<div class="taskCard"><h6>Practice task (No 1)</h6><h5>' + statusLbl + '</h5><button type="button" id="btn-' + key + '">' + btnLbl + '</button></div>';
                c1.onclick = null;
                c1.querySelector('button').onclick = (ev) => { ev.stopPropagation(); openModal(key); };
              }
            }
            function renderRows() {
              const host = document.getElementById('grid-host');
              host.innerHTML = '';
              for (const key of ['tin', 'long']) {
                const st = window.__state[key];
                const row = document.createElement('div');
                row.className = 'lms-row';
                const c0 = document.createElement('div');
                c0.innerHTML = '<div><div>' + st.name + '</div><svg data-testid="ExpandMoreIcon"></svg></div>';
                row.appendChild(c0);

                const c1 = document.createElement('div');
                c1.id = 'cell-' + key;
                row.appendChild(c1);

                // Pad extra columns to match matrix.columns.length (3 columns -> 4 children per row)
                for (let extra = 0; extra < 2; extra++) {
                  const cx = document.createElement('div');
                  cx.textContent = 'Not submitted';
                  row.appendChild(cx);
                }
                host.appendChild(row);
                renderCell(key);
              }
            }
            function openModal(key) {
              const st = window.__state[key];
              const isMarkDisabled = st.status === 'REDO';
              const isRedoChecked = st.status === 'REDO';
              const host = document.getElementById('mui-dialog-host');
              host.innerHTML =
                '<div role="dialog" aria-labelledby="alert-dialog-title" class="MuiDialog-paper">' +
                '  <div id="alert-dialog-title">${testClassId}-Lesson 1-' + st.name + '-Practice task 1</div>' +
                '  <div>Submission</div>' +
                '  <div><a href="https://mindx-learning-materials.hn.ss.bfcplatform.vn/uploads/' + st.file + '">' + st.file + '</a></div>' +
                '  <label><input type="radio" name="act" value="MARK" ' + (isMarkDisabled ? 'disabled' : '') + ' ' + (!isRedoChecked ? 'checked' : '') + ' /> Mark Submission</label>' +
                '  <label><input type="radio" name="act" value="REDO" ' + (isRedoChecked ? 'checked' : '') + ' /> Request redo submission</label>' +
                '  <input type="text" placeholder="Input score" class="MuiOutlinedInput-input" id="sc-in" />' +
                '  <div class="ql-editor" contenteditable="true" id="q-in"></div>' +
                '  <button type="button" id="ex-btn">Exit</button>' +
                '  <button type="button" id="sv-btn">Save</button>' +
                '</div>';
              document.getElementById('sc-in').value = String(st.score || 0);
              document.getElementById('q-in').innerHTML = st.noteHtml || '';
              document.getElementById('ex-btn').onclick = closeModal;
              document.getElementById('sv-btn').onclick = async () => {
                const selectedVal = (document.querySelector('input[name="act"]:checked') || {}).value || 'MARK';
                const scVal = document.getElementById('sc-in').value;
                const noteHtml = document.getElementById('q-in').innerHTML;
                const op = selectedVal === 'REDO' ? 'RequestRedoSubmission' : 'MarkStudentSubmission';
                const payload = selectedVal === 'REDO'
                  ? { id: st.id, note: noteHtml }
                  : { id: st.id, score: String(scVal), note: noteHtml };
                const res = await fetch('https://lms-api.mindx.edu.vn/', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ operationName: op, query: 'mutation ' + op, variables: { payload } }),
                });
                if (res.ok) {
                  st.status = selectedVal === 'REDO' ? 'REDO' : 'MARKED';
                  st.score = selectedVal === 'REDO' ? 0 : Number(scVal);
                  st.noteHtml = noteHtml;
                  closeModal();
                  renderCell(key);
                }
              };
            }
            document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });
            if (${delayMs} > 0) {
              setTimeout(renderRows, ${delayMs});
            } else {
              renderRows();
            }
          })();
        </script>
      `);
    };

    const bm = BrowserManager.getInstance();
    const origGetPage = bm.getPage;
    const origAuth = authService.ensureAuthenticated;
    const origOpenDrawer = LmsHelpers.openClassDrawer;
    const origSwitchTab = LmsHelpers.switchDrawerTab;
    bm.getPage = async () => mockPage;
    authService.ensureAuthenticated = async () => true as any;
    LmsHelpers.openClassDrawer = async () => ({} as any);
    LmsHelpers.switchDrawerTab = async () => {};

    // Provide isolated live LMS FindStudentSubmissionByClass mock for Playwright pre-Save live version check (P1-01 #3)
    setLmsBootstrapHandlerForTest(async () => ({
      role: "TEACHER",
      username: "teacher@mindx.edu.vn",
      email: "teacher@mindx.edu.vn",
      userId: "teacher-uid-resub",
      firebaseApiKey: "test-key",
      idToken: "mock-id-token-resub",
      refreshToken: "mock-refresh-resub",
      expiresAtMs: Date.now() + 3600 * 1000,
      updatedAt: new Date().toISOString(),
    }));
    setLmsHttpTransportForTest(async ({ body }) => {
      const parsed = body ? JSON.parse(String(body)) : {};
      if (parsed.operationName === "FindStudentSubmissionByClass") {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: {
                findStudentSubmissionByClass: {
                  lessons: submissionGqlData.lessons,
                  students: submissionGqlData.students,
                  submissions: [
                    {
                      id: "6b0b10117d9e9774ce45b896",
                      type: "UPLOAD_FILE",
                      category: "PRACTICE_TASK1",
                      status: "RE_SUBMITTED",
                      score: 0,
                      note: "<p>Chưa đủ yêu cầu</p>",
                      submittedCount: 2,
                      classId: lmsClassId,
                      lessonId: lesson1Id,
                      studentUid: "uid_long",
                      submittedAt: "Sun Dec 06 2026 10:10:02 GMT+0000",
                      content: { attachments: ["uploads/1796556104684-long.py"] },
                    },
                    {
                      id: "6b0b10127d9e9774ce45b8cd",
                      type: "UPLOAD_FILE",
                      category: "PRACTICE_TASK1",
                      status: "REDO",
                      score: 0,
                      note: "<p>Chưa đủ yêu cầu</p>",
                      submittedCount: 1,
                      classId: lmsClassId,
                      lessonId: lesson1Id,
                      studentUid: "uid_tin",
                      submittedAt: "Sun Dec 06 2026 11:03:24 GMT+0000",
                      content: { attachments: ["uploads/1796554982580-tin.py"] },
                    },
                  ],
                },
              },
            }),
            "utf8"
          ),
        };
      }
      return { status: 404, headers: {}, body: Buffer.alloc(0) };
    });

    try {
      // Seed Hoàng Long = APPROVED GRADE, Ngô Trung Tín = FAILED GRADE (with valid contentHash, simulating prior error)
      const curLong = homeworkSubmissionRepo.findBySubmissionId("6b0b10117d9e9774ce45b896")!;
      const longApproved: any = {
        ...curLong,
        decision: "GRADE",
        calculatedScore: 80,
        teacherOverrideScore: null,
        feedbackHtml: "<p>Chào Hoàng Long, bài làm GameMaker đạt 80/100 điểm.</p>",
        status: "APPROVED",
        verifiedAt: null,
        errorMessage: null,
      };
      longApproved.contentHash = computeHomeworkContentHash(longApproved);
      homeworkSubmissionRepo.upsert(longApproved);

      const curTin = homeworkSubmissionRepo.findBySubmissionId("6b0b10127d9e9774ce45b8cd")!;
      const tinFailedGrade: any = {
        ...curTin,
        decision: "GRADE",
        calculatedScore: 80,
        teacherOverrideScore: null,
        feedbackHtml: "<p>Chào Ngô Trung Tín, bài làm đạt 80/100 điểm.</p>",
        status: "APPROVED",
        verifiedAt: null,
        errorMessage: null,
      };
      tinFailedGrade.contentHash = computeHomeworkContentHash(tinFailedGrade);
      homeworkSubmissionRepo.upsert(tinFailedGrade);
      homeworkSubmissionRepo.upsert({
        ...tinFailedGrade,
        status: "FAILED",
        errorMessage: "Old disabled error",
      });

      // 9A + 9B: Delayed #tabpanel-3 render (1400ms!) + batch push ->
      // MUST wait cleanly for rows, VERIFY Hoàng Long (Item #1), and SKIP Ngô Trung Tín (REDO_REQUESTED+GRADE)!
      await renderDelayedLmsBoard(1400);
      gqlCapturedOps.length = 0;
      const batchPushRes = await HomeworkGradeWorker.saveApprovedGrades({
        classId: testClassId,
        classCode: testClassId,
        sessionId: `${testClassId}_SESS_01`,
        lessonId: lesson1Id,
        lessonKind: "HOMEWORK",
        forcePlaywright: true,
      });
      assert.equal(batchPushRes.failedCount, 0, `Batch push phải 0 lỗi: ${JSON.stringify(batchPushRes.results)}`);
      assert.equal(batchPushRes.verifiedCount, 1, "Batch push phải VERIFIED đúng 1 bài (Hoàng Long)");
    assert.equal(batchPushRes.skippedRedoLockedCount, 1, "F06-A: phải báo skippedRedoLockedCount=1");
      assert.equal(
        homeworkSubmissionRepo.findBySubmissionId("6b0b10117d9e9774ce45b896")?.status,
        "VERIFIED"
      );
      assert.equal(gqlCapturedOps.length, 1);
      assert.equal(gqlCapturedOps[0].op, "MarkStudentSubmission");
      assert.equal(gqlCapturedOps[0].id, "6b0b10117d9e9774ce45b896");

      // 9C: Explicit single-item push on Ngô Trung Tín with GRADE while LMS disables MARK radio ->
      // MUST throw clear Vietnamese REDO-lock error without sending any GraphQL mutation!
      gqlCapturedOps.length = 0;
      const singleTinGradeRes = await HomeworkGradeWorker.saveApprovedGrades({
        classId: testClassId,
        classCode: testClassId,
        sessionId: `${testClassId}_SESS_01`,
        lessonId: lesson1Id,
        lessonKind: "HOMEWORK",
        submissionId: "6b0b10127d9e9774ce45b8cd",
        forcePlaywright: true,
      });
      assert.equal(singleTinGradeRes.verifiedCount, 0);
      assert.equal(singleTinGradeRes.failedCount, 1);
      assert.equal(gqlCapturedOps.length, 0, "Không được gửi mutation khi MARK radio bị khóa");
      assert.match(
        singleTinGradeRes.results[0]?.error || "",
        /Yêu cầu làm lại \(REDO\).*chưa nộp lại/i,
        `Thông báo lỗi phải giải thích rõ LMS khóa chấm điểm vì REDO: ${singleTinGradeRes.results[0]?.error}`
      );

      // 9D: Explicit push on Ngô Trung Tín with decision="REDO" + Vietnamese "Chưa nộp lại" preExpandText (F03) -> MUST succeed & mark VERIFIED!
      await mockPage.evaluate((clsCode: string) => {
        const c = document.getElementById("cell-tin");
        if (c) {
          (window as any).__state.tin.expanded = false;
          c.textContent = "Chưa nộp lại";
          c.onclick = () => {
            (window as any).__state.tin.expanded = true;
            c.innerHTML =
              '<div class="taskCard"><h6>Practice task (No 1)</h6><h5>Chưa nộp lại</h5><button type="button" id="btn-tin-vi">Update</button></div>';
            c.onclick = null;
            c.querySelector("button")!.addEventListener("click", (ev) => {
              ev.stopPropagation();
              const st = (window as any).__state.tin;
              const host = document.getElementById("mui-dialog-host")!;
              host.innerHTML =
                '<div role="dialog" aria-labelledby="alert-dialog-title" class="MuiDialog-paper">' +
                '  <div id="alert-dialog-title">' + clsCode + '-Lesson 1-' + st.name + '-Practice task 1</div>' +
                '  <div>Submission</div>' +
                '  <div><a href="https://mindx-learning-materials.hn.ss.bfcplatform.vn/uploads/' + st.file + '">' + st.file + '</a></div>' +
                '  <label><input type="radio" name="act" value="MARK" disabled /> Mark Submission</label>' +
                '  <label><input type="radio" name="act" value="REDO" checked /> Request redo submission</label>' +
                '  <div class="ql-editor" contenteditable="true" id="q-in"></div>' +
                '  <button type="button" id="ex-btn">Exit</button>' +
                '  <button type="button" id="sv-btn">Save</button>' +
                '</div>';
              document.getElementById("q-in")!.innerHTML = st.noteHtml || "";
              document.getElementById("ex-btn")!.addEventListener("click", () => { host.innerHTML = ""; });
              document.getElementById("sv-btn")!.addEventListener("click", async () => {
                const noteHtml = document.getElementById("q-in")!.innerHTML;
                const res = await fetch("https://lms-api.mindx.edu.vn/", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    operationName: "RequestRedoSubmission",
                    query: "mutation RequestRedoSubmission",
                    variables: { payload: { id: st.id, note: noteHtml } },
                  }),
                });
                if (res.ok) {
                  st.noteHtml = noteHtml;
                  host.innerHTML = "";
                }
              });
            });
          };
        }
      }, testClassId);
      const tinApprovedRedo: any = {
        ...curTin,
        decision: "REDO",
        calculatedScore: 0,
        teacherOverrideScore: null,
        feedbackHtml: "<p>Con bổ sung đầy đủ đối tượng rồi nộp lại cho thầy nhé.</p>",
        status: "APPROVED",
        verifiedAt: null,
        errorMessage: null,
      };
      tinApprovedRedo.contentHash = computeHomeworkContentHash(tinApprovedRedo);
      homeworkSubmissionRepo.upsert(tinApprovedRedo);
      gqlCapturedOps.length = 0;
      const singleTinRedoRes = await HomeworkGradeWorker.saveApprovedGrades({
        classId: testClassId,
        classCode: testClassId,
        sessionId: `${testClassId}_SESS_01`,
        lessonId: lesson1Id,
        lessonKind: "HOMEWORK",
        submissionId: "6b0b10127d9e9774ce45b8cd",
        forcePlaywright: true,
      });
      assert.equal(singleTinRedoRes.failedCount, 0, `Push REDO (Chưa nộp lại) phải 0 lỗi: ${JSON.stringify(singleTinRedoRes.results)}`);
      assert.equal(singleTinRedoRes.verifiedCount, 1);
      assert.equal(gqlCapturedOps.length, 1);
      assert.equal(gqlCapturedOps[0].op, "RequestRedoSubmission");
      assert.equal(
        homeworkSubmissionRepo.findBySubmissionId("6b0b10127d9e9774ce45b8cd")?.status,
        "VERIFIED"
      );

      // 9E (F02): Hidden sibling #tabpanel-0 containing <table><tbody><tr> while #tabpanel-3 is hidden for 1000ms
      // MUST wait for #tabpanel-3 (NOT jump to legacy table!) and VERIFY Hoàng Long!
      homeworkSubmissionRepo.upsert(longApproved);
      await mockPage.goto("https://lms.mindx.edu.vn/admin/classes");
      await mockPage.setContent(`
        <div aria-labelledby="class-detail" class="MuiDrawer-paperAnchorRight">
          <div role="tablist">
            <button role="tab" id="tab-0" aria-selected="false">Students</button>
            <button role="tab" id="tab-3" aria-selected="true">Submission</button>
          </div>
          <div id="tabpanel-0" style="display:none;">
            <table><tbody><tr><td>Hidden student table row</td></tr></tbody></table>
          </div>
          <div id="tabpanel-3" style="display:none;"><div id="grid-host"></div></div>
        </div>
        <div id="mui-dialog-host"></div>
        <script>
          setTimeout(() => {
            const p3 = document.getElementById('tabpanel-3');
            p3.style.display = 'block';
            const host = document.getElementById('grid-host');
            const st = { id: '6b0b10117d9e9774ce45b896', name: 'Hoàng Long', file: '1796556104684-long.py', score: 0, noteHtml: '', expanded: false, status: 'RE_SUBMITTED' };
            const row = document.createElement('div');
            row.innerHTML = '<div><div>Hoàng Long</div><svg data-testid="ExpandMoreIcon"></svg></div><div id="c1-f02">Submitted(1/1)</div><div>Not submitted</div><div>Not submitted</div>';
            host.appendChild(row);
            const c1 = document.getElementById('c1-f02');
            function renderC1() {
              if (!st.expanded) {
                c1.textContent = st.status === 'MARKED' ? (st.score + '/100') : 'Submitted(1/1)';
                c1.onclick = () => { st.expanded = true; renderC1(); };
              } else {
                const lbl = st.status === 'MARKED' ? (st.score + '/100') : '--/100';
                const btnLbl = st.status === 'MARKED' ? 'Update' : 'Mark';
                c1.innerHTML = '<div><h5>' + lbl + '</h5><button type="button">' + btnLbl + '</button></div>';
                c1.onclick = null;
                c1.querySelector('button').onclick = (ev) => {
                  ev.stopPropagation();
                  const dlgHost = document.getElementById('mui-dialog-host');
                  dlgHost.innerHTML =
                    '<div role="dialog" aria-labelledby="alert-dialog-title" class="MuiDialog-paper">' +
                    '  <div id="alert-dialog-title">${testClassId}-Lesson 1-Hoàng Long-Practice task 1</div>' +
                    '  <div>Submission</div>' +
                    '  <div><a href="https://mindx-learning-materials.hn.ss.bfcplatform.vn/uploads/' + st.file + '">' + st.file + '</a></div>' +
                    '  <label><input type="radio" name="act" value="MARK" checked /> Mark</label>' +
                    '  <input type="text" placeholder="Input score" id="sc-f02" />' +
                    '  <div class="ql-editor" contenteditable="true" id="q-f02"></div>' +
                    '  <button type="button" id="sv-f02">Save</button>' +
                    '</div>';
                  document.getElementById('sc-f02').value = String(st.score || 0);
                  document.getElementById('q-f02').innerHTML = st.noteHtml || '';
                  document.getElementById('sv-f02').onclick = async () => {
                    const scVal = document.getElementById('sc-f02').value;
                    const noteHtml = document.getElementById('q-f02').innerHTML;
                    const res = await fetch('https://lms-api.mindx.edu.vn/', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ operationName: 'MarkStudentSubmission', query: 'mutation MarkStudentSubmission', variables: { payload: { id: st.id, score: String(scVal), note: noteHtml } } }),
                    });
                    if (res.ok) {
                      st.status = 'MARKED';
                      st.score = Number(scVal);
                      st.noteHtml = noteHtml;
                      dlgHost.innerHTML = '';
                      renderC1();
                    }
                  };
                };
              }
            }
            renderC1();
            document.addEventListener('keydown', (e) => { if (e.key === 'Escape') document.getElementById('mui-dialog-host').innerHTML = ''; });
          }, 1000);
        </script>
      `);
      const f02Res = await HomeworkGradeWorker.saveApprovedGrades({
        classId: testClassId,
        classCode: testClassId,
        sessionId: `${testClassId}_SESS_01`,
        lessonId: lesson1Id,
        lessonKind: "HOMEWORK",
        submissionId: "6b0b10117d9e9774ce45b896",
        forcePlaywright: true,
      });
      assert.equal(f02Res.failedCount, 0, `F02 (hidden sibling table) phải 0 lỗi: ${JSON.stringify(f02Res.results)}`);
      assert.equal(f02Res.verifiedCount, 1);

      // 9F (F01 + F04 + F05):
      // - F01: Empty page without drawer must fail within bounded wall-clock (< 6s, NOT 30s+/tick)
      homeworkSubmissionRepo.upsert(longApproved);
      await mockPage.setContent("<div>Empty page no drawer</div>");
      const tStartF01 = Date.now();
      const f01Res = await HomeworkGradeWorker.saveApprovedGrades({
        classId: testClassId,
        classCode: testClassId,
        sessionId: `${testClassId}_SESS_01`,
        lessonId: lesson1Id,
        lessonKind: "HOMEWORK",
        submissionId: "6b0b10117d9e9774ce45b896",
        forcePlaywright: true,
      });
      const elapsedF01 = Date.now() - tStartF01;
      assert.equal(f01Res.failedCount, 1);
      assert.ok(elapsedF01 < 6000, `F01: không được treo quá 6s khi drawer vắng mặt (thực tế: ${elapsedF01}ms)`);

      // - F05: practiceTasks: [] (empty array) with cell.status === "REDO_REQUESTED" must still skip in batch mode
      const emptyPtMatrix = structuredClone(matrix);
      const tinEmptyPt = emptyPtMatrix.rows.find((r: any) => r.fullName === "Ngô Trung Tín")!.cells[lesson1Id];
      tinEmptyPt.practiceTasks = [];
      tinEmptyPt.status = "REDO_REQUESTED";
      tinEmptyPt.submissionId = "6b0b10127d9e9774ce45b8cd";
      scoreMatrixRepo.save(testClassId, emptyPtMatrix);
      homeworkSubmissionRepo.upsert({
        ...longApproved,
        status: "VERIFIED",
        verifiedAt: new Date().toISOString(),
      });
      homeworkSubmissionRepo.upsert(tinFailedGrade);
      const f05Res = await HomeworkGradeWorker.saveApprovedGrades({
        classId: testClassId,
        classCode: testClassId,
        sessionId: `${testClassId}_SESS_01`,
        lessonId: lesson1Id,
        lessonKind: "HOMEWORK",
        forcePlaywright: true,
      });
      assert.equal(f05Res.verifiedCount, 0);
      assert.equal(f05Res.failedCount, 0);
      assert.equal(f05Res.skippedRedoLockedCount, 1, "F05: practiceTasks=[] + REDO_REQUESTED phải bỏ qua ở batch mode");
      scoreMatrixRepo.save(testClassId, matrix);
    } finally {
      setLmsBootstrapHandlerForTest(null);
      setLmsHttpTransportForTest(null);
      bm.getPage = origGetPage;
      authService.ensureAuthenticated = origAuth;
      LmsHelpers.openClassDrawer = origOpenDrawer;
      LmsHelpers.switchDrawerTab = origSwitchTab;
    }
    console.log("  -> [RESUB-09] PASS (Delayed #tabpanel-3 wait + REDO-locked modal handling + REDO update)");

    // =========================================================================
    // [RESUB-10] UI checkpoint-grader-panel.tsx REDO-lock badge & batch push guard
    // =========================================================================
    assert.ok(panelSrc.includes("isSubRedoLockedForGrade"), "UI phải có helper isSubRedoLockedForGrade");
    assert.ok(panelSrc.includes("cp-row-redo-lock-badge-"), "UI phải có badge cp-row-redo-lock-badge");
    assert.ok(panelSrc.includes("cp-row-redo-lock-note-"), "UI phải có cảnh báo cp-row-redo-lock-note");
    assert.ok(panelSrc.includes("🔁 Chờ HV nộp lại"), "UI phải hiện rõ nhãn Chờ HV nộp lại");
    console.log("  -> [RESUB-10] PASS (UI REDO-lock guard & amber badge verified)");

    // =========================================================================
    // [RESUB-11] Concise teacher-to-student homework feedback tone, call name & polish
    // =========================================================================
    assert.equal(extractTeacherCallName("Nguyễn Tuấn Kiệt"), "Tuấn Kiệt");
    assert.equal(extractTeacherCallName("Võ Nguyễn Bảo Anh"), "Bảo Anh");
    assert.equal(extractTeacherCallName("Hoàng Long"), "Hoàng Long");
    assert.equal(extractTeacherCallName("võ nguyễn bảo anh"), "Bảo Anh");
    assert.equal(extractTeacherCallName("nguyễn đỗ ánh"), "Đỗ Ánh");
    assert.equal(extractTeacherCallName("NGUYỄN ĐỖ ÁNH"), "Đỗ Ánh");
    assert.equal(extractTeacherCallName("NGUYE\u0302\u0303N \u0110O\u0302\u0303 A\u0301NH"), "Đỗ Ánh");
    assert.equal(extractTeacherCallName("An"), "An");
    assert.equal(extractTeacherCallName("   "), "");

    assert.equal(
      polishTeacherFeedbackHtml("<p>Thầy/cô đã kiểm tra bài của con, thầy/Cô và THẦY/CÔ rất khen!</p>", "Tuấn Kiệt"),
      "<p>Thầy đã kiểm tra bài của con, thầy và THẦY rất khen!</p>"
    );
    assert.equal(
      polishTeacherFeedbackHtml("<p>Chào bạn <strong>Tuấn Kiệt</strong>, bạn <em>Tuấn Kiệt</em> chơi với bạn bè và làm bài tốt!</p>", "Tuấn Kiệt"),
      "<p>Chào <strong>Tuấn Kiệt</strong>, <em>Tuấn Kiệt</em> chơi với bạn bè và làm bài tốt!</p>"
    );
    assert.equal(
      polishTeacherFeedbackHtml("<p>Bạn Hoàng Long đã làm xong bài rồi nhé.</p>", "Hoàng Long"),
      "<p>Hoàng Long đã làm xong bài rồi nhé.</p>"
    );
    // W1 regression guards: case-sensitive on name + plural/group determiners preserved + NFD normalized
    assert.equal(
      polishTeacherFeedbackHtml("<p>Thầy thấy bạn đạt 80 điểm ở bài này rồi!</p>", "Đạt"),
      "<p>Thầy thấy bạn đạt 80 điểm ở bài này rồi!</p>",
      "W1: không được xóa 'bạn' trước động từ thường 'đạt' khi tên học sinh là 'Đạt'"
    );
    assert.equal(
      polishTeacherFeedbackHtml("<p>Thầy khen bạn Đạt làm bài rất gọn!</p>", "Đạt"),
      "<p>Thầy khen Đạt làm bài rất gọn!</p>"
    );
    assert.equal(
      polishTeacherFeedbackHtml("<p>Con và các bạn An làm rất tốt!</p>", "An"),
      "<p>Con và các bạn An làm rất tốt!</p>",
      "W1: không được xóa 'bạn' trong cụm số nhiều 'các bạn An'"
    );
    assert.equal(
      polishTeacherFeedbackHtml("<p>Thầy khen ba\u0323n A\u0301nh làm bài tốt!</p>", "Ánh"),
      "<p>Thầy khen Ánh làm bài tốt!</p>",
      "N1: chuẩn hóa NFD -> NFC trước khi polish"
    );
    // W3 + [P3-03] Hardened sanitizeFeedbackHtml guard:
    // - Strips non-allowlisted tags (<img>, <a>, <svg>, <div>, <span>, etc.) completely, even with slash-separated or quoted `>` attrs
    // - Strips ALL attributes from allowlisted safe formatting tags (p, ul, ol, li, strong, b, em, i, br, code, h3, h4)
    // - Neutralizes dangerous blocks, nested tag reconstruction, and runs strictly O(N) without ReDoS
    assert.equal(
      sanitizeFeedbackHtml('<p onclick="evil()">Hi</p><img/src=x/onerror=alert(1)>'),
      "<p>Hi</p>",
      "W3/[P3-03]: sanitizeFeedbackHtml phải xóa toàn bộ thẻ <img> không nằm trong allowlist lẫn onclick trên <p>"
    );
    assert.equal(
      sanitizeFeedbackHtml(
        '<p onclick="alert(1)">Hi</p><img src="a>b" onerror="alert(1)"><code>x</code>'
      ),
      "<p>Hi</p><code>x</code>",
      "[P3-03]: sanitizeFeedbackHtml phải xử lý thuộc tính có dấu '>' trong ngoặc kép và xóa sạch <img> + onclick"
    );
    assert.equal(
      sanitizeFeedbackHtml(
        '<H3 class="t" style="color:red">Tổng kết</H3><ol start="1"><li data-x="1"><b>A</b> <i>B</i><br/></li></ol><a href="javascript:alert(1)">Link</a><svg onload="alert(1)">S</svg><iframe src="x>y">evil</iframe><scr<script></script>ipt>alert(1)</script>'
      ),
      "<h3>Tổng kết</h3><ol><li><b>A</b> <i>B</i><br></li></ol>LinkS&lt;script>alert(1)",
      "[P3-03]: giữ đúng allowlist không thuộc tính, xóa non-allowlist & dangerous blocks, chống nested tag reconstruction"
    );
    const redosStartMs = Date.now();
    const redosSamples = [
      '<p "'.repeat(20000),
      '<a '.repeat(20000),
      '<script>'.repeat(20000),
      '<img src="a>b" onerror="alert(1)">'.repeat(5000),
    ];
    for (const sample of redosSamples) {
      const cleaned = sanitizeFeedbackHtml(sample);
      assert.equal(cleaned.includes("<img"), false);
      assert.equal(cleaned.includes("<script"), false);
    }
    const redosElapsedMs = Date.now() - redosStartMs;
    assert.ok(
      redosElapsedMs < 500,
      `[P3-03] sanitizeFeedbackHtml phải chạy tuyến tính không ReDoS (<500ms), thực tế: ${redosElapsedMs}ms`
    );

    // Mock Gemini client directly (real end-to-end gradeSingleSubmission path, no silent fallback)
    const tonePyPath = path.join(tmpRoot, "tone_sample.py");
    fs.writeFileSync(tonePyPath, "def move():\n    return True\n", "utf8");
    const toneRubric: any = {
      rubricId: "TONE_TEST_HW_01",
      assignmentTitle: "BTVN 1 - Hàm cơ bản",
      assignmentPrompt: "Viết hàm move() trả về True.",
      maxTotalScore: 100,
      criteria: [
        {
          criterionId: "C1",
          name: "Viết hàm move()",
          maxPoints: 100,
          description: "Định nghĩa đúng hàm move()",
          expectedSnippetOrConcept: "def move()",
        },
      ],
    };
    const capturedTonePrompts: string[] = [];
    const capturedToneSchemas: any[] = [];
    const toneGeminiClient = geminiClientMod.getGeminiClient();
    const origGetGenerativeModel = toneGeminiClient.getGenerativeModel.bind(toneGeminiClient);
    (toneGeminiClient as any).getGenerativeModel = (params: any) => {
      capturedToneSchemas.push(params?.generationConfig?.responseSchema);
      return {
        generateContent: async (parts: any[]) => {
          capturedTonePrompts.push(String(Array.isArray(parts) ? parts[0] || "" : parts || ""));
          return {
            response: {
              text: () =>
                JSON.stringify({
                  anonymousId: "STUDENT_01",
                  suggestedDecision: "GRADE",
                  feedbackHtml:
                    '<p onclick="evil()">Thầy/cô khen bạn STUDENT_01 viết <code>move()</code> gọn! Giữ phong độ nhé!</p><script>alert(1)</script>',
                  criteriaGrades: [
                    {
                      criterionId: "C1",
                      criterionName: "Viết hàm move()",
                      earnedPoints: 100,
                      maxPoints: 100,
                      evidenceSnippet: "STUDENT_01 viết: def move(): return True",
                      deductionReason: "Đạt tối đa",
                    },
                  ],
                }),
            },
          };
        },
      };
    };

    try {
      // (a) Regular homework (isCheckpoint: false)
      const toneRes = await HomeworkAiGrader.gradeSingleSubmission(
        {
          classId: testClassId,
          classCode: testClassId,
          sessionId: `${testClassId}_SESS_01`,
          studentId: "STU_GI38_TONE_TEST",
          fullName: "Nguyễn Tuấn Kiệt",
          submissionId: "SUB_TONE_TEST_01",
          originalFileName: "tone_sample.py",
          localFilePath: tonePyPath,
        },
        toneRubric,
        { anonymousId: "STUDENT_01", isCheckpoint: false, gradingMode: "ENCOURAGING" }
      );
      assert.equal(toneRes.status, "WAITING_APPROVAL");
      assert.equal(toneRes.calculatedScore, 100);
      assert.equal(capturedTonePrompts.length, 1, "Mock Gemini phải được gọi đúng 1 lần");
      assert.ok(capturedTonePrompts[0].includes('Luôn xưng **"thầy"**, gọi học sinh là **"con"**'));
      assert.ok(capturedTonePrompts[0].includes("2–4 câu"));
      assert.ok(capturedTonePrompts[0].includes("bổ sung/sửa nộp lại"), "BTVN thường được phép nhắc sửa nộp lại");
      assert.ok(!capturedTonePrompts[0].includes("Tuấn Kiệt"), "Prompt không được rò PII tên học sinh");
      assert.ok(!capturedTonePrompts[0].includes("Nguyễn Tuấn Kiệt"), "Prompt không được rò PII họ tên học sinh");
      assert.ok(
        String(capturedToneSchemas[0]?.properties?.feedbackHtml?.description || "").includes("2–4 câu"),
        "responseSchema feedbackHtml.description phải nhắc giới hạn 2–4 câu"
      );
      assert.equal(
        toneRes.feedbackHtml,
        "<p>Thầy khen Tuấn Kiệt viết <code>move()</code> gọn! Giữ phong độ nhé!</p>",
        `feedbackHtml phải chuẩn xưng hô thầy-trò, gọi tên ngắn và lọc XSS: ${toneRes.feedbackHtml}`
      );
      assert.equal(
        toneRes.criteriaGrades[0]?.evidenceSnippet,
        "Nguyễn Tuấn Kiệt viết: def move(): return True",
        "evidenceSnippet chi tiết vẫn giữ nguyên họ tên đầy đủ"
      );

      // (b) W2: Checkpoint (isCheckpoint: true) must NOT instruct student to resubmit
      await HomeworkAiGrader.gradeSingleSubmission(
        {
          classId: testClassId,
          classCode: testClassId,
          sessionId: `${testClassId}_SESS_05`,
          studentId: "STU_GI38_TONE_CP",
          fullName: "Nguyễn Tuấn Kiệt",
          submissionId: "SUB_TONE_TEST_CP",
          originalFileName: "tone_sample.py",
          localFilePath: tonePyPath,
        },
        toneRubric,
        { anonymousId: "STUDENT_01", isCheckpoint: true, gradingMode: "ENCOURAGING" }
      );
      assert.equal(capturedTonePrompts.length, 2);
      assert.ok(
        capturedTonePrompts[1].includes("bị khóa nộp lại trên LMS"),
        "W2: Prompt Checkpoint phải nhắc rõ không yêu cầu học sinh nộp lại"
      );
      assert.equal(
        capturedTonePrompts[1].includes("bổ sung/sửa nộp lại"),
        false,
        "W2: Prompt Checkpoint tuyệt đối không được nhắc bổ sung/sửa nộp lại"
      );

      // (c) W3: Special characters in fullName ($&, <, >) must be safely escaped without $& expansion
      const specialNameRes = await HomeworkAiGrader.gradeSingleSubmission(
        {
          classId: testClassId,
          classCode: testClassId,
          sessionId: `${testClassId}_SESS_01`,
          studentId: "STU_GI38_TONE_SPECIAL",
          fullName: "Nguyễn $& <B>",
          submissionId: "SUB_TONE_TEST_SPECIAL",
          originalFileName: "tone_sample.py",
          localFilePath: tonePyPath,
        },
        toneRubric,
        { anonymousId: "STUDENT_01", isCheckpoint: false, gradingMode: "ENCOURAGING" }
      );
      assert.equal(
        specialNameRes.feedbackHtml,
        "<p>Thầy khen $&amp; &lt;B&gt; viết <code>move()</code> gọn! Giữ phong độ nhé!</p>",
        `W3: tên chứa $& và <B> phải được escape HTML an toàn & không bung STUDENT_01: ${specialNameRes.feedbackHtml}`
      );
      assert.equal(
        specialNameRes.criteriaGrades[0]?.evidenceSnippet,
        "Nguyễn $& <B> viết: def move(): return True",
        "W3: evidenceSnippet không được bung $& thành STUDENT_01"
      );
    } finally {
      (toneGeminiClient as any).getGenerativeModel = origGetGenerativeModel;
    }
    console.log("  -> [RESUB-11] PASS (Concise teacher-to-student feedback tone, call-name, W1/W2/W3 & polish)");

    console.log("\n✅ TOÀN BỘ 11/11 NHÓM KIỂM THỬ RE_SUBMITTED + #tabpanel-3 + REDO-LOCK + TONE (v3.9.7+) PASS!");
  } finally {
    if (mockBrowser) {
      await mockBrowser.close().catch(() => {});
    }
    try {
      closeDb();
    } catch {}
    try {
      fs.rmSync(testTempSubDir, { recursive: true, force: true });
    } catch {}
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error("❌ KIỂM THỬ THẤT BẠI:", err);
  process.exit(1);
});
