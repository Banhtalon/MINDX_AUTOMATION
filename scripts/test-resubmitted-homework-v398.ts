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
  } = await import("../src/lib/db/sqlite");
  const {
    ScoreScraper,
    isLmsSubmittedStatus,
  } = await import("../src/lib/playwright/scrape-scores");
  const { SubmissionDownloader } = await import("../src/lib/playwright/download-submissions");
  const { GET: getSubmissionsRoute } = await import(
    "../src/app/api/homework-grader/submissions/route"
  );
  const { computeAdminClassAudits } = await import(
    "../src/lib/admin-center/admin-lms-scanner"
  );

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

    console.log("\n✅ TOÀN BỘ 7/7 NHÓM KIỂM THỬ RE_SUBMITTED (v3.9.7+) PASS!");
  } finally {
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
