/**
 * ISOLATED REGRESSION & AUDIT CLOSURE TEST SUITE — v3.9.44
 * Covers Audit Groups: B1, B2, B3, B4, B5, OCR, Z1a-c, Z2a-c + Owner Locked Decisions #1-#3.
 *
 * 100% isolated inside `os.tmpdir()` (zero touches to live `data/`, `playwright-auth/`, or network).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3944-btvn-zalo-"));
const tempConfigDir = path.join(tempDir, "config");
const tempTokenDir = path.join(tempDir, "tokens");
const tempLmsClassIdsPath = path.join(tempDir, "lms_class_ids.json");
fs.mkdirSync(tempConfigDir, { recursive: true });
fs.mkdirSync(tempTokenDir, { recursive: true });

process.env.MINDX_DB_PATH = path.join(tempDir, "test_v3944.db");
process.env.MINDX_DATA_DIR = tempDir;
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_LMS_TOKEN_DIR = tempTokenDir;
process.env.MINDX_LMS_CLASS_IDS_PATH = tempLmsClassIdsPath;
process.env.MINDX_LMS_API_READ = "true";
process.env.LMS_USERNAME = process.env.LMS_USERNAME || "teacher.v3944@mindx.net.vn";
process.env.LMS_PASSWORD = process.env.LMS_PASSWORD || "DummyPassword#V3944";
process.env.ALLOWED_LOCAL_DIRS = tempDir;

function writeFakeTeacherToken(tokenDir: string) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      sub: "teacher_v3944",
      email: process.env.LMS_USERNAME,
      exp: Math.floor(Date.now() / 1000) + 7200,
    })
  ).toString("base64url");
  fs.writeFileSync(
    path.join(tokenDir, "lms_token_teacher.json"),
    JSON.stringify({
      role: "TEACHER",
      username: process.env.LMS_USERNAME,
      email: process.env.LMS_USERNAME,
      userId: "uid_teacher_v3944",
      firebaseApiKey: "AIzaDummyApiKeyV3944",
      idToken: `${header}.${payload}.sig`,
      refreshToken: "refresh_teacher_v3944",
      expiresAtMs: Date.now() + 3600_000,
      updatedAt: new Date().toISOString(),
    }),
    "utf8"
  );
}

async function main() {
  console.log("=== BỘ KIỂM THỬ CÔ LẬP v3.9.44: B1..B5 + OCR + Z1a-c + Z2a-c + OWNER DECISIONS ===");

  const { closeDb, getDb, studentRepo, scoreMatrixRepo } = await import("../src/lib/db/sqlite");
  const { saveLmsClassIdMapping } = await import("../src/lib/db/json-config");
  const { setLmsHttpTransportForTest } = await import("../src/lib/lms/lms-http-client");
  const { ScoreScraper } = await import("../src/lib/playwright/scrape-scores");
  const {
    evaluateZaloHomeworkCellStatus,
    extractPracticeTaskIndex,
    formatBtvnStudentWithTasks,
  } = await import("../src/lib/report-card/homework-completion-helpers");
  const {
    lookupPreviousSessionUnsubmittedBtvn,
    parseBtvnImageOcrResponse,
  } = await import("../src/lib/homework/lms-btvn-lookup");
  const { buildCheckpointZaloSummaryBlock } = await import(
    "../src/lib/checkpoint/checkpoint-competency"
  );
  const { buildAutoZaloBroadcastText } = await import("../src/lib/zalo/zalo-summary");

  writeFakeTeacherToken(tempTokenDir);

  const seedMatrixRaw = (classId: string, mat: unknown) => {
    getDb()
      .prepare(
        `INSERT INTO score_matrix_cache (classId, matrixJson, updatedAt)
         VALUES (?, ?, datetime('now', 'localtime'))
         ON CONFLICT(classId) DO UPDATE SET matrixJson = excluded.matrixJson, updatedAt = datetime('now', 'localtime')`
      )
      .run(classId, JSON.stringify(mat));
  };

  try {
    // =========================================================================
    // SUITE 1 — B1: Bidirectional DB <-> LMS Roster Check (moved, extra_active, extra_active_explicit)
    // =========================================================================
    console.log("\n[1] Kiểm tra B1: Đối chiếu 2 chiều DB <-> LMS (moved, extra_active, extra_active_explicit)...");

    // 1a. `moved`: local DB still says isActive=1 for B, live GetClassById says activeInClass=false
    {
      const clsMoved = "VT-C4K-V3944_MOVED";
      const lmsIdMoved = "67a999999999999999990001";
      saveLmsClassIdMapping(clsMoved, lmsIdMoved);
      studentRepo.upsert({
        studentId: "MV_A",
        lmsStudentId: "MV_A",
        classId: clsMoved,
        fullName: "Nguyễn Minh An",
        isActive: 1,
      });
      studentRepo.upsert({
        studentId: "MV_B",
        lmsStudentId: "MV_B",
        classId: clsMoved,
        fullName: "Trần Chuyển Lớp",
        isActive: 1, // Stale local DB still thinks active!
      });

      setLmsHttpTransportForTest(async ({ body }) => {
        const parsed = JSON.parse(String(body || "{}"));
        const op = String(parsed?.operationName || "");
        if (op.includes("GetClassById")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: Buffer.from(
              JSON.stringify({
                data: {
                  classesById: {
                    id: lmsIdMoved,
                    name: clsMoved,
                    course: { id: "c_jsa", name: "JSA" },
                    students: [
                      { activeInClass: true, student: { id: "MV_A", fullName: "Nguyễn Minh An" } },
                      { activeInClass: false, student: { id: "MV_B", fullName: "Trần Chuyển Lớp" } },
                    ],
                    slots: [{ _id: "sl1", index: 0, studentAttendance: [] }],
                  },
                },
              }),
              "utf8"
            ),
          };
        }
        if (op.includes("FindStudentSubmissionByClass")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: Buffer.from(
              JSON.stringify({
                data: {
                  findStudentSubmissionByClass: {
                    lessons: [
                      { id: "L1", name: "Homework 1", type: "REVIEW_AND_PRACTICE", displayOrder: 1 },
                    ],
                    students: [
                      { id: "MV_A", studentUid: "MV_A", displayName: "Nguyễn Minh An", lessonIds: ["L1"] },
                      { id: "MV_B", studentUid: "MV_B", displayName: "Trần Chuyển Lớp", lessonIds: ["L1"] },
                    ],
                    submissions: [
                      {
                        id: "sub_mv_a",
                        studentUid: "MV_A",
                        lessonId: "L1",
                        category: "PRACTICE_TASK1",
                        type: "UPLOAD_FILE",
                        status: "MARKED",
                        score: 95,
                        submittedCount: 1,
                      },
                      {
                        id: "sub_mv_b",
                        studentUid: "MV_B",
                        lessonId: "L1",
                        category: "PRACTICE_TASK1",
                        type: "UPLOAD_FILE",
                        status: "NOT_SUBMITTED",
                        submittedCount: 0,
                      },
                    ],
                  },
                },
              }),
              "utf8"
            ),
          };
        }
        return { status: 404, headers: {}, body: Buffer.from("{}") };
      });

      try {
        const scraped = await ScoreScraper.scrapeClassScores(clsMoved, { apiOnly: true });
        assert.equal(scraped.success, true, `B1 moved scrape must succeed: ${scraped.error}`);
        const rowA = scraped.rows.find((r) => r.studentId === "MV_A");
        const rowB = scraped.rows.find((r) => r.studentId === "MV_B");
        assert.equal(rowA?.isActive, true);
        assert.equal(
          rowB?.isActive,
          false,
          "B1 (moved): Live GetClassById activeInClass=false MUST override stale local DB isActive=1"
        );
        const snapB = scraped.reportCardSnapshot?.students.find((s) => s.studentId === "MV_B");
        assert.equal(
          snapB?.isActive,
          false,
          "B1 (moved): ReportCard snapshot must also reflect live activeInClass=false"
        );

        const lookup = await lookupPreviousSessionUnsubmittedBtvn({
          classId: clsMoved,
          sessionNumber: 2,
          cacheOnly: true,
        });
        assert.equal(lookup.status, "NEEDS_REVIEW");
        assert.equal(lookup.needsTeacherConfirm, true);
        assert.deepEqual(lookup.unsubmittedStudentIds, [], "B1 (moved): NEVER accuse moved student on Zalo");
        assert.equal(lookup.part2Text.includes("Chuyển Lớp"), false);
        assert.equal(lookup.part2Text.includes("Cả lớp đã nộp đầy đủ"), false);
        const nrB = lookup.needsReviewStudents.find((s) => s.studentId === "MV_B");
        assert.ok(nrB);
        assert.equal(nrB.reason, "INACTIVE_ROW_CONTRADICTS_ACTIVE_ROSTER");
      } finally {
        setLmsHttpTransportForTest(null);
      }
    }

    // 1b. `extra_active`: DB only has [A] (DONE), live LMS also has newly added active student [B] (no submission yet)
    {
      const clsExtra = "VT-C4K-V3944_EXTRA";
      studentRepo.upsert({
        studentId: "EX_A",
        lmsStudentId: "EX_A",
        classId: clsExtra,
        fullName: "Nguyễn Minh An",
        isActive: 1,
      });

      const matExtra = await ScoreScraper.buildQuickMatrixFromSubmissionGql({
        classId: clsExtra,
        classCode: clsExtra,
        classByIdGqlData: {
          id: "67a999999999999999990002",
          name: clsExtra,
          students: [
            { activeInClass: true, student: { id: "EX_A", fullName: "Nguyễn Minh An" } },
            { activeInClass: true, student: { id: "EX_B", fullName: "Lê Học Viên Mới" } },
          ],
        },
        submissionGqlData: {
          lessons: [{ id: "L1", name: "Homework 1", type: "REVIEW_AND_PRACTICE", displayOrder: 1 }],
          students: [{ id: "EX_A", studentUid: "EX_A", displayName: "Nguyễn Minh An", lessonIds: ["L1"] }],
          submissions: [
            {
              id: "sub_ex_a",
              studentUid: "EX_A",
              lessonId: "L1",
              category: "PRACTICE_TASK1",
              type: "UPLOAD_FILE",
              status: "MARKED",
              score: 100,
              submittedCount: 1,
            },
          ],
        },
      });
      assert.equal(matExtra.rows.some((r) => r.studentId === "EX_B" && r.isActive === true), true);
      scoreMatrixRepo.save(clsExtra, matExtra);

      const lookupExtra = await lookupPreviousSessionUnsubmittedBtvn({
        classId: clsExtra,
        sessionNumber: 2,
        cacheOnly: true,
      });
      assert.equal(lookupExtra.status, "NEEDS_REVIEW", "B1 (extra_active): MUST return NEEDS_REVIEW");
      assert.equal(lookupExtra.needsTeacherConfirm, true);
      assert.equal(
        lookupExtra.part2Text.includes("Cả lớp đã nộp đầy đủ"),
        false,
        "B1 (extra_active): MUST block 'Cả lớp đã nộp đầy đủ'"
      );
      assert.equal(lookupExtra.part2Text, "");
      const nrExtra = lookupExtra.needsReviewStudents.find((s) => s.studentId === "EX_B");
      assert.ok(nrExtra, "B1 (extra_active): Extra active LMS student must be in needsReviewStudents");
      assert.equal(nrExtra.reason, "EXTRA_ACTIVE_STUDENT_ON_LMS");
    }

    // 1c. `extra_active_explicit`: DB only has [A] (DONE), cached matrix has extra active [B] with explicit NOT_SUBMITTED (and also test MARKED)
    {
      const clsExtraExp = "VT-C4K-V3944_EXTRA_EXP";
      studentRepo.upsert({
        studentId: "EXP_A",
        classId: clsExtraExp,
        fullName: "Nguyễn Minh An",
        isActive: 1,
      });
      seedMatrixRaw(clsExtraExp, {
        success: true,
        columns: [{ colIndex: 0, columnId: "HW1", title: "Homework 1", sessionNumber: 1, lessonType: "REVIEW_AND_PRACTICE" }],
        rows: [
          {
            studentId: "EXP_A",
            fullName: "Nguyễn Minh An",
            isActive: true,
            cells: {
              HW1: {
                columnId: "HW1",
                sessionNumber: 1,
                status: "GRADED",
                score: 90,
                maxScore: 100,
                observationKind: "EXPLICIT_STATUS",
                rawText: "90/100",
              },
            },
          },
          {
            studentId: "EXP_B",
            fullName: "Phạm Tân Binh",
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
        ],
        scrapedAt: "2026-12-17T08:00:00Z",
      });
      const resExp = await lookupPreviousSessionUnsubmittedBtvn({
        classId: clsExtraExp,
        sessionNumber: 2,
        cacheOnly: true,
      });
      assert.equal(resExp.status, "NEEDS_REVIEW");
      assert.equal(resExp.needsTeacherConfirm, true);
      assert.equal(resExp.part2Text, "");
      assert.equal(resExp.needsReviewStudents.some((s) => s.studentId === "EXP_B" && s.reason === "EXTRA_ACTIVE_STUDENT_ON_LMS"), true);
    }

    // 1d. Control: active DB student DONE + inactive DB/LMS student (isActive: false) -> OK & allows 100% praise
    {
      const clsCtrl = "VT-C4K-V3944_B1_CTRL";
      studentRepo.upsert({ studentId: "C_A", classId: clsCtrl, fullName: "Nguyễn Minh An", isActive: 1 });
      studentRepo.upsert({ studentId: "C_OFF", classId: clsCtrl, fullName: "Đoàn Văn Nghỉ", isActive: 0 });
      seedMatrixRaw(clsCtrl, {
        success: true,
        columns: [{ colIndex: 0, columnId: "HW1", title: "Homework 1", sessionNumber: 1, lessonType: "REVIEW_AND_PRACTICE" }],
        rows: [
          {
            studentId: "C_A",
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
                rawText: "100/100",
              },
            },
          },
          {
            studentId: "C_OFF",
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
      const resCtrl = await lookupPreviousSessionUnsubmittedBtvn({
        classId: clsCtrl,
        sessionNumber: 2,
        cacheOnly: true,
      });
      assert.equal(resCtrl.status, "OK");
      assert.equal(resCtrl.needsReviewStudents.length, 0);
      assert.ok(resCtrl.part2Text.includes("Cả lớp đã nộp đầy đủ"));
    }

    console.log("  -> [PASS] Suite 1: B1 (moved, extra_active, extra_active_explicit, inactive control).");

    // =========================================================================
    // SUITE 2 — B2: Unknown/Missing Status With Submission Evidence & Inactive-Only Task Inference
    // =========================================================================
    console.log("\n[2] Kiểm tra B2: missing_status_with_submission, unknown_status_with_submission, submitted_progress, inactive_tasks...");

    {
      const clsB2 = "VT-C4K-V3944_B2";
      studentRepo.upsert({ studentId: "B2_MISS", classId: clsB2, fullName: "Nguyễn Minh An", isActive: 1 });
      studentRepo.upsert({ studentId: "B2_PEND", classId: clsB2, fullName: "Trần Gia Bảo", isActive: 1 });
      studentRepo.upsert({ studentId: "B2_PROG", classId: clsB2, fullName: "Lê Tuấn Kiệt", isActive: 1 });
      studentRepo.upsert({ studentId: "B2_PROG0", classId: clsB2, fullName: "Phạm Đức Anh", isActive: 1 });
      studentRepo.upsert({ studentId: "B2_PROG_UNVER", classId: clsB2, fullName: "Hoàng Quang Minh", isActive: 1 });
      studentRepo.upsert({ studentId: "B2_CONF", classId: clsB2, fullName: "Vũ Bảo Châu", isActive: 1 });

      const matB2 = await ScoreScraper.buildQuickMatrixFromSubmissionGql({
        classId: clsB2,
        classCode: clsB2,
        submissionGqlData: {
          lessons: [{ id: "L1", name: "Homework 1", type: "REVIEW_AND_PRACTICE", displayOrder: 1 }],
          students: [
            { id: "B2_MISS", studentUid: "B2_MISS", displayName: "Nguyễn Minh An", lessonIds: ["L1"] },
            { id: "B2_PEND", studentUid: "B2_PEND", displayName: "Trần Gia Bảo", lessonIds: ["L1"] },
            { id: "B2_PROG", studentUid: "B2_PROG", displayName: "Lê Tuấn Kiệt", lessonIds: ["L1"] },
            { id: "B2_PROG0", studentUid: "B2_PROG0", displayName: "Phạm Đức Anh", lessonIds: ["L1"] },
            { id: "B2_PROG_UNVER", studentUid: "B2_PROG_UNVER", displayName: "Hoàng Quang Minh", lessonIds: ["L1"] },
            { id: "B2_CONF", studentUid: "B2_CONF", displayName: "Vũ Bảo Châu", lessonIds: ["L1"] },
          ],
          submissions: [
            // missing_status_with_submission: status: null + submittedCount: 1
            {
              id: "sub_miss",
              studentUid: "B2_MISS",
              lessonId: "L1",
              category: "PRACTICE_TASK1",
              type: "UPLOAD_FILE",
              status: null,
              submittedCount: 1,
            },
            // unknown_status_with_submission: status: "PENDING" + submittedCount: 1
            {
              id: "sub_pend",
              studentUid: "B2_PEND",
              lessonId: "L1",
              category: "PRACTICE_TASK1",
              type: "UPLOAD_FILE",
              status: "PENDING",
              submittedCount: 1,
            },
            // submitted_progress: IN_PROGRESS + submittedCount: 1 -> SUBMITTED_UNGRADED -> DONE!
            {
              id: "sub_prog",
              studentUid: "B2_PROG",
              lessonId: "L1",
              category: "PRACTICE_TASK1",
              type: "UPLOAD_FILE",
              status: "IN_PROGRESS",
              submittedCount: 1,
            },
            // Real MindX LMS unsubmitted shape (v3.9.49): IN_PROGRESS + explicit submittedCount: 0 + 0 attachments -> EXPLICIT NOT_SUBMITTED!
            {
              id: "sub_prog0",
              studentUid: "B2_PROG0",
              lessonId: "L1",
              category: "PRACTICE_TASK1",
              type: "UPLOAD_FILE",
              status: "IN_PROGRESS",
              submittedCount: 0,
              submittedAt: "",
              content: { attachments: [] },
            },
            // Ambiguous IN_PROGRESS WITHOUT submittedCount -> MUST STILL stay NEEDS_REVIEW (PRACTICE_TASK_IN_PROGRESS_UNVERIFIED)
            {
              id: "sub_prog_unver",
              studentUid: "B2_PROG_UNVER",
              lessonId: "L1",
              category: "PRACTICE_TASK1",
              type: "UPLOAD_FILE",
              status: "IN_PROGRESS",
            },
            // Explicit NOT_SUBMITTED yet has attachment evidence -> conflicting -> NEEDS_REVIEW!
            {
              id: "sub_conf",
              studentUid: "B2_CONF",
              lessonId: "L1",
              category: "PRACTICE_TASK1",
              type: "UPLOAD_FILE",
              status: "NOT_SUBMITTED",
              content: { attachments: ["homework1.py"] },
            },
          ],
        },
      });

      const cellMiss = matB2.rows.find((r) => r.studentId === "B2_MISS")!.cells.L1;
      assert.equal(cellMiss.practiceTasks?.[0]?.rawLmsStatus, "MISSING_STATUS");
      assert.equal(cellMiss.observationKind, "UNRECOGNIZED_TEXT");
      assert.equal(cellMiss.needsReviewReason, "UNKNOWN_OR_CONFLICTING_SUBMISSION_STATUS");
      assert.equal(evaluateZaloHomeworkCellStatus(cellMiss).status, "NEEDS_REVIEW");

      const cellPend = matB2.rows.find((r) => r.studentId === "B2_PEND")!.cells.L1;
      assert.equal(cellPend.practiceTasks?.[0]?.rawLmsStatus, "PENDING");
      assert.equal(cellPend.observationKind, "UNRECOGNIZED_TEXT");
      assert.equal(cellPend.needsReviewReason, "UNKNOWN_OR_CONFLICTING_SUBMISSION_STATUS");
      assert.equal(evaluateZaloHomeworkCellStatus(cellPend).status, "NEEDS_REVIEW");

      const cellProg = matB2.rows.find((r) => r.studentId === "B2_PROG")!.cells.L1;
      assert.equal(cellProg.status, "SUBMITTED_UNGRADED");
      assert.equal(cellProg.observationKind, "EXPLICIT_STATUS");
      assert.equal(evaluateZaloHomeworkCellStatus(cellProg).status, "DONE");

      const cellProg0 = matB2.rows.find((r) => r.studentId === "B2_PROG0")!.cells.L1;
      assert.equal(cellProg0.observationKind, "EXPLICIT_NOT_SUBMITTED");
      assert.equal(evaluateZaloHomeworkCellStatus(cellProg0).status, "NOT_SUBMITTED");
      assert.deepEqual(evaluateZaloHomeworkCellStatus(cellProg0).unsubmittedTaskIndices, [1]);

      const cellProgUnver = matB2.rows.find((r) => r.studentId === "B2_PROG_UNVER")!.cells.L1;
      assert.equal(evaluateZaloHomeworkCellStatus(cellProgUnver).status, "NEEDS_REVIEW");
      assert.equal(
        evaluateZaloHomeworkCellStatus(cellProgUnver).reason,
        "PRACTICE_TASK_IN_PROGRESS_UNVERIFIED"
      );

      const cellConf = matB2.rows.find((r) => r.studentId === "B2_CONF")!.cells.L1;
      assert.equal(cellConf.observationKind, "UNRECOGNIZED_TEXT");
      assert.equal(evaluateZaloHomeworkCellStatus(cellConf).status, "NEEDS_REVIEW");

      // Direct unit test on evaluateZaloHomeworkCellStatus (without cell.needsReviewReason) -> CONFLICTING_SUBMISSION_EVIDENCE
      const directConf1 = evaluateZaloHomeworkCellStatus({
        status: "NOT_SUBMITTED",
        observationKind: "EXPLICIT_NOT_SUBMITTED",
        practiceTasks: [
          {
            taskIndex: 1,
            status: "NOT_SUBMITTED",
            rawLmsStatus: "NOT_SUBMITTED",
            submittedCount: 1,
          },
        ],
      });
      assert.equal(directConf1.status, "NEEDS_REVIEW");
      assert.equal(directConf1.reason, "CONFLICTING_SUBMISSION_EVIDENCE");

      const directConf2 = evaluateZaloHomeworkCellStatus({
        status: "NOT_SUBMITTED",
        observationKind: "EXPLICIT_NOT_SUBMITTED",
        practiceTasks: [
          {
            taskIndex: 1,
            status: "NOT_SUBMITTED",
            rawLmsStatus: "PENDING",
            submittedAt: "2026-12-16T09:00:00Z",
          },
        ],
      });
      assert.equal(directConf2.status, "NEEDS_REVIEW");
      assert.equal(directConf2.reason, "CONFLICTING_SUBMISSION_EVIDENCE");

      const directConf3 = evaluateZaloHomeworkCellStatus({
        status: "NOT_SUBMITTED",
        observationKind: "EXPLICIT_NOT_SUBMITTED",
        practiceTasks: [
          {
            taskIndex: 1,
            status: "NOT_SUBMITTED",
            rawLmsStatus: "MISSING_STATUS",
            attachments: ["main.py"],
          },
        ],
      });
      assert.equal(directConf3.status, "NEEDS_REVIEW");
      assert.equal(directConf3.reason, "CONFLICTING_SUBMISSION_EVIDENCE");

      // E2E lookup: ZERO false accusations on Zalo; B2_PROG is DONE, B2_PROG0 (explicit submittedCount=0) is NOT_SUBMITTED, rest 4 NEEDS_REVIEW
      scoreMatrixRepo.save(clsB2, matB2);
      const b2Lookup = await lookupPreviousSessionUnsubmittedBtvn({
        classId: clsB2,
        sessionNumber: 2,
        cacheOnly: true,
      });
      assert.equal(b2Lookup.status, "NEEDS_REVIEW");
      assert.deepEqual(b2Lookup.doneStudentIds, ["B2_PROG"]);
      assert.deepEqual(b2Lookup.unsubmittedStudentIds, ["B2_PROG0"]);
      assert.deepEqual(b2Lookup.unsubmittedDisplayNames, ["Đức Anh (bài 1)"]);
      assert.equal(b2Lookup.needsReviewStudents.length, 4);
      assert.equal(b2Lookup.part2Text.includes("Đức Anh (bài 1)"), true);
      assert.equal(b2Lookup.part2Text.includes("Quang Minh"), false);
      assert.equal(b2Lookup.part2Text.includes("Minh An"), false);
      assert.equal(b2Lookup.part2Text.includes("Gia Bảo"), false);
      assert.equal(b2Lookup.part2Text.includes("Bảo Châu"), false);
    }

    // 2b. `inactive_tasks`: ONLY inactive student submitted tasks, active student A has lessonIds: [] -> EMPTY_CELL -> NEEDS_REVIEW (NEVER blamed!)
    {
      const clsInact = "VT-C4K-V3944_INACT_TASKS";
      studentRepo.upsert({ studentId: "IA_ACTIVE", classId: clsInact, fullName: "Nguyễn Minh An", isActive: 1 });
      studentRepo.upsert({ studentId: "IA_OFF", classId: clsInact, fullName: "Đoàn Văn Nghỉ", isActive: 0 });

      const matInact = await ScoreScraper.buildQuickMatrixFromSubmissionGql({
        classId: clsInact,
        classCode: clsInact,
        classByIdGqlData: {
          id: "67a999999999999999990003",
          name: clsInact,
          students: [
            { activeInClass: true, student: { id: "IA_ACTIVE", fullName: "Nguyễn Minh An" } },
            { activeInClass: false, student: { id: "IA_OFF", fullName: "Đoàn Văn Nghỉ" } },
          ],
        },
        submissionGqlData: {
          lessons: [{ id: "L1", name: "Homework 1", type: "REVIEW_AND_PRACTICE", displayOrder: 1 }],
          students: [
            { id: "IA_ACTIVE", studentUid: "IA_ACTIVE", displayName: "Nguyễn Minh An", lessonIds: [] },
            { id: "IA_OFF", studentUid: "IA_OFF", displayName: "Đoàn Văn Nghỉ", lessonIds: ["L1"] },
          ],
          submissions: [
            {
              id: "sub_off_1",
              studentUid: "IA_OFF",
              lessonId: "L1",
              category: "PRACTICE_TASK1",
              type: "UPLOAD_FILE",
              status: "MARKED",
              score: 90,
              submittedCount: 1,
            },
          ],
        },
      });

      const activeCell = matInact.rows.find((r) => r.studentId === "IA_ACTIVE")!.cells.L1;
      assert.equal(
        activeCell.observationKind,
        "EMPTY_CELL",
        "B2 (inactive_tasks): Active student with lessonIds=[] must get EMPTY_CELL when only inactive student submitted"
      );
      assert.equal(evaluateZaloHomeworkCellStatus(activeCell).status, "NEEDS_REVIEW");

      scoreMatrixRepo.save(clsInact, matInact);
      const inactLookup = await lookupPreviousSessionUnsubmittedBtvn({
        classId: clsInact,
        sessionNumber: 2,
        cacheOnly: true,
      });
      assert.equal(inactLookup.status, "NEEDS_REVIEW");
      assert.deepEqual(inactLookup.unsubmittedStudentIds, []);
      assert.equal(inactLookup.needsReviewStudents[0]?.studentId, "IA_ACTIVE");
      assert.equal(inactLookup.needsReviewStudents[0]?.reason, "EMPTY_CELL");
      assert.equal(inactLookup.part2Text, "");
    }

    console.log("  -> [PASS] Suite 2: B2 (missing/unknown status with evidence, submitted_progress, inactive_tasks).");

    // =========================================================================
    // SUITE 3 — B3: Duplicate Contradictory Submission Records (duplicate & duplicate_rev)
    // =========================================================================
    console.log("\n[3] Kiểm tra B3: Bản ghi trùng lặp mâu thuẫn cho cùng bài thực hành (duplicate & duplicate_rev)...");

    {
      const clsDup = "VT-C4K-V3944_DUPTASK";
      studentRepo.upsert({ studentId: "DUP_A", classId: clsDup, fullName: "Nguyễn Minh An", isActive: 1 });

      const subGraded = {
        id: "sub_1",
        studentUid: "DUP_A",
        lessonId: "L1",
        category: "PRACTICE_TASK1",
        type: "UPLOAD_FILE",
        status: "MARKED",
        score: 95,
        submittedCount: 1,
      };
      const subNotSub = {
        id: "sub_2",
        studentUid: "DUP_A",
        lessonId: "L1",
        category: "PRACTICE_TASK1",
        type: "UPLOAD_FILE",
        status: "NOT_SUBMITTED",
        submittedCount: 0,
      };

      for (const [label, subs] of [
        ["duplicate", [subGraded, subNotSub]],
        ["duplicate_rev", [subNotSub, subGraded]],
        ["duplicate_id_swapped", [{ ...subNotSub, id: "sub_0" }, { ...subGraded, id: "sub_9" }]],
      ] as const) {
        const mat = await ScoreScraper.buildQuickMatrixFromSubmissionGql({
          classId: clsDup,
          classCode: clsDup,
          submissionGqlData: {
            lessons: [{ id: "L1", name: "Homework 1", type: "REVIEW_AND_PRACTICE", displayOrder: 1 }],
            students: [{ id: "DUP_A", studentUid: "DUP_A", displayName: "Nguyễn Minh An", lessonIds: ["L1"] }],
            submissions: [...subs],
          },
        });
        const cell = mat.rows[0].cells.L1;
        assert.equal(
          cell.expectedPracticeTaskCount,
          1,
          `B3 (${label}): Duplicate PRACTICE_TASK1 records must NOT inflate expectedPracticeTaskCount to 2`
        );
        const ev = evaluateZaloHomeworkCellStatus(cell);
        assert.equal(ev.status, "NEEDS_REVIEW", `B3 (${label}): must be NEEDS_REVIEW`);
        assert.equal(ev.reason, "DUPLICATE_TASK_CONFLICT", `B3 (${label}): must report DUPLICATE_TASK_CONFLICT`);
        assert.deepEqual(ev.needsReviewTaskIndices, [1], `B3 (${label}): must quarantine [1]`);
        assert.equal(ev.unsubmittedTaskIndices, undefined, `B3 (${label}): must NOT emit unsubmittedTaskIndices`);
        assert.equal(ev.redoTaskIndices, undefined, `B3 (${label}): must NOT emit redoTaskIndices`);

        scoreMatrixRepo.save(clsDup, mat);
        const res = await lookupPreviousSessionUnsubmittedBtvn({
          classId: clsDup,
          sessionNumber: 2,
          cacheOnly: true,
        });
        assert.equal(res.status, "NEEDS_REVIEW");
        assert.equal(res.needsTeacherConfirm, true);
        assert.deepEqual(res.unsubmittedDisplayNames, []);
        assert.deepEqual(res.redoDisplayNames, []);
        assert.equal(res.part2Text, "");
        assert.equal(res.needsReviewStudents.length, 1);
        assert.equal(res.needsReviewStudents[0].reason, "DUPLICATE_TASK_CONFLICT");
        assert.deepEqual(res.needsReviewStudents[0].taskIndices, [1]);
      }

      // Contradictory [REDO, MARKED] & [MARKED, REDO] on PRACTICE_TASK1 -> DUPLICATE_TASK_CONFLICT (NEVER falsely flagged REDO!)
      const subRedo = {
        id: "sub_r",
        studentUid: "DUP_A",
        lessonId: "L1",
        category: "PRACTICE_TASK1",
        type: "UPLOAD_FILE",
        status: "REDO",
        submittedCount: 1,
      };
      for (const subs of [
        [subRedo, subGraded],
        [subGraded, subRedo],
      ]) {
        const mat = await ScoreScraper.buildQuickMatrixFromSubmissionGql({
          classId: clsDup,
          classCode: clsDup,
          submissionGqlData: {
            lessons: [{ id: "L1", name: "Homework 1", type: "REVIEW_AND_PRACTICE", displayOrder: 1 }],
            students: [{ id: "DUP_A", studentUid: "DUP_A", displayName: "Nguyễn Minh An", lessonIds: ["L1"] }],
            submissions: subs,
          },
        });
        const ev = evaluateZaloHomeworkCellStatus(mat.rows[0].cells.L1);
        assert.equal(ev.status, "NEEDS_REVIEW");
        assert.equal(ev.reason, "DUPLICATE_TASK_CONFLICT");
        assert.deepEqual(ev.needsReviewTaskIndices, [1]);
        assert.equal(ev.redoTaskIndices, undefined);
      }
    }

    console.log("  -> [PASS] Suite 3: B3 (duplicate & duplicate_rev, REDO+MARKED conflict, order-invariant, expectedCount=1).");

    // =========================================================================
    // SUITE 4 — B4: Explicit Task Numbers vs Unnumbered / Null Categories
    // =========================================================================
    console.log("\n[4] Kiểm tra B4: Phân biệt category có số bài vs unnumbered / null (không chế '(bài 1)')...");

    {
      assert.equal(extractPracticeTaskIndex({ category: "PRACTICE_TASK1" }), 1);
      assert.equal(extractPracticeTaskIndex({ category: "PRACTICE_TASK2" }), 2);
      assert.equal(extractPracticeTaskIndex({ category: "TASK_1" }), 1);
      assert.equal(extractPracticeTaskIndex({ category: "PRACTICE" }), null);
      assert.equal(extractPracticeTaskIndex({ category: "PRACTICE" }, 1), null);
      assert.equal(extractPracticeTaskIndex({ category: "" }, 1), null);
      assert.equal(extractPracticeTaskIndex({ category: undefined }, 2), null);

      // 4a. `unnumbered`: category: "PRACTICE"
      const clsUnnum = "VT-C4K-V3944_UNNUM";
      studentRepo.upsert({ studentId: "UN_A", classId: clsUnnum, fullName: "Nguyễn Minh An", isActive: 1 });
      studentRepo.upsert({ studentId: "UN_B", classId: clsUnnum, fullName: "Trần Gia Bảo", isActive: 1 });
      studentRepo.upsert({ studentId: "UN_C", classId: clsUnnum, fullName: "Lê Bảo Châu", isActive: 1 });

      const matUnnum = await ScoreScraper.buildQuickMatrixFromSubmissionGql({
        classId: clsUnnum,
        classCode: clsUnnum,
        submissionGqlData: {
          lessons: [{ id: "L1", name: "Homework 1", type: "REVIEW_AND_PRACTICE", displayOrder: 1 }],
          students: [
            { id: "UN_A", studentUid: "UN_A", displayName: "Nguyễn Minh An", lessonIds: ["L1"] },
            { id: "UN_B", studentUid: "UN_B", displayName: "Trần Gia Bảo", lessonIds: ["L1"] },
            { id: "UN_C", studentUid: "UN_C", displayName: "Lê Bảo Châu", lessonIds: ["L1"] },
          ],
          submissions: [
            {
              id: "u_sub_a",
              studentUid: "UN_A",
              lessonId: "L1",
              category: "PRACTICE",
              type: "UPLOAD_FILE",
              status: "NOT_SUBMITTED",
            },
            {
              id: "u_sub_b",
              studentUid: "UN_B",
              lessonId: "L1",
              category: "PRACTICE",
              type: "UPLOAD_FILE",
              status: "MARKED",
              score: 90,
              submittedCount: 1,
            },
            // UN_C has 0 submissions in an unnumbered class -> must ALSO NOT fabricate (bài 1)!
          ],
        },
      });
      const unnumTaskA = matUnnum.rows.find((r) => r.studentId === "UN_A")!.cells.L1.practiceTasks?.[0];
      assert.equal(unnumTaskA?.category, "PRACTICE");
      assert.equal(unnumTaskA?.taskIndex, undefined, "B4 (unnumbered): taskIndex MUST be undefined");

      scoreMatrixRepo.save(clsUnnum, matUnnum);
      const resUnnum = await lookupPreviousSessionUnsubmittedBtvn({
        classId: clsUnnum,
        sessionNumber: 2,
        cacheOnly: true,
      });
      assert.equal(resUnnum.status, "OK");
      assert.deepEqual(resUnnum.doneStudentIds, ["UN_B"]);
      assert.deepEqual(resUnnum.unsubmittedDisplayNames, ["Bảo Châu", "Minh An"]);
      assert.equal(resUnnum.part2Text.includes("(bài 1)"), false, "B4 (unnumbered): MUST NOT fabricate (bài 1)");

      // 4b. `no_category`: category: null / ""
      const clsNoCat = "VT-C4K-V3944_NOCAT";
      studentRepo.upsert({ studentId: "NC_A", classId: clsNoCat, fullName: "Nguyễn Minh An", isActive: 1 });
      studentRepo.upsert({ studentId: "NC_B", classId: clsNoCat, fullName: "Trần Gia Bảo", isActive: 1 });

      const matNoCat = await ScoreScraper.buildQuickMatrixFromSubmissionGql({
        classId: clsNoCat,
        classCode: clsNoCat,
        submissionGqlData: {
          lessons: [{ id: "L1", name: "Homework 1", type: "REVIEW_AND_PRACTICE", displayOrder: 1 }],
          students: [
            { id: "NC_A", studentUid: "NC_A", displayName: "Nguyễn Minh An", lessonIds: ["L1"] },
            { id: "NC_B", studentUid: "NC_B", displayName: "Trần Gia Bảo", lessonIds: ["L1"] },
          ],
          submissions: [
            {
              id: "nc_sub_a",
              studentUid: "NC_A",
              lessonId: "L1",
              category: null,
              type: "UPLOAD_FILE",
              status: "REDO",
              submittedCount: 1,
            },
            {
              id: "nc_sub_b",
              studentUid: "NC_B",
              lessonId: "L1",
              category: "",
              type: "UPLOAD_FILE",
              status: "MARKED",
              score: 95,
              submittedCount: 1,
            },
          ],
        },
      });
      const ncTaskA = matNoCat.rows.find((r) => r.studentId === "NC_A")!.cells.L1.practiceTasks?.[0];
      assert.equal(ncTaskA?.category, "", "B4 (no_category): MUST NOT synthesize PRACTICE_TASK1");
      assert.equal(ncTaskA?.taskIndex, undefined, "B4 (no_category): taskIndex MUST be undefined");

      scoreMatrixRepo.save(clsNoCat, matNoCat);
      const resNoCat = await lookupPreviousSessionUnsubmittedBtvn({
        classId: clsNoCat,
        sessionNumber: 2,
        cacheOnly: true,
      });
      assert.equal(resNoCat.status, "OK");
      assert.deepEqual(resNoCat.redoDisplayNames, ["Minh An"]);
      assert.equal(resNoCat.part2Text.includes("(bài 1)"), false, "B4 (no_category): MUST NOT fabricate (bài 1)");
      assert.equal(formatBtvnStudentWithTasks("Minh An", undefined), "Minh An");
    }

    console.log("  -> [PASS] Suite 4: B4 (unnumbered & no_category clean names without fabricated task numbers).");

    // =========================================================================
    // SUITE 5 — B5: Mixed NOT_SUBMITTED Task 1 + IN_PROGRESS Unverified Task 2
    // =========================================================================
    console.log("\n[5] Kiểm tra B5: mixed_tasks (Bài 1 NOT_SUBMITTED + Bài 2 IN_PROGRESS chưa xác minh)...");

    {
      const clsMixed = "VT-C4K-V3944_MIXED";
      studentRepo.upsert({ studentId: "MX_A", classId: clsMixed, fullName: "Nguyễn Minh An", isActive: 1 });

      const t1NotSub = {
        id: "mx_1",
        studentUid: "MX_A",
        lessonId: "L1",
        category: "PRACTICE_TASK1",
        type: "UPLOAD_FILE",
        status: "NOT_SUBMITTED",
        submittedCount: 0,
      };
      // Ambiguous IN_PROGRESS WITHOUT submittedCount -> unverified NEEDS_REVIEW on Task 2
      const t2InProg = {
        id: "mx_2",
        studentUid: "MX_A",
        lessonId: "L1",
        category: "PRACTICE_TASK2",
        type: "UPLOAD_FILE",
        status: "IN_PROGRESS",
      };

      for (const [dir, subs] of [
        ["forward", [t1NotSub, t2InProg]],
        ["reverse", [t2InProg, t1NotSub]],
      ] as const) {
        const mat = await ScoreScraper.buildQuickMatrixFromSubmissionGql({
          classId: clsMixed,
          classCode: clsMixed,
          submissionGqlData: {
            lessons: [{ id: "L1", name: "Homework 1", type: "REVIEW_AND_PRACTICE", displayOrder: 1 }],
            students: [{ id: "MX_A", studentUid: "MX_A", displayName: "Nguyễn Minh An", lessonIds: ["L1"] }],
            submissions: [...subs],
          },
        });
        const ev = evaluateZaloHomeworkCellStatus(mat.rows[0].cells.L1, {
          expectedPracticeTasks: 2,
          expectedPracticeTaskIndices: [1, 2],
        });
        assert.equal(ev.status, "NEEDS_REVIEW", `B5 (${dir}): must be NEEDS_REVIEW`);
        assert.equal(ev.reason, "PRACTICE_TASK_IN_PROGRESS_UNVERIFIED");
        assert.deepEqual(ev.unsubmittedTaskIndices, [1], `B5 (${dir}): must preserve confirmed unsubmitted [1]`);
        assert.deepEqual(ev.needsReviewTaskIndices, [2], `B5 (${dir}): must isolate uncertain [2]`);

        scoreMatrixRepo.save(clsMixed, mat);
        const lookup = await lookupPreviousSessionUnsubmittedBtvn({
          classId: clsMixed,
          sessionNumber: 2,
          cacheOnly: true,
        });
        assert.equal(lookup.status, "NEEDS_REVIEW", `B5 (${dir}): lookup status MUST be NEEDS_REVIEW`);
        assert.equal(lookup.needsTeacherConfirm, true, `B5 (${dir}): needsTeacherConfirm MUST be true`);
        assert.deepEqual(
          lookup.unsubmittedDisplayNames,
          ["Minh An (bài 1)"],
          `B5 (${dir}): preview MUST show confirmed Minh An (bài 1)`
        );
        assert.equal(lookup.needsReviewStudents.length, 1);
        assert.equal(lookup.needsReviewStudents[0].reason, "PRACTICE_TASK_IN_PROGRESS_UNVERIFIED");
        assert.deepEqual(lookup.needsReviewStudents[0].taskIndices, [2]);
        assert.ok(lookup.part2Text.includes("Minh An (bài 1)"));
        assert.equal(
          lookup.part2Text.includes("bài 2"),
          false,
          `B5 (${dir}): MUST NEVER mention uncertain bài 2 in part2Text`
        );
        assert.equal(/trắc nghiệm|quiz/i.test(lookup.part2Text), false, "Owner Decision #3: ZERO Quiz text on Zalo");
      }

      // B5 + Duplicate identical full name -> quarantined with combined [1, 2], NEVER exposed to Zalo!
      const clsMixedDup = "VT-C4K-V3944_MIXED_DUP";
      studentRepo.upsert({ studentId: "MD_1", classId: clsMixedDup, fullName: "Trần Quốc Bảo", isActive: 1 });
      studentRepo.upsert({ studentId: "MD_2", classId: clsMixedDup, fullName: "Trần Quốc Bảo", isActive: 1 });
      seedMatrixRaw(clsMixedDup, {
        success: true,
        columns: [{ colIndex: 0, columnId: "HW1", title: "Homework 1", sessionNumber: 1, lessonType: "REVIEW_AND_PRACTICE" }],
        rows: [
          {
            studentId: "MD_1",
            fullName: "Trần Quốc Bảo",
            isActive: true,
            cells: {
              HW1: {
                columnId: "HW1",
                sessionNumber: 1,
                status: "NOT_SUBMITTED",
                observationKind: "EXPLICIT_NOT_SUBMITTED",
                expectedPracticeTaskCount: 2,
                practiceTasks: [
                  { taskIndex: 1, status: "NOT_SUBMITTED", rawLmsStatus: "NOT_SUBMITTED" },
                  { taskIndex: 2, status: "NOT_SUBMITTED", rawLmsStatus: "IN_PROGRESS" },
                ],
              },
            },
          },
          {
            studentId: "MD_2",
            fullName: "Trần Quốc Bảo",
            isActive: true,
            cells: {
              HW1: {
                columnId: "HW1",
                sessionNumber: 1,
                status: "GRADED",
                score: 100,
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
      const mixedDupRes = await lookupPreviousSessionUnsubmittedBtvn({
        classId: clsMixedDup,
        sessionNumber: 2,
        cacheOnly: true,
      });
      assert.equal(mixedDupRes.status, "NEEDS_REVIEW");
      assert.deepEqual(mixedDupRes.unsubmittedDisplayNames, []);
      assert.equal(mixedDupRes.part2Text, "");
      const nrMd1 = mixedDupRes.needsReviewStudents.find((s) => s.studentId === "MD_1");
      assert.equal(nrMd1?.reason, "DUPLICATE_FULL_NAME_IN_CLASS");
      assert.deepEqual(nrMd1?.taskIndices, [1, 2]);
    }

    console.log("  -> [PASS] Suite 5: B5 (mixed_tasks forward, reverse & duplicate-full-name guard).");

    // =========================================================================
    // SUITE 6 — OCR: ocr_same_short, ocr_same_full, ocr_not_on_roster
    // =========================================================================
    console.log("\n[6] Kiểm tra OCR: ocr_same_short, ocr_same_full, ocr_not_on_roster...");

    {
      // 6a. ocr_same_short: [Trần Minh An, Lê Minh An] -> Trần Minh An stays cleanly in unsubmittedShortNames & part2Text
      const sameShort = parseBtvnImageOcrResponse(
        JSON.stringify({
          totalStudentsInImage: 2,
          unsubmittedStudents: ["Trần Minh An"],
          redoStudents: [],
        }),
        { classRosterFullNames: ["Trần Minh An", "Lê Minh An"] }
      );
      assert.equal(sameShort.valid, true);
      assert.deepEqual(sameShort.unsubmittedShortNames, ["Trần Minh An"]);
      assert.deepEqual(sameShort.needsReviewStudents, []);
      assert.ok(sameShort.part2Text.includes("Trần Minh An"));

      // 6b. ocr_same_full: [Trần Minh An, Trần Minh An] -> quarantined as DUPLICATE_FULL_NAME_IN_CLASS, excluded from part2Text!
      const sameFull = parseBtvnImageOcrResponse(
        JSON.stringify({
          totalStudentsInImage: 2,
          unsubmittedStudents: ["Trần Minh An"],
          redoStudents: [],
        }),
        { classRosterFullNames: ["Trần Minh An", "Trần Minh An"] }
      );
      assert.equal(sameFull.valid, true);
      assert.deepEqual(sameFull.unsubmittedShortNames, []);
      assert.equal(sameFull.part2Text, "");
      assert.equal(sameFull.needsReviewStudents?.length, 1);
      assert.equal(sameFull.needsReviewStudents?.[0]?.reason, "DUPLICATE_FULL_NAME_IN_CLASS");

      // 6c. ocr_not_on_roster: Mai Ngọc Anh not in roster -> quarantined as NOT_ON_CLASS_ROSTER, excluded from part2Text!
      const notOnRoster = parseBtvnImageOcrResponse(
        JSON.stringify({
          totalStudentsInImage: 3,
          unsubmittedStudents: ["Mai Ngọc Anh", "Lê Gia Huy"],
          redoStudents: ["Phạm Ngoại Lai"],
        }),
        { classRosterFullNames: ["Trần Minh An", "Lê Gia Huy"] }
      );
      assert.equal(notOnRoster.valid, true);
      assert.deepEqual(notOnRoster.unsubmittedShortNames, ["Gia Huy"]);
      assert.deepEqual(notOnRoster.redoShortNames, []);
      assert.ok(notOnRoster.part2Text.includes("Gia Huy"));
      assert.equal(notOnRoster.part2Text.includes("Ngọc Anh"), false);
      assert.equal(notOnRoster.part2Text.includes("Ngoại Lai"), false);
      assert.equal(notOnRoster.needsReviewStudents?.length, 2);
      assert.equal(
        notOnRoster.needsReviewStudents?.every((s) => s.reason === "NOT_ON_CLASS_ROSTER"),
        true
      );

      // 6d. Diacritic strictness + ambiguous short name on OCR
      const toneAndAmbig = parseBtvnImageOcrResponse(
        JSON.stringify({
          totalStudentsInImage: 3,
          unsubmittedStudents: ["Nguyễn Hoa", "Minh An"],
          redoStudents: [],
        }),
        { classRosterFullNames: ["Nguyễn Hòa", "Trần Minh An", "Lê Minh An"] }
      );
      assert.deepEqual(toneAndAmbig.unsubmittedShortNames, []);
      assert.equal(toneAndAmbig.part2Text, "");
      assert.equal(
        toneAndAmbig.needsReviewStudents?.some(
          (s) => s.fullName === "Nguyễn Hoa" && s.reason === "NOT_ON_CLASS_ROSTER"
        ),
        true
      );
      assert.equal(
        toneAndAmbig.needsReviewStudents?.some(
          (s) => s.fullName === "Minh An" && s.reason === "AMBIGUOUS_SHORT_NAME_IN_CLASS"
        ),
        true
      );
    }

    console.log("  -> [PASS] Suite 6: OCR (ocr_same_short, ocr_same_full, ocr_not_on_roster, diacritics).");

    // =========================================================================
    // SUITE 7 — Z1a-c: Checkpoint Zalo Praise (LT-only, TH-only, UNKNOWN attendance, valid 0, LEGO 7-criterion)
    // =========================================================================
    console.log("\n[7] Kiểm tra Z1a-c: Checkpoint Zalo Praise (LT-only, TH-only, UNKNOWN attendance, 0 score, LEGO)...");

    {
      const PLACEHOLDER_MARKER = "Thầy sẽ cập nhật kết quả sau khi hoàn tất đối chiếu.";

      // Z1a: LT-only (th: null) -> placeholder, ZERO praise!
      const z1a = buildCheckpointZaloSummaryBlock({
        cpStage: 1,
        isRobotics: false,
        students: [
          {
            fullName: "Nguyễn Minh An",
            isActive: true,
            attendanceStatus: "PRESENT",
            checkpointData: {
              cpStage: 1,
              isRobotics: false,
              theoryScore: 5.0,
              practiceScore: null,
              competencyScores: null,
              competencyAverage: 4.8,
            },
          },
        ],
      });
      assert.ok(z1a.includes(PLACEHOLDER_MARKER), `Z1a must return placeholder:\n${z1a}`);
      assert.equal(z1a.includes("Minh An"), false, "Z1a: NEVER praise when only LT exists");

      // Z1b: TH-only (lt: null) -> placeholder, ZERO praise!
      const z1b = buildCheckpointZaloSummaryBlock({
        cpStage: 1,
        isRobotics: false,
        students: [
          {
            fullName: "Nguyễn Minh An",
            isActive: true,
            attendanceStatus: "PRESENT",
            checkpointData: {
              cpStage: 1,
              isRobotics: false,
              theoryScore: null,
              practiceScore: 5.0,
              competencyScores: null,
              competencyAverage: 4.8,
            },
          },
        ],
      });
      assert.ok(z1b.includes(PLACEHOLDER_MARKER), `Z1b must return placeholder:\n${z1b}`);
      assert.equal(z1b.includes("Minh An"), false, "Z1b: NEVER praise when only TH exists");

      // Z1c (Owner Decision #2): UNKNOWN (and missing) attendance student WITH full 5.0/5.0 scores -> placeholder, ZERO praise!
      for (const unconfirmedAtt of ["UNKNOWN", undefined] as const) {
        const z1cSingleUnknown = buildCheckpointZaloSummaryBlock({
          cpStage: 1,
          isRobotics: false,
          students: [
            {
              fullName: "Nguyễn Minh An",
              isActive: true,
              attendanceStatus: unconfirmedAtt,
              checkpointData: {
                cpStage: 1,
                isRobotics: false,
                theoryScore: 5.0,
                practiceScore: 5.0,
                competencyScores: null,
                competencyAverage: 5.0,
              },
            },
          ],
        });
        assert.ok(
          z1cSingleUnknown.includes(PLACEHOLDER_MARKER),
          `Z1c (att=${String(unconfirmedAtt)}) must return placeholder:\n${z1cSingleUnknown}`
        );
        assert.equal(z1cSingleUnknown.includes("Minh An"), false, "Z1c: NEVER praise UNKNOWN attendance student");
      }

      const z1cMixedUnknown = buildCheckpointZaloSummaryBlock({
        cpStage: 1,
        isRobotics: false,
        students: [
          {
            fullName: "Nguyễn Minh An",
            isActive: true,
            attendanceStatus: "PRESENT",
            checkpointData: {
              cpStage: 1,
              isRobotics: false,
              theoryScore: 5.0,
              practiceScore: 5.0,
              competencyScores: null,
              competencyAverage: 5.0,
            },
          },
          {
            fullName: "Trần Chưa Điểm Danh",
            isActive: true,
            attendanceStatus: "UNKNOWN",
            checkpointData: {
              cpStage: 1,
              isRobotics: false,
              theoryScore: 4.5,
              practiceScore: 4.5,
              competencyScores: null,
              competencyAverage: 4.5,
            },
          },
        ],
      });
      assert.ok(
        z1cMixedUnknown.includes(PLACEHOLDER_MARKER),
        `Z1c (mixed PRESENT + UNKNOWN) must return placeholder until attendance is complete:\n${z1cMixedUnknown}`
      );
      assert.equal(z1cMixedUnknown.includes("Minh An"), false);
      assert.equal(z1cMixedUnknown.includes("Điểm Danh"), false);

      // Valid `0` score preserved as a real score (NOT null): coverage complete, 0-scorer NOT praised, high-scorer praised!
      const z1ValidZero = buildCheckpointZaloSummaryBlock({
        cpStage: 1,
        isRobotics: false,
        students: [
          {
            fullName: "Nguyễn Minh An",
            isActive: true,
            attendanceStatus: "PRESENT",
            checkpointData: {
              cpStage: 1,
              isRobotics: false,
              theoryScore: 4.5,
              practiceScore: 5.0,
              competencyScores: null,
              competencyAverage: 4.6,
            },
          },
          {
            fullName: "Lê Điểm Không",
            isActive: true,
            attendanceStatus: "LATE",
            checkpointData: {
              cpStage: 1,
              isRobotics: false,
              theoryScore: 0,
              practiceScore: 5.0,
              competencyScores: null,
              competencyAverage: 3.0,
            },
          },
        ],
      });
      assert.equal(
        z1ValidZero.includes(PLACEHOLDER_MARKER),
        false,
        `Valid 0 score must count as complete coverage:\n${z1ValidZero}`
      );
      assert.ok(z1ValidZero.includes("Minh An"));
      assert.equal(z1ValidZero.includes("Điểm Không"), false, "0-scorer must NOT be praised");
      assert.equal(/4\.5|5\.0|0\.0/.test(z1ValidZero), false, "NEVER leak individual scores");

      // LEGO 7-criterion (no LT/TH required when PRESENT; still blocked when UNKNOWN!)
      const z1LegoPresent = buildCheckpointZaloSummaryBlock({
        cpStage: 1,
        isRobotics: true,
        isLego: true,
        students: [
          {
            fullName: "Phạm Bảo Long",
            isActive: true,
            attendanceStatus: "PRESENT",
            checkpointData: {
              cpStage: 1,
              isRobotics: true,
              isLego: true,
              theoryScore: null,
              practiceScore: null,
              competencyScores: null,
              competencyAverage: 4.7,
            },
          },
        ],
      });
      assert.equal(z1LegoPresent.includes(PLACEHOLDER_MARKER), false);
      assert.ok(z1LegoPresent.includes("Bảo Long"));

      const z1LegoUnknown = buildCheckpointZaloSummaryBlock({
        cpStage: 1,
        isRobotics: true,
        isLego: true,
        students: [
          {
            fullName: "Phạm Bảo Long",
            isActive: true,
            attendanceStatus: "UNKNOWN",
            checkpointData: {
              cpStage: 1,
              isRobotics: true,
              isLego: true,
              theoryScore: null,
              practiceScore: null,
              competencyScores: null,
              competencyAverage: 4.7,
            },
          },
        ],
      });
      assert.ok(z1LegoUnknown.includes(PLACEHOLDER_MARKER));
      assert.equal(z1LegoUnknown.includes("Bảo Long"), false);
    }

    console.log("  -> [PASS] Suite 7: Z1a-c (LT-only, TH-only, UNKNOWN attendance, valid 0, LEGO 7-criterion).");

    // =========================================================================
    // SUITE 8 — Z2a-c & Owner Decision #1: No Homework, Weekday/Dash/Dot Deadlines, Keep "ổn định đầu giờ tốt"
    // =========================================================================
    console.log("\n[8] Kiểm tra Z2a-c & Owner Decision #1 (ổn định đầu giờ tốt, không giao bài, hạn nộp thứ/ngày)...");

    {
      const coding = "VT-C4K-JSA15";
      const eightStudents = Array.from({ length: 8 }, (_, idx) => ({
        studentId: `S${idx + 1}`,
        fullName: `Nguyễn Học Viên ${idx + 1}`,
        isActive: true,
        attendanceStatus: "PRESENT",
      }));

      // Owner Decision #1: KEEP "ổn định đầu giờ tốt" in Coding Zalo attendance line!
      const owner1Full = buildAutoZaloBroadcastText({
        classCode: coding,
        sessionNumber: 3,
        sessionDate: "16/12/2026",
        students: eightStudents,
      });
      assert.ok(
        owner1Full.includes("- Lớp sĩ số 8/8 (đi học đầy đủ) ổn định đầu giờ tốt."),
        `Owner Decision #1: MUST keep 'ổn định đầu giờ tốt'. Actual:\n${owner1Full}`
      );

      const owner1Absent = buildAutoZaloBroadcastText({
        classCode: coding,
        sessionNumber: 3,
        sessionDate: "16/12/2026",
        students: [
          ...eightStudents.slice(0, 7),
          { studentId: "S8", fullName: "Trần Minh Khôi", isActive: true, attendanceStatus: "ABSENT" },
        ],
      });
      assert.ok(
        owner1Absent.includes("- Lớp sĩ số 7/8 (vắng bạn Minh Khôi) ổn định đầu giờ tốt."),
        `Owner Decision #1 (partial absent): MUST keep 'ổn định đầu giờ tốt'. Actual:\n${owner1Absent}`
      );

      // Z2a: "Không giao bài tập về nhà." (and variants + empty replacement) -> OMIT "⏰ Hạn nộp:", KEEP next session block!
      for (const noHwText of [
        "Không giao bài tập về nhà.",
        "Không có BTVN buổi này.",
        "Nghỉ bài tập về nhà dịp nghỉ lễ.",
        "Miễn bài tập tuần này.",
      ]) {
        const z2a = buildAutoZaloBroadcastText({
          classCode: coding,
          sessionNumber: 3,
          sessionDate: "16/12/2026",
          sessions: [{ sessionNumber: 4, date: "23/12/2026", topic: "Vòng lặp nâng cao" }],
          currentHomeworkBrief: noHwText,
        });
        assert.equal(z2a.includes("⏰ Hạn nộp:"), false, `Z2a ('${noHwText}'): MUST omit '⏰ Hạn nộp:'`);
        assert.equal(z2a.includes("10 câu hỏi trắc nghiệm"), false);
        assert.ok(z2a.includes("📌 NỘI DUNG BUỔI HỌC KẾ TIẾP:"), "Z2a: MUST keep next session block intact");
        assert.ok(z2a.includes("23/12/2026"));
      }

      const z2aEmptyReplace = buildAutoZaloBroadcastText({
        classCode: coding,
        sessionNumber: 3,
        sessionDate: "16/12/2026",
        sessions: [{ sessionNumber: 4, date: "23/12/2026" }],
        currentHomeworkBrief: "",
        replaceDefaultHomework: true,
      });
      assert.equal(z2aEmptyReplace.includes("⏰ Hạn nộp:"), false, "Z2a (empty replaceDefaultHomework): MUST omit '⏰ Hạn nộp:'");
      assert.ok(z2aEmptyReplace.includes("+ Không giao thêm bài tập về nhà mới."));
      assert.ok(z2aEmptyReplace.includes("📌 NỘI DUNG BUỔI HỌC KẾ TIẾP:"));

      // Z2b: Explicit weekday/time deadlines without numeric date -> OMIT duplicate default "⏰ Hạn nộp:"
      for (const weekdayBrief of [
        "Nộp trước 20h tối thứ Sáu.",
        "Hoàn thành và nộp trước thứ 7.",
        "Làm bài thực hành trước chủ nhật.",
        "Gửi bài trước 21h tối nay.",
      ]) {
        const z2b = buildAutoZaloBroadcastText({
          classCode: coding,
          sessionNumber: 3,
          sessionDate: "16/12/2026",
          sessions: [{ sessionNumber: 4, date: "23/12/2026" }],
          currentHomeworkBrief: weekdayBrief,
        });
        assert.equal(
          z2b.includes("⏰ Hạn nộp:"),
          false,
          `Z2b ('${weekdayBrief}'): MUST omit conflicting default '⏰ Hạn nộp:'. Actual:\n${z2b}`
        );
        assert.ok(z2b.includes(`+ ${weekdayBrief}`));
        assert.ok(z2b.includes("📌 NỘI DUNG BUỔI HỌC KẾ TIẾP:"));
        assert.ok(z2b.includes("23/12/2026"));
      }

      // Z2c: Numeric dates with `-`, `.`, `/` separators -> OMIT conflicting default "⏰ Hạn nộp:"
      for (const dateBrief of [
        "Nộp trước 20-12-2026.",
        "Nộp trước 20.12.2026.",
        "Nộp trước 20/12/2026.",
        "Nộp trước 20/12.",
        "Nộp trước 20-12.",
        "Nộp trước ngày 20.12.",
        "Hoàn thành trước 20h ngày 20.12.",
        "Làm bài 1.2 trước 20.12.2026.",
        "Hoàn thành trước 20h ngày 20-12-2026.",
      ]) {
        const z2c = buildAutoZaloBroadcastText({
          classCode: coding,
          sessionNumber: 3,
          sessionDate: "16/12/2026",
          sessions: [{ sessionNumber: 4, date: "30/12/2026" }],
          currentHomeworkBrief: dateBrief,
        });
        assert.equal(
          z2c.includes("⏰ Hạn nộp:"),
          false,
          `Z2c ('${dateBrief}'): MUST omit conflicting default '⏰ Hạn nộp:'. Actual:\n${z2c}`
        );
        assert.ok(z2c.includes("📌 NỘI DUNG BUỔI HỌC KẾ TIẾP:"));
        assert.ok(z2c.includes("30/12/2026"));
      }

      // P2 #4 Control: Decimal exercise numbers ("bài 1.2", "phần 1.2", "mục 2.1 và 2.2") MUST NOT suppress "⏰ Hạn nộp:"!
      for (const nonDeadlineDecimalBrief of [
        "Ôn tập mục 2.1 và 2.2 về vòng lặp.",
        "Làm bài 1.2 và hoàn thành trước buổi sau.",
        "Làm phần 1.2, 2.3 và nộp bài trước buổi học tiếp theo.",
      ]) {
        const z2Control = buildAutoZaloBroadcastText({
          classCode: coding,
          sessionNumber: 3,
          sessionDate: "16/12/2026",
          sessions: [{ sessionNumber: 4, date: "23/12/2026" }],
          currentHomeworkBrief: nonDeadlineDecimalBrief,
        });
        assert.ok(
          z2Control.includes("⏰ Hạn nộp: Thứ Tư, ngày 23/12/2026"),
          `P2 #4 ('${nonDeadlineDecimalBrief}') MUST keep '⏰ Hạn nộp:'. Actual:\n${z2Control}`
        );
      }
      // Z2d (v3.9.45): Explicit 3-tier precedence for homeworkDeadlineOverride
      // 1. Explicitly no homework -> ALWAYS omit `⏰ Hạn nộp:` EVEN when homeworkDeadlineOverride is supplied
      const z2dNoHwOverride = buildAutoZaloBroadcastText({
        classCode: coding,
        sessionNumber: 3,
        sessionDate: "16/12/2026",
        sessions: [{ sessionNumber: 4, date: "23/12/2026" }],
        currentHomeworkBrief: "Không giao bài tập về nhà.",
        homeworkDeadlineOverride: "Thứ 4, ngày 24/12/2026",
      });
      assert.equal(
        z2dNoHwOverride.includes("⏰ Hạn nộp:"),
        false,
        `Z2d-1 (no homework + override): MUST omit '⏰ Hạn nộp:'. Actual:\n${z2dNoHwOverride}`
      );

      const z2dEmptyReplaceOverride = buildAutoZaloBroadcastText({
        classCode: coding,
        sessionNumber: 3,
        sessionDate: "16/12/2026",
        sessions: [{ sessionNumber: 4, date: "23/12/2026" }],
        currentHomeworkBrief: "",
        replaceDefaultHomework: true,
        homeworkDeadlineOverride: "Thứ 4, ngày 24/12/2026",
      });
      assert.equal(
        z2dEmptyReplaceOverride.includes("⏰ Hạn nộp:"),
        false,
        `Z2d-1b (empty replaceDefaultHomework + override): MUST omit '⏰ Hạn nộp:'. Actual:\n${z2dEmptyReplaceOverride}`
      );

      // 2. Non-empty override with a DIFFERENT deadline overrides an older/default deadline in custom homework
      const z2dDifferentOverride = buildAutoZaloBroadcastText({
        classCode: coding,
        sessionNumber: 3,
        sessionDate: "16/12/2026",
        sessions: [{ sessionNumber: 4, date: "23/12/2026" }],
        currentHomeworkBrief: "Hoàn thành bài thực hành trước 20/12/2026.",
        homeworkDeadlineOverride: "Thứ 4, ngày 24/12/2026",
      });
      assert.ok(
        z2dDifferentOverride.includes("⏰ Hạn nộp: Thứ 4, ngày 24/12/2026"),
        `Z2d-2 (explicit different override): MUST honor homeworkDeadlineOverride. Actual:\n${z2dDifferentOverride}`
      );

      // 3. Custom homework ALREADY stating the exact same override string (incl. NFD/NFC & whitespace) -> no duplicate line
      const z2dDuplicateOverride = buildAutoZaloBroadcastText({
        classCode: coding,
        sessionNumber: 3,
        sessionDate: "16/12/2026",
        sessions: [{ sessionNumber: 4, date: "23/12/2026" }],
        currentHomeworkBrief: "Hoàn thành bài tập thực hành (hạn: Thứ 4, ngày 24/12/2026).".normalize("NFD"),
        homeworkDeadlineOverride: "  Thứ 4,   ngày 24/12/2026  ",
      });
      assert.equal(
        z2dDuplicateOverride.includes("⏰ Hạn nộp:"),
        false,
        `Z2d-3 (same override already in custom text): MUST NOT emit duplicate '⏰ Hạn nộp:'. Actual:\n${z2dDuplicateOverride}`
      );

      // 3b. Partial date/time substring collisions MUST NOT suppress homeworkDeadlineOverride (boundary-aware)
      for (const [brief, override] of [
        ["Hoàn thành bài tập trước 24/12/2026.", "4/12/2026"],
        ["Xem lại bài học ngày 15/12/2026.", "5/12/2026"],
        ["Nộp bài trước 20/12/2025.", "20/12"],
        ["Nộp bài trước 20.12.2025.", "20.12"],
        ["Nộp bài trước 20-12-2025.", "20-12"],
        ["Xem lại slide buổi 18h hôm nay.", "8h"],
        ["Xem lại tài liệu lúc 18:30.", "30"],
      ] as const) {
        const z2dBoundary = buildAutoZaloBroadcastText({
          classCode: coding,
          sessionNumber: 3,
          sessionDate: "16/12/2026",
          sessions: [{ sessionNumber: 4, date: "23/12/2026" }],
          currentHomeworkBrief: brief,
          homeworkDeadlineOverride: override,
        });
        assert.ok(
          z2dBoundary.includes(`⏰ Hạn nộp: ${override}`),
          `Z2d-3b ('${brief}' + '${override}'): partial substring collision MUST NOT drop override. Actual:\n${z2dBoundary}`
        );
      }

      // 3c. NFD homeworkDeadlineOverride MUST be emitted normalized as NFC
      const z2dNfdOverride = buildAutoZaloBroadcastText({
        classCode: coding,
        sessionNumber: 3,
        sessionDate: "16/12/2026",
        sessions: [{ sessionNumber: 4, date: "23/12/2026" }],
        currentHomeworkBrief: "Ôn tập vòng lặp.",
        homeworkDeadlineOverride: "Thứ 4, ngày 24/12/2026".normalize("NFD"),
      });
      assert.ok(
        z2dNfdOverride.includes("⏰ Hạn nộp: Thứ 4, ngày 24/12/2026"),
        `Z2d-3c: NFD override MUST be normalized to NFC on output. Actual:\n${z2dNfdOverride}`
      );

      // 4. Whitespace-only homeworkDeadlineOverride is ignored cleanly (falls back to normal rules, never prints empty deadline)
      const z2dBlankOverrideNormal = buildAutoZaloBroadcastText({
        classCode: coding,
        sessionNumber: 3,
        sessionDate: "16/12/2026",
        sessions: [{ sessionNumber: 4, date: "23/12/2026" }],
        currentHomeworkBrief: "Ôn tập vòng lặp.",
        homeworkDeadlineOverride: "   ",
      });
      assert.ok(
        z2dBlankOverrideNormal.includes("⏰ Hạn nộp: Thứ Tư, ngày 23/12/2026"),
        `Z2d-4a (blank override on normal hw): MUST fall back to default deadline. Actual:\n${z2dBlankOverrideNormal}`
      );

      const z2dBlankOverrideExplicit = buildAutoZaloBroadcastText({
        classCode: coding,
        sessionNumber: 3,
        sessionDate: "16/12/2026",
        sessions: [{ sessionNumber: 4, date: "23/12/2026" }],
        currentHomeworkBrief: "Nộp trước 20/12/2026.",
        homeworkDeadlineOverride: "   ",
      });
      assert.equal(
        z2dBlankOverrideExplicit.includes("⏰ Hạn nộp:"),
        false,
        `Z2d-4b (blank override + explicit custom date): MUST omit '⏰ Hạn nộp:'. Actual:\n${z2dBlankOverrideExplicit}`
      );
    }

    console.log("  -> [PASS] Suite 8: Z2a-d (incl. homeworkDeadlineOverride precedence) + Owner Decision #1 ('ổn định đầu giờ tốt').");
    console.log("\n✅ TOÀN BỘ KIỂM THỬ CÔ LẬP v3.9.44+v3.9.45 (B1–B5 + OCR + Z1a-c + Z2a-d) ĐẠT 100%!");
  } finally {
    setLmsHttpTransportForTest(null);
    try {
      closeDb();
    } catch {}
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error("❌ TEST v3.9.44 FAILED:", err);
  process.exit(1);
});
