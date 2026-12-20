/**
 * REGRESSION TEST — v3.9.55 Homework & Checkpoint Push Identity Mapping (`STU_*` + bound `lmsStudentId`)
 *
 * 100% isolated in `os.tmpdir()` with local mock GraphQL server (0 touches to `data/` or live LMS).
 *
 * Covers [H01..H09]:
 * - [H01] Real CSA04 Checkpoint 2 production shape (`STU_*` local `studentId` + bound 24-hex `lmsStudentId`
 *         vs live LMS `FindStudentSubmissionByClass.students[].id` = 24-hex & separate `studentUid`),
 *         both APPROVED and FAILED-with-hash retry -> 2/2 VERIFIED, 0 Playwright.
 * - [H02] Playwright fallback verifier (`verifyLiveSubmissionVersionBeforeWrite`) accepts `STU_*` + bound `lmsStudentId`.
 * - [H03] Missing `cachedUid` in `score_matrix_cache` resolves cleanly via bound `lmsStudentId`.
 * - [H04] Adversarial [J01]: Unbound legacy `STU_*` (`lmsStudentId=""`) against 24-hex LMS roster MUST fail closed (0 mutations)
 *         and guide teacher to sync class ("Đồng bộ lớp").
 * - [H05] Adversarial: Cross-student theft / bound `lmsStudentId` pointing to another student's `studentUid` -> fail closed (0 mutations).
 * - [H06] Adversarial: Forward duplicate, Reverse duplicate, and Mid-batch roster drift on bound `lmsStudentId` -> fail closed (0 mutations).
 * - [H07] Adversarial: Two local SQLite `students` rows sharing the same `lmsStudentId` in same class -> fail closed (0 mutations).
 * - [H08] Adversarial: Mid-flight SQLite `lmsStudentId` tamper before Read-after-Write -> fails closed (NOT marked VERIFIED).
 * - [H09] Backwards compatibility: direct 24-hex `studentId` AND legacy synthetic `STU_01` matching live `id: "STU_01"`.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3955-bound-lms-id-"));
const tmpConfigDir = path.join(tmpRoot, "config");
fs.mkdirSync(tmpConfigDir, { recursive: true });

(process.env as Record<string, string | undefined>).NODE_ENV = "test";
process.env.MINDX_DATA_DIR = tmpRoot;
process.env.MINDX_DB_PATH = path.join(tmpRoot, "v3955_test.db");
process.env.MINDX_CONFIG_DIR = tmpConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tmpRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tmpRoot, "lms_class_ids.json");
process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
process.env.MINDX_LMS_API_READ = "true";
process.env.MINDX_LMS_API_WRITE = "true";

async function main() {
  console.log("=== [v3.9.55] TEST HOMEWORK/CHECKPOINT PUSH BOUND LMS STUDENT ID ===");

  const {
    closeDb,
    computeHomeworkContentHash,
    computeLmsAttachmentsFingerprint,
    getDb,
    homeworkSubmissionRepo,
    scoreMatrixRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const {
    uploadHomeworkGradesViaApi,
    verifyLiveSubmissionVersionBeforeWrite,
  } = await import("../src/lib/lms/lms-homework-grade-writer");

  const CLASS_ID = "VT-CSA04-TST";
  const LMS_CLASS_ID = "a50974d277215cf5af349900";
  const SESSION_ID = `${CLASS_ID}_SESS_09`;
  const LESSON_CP2 = "6abc9241a481fe8e33ae0600";
  const LESSON_HW7 = "66c70ef451c826e872492485";
  const MOCK_TOKEN = "MOCK_TOKEN_V3955";

  const STU1_LOCAL = `STU_${CLASS_ID}_STUDENT_01`;
  const STU1_LMS = "68d8ff9664c084001cf4f78f";
  const STU1_UID = "68d904fba0a210baba646eb7";
  const SUB1_ID = "6adcec0d1549e4a4917e7a61";

  const STU2_LOCAL = `STU_${CLASS_ID}_STUDENT_02`;
  const STU2_LMS = "67b29e64039935106b31c7dc";
  const STU2_UID = "67b29f54dea9ca001d15d778";
  const SUB2_ID = "6adcec0c1549e4a4917e77ed";

  let mockStudents: Array<Record<string, any>> = [];
  let mockSubmissions: Array<Record<string, any>> = [];
  let capturedMarks: string[] = [];
  let findCallCount = 0;
  let onFindHook: ((callIdx: number) => void) | null = null;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const op = String(parsed.operationName || "");
      const vars = parsed.variables || {};

      if (op.startsWith("FindStudentSubmission")) {
        findCallCount++;
        if (onFindHook) onFindHook(findCallCount);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              findStudentSubmissionByClass: {
                lessons: [
                  {
                    id: LESSON_CP2,
                    name: "Bài kiểm tra định kỳ lần 2 - CP2",
                    type: "CHECKPOINT",
                    isActive: true,
                    displayOrder: 9,
                  },
                  {
                    id: LESSON_HW7,
                    name: "Homework 7 - Phân tích dự đoán",
                    type: "REVIEW_AND_PRACTICE",
                    isActive: true,
                    displayOrder: 7,
                  },
                ],
                students: mockStudents,
                submissions: mockSubmissions,
              },
            },
          })
        );
        return;
      }

      if (op === "MarkStudentSubmission" || op === "RequestRedoSubmission") {
        const p = vars.payload || {};
        capturedMarks.push(`${op}:${String(p.id || "")}`);
        const target = mockSubmissions.find((s) => s.id === p.id);
        if (target) {
          target.status = op === "RequestRedoSubmission" ? "REDO" : "MARKED";
          if (op === "MarkStudentSubmission") {
            target.score = Number.parseInt(String(p.score), 10);
          }
          target.note = String(p.note || "");
          target.markedAt = "2026-12-20T08:30:00.000Z";
        }
        const rootField =
          op === "RequestRedoSubmission" ? "requestRedoSubmission" : "markStudentSubmission";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: { studentHomework: { [rootField]: { ...target } } },
          })
        );
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ errors: [{ message: `Unexpected op ${op}` }] }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const mockUrl = `http://127.0.0.1:${port}/graphql`;

  fs.writeFileSync(
    process.env.MINDX_LMS_CLASS_IDS_PATH!,
    JSON.stringify({ [CLASS_ID]: LMS_CLASS_ID }),
    "utf8"
  );

  const db = getDb();

  const resetAll = (opts?: { omitStu1CachedUid?: boolean; stu1LmsId?: string }) => {
    capturedMarks = [];
    findCallCount = 0;
    onFindHook = null;

    db.prepare("DELETE FROM homework_submissions WHERE classId = ?").run(CLASS_ID);
    db.prepare("DELETE FROM students WHERE classId = ?").run(CLASS_ID);

    const stu1Lms = opts?.stu1LmsId !== undefined ? opts.stu1LmsId : STU1_LMS;
    studentRepo.upsert({
      studentId: STU1_LOCAL,
      classId: CLASS_ID,
      fullName: "Học Viên Một",
      isActive: 1,
      ...(stu1Lms ? { lmsStudentId: stu1Lms } : {}),
    });
    studentRepo.upsert({
      studentId: STU2_LOCAL,
      classId: CLASS_ID,
      fullName: "Học Viên Hai",
      isActive: 1,
      lmsStudentId: STU2_LMS,
    });

    mockStudents = [
      { id: STU1_LMS, studentUid: STU1_UID, displayName: "Học Viên Một" },
      { id: STU2_LMS, studentUid: STU2_UID, displayName: "Học Viên Hai" },
    ];
    mockSubmissions = [
      {
        id: SUB1_ID,
        type: "UPLOAD_FILE",
        note: "",
        score: 0,
        status: "SUBMITTED",
        category: "PRACTICE_TASK1",
        classId: LMS_CLASS_ID,
        lessonId: LESSON_CP2,
        studentUid: STU1_UID,
        submittedAt: "Sun Dec 20 2026 03:45:09 GMT+0000 (Coordinated Universal Time)",
        submittedCount: 1,
        content: { attachments: ["uploads/1797738305343-baitap.ipynb"] },
      },
      {
        id: SUB2_ID,
        type: "UPLOAD_FILE",
        note: "",
        score: 0,
        status: "SUBMITTED",
        category: "PRACTICE_TASK1",
        classId: LMS_CLASS_ID,
        lessonId: LESSON_CP2,
        studentUid: STU2_UID,
        submittedAt: "Sun Dec 20 2026 04:08:26 GMT+0000 (Coordinated Universal Time)",
        submittedCount: 1,
        content: { attachments: ["uploads/1797739703383-student2.zip"] },
      },
    ];

    scoreMatrixRepo.save(CLASS_ID, {
      success: true,
      classId: CLASS_ID,
      classCode: CLASS_ID,
      lmsClassId: LMS_CLASS_ID,
      scrapedAt: "2026-12-20T08:09:28.000Z",
      columns: [
        {
          columnId: LESSON_CP2,
          lessonId: LESSON_CP2,
          title: "Bài kiểm tra định kỳ lần 2 - CP2",
          sessionNumber: 9,
          colIndex: 0,
          lessonType: "CHECKPOINT",
        },
      ],
      rows: [
        {
          studentId: STU1_LOCAL,
          studentUid: opts?.omitStu1CachedUid ? "" : STU1_UID,
          fullName: "Học Viên Một",
          isActive: true,
          cells: {
            [LESSON_CP2]: {
              columnId: LESSON_CP2,
              submissionId: SUB1_ID,
              status: "SUBMITTED_UNGRADED",
              score: null,
              maxScore: 100,
            },
          },
        },
        {
          studentId: STU2_LOCAL,
          studentUid: STU2_UID,
          fullName: "Học Viên Hai",
          isActive: true,
          cells: {
            [LESSON_CP2]: {
              columnId: LESSON_CP2,
              submissionId: SUB2_ID,
              status: "SUBMITTED_UNGRADED",
              score: null,
              maxScore: 100,
            },
          },
        },
      ],
    });
  };

  const seedSub = (params: {
    subId: string;
    stuId: string;
    score: number;
    note: string;
    status?: "APPROVED" | "FAILED";
    mockSub?: Record<string, any>;
  }) => {
    const ms = params.mockSub || mockSubmissions.find((s) => s.id === params.subId)!;
    const fp = computeLmsAttachmentsFingerprint(ms.content?.attachments);
    const base: any = {
      submissionId: params.subId,
      classId: CLASS_ID,
      sessionId: SESSION_ID,
      studentId: params.stuId,
      fileName: "baitap.ipynb",
      fileHash: `fh_${params.subId}`,
      parseStatus: "PARSED",
      criteriaGradesJson: JSON.stringify([
        { criterionId: "C1", earnedPoints: params.score, maxPoints: 100, comment: "OK" },
      ]),
      calculatedScore: params.score,
      teacherOverrideScore: params.score,
      feedbackHtml: params.note,
      decision: "GRADE",
      status: params.status || "APPROVED",
      verifiedAt: null,
      errorMessage: params.status === "FAILED" ? "Previous Identity Guard error" : null,
      lmsSubmittedCount: ms.submittedCount,
      lmsSubmittedAt: new Date(ms.submittedAt).toISOString(),
      lmsAttachmentsFingerprint: fp,
      lmsSubmissionStatus: ms.status,
    };
    const contentHash = computeHomeworkContentHash(base);
    homeworkSubmissionRepo.upsert({ ...base, contentHash });
    return homeworkSubmissionRepo.findBySubmissionId(params.subId)!;
  };

  try {
    // [H01] Real CSA04 CP2 production shape (APPROVED + FAILED-with-hash retry) -> 2/2 VERIFIED
    console.log("\n[H01] Kiểm tra đẩy điểm CP2 với STU_* đã gắn lmsStudentId (APPROVED + FAILED retry)...");
    {
      resetAll();
      seedSub({ subId: SUB1_ID, stuId: STU1_LOCAL, score: 90, note: "<p>Thầy khen Học Viên Một làm tốt!</p>", status: "APPROVED" });
      seedSub({ subId: SUB2_ID, stuId: STU2_LOCAL, score: 100, note: "<p>Thầy khen Học Viên Hai xuất sắc!</p>", status: "FAILED" });

      const res = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
        markedByOverride: "65f0112233445566778899aa",
      });

      assert.equal(res.failedCount, 0, `Expected 0 failures, got: ${JSON.stringify(res.results)}`);
      assert.equal(res.verifiedCount, 2, "Expected 2/2 VERIFIED");
      assert.deepEqual(capturedMarks, [`MarkStudentSubmission:${SUB1_ID}`, `MarkStudentSubmission:${SUB2_ID}`]);
      assert.equal(homeworkSubmissionRepo.findBySubmissionId(SUB1_ID)?.status, "VERIFIED");
      assert.equal(homeworkSubmissionRepo.findBySubmissionId(SUB2_ID)?.status, "VERIFIED");
      assert.equal(mockSubmissions[0].score, 90);
      assert.equal(mockSubmissions[1].score, 100);
      console.log("  -> PASS [H01].");
    }

    // [H02] Playwright fallback verifier (`verifyLiveSubmissionVersionBeforeWrite`) accepts bound `lmsStudentId`
    console.log("\n[H02] Kiểm tra verifyLiveSubmissionVersionBeforeWrite (Playwright fallback) với STU_* + bound lmsStudentId...");
    {
      resetAll();
      const rec = seedSub({ subId: SUB1_ID, stuId: STU1_LOCAL, score: 90, note: "<p>Tốt!</p>" });
      const vRes = await verifyLiveSubmissionVersionBeforeWrite({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        expectedLessonId: LESSON_CP2,
        lmsClassIdOverride: LMS_CLASS_ID,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        approvedRecord: rec,
        approvedHash: rec.contentHash || "",
        fullName: "Học Viên Một",
        expectedStudentUid: STU1_UID,
      });
      assert.equal(vRes.ok, true, `Expected verifyLiveSubmissionVersionBeforeWrite ok=true, got: ${vRes.reason}`);
      assert.equal(vRes.liveSub?.id, SUB1_ID);
      console.log("  -> PASS [H02].");
    }

    // [H03] Missing cachedUid in score_matrix_cache resolves safely via bound lmsStudentId
    console.log("\n[H03] Kiểm tra thiếu cachedUid trong score_matrix vẫn đối chiếu an toàn qua bound lmsStudentId...");
    {
      resetAll({ omitStu1CachedUid: true });
      seedSub({ subId: SUB1_ID, stuId: STU1_LOCAL, score: 95, note: "<p>Rất tốt!</p>" });
      const res = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        submissionId: SUB1_ID,
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(res.verifiedCount, 1, `Expected 1 VERIFIED, got: ${JSON.stringify(res.results)}`);
      assert.deepEqual(capturedMarks, [`MarkStudentSubmission:${SUB1_ID}`]);
      console.log("  -> PASS [H03].");
    }

    // [H04] Adversarial [J01]: Unbound STU_* (`lmsStudentId=""`) against 24-hex live LMS roster MUST fail closed
    console.log("\n[H04] Kiểm tra chặn fail-closed với STU_* chưa gắn lmsStudentId (J01)...");
    {
      resetAll({ stu1LmsId: "" });
      const rec = seedSub({ subId: SUB1_ID, stuId: STU1_LOCAL, score: 90, note: "<p>Tốt!</p>" });

      const apiRes = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        submissionId: SUB1_ID,
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(apiRes.verifiedCount, 0);
      assert.equal(apiRes.failedCount, 1);
      assert.deepEqual(capturedMarks, [], "Unbound STU_* MUST send 0 mutations");
      const errMsg = String(apiRes.results[0]?.error || "");
      assert.ok(errMsg.includes("[Identity Guard]"), `Expected [Identity Guard], got: ${errMsg}`);
      assert.ok(errMsg.includes("Đồng bộ lớp"), `Expected clear sync guidance, got: ${errMsg}`);

      const pwRes = await verifyLiveSubmissionVersionBeforeWrite({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        expectedLessonId: LESSON_CP2,
        lmsClassIdOverride: LMS_CLASS_ID,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        approvedRecord: rec,
        approvedHash: rec.contentHash || "",
        fullName: "Học Viên Một",
        expectedStudentUid: STU1_UID,
      });
      assert.equal(pwRes.ok, false, "Playwright fallback verifier must also fail closed on unbound STU_*");
      assert.ok(String(pwRes.reason || "").includes("[Identity Guard]"));
      console.log("  -> PASS [H04].");
    }

    // [H05] Adversarial: Cross-student theft (bound lmsStudentId belongs to Student 1, submission belongs to Student 2's UID)
    console.log("\n[H05] Kiểm tra chặn chéo học viên (submission thuộc studentUid của bạn khác)...");
    {
      resetAll();
      // Point SUB1_ID to STU2_UID on live LMS
      mockSubmissions[0].studentUid = STU2_UID;
      seedSub({ subId: SUB1_ID, stuId: STU1_LOCAL, score: 90, note: "<p>Tốt!</p>" });
      const res = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        submissionId: SUB1_ID,
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(res.verifiedCount, 0);
      assert.equal(res.failedCount, 1);
      assert.deepEqual(capturedMarks, [], "Cross-student UID mismatch MUST send 0 mutations");
      assert.ok(String(res.results[0]?.error || "").includes("[Identity Guard]"));
      console.log("  -> PASS [H05].");
    }

    // [H06] Adversarial: Forward dup, Reverse dup, Roster drift, and Mid-batch drift on bound lmsStudentId
    console.log("\n[H06] Kiểm tra chặn Duplicate Roster (2 chiều) & Roster Drift trên bound lmsStudentId...");
    {
      // 6a. Forward duplicate (same 24-hex id mapped to 2 distinct UIDs)
      resetAll();
      mockStudents.push({ id: STU1_LMS, studentUid: STU2_UID, displayName: "Học Viên Một" });
      seedSub({ subId: SUB1_ID, stuId: STU1_LOCAL, score: 90, note: "<p>Tốt!</p>" });
      const rFwd = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        submissionId: SUB1_ID,
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(rFwd.verifiedCount, 0);
      assert.deepEqual(capturedMarks, []);
      assert.ok(String(rFwd.results[0]?.error || "").includes("Duplicate Roster"));

      // 6b. Reverse duplicate (2 distinct 24-hex ids claiming same STU1_UID)
      resetAll();
      mockStudents.push({ id: STU2_LMS, studentUid: STU1_UID, displayName: "Học Viên Hai" });
      seedSub({ subId: SUB1_ID, stuId: STU1_LOCAL, score: 90, note: "<p>Tốt!</p>" });
      const rRev = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        submissionId: SUB1_ID,
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(rRev.verifiedCount, 0);
      assert.deepEqual(capturedMarks, []);
      assert.ok(String(rRev.results[0]?.error || "").includes("[Identity Guard]"));

      // 6c. Roster drift (cached STU1_UID != live STU2_UID for STU1_LMS)
      resetAll();
      mockStudents = [
        { id: STU1_LMS, studentUid: STU2_UID, displayName: "Học Viên Một" },
        { id: STU2_LMS, studentUid: STU1_UID, displayName: "Học Viên Hai" },
      ];
      seedSub({ subId: SUB1_ID, stuId: STU1_LOCAL, score: 90, note: "<p>Tốt!</p>" });
      const rDrift = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        submissionId: SUB1_ID,
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(rDrift.verifiedCount, 0);
      assert.deepEqual(capturedMarks, []);
      assert.ok(String(rDrift.results[0]?.error || "").includes("Roster Drift"));

      // 6d. Mid-batch roster drift (preFlight had STU2_LMS -> STU2_UID; item 2 query swaps STU2_LMS -> STU1_UID)
      resetAll();
      seedSub({ subId: SUB1_ID, stuId: STU1_LOCAL, score: 90, note: "<p>Tốt!</p>" });
      seedSub({ subId: SUB2_ID, stuId: STU2_LOCAL, score: 85, note: "<p>Khá!</p>" });
      onFindHook = (callIdx) => {
        if (callIdx === 3) {
          // 1 = preFlight, 2 = readback for item 1, 3 = liveItemSnap for item 2
          mockStudents[1].studentUid = "999999999999999999999999";
        }
      };
      const rMid = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(rMid.verifiedCount, 1);
      assert.equal(rMid.failedCount, 1);
      assert.deepEqual(capturedMarks, [`MarkStudentSubmission:${SUB1_ID}`], "Mid-batch roster drift MUST block item 2 mutation");
      console.log("  -> PASS [H06].");
    }

    // [H07] Adversarial: Duplicate local lmsStudentId across two local rows in SQLite
    console.log("\n[H07] Kiểm tra chặn trùng lmsStudentId giữa 2 hồ sơ học viên trong cùng lớp SQLite...");
    {
      resetAll();
      // Directly insert a second local student row claiming the exact same STU1_LMS
      db.prepare(
        `INSERT INTO students (studentId, classId, fullName, isActive, avatarUrl, lmsStudentId) VALUES (?, ?, ?, 1, '', ?)`
      ).run(`STU_${CLASS_ID}_CLONE`, CLASS_ID, "Học Viên Clone", STU1_LMS);
      const rec = seedSub({ subId: SUB1_ID, stuId: STU1_LOCAL, score: 90, note: "<p>Tốt!</p>" });

      const apiRes = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        submissionId: SUB1_ID,
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(apiRes.verifiedCount, 0);
      assert.equal(apiRes.failedCount, 1);
      assert.deepEqual(capturedMarks, [], "Duplicate local lmsStudentId MUST send 0 mutations");
      assert.ok(String(apiRes.results[0]?.error || "").includes("[Identity Guard]"));

      const pwRes = await verifyLiveSubmissionVersionBeforeWrite({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        expectedLessonId: LESSON_CP2,
        lmsClassIdOverride: LMS_CLASS_ID,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        approvedRecord: rec,
        approvedHash: rec.contentHash || "",
        fullName: "Học Viên Một",
        expectedStudentUid: STU1_UID,
      });
      assert.equal(pwRes.ok, false);
      assert.ok(String(pwRes.reason || "").includes("[Identity Guard]"));
      console.log("  -> PASS [H07].");
    }

    // [H08] Adversarial: Mid-flight SQLite lmsStudentId tamper before Read-after-Write
    console.log("\n[H08] Kiểm tra chặn khi lmsStudentId trong SQLite bị sửa đổi ngay trước Read-after-Write...");
    {
      resetAll();
      seedSub({ subId: SUB1_ID, stuId: STU1_LOCAL, score: 90, note: "<p>Tốt!</p>" });
      onFindHook = (callIdx) => {
        if (callIdx === 2) {
          // Tamper lmsStudentId in SQLite immediately before Read-after-Write check
          db.prepare("UPDATE students SET lmsStudentId = ? WHERE classId = ? AND studentId = ?").run(
            STU2_LMS,
            CLASS_ID,
            STU1_LOCAL
          );
        }
      };
      const res = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        submissionId: SUB1_ID,
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(res.verifiedCount, 0, "MUST NOT mark VERIFIED if lmsStudentId changed mid-flight");
      assert.equal(res.failedCount, 1);
      assert.ok(String(res.results[0]?.error || "").includes("[Reconciliation Required]"));
      const afterTamper = homeworkSubmissionRepo.findBySubmissionId(SUB1_ID);
      assert.equal(afterTamper?.status, "FAILED");
      assert.equal(afterTamper?.contentHash, "", "contentHash must be cleared to prevent silent auto-retry");
      capturedMarks = [];
      onFindHook = null;
      const retryRes = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        submissionId: SUB1_ID,
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(retryRes.verifiedCount, 0);
      assert.deepEqual(capturedMarks, [], "Follow-up retry after post-write lmsStudentId tamper MUST send 0 mutations");
      console.log("  -> PASS [H08].");
    }

    // [H09] Backwards compatibility: direct 24-hex studentId AND legacy synthetic STU_01 matching id="STU_01"
    console.log("\n[H09] Kiểm tra tương thích ngược (studentId là 24-hex trực tiếp & STU_01 khớp id='STU_01')...");
    {
      resetAll();
      // 9a. Direct 24-hex studentId in SQLite (no STU_ prefix)
      db.prepare("DELETE FROM homework_submissions WHERE classId = ?").run(CLASS_ID);
      db.prepare("DELETE FROM students WHERE classId = ?").run(CLASS_ID);
      studentRepo.upsert({
        studentId: STU1_LMS,
        classId: CLASS_ID,
        fullName: "Học Viên Trực Tiếp",
        isActive: 1,
      });
      studentRepo.upsert({
        studentId: "STU_LEGACY_01",
        classId: CLASS_ID,
        fullName: "Học Viên Legacy",
        isActive: 1,
      });
      mockStudents = [
        { id: STU1_LMS, studentUid: STU1_UID, displayName: "Học Viên Trực Tiếp" },
        { id: "STU_LEGACY_01", studentUid: STU2_UID, displayName: "Học Viên Legacy" },
      ];
      scoreMatrixRepo.save(CLASS_ID, {
        success: true,
        classId: CLASS_ID,
        classCode: CLASS_ID,
        lmsClassId: LMS_CLASS_ID,
        scrapedAt: "2026-12-20T08:09:28.000Z",
        columns: [
          {
            columnId: LESSON_CP2,
            lessonId: LESSON_CP2,
            title: "Bài kiểm tra định kỳ lần 2 - CP2",
            sessionNumber: 9,
            colIndex: 0,
            lessonType: "CHECKPOINT",
          },
        ],
        rows: [
          {
            studentId: STU1_LMS,
            studentUid: STU1_UID,
            fullName: "Học Viên Trực Tiếp",
            isActive: true,
            cells: { [LESSON_CP2]: { columnId: LESSON_CP2, submissionId: SUB1_ID, status: "SUBMITTED_UNGRADED", score: null, maxScore: 100 } },
          },
          {
            studentId: "STU_LEGACY_01",
            studentUid: STU2_UID,
            fullName: "Học Viên Legacy",
            isActive: true,
            cells: { [LESSON_CP2]: { columnId: LESSON_CP2, submissionId: SUB2_ID, status: "SUBMITTED_UNGRADED", score: null, maxScore: 100 } },
          },
        ],
      });
      seedSub({ subId: SUB1_ID, stuId: STU1_LMS, score: 88, note: "<p>Tốt!</p>" });
      seedSub({ subId: SUB2_ID, stuId: "STU_LEGACY_01", score: 92, note: "<p>Tốt!</p>" });

      const res = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(res.failedCount, 0, `Expected 0 failures, got: ${JSON.stringify(res.results)}`);
      assert.equal(res.verifiedCount, 2);
      assert.deepEqual(capturedMarks, [`MarkStudentSubmission:${SUB1_ID}`, `MarkStudentSubmission:${SUB2_ID}`]);
      console.log("  -> PASS [H09].");
    }

    // [H10] Round 1 P1-1: Unbound STU_* / Garbage non-24-hex lmsStudentId / Bound student absent from 24-hex roster
    console.log("\n[H10] [P1-1] Kiểm tra chặn fail-closed unbound STU_* vắng mặt, lmsStudentId rác & bound student bị xóa khỏi lớp 24-hex...");
    {
      // 10a. Unbound STU_* absent from live 24-hex roster (ADV-04)
      resetAll({ stu1LmsId: "" });
      mockStudents = [{ id: STU2_LMS, studentUid: STU2_UID, displayName: "Học Viên Hai" }];
      seedSub({ subId: SUB1_ID, stuId: STU1_LOCAL, score: 90, note: "<p>Tốt!</p>" });
      const rUnboundAbsent = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        submissionId: SUB1_ID,
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(rUnboundAbsent.verifiedCount, 0);
      assert.deepEqual(capturedMarks, [], "ADV-04 unbound STU_* absent from 24-hex roster MUST send 0 mutations");
      assert.ok(String(rUnboundAbsent.results[0]?.error || "").includes("Đồng bộ lớp"));

      // 10b. Malformed non-24-hex lmsStudentId (ADV-05a)
      resetAll({ stu1LmsId: "GARBAGE_NOT_HEX_ID" });
      mockStudents = [{ id: STU2_LMS, studentUid: STU2_UID, displayName: "Học Viên Hai" }];
      seedSub({ subId: SUB1_ID, stuId: STU1_LOCAL, score: 90, note: "<p>Tốt!</p>" });
      const rGarbage = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        submissionId: SUB1_ID,
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(rGarbage.verifiedCount, 0);
      assert.deepEqual(capturedMarks, [], "ADV-05a non-24-hex lmsStudentId MUST send 0 mutations");
      assert.ok(String(rGarbage.results[0]?.error || "").includes("24-hex"));

      // 10c. Bound 24-hex student removed from live 24-hex roster (ADV-05d)
      resetAll();
      mockStudents = [{ id: STU2_LMS, studentUid: STU2_UID, displayName: "Học Viên Hai" }];
      seedSub({ subId: SUB1_ID, stuId: STU1_LOCAL, score: 90, note: "<p>Tốt!</p>" });
      const rRemoved = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        submissionId: SUB1_ID,
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(rRemoved.verifiedCount, 0);
      assert.deepEqual(capturedMarks, [], "ADV-05d bound student missing from live 24-hex roster MUST send 0 mutations");
      assert.ok(String(rRemoved.results[0]?.error || "").includes("[Identity Guard]"));
      console.log("  -> PASS [H10].");
    }

    // [H11] Round 1 P2-1: Mid-batch SQLite lmsStudentId unbind/collision before item 2 mutation (ADV-01 & ADV-08)
    console.log("\n[H11] [P2-1] Kiểm tra đọc lại SQLite lmsStudentId ngay trước lệnh ghi (ADV-01 unbind & ADV-08 collision)...");
    {
      // 11a. ADV-01: Clear item 2 lmsStudentId during callIdx === 3 (item 2 pre-flight query)
      resetAll();
      seedSub({ subId: SUB1_ID, stuId: STU1_LOCAL, score: 90, note: "<p>Tốt!</p>" });
      seedSub({ subId: SUB2_ID, stuId: STU2_LOCAL, score: 85, note: "<p>Khá!</p>" });
      onFindHook = (callIdx) => {
        if (callIdx === 3) {
          db.prepare("UPDATE students SET lmsStudentId = '' WHERE classId = ? AND studentId = ?").run(
            CLASS_ID,
            STU2_LOCAL
          );
        }
      };
      const rAdv01 = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(rAdv01.verifiedCount, 1);
      assert.equal(rAdv01.failedCount, 1);
      assert.deepEqual(capturedMarks, [`MarkStudentSubmission:${SUB1_ID}`], "ADV-01 MUST NOT dispatch item 2 mutation");

      // 11b. ADV-08: Reassign item 2 lmsStudentId to collide with item 1 during callIdx === 3
      resetAll();
      seedSub({ subId: SUB1_ID, stuId: STU1_LOCAL, score: 90, note: "<p>Tốt!</p>" });
      seedSub({ subId: SUB2_ID, stuId: STU2_LOCAL, score: 85, note: "<p>Khá!</p>" });
      onFindHook = (callIdx) => {
        if (callIdx === 3) {
          db.prepare("UPDATE students SET lmsStudentId = ? WHERE classId = ? AND studentId = ?").run(
            STU1_LMS,
            CLASS_ID,
            STU2_LOCAL
          );
        }
      };
      const rAdv08 = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(rAdv08.verifiedCount, 1);
      assert.equal(rAdv08.failedCount, 1);
      assert.deepEqual(capturedMarks, [`MarkStudentSubmission:${SUB1_ID}`], "ADV-08 MUST NOT dispatch item 2 mutation");
      console.log("  -> PASS [H11].");
    }

    // [H12] Round 1 P2-2: Contradictory 24-hex studentId !== lmsStudentId & strict liveUid === expectedStudentUid (ADV-02)
    console.log("\n[H12] [P2-2] Kiểm tra chặn ghi đè bài bạn khác qua studentId=STU2_UID + lmsStudentId=STU1_LMS (ADV-02)...");
    {
      resetAll();
      db.prepare("DELETE FROM homework_submissions WHERE classId = ?").run(CLASS_ID);
      db.prepare("DELETE FROM students WHERE classId = ?").run(CLASS_ID);
      db.prepare(
        `INSERT INTO students (studentId, classId, fullName, isActive, avatarUrl, lmsStudentId) VALUES (?, ?, ?, 1, '', ?)`
      ).run(STU2_UID, CLASS_ID, "Học Viên Lệch Mã", STU1_LMS);
      scoreMatrixRepo.save(CLASS_ID, {
        success: true,
        classId: CLASS_ID,
        classCode: CLASS_ID,
        lmsClassId: LMS_CLASS_ID,
        scrapedAt: "2026-12-20T08:09:28.000Z",
        columns: [
          {
            columnId: LESSON_CP2,
            lessonId: LESSON_CP2,
            title: "Bài kiểm tra định kỳ lần 2 - CP2",
            sessionNumber: 9,
            colIndex: 0,
            lessonType: "CHECKPOINT",
          },
        ],
        rows: [
          {
            studentId: STU2_UID,
            studentUid: STU1_UID,
            fullName: "Học Viên Lệch Mã",
            isActive: true,
            cells: { [LESSON_CP2]: { columnId: LESSON_CP2, submissionId: SUB2_ID, status: "SUBMITTED_UNGRADED", score: null, maxScore: 100 } },
          },
        ],
      });
      seedSub({ subId: SUB2_ID, stuId: STU2_UID, score: 15, note: "<p>Điểm nhầm bạn!</p>" });
      const rAdv02 = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        submissionId: SUB2_ID,
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(rAdv02.verifiedCount, 0);
      assert.deepEqual(capturedMarks, [], "ADV-02 contradictory 24-hex ID MUST send 0 mutations");
      assert.equal(mockSubmissions[1].score, 0, "Student 2 submission must stay untouched");
      console.log("  -> PASS [H12].");
    }

    // [H13] Round 1 P2-3: Post-write Read-after-Write rbUidResolution conflict clears contentHash -> 0 duplicate REDO on retry (ADV-03)
    console.log("\n[H13] [P2-3] Kiểm tra xung đột danh sách LMS khi Read-after-Write REDO xóa contentHash & chặn gửi trùng (ADV-03)...");
    {
      resetAll();
      const hwSessId = `${CLASS_ID}_SESS_07`;
      const redoSubId = "6adcec0d1549e4a4917e7999";
      const redoMockSub = {
        id: redoSubId,
        type: "UPLOAD_FILE",
        note: "",
        score: 0,
        status: "SUBMITTED",
        category: "PRACTICE_TASK1",
        classId: LMS_CLASS_ID,
        lessonId: LESSON_HW7,
        studentUid: STU1_UID,
        submittedAt: "Sun Dec 20 2026 03:45:09 GMT+0000 (Coordinated Universal Time)",
        submittedCount: 1,
        content: { attachments: ["uploads/1797738305343-hw7.ipynb"] },
      };
      mockSubmissions.push(redoMockSub);
      scoreMatrixRepo.save(CLASS_ID, {
        success: true,
        classId: CLASS_ID,
        classCode: CLASS_ID,
        lmsClassId: LMS_CLASS_ID,
        scrapedAt: "2026-12-20T08:09:28.000Z",
        columns: [
          {
            columnId: LESSON_HW7,
            lessonId: LESSON_HW7,
            title: "Homework 7 - Phân tích dự đoán",
            sessionNumber: 7,
            colIndex: 0,
            lessonType: "REVIEW_AND_PRACTICE",
          },
        ],
        rows: [
          {
            studentId: STU1_LOCAL,
            studentUid: STU1_UID,
            fullName: "Học Viên Một",
            isActive: true,
            cells: { [LESSON_HW7]: { columnId: LESSON_HW7, submissionId: redoSubId, status: "SUBMITTED_UNGRADED", score: null, maxScore: 100 } },
          },
        ],
      });
      const fp = computeLmsAttachmentsFingerprint(redoMockSub.content.attachments);
      const redoBase: any = {
        submissionId: redoSubId,
        classId: CLASS_ID,
        sessionId: hwSessId,
        studentId: STU1_LOCAL,
        fileHash: "fh_redo",
        parseStatus: "PARSED",
        criteriaGradesJson: JSON.stringify([{ criterionId: "C1", earnedPoints: 0, maxPoints: 100, comment: "Thiếu bài" }]),
        calculatedScore: 0,
        teacherOverrideScore: 0,
        feedbackHtml: "<p>Con bổ sung phần hồi quy nhé.</p>",
        decision: "REDO",
        status: "APPROVED",
        verifiedAt: null,
        errorMessage: null,
        lmsSubmittedCount: 1,
        lmsSubmittedAt: new Date(redoMockSub.submittedAt).toISOString(),
        lmsAttachmentsFingerprint: fp,
        lmsSubmissionStatus: "SUBMITTED",
      };
      homeworkSubmissionRepo.upsert({ ...redoBase, contentHash: computeHomeworkContentHash(redoBase) });

      // Inject live roster reverse-duplicate during Read-after-Write (callIdx === 2)
      onFindHook = (callIdx) => {
        if (callIdx === 2) {
          mockStudents.push({ id: STU2_LMS, studentUid: STU1_UID, displayName: "Học Viên Hai" });
        }
      };
      const run1 = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: hwSessId,
        lessonId: LESSON_HW7,
        lessonKind: "HOMEWORK",
        submissionId: redoSubId,
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(run1.verifiedCount, 0);
      assert.equal(run1.failedCount, 1);
      assert.ok(String(run1.results[0]?.error || "").includes("[Reconciliation Required]"));
      assert.deepEqual(capturedMarks, [`RequestRedoSubmission:${redoSubId}`]);
      assert.equal(homeworkSubmissionRepo.findBySubmissionId(redoSubId)?.contentHash, "");

      // Run 2 retry MUST send 0 duplicate RequestRedoSubmission mutations!
      onFindHook = null;
      mockStudents = [
        { id: STU1_LMS, studentUid: STU1_UID, displayName: "Học Viên Một" },
        { id: STU2_LMS, studentUid: STU2_UID, displayName: "Học Viên Hai" },
      ];
      const run2 = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: hwSessId,
        lessonId: LESSON_HW7,
        lessonKind: "HOMEWORK",
        submissionId: redoSubId,
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(run2.verifiedCount, 0);
      assert.deepEqual(
        capturedMarks,
        [`RequestRedoSubmission:${redoSubId}`],
        "ADV-03 retry MUST NOT dispatch duplicate RequestRedoSubmission mutation"
      );
      console.log("  -> PASS [H13].");
    }

    // [H14] Round 1 P3-1 & P3-2: Case-insensitive 24-hex SQLite duplicate (ADV-05b) & conflicting live stuId entry (ADV-05c)
    console.log("\n[H14] [P3-1/P3-2] Kiểm tra trùng lmsStudentId khác hoa/thường (ADV-05b) & xung đột stuId song song trên LMS (ADV-05c)...");
    {
      // 14a. ADV-05b: Uppercase hex duplicate in SQLite
      resetAll();
      db.prepare(
        `INSERT INTO students (studentId, classId, fullName, isActive, avatarUrl, lmsStudentId) VALUES (?, ?, ?, 1, '', ?)`
      ).run(`STU_${CLASS_ID}_UPPER`, CLASS_ID, "Học Viên Hoa", STU1_LMS.toUpperCase());
      seedSub({ subId: SUB1_ID, stuId: STU1_LOCAL, score: 90, note: "<p>Tốt!</p>" });
      const rCaseDup = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        submissionId: SUB1_ID,
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(rCaseDup.verifiedCount, 0);
      assert.deepEqual(capturedMarks, [], "ADV-05b case-insensitive SQLite duplicate MUST send 0 mutations");

      // 14b. ADV-05c: liveSnap.students contains BOTH boundLmsId -> STU1_UID AND stuId -> STU2_UID
      resetAll();
      mockStudents.push({ id: STU1_LOCAL, studentUid: STU2_UID, displayName: "Học Viên Một" });
      seedSub({ subId: SUB1_ID, stuId: STU1_LOCAL, score: 90, note: "<p>Tốt!</p>" });
      const rConflictStuId = await uploadHomeworkGradesViaApi({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: SESSION_ID,
        lessonId: LESSON_CP2,
        lessonKind: "CHECKPOINT",
        submissionId: SUB1_ID,
        preferApiWrite: true,
        graphqlEndpoint: mockUrl,
        authTokenOverride: MOCK_TOKEN,
        lmsClassIdOverride: LMS_CLASS_ID,
      });
      assert.equal(rConflictStuId.verifiedCount, 0);
      assert.deepEqual(capturedMarks, [], "ADV-05c conflicting local stuId entry on live roster MUST send 0 mutations");
      console.log("  -> PASS [H14].");
    }

    console.log("\n✅ ALL v3.9.55 BOUND LMS STUDENT ID TESTS [H01..H14] PASSED 100%!");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      closeDb();
    } catch {}
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error("❌ FAIL test-v3955-homework-bound-lms-id:", err);
  process.exit(1);
});
