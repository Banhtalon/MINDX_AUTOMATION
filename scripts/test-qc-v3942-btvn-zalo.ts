import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-qc-v3942-btvn-zalo-"));
const tempConfigDir = path.join(tempDir, "config");
const tempTokenDir = path.join(tempDir, "tokens");
const tempLmsClassIdsPath = path.join(tempDir, "lms_class_ids.json");
fs.mkdirSync(tempConfigDir, { recursive: true });
fs.mkdirSync(tempTokenDir, { recursive: true });

process.env.MINDX_DB_PATH = path.join(tempDir, "test.db");
process.env.MINDX_DATA_DIR = tempDir;
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_LMS_TOKEN_DIR = tempTokenDir;
process.env.MINDX_LMS_CLASS_IDS_PATH = tempLmsClassIdsPath;
process.env.MINDX_LMS_API_READ = "true";
process.env.LMS_USERNAME = process.env.LMS_USERNAME || "teacher.quizonly@mindx.net.vn";
process.env.LMS_PASSWORD = process.env.LMS_PASSWORD || "DummyPassword#QuizOnly";
process.env.ALLOWED_LOCAL_DIRS = tempDir;
if (!process.env.GEMINI_API_KEY) {
  process.env.GEMINI_API_KEY = "test_dummy_key_for_mock_ocr";
}

