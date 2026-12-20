/**
 * Anonymized Real-World Fixture Contract & Zero-PII Verification Suite.
 *
 * Validates all 7 real harvested MindX external-system fixtures under
 * `tests/fixtures/mindx-real/` directly against production parsers/validators:
 *   1. JWT Teacher (live opaque 24-hex role IDs)
 *   2. JWT Admin (live absent roles claim)
 *   3. LMS Session 14 (DEMO integer truncation vs float32 demoQuestions, 20-cap works, studentLetters, MUI v5 selectors)
 *   4. Teaching (live D+ 1.2 schedule HTML & persistent server-expiry Set-Cookie headers)
 *   5. Checkpoint (live Homework 5 vs explicit CHECKPOINT lesson ordering + Robotics/SQLite schema)
 *   6. BTVN Submissions (live REDO / SUBMITTED / MARKED / RE_SUBMITTED / QUIZ / UPLOAD_FILE)
 *   7. Drive SPCK Receipts (live gdrive items + v2/v1 receipt parsing + ZIP matching + fail-closed malformed checks)
 *   8. Zero-PII & Zero-Secret Leak Scan across ALL 7 fixtures + adversarial leak-scanner self-test.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  FixtureEnvelope,
  REQUIRED_REAL_FIXTURE_FILES,
  RealFixtureFileName,
  collectLocalForbiddenLiterals,
  scanFixtureTextForLeaks,
} from "./lib/fixture-sanitizer";

const REPO_ROOT = process.cwd();
const FIXTURE_DIR = path.join(REPO_ROOT, "tests", "fixtures", "mindx-real");

// Strictly isolate DB/config/token paths inside os.tmpdir() (0 touches to live data/ or playwright-auth/)
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-real-fixtures-"));
const tempConfigDir = path.join(tempRoot, "config");
const tempTokenDir = path.join(tempRoot, "tokens");
fs.mkdirSync(tempConfigDir, { recursive: true });
fs.mkdirSync(tempTokenDir, { recursive: true });
process.env.MINDX_DB_PATH = path.join(tempRoot, "real_fixtures.db");
process.env.MINDX_DATA_DIR = tempRoot;
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_LMS_TOKEN_DIR = tempTokenDir;
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempRoot, "lms_class_ids.json");
process.env.ALLOWED_LOCAL_DIRS = tempRoot;

// Isolate test credentials to match anonymized fixtures (never rely on live .env.local)
process.env.LMS_USERNAME = "teacher.anon01@mindx.test";
process.env.ADMIN_LMS_USERNAME = "admin.anon02@mindx.test";

function loadFixture<T = any>(fileName: RealFixtureFileName): {
  rawText: string;
  envelope: FixtureEnvelope<T>;
} {
  const fullPath = path.join(FIXTURE_DIR, fileName);
  assert.equal(fs.existsSync(fullPath), true, `Missing required real fixture: ${fileName}`);
  const rawText = fs.readFileSync(fullPath, "utf8");
  const envelope = JSON.parse(rawText) as FixtureEnvelope<T>;
  assert.equal(envelope.schemaVersion, 1, `${fileName}: invalid schemaVersion`);
  assert.equal(envelope.anonymized, true, `${fileName}: anonymized must be true`);
  assert.ok(envelope.harvestedAt && !Number.isNaN(Date.parse(envelope.harvestedAt)), `${fileName}: invalid harvestedAt`);
  assert.ok(
    envelope.source === "LIVE_READONLY_HARVEST" ||
      envelope.source === "LOCAL_SQLITE_READONLY_HARVEST" ||
      envelope.source === "HYBRID_LIVE_AND_SQLITE_READONLY_HARVEST",
    `${fileName}: invalid source ${envelope.source}`
  );
  return { rawText, envelope };
}

async function run() {
  const {
    extractNormalizedJwtRoles,
    isOpaqueJwtRoleId,
    validateJwtRoleClaimsForRole,
    LMS_STUDENT_WORKS_HARD_CAP,
  } = await import("../src/lib/lms/lms-http-client");
  const { SELECTORS } = await import("../src/lib/playwright/selectors");
  const { parseTeachingWeeklyScheduleHtml } = await import(
    "../src/lib/admin-center/admin-teaching-scraper"
  );
  const { parseSetCookieHeader } = await import("../src/lib/teaching/teaching-http-client");
  const {
    extractLmsCheckpointFromCommentByAreas,
    isDedicatedCheckpointLessonPure,
    resolveCheckpointColumnStagePure,
  } = await import("../src/lib/checkpoint/checkpoint-competency");
  const { computeCheckpointTotalScoreAndRank } = await import("../src/lib/lms/lms-write-client");
  const { isLmsSubmittedStatus, ScoreScraper } = await import("../src/lib/playwright/scrape-scores");
  const { evaluateZaloHomeworkCellStatus } = await import(
    "../src/lib/report-card/homework-completion-helpers"
  );
  const {
    closeDb,
    computeHomeworkContentHash,
    computeLmsAttachmentsFingerprint,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const { verifyLiveSubmissionVersionBeforeWrite } = await import(
    "../src/lib/lms/lms-homework-grade-writer"
  );
  const {
    parseSpckSessionDriveUploadMeta,
    matchesBotSpckBundleZipForStudentAndSession,
  } = await import("../src/lib/playwright/spck-drive-uploader");

  let passed = 0;
  const check = async (name: string, fn: () => void | Promise<void>) => {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  };

  try {
  console.log("=== Real Anonymized Fixture Contract Suite (7 Domains + Zero-PII Gate) ===");

  // 1. JWT Teacher (live opaque 24-hex ObjectId roles)
  await check("[RF-01] JWT Teacher live opaque 24-hex role IDs accepted & wrong role rejected", () => {
    const { envelope } = loadFixture("jwt-teacher.fixture.json");
    const p = envelope.payload;
    assert.equal(p.role, "TEACHER");
    assert.equal(p.hasRolesClaim, true);
    assert.equal(p.hasOpaque24HexRoleId, true);
    const extracted = extractNormalizedJwtRoles(p.jwtPayload);
    assert.equal(extracted.hasClaim, true);
    assert.ok(extracted.roles.length >= 1, "Expected at least 1 role in live Teacher JWT");
    assert.equal(isOpaqueJwtRoleId(extracted.roles[0]), true, "Live Teacher role must be recognized as opaque 24-hex ID");

    const liveRes = validateJwtRoleClaimsForRole("TEACHER", p.jwtPayload);
    assert.equal(liveRes.ok, true, `Live Teacher JWT must pass role check, got: ${JSON.stringify(liveRes)}`);

    // Synthetic adversarial failure payload: explicit STUDENT role must be rejected
    const badRes = validateJwtRoleClaimsForRole("TEACHER", {
      ...p.jwtPayload,
      roles: ["STUDENT"],
    });
    assert.equal(badRes.ok, false, "Explicit STUDENT role must fail TEACHER validation");
  });

  // 2. JWT Admin (live absent roles claim)
  await check("[RF-02] JWT Admin live absent roles claim accepted & explicit TEACHER role rejected", () => {
    const { envelope } = loadFixture("jwt-admin.fixture.json");
    const p = envelope.payload;
    assert.equal(p.role, "ADMIN");
    assert.equal(p.hasRolesClaim, false);
    const extracted = extractNormalizedJwtRoles(p.jwtPayload);
    assert.equal(extracted.hasClaim, false);

    const liveRes = validateJwtRoleClaimsForRole("ADMIN", p.jwtPayload);
    assert.equal(liveRes.ok, true, `Live Admin JWT without roles claim must pass, got: ${JSON.stringify(liveRes)}`);

    // Synthetic adversarial failure payload: explicit TEACHER role must be rejected for ADMIN
    const crossRoleRes = validateJwtRoleClaimsForRole("ADMIN", {
      ...p.jwtPayload,
      roles: ["TEACHER"],
    });
    assert.equal(crossRoleRes.ok, false, "Explicit TEACHER role must fail ADMIN validation");
  });

  // 3. LMS Class + Session 14 DEMO float truncation + 20-cap works + letters + MUI v5 selectors
  await check("[RF-03] LMS Session 14 DEMO float truncation, 20-cap works, letters & MUI v5 selectors", () => {
    const { envelope } = loadFixture("lms-class-and-session14.fixture.json");
    const p = envelope.payload;
    assert.equal(p.slotCount, 14, "Expected 14 slots on harvested Session 14 class");
    assert.ok(p.studentWorksSummary.totalActiveWorksObserved > LMS_STUDENT_WORKS_HARD_CAP, "Expected harvested class to exceed LMS 20-work hard cap");
    assert.equal(p.studentLettersSummary.fetchStatus, "COMPLETE");
    assert.ok(p.studentLettersSummary.sampleLetters.length > 0);
    const firstMacros: string[] = p.studentLettersSummary.sampleLetters[0].macroKeys;
    for (const k of ["@learnedFromMindx", "@suggestionsFromMindx", "@futureDirection"]) {
      assert.ok(firstMacros.includes(k), `Missing expected letter macro ${k}`);
    }

    // Verify real integer-truncated DEMO records reconcile via demoQuestions float32 sum
    const truncatedRecords = (p.session14DemoRecords as any[]).filter(
      (r) => r?.demoArea?.observedIntegerTruncation === true
    );
    assert.ok(truncatedRecords.length >= 1, "Expected at least 1 real integer-truncated DEMO record");
    for (const rec of truncatedRecords) {
      const qSum =
        Math.round(
          (rec.demoArea.demoQuestions as any[]).reduce((acc, q) => acc + Number(q.score), 0) * 100
        ) / 100;
      assert.equal(
        rec.demoArea.grade,
        Math.floor(qSum + 1e-6),
        `Expected truncated integer grade (${rec.demoArea.grade}) === floor(${qSum})`
      );
      assert.ok(Math.abs(qSum - rec.demoArea.grade) > 0.02, "Expected true decimal delta > 0.02");
    }

    // Verify MUI v5 loggedInIndicator contains all verified visible selectors
    const indicator = SELECTORS.auth.lms.loggedInIndicator;
    for (const sel of [".MuiDrawer-paper", ".MuiAppBar-root", ".MuiSimpleTreeView-root"]) {
      assert.ok(indicator.includes(sel), `SELECTORS.auth.lms.loggedInIndicator missing ${sel}`);
    }
  });

  // 4. Teaching Schedule HTML (D+ 1.2) + Persistent Cookie Jar Set-Cookie headers
  await check("[RF-04] Teaching D+ 1.2 schedule HTML & server-expiry cookies parse cleanly", () => {
    const { envelope } = loadFixture("teaching-schedule-and-cookies.fixture.json");
    const p = envelope.payload;
    assert.ok(p.cookieJarSummary.cookieCount >= 2, "Expected >= 2 cookies in live Teaching cookie jar");
    const nowMs = Date.UTC(2026, 11, 19, 0, 0, 0);
    const parsedCookies = (p.cookieJarSummary.reconstructedSetCookieHeaders as string[]).map((h) =>
      parseSetCookieHeader(h, nowMs)
    );
    assert.ok(parsedCookies.every(Boolean), "All real Teaching Set-Cookie headers must parse cleanly");
    const persistent = parsedCookies.filter((c) => c && typeof c.expiresAtMs === "number" && c.expiresAtMs > nowMs);
    assert.ok(persistent.length >= 1, "Expected at least 1 server-expiry persistent Teaching cookie");

    const parsedCards = parseTeachingWeeklyScheduleHtml(p.scheduleHtmlSnapshot.html);
    assert.ok(parsedCards.length >= 2, `Expected >= 2 parsed schedule cards, got ${parsedCards.length}`);
    for (const card of parsedCards) {
      assert.equal(
        /^(?:VT|205ALHP)-/i.test(card.classCode),
        false,
        `Real center prefix must be anonymized, got ${card.classCode}`
      );
      assert.ok(
        card.rawText.includes("TEST-"),
        `Expected anonymized TEST- marker in card rawText, got ${card.rawText}`
      );
      assert.match(
        card.instructor,
        /^(?:TEACHER|TA)_\d+$/,
        `Expected anonymized TEACHER_xx/TA_xx instructor (never ANON_ATTR), got '${card.instructor}'`
      );
      assert.notEqual(card.assistantTeacher, "---", "Placeholder '---' must be normalized to empty string");
    }
  });

  // 5. Checkpoint (Coding Homework 5 vs CHECKPOINT + Robotics + SQLite schema)
  await check("[RF-05] Checkpoint real lessons prevent Homework 5 from hijacking CP1/CP2", () => {
    const { envelope } = loadFixture("checkpoint.fixture.json");
    const lessons: any[] = envelope.payload.codingClass.submissionMatrix.lessons;
    assert.ok(lessons.length >= 8, "Expected real Coding Checkpoint lessons list");

    const hw5WithCheckpointTitle = lessons.find(
      (l) => /^Homework\s*5/i.test(l.name) && /checkpoint/i.test(l.name)
    );
    assert.ok(hw5WithCheckpointTitle, "Expected real 'Homework 5 ... Checkpoint 1' lesson in fixture");
    assert.equal(
      isDedicatedCheckpointLessonPure({ title: hw5WithCheckpointTitle.name, lessonType: hw5WithCheckpointTitle.type }),
      false,
      "Homework 5 title mentioning Checkpoint MUST NOT match as dedicated Checkpoint lesson"
    );
    assert.equal(
      resolveCheckpointColumnStagePure({
        id: hw5WithCheckpointTitle.id,
        title: hw5WithCheckpointTitle.name,
        lessonType: hw5WithCheckpointTitle.type,
      }),
      null
    );

    const cpLessons = lessons.filter((l) => String(l.type).toUpperCase() === "CHECKPOINT");
    assert.equal(cpLessons.length, 2, "Expected 2 explicit CHECKPOINT lessons (CP1 & CP2)");
    assert.equal(
      resolveCheckpointColumnStagePure({ id: cpLessons[0].id, title: cpLessons[0].name, lessonType: cpLessons[0].type }),
      1
    );
    assert.equal(
      resolveCheckpointColumnStagePure({ id: cpLessons[1].id, title: cpLessons[1].name, lessonType: cpLessons[1].type }),
      2
    );

    assert.ok(
      envelope.payload.sqliteCheckpointSchemaSummary.observedTopLevelKeys.includes("competencyScores"),
      "Expected real SQLite checkpoint schema keys"
    );

    // Verify anonymized live Robotics Checkpoint B4/B8 courseProcess + commentByAreas write contract (v3.9.50)
    const robCpContract = envelope.payload.roboticsCheckpointWriteContract;
    assert.ok(robCpContract, "Expected roboticsCheckpointWriteContract in checkpoint.fixture.json");
    assert.equal(robCpContract.courseProcess.checkpointSessions.length, 2);
    const cp4Cfg = robCpContract.courseProcess.checkpointSessions.find((s: any) => s.session === 4);
    const cp8Cfg = robCpContract.courseProcess.checkpointSessions.find((s: any) => s.session === 8);
    assert.ok(cp4Cfg?.checkpointCommentArea?.checkpoint?.questions?.length === 10);
    assert.ok(cp8Cfg?.checkpointCommentArea?.checkpoint?.questions?.length === 10);
    assert.equal(robCpContract.slot8UngradedSample.studentAttendance.commentByAreas.length, 0);

    const slot4Areas = robCpContract.slot4GradedSample.studentAttendance.commentByAreas;
    const slot4CpArea = slot4Areas.find((a: any) => a.type === "CHECKPOINT");
    assert.ok(slot4CpArea, "Expected CHECKPOINT area in Robotics Slot 4 sample");
    // Live contract: result=false items STILL carry score=0.5 (question max grade)
    const falseQs = slot4CpArea.checkpoint.checkpointQuestions.filter((q: any) => q.result === false);
    assert.equal(falseQs.length, 2);
    assert.ok(falseQs.every((q: any) => q.score === 0.5), "Live LMS keeps score=0.5 on result=false");

    // Live v3.9.51 contract: courseProcess.checkpointGradeTrees marks parent service survey RATE
    // (670777c055bde44038509a1b, weight 0, sole rate value 0) as required: true even when otherComments.isRequired is false!
    const cpTrees: any[] = robCpContract.courseProcess.checkpointGradeTrees;
    assert.ok(Array.isArray(cpTrees) && cpTrees.length === 2, "Expected checkpointGradeTrees for slots 4 and 8");
    for (const slotNum of [4, 8]) {
      const matchedTree = cpTrees.find((t: any) => t.slot === slotNum);
      assert.ok(matchedTree, `Expected checkpointGradeTree for slot ${slotNum}`);
      const otherCat = (matchedTree.categories || []).find((c: any) => c.weight === 0);
      const reqSurvey = (otherCat?.items || []).find(
        (it: any) => it.commentAreaId === "670777c055bde44038509a1b" && it.required === true
      );
      assert.ok(reqSurvey, `Expected required parent survey item in checkpointGradeTrees slot ${slotNum}`);
    }
    const cp8SurveyMeta = (cp8Cfg?.otherComments || []).find((o: any) => o.id === "670777c055bde44038509a1b");
    assert.equal(cp8SurveyMeta?.rates?.length, 1);
    assert.equal(cp8SurveyMeta?.rates?.[0]?.value, 0);

    const extractedSlot4 = extractLmsCheckpointFromCommentByAreas(slot4Areas, null, {
      classCode: robCpContract.classCode,
    });
    assert.equal(extractedSlot4.theoryScore, 4);
    assert.equal(extractedSlot4.practiceScore, 4);
    assert.deepEqual(extractedSlot4.theoryQuestionResults, [
      true,
      true,
      false,
      true,
      true,
      true,
      true,
      true,
      true,
      false,
    ]);
    assert.ok(extractedSlot4.competencyScores, "Expected 9/9 active Robotics competency ratings");
    assert.equal(extractedSlot4.competencyAverage, 4.11);

    // Live contract: configEvaluationRank uses string minScore/maxScore; exclude survey RATE grade=0
    const activeGrades = Object.values(extractedSlot4.competencyScores!);
    assert.equal(activeGrades.length, 9);
    const rankInfo = computeCheckpointTotalScoreAndRank({
      practiceScore: 4,
      checkpointScore: 4,
      activeRateGrades: activeGrades,
      courseProcess: robCpContract.courseProcess,
    });
    assert.equal(rankInfo.totalScore, 4.07);
    assert.equal(rankInfo.rank, "B");
  });

  // 6. BTVN Submissions (live statuses + real IN_PROGRESS submittedCount=0 -> NOT_SUBMITTED + RE_SUBMITTED/REDO handling)
  await check("[RF-06] BTVN live submissions matrix, IN_PROGRESS(submittedCount=0) -> NOT_SUBMITTED & RE_SUBMITTED/REDO", async () => {
    const { envelope } = loadFixture("btvn-submissions.fixture.json");
    const p = envelope.payload;
    assert.ok(p.submissionMatrix.lessons.length >= 5);
    assert.ok(p.submissionMatrix.students.length >= 4);
    assert.ok(p.submissionMatrix.submissions.length >= 10);
    assert.ok(p.observedStatuses.includes("IN_PROGRESS"), "Expected real IN_PROGRESS status in harvested BTVN class");
    assert.ok(p.observedStatuses.includes("REDO"), "Expected real REDO status in harvested BTVN class");
    assert.ok(p.observedStatuses.includes("MARKED"), "Expected real MARKED status in harvested BTVN class");
    assert.ok(p.observedTypes.includes("QUIZ") && p.observedTypes.includes("UPLOAD_FILE"));

    // Verify production status helper across live & documented resubmission states
    assert.equal(isLmsSubmittedStatus("SUBMITTED"), true);
    assert.equal(isLmsSubmittedStatus("RE_SUBMITTED"), true);
    assert.equal(isLmsSubmittedStatus("RESUBMITTED"), true);
    assert.equal(isLmsSubmittedStatus("REDO"), false);
    assert.equal(isLmsSubmittedStatus("MARKED"), false);
    assert.equal(isLmsSubmittedStatus("IN_PROGRESS"), false);
    assert.equal(isLmsSubmittedStatus("NOT_SUBMITTED"), false);

    // Run real harvested submission matrix directly through production scraper + Zalo evaluator!
    const matrix = await ScoreScraper.buildQuickMatrixFromSubmissionGql({
      classId: p.classCode,
      classCode: p.classCode,
      lmsClassId: p.classId,
      submissionGqlData: p.submissionMatrix,
    });
    assert.equal(matrix.success, true, "Real harvested BTVN matrix must build cleanly");

    let realZeroSubInProgressCount = 0;
    let realMarkedCount = 0;
    let realRedoCount = 0;
    for (const row of matrix.rows) {
      for (const col of matrix.columns) {
        if (String(col.lessonType || "").toUpperCase() === "CHECKPOINT") continue;
        const cell = row.cells[col.columnId];
        if (!cell || !Array.isArray(cell.practiceTasks) || cell.practiceTasks.length === 0) continue;

        const allZeroInProgress = cell.practiceTasks.every(
          (t) =>
            String(t.rawLmsStatus || "").toUpperCase() === "IN_PROGRESS" &&
            t.submittedCount === 0 &&
            (!t.attachments || t.attachments.length === 0) &&
            !String(t.submittedAt || "").trim()
        );
        const evalRes = evaluateZaloHomeworkCellStatus(cell, { requireQuiz: false });

        if (allZeroInProgress) {
          realZeroSubInProgressCount++;
          assert.equal(
            cell.observationKind,
            "EXPLICIT_NOT_SUBMITTED",
            `Real unsubmitted IN_PROGRESS (submittedCount=0) cell ${row.fullName}/${col.title} must set observationKind=EXPLICIT_NOT_SUBMITTED`
          );
          assert.equal(
            evalRes.status,
            "NOT_SUBMITTED",
            `Real unsubmitted IN_PROGRESS (submittedCount=0) cell ${row.fullName}/${col.title} must evaluate to NOT_SUBMITTED (got ${evalRes.status}/${evalRes.reason})`
          );
          assert.deepEqual(evalRes.unsubmittedTaskIndices, [1]);
        } else if (cell.practiceTasks.some((t) => t.status === "REDO_REQUESTED")) {
          realRedoCount++;
          assert.equal(evalRes.status, "REDO_REQUESTED");
          assert.deepEqual(evalRes.redoTaskIndices, [1]);
        } else if (cell.practiceTasks.every((t) => t.status === "GRADED")) {
          realMarkedCount++;
          assert.equal(evalRes.status, "DONE");
        }
      }
    }

    assert.ok(
      realZeroSubInProgressCount >= 20,
      `Expected >= 20 real IN_PROGRESS (submittedCount=0) practice cells in fixture, got ${realZeroSubInProgressCount}`
    );
    assert.ok(realMarkedCount >= 4, `Expected >= 4 real MARKED practice cells, got ${realMarkedCount}`);
    assert.ok(realRedoCount >= 1, `Expected >= 1 real REDO practice cell, got ${realRedoCount}`);

    // Fail-closed check: ambiguous IN_PROGRESS WITHOUT submittedCount MUST STILL stay NEEDS_REVIEW
    const ambiguousEval = evaluateZaloHomeworkCellStatus({
      status: "NOT_SUBMITTED",
      observationKind: "EXPLICIT_STATUS",
      practiceTasks: [
        {
          taskIndex: 1,
          category: "PRACTICE_TASK1",
          status: "NOT_SUBMITTED",
          rawLmsStatus: "IN_PROGRESS",
          attachments: [],
          submittedAt: "",
        },
      ],
    });
    assert.equal(ambiguousEval.status, "NEEDS_REVIEW");
    assert.equal(ambiguousEval.reason, "PRACTICE_TASK_IN_PROGRESS_UNVERIFIED");

    // Live v3.9.55 contract: FindStudentSubmissionByClass.students[].id is a 24-hex CRM/LMS ObjectId
    // distinct from both studentUid AND local synthetic STU_* studentId (linked via students.lmsStudentId).
    const firstRealStudent = p.submissionMatrix.students[0];
    assert.match(firstRealStudent.id, /^[0-9a-f]{24}$/i, "Live LMS students[].id must be 24-hex ObjectId");
    assert.match(firstRealStudent.studentUid, /^[0-9a-f]{24}$/i, "Live LMS students[].studentUid must be 24-hex ObjectId");
    assert.notEqual(firstRealStudent.id, firstRealStudent.studentUid, "Live LMS students[].id and studentUid are distinct");
    const realPracticeSub = (p.submissionMatrix.submissions as any[]).find(
      (s) => s.studentUid === firstRealStudent.studentUid && s.type === "UPLOAD_FILE" && s.submittedCount > 0
    );
    assert.ok(realPracticeSub, "Expected real UPLOAD_FILE submission for first student in btvn-submissions fixture");

    const localBoundStuId = `STU_${p.classCode}_${firstRealStudent.displayName}`;
    studentRepo.upsert({
      studentId: localBoundStuId,
      classId: p.classCode,
      fullName: firstRealStudent.displayName,
      isActive: 1,
      lmsStudentId: firstRealStudent.id,
    });
    const matrixForWriteServer = {
      ...p.submissionMatrix,
      submissions: (p.submissionMatrix.submissions as any[]).map((s) =>
        s.id === realPracticeSub.id ? { ...s, status: "SUBMITTED", score: 0, note: "" } : s
      ),
    };
    const mockSrv = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { findStudentSubmissionByClass: matrixForWriteServer } }));
    });
    await new Promise<void>((resolve) => mockSrv.listen(0, "127.0.0.1", () => resolve()));
    try {
      const mockPort = (mockSrv.address() as { port: number }).port;
      const mockGqlEndpoint = `http://127.0.0.1:${mockPort}/graphql`;
      const baseRec: any = {
        submissionId: realPracticeSub.id,
        classId: p.classCode,
        sessionId: `${p.classCode}_SESS_02`,
        studentId: localBoundStuId,
        fileHash: "fh_rf06",
        parseStatus: "PARSED",
        criteriaGradesJson: JSON.stringify([{ criterionId: "C1", earnedPoints: 90, maxPoints: 100, comment: "OK" }]),
        calculatedScore: 90,
        teacherOverrideScore: 90,
        feedbackHtml: "<p>Tốt!</p>",
        decision: "GRADE",
        status: "APPROVED",
        verifiedAt: null,
        errorMessage: null,
        lmsSubmittedCount: realPracticeSub.submittedCount,
        lmsSubmittedAt: realPracticeSub.submittedAt,
        lmsAttachmentsFingerprint: computeLmsAttachmentsFingerprint(realPracticeSub.content?.attachments),
        lmsSubmissionStatus: "SUBMITTED",
      };
      const approvedHash = computeHomeworkContentHash(baseRec);
      const boundVerify = await verifyLiveSubmissionVersionBeforeWrite({
        classId: p.classCode,
        classCode: p.classCode,
        sessionId: `${p.classCode}_SESS_02`,
        expectedLessonId: realPracticeSub.lessonId,
        lmsClassIdOverride: p.classId,
        graphqlEndpoint: mockGqlEndpoint,
        authTokenOverride: "MOCK_RF06_TOKEN",
        approvedRecord: { ...baseRec, contentHash: approvedHash },
        approvedHash,
        fullName: firstRealStudent.displayName,
        expectedStudentUid: firstRealStudent.studentUid,
      });
      assert.equal(
        boundVerify.ok,
        true,
        `Bound STU_* student with live 24-hex lmsStudentId must pass Identity Guard, got: ${boundVerify.reason}`
      );
    } finally {
      await new Promise<void>((resolve) => mockSrv.close(() => resolve()));
    }
  });

  // 7. Drive SPCK Receipts (live listing + v2/v1 parsing + fail-closed malformed checks)
  await check("[RF-07] Drive SPCK v2/v1 receipts parse cleanly & malformed receipts fail closed", () => {
    const { envelope } = loadFixture("drive-spck-receipts.fixture.json");
    const p = envelope.payload;
    assert.ok(Object.keys(p.sqliteAttachmentExtensionCounts).length >= 5, "Expected real SQLite extension counts");

    const v2 = parseSpckSessionDriveUploadMeta(JSON.stringify(p.verifiedReceipts.v2StandardWithStandaloneMedia));
    assert.ok(v2, "v2 receipt must parse cleanly");
    assert.equal(v2.version, 2);
    assert.equal(v2.expectedUploadCount, 2);
    assert.deepEqual(v2.expectedStandaloneMediaNames, ["Presentation_Demo_1.pptx"]);
    assert.equal(
      matchesBotSpckBundleZipForStudentAndSession(
        "Student_01_SPCK_B14_1215_170000.zip",
        "student_01",
        14
      ),
      true
    );
    assert.equal(
      matchesBotSpckBundleZipForStudentAndSession(
        "Student_01_SPCK_B14_1215_170000.zip",
        "student_01",
        12
      ),
      false
    );

    const v1 = parseSpckSessionDriveUploadMeta(JSON.stringify(p.verifiedReceipts.v1LegacyReceipt));
    assert.ok(v1, "v1 legacy receipt must parse cleanly");
    assert.equal(v1.version, 1);

    // Synthetic malformed/adversarial inputs must fail closed (return null)
    assert.equal(parseSpckSessionDriveUploadMeta(JSON.stringify({ ...p.verifiedReceipts.v2StandardWithStandaloneMedia, version: 99 })), null);
    assert.equal(parseSpckSessionDriveUploadMeta(JSON.stringify({ ...p.verifiedReceipts.v2StandardWithStandaloneMedia, sessionNumber: 15 })), null);
    assert.equal(parseSpckSessionDriveUploadMeta(JSON.stringify({ ...p.verifiedReceipts.v2StandardWithStandaloneMedia, targetDriveFolderUrl: "" })), null);
  });

  // 8. Zero-PII & Zero-Secret Integrity Scan across ALL 7 fixtures + Adversarial self-test
  await check("[RF-08] Zero PII/secrets across all 7 fixture files + adversarial leak scanner self-test", () => {
    const localForbidden = collectLocalForbiddenLiterals(REPO_ROOT);
    for (const fileName of REQUIRED_REAL_FIXTURE_FILES) {
      const { rawText } = loadFixture(fileName);
      const leaks = scanFixtureTextForLeaks(fileName, rawText, localForbidden);
      assert.deepEqual(leaks, [], `PII/secret leak detected in ${fileName}: ${JSON.stringify(leaks)}`);
    }
    const weeklyBaselinePath = path.join(FIXTURE_DIR, "lms-weekly-baseline.json");
    if (fs.existsSync(weeklyBaselinePath)) {
      const baselineRaw = fs.readFileSync(weeklyBaselinePath, "utf8");
      const baselineLeaks = scanFixtureTextForLeaks(
        "lms-weekly-baseline.json",
        baselineRaw,
        localForbidden
      );
      assert.deepEqual(
        baselineLeaks,
        [],
        `PII/secret leak detected in lms-weekly-baseline.json: ${JSON.stringify(baselineLeaks)}`
      );
    }

    // Adversarial self-test: verify the scanner catches every leak class (including all 6 Opus P2-5 bypass vectors!)
    const advPayloads: Array<[string, string, string[]?]> = [
      ["RAW_JWT_TOKEN", '{"t":"eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwMTIzNDU2In0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"}'],
      ["RAW_JWT_SEGMENT", '{"seg":"eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9"}'],
      ["RAW_JWT_SEGMENT", '{"seg":"eyJuYW1lIjoiVGVhY2hlciBSZWFsIn0"}'],
      ["GOOGLE_API_KEY", '{"k":"AIzaSyDummyLeakedKey1234567890abcdefgh"}'],
      ["REAL_EMAIL_DOMAIN", '{"e":"teacher@mindx.edu.vn"}'],
      ["REAL_EMAIL_DOMAIN", '{"e":"teacher%40mindx.edu.vn"}'],
      ["REAL_PHONE_NUMBER", '{"p":"0912345678"}'],
      ["REAL_PHONE_NUMBER", '{"p":"0912 345 678"}'],
      ["REAL_PHONE_NUMBER", '{"p":"+84 912-345-678"}'],
      ["REAL_DRIVE_ID", '{"u":"https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWx"}'],
      ["REAL_DRIVE_ID", '{"parentDriveFolderId":"1AbCdEfGhIjKlMnOpQrStUvWx"}'],
      ["REAL_DRIVE_ID", '{"folderId":"1AbCdEfGhIjKlMnOpQrStUvWx"}'],
      ["REAL_LOCAL_PATH", JSON.stringify({ p: "F:\\MINDX_SPCK_FINAL\\PTA12\\test.py" })],
      ["REAL_LOCAL_PATH", JSON.stringify({ p: "C:\\Users\\Quang\\secret.txt" })],
      ["REAL_LOCAL_PATH", JSON.stringify({ p: "D:\\MINDX DATA\\FINAL_PROJECT\\secret.txt" })],
      ["REAL_LOCAL_PATH", JSON.stringify({ p: "E:\\Students\\Project\\main.py" })],
      ["REAL_LOCAL_PATH", JSON.stringify({ p: "/Users/quang/secret.txt" })],
      ["LOCAL_SECRET_OR_PII_LITERAL", '{"student":"Nguyễn Văn Minh Khoa"}', ["Nguyễn Văn Minh Khoa"]],
    ];
    for (const [expectedRule, payload, extraForbidden] of advPayloads) {
      const found = scanFixtureTextForLeaks("adversarial.json", payload, extraForbidden || []);
      assert.ok(
        found.some((f) => f.rule === expectedRule),
        `Scanner failed to catch adversarial leak rule ${expectedRule} for payload ${payload}`
      );
    }
    // Safe anonymized placeholder path MUST NOT false-positive even when JSON-serialized
    assert.deepEqual(
      scanFixtureTextForLeaks("safe.json", JSON.stringify({ p: "C:\\Users\\Anon\\a.txt" }), []),
      []
    );
    assert.deepEqual(
      scanFixtureTextForLeaks("safe-unix.json", JSON.stringify({ p: "/Users/anon/a.txt" }), []),
      []
    );
  });

  console.log(`\n✅ PASS ${passed}/8 Real Fixture Contract & Zero-PII checks.`);
  } finally {
    try {
      closeDb();
    } catch {}
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  }
}

run().catch((err) => {
  console.error("❌ Real fixture contract test failed:", err);
  process.exit(1);
});
