/**
 * Isolated Unit & Adversarial Test Suite for `scripts/scan-lms-weekly-drift.ts`.
 *
 * 100% isolated in `os.tmpdir()` (0 writes to `data/`, `playwright-auth/`, or external systems).
 * Grounded in real anonymized fixtures from `tests/fixtures/mindx-real/` PLUS synthetic
 * adversarial drift payloads testing every real MindX LMS/Teaching failure mode.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import {
  DEFAULT_BASELINE_REL_PATH,
  WeeklyStructuralSnapshot,
  auditLocalRunningClassesReadiness,
  diffWeeklySnapshots,
  extractCourseProcessFingerprint,
  extractJwtFingerprint,
  extractSession14Fingerprint,
  extractSubmissionMatrixFingerprint,
  extractTeachingFingerprint,
  formatVietnameseDriftReport,
  parseCliArgs,
  writeSanitizedBaseline,
} from "./scan-lms-weekly-drift";
import {
  collectLocalForbiddenLiterals,
  scanFixtureTextForLeaks,
} from "./lib/fixture-sanitizer";

const REPO_ROOT = process.cwd();
const FIXTURE_DIR = path.join(REPO_ROOT, "tests", "fixtures", "mindx-real");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-drift-scanner-test-"));

function loadRealFixture<T = any>(name: string): T {
  const full = path.join(FIXTURE_DIR, name);
  assert.equal(fs.existsSync(full), true, `Missing fixture ${name}`);
  return JSON.parse(fs.readFileSync(full, "utf8")).payload as T;
}

function buildBaselineFromRealFixtures(): WeeklyStructuralSnapshot {
  const jwtTeacherFix = loadRealFixture<any>("jwt-teacher.fixture.json");
  const jwtAdminFix = loadRealFixture<any>("jwt-admin.fixture.json");
  const teachingFix = loadRealFixture<any>("teaching-schedule-and-cookies.fixture.json");
  const checkpointFix = loadRealFixture<any>("checkpoint.fixture.json");
  const btvnFix = loadRealFixture<any>("btvn-submissions.fixture.json");
  const s14Fix = loadRealFixture<any>("lms-class-and-session14.fixture.json");

  const jwtTeacher = extractJwtFingerprint("TEACHER", jwtTeacherFix.jwtPayload);
  const jwtAdmin = extractJwtFingerprint("ADMIN", jwtAdminFix.jwtPayload);
  const teaching = extractTeachingFingerprint(
    teachingFix.scheduleHtmlSnapshot.html,
    (teachingFix.cookieJarSummary.cookies || []).map((c: any) => ({
      name: c.name,
      expiresAtMs: c.hasServerExpiry ? Date.now() + 3_600_000 : null,
    }))
  );

  // Extract courseProcess directly from real anonymized Robotics checkpoint fixture
  const robCls = checkpointFix.roboticsClass?.liveCourseProcessAndCheckpointSample?.clsPayload || {
    courseProcess: checkpointFix.roboticsClass?.courseProcess,
  };
  const cpFp = robCls?.courseProcess ? extractCourseProcessFingerprint(robCls) : null;
  const courseProcesses: Record<string, any> = {};
  if (cpFp) courseProcesses[cpFp.courseProcessKey] = cpFp;

  const submissionMatrix = extractSubmissionMatrixFingerprint([
    btvnFix.submissionMatrix,
    checkpointFix.codingClass?.submissionMatrix,
  ].filter(Boolean));

  const session14 = extractSession14Fingerprint({
    liveClassDoc: {
      slots: Array.from({ length: s14Fix.slotCount || 14 }, (_, idx) =>
        idx === (s14Fix.slotCount || 14) - 1
          ? {
              studentAttendance: (s14Fix.session14DemoRecords || []).map((r: any) => ({
                commentByAreas: r.demoArea ? [r.demoArea] : [],
              })),
            }
          : {}
      ),
    },
    worksResult: { works: s14Fix.studentWorksSummary?.sampleWorks || [] },
    lettersResult: {
      status: s14Fix.studentLettersSummary?.fetchStatus || "COMPLETE",
      letters: (s14Fix.studentLettersSummary?.sampleLetters || []).map((l: any) => ({
        macros: (l.macroKeys || []).map((k: string) => ({ key: k })),
      })),
    },
  });

  return {
    schemaVersion: 1,
    anonymized: true,
    capturedAt: "2026-12-20T00:00:00.000Z",
    jwtTeacher,
    jwtAdmin,
    teaching,
    courseProcesses,
    submissionMatrix,
    session14,
  };
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}

async function run() {
  let passed = 0;
  const check = async (name: string, fn: () => void | Promise<void>) => {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  };

  try {
    console.log("=== Weekly MindX LMS & Teaching Drift Scanner Unit + Adversarial Suite ===");

    // [D01] CLI parser validation (fail-closed on unknown/malformed flags)
    await check("[D01] parseCliArgs accepts valid flags and rejects unknown/malformed flags", () => {
      const def = parseCliArgs([], REPO_ROOT);
      assert.equal(def.json, false);
      assert.equal(def.updateBaseline, false);
      assert.equal(def.maxClasses, 8);
      assert.equal(def.baselinePath, path.join(REPO_ROOT, DEFAULT_BASELINE_REL_PATH));

      const custom = parseCliArgs(
        ["--json", "--update-baseline", "--max-classes", "4", "--baseline", "tmp-base.json"],
        tempRoot
      );
      assert.equal(custom.json, true);
      assert.equal(custom.updateBaseline, true);
      assert.equal(custom.maxClasses, 4);
      assert.equal(custom.baselinePath, path.join(tempRoot, "tmp-base.json"));

      assert.throws(() => parseCliArgs(["--unknown-flag"], REPO_ROOT), /Unknown CLI argument/);
      assert.throws(() => parseCliArgs(["--max-classes", "0"], REPO_ROOT), /between 1 and 15/);
      assert.throws(() => parseCliArgs(["--max-classes", "99"], REPO_ROOT), /between 1 and 15/);
      assert.throws(() => parseCliArgs(["--max-classes", "4.0"], REPO_ROOT), /canonical integer/);
      assert.throws(() => parseCliArgs(["--max-classes", "1e1"], REPO_ROOT), /canonical integer/);
      assert.throws(() => parseCliArgs(["--max-classes", "0x4"], REPO_ROOT), /canonical integer/);
      assert.throws(() => parseCliArgs(["--max-classes", " 5 "], REPO_ROOT), /canonical integer/);
      assert.throws(() => parseCliArgs(["--baseline"], REPO_ROOT), /Missing path/);
      assert.throws(() => parseCliArgs(["--baseline", "   "], REPO_ROOT), /Missing path/);
    });

    // [D02] Real anonymized fixtures extract cleanly & produce STABLE when identical
    const baseSnap = buildBaselineFromRealFixtures();
    await check("[D02] Real anonymized fixtures extract cleanly and diff as STABLE (exit 0)", () => {
      assert.equal(baseSnap.jwtTeacher?.roleValidationOk, true);
      assert.equal(baseSnap.jwtTeacher?.hasOpaque24HexRoleId, true);
      assert.equal(baseSnap.jwtAdmin?.roleValidationOk, true);
      assert.equal(baseSnap.jwtAdmin?.hasRolesClaim, false);
      assert.ok((baseSnap.teaching?.parsedCardCount || 0) >= 2);
      assert.equal(baseSnap.teaching?.unnormalizedTripleDashCount, 0);
      assert.equal(baseSnap.submissionMatrix?.unknownStatuses.length, 0);
      assert.equal(baseSnap.submissionMatrix?.inProgressMissingSubmittedCount, 0);
      assert.equal(baseSnap.submissionMatrix?.checkpointSelectorBrokenCount, 0);
      assert.equal(baseSnap.session14?.missingRequiredLetterMacros.length, 0);

      const res = diffWeeklySnapshots(baseSnap, clone(baseSnap), []);
      assert.equal(res.verdict, "STABLE");
      assert.equal(res.exitCode, 0);
      assert.equal(res.findings.length, 0);
    });

    // [D03] Missing baseline or probe errors ALWAYS return INCOMPLETE (never STABLE)
    await check("[D03] Missing baseline or transient probe error returns INCOMPLETE (exit 2)", () => {
      const noBase = diffWeeklySnapshots(null, clone(baseSnap), []);
      assert.equal(noBase.verdict, "INCOMPLETE");
      assert.equal(noBase.exitCode, 2);

      const withErr = diffWeeklySnapshots(baseSnap, clone(baseSnap), [
        { domain: "teaching", transient: true, message: "ETIMEDOUT" },
      ]);
      assert.equal(withErr.verdict, "INCOMPLETE");
      assert.equal(withErr.exitCode, 2);

      const missingSection = clone(baseSnap);
      missingSection.teaching = null;
      const partialRes = diffWeeklySnapshots(baseSnap, missingSection, []);
      assert.equal(partialRes.verdict, "INCOMPLETE");
      assert.equal(partialRes.exitCode, 2);
    });

    // [D04] Adversarial JWT & Teaching HTML breakage -> CRITICAL_BREAK
    await check("[D04] Detects broken JWT role validation & broken Teaching HTML parser as CRITICAL_BREAK", () => {
      const badJwt = clone(baseSnap);
      badJwt.jwtTeacher = extractJwtFingerprint("TEACHER", {
        email: "real.secret.teacher@mindx.edu.vn",
        username: "SecretTeacherUser99",
        roles: ["STUDENT"],
      });
      // P3-1: roleValidationReason must NOT leak raw email or case-shifted bare username
      assert.equal(
        String(badJwt.jwtTeacher.roleValidationReason || "").includes("real.secret.teacher@mindx.edu.vn"),
        false,
        "roleValidationReason must redact raw email"
      );
      const badBareJwt = extractJwtFingerprint("TEACHER", {
        username: "SecretTeacherUser99",
        roles: [],
      });
      assert.equal(
        String(badBareJwt.roleValidationReason || "").toLowerCase().includes("secretteacheruser99"),
        false,
        "roleValidationReason must redact mixed-case double-quoted bare username"
      );
      const r1 = diffWeeklySnapshots(baseSnap, badJwt, []);
      assert.equal(r1.verdict, "CRITICAL_BREAK");
      assert.ok(r1.findings.some((f) => f.code === "JWTTEACHER_ROLE_VALIDATION_FAILED" && f.severity === "CRITICAL"));

      const badTeach = clone(baseSnap);
      badTeach.teaching = {
        ...badTeach.teaching!,
        rawRegularCardCount: 5,
        parsedCardCount: 0,
      };
      const r2 = diffWeeklySnapshots(baseSnap, badTeach, []);
      assert.equal(r2.verdict, "CRITICAL_BREAK");
      assert.ok(r2.findings.some((f) => f.code === "TEACHING_SCHEDULE_PARSER_BROKEN" && f.severity === "CRITICAL"));

      // P2-3 (DIFF-05): Teaching renamed .regular-class -> raw=0, parsed=0 when baseline had cards -> CRITICAL_BREAK
      const renamedTeach = clone(baseSnap);
      renamedTeach.teaching = {
        ...renamedTeach.teaching!,
        rawRegularCardCount: 0,
        parsedCardCount: 0,
      };
      const r3 = diffWeeklySnapshots(baseSnap, renamedTeach, []);
      assert.equal(r3.verdict, "CRITICAL_BREAK");
      assert.ok(r3.findings.some((f) => f.code === "TEACHING_SCHEDULE_PARSER_BROKEN" && f.severity === "CRITICAL"));
    });

    // [D05] Adversarial Checkpoint GradeTree & Multi-Option Survey & Schema Changes (v3.9.50/v3.9.51 guards)
    await check("[D05] Detects multi-option required survey, unhandled required area & Checkpoint schema drift", () => {
      const syntheticCourseProcess = {
        courseProcess: {
          name: "[New] ROB (Version 2024)",
          defaultCommentAreas: [{ id: "aaa000000000000000000001", name: "Đánh giá chung *", type: "CONTENT" }],
          configEvaluationRank: {
            isCalculate: true,
            evaluationRanks: [
              { minScore: "0", maxScore: "2.49", rank: "D" },
              { minScore: "4.5", maxScore: "5", rank: "A" },
            ],
          },
          checkpointSessions: [
            {
              session: 8,
              checkpointCommentArea: {
                id: "668e2f99e71f90e7630d4593",
                type: "CHECKPOINT",
                checkpoint: {
                  gradeFrom: 0,
                  gradeTo: 5,
                  questions: Array.from({ length: 10 }, (_, i) => ({
                    id: `q_${i}`,
                    grade: 0.5,
                  })),
                },
              },
              evaluations: [
                {
                  id: "ev1",
                  commentAreas: Array.from({ length: 9 }, (_, i) => ({
                    id: `11111111111111111111110${i}`,
                    name: `[ĐNL] Tiêu chí ${i + 1}`,
                    type: "RATE",
                  })),
                },
              ],
              otherComments: [
                {
                  id: "670777c055bde44038509a1b",
                  name: "KHẢO SÁT ĐÁNH GIÁ CHẤT LƯỢNG DỊCH VỤ - DÀNH CHO PHỤ HUYNH",
                  type: "RATE",
                  isRequired: false,
                  rates: [{ value: 0, commentSamples: ["ok"] }],
                },
              ],
            },
          ],
          checkpointGradeTrees: [
            {
              slot: 8,
              categories: [
                {
                  name: "Other Comment Areas",
                  items: [
                    {
                      commentAreaId: "670777c055bde44038509a1b",
                      required: true,
                      scorePart: null as string | null,
                    },
                  ],
                },
              ],
            },
          ],
          finalSession: {
            demoScore: {
              commentAreas: [
                {
                  id: "demo1",
                  type: "DEMO",
                  demo: [
                    { id: "d1", maxScore: 2.5 },
                    { id: "d2", maxScore: 2.5 },
                  ],
                },
              ],
            },
            finalEvaluations: [
              {
                commentAreas: Array.from({ length: 9 }, (_, i) => ({ id: `fe_${i}`, type: "RATE" })),
              },
            ],
          },
        },
      };

      const fpClean = extractCourseProcessFingerprint(syntheticCourseProcess)!;
      assert.equal(fpClean.checkpointSessions[0].unhandledRequiredTreeAreaCount, 0);
      assert.equal(fpClean.checkpointSessions[0].requiredOtherRateAreas[0].handledSingleOption, true);
      assert.equal(fpClean.checkpointSessions[0].competencyRateCount, 9);
      assert.equal(fpClean.finalDemoTotalMaxScore, 5);

      const baseWithCp = clone(baseSnap);
      baseWithCp.courseProcesses = { [fpClean.courseProcessKey]: fpClean };

      // Case 5a: LMS turns single-option survey into 5-option required survey -> CRITICAL_BREAK
      const multiOptPayload = clone(syntheticCourseProcess);
      multiOptPayload.courseProcess.checkpointSessions[0].otherComments[0].rates = [
        { value: 1, commentSamples: [] },
        { value: 2, commentSamples: [] },
        { value: 3, commentSamples: [] },
        { value: 4, commentSamples: [] },
        { value: 5, commentSamples: [] },
      ];
      const curMulti = clone(baseWithCp);
      curMulti.courseProcesses[fpClean.courseProcessKey] =
        extractCourseProcessFingerprint(multiOptPayload)!;
      const rMulti = diffWeeklySnapshots(baseWithCp, curMulti, []);
      assert.equal(rMulti.verdict, "CRITICAL_BREAK");
      assert.ok(rMulti.findings.some((f) => f.code === "REQUIRED_CHECKPOINT_SURVEY_MULTI_OPTION"));

      // Case 5b: LMS adds brand-new required area ID in checkpointGradeTrees not in otherComments -> CRITICAL_BREAK
      const unhandledPayload = clone(syntheticCourseProcess);
      unhandledPayload.courseProcess.checkpointGradeTrees[0].categories[0].items.push({
        commentAreaId: "999999999999999999999999",
        required: true,
        scorePart: null,
      });
      const curUnhandled = clone(baseWithCp);
      curUnhandled.courseProcesses[fpClean.courseProcessKey] =
        extractCourseProcessFingerprint(unhandledPayload)!;
      const rUnhandled = diffWeeklySnapshots(baseWithCp, curUnhandled, []);
      assert.equal(rUnhandled.verdict, "CRITICAL_BREAK");
      assert.ok(rUnhandled.findings.some((f) => f.code === "UNHANDLED_REQUIRED_CHECKPOINT_AREA"));

      // Case 5c: LMS changes question count 10 -> 12 & Demo maxScore 5 -> 10 -> CRITICAL_BREAK
      const schemaShiftPayload = clone(syntheticCourseProcess);
      schemaShiftPayload.courseProcess.checkpointSessions[0].checkpointCommentArea.checkpoint.questions.push(
        { id: "q_10", grade: 0.5 },
        { id: "q_11", grade: 0.5 }
      );
      schemaShiftPayload.courseProcess.finalSession.demoScore.commentAreas[0].demo[0].maxScore = 7.5;
      const curShift = clone(baseWithCp);
      curShift.courseProcesses[fpClean.courseProcessKey] =
        extractCourseProcessFingerprint(schemaShiftPayload)!;
      const rShift = diffWeeklySnapshots(baseWithCp, curShift, []);
      assert.equal(rShift.verdict, "CRITICAL_BREAK");
      assert.ok(rShift.findings.some((f) => f.code === "CHECKPOINT_SCORE_SCHEMA_CHANGED"));
      assert.ok(rShift.findings.some((f) => f.code === "FINAL_DEMO_SCHEMA_CHANGED"));

      // Case 5d (P1-3): Removed checkpointSessions, shifted gradeFrom (0->1), shifted single-option rateValues ([0]->[5])
      const removedSess = clone(baseWithCp);
      removedSess.courseProcesses[fpClean.courseProcessKey].checkpointSessions = [];
      const rRemSess = diffWeeklySnapshots(baseWithCp, removedSess, []);
      assert.equal(rRemSess.verdict, "CRITICAL_BREAK");
      assert.ok(rRemSess.findings.some((f) => f.code === "CHECKPOINT_SESSION_SLOT_REMOVED"));

      const shiftedRangeSurvey = clone(baseWithCp);
      shiftedRangeSurvey.courseProcesses[fpClean.courseProcessKey].checkpointSessions[0].checkpointGradeFrom = 1;
      shiftedRangeSurvey.courseProcesses[fpClean.courseProcessKey].checkpointSessions[0].requiredOtherRateAreas[0].rateValues = [5];
      const rShiftRange = diffWeeklySnapshots(baseWithCp, shiftedRangeSurvey, []);
      assert.equal(rShiftRange.verdict, "CRITICAL_BREAK");
      assert.ok(rShiftRange.findings.some((f) => f.code === "CHECKPOINT_SCORE_SCHEMA_CHANGED"));
      assert.ok(rShiftRange.findings.some((f) => f.code === "CHECKPOINT_REQUIRED_SURVEY_VALUE_CHANGED"));

      // Case 5e (P2-1): CP-01 null coercion, CP-02 direct required non-RATE, CP-03 extra required CONTENT, CP-04 unknown scorePart
      const advCpPayload = clone(syntheticCourseProcess);
      advCpPayload.courseProcess.checkpointSessions.push(null as any);
      advCpPayload.courseProcess.checkpointSessions[0].checkpointCommentArea.checkpoint.questions.push({
        id: "q_null",
        grade: null as any,
      });
      advCpPayload.courseProcess.checkpointSessions[0].otherComments.push(
        { id: "888888888888888888888801", name: "Extra Select", type: "SELECT", isRequired: true, rates: [] },
        { id: "888888888888888888888802", name: "Nhận xét bài thi nói", type: "CONTENT", isRequired: true, rates: [] }
      );
      advCpPayload.courseProcess.checkpointGradeTrees[0].categories[0].items.push({
        commentAreaId: "668e2f99e71f90e7630d4593",
        required: true,
        scorePart: "ORAL_EXAM",
      });
      const fpAdv = extractCourseProcessFingerprint(advCpPayload)!;
      assert.equal(fpAdv.checkpointSessions.length, 1, "null checkpointSessions entry must be filtered");
      assert.deepEqual(fpAdv.checkpointSessions[0].checkpointQuestionGrades, [0.5], "null grade must not coerce to 0");
      assert.ok(fpAdv.checkpointSessions[0].unhandledRequiredTreeAreaHints.some((h) => h.includes("SELECT:Extra Select")));
      assert.ok(fpAdv.checkpointSessions[0].unhandledRequiredTreeAreaHints.some((h) => h.includes("NON_GENERAL_CONTENT")));
      assert.ok(fpAdv.checkpointSessions[0].unhandledRequiredTreeAreaHints.some((h) => h.includes("SCORE_PART:ORAL_EXAM")));

      // Case 5f (P1-3): Baseline courseProcess missing & variant divergence
      const missingCp = clone(baseWithCp);
      missingCp.courseProcesses = {};
      const rMissingCp = diffWeeklySnapshots(baseWithCp, missingCp, []);
      assert.equal(rMissingCp.verdict, "INCOMPLETE");
      assert.ok(rMissingCp.findings.some((f) => f.code === "BASELINE_COURSE_PROCESS_MISSING"));

      const divCp = clone(baseWithCp);
      divCp.courseProcessDivergences = [fpClean.courseProcessKey];
      const rDivCp = diffWeeklySnapshots(baseWithCp, divCp, []);
      assert.equal(rDivCp.verdict, "DRIFT_DETECTED");
      assert.ok(rDivCp.findings.some((f) => f.code === "COURSE_PROCESS_VARIANT_DIVERGENCE"));
    });

    // [D06] Adversarial BTVN & Identity & Session 14 Letter Macro drift (v3.9.49/v3.9.55/v3.9.41 guards)
    await check("[D06] Detects IN_PROGRESS missing submittedCount, new status, non-24-hex roster & missing letter macro", () => {
      const badBtvn = clone(baseSnap);
      badBtvn.submissionMatrix = {
        ...badBtvn.submissionMatrix!,
        unknownStatuses: ["AUTO_GRADED_V2"],
        inProgressTotal: 4,
        inProgressMissingSubmittedCount: 2,
        studentsInspected: 6,
        studentsWithHex24Id: 3,
      };
      badBtvn.session14 = {
        ...badBtvn.session14!,
        missingRequiredLetterMacros: ["@futureDirection"],
      };
      const res = diffWeeklySnapshots(baseSnap, badBtvn, []);
      assert.equal(res.verdict, "CRITICAL_BREAK");
      assert.ok(res.findings.some((f) => f.code === "NEW_UNKNOWN_SUBMISSION_STATUS" && f.severity === "WARNING"));
      assert.ok(res.findings.some((f) => f.code === "IN_PROGRESS_MISSING_SUBMITTED_COUNT" && f.severity === "CRITICAL"));
      assert.ok(res.findings.some((f) => f.code === "ROSTER_HEX24_IDENTITY_DRIFT" && f.severity === "CRITICAL"));
      assert.ok(res.findings.some((f) => f.code === "MISSING_REQUIRED_LETTER_MACROS" && f.severity === "CRITICAL"));
    });

    // [D07] Local running classes readiness audit on isolated temp SQLite DB
    await check("[D07] auditLocalRunningClassesReadiness catches missing class ID, unbound STU_*, bad/conflict/dup 24-hex", () => {
      const localDir = path.join(tempRoot, "local-readiness");
      fs.mkdirSync(localDir, { recursive: true });
      const runningPath = path.join(localDir, "running_classes.json");
      const mapPath = path.join(localDir, "lms_class_ids.json");
      const dbPath = path.join(localDir, "test.db");

      fs.writeFileSync(
        runningPath,
        JSON.stringify([
          { code: "TEST-OK01" },
          { code: "TEST-UNBOUND02" },
          { code: "TEST-DUP-CONFLICT03" },
          { code: "TEST-UNMAPPED04" },
        ])
      );
      fs.writeFileSync(
        mapPath,
        JSON.stringify({
          "TEST-OK01": "680000000000000000000001",
          "TEST-UNBOUND02": "680000000000000000000002",
          "TEST-DUP-CONFLICT03": "680000000000000000000003",
        })
      );

      const db = new Database(dbPath);
      db.exec(`
        CREATE TABLE students (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          studentId TEXT NOT NULL,
          classId TEXT NOT NULL,
          fullName TEXT NOT NULL,
          isActive INTEGER NOT NULL DEFAULT 1,
          lmsStudentId TEXT NOT NULL DEFAULT ''
        );
      `);
      const ins = db.prepare(
        "INSERT INTO students (studentId, classId, fullName, isActive, lmsStudentId) VALUES (?, ?, ?, ?, ?)"
      );
      ins.run("STU_OK_1", "TEST-OK01", "Student One", 1, "68d8ff9664c084001cf4f78f");
      ins.run("STU_UNBOUND_1", "TEST-UNBOUND02", "Student Two", 1, "");
      ins.run("STU_INACTIVE_IGNORED", "TEST-OK01", "Dropped Student", 0, "");
      ins.run("68d8ff9664c084001cf4f701", "TEST-DUP-CONFLICT03", "Student Three", 1, "68d8ff9664c084001cf4f702");
      ins.run("STU_DUP_A", "TEST-DUP-CONFLICT03", "Student Four", 1, "68D8FF9664C084001CF4F702");
      ins.run("STU_BAD_HEX", "TEST-DUP-CONFLICT03", "Student Five", 1, "not-a-hex-id");
      db.close();

      const report = auditLocalRunningClassesReadiness({
        runningClassesPath: runningPath,
        lmsClassIdsPath: mapPath,
        dbPath,
      });

      assert.equal(report.checkedRunningClasses, 4);
      assert.equal(report.readyClasses, 1);
      assert.ok(report.issues.some((i) => i.classCode === "TEST-UNBOUND02" && i.code === "UNBOUND_STU_STUDENTS"));
      assert.ok(report.issues.some((i) => i.classCode === "TEST-DUP-CONFLICT03" && i.code === "CONFLICTING_LMS_STUDENT_ID"));
      assert.ok(report.issues.some((i) => i.classCode === "TEST-DUP-CONFLICT03" && i.code === "DUPLICATE_LMS_STUDENT_ID"));
      assert.ok(report.issues.some((i) => i.classCode === "TEST-DUP-CONFLICT03" && i.code === "INVALID_LMS_STUDENT_ID"));
      assert.ok(report.issues.some((i) => i.classCode === "TEST-UNMAPPED04" && i.code === "MISSING_LMS_CLASS_ID"));
      assert.ok(report.issues.some((i) => i.classCode === "TEST-UNMAPPED04" && i.code === "UNSYNCED_EMPTY_ROSTER"));
    });

    // [D08] Zero-PII Baseline Writer blocks leaked snapshots & writes clean ones atomically + Vietnamese report format
    await check("[D08] writeSanitizedBaseline blocks PII/secret leaks and writes clean baseline atomically", () => {
      const leakySnap = clone(baseSnap);
      leakySnap.courseProcesses["LEAKED"] = {
        courseProcessKey: "teacher@mindx.edu.vn",
        defaultCommentAreaTypes: [],
        rankLabels: [],
        rankThresholdCount: 0,
        checkpointSessions: [],
        finalDemoQuestionCount: 0,
        finalDemoTotalMaxScore: null,
        finalEvaluationRateCount: 0,
      };
      const blockedPath = path.join(tempRoot, "blocked-baseline.json");
      assert.throws(
        () =>
          writeSanitizedBaseline({
            baselinePath: blockedPath,
            snapshot: leakySnap,
            forbiddenLiterals: [],
          }),
        /PII\/Secret Leak Blocked/
      );
      assert.equal(fs.existsSync(blockedPath), false, "Blocked baseline must NEVER be written");

      const okPath = path.join(tempRoot, "clean-baseline.json");
      writeSanitizedBaseline({
        baselinePath: okPath,
        snapshot: baseSnap,
        forbiddenLiterals: collectLocalForbiddenLiterals(REPO_ROOT),
      });
      assert.equal(fs.existsSync(okPath), true);
      const writtenText = fs.readFileSync(okPath, "utf8");
      assert.deepEqual(
        scanFixtureTextForLeaks("clean-baseline.json", writtenText, collectLocalForbiddenLiterals(REPO_ROOT)),
        []
      );

      const formatted = formatVietnameseDriftReport({
        verdict: "STABLE",
        exitCode: 0,
        scannedAt: baseSnap.capturedAt,
        baselineFound: true,
        baselineCapturedAt: baseSnap.capturedAt,
        baselineUpdated: false,
        durationMs: 1234,
        findings: [],
        probeErrors: [],
        localReadiness: { checkedRunningClasses: 10, readyClasses: 9, issues: [] },
        snapshot: baseSnap,
      });
      assert.ok(formatted.includes("VERDICT: STABLE (exit 0)"));
      assert.ok(formatted.includes("BÁO CÁO QUÉT THAY ĐỔI MINDX LMS"));
    });

    // [D09] If live baseline exists in repo, verify 0 PII/secrets & valid schema
    await check("[D09] Repo baseline (if present) passes zero-PII/zero-secret scan", () => {
      const repoBaseline = path.join(REPO_ROOT, DEFAULT_BASELINE_REL_PATH);
      if (!fs.existsSync(repoBaseline)) {
        console.log("    (info: repo baseline not yet generated; skipped until --update-baseline)");
        return;
      }
      const raw = fs.readFileSync(repoBaseline, "utf8");
      const parsed = JSON.parse(raw) as WeeklyStructuralSnapshot;
      assert.equal(parsed.schemaVersion, 1);
      assert.equal(parsed.anonymized, true);
      const leaks = scanFixtureTextForLeaks(
        path.basename(repoBaseline),
        raw,
        collectLocalForbiddenLiterals(REPO_ROOT)
      );
      assert.deepEqual(leaks, [], `PII/secret leak in repo baseline: ${JSON.stringify(leaks)}`);
    });

    // [D10] P1-1 & P2-3: Session 14 silent works=null / letters=ERROR|INCOMPLETE / partial missing demoQuestions
    await check("[D10] Detects Session 14 works=null, letters=ERROR/INCOMPLETE, slotCount drift & partial demoQuestions drop", () => {
      const brokenS14 = extractSession14Fingerprint({
        liveClassDoc: { slots: [] },
        worksResult: { works: null, error: "GraphQL schema error" },
        lettersResult: { status: "ERROR", letters: [], error: "Cannot query field" },
      });
      assert.equal(brokenS14.studentWorksFetchOk, false);
      assert.equal(brokenS14.studentWorksHasExpectedFields, false);

      const curBrokenS14 = clone(baseSnap);
      curBrokenS14.session14 = brokenS14;
      const r1 = diffWeeklySnapshots(baseSnap, curBrokenS14, []);
      assert.equal(r1.verdict, "CRITICAL_BREAK");
      assert.ok(r1.findings.some((f) => f.code === "STUDENT_WORKS_FETCH_FAILED"));
      assert.ok(r1.findings.some((f) => f.code === "STUDENT_LETTERS_FETCH_ERROR"));
      assert.ok(r1.findings.some((f) => f.code === "SESSION14_SLOT_COUNT_DRIFT"));

      const incompLetters = clone(baseSnap);
      incompLetters.session14 = {
        ...incompLetters.session14!,
        studentLettersFetchStatus: "INCOMPLETE",
        demoRecordsObserved: 2,
        demoMissingQuestionsCount: 1,
      };
      const r2 = diffWeeklySnapshots(baseSnap, incompLetters, []);
      assert.equal(r2.verdict, "DRIFT_DETECTED");
      assert.ok(r2.findings.some((f) => f.code === "STUDENT_LETTERS_FETCH_INCOMPLETE"));
      assert.ok(r2.findings.some((f) => f.code === "DEMO_QUESTIONS_MISSING_ON_SESSION14"));
    });

    // [D11] P1-3 & P2-3: Empty/collapsed submissionMatrix, null entries, negative submittedCount & stage collision
    await check("[D11] Detects collapsed submissionMatrix, non-object entries, negative submittedCount & stage collision", () => {
      const emptyMat = extractSubmissionMatrixFingerprint([null, undefined, "bad" as any]);
      assert.equal(emptyMat.classesProbed, 0);

      const curEmpty = clone(baseSnap);
      curEmpty.submissionMatrix = {
        ...emptyMat,
        classesProbed: 1,
      };
      const rEmpty = diffWeeklySnapshots(baseSnap, curEmpty, []);
      assert.equal(rEmpty.verdict, "CRITICAL_BREAK");
      assert.ok(rEmpty.findings.some((f) => f.code === "SUBMISSION_MATRIX_ROSTER_COLLAPSED"));
      assert.ok(rEmpty.findings.some((f) => f.code === "CHECKPOINT_LESSONS_DISAPPEARED"));
      assert.ok(rEmpty.findings.some((f) => f.code === "SUBMISSION_MATRIX_EMPTY"));

      const badMat = extractSubmissionMatrixFingerprint([
        {
          lessons: [
            { id: "l1", name: "Bài kiểm tra định kỳ lần 1 - CP1", type: "CHECKPOINT" },
            { id: "l2", name: "Bài kiểm tra định kỳ lần 1 - CP1 (dup)", type: "CHECKPOINT" },
          ],
          students: [{ id: "68d8ff9664c084001cf4f78f", studentUid: "68d904fba0a210baba646eb7" }],
          submissions: [{ status: "IN_PROGRESS", type: "UPLOAD_FILE", submittedCount: -1 }],
        },
      ]);
      assert.equal(badMat.checkpointSelectorBrokenCount, 1, "duplicate CP1 stage collision must flag broken");
      assert.equal(badMat.inProgressMissingSubmittedCount, 1, "negative submittedCount must flag missing/invalid");
    });

    // [D12] P2-2 & P2-4: Missing DB / missing students table / effective 24-hex dup / malformed baseline
    await check("[D12] Local readiness fails closed on missing DB/table & catches raw-24hex vs bound dup + malformed baseline", () => {
      const localDir = path.join(tempRoot, "local-p22");
      fs.mkdirSync(localDir, { recursive: true });
      const runningPath = path.join(localDir, "running_classes.json");
      const mapPath = path.join(localDir, "lms_class_ids.json");
      fs.writeFileSync(runningPath, JSON.stringify([{ code: "TEST-NO-DB" }]));
      fs.writeFileSync(mapPath, JSON.stringify({ "TEST-NO-DB": "680000000000000000000001" }));

      // Missing DB file -> readyClasses MUST be 0 (not 1!)
      const missingDbRes = auditLocalRunningClassesReadiness({
        runningClassesPath: runningPath,
        lmsClassIdsPath: mapPath,
        dbPath: path.join(localDir, "does-not-exist.db"),
      });
      assert.equal(missingDbRes.readyClasses, 0);
      assert.ok(missingDbRes.issues.some((i) => i.code === "DB_UNAVAILABLE"));

      // DB without students table -> must NOT crash, readyClasses=0
      const emptyDbPath = path.join(localDir, "empty.db");
      const emptyDb = new Database(emptyDbPath);
      emptyDb.exec("CREATE TABLE other_table (id INTEGER);");
      emptyDb.close();
      const noTableRes = auditLocalRunningClassesReadiness({
        runningClassesPath: runningPath,
        lmsClassIdsPath: mapPath,
        dbPath: emptyDbPath,
      });
      assert.equal(noTableRes.readyClasses, 0);
      assert.ok(noTableRes.issues.some((i) => i.code === "DB_UNAVAILABLE"));

      // Cross-format duplicate (Row1 studentId=24hex lms="" vs Row2 studentId=STU_ lms=same 24hex) + isActive=NULL
      const dupDbPath = path.join(localDir, "dup.db");
      const dupDb = new Database(dupDbPath);
      dupDb.exec(`
        CREATE TABLE students (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          studentId TEXT NOT NULL,
          classId TEXT NOT NULL,
          fullName TEXT NOT NULL,
          isActive INTEGER,
          lmsStudentId TEXT NOT NULL DEFAULT ''
        );
      `);
      dupDb
        .prepare("INSERT INTO students (studentId, classId, fullName, isActive, lmsStudentId) VALUES (?, ?, ?, ?, ?)")
        .run("68d8ff9664c084001cf4f799", "TEST-NO-DB", "Student A", null, "");
      dupDb
        .prepare("INSERT INTO students (studentId, classId, fullName, isActive, lmsStudentId) VALUES (?, ?, ?, ?, ?)")
        .run("STU_CROSS_DUP", "TEST-NO-DB", "Student B", 1, "68D8FF9664C084001CF4F799");
      dupDb.close();
      const crossDupRes = auditLocalRunningClassesReadiness({
        runningClassesPath: runningPath,
        lmsClassIdsPath: mapPath,
        dbPath: dupDbPath,
      });
      assert.equal(crossDupRes.readyClasses, 0);
      assert.ok(crossDupRes.issues.some((i) => i.code === "DUPLICATE_LMS_STUDENT_ID"));

      // P2-4: malformed baseline `{}` must not crash diffWeeklySnapshots
      const malformedRes = diffWeeklySnapshots({} as any, clone(baseSnap), []);
      assert.equal(malformedRes.verdict, "STABLE");
    });

    // [D13] Skips TRANSFERRED_OUT classes and dismissed SUBSTITUTE classes from readiness checks
    await check("[D13] auditLocalRunningClassesReadiness skips TRANSFERRED_OUT & dismissed SUBSTITUTE classes", () => {
      const localDir = path.join(tempRoot, "local-xfer");
      fs.mkdirSync(localDir, { recursive: true });
      const runningPath = path.join(localDir, "running_classes.json");
      const mapPath = path.join(localDir, "lms_class_ids.json");
      const subPath = path.join(localDir, "substitute_classes.json");
      const dbPath = path.join(localDir, "xfer.db");

      fs.writeFileSync(
        runningPath,
        JSON.stringify([
          { code: "TEST-MAIN01" },
          { code: "TEST-XFER02" },
          { code: "TEST-SUB03" },
        ])
      );
      fs.writeFileSync(
        mapPath,
        JSON.stringify({
          "TEST-MAIN01": "680000000000000000000001",
          "TEST-XFER02": "680000000000000000000002",
        })
      );
      fs.writeFileSync(
        subPath,
        JSON.stringify({
          "TEST-XFER02": {
            classCode: "TEST-XFER02",
            role: "TRANSFERRED_OUT",
            isTransferredOut: true,
            dismissed: false,
          },
          "TEST-SUB03": {
            classCode: "TEST-SUB03",
            role: "SUBSTITUTE",
            isSubstitute: true,
            dismissed: true,
          },
        })
      );

      const db = new Database(dbPath);
      db.exec(`
        CREATE TABLE students (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          studentId TEXT NOT NULL,
          classId TEXT NOT NULL,
          fullName TEXT NOT NULL,
          isActive INTEGER NOT NULL DEFAULT 1,
          lmsStudentId TEXT NOT NULL DEFAULT ''
        );
      `);
      const ins = db.prepare(
        "INSERT INTO students (studentId, classId, fullName, isActive, lmsStudentId) VALUES (?, ?, ?, ?, ?)"
      );
      ins.run("STU_MAIN_1", "TEST-MAIN01", "Student Main", 1, "68d8ff9664c084001cf4f701");
      ins.run("STU_XFER_1", "TEST-XFER02", "Student Xfer", 1, "");
      db.close();

      const res = auditLocalRunningClassesReadiness({
        runningClassesPath: runningPath,
        lmsClassIdsPath: mapPath,
        dbPath,
        substituteClassesPath: subPath,
      });
      assert.equal(res.checkedRunningClasses, 1);
      assert.equal(res.readyClasses, 1);
      assert.equal(res.issues.length, 0);
      assert.deepEqual(res.skippedTransferredClasses, ["TEST-XFER02", "TEST-SUB03"]);

      const formatted = formatVietnameseDriftReport({
        verdict: "STABLE",
        exitCode: 0,
        scannedAt: baseSnap.capturedAt,
        baselineFound: true,
        baselineCapturedAt: baseSnap.capturedAt,
        baselineUpdated: false,
        durationMs: 1000,
        findings: [],
        probeErrors: [],
        localReadiness: res,
        snapshot: baseSnap,
      });
      assert.ok(formatted.includes("Đã tự bỏ qua 2 lớp đã chuyển GV/ẩn: TEST-XFER02, TEST-SUB03."));
    });

    console.log(`\n✅ PASS ${passed}/13 Weekly LMS Drift Scanner tests.`);
  } finally {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  }
}

run().catch((err) => {
  console.error("❌ Weekly LMS drift scanner tests failed:", err);
  process.exit(1);
});