async function main() {
  console.log("=== BỘ KIỂM THỬ QC v3.9.42: BTVN + ZALO + OCR + CONFIG HỌC LIỆU ===");

  const {
    closeDb,
    getDb,
    studentRepo,
    scoreMatrixRepo,
    reportCardRepo,
    homeworkSubmissionRepo,
  } = await import("../src/lib/db/sqlite");
  const { ScoreScraper } = await import("../src/lib/playwright/scrape-scores");
  const {
    evaluateZaloHomeworkCellStatus,
    resolveHomeworkCompletionState,
  } = await import("../src/lib/report-card/homework-completion-helpers");
  const {
    BtvnLookupError,
    buildMatrixFromReportCardSnapshot,
    lookupPreviousSessionUnsubmittedBtvn,
    parseBtvnLookupRequestBody,
    parseBtvnImageOcrResponse,
  } = await import("../src/lib/homework/lms-btvn-lookup");
  const { taskQueue } = await import("../src/lib/queue/task-queue");
  const { POST: btvnFromLmsPOST } = await import(
    "../src/app/api/session-comments/btvn-from-lms/route"
  );
  const { POST: zaloBtvnImagePOST } = await import(
    "../src/app/api/session-comments/zalo-btvn-image/route"
  );
  const { GoogleGenerativeAI } = await import("@google/generative-ai");
  const {
    addDaysToDdMmYyyyDetailed,
    buildAutoZaloBroadcastText,
    buildBtvnPart2,
    buildGeneralClassUpdateSection,
    disambiguateZaloNames,
    doesZaloTextContainExactUrl,
    formatShortZaloName,
    sanitizeZaloPlainText,
  } = await import("../src/lib/zalo/zalo-summary");
  const { saveCoursesSyllabus, getCoursesSyllabus } = await import("../src/lib/db/json-config");
  const { GET: configGET, POST: configPOST } = await import("../src/app/api/config/route");

  const origEnqueue = taskQueue.enqueue.bind(taskQueue);
  const origScrapeClassScores = ScoreScraper.scrapeClassScores.bind(ScoreScraper);

  try {
    // =========================================================================
    // 1. [D01–D07] ScoreScraper.parseScoreCell observation tracking & Zalo evaluator
    // =========================================================================
    console.log("\n[1] Kiểm tra D01–D07 (parseScoreCell + evaluateZaloHomeworkCellStatus)...");
    const d01 = ScoreScraper.parseScoreCell("", "HW1", 1);
    assert.equal(d01.status, "NOT_SUBMITTED");
    assert.equal(d01.rawText, "", "D01: Không được tự gán rawText='Chưa nộp' cho ô rỗng");
    assert.equal(d01.observationKind, "EMPTY_CELL");
    assert.equal(evaluateZaloHomeworkCellStatus(d01).status, "NEEDS_REVIEW");

    const d02 = ScoreScraper.parseScoreCell("Chưa nộp", "HW1", 1);
    assert.equal(d02.status, "NOT_SUBMITTED");
    assert.equal(d02.rawText, "Chưa nộp");
    assert.equal(d02.observationKind, "EXPLICIT_NOT_SUBMITTED");
    assert.equal(evaluateZaloHomeworkCellStatus(d02).status, "NOT_SUBMITTED");

    const d03 = ScoreScraper.parseScoreCell("—", "HW1", 1);
    assert.equal(d03.status, "NOT_SUBMITTED");
    assert.equal(d03.rawText, "—");
    assert.equal(d03.observationKind, "EMPTY_CELL");
    assert.equal(evaluateZaloHomeworkCellStatus(d03).status, "NEEDS_REVIEW");

    const d04 = ScoreScraper.parseScoreCell("Quiz: 95/100", "HW1", 1);
    assert.equal(d04.status, "NOT_SUBMITTED");
    assert.equal(d04.quizScore, 95);
    assert.equal(d04.rawText, "Quiz: 95/100");
    assert.equal(d04.observationKind, "EMPTY_CELL");
    assert.equal(d04.hasQuizTask, true);
    assert.equal(evaluateZaloHomeworkCellStatus(d04).status, "NEEDS_REVIEW");

    const d05 = ScoreScraper.parseScoreCell("Đang tải…", "HW1", 1);
    assert.notEqual(d05.status, "SUBMITTED_UNGRADED", "D05: Không được coi 'Đang tải…' là SUBMITTED_UNGRADED");
    assert.equal(d05.observationKind, "UNRECOGNIZED_TEXT");
    assert.equal(d05.rawText, "Đang tải…");
    assert.equal(evaluateZaloHomeworkCellStatus(d05).status, "NEEDS_REVIEW");

    const d06 = ScoreScraper.parseScoreCell("0/100", "HW1", 1);
    assert.equal(d06.status, "GRADED");
    assert.equal(d06.score, 0);
    assert.equal(d06.observationKind, "EXPLICIT_STATUS");
    assert.equal(evaluateZaloHomeworkCellStatus(d06).status, "DONE");

    const d07 = ScoreScraper.parseScoreCell("Chưa chấm", "HW1", 1);
    assert.equal(d07.status, "SUBMITTED_UNGRADED");
    assert.equal(d07.observationKind, "EXPLICIT_STATUS");
    assert.equal(evaluateZaloHomeworkCellStatus(d07).status, "DONE");

    // Legacy cell missing observationKind must go to NEEDS_REVIEW, never blindly NOT_SUBMITTED
    assert.equal(
      evaluateZaloHomeworkCellStatus({ status: "NOT_SUBMITTED", score: null }).status,
      "NEEDS_REVIEW"
    );
    console.log("  -> [PASS] D01–D07 + legacy cell guard.");

    // =========================================================================
    // 2. [V01–V04] Multi-Task Practice Evidence (API aggregation + order-invariant evaluator)
    // =========================================================================
    console.log("\n[2] Kiểm tra V01–V04 (đa bài thực hành + Quiz chỉ đòi khi lớp có Quiz)...");
    const mkSub = (idx: number, status: string, extra: Record<string, unknown> = {}) => ({
      id: `W${idx}`,
      studentUid: "S_V",
      lessonId: "HW1",
      category: `PRACTICE_TASK${idx}`,
      type: "UPLOAD_FILE",
      status,
      ...(status === "MARKED" ? { score: 85, submittedCount: 1 } : {}),
      ...extra,
    });

    const buildVCell = async (subs: any[]) => {
      const m = await ScoreScraper.buildQuickMatrixFromSubmissionGql({
        classId: "VT-C4K-JSA_VTEST",
        classCode: "VT-C4K-JSA_VTEST",
        submissionGqlData: {
          lessons: [{ id: "HW1", name: "Homework 1", type: "REVIEW_AND_PRACTICE", displayOrder: 1 }],
          students: [{ id: "S_V", studentUid: "S_V", displayName: "Nguyễn Minh An" }],
          submissions: subs,
        },
      });
      return m.rows[0].cells.HW1;
    };

    const v01Cell = await buildVCell([mkSub(1, "MARKED"), mkSub(2, "REDO")]);
    const v02Cell = await buildVCell([mkSub(2, "REDO"), mkSub(1, "MARKED")]);
    const v03Cell = await buildVCell([mkSub(1, "MARKED"), mkSub(2, "IN_PROGRESS")]);
    const v03ConfirmedZeroCell = await buildVCell([
      mkSub(1, "MARKED"),
      mkSub(2, "IN_PROGRESS", { submittedCount: 0, submittedAt: "", content: { attachments: [] } }),
    ]);
    const v04Cell = await buildVCell([mkSub(1, "MARKED"), mkSub(2, "MARKED")]);

    // Report-card helper stays backward-compatible
    assert.equal(resolveHomeworkCompletionState(v01Cell).practiceDone, true);
    assert.equal(v01Cell.expectedPracticeTaskCount, 2);
    assert.equal(v01Cell.practiceTasks?.length, 2);

    // Strict Zalo evaluator catches V01/V02/V03, maps confirmed zero-submission IN_PROGRESS to NOT_SUBMITTED (v3.9.49), and approves V04
    const v01Eval = evaluateZaloHomeworkCellStatus(v01Cell, { requireQuiz: false });
    const v02Eval = evaluateZaloHomeworkCellStatus(v02Cell, { requireQuiz: false });
    const v03Eval = evaluateZaloHomeworkCellStatus(v03Cell, { requireQuiz: false });
    const v03ZeroEval = evaluateZaloHomeworkCellStatus(v03ConfirmedZeroCell, { requireQuiz: false });
    const v04EvalNoQuiz = evaluateZaloHomeworkCellStatus(v04Cell, { requireQuiz: false });
    const v04EvalRequireQuizMissing = evaluateZaloHomeworkCellStatus(v04Cell, { requireQuiz: true });

    assert.equal(v01Eval.status, "REDO_REQUESTED", "V01: Bài 1 MARKED + Bài 2 REDO -> REDO_REQUESTED");
    assert.equal(v02Eval.status, "REDO_REQUESTED", "V02: Đảo thứ tự REDO + MARKED phải bất biến");
    assert.equal(v03Eval.status, "NEEDS_REVIEW", "V03: Bài 2 IN_PROGRESS thiếu submittedCount -> NEEDS_REVIEW (cấm DONE)");
    assert.equal(v03ZeroEval.status, "NOT_SUBMITTED", "V03b (v3.9.49): Bài 2 IN_PROGRESS có submittedCount=0 và 0 tệp -> NOT_SUBMITTED");
    assert.deepEqual(v03ZeroEval.unsubmittedTaskIndices, [2]);
    assert.equal(v04EvalNoQuiz.status, "DONE", "V04: Đủ 2/2 bài MARKED khi buổi không có Quiz -> DONE");
    assert.equal(
      v04EvalRequireQuizMissing.status,
      "NEEDS_REVIEW",
      "V04+Quiz: Khi lớp có Quiz mà HV thiếu điểm Quiz -> NEEDS_REVIEW"
    );

    const v04WithQuizCell = await buildVCell([
      mkSub(1, "MARKED"),
      mkSub(2, "MARKED"),
      { id: "Q1", studentUid: "S_V", lessonId: "HW1", category: "QUIZ", type: "QUIZ", status: "MARKED", score: 90, submittedCount: 1 },
    ]);
    assert.equal(v04WithQuizCell.hasQuizTask, true);
    assert.equal(
      evaluateZaloHomeworkCellStatus(v04WithQuizCell, { requireQuiz: true }).status,
      "DONE"
    );
    console.log("  -> [PASS] V01–V04 + requireQuiz toggle.");

    // =========================================================================
    // 3. [R01–R04, Q10–Q13, Q19–Q22] Report card snapshot, cacheOnly, CONFLICTING_FLAGS, AMBIGUOUS_COLUMNS, NO_HOMEWORK_ASSIGNED
    // =========================================================================
    console.log("\n[3] Kiểm tra R01–R04, CONFLICTING_FLAGS, cacheOnly (0 queue), AMBIGUOUS_COLUMNS, Q22...");
    const rcClass = "VT-C4K-JSA_RC01";
    studentRepo.upsert({ studentId: "S1", classId: rcClass, fullName: "Nguyễn Hòa", isActive: 1 });

    // CONFLICTING_FLAGS HTTP 400 BEFORE queue
    let queueCalls = 0;
    (taskQueue as any).enqueue = async (job: any) => {
      queueCalls++;
      return origEnqueue(job);
    };
    assert.throws(
      () => parseBtvnLookupRequestBody({ classId: rcClass, sessionNumber: 2, cacheOnly: true, forceLiveScrape: true }),
      (err: unknown) => err instanceof BtvnLookupError && err.statusCode === 400 && err.code === "CONFLICTING_FLAGS"
    );
    const conflictHttpRes = await btvnFromLmsPOST(
      new Request("http://127.0.0.1:3000/api/session-comments/btvn-from-lms", {
        method: "POST",
        headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
        body: JSON.stringify({ classId: rcClass, sessionNumber: 2, cacheOnly: true, forceLiveScrape: true }),
      })
    );
    assert.equal(conflictHttpRes.status, 400);
    const conflictJson = await conflictHttpRes.json();
    assert.equal(conflictJson.code, "CONFLICTING_FLAGS");
    assert.equal(queueCalls, 0, "CONFLICTING_FLAGS phải chặn trước khi vào taskQueue");

    // cacheOnly when cache is completely empty -> CACHE_MISS, 0 queue calls, HTTP 200
    const emptyCacheRes = await btvnFromLmsPOST(
      new Request("http://127.0.0.1:3000/api/session-comments/btvn-from-lms", {
        method: "POST",
        headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
        body: JSON.stringify({ classId: rcClass, sessionNumber: 2, cacheOnly: true }),
      })
    );
    assert.equal(emptyCacheRes.status, 200);
    const emptyCacheJson = await emptyCacheRes.json();
    assert.equal(emptyCacheJson.success, true);
    assert.equal(emptyCacheJson.data.cacheHit, false);
    assert.equal(emptyCacheJson.data.status, "CACHE_MISS");
    assert.equal(emptyCacheJson.data.part2Text, "");
    assert.equal(queueCalls, 0, "cacheOnly=true tuyệt đối 0 lần gọi taskQueue");

    // R01: reportCard snapshot with no btvn score -> INFERRED_FROM_REPORT_CARD -> NEEDS_REVIEW
    const saveSnap = (btvnScores: Record<number, any>, scrapedAt = "2026-12-15T10:00:00Z") => {
      reportCardRepo.saveLmsSnapshot(rcClass, {
        classId: rcClass,
        classCode: rcClass,
        isRobotics: false,
        btvnSessions: [
          {
            sessionNumber: 1,
            lessonId: "HW1",
            title: "Homework 1",
            hasTheory: true,
            hasPractice: true,
            practiceTaskCount: 1,
            maxTheoryScore: 100,
            maxPracticeScore: 100,
          },
        ],
        students: [
          {
            studentId: "S1",
            fullName: "Nguyễn Hòa",
            isActive: true,
            btvnScores,
            stageScores: {
              cp1Theory: null,
              cp1Practice: null,
              cp1Competency: null,
              cp2Theory: null,
              cp2Practice: null,
              cp2Competency: null,
              finalProduct: null,
              finalCompetency: null,
            },
          },
        ],
        scrapedAt,
      });
    };

    saveSnap({});
    const r01Mat = buildMatrixFromReportCardSnapshot(rcClass, 1);
    assert.ok(r01Mat);
    const r01Cell = r01Mat!.rows[0].cells.HW1;
    assert.equal(r01Cell.observationKind, "INFERRED_FROM_REPORT_CARD", "R01 phải gắn INFERRED_FROM_REPORT_CARD");
    assert.equal(evaluateZaloHomeworkCellStatus(r01Cell).status, "NEEDS_REVIEW");

    // R04: cacheOnly=true uses offline snapshot with 0 queue calls & moves S1 to needsReview (NEVER blames or praises 100%)
    const r04Res = await lookupPreviousSessionUnsubmittedBtvn(
      parseBtvnLookupRequestBody({ classId: rcClass, sessionNumber: 2, cacheOnly: true })
    );
    assert.equal(queueCalls, 0, "R04: cacheOnly=true phải có 0 queue calls");
    assert.equal(r04Res.source, "REPORT_CARD_SNAPSHOT");
    assert.equal(r04Res.status, "NEEDS_REVIEW");
    assert.deepEqual(r04Res.unsubmittedStudentIds, []);
    assert.equal(r04Res.needsReviewStudents.length, 1);
    assert.equal(r04Res.needsReviewStudents[0].studentId, "S1");
    assert.equal(r04Res.part2Text, "", "R04: Không được sinh câu khen 100% hay đổ oan chưa nộp");

    // R02: quiz-only in report card snapshot -> INFERRED_FROM_REPORT_CARD -> NEEDS_REVIEW
    saveSnap({ 1: { sessionNumber: 1, theoryRaw: 90, theoryMax: 100, practiceRaw: null, practiceMax: 100 } });
    const r02Cell = buildMatrixFromReportCardSnapshot(rcClass, 1)!.rows[0].cells.HW1;
    assert.equal(r02Cell.quizScore, 90);
    assert.equal(r02Cell.observationKind, "INFERRED_FROM_REPORT_CARD");
    assert.equal(evaluateZaloHomeworkCellStatus(r02Cell).status, "NEEDS_REVIEW");

    // R03: practiceRaw=85 alongside local REDO without newer resubmission timestamp -> NEEDS_REVIEW
    homeworkSubmissionRepo.upsert({
      classId: rcClass,
      sessionId: `${rcClass}_SESS_01`,
      studentId: "S1",
      submissionId: "SUB_R03_REDO",
      parseStatus: "PARSED",
      calculatedScore: 40,
      decision: "REDO",
      status: "VERIFIED",
    });
    saveSnap({ 1: { sessionNumber: 1, theoryRaw: null, theoryMax: 100, practiceRaw: 85, practiceMax: 100 } });
    const r03Cell = buildMatrixFromReportCardSnapshot(rcClass, 1)!.rows[0].cells.HW1 as any;
    assert.equal(r03Cell.needsReviewReason, "REPORT_CARD_SCORE_CONFLICTS_WITH_LOCAL_REDO");
    assert.equal(evaluateZaloHomeworkCellStatus(r03Cell).status, "NEEDS_REVIEW");

    // R03 recovery: newer non-REDO submission timestamp strictly after REDO proves resubmission -> DONE
    getDb()
      .prepare("UPDATE homework_submissions SET updatedAt = '2026-12-10T08:00:00Z' WHERE submissionId = 'SUB_R03_REDO'")
      .run();
    homeworkSubmissionRepo.upsert({
      classId: rcClass,
      sessionId: `${rcClass}_SESS_01`,
      studentId: "S1",
      submissionId: "SUB_R03_RESUB_OK",
      parseStatus: "PARSED",
      calculatedScore: 85,
      decision: "GRADE",
      status: "VERIFIED",
    });
    getDb()
      .prepare("UPDATE homework_submissions SET updatedAt = '2026-12-14T12:00:00Z' WHERE submissionId = 'SUB_R03_RESUB_OK'")
      .run();
    const r03Recovered = buildMatrixFromReportCardSnapshot(rcClass, 1)!.rows[0].cells.HW1 as any;
    assert.equal(r03Recovered.needsReviewReason, undefined);
    assert.equal(evaluateZaloHomeworkCellStatus(r03Recovered).status, "DONE");

    // Q22: Partial stale cache (only HW1, asking for session 4 -> HW3) vs Confirmed NO_HOMEWORK_ASSIGNED (has CP3 or HW4)
    const q22Class = "VT-C4K-JSA_Q22";
    studentRepo.upsert({ studentId: "Q1", classId: q22Class, fullName: "Lê Minh Khoa", isActive: 1 });
    scoreMatrixRepo.save(q22Class, {
      success: true,
      columns: [{ colIndex: 0, columnId: "HW1", title: "Homework 1", sessionNumber: 1, lessonType: "REVIEW_AND_PRACTICE" }],
      rows: [
        {
          studentId: "Q1",
          fullName: "Lê Minh Khoa",
          isActive: true,
          cells: { HW1: { columnId: "HW1", sessionNumber: 1, status: "GRADED", score: 90, maxScore: 100, observationKind: "EXPLICIT_STATUS", rawText: "90/100" } },
        },
      ],
      scrapedAt: "2026-12-10T10:00:00Z",
    });
    const q22Partial = await lookupPreviousSessionUnsubmittedBtvn({
      classId: q22Class,
      sessionNumber: 4, // target HW3, cache only up to HW1
      cacheOnly: true,
    });
    assert.equal(q22Partial.status, "CACHE_MISS", "Q22: Cache cũ mới tới HW1 không được kết luận NO_HOMEWORK_ASSIGNED cho HW3");

    scoreMatrixRepo.save(q22Class, {
      success: true,
      columns: [
        { colIndex: 0, columnId: "HW1", title: "Homework 1", sessionNumber: 1, lessonType: "REVIEW_AND_PRACTICE" },
        { colIndex: 1, columnId: "CP5", title: "Checkpoint 1", sessionNumber: 5, lessonType: "CHECKPOINT" },
        { colIndex: 2, columnId: "HW6", title: "Homework 6", sessionNumber: 6, lessonType: "REVIEW_AND_PRACTICE" },
      ],
      rows: [
        {
          studentId: "Q1",
          fullName: "Lê Minh Khoa",
          isActive: true,
          cells: {
            HW1: { columnId: "HW1", sessionNumber: 1, status: "GRADED", score: 90, maxScore: 100, observationKind: "EXPLICIT_STATUS", rawText: "90/100" },
            CP5: { columnId: "CP5", sessionNumber: 5, status: "GRADED", score: 85, maxScore: 100, observationKind: "EXPLICIT_STATUS", rawText: "85/100" },
            HW6: { columnId: "HW6", sessionNumber: 6, status: "GRADED", score: 95, maxScore: 100, observationKind: "EXPLICIT_STATUS", rawText: "95/100" },
          },
        },
      ],
      scrapedAt: "2026-12-15T10:00:00Z",
    });
    const q22ConfirmedNoHw = await lookupPreviousSessionUnsubmittedBtvn({
      classId: q22Class,
      sessionNumber: 6, // target session 5 -> confirmed Checkpoint only + HW6 exists
      cacheOnly: true,
    });
    assert.equal(q22ConfirmedNoHw.status, "NO_HOMEWORK_ASSIGNED");
    assert.equal(q22ConfirmedNoHw.cacheHit, true);

    // AMBIGUOUS_COLUMNS (2 columns matching target session 1)
    scoreMatrixRepo.save(q22Class, {
      success: true,
      columns: [
        { colIndex: 0, columnId: "HW1_A", title: "Homework 1A", sessionNumber: 1, lessonType: "REVIEW_AND_PRACTICE" },
        { colIndex: 1, columnId: "HW1_B", title: "Homework 1B", sessionNumber: 1, lessonType: "REVIEW_AND_PRACTICE" },
      ],
      rows: [
        {
          studentId: "Q1",
          fullName: "Lê Minh Khoa",
          isActive: true,
          cells: {
            HW1_A: { columnId: "HW1_A", sessionNumber: 1, status: "GRADED", score: 90, maxScore: 100, observationKind: "EXPLICIT_STATUS", rawText: "90/100" },
            HW1_B: { columnId: "HW1_B", sessionNumber: 1, status: "GRADED", score: 90, maxScore: 100, observationKind: "EXPLICIT_STATUS", rawText: "90/100" },
          },
        },
      ],
      scrapedAt: "2026-12-15T10:00:00Z",
    });
    const ambigCols = await lookupPreviousSessionUnsubmittedBtvn({
      classId: q22Class,
      sessionNumber: 2,
      cacheOnly: true,
    });
    assert.equal(ambigCols.status, "AMBIGUOUS_COLUMNS", "Phải từ chối khi có >1 cột khớp cùng số buổi");
    assert.equal(ambigCols.part2Text, "");
    console.log("  -> [PASS] R01–R04, CONFLICTING_FLAGS, cacheOnly, Q22, AMBIGUOUS_COLUMNS.");

    // =========================================================================
    // 4. [M01–M07] Strict 1-to-1 matching, order-invariance, tone-strict ID-less fallback, M05 forceLiveScrape, M07 timestamp compare
    // =========================================================================
    console.log("\n[4] Kiểm tra M01–M07 (khớp 1-1, bất biến thứ tự, không rơi tên khi khác mã, giữ dấu tiếng Việt)...");
    const mClass = "VT-C4K-JSA_M01";
    studentRepo.upsert({ studentId: "S1", classId: mClass, fullName: "Nguyễn Hòa", isActive: 1 });
    const cols1 = [{ colIndex: 0, columnId: "HW1", title: "Homework 1", sessionNumber: 1, lessonType: "REVIEW_AND_PRACTICE" }];
    const mkRow = (status: string, extra: Record<string, unknown> = {}) => ({
      studentId: "S1",
      fullName: "Nguyễn Hòa",
      isActive: true,
      ...extra,
      cells: {
        HW1: {
          columnId: "HW1",
          sessionNumber: 1,
          status,
          score: status === "GRADED" ? 90 : null,
          maxScore: 100,
          observationKind: status === "NOT_SUBMITTED" ? "EXPLICIT_NOT_SUBMITTED" : "EXPLICIT_STATUS",
          rawText: status === "NOT_SUBMITTED" ? "Chưa nộp" : "90/100",
        },
      },
    });
    const rowN = mkRow("NOT_SUBMITTED");
    const rowY = mkRow("GRADED");

    const seedRawScoreMatrix = (cid: string, mat: unknown) => {
      getDb()
        .prepare(
          `INSERT INTO score_matrix_cache (classId, matrixJson, updatedAt)
           VALUES (?, ?, datetime('now', 'localtime'))
           ON CONFLICT(classId) DO UPDATE SET matrixJson = excluded.matrixJson, updatedAt = datetime('now', 'localtime')`
        )
        .run(cid, JSON.stringify(mat));
    };

    // M01 vs M02: [N, Y] vs [Y, N] MUST produce identical NEEDS_REVIEW (DUPLICATE_ROW_CONFLICT)
    seedRawScoreMatrix(mClass, { success: true, columns: cols1, rows: [rowN, rowY], scrapedAt: "2026-12-15T10:00:00Z" });
    const m01 = await lookupPreviousSessionUnsubmittedBtvn({ classId: mClass, sessionNumber: 2, cacheOnly: true });
    seedRawScoreMatrix(mClass, { success: true, columns: cols1, rows: [rowY, rowN], scrapedAt: "2026-12-15T10:00:00Z" });
    const m02 = await lookupPreviousSessionUnsubmittedBtvn({ classId: mClass, sessionNumber: 2, cacheOnly: true });
    assert.equal(m01.status, "NEEDS_REVIEW");
    assert.equal(m02.status, "NEEDS_REVIEW");
    assert.deepEqual(m01.unsubmittedStudentIds, []);
    assert.deepEqual(m02.unsubmittedStudentIds, []);
    assert.deepEqual(m01.doneStudentIds, []);
    assert.deepEqual(m02.doneStudentIds, []);
    assert.equal(m01.needsReviewStudents[0].reason, "DUPLICATE_ROW_CONFLICT");
    assert.equal(m02.needsReviewStudents[0].reason, "DUPLICATE_ROW_CONFLICT");
    assert.equal(m01.part2Text, "");
    assert.equal(m02.part2Text, "");

    // M03: row has studentId='S2', studentUid='S1', fullName='Trần An' -> rejected!
    scoreMatrixRepo.save(mClass, {
      success: true,
      columns: cols1,
      rows: [mkRow("NOT_SUBMITTED", { studentId: "S2", studentUid: "S1", fullName: "Trần An" })],
      scrapedAt: "2026-12-15T10:00:00Z",
    });
    const m03 = await lookupPreviousSessionUnsubmittedBtvn({ classId: mClass, sessionNumber: 2, cacheOnly: true });
    assert.equal(m03.status, "NEEDS_REVIEW");
    assert.deepEqual(m03.unsubmittedStudentIds, []);
    assert.equal(m03.needsReviewStudents[0].reason, "ROW_ID_NAME_MISMATCH");

    // M04: inactive score row contradicting active roster -> rejected!
    scoreMatrixRepo.save(mClass, {
      success: true,
      columns: cols1,
      rows: [mkRow("GRADED", { isActive: false })],
      scrapedAt: "2026-12-15T10:00:00Z",
    });
    const m04 = await lookupPreviousSessionUnsubmittedBtvn({ classId: mClass, sessionNumber: 2, cacheOnly: true });
    assert.equal(m04.status, "NEEDS_REVIEW");
    assert.deepEqual(m04.doneStudentIds, []);
    assert.equal(m04.needsReviewStudents[0].reason, "INACTIVE_ROW_CONTRADICTS_ACTIVE_ROSTER");

    // M05: forceLiveScrape=true offline MUST reject SCRAPE_FAILED (never fall back to cache)
    scoreMatrixRepo.save(mClass, { success: true, columns: cols1, rows: [rowY], scrapedAt: "2026-12-15T10:00:00Z" });
    (ScoreScraper as any).scrapeClassScores = async () => {
      throw new Error("OFFLINE_M05");
    };
    await assert.rejects(
      () => lookupPreviousSessionUnsubmittedBtvn({ classId: mClass, sessionNumber: 2, forceLiveScrape: true }),
      (err: unknown) => err instanceof BtvnLookupError && err.code === "SCRAPE_FAILED"
    );

    // M06: 1 row with studentId='S1', studentUid='S2' for 2 roster students -> quarantined for BOTH!
    const m06Class = "VT-C4K-JSA_M06";
    studentRepo.upsert({ studentId: "S1", classId: m06Class, fullName: "Nguyễn Hòa", isActive: 1 });
    studentRepo.upsert({ studentId: "S2", classId: m06Class, fullName: "Nguyễn Hoa", isActive: 1 });
    scoreMatrixRepo.save(m06Class, {
      success: true,
      columns: cols1,
      rows: [mkRow("NOT_SUBMITTED", { studentId: "S1", studentUid: "S2", fullName: "Nguyễn Hòa" })],
      scrapedAt: "2026-12-15T10:00:00Z",
    });
    const m06 = await lookupPreviousSessionUnsubmittedBtvn({ classId: m06Class, sessionNumber: 2, cacheOnly: true });
    assert.equal(m06.status, "NEEDS_REVIEW");
    assert.deepEqual(m06.unsubmittedStudentIds, []);
    assert.equal(m06.needsReviewStudents.length, 2);
    assert.equal(m06.needsReviewStudents.every((s) => s.reason === "ROW_ID_COLLISION"), true);
    assert.equal(m06.part2Text, "");

    // Explicit different IDs (S01 vs S02) with same name MUST NEVER match by name!
    const diffIdClass = "VT-C4K-JSA_DIFFID";
    studentRepo.upsert({ studentId: "S01", classId: diffIdClass, fullName: "Nguyễn Hòa", isActive: 1 });
    (ScoreScraper as any).scrapeClassScores = async () => ({
      success: true,
      classId: diffIdClass,
      columns: cols1,
      rows: [mkRow("NOT_SUBMITTED", { studentId: "S02", fullName: "Nguyễn Hòa" })],
      scrapedAt: "2026-12-15T10:00:00Z",
    });
    const diffIdRes = await lookupPreviousSessionUnsubmittedBtvn({
      classId: diffIdClass,
      sessionNumber: 2,
      forceLiveScrape: true,
    });
    assert.deepEqual(diffIdRes.unsubmittedStudentIds, []);
    assert.equal(diffIdRes.needsReviewStudents[0].reason, "MISSING_SCORE_ROW");

    // ID-less fallback MUST preserve Vietnamese diacritics (Nguyễn Hòa !== Nguyễn Hoa)
    (ScoreScraper as any).scrapeClassScores = async () => ({
      success: true,
      classId: diffIdClass,
      columns: cols1,
      rows: [mkRow("NOT_SUBMITTED", { studentId: "", studentUid: "", fullName: "Nguyễn Hoa" })],
      scrapedAt: "2026-12-15T10:00:00Z",
    });
    const toneMismatch = await lookupPreviousSessionUnsubmittedBtvn({
      classId: diffIdClass,
      sessionNumber: 2,
      forceLiveScrape: true,
    });
    assert.deepEqual(toneMismatch.unsubmittedStudentIds, [], "ID-less fallback không được ghép 'Nguyễn Hoa' với 'Nguyễn Hòa'");
    assert.equal(toneMismatch.needsReviewStudents[0].reason, "MISSING_SCORE_ROW");

    (ScoreScraper as any).scrapeClassScores = async () => ({
      success: true,
      classId: diffIdClass,
      columns: cols1,
      rows: [mkRow("NOT_SUBMITTED", { studentId: "", studentUid: "", fullName: "Nguyễn Hòa" })],
      scrapedAt: "2026-12-15T10:00:00Z",
    });
    const toneExact = await lookupPreviousSessionUnsubmittedBtvn({
      classId: diffIdClass,
      sessionNumber: 2,
      forceLiveScrape: true,
    });
    assert.deepEqual(toneExact.unsubmittedStudentIds, ["S01"]);

    // M07: Older scoreMatrix cache (Dec 10 NOT_SUBMITTED) vs newer reportCard snapshot (Dec 15 practiceRaw=100)
    const m07Class = "VT-C4K-JSA_M07";
    studentRepo.upsert({ studentId: "S1", classId: m07Class, fullName: "Nguyễn Hòa", isActive: 1 });
    scoreMatrixRepo.save(m07Class, {
      success: true,
      columns: cols1,
      rows: [rowN],
      scrapedAt: "2026-12-10T06:00:00Z",
    });
    reportCardRepo.saveLmsSnapshot(m07Class, {
      classId: m07Class,
      classCode: m07Class,
      isRobotics: false,
      btvnSessions: [
        { sessionNumber: 1, lessonId: "HW1", title: "Homework 1", hasTheory: false, hasPractice: true, practiceTaskCount: 1, maxTheoryScore: 100, maxPracticeScore: 100 },
      ],
      students: [
        {
          studentId: "S1",
          fullName: "Nguyễn Hòa",
          isActive: true,
          btvnScores: { 1: { sessionNumber: 1, theoryRaw: null, theoryMax: 100, practiceRaw: 100, practiceMax: 100 } },
          stageScores: { cp1Theory: null, cp1Practice: null, cp1Competency: null, cp2Theory: null, cp2Practice: null, cp2Competency: null, finalProduct: null, finalCompetency: null },
        },
      ],
      scrapedAt: "2026-12-15T10:00:00Z",
    });
    const qBeforeM07 = queueCalls;
    const m07 = await lookupPreviousSessionUnsubmittedBtvn({ classId: m07Class, sessionNumber: 2 });
    assert.equal(m07.source, "REPORT_CARD_SNAPSHOT", "M07: Snapshot mới hơn phải thắng cache bảng điểm cũ");
    assert.deepEqual(m07.doneStudentIds, ["S1"]);
    assert.deepEqual(m07.unsubmittedStudentIds, []);
    assert.equal(queueCalls, qBeforeM07);
    assert.equal(m07.part2Text.includes("đúng hạn"), false, "Không được tự bịa 'đúng hạn'");
    assert.equal(m07.part2Text.includes("*"), false, "Không được chứa dấu '*' Markdown thô");
    console.log("  -> [PASS] M01–M07 + different-ID guard + tone-strict ID-less fallback.");

    // =========================================================================
    // 5. [Z-name, Z-empty] Name disambiguation & identical full name quarantine
    // =========================================================================
    console.log("\n[5] Kiểm tra Z-name, Z-empty, phân tách REDO vs NOT_SUBMITTED...");
    const disamb = disambiguateZaloNames(["Nguyễn Minh An", "Lê Minh An", "Trần Bảo Khang"]);
    assert.deepEqual(
      disamb.map((d) => d.displayName),
      ["Nguyễn Minh An", "Lê Minh An", "Bảo Khang"]
    );

    const zEmpty = buildBtvnPart2([]);
    assert.ok(zEmpty.includes("Cả lớp đã nộp đầy đủ bài tập về nhà buổi trước, rất đáng khen ngợi!"));
    assert.equal(zEmpty.includes("đúng hạn"), false);
    assert.equal(zEmpty.includes("*"), false);

    const zConfirmedOnTime = buildBtvnPart2({ unsubmittedNames: [], redoNames: [], hasConfirmedDeadlineTiming: true });
    assert.ok(zConfirmedOnTime.includes("đúng hạn"));
    assert.equal(zConfirmedOnTime.includes("*"), false);

    const zSeparated = buildBtvnPart2({
      unsubmittedNames: ["Nguyễn Minh An", "Lê Minh An"],
      redoNames: ["Phạm Gia Huy"],
    });
    assert.ok(zSeparated.includes("Những bạn chưa nộp bài: Nguyễn Minh An, Lê Minh An"));
    assert.ok(zSeparated.includes("Những bạn cần bổ sung/hoàn thiện lại bài: Gia Huy"));
    assert.equal(zSeparated.includes("*"), false);

    // Duplicate identical full names in class -> moved to needsReviewStudents, NEVER expose studentId on Zalo!
    const dupNameClass = "VT-C4K-JSA_DUPNAME";
    studentRepo.upsert({ studentId: "STU_SECRET_01", classId: dupNameClass, fullName: "Nguyễn Minh An", isActive: 1 });
    studentRepo.upsert({ studentId: "STU_SECRET_02", classId: dupNameClass, fullName: "Nguyễn Minh An", isActive: 1 });
    studentRepo.upsert({ studentId: "STU_OK_03", classId: dupNameClass, fullName: "Trần Bảo Khang", isActive: 1 });
    scoreMatrixRepo.save(dupNameClass, {
      success: true,
      columns: cols1,
      rows: [
        mkRow("NOT_SUBMITTED", { studentId: "STU_SECRET_01", fullName: "Nguyễn Minh An" }),
        mkRow("GRADED", { studentId: "STU_SECRET_02", fullName: "Nguyễn Minh An" }),
        mkRow("NOT_SUBMITTED", { studentId: "STU_OK_03", fullName: "Trần Bảo Khang" }),
      ],
      scrapedAt: "2026-12-15T10:00:00Z",
    });
    const dupNameRes = await lookupPreviousSessionUnsubmittedBtvn({
      classId: dupNameClass,
      sessionNumber: 2,
      cacheOnly: true,
    });
    assert.deepEqual(dupNameRes.unsubmittedStudentIds, ["STU_OK_03"]);
    assert.equal(dupNameRes.needsReviewStudents.some((s) => s.studentId === "STU_SECRET_01" && s.reason === "DUPLICATE_FULL_NAME_IN_CLASS"), true);
    assert.equal(dupNameRes.part2Text.includes("STU_SECRET_01"), false, "CẤM công khai studentId trên Zalo");
    assert.equal(dupNameRes.part2Text.includes("Minh An"), false);
    assert.ok(dupNameRes.part2Text.includes("Bảo Khang"));
    console.log("  -> [PASS] Z-name, Z-empty, duplicate-full-name protection.");

    // =========================================================================
    // 6. [I01–I03, Q23] Safe BTVN Image OCR Route & Parser
    // =========================================================================
    console.log("\n[6] Kiểm tra I01–I03 & Q23 (zalo-btvn-image route + OCR validation)...");
    const origGetGenModelProto = GoogleGenerativeAI.prototype.getGenerativeModel;
    let mockOcrResponse = "{}";
    (GoogleGenerativeAI.prototype as any).getGenerativeModel = () => ({
      generateContent: async () => ({
        response: { text: () => mockOcrResponse },
      }),
    });

    try {
      // I01: empty JSON '{}' -> HTTP 422, previewOnly=true, part2Text="", NEVER "100%"
      mockOcrResponse = "{}";
      const i01Res = await zaloBtvnImagePOST(
        new Request("http://127.0.0.1:3000/api/session-comments/zalo-btvn-image", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({ imageBase64: "data:image/png;base64,iVBORw0KGgo=", mimeType: "image/png" }),
        })
      );
      assert.equal(i01Res.status, 422);
      const i01Json = await i01Res.json();
      assert.equal(i01Json.success, false);
      assert.equal(i01Json.data.previewOnly, true);
      assert.equal(i01Json.data.part2Text, "");
      assert.equal(/100%|hoàn thành/i.test(i01Json.data.part2Text), false);

      // I02: {"totalStudentsInImage":2,"unsubmittedStudents":[]} -> previewOnly=true, NEVER outputs "100% hoàn thành"!
      mockOcrResponse = JSON.stringify({ totalStudentsInImage: 2, unsubmittedStudents: [] });
      const i02Res = await zaloBtvnImagePOST(
        new Request("http://127.0.0.1:3000/api/session-comments/zalo-btvn-image", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({
            imageBase64: "data:image/png;base64,iVBORw0KGgo=",
            mimeType: "image/png",
            expectedActiveStudents: 10,
          }),
        })
      );
      assert.equal(i02Res.status, 200);
      const i02Json = await i02Res.json();
      assert.equal(i02Json.success, true);
      assert.equal(i02Json.data.previewOnly, true);
      assert.equal(i02Json.data.canClaimAllSubmitted, false);
      assert.equal(i02Json.data.totalStudentsInImage, 2);
      assert.equal(i02Json.data.part2Text, "", "I02: Ảnh OCR chưa xác minh đủ sĩ số không được xuất câu khen 100%");
      assert.ok(String(i02Json.data.warning || "").includes("2/10"));

      // I03 / Q23: Valid preview with unsubmitted + redo separated & zero '*'
      mockOcrResponse = JSON.stringify({
        totalStudentsInImage: 6,
        unsubmittedStudents: ["Nguyễn Minh An"],
        redoStudents: ["Trần Gia Bảo"],
        isTableComplete: false,
        hasTruncationOrCutOff: true,
      });
      const i03Res = await zaloBtvnImagePOST(
        new Request("http://127.0.0.1:3000/api/session-comments/zalo-btvn-image", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({ imageBase64: "data:image/png;base64,iVBORw0KGgo=", mimeType: "image/png" }),
        })
      );
      assert.equal(i03Res.status, 200);
      const i03Json = await i03Res.json();
      assert.equal(i03Json.data.previewOnly, true);
      assert.deepEqual(i03Json.data.unsubmittedRawNames, ["Nguyễn Minh An"]);
      assert.deepEqual(i03Json.data.redoRawNames, ["Trần Gia Bảo"]);
      assert.ok(i03Json.data.part2Text.includes("Những bạn chưa nộp bài: Minh An"));
      assert.ok(i03Json.data.part2Text.includes("Những bạn cần bổ sung/hoàn thiện lại bài: Gia Bảo"));
      assert.equal(i03Json.data.part2Text.includes("*"), false);
      assert.ok(String(i03Json.data.warning || "").includes("bị cắt"));

      // Direct parser check on fenced invalid JSON
      const badJson = parseBtvnImageOcrResponse("```json\nnot-json\n```");
      assert.equal(badJson.valid, false);
      assert.equal(badJson.part2Text, "");
    } finally {
      GoogleGenerativeAI.prototype.getGenerativeModel = origGetGenModelProto;
    }
    console.log("  -> [PASS] I01–I03 & Q23 OCR route validation.");

    // =========================================================================
    // 7. [T01–T15, Q09, Q14–Q16, Q30] Zalo Broadcast Engine & Truthful Templates
    // =========================================================================
    console.log("\n[7] Kiểm tra T01–T15, Q09, Q14–Q16, Q30 (zalo-summary.ts)...");
    const coding = "VT-C4K-JSA15";
    const bot = "VT-C4K-SEMIA06";
    const pupil = (name: string, status = "PRESENT") => ({
      studentId: name,
      fullName: name,
      attendanceStatus: status,
      isActive: true,
    });

    // T01: Empty roster -> neutral attendance (NO invented praise, NO generic Part 1 feedback line per v3.9.43), +7d marked (dự kiến)
    const t01 = buildAutoZaloBroadcastText({
      classCode: coding,
      sessionNumber: 2,
      sessionDate: "16/12/2026",
      students: [],
      sessions: [],
      includeGeneralUpdate: false,
    });
    assert.equal(t01.includes("Các con nhớ bài tốt"), false, "T01: Cấm bịa lời khen khi lớp trống");
    assert.equal(t01.includes("ổn định đầu giờ tốt"), false, "T01: Cấm bịa 'ổn định đầu giờ tốt' khi chưa có sĩ số");
    assert.ok(t01.includes("chưa có dữ liệu điểm danh."));
    assert.equal(
      t01.includes("Lớp đã hoàn thành nội dung buổi học theo kế hoạch."),
      false,
      "T01 (v3.9.43): Bỏ câu nhận xét chung mặc định ở Đoạn 1 cho mọi lớp"
    );
    assert.equal(t01.includes("Các con tham gia học tập tích cực"), false);
    assert.ok(t01.includes("Thứ Tư, ngày 23/12/2026 (dự kiến)"));

    // T02: Robotics attendance with UNKNOWN -> NEVER counts UNKNOWN as present!
    const t02 = buildAutoZaloBroadcastText({
      classCode: bot,
      sessionNumber: 2,
      sessionDate: "16/12/2026",
      students: [pupil("An", "PRESENT"), pupil("Binh", "UNKNOWN")],
      sessions: [],
      includeGeneralUpdate: false,
    });
    assert.equal(t02.includes("Hiện diện: 02"), false, "T02: Tuyệt đối không đếm UNKNOWN thành hiện diện 02");
    assert.ok(t02.includes("01/02"), "T02: Phải hiển thị đúng 01/02 đã điểm danh hiện diện");
    assert.ok(t02.includes("chờ xác nhận điểm danh"));
    assert.equal(t02.includes("nghiêm túc, tích cực trao đổi"), false, "T02: Không bịa lời khen khi chưa có thẻ/ghi chú");

    // T06: Session 1 custom replacement homework replaces Denise 10+2
    const t06 = buildAutoZaloBroadcastText({
      classCode: coding,
      sessionNumber: 1,
      sessionDate: "16/12/2026",
      students: [],
      sessions: [],
      currentHomeworkBrief: "Chỉ đọc bài 2.",
    });
    assert.equal(t06.includes("10 câu hỏi trắc nghiệm"), false, "T06: 'Chỉ đọc bài 2.' phải thay thế mẫu Denise 10+2");
    assert.equal(t06.includes("2 bài thực hành"), false);
    assert.ok(t06.includes("+ Chỉ đọc bài 2."));

    // Regular syllabus note on B2 still keeps Denise 10+2 unless replaceDefaultHomework=true
    const regularHw = buildAutoZaloBroadcastText({
      classCode: coding,
      sessionNumber: 2,
      sessionDate: "16/12/2026",
      currentHomeworkBrief: "Ôn lại biến và vòng lặp.",
    });
    assert.ok(regularHw.includes("+ 10 câu hỏi trắc nghiệm."));
    assert.ok(regularHw.includes("+ Ôn lại biến và vòng lặp."));
    const forcedReplaceHw = buildAutoZaloBroadcastText({
      classCode: coding,
      sessionNumber: 2,
      sessionDate: "16/12/2026",
      currentHomeworkBrief: "Ôn lại biến và vòng lặp.",
      replaceDefaultHomework: true,
    });
    assert.equal(forcedReplaceHw.includes("10 câu hỏi trắc nghiệm"), false);
    assert.ok(forcedReplaceHw.includes("+ Ôn lại biến và vòng lặp."));

    // T07: Coding B12 default SPCK ON with honest milestone phrasing (NO 50%-60% / %)
    const t07 = buildAutoZaloBroadcastText({
      classCode: coding,
      sessionNumber: 12,
      sessionDate: "16/12/2026",
    });
    assert.ok(t07.includes("🚀 TIẾN ĐỘ SẢN PHẨM CUỐI KHÓA (SPCK):"));
    assert.equal(/\d+\s*%/.test(t07), false, "T07: Cấm tự bịa con số phần trăm SPCK");

    // Robotics B12 default SPCK OFF
    const robB12 = buildAutoZaloBroadcastText({
      classCode: bot,
      sessionNumber: 12,
      sessionDate: "16/12/2026",
    });
    assert.equal(robB12.includes("🚀 TIẾN ĐỘ SẢN PHẨM CUỐI KHÓA (SPCK):"), false, "Robotics B12 mặc định tắt SPCK");

    // T08: Coding B14 hides BUỔI 15, hides Denise 10+2 & deadline, no 100%, warm graduation thank-you
    const t08 = buildAutoZaloBroadcastText({
      classCode: coding,
      sessionNumber: 14,
      sessionDate: "16/12/2026",
    });
    assert.equal(t08.includes("BUỔI 15"), false, "T08: B14 không được sinh Buổi 15");
    assert.equal(t08.includes("NỘI DUNG BUỔI HỌC KẾ TIẾP"), false);
    assert.equal(t08.includes("10 câu hỏi trắc nghiệm"), false, "T08: B14 không giao Denise mới");
    assert.equal(t08.includes("Hạn nộp"), false);
    assert.equal(t08.includes("100%"), false, "T08: B14 không tự khẳng định 100%");
    assert.ok(t08.includes("cảm ơn Quý Phụ huynh"));

    // T09: Robotics B14 hides BUỔI 15, hides default BTVN, no 100%, warm thank-you
    const t09 = buildAutoZaloBroadcastText({
      classCode: bot,
      sessionNumber: 14,
      sessionDate: "16/12/2026",
    });
    assert.equal(t09.includes("BUỔI 15"), false, "T09: Robotics B14 không được sinh Buổi 15");
    assert.equal(t09.includes("Bài 15"), false);
    assert.equal(t09.includes("BÀI TẬP VỀ NHÀ"), false);
    assert.equal(t09.includes("100%"), false);
    assert.ok(t09.includes("cảm ơn Quý Phụ huynh"));

    // T10: No conflicting deadline line when customHomeworkBrief states its own date
    const t10 = buildAutoZaloBroadcastText({
      classCode: coding,
      sessionNumber: 3,
      sessionDate: "16/12/2026",
      sessions: [{ sessionNumber: 4, date: "30/12/2026" }],
      currentHomeworkBrief: "Nộp trước 20/12/2026.",
    });
    assert.ok(t10.includes("+ Nộp trước 20/12/2026."));
    assert.equal(t10.includes("⏰ Hạn nộp: Thứ Tư, ngày 30/12/2026"), false, "T10: Không in hạn nộp 30/12 mâu thuẫn với 20/12");
    assert.ok(t10.includes("Thời gian: Thứ Tư, ngày 30/12/2026"));
    assert.equal(t10.includes("30/12/2026 (dự kiến)"), false, "Ngày xác nhận không gắn (dự kiến)");

    // T11: Invalid calendar date 31/02/2027 MUST return null and NEVER roll over to 03/03/2027
    assert.equal(addDaysToDdMmYyyyDetailed("31/02/2027", 0), null, "T11: 31/02/2027 phải trả null");
    assert.equal(addDaysToDdMmYyyyDetailed("29/02/2026", 0), null);
    assert.notEqual(addDaysToDdMmYyyyDetailed("29/02/2028", 0), null);
    const t11 = buildAutoZaloBroadcastText({
      classCode: coding,
      sessionNumber: 3,
      sessionDate: "16/12/2026",
      sessions: [{ sessionNumber: 4, date: "31/02/2027" }],
    });
    assert.equal(t11.includes("03/03/2027"), false, "T11: Không được tự nhảy sang 03/03/2027");
    assert.equal(t11.includes("31/02/2027"), false, "T11: Không được in ngày không tồn tại 31/02/2027");
    assert.ok(t11.includes("chưa xác nhận ngày cụ thể"));

    // Q09 / Q15: nextSessionTimeSlot & isNextSessionCancelledOrPostponed
    const withSlot = buildAutoZaloBroadcastText({
      classCode: coding,
      sessionNumber: 3,
      sessionDate: "16/12/2026",
      sessions: [{ sessionNumber: 4, scheduledDate: "23/12/2026", startTime: "18:00", endTime: "20:00" }],
    });
    assert.ok(withSlot.includes("Thời gian: 18:00 - 20:00, Thứ Tư, ngày 23/12/2026"));

    const postponed = buildAutoZaloBroadcastText({
      classCode: coding,
      sessionNumber: 3,
      sessionDate: "16/12/2026",
      isNextSessionCancelledOrPostponed: true,
    });
    assert.ok(postponed.includes("tạm hoãn"));

    // T12: Safe Markdown cleaner & preserving *.sb3, *.py, a * b, x ** 2, __init__, getElementById, case-sensitive URL
    const t12 = buildAutoZaloBroadcastText({
      classCode: coding,
      sessionNumber: 3,
      sessionDate: "16/12/2026",
      currentKeyKnowledge: [
        "*.sb3",
        "*.py",
        "a * b",
        "x ** 2",
        "__init__",
        "https://example.org/a*b?x=Y",
      ],
      currentTopic: "Buổi 3 – getElementById",
    });
    assert.ok(t12.includes("BÀI 3: getElementById"), "T12: Giữ nguyên hoa thường getElementById và bỏ trùng 'BUỔI 3 –'");
    assert.ok(t12.includes("- *.sb3"), "T12: Không được cắt dấu '*' khỏi *.sb3");
    assert.ok(t12.includes("- *.py"), "T12: Không được cắt dấu '*' khỏi *.py");
    assert.ok(t12.includes("- a * b"));
    assert.ok(t12.includes("- x ** 2"));
    assert.ok(t12.includes("- __init__"));
    assert.ok(t12.includes("- https://example.org/a*b?x=Y"));
    assert.ok(t12.includes("kiến thức trọng tâm: *.sb3"), "T12: buildCourseKeyNotes không được cắt '*' khỏi *.sb3");

    assert.equal(
      sanitizeZaloPlainText("Nhấn **quan trọng**, *Minh An*, __lưu ý__, giữ *.py, *.sb3, a * b, x ** 2, __init__, https://example.org/a*b?x=Y"),
      "Nhấn quan trọng, Minh An, lưu ý, giữ *.py, *.sb3, a * b, x ** 2, __init__, https://example.org/a*b?x=Y"
    );

    // T13: Robotics *.py preserved + Part 3 truthful (no false "được gửi kèm ngay bên dưới") + studyMaterialsUrl injection
    const t13 = buildAutoZaloBroadcastText({
      classCode: bot,
      sessionNumber: 3,
      sessionDate: "16/12/2026",
      currentHomeworkBrief: "*.py",
      includePart3MediaReminder: true,
    });
    assert.ok(t13.includes("\n*.py\n"), "T13: Robotics homework không được cắt '*' khỏi *.py");
    assert.equal(t13.includes("được gửi kèm ngay bên dưới"), false, "T13: Không được khẳng định đã gửi kèm khi chỉ nhắc");
    assert.equal(t13.includes("được đính kèm"), false);

    const studyUrl = "https://drive.google.com/drive/folders/MindX_JSA_2026";
    const t13WithLink = buildAutoZaloBroadcastText({
      classCode: coding,
      sessionNumber: 3,
      sessionDate: "16/12/2026",
      includePart3MediaReminder: true,
      syllabusList: [
        {
          courseCode: "JSA",
          studyMaterialsUrl: studyUrl,
          studyMaterialsLabel: "Kho học liệu JSA",
          sessions: [{ sessionNumber: 3, topic: "DOM & Events" }],
        },
      ],
    });
    assert.ok(t13WithLink.includes(`- Kho học liệu JSA: ${studyUrl}`));
    assert.equal(doesZaloTextContainExactUrl(t13WithLink, studyUrl), true);

    // Q16 / Q30: Exact URL boundary matching (NOT .includes() substring!)
    assert.equal(doesZaloTextContainExactUrl(`Link: ${studyUrl}.`, studyUrl), true);
    assert.equal(doesZaloTextContainExactUrl(`Link: ${studyUrl}_EXTRA`, studyUrl), false);
    assert.equal(doesZaloTextContainExactUrl(`Link: ${studyUrl}?tab=2`, studyUrl), false);
    assert.equal(doesZaloTextContainExactUrl(`Link: ${studyUrl.toLowerCase()}`, studyUrl), false);
    assert.equal(doesZaloTextContainExactUrl("Link: javascript:alert(1)", "javascript:alert(1)"), false);

    // T14 & T15: Coding B10 default ON & manual toggle respected
    const t14Default = buildAutoZaloBroadcastText({ classCode: coding, sessionNumber: 10, sessionDate: "16/12/2026" });
    assert.ok(t14Default.includes("🚀 TIẾN ĐỘ SẢN PHẨM CUỐI KHÓA (SPCK):"), "T14: Coding B10 mặc định bật SPCK");
    assert.equal(/\d+\s*%/.test(t14Default), false);

    const t15Off = buildAutoZaloBroadcastText({
      classCode: coding,
      sessionNumber: 12,
      sessionDate: "16/12/2026",
      includeSpckProgress: false,
    });
    assert.equal(t15Off.includes("🚀 TIẾN ĐỘ SẢN PHẨM CUỐI KHÓA (SPCK):"), false, "T15: Tắt thủ công phải ẩn SPCK");

    // Q14: buildGeneralClassUpdateSection NEVER names students with issues & never invents praise when empty
    const genEmpty = buildGeneralClassUpdateSection([], 6);
    assert.equal(genEmpty.includes("Đa số các con nắm bắt tốt"), false);
    assert.equal(genEmpty.includes("tiến bộ rõ rệt"), false);
    assert.ok(genEmpty.includes("hoàn thành nội dung học tập buổi 6 theo kế hoạch"));

    const genIssues = buildGeneralClassUpdateSection(
      [
        { fullName: "Nguyễn Thành Phong", isActive: true, attendanceStatus: "PRESENT", quickTags: ["🐢 Tiếp thu chậm"] },
        { fullName: "Lê Hoàng Bách", isActive: true, attendanceStatus: "PRESENT", quickTags: ["⚡ Hay mất tập trung"] },
        { fullName: "Trần Gia Bảo", isActive: true, attendanceStatus: "PRESENT", quickTags: ["🌟 Tiếp thu nhanh & Sáng tạo"] },
      ],
      6
    );
    assert.equal(genIssues.includes("Thành Phong"), false, "Q14: Cấm nêu tên học sinh có khuyết điểm trong Tình hình chung");
    assert.equal(genIssues.includes("Hoàng Bách"), false, "Q14: Cấm nêu tên học sinh mất tập trung trong Tình hình chung");
    assert.equal(genIssues.includes("giáo viên đã kịp thời nhắc nhở"), false);
    assert.ok(genIssues.includes("Gia Bảo"), "Q14: Ghi nhận bạn có thẻ tích cực thật");
    assert.equal(genIssues.includes("*"), false);
    console.log("  -> [PASS] T01–T15, Q09, Q14–Q16, Q30.");

    // =========================================================================
    // 8. [Config + 2-Tab 409 Conflict] studyMaterialsUrl & studyMaterialsLabel
    // =========================================================================
    console.log("\n[8] Kiểm tra lưu cấu hình studyMaterialsUrl/Label & khóa xung đột 2 tab (409)...");
    const seedCourse = {
      courseCode: "JSA",
      courseName: "JavaScript Advanced",
      description: "Web JS",
      checkpointSessions: [5, 9],
      sessions: [
        { sessionNumber: 1, topic: "Intro", keyKnowledge: ["DOM"], homeworkBrief: "Bài 1" },
      ],
    };
    saveCoursesSyllabus([seedCourse]);

    // GET initial snapshot (Tab A & Tab B both load rev1)
    const get1 = await configGET(
      new Request("http://127.0.0.1:3000/api/config", { headers: { host: "127.0.0.1:3000" } })
    );
    assert.equal(get1.status, 200);
    const get1Json = await get1.json();
    const rev1 = get1Json.revisions.courses;
    assert.ok(typeof rev1 === "string" && rev1.length > 0);

    // Reject invalid URL scheme (javascript: / ftp: / plain text) -> HTTP 400
    for (const badUrl of ["javascript:alert(1)", "ftp://example.com/file", "not-a-valid-url", "https://bad url.com/a"]) {
      const badRes = await configPOST(
        new Request("http://127.0.0.1:3000/api/config", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({
            section: "courses",
            expectedRevision: rev1,
            courses: [{ ...seedCourse, studyMaterialsUrl: badUrl }],
          }),
        })
      );
      assert.equal(badRes.status, 400, `URL không hợp lệ '${badUrl}' phải bị từ chối HTTP 400`);
    }

    // Tab B saves valid studyMaterialsUrl & studyMaterialsLabel -> HTTP 200 (rev2)
    const tabBRes = await configPOST(
      new Request("http://127.0.0.1:3000/api/config", {
        method: "POST",
        headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
        body: JSON.stringify({
          section: "courses",
          expectedRevision: rev1,
          courses: [
            {
              ...seedCourse,
              studyMaterialsUrl: studyUrl,
              studyMaterialsLabel: "Drive Học Liệu JSA",
            },
          ],
        }),
      })
    );
    assert.equal(tabBRes.status, 200);
    const tabBJson = await tabBRes.json();
    assert.equal(tabBJson.courses[0].studyMaterialsUrl, studyUrl);
    assert.equal(tabBJson.courses[0].studyMaterialsLabel, "Drive Học Liệu JSA");

    // Tab A (stale expectedRevision rev1) -> HTTP 409 Conflict!
    const tabAStaleTokenRes = await configPOST(
      new Request("http://127.0.0.1:3000/api/config", {
        method: "POST",
        headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
        body: JSON.stringify({
          section: "courses",
          expectedRevision: rev1,
          courses: [{ ...seedCourse, description: "Tab A edit" }],
        }),
      })
    );
    assert.equal(tabAStaleTokenRes.status, 409, "Tab A với expectedRevision cũ phải bị chặn HTTP 409");

    // Tab A WITHOUT expectedRevision (relying on snapshot diff!) attempting to revert studyMaterialsUrl -> HTTP 409!
    const tabASnapshotDiffUrlRes = await configPOST(
      new Request("http://127.0.0.1:3000/api/config", {
        method: "POST",
        headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
        body: JSON.stringify({
          section: "courses",
          courses: [{ ...seedCourse, description: "Tab A overwrite without URL" }],
        }),
      })
    );
    assert.equal(
      tabASnapshotDiffUrlRes.status,
      409,
      "2-tab snapshot diff phải chặn HTTP 409 khi Tab A vô tình xóa mất studyMaterialsUrl của Tab B"
    );

    // Tab A WITHOUT expectedRevision preserving URL but reverting studyMaterialsLabel -> HTTP 409!
    const tabASnapshotDiffLabelRes = await configPOST(
      new Request("http://127.0.0.1:3000/api/config", {
        method: "POST",
        headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
        body: JSON.stringify({
          section: "courses",
          courses: [{ ...seedCourse, studyMaterialsUrl: studyUrl, description: "Tab A overwrite label" }],
        }),
      })
    );
    assert.equal(
      tabASnapshotDiffLabelRes.status,
      409,
      "2-tab snapshot diff phải chặn HTTP 409 khi Tab A vô tình xóa mất studyMaterialsLabel của Tab B"
    );

    // Confirm persisted config still retains Tab B's studyMaterialsUrl & studyMaterialsLabel intact!
    const finalStored = getCoursesSyllabus();
    assert.equal(finalStored[0].studyMaterialsUrl, studyUrl);
    assert.equal(finalStored[0].studyMaterialsLabel, "Drive Học Liệu JSA");
    console.log("  -> [PASS] Study materials config validation + 2-tab 409 Conflict guard.");

    // =========================================================================
    // 9. API Route Export Hygiene (0 non-route exports in owned API route files)
    // =========================================================================
    console.log("\n[9] Kiểm tra 0 non-route exports trong 3 API route thuộc phạm vi...");
    const allowedRouteExports = new Set([
      "GET",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
      "HEAD",
      "OPTIONS",
      "dynamic",
      "runtime",
      "maxDuration",
      "revalidate",
    ]);
    for (const relPath of [
      "src/app/api/session-comments/btvn-from-lms/route.ts",
      "src/app/api/session-comments/zalo-btvn-image/route.ts",
      "src/app/api/config/route.ts",
    ]) {
      const mod = await import(`../${relPath.replace(/\.ts$/, "")}`);
      for (const expKey of Object.keys(mod)) {
        assert.equal(
          allowedRouteExports.has(expKey),
          true,
          `API route ${relPath} không được export non-route symbol '${expKey}'`
        );
      }
    }
    console.log("  -> [PASS] 3/3 API routes có 0 non-route export.");

    // =========================================================================
    // 10. [P1 #4] Strict Syllabus Matching + LEGO Guard Against Live-Shaped `ROB` & `SB`
    // =========================================================================
    console.log("\n[10] Kiểm tra P1 #4 LEGO Guard & gỡ fallback .includes() trước ROB [4,8] + SB...");
    {
      const { doesClassCodeMatchCourseCode } = await import("../src/lib/db/json-config");
      const { ClassSyncer } = await import("../src/lib/playwright/sync-class");

      const liveShapedSyllabus = [
        {
          courseCode: "ROB",
          courseName: "Robotics VEX Generic",
          description: "VEX/IoT",
          checkpointSessions: [4, 8],
          studyMaterialsUrl: "https://drive.google.com/drive/folders/VEX-ROB-ONLY-URL",
          studyMaterialsLabel: "Học liệu VEX ROB",
          sessions: [
            { sessionNumber: 1, topic: "BÀI 1: VEX ROBOTICS CƠ BẢN", keyKnowledge: ["VEX Motor"], homeworkBrief: "" },
            { sessionNumber: 4, topic: "BÀI 4: CHECKPOINT 1 VEX", keyKnowledge: ["VEX CP1"], homeworkBrief: "" },
            { sessionNumber: 5, topic: "BÀI 5: VEX CẢM BIẾN", keyKnowledge: ["VEX Sensor"], homeworkBrief: "" },
          ],
        },
        {
          courseCode: "SB",
          courseName: "Scratch Basic",
          description: "2-letter course code",
          checkpointSessions: [5, 9],
          studyMaterialsUrl: "https://drive.google.com/drive/folders/SB-ONLY-URL",
          sessions: [
            { sessionNumber: 1, topic: "BÀI 1: MIỄN DỊCH THẦN KỲ", keyKnowledge: ["Scratch"], homeworkBrief: "" },
          ],
        },
      ];
      saveCoursesSyllabus(liveShapedSyllabus);

      const legoCodes = ["VT-C4K-ROB4B01", "VT-KIND-ROB01", "VT-ROB-LEGO01"];
      for (const legoCode of legoCodes) {
        assert.equal(
          doesClassCodeMatchCourseCode(legoCode, "ROB"),
          false,
          `P1 #4: LEGO class '${legoCode}' MUST NOT match generic VEX 'ROB'`
        );

        const zaloB4 = buildAutoZaloBroadcastText({
          classCode: legoCode,
          sessionNumber: 4,
          sessionDate: "04/12/2026",
          sessions: [{ sessionNumber: 4, topic: "Lắp ráp mô hình buổi 4", date: "04/12/2026" }],
          students: [{ studentId: "L1", fullName: "Nguyễn Minh Khôi", isActive: true, attendanceStatus: "PRESENT" }],
          syllabusList: liveShapedSyllabus,
          includePart3MediaReminder: true,
        });
        assert.equal(
          zaloB4.includes("🎯 ĐÁNH GIÁ QUÁ TRÌNH & TỔNG KẾT CHECKPOINT"),
          false,
          `P1 #4: LEGO '${legoCode}' Buổi 4 MUST NOT have Checkpoint block (must not hijack ROB [4,8])`
        );
        assert.equal(
          zaloB4.includes("VEX-ROB-ONLY-URL"),
          false,
          `P1 #4: LEGO '${legoCode}' MUST NOT inherit VEX ROB studyMaterialsUrl`
        );
        assert.equal(
          zaloB4.includes("CHECKPOINT 1 VEX"),
          false,
          `P1 #4: LEGO '${legoCode}' MUST NOT inherit VEX ROB topic`
        );

        const zaloB5 = buildAutoZaloBroadcastText({
          classCode: legoCode,
          sessionNumber: 5,
          sessionDate: "11/12/2026",
          sessions: [{ sessionNumber: 5, topic: "Checkpoint 1 LEGO", date: "11/12/2026" }],
          students: [{ studentId: "L1", fullName: "Nguyễn Minh Khôi", isActive: true, attendanceStatus: "PRESENT" }],
          syllabusList: liveShapedSyllabus,
          includePart3MediaReminder: true,
        });
        assert.equal(
          zaloB5.includes("🎯 ĐÁNH GIÁ QUÁ TRÌNH & TỔNG KẾT CHECKPOINT 1:"),
          true,
          `P1 #4: LEGO '${legoCode}' Buổi 5 MUST have Checkpoint 1 block`
        );
        assert.equal(
          zaloB5.includes("VEX-ROB-ONLY-URL"),
          false,
          `P1 #4: LEGO '${legoCode}' Buổi 5 MUST NOT inherit VEX ROB studyMaterialsUrl`
        );

        const builtSessions = ClassSyncer.buildSessionsFromGetClassById(
          { slots: [{ index: 0, date: "2026-12-01T10:00:00.000Z" }] },
          legoCode,
          legoCode
        );
        assert.equal(
          builtSessions.sessions[0]?.topic?.includes("VEX ROBOTICS CƠ BẢN"),
          false,
          `P1 #4: sync-class for LEGO '${legoCode}' MUST NOT inherit VEX ROB topic`
        );
      }

      // Unmatched class containing 2-letter "SB" substring must NOT hijack SB syllabus!
      assert.equal(
        doesClassCodeMatchCourseCode("VT-C4K-NEWJSB01", "SB"),
        false,
        "P1 #4: VT-C4K-NEWJSB01 MUST NOT match 2-letter courseCode SB"
      );
      const zaloNewJsb = buildAutoZaloBroadcastText({
        classCode: "VT-C4K-NEWJSB01",
        sessionNumber: 1,
        sessionDate: "01/12/2026",
        sessions: [{ sessionNumber: 1, topic: "Buổi 1", date: "01/12/2026" }],
        students: [{ studentId: "N1", fullName: "Lê Bảo An", isActive: true, attendanceStatus: "PRESENT" }],
        syllabusList: liveShapedSyllabus,
        includePart3MediaReminder: true,
      });
      assert.equal(
        zaloNewJsb.includes("MIỄN DỊCH THẦN KỲ"),
        false,
        "P1 #4: VT-C4K-NEWJSB01 MUST NOT hijack SB topic"
      );
      assert.equal(
        zaloNewJsb.includes("SB-ONLY-URL"),
        false,
        "P1 #4: VT-C4K-NEWJSB01 MUST NOT inherit SB studyMaterialsUrl"
      );
      const syncedNewJsb = ClassSyncer.buildSessionsFromGetClassById(
        { slots: [{ index: 0, date: "2026-12-01T10:00:00.000Z" }] },
        "VT-C4K-NEWJSB01",
        "VT-C4K-NEWJSB01"
      );
      assert.equal(
        syncedNewJsb.sessions[0]?.topic?.includes("MIỄN DỊCH THẦN KỲ"),
        false,
        "P1 #4: sync-class for VT-C4K-NEWJSB01 MUST NOT hijack SB topic"
      );

      // Control: non-LEGO Robotics class VT-ROB-ARMI-V389 STILL matches generic ROB [4, 8]!
      assert.equal(doesClassCodeMatchCourseCode("VT-ROB-ARMI-V389", "ROB"), true);
      const zaloVexB4 = buildAutoZaloBroadcastText({
        classCode: "VT-ROB-ARMI-V389",
        sessionNumber: 4,
        sessionDate: "04/12/2026",
        sessions: [{ sessionNumber: 4, topic: "Checkpoint 1 VEX", date: "04/12/2026" }],
        students: [{ studentId: "V1", fullName: "Phạm Gia Huy", isActive: true, attendanceStatus: "PRESENT" }],
        syllabusList: liveShapedSyllabus,
      });
      assert.equal(
        zaloVexB4.includes("🎯 ĐÁNH GIÁ QUÁ TRÌNH & TỔNG KẾT CHECKPOINT 1:"),
        true,
        "Control: non-LEGO VT-ROB-ARMI-V389 MUST still have Checkpoint 1 on Buổi 4"
      );
    }
    console.log("  -> [PASS] P1 #4 strict syllabus matcher + LEGO guard.");

    // =========================================================================
    // 11. [P2 #5] GraphQL API ScoreScraper Quiz-Only / 0-Practice-Task Columns (D04 Parity)
    // =========================================================================
    console.log("\n[11] Kiểm tra P2 #5 scrape-scores API Quiz-only (0 practice) -> EMPTY_CELL -> NEEDS_REVIEW...");
    {
      (ScoreScraper as any).scrapeClassScores = origScrapeClassScores;
      const { setLmsHttpTransportForTest } = await import("../src/lib/lms/lms-http-client");
      const { saveLmsClassIdMapping } = await import("../src/lib/db/json-config");

      const quizCls = "VT-C4K-QUIZONLY01";
      const quizLmsClassId = "67a111111111111111111199";
      saveLmsClassIdMapping(quizCls, quizLmsClassId);
      studentRepo.upsert({
        studentId: "Q_STU_1",
        classId: quizCls,
        fullName: "Nguyễn Minh Anh",
        isActive: 1,
        lmsStudentId: "Q_STU_1",
      });
      studentRepo.upsert({
        studentId: "Q_STU_2",
        classId: quizCls,
        fullName: "Trần Quốc Bảo",
        isActive: 1,
        lmsStudentId: "Q_STU_2",
      });

      const fakeJwtHeader = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
      const fakeJwtPayload = Buffer.from(
        JSON.stringify({
          sub: "teacher_quiz",
          email: process.env.LMS_USERNAME,
          exp: Math.floor(Date.now() / 1000) + 7200,
        })
      ).toString("base64url");
      const fakeToken = `${fakeJwtHeader}.${fakeJwtPayload}.sig`;
      fs.writeFileSync(
        path.join(tempTokenDir, "lms_token_teacher.json"),
        JSON.stringify({
          role: "TEACHER",
          username: process.env.LMS_USERNAME,
          email: process.env.LMS_USERNAME,
          userId: "uid_teacher_quiz",
          firebaseApiKey: "AIzaDummyApiKeyQuiz",
          idToken: fakeToken,
          refreshToken: "refresh_teacher_quiz",
          expiresAtMs: Date.now() + 3600_000,
          updatedAt: new Date().toISOString(),
        }),
        "utf8"
      );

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
                    id: quizLmsClassId,
                    name: quizCls,
                    course: { id: "c_quiz", name: "QUIZONLY" },
                    students: [
                      { activeInClass: true, student: { id: "Q_STU_1", fullName: "Nguyễn Minh Anh" } },
                      { activeInClass: true, student: { id: "Q_STU_2", fullName: "Trần Quốc Bảo" } },
                    ],
                    slots: [{ _id: "qs1", index: 0, studentAttendance: [] }],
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
                      {
                        id: "L_QUIZ_ONLY",
                        name: "Homework 1 (Quiz Only)",
                        type: "REVIEW_AND_PRACTICE",
                        isActive: true,
                        displayOrder: 1,
                      },
                      {
                        id: "L_WITH_PRACTICE",
                        name: "Homework 2 (Practice)",
                        type: "REVIEW_AND_PRACTICE",
                        isActive: true,
                        displayOrder: 2,
                      },
                    ],
                    students: [
                      {
                        id: "Q_STU_1",
                        studentUid: "Q_STU_1",
                        displayName: "Nguyễn Minh Anh",
                        lessonIds: ["L_QUIZ_ONLY", "L_WITH_PRACTICE"],
                      },
                      {
                        id: "Q_STU_2",
                        studentUid: "Q_STU_2",
                        displayName: "Trần Quốc Bảo",
                        lessonIds: ["L_QUIZ_ONLY", "L_WITH_PRACTICE"],
                      },
                    ],
                    submissions: [
                      {
                        id: "sub_quiz_1",
                        type: "QUIZ",
                        category: "QUIZ",
                        score: 95,
                        status: "MARKED",
                        submittedCount: 1,
                        classId: quizLmsClassId,
                        lessonId: "L_QUIZ_ONLY",
                        studentUid: "Q_STU_1",
                        content: {},
                      },
                      {
                        id: "sub_prac_2",
                        type: "UPLOAD_FILE",
                        category: "PRACTICE_TASK1",
                        score: 90,
                        status: "MARKED",
                        submittedCount: 1,
                        classId: quizLmsClassId,
                        lessonId: "L_WITH_PRACTICE",
                        studentUid: "Q_STU_2",
                        content: { attachments: ["bai2.py"] },
                      },
                    ],
                  },
                },
              }),
              "utf8"
            ),
          };
        }
        return {
          status: 404,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ errors: [{ message: `Unexpected ${op}` }] }), "utf8"),
        };
      });

      try {
        const scraped = await ScoreScraper.scrapeClassScores(quizCls, { apiOnly: true });
        assert.equal(scraped.success, true, `P2 #5 API scrape must succeed: ${scraped.error}`);
        const row1 = scraped.rows.find((r) => r.studentId === "Q_STU_1");
        assert.ok(row1, "Row for Q_STU_1 must exist");

        const quizOnlyCell = row1.cells["L_QUIZ_ONLY"];
        assert.equal(quizOnlyCell.quizScore, 95);
        assert.equal(quizOnlyCell.hasQuizTask, true);
        assert.equal(
          quizOnlyCell.observationKind,
          "EMPTY_CELL",
          "P2 #5: Quiz-only column with 0 practice submissions across class MUST set observationKind='EMPTY_CELL' (D04 parity)"
        );
        assert.equal(
          evaluateZaloHomeworkCellStatus(quizOnlyCell).status,
          "NEEDS_REVIEW",
          "P2 #5: Quiz-only cell MUST classify as NEEDS_REVIEW (never blamed under 'Những bạn chưa nộp bài')"
        );

        // Lesson 2 HAS a practice submission from Q_STU_2 -> Q_STU_1 MUST stay EXPLICIT_NOT_SUBMITTED -> NOT_SUBMITTED!
        const practiceColCell = row1.cells["L_WITH_PRACTICE"];
        assert.equal(
          practiceColCell.observationKind,
          "EXPLICIT_NOT_SUBMITTED",
          "Control: Column with class practice evidence MUST keep EXPLICIT_NOT_SUBMITTED for non-submitter"
        );
        assert.equal(evaluateZaloHomeworkCellStatus(practiceColCell).status, "NOT_SUBMITTED");
      } finally {
        setLmsHttpTransportForTest(null);
      }
    }
    console.log("  -> [PASS] P2 #5 Quiz-only API cell parity with D04.");

    console.log("\n✅ TOÀN BỘ KIỂM THỬ QC v3.9.42 (BTVN + ZALO + OCR + CONFIG + R1 FIXES) ĐẠT 100%!");
  } finally {
    (taskQueue as any).enqueue = origEnqueue;
    (ScoreScraper as any).scrapeClassScores = origScrapeClassScores;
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
