/**
 * ISOLATED REGRESSION SUITE — v3.9.63
 * Verifies cleanup of superseded deactivated legacy unbound `STU_*` rows in `ScoreScraper`
 * (`processAndPersistScrapedGqlData` + `extractReportCardSnapshotFromGql`),
 * homonym `crmInfo` theft prevention, bound `STU_*` immutable `lmsStudentId` matching,
 * and clean `lookupPreviousSessionUnsubmittedBtvn` (`0` false `EXTRA_ACTIVE_STUDENT_ON_LMS`).
 *
 * 100% isolated inside `os.tmpdir()` (zero touches to live `data/`, `playwright-auth/`, or network).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3963-legacy-stu-"));
const tempConfigDir = path.join(tempDir, "config");
const tempTokenDir = path.join(tempDir, "tokens");
const tempLmsClassIdsPath = path.join(tempDir, "lms_class_ids.json");
const tempRunningClassesPath = path.join(tempDir, "running_classes.json");
fs.mkdirSync(tempConfigDir, { recursive: true });
fs.mkdirSync(tempTokenDir, { recursive: true });

process.env.MINDX_DB_PATH = path.join(tempDir, "test_v3963.db");
process.env.MINDX_DATA_DIR = tempDir;
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_LMS_TOKEN_DIR = tempTokenDir;
process.env.MINDX_LMS_CLASS_IDS_PATH = tempLmsClassIdsPath;
process.env.MINDX_RUNNING_CLASSES_PATH = tempRunningClassesPath;
process.env.MINDX_LMS_API_READ = "true";
process.env.ALLOWED_LOCAL_DIRS = tempDir;

const hex = (n: number) => n.toString(16).padStart(24, "0");

async function main() {
  console.log("=== [v3.9.63] TEST SUPERSEDED LEGACY STU_* DEDUP & CRM THEFT GUARD ===");

  const {
    closeDb,
    studentRepo,
    scoreMatrixRepo,
    reportCardRepo,
    session14EvalRepo,
  } = await import("../src/lib/db/sqlite");
  const scrapeMod = await import("../src/lib/playwright/scrape-scores");
  const { ScoreScraper } = scrapeMod;
  const { lookupPreviousSessionUnsubmittedBtvn } = await import(
    "../src/lib/homework/lms-btvn-lookup"
  );

  try {
    // -----------------------------------------------------------------------
    // [S1] Unit tests for `filterSupersededLegacyUnboundStudents`
    // -----------------------------------------------------------------------
    console.log("\n[S1] Kiểm tra hàm filterSupersededLegacyUnboundStudents...");
    const filterFn = scrapeMod.filterSupersededLegacyUnboundStudents;
    assert.equal(
      typeof filterFn,
      "function",
      "[S1] scrape-scores.ts must export filterSupersededLegacyUnboundStudents"
    );

    const unitRows: any[] = [
      // Canonical active 24-hex + superseded inactive unbound STU_*
      { studentId: hex(0x101), lmsStudentId: hex(0x101), classId: "CLS", fullName: "Nguyễn Văn Một", isActive: 1 },
      { studentId: "STU_CLS_NGUYEN_VAN_MOT", lmsStudentId: "", classId: "CLS", fullName: "Nguyễn Văn Một", isActive: 0 },
      // Canonical DROPPED 24-hex + superseded inactive unbound STU_*
      { studentId: hex(0x102), lmsStudentId: hex(0x102), classId: "CLS", fullName: "Trần Thị Hai", isActive: 0 },
      { studentId: "STU_CLS_TRAN_THI_HAI", lmsStudentId: "", classId: "CLS", fullName: "Trần Thị Hai", isActive: 0 },
      // Pre-migration active unbound STU_* (must be preserved)
      { studentId: "STU_CLS_LE_VAN_BA", lmsStudentId: "", classId: "CLS", fullName: "Lê Văn Ba", isActive: 1 },
      // Inactive unbound STU_* with NO bound/24-hex counterpart (must be preserved)
      { studentId: "STU_CLS_PHAM_THI_BON", lmsStudentId: "", classId: "CLS", fullName: "Phạm Thị Bốn", isActive: 0 },
      // Real homonym classmates with distinct 24-hex IDs (one active, one dropped) -> BOTH preserved
      { studentId: hex(0x201), lmsStudentId: hex(0x201), classId: "CLS", fullName: "Hoàng Minh Anh", isActive: 1 },
      { studentId: hex(0x202), lmsStudentId: hex(0x202), classId: "CLS", fullName: "Hoàng Minh Anh", isActive: 0 },
      // Bound STU_* row (like VT-ROB-SEMII05) -> MUST be preserved (plus inactive unbound STU_* same name is filtered)
      { studentId: "STU_CLS_DO_GIA_HUY", lmsStudentId: hex(0x301), classId: "CLS", fullName: "Đỗ Gia Huy", isActive: 1 },
      { studentId: "STU_CLS_DO_GIA_HUY_OLD", lmsStudentId: "", classId: "CLS", fullName: "Đỗ Gia Huy", isActive: 0 },
      // [P2-2] Tone-distinct Vietnamese names ("Nguyễn Hòa" vs "Nguyễn Hoa") -> BOTH MUST be preserved!
      { studentId: hex(0x401), lmsStudentId: hex(0x401), classId: "CLS", fullName: "Nguyễn Hòa", isActive: 1 },
      { studentId: "STU_CLS_NGUYEN_HOA_TONE", lmsStudentId: "", classId: "CLS", fullName: "Nguyễn Hoa", isActive: 0 },
    ];
    const keptIds = new Set(filterFn(unitRows).map((r: any) => r.studentId));
    assert.equal(keptIds.has(hex(0x101)), true, "Keep active canonical 24-hex");
    assert.equal(keptIds.has("STU_CLS_NGUYEN_VAN_MOT"), false, "Filter superseded STU_* (active replacement)");
    assert.equal(keptIds.has(hex(0x102)), true, "Keep dropped canonical 24-hex");
    assert.equal(keptIds.has("STU_CLS_TRAN_THI_HAI"), false, "Filter superseded STU_* (dropped replacement)");
    assert.equal(keptIds.has("STU_CLS_LE_VAN_BA"), true, "Preserve active unbound STU_*");
    assert.equal(keptIds.has("STU_CLS_PHAM_THI_BON"), true, "Preserve unmatched inactive unbound STU_*");
    assert.equal(keptIds.has(hex(0x201)), true, "Preserve active homonym 24-hex");
    assert.equal(keptIds.has(hex(0x202)), true, "Preserve dropped homonym 24-hex");
    assert.equal(keptIds.has("STU_CLS_DO_GIA_HUY"), true, "Preserve bound STU_* row");
    assert.equal(keptIds.has("STU_CLS_DO_GIA_HUY_OLD"), false, "Filter unbound STU_* superseded by bound STU_*");
    assert.equal(keptIds.has(hex(0x401)), true, "[P2-2] Keep canonical Nguyễn Hòa");
    assert.equal(keptIds.has("STU_CLS_NGUYEN_HOA_TONE"), true, "[P2-2] Preserve tone-distinct inactive Nguyễn Hoa");
    assert.equal(keptIds.size, 9);
    console.log("  -> PASS [S1]");

    // -----------------------------------------------------------------------
    // [S2] processAndPersistScrapedGqlData on migrated Coding class (6 active + 2 inactive + 8 STU_*)
    // -----------------------------------------------------------------------
    console.log("\n[S2] Kiểm tra processAndPersistScrapedGqlData trên lớp Coding đã nâng cấp...");
    const clsCoding = "VT-CSA99-TEST";
    const codingRoster = [
      { id: hex(0x11), uid: hex(0x1011), slug: "STUDENT_01", name: "Nguyễn Gia Bảo", active: true, hw1: "MARKED", score: 100 },
      { id: hex(0x12), uid: hex(0x1012), slug: "STUDENT_02", name: "Trần Ngọc Chi", active: true, hw1: "MARKED", score: 90 },
      { id: hex(0x13), uid: hex(0x1013), slug: "STUDENT_03", name: "Lê Minh Đức", active: true, hw1: "MARKED", score: 85 },
      { id: hex(0x14), uid: hex(0x1014), slug: "STUDENT_04", name: "Phạm Khánh Hà", active: true, hw1: "MARKED", score: 80 },
      { id: hex(0x15), uid: hex(0x1015), slug: "STUDENT_05", name: "Vũ Hoàng Khôi", active: true, hw1: "MARKED", score: 95 },
      { id: hex(0x16), uid: hex(0x1016), slug: "STUDENT_06", name: "Đặng Thu Lan", active: true, hw1: "IN_PROGRESS", score: null },
      { id: hex(0x17), uid: hex(0x1017), slug: "STUDENT_07", name: "Bùi Hải Nam", active: false, hw1: null, score: null },
      { id: hex(0x18), uid: hex(0x1018), slug: "STUDENT_08", name: "Hồ Thanh Phương", active: false, hw1: null, score: null },
    ];

    for (const s of codingRoster) {
      // Legacy deactivated unbound STU_* row
      studentRepo.upsert({
        studentId: `STU_${clsCoding}_${s.slug}`,
        lmsStudentId: "",
        classId: clsCoding,
        fullName: s.name,
        isActive: 0,
      });
      // New canonical 24-hex row
      studentRepo.upsert({
        studentId: s.id,
        lmsStudentId: s.id,
        classId: clsCoding,
        fullName: s.name,
        isActive: s.active ? 1 : 0,
      });
    }

    const codingClassById = {
      id: hex(0x9991),
      name: clsCoding,
      students: codingRoster.map((s) => ({
        activeInClass: s.active,
        student: { id: s.id, fullName: s.name },
      })),
      slots: [],
    };
    const codingSubGql = {
      lessons: [
        { id: hex(0x5001), name: "Homework 1", type: "REVIEW_AND_PRACTICE", displayOrder: 1 },
      ],
      students: codingRoster
        .filter((s) => s.active)
        .map((s) => ({
          id: s.id,
          studentUid: s.uid,
          displayName: s.name,
          lessonIds: [hex(0x5001)],
        })),
      submissions: codingRoster
        .filter((s) => s.hw1)
        .map((s, idx) => ({
          id: hex(0x6001 + idx),
          studentUid: s.uid,
          lessonId: hex(0x5001),
          category: "PRACTICE_TASK1",
          type: "UPLOAD_FILE",
          status: s.hw1,
          score: s.score,
          submittedCount: s.hw1 === "MARKED" ? 1 : 0,
        })),
    };

    const resCoding = await (ScoreScraper as any).processAndPersistScrapedGqlData({
      jobId: "test_s2_coding",
      classId: clsCoding,
      classCode: clsCoding,
      isRobotics: false,
      lmsClassId: hex(0x9991),
      classByIdGqlData: codingClassById,
      submissionGqlData: codingSubGql,
      isDrawerDomVerified: false,
      sourceLabel: "TEST_API",
    });

    assert.equal(resCoding.rows.length, 8, `Expected exactly 8 canonical rows, got ${resCoding.rows.length}`);
    assert.equal(resCoding.rows.filter((r: any) => /^STU_/i.test(r.studentId)).length, 0, "Zero STU_* ghost rows allowed");
    assert.equal(resCoding.rows.filter((r: any) => r.isActive).length, 6, "Expected 6 active rows");
    assert.equal(resCoding.rows.filter((r: any) => !r.isActive).length, 2, "Expected 2 inactive rows");

    const cachedMat = scoreMatrixRepo.findByClass(clsCoding)?.matrix;
    assert.equal(cachedMat?.rows.length, 8, "score_matrix_cache must contain 8 rows");
    assert.equal(cachedMat?.rows.filter((r: any) => /^STU_/i.test(r.studentId)).length, 0);

    const cachedRc = reportCardRepo.getOrInit(clsCoding);
    const parsedRc = JSON.parse(cachedRc.lmsSnapshotJson || "{}");
    assert.equal(parsedRc.students.length, 8, "class_report_cards must contain 8 students");
    assert.equal(parsedRc.students.filter((s: any) => /^STU_/i.test(s.studentId)).length, 0);

    // Truncated payload completeness guard must STILL fail closed when a real canonical student is missing!
    await assert.rejects(
      () =>
        (ScoreScraper as any).processAndPersistScrapedGqlData({
          jobId: "test_s2_truncated",
          classId: clsCoding,
          classCode: clsCoding,
          isRobotics: false,
          lmsClassId: hex(0x9991),
          classByIdGqlData: {
            id: hex(0x9991),
            name: clsCoding,
            students: codingClassById.students.slice(0, 5), // Missing active student #6 and dropped #7/#8
            slots: [],
          },
          submissionGqlData: {
            ...codingSubGql,
            students: codingSubGql.students.slice(0, 5),
          },
          isDrawerDomVerified: false,
          sourceLabel: "TEST_TRUNC",
        }),
      /ít hơn danh sách học viên đã đồng bộ|thiếu học viên so với danh sách lớp/i,
      "[S2] Completeness guard must still fail closed on truncated canonical roster"
    );
    console.log("  -> PASS [S2]");

    // -----------------------------------------------------------------------
    // [S5] End-to-end BTVN lookup after [S2] (cacheOnly: true) -> 0 EXTRA_ACTIVE_STUDENT_ON_LMS
    // -----------------------------------------------------------------------
    console.log("\n[S5] Kiểm tra lookupPreviousSessionUnsubmittedBtvn (cacheOnly)...");
    const btvnRes = await lookupPreviousSessionUnsubmittedBtvn({
      classId: clsCoding,
      sessionNumber: 2,
      cacheOnly: true,
    });
    assert.equal(btvnRes.status, "OK", `Expected OK, got ${btvnRes.status} (${btvnRes.statusMessage})`);
    assert.equal(
      btvnRes.needsReviewStudents.length,
      0,
      `Expected 0 needsReviewStudents, got ${JSON.stringify(btvnRes.needsReviewStudents)}`
    );
    assert.equal(btvnRes.unsubmittedStudentIds.length, 1, "Expected exactly 1 unsubmitted student");
    assert.equal(btvnRes.unsubmittedStudentIds[0], hex(0x16));
    console.log("  -> PASS [S5]");

    // -----------------------------------------------------------------------
    // [S3] extractReportCardSnapshotFromGql (Coding + Robotics) + legacy STU_* Session 14 eval
    // -----------------------------------------------------------------------
    console.log("\n[S3] Kiểm tra extractReportCardSnapshotFromGql (Coding & Robotics + Eval B14 cũ STU_*)...");
    const s14Cls = "VT-ROB-S3TEST";
    studentRepo.upsert({ studentId: "STU_VT-ROB-S3TEST_NGUYEN_MINH_QUAN", lmsStudentId: "", classId: s14Cls, fullName: "Nguyễn Minh Quân", isActive: 0 });
    studentRepo.upsert({ studentId: hex(0x31), lmsStudentId: hex(0x31), classId: s14Cls, fullName: "Nguyễn Minh Quân", isActive: 1 });
    studentRepo.upsert({ studentId: "STU_VT-ROB-S3TEST_TRAN_GIA_HAN", lmsStudentId: "", classId: s14Cls, fullName: "Trần Gia Hân", isActive: 0 });
    studentRepo.upsert({ studentId: hex(0x32), lmsStudentId: hex(0x32), classId: s14Cls, fullName: "Trần Gia Hân", isActive: 0 });

    session14EvalRepo.saveDraft({
      classId: s14Cls,
      studentId: "STU_VT-ROB-S3TEST_NGUYEN_MINH_QUAN",
      demoScores: {
        design: 4.5,
        functionality: 4.5,
        creativity: 4.5,
        presentation: 4.5,
        qa: 4.5,
      } as any,
      learnedFromMindx: "Hoàn thành tốt dự án cuối khóa",
      teacherNote: "Kiểm thử gắn eval cũ STU_*",
    });
    const savedS14 = session14EvalRepo.findOne(s14Cls, "STU_VT-ROB-S3TEST_NGUYEN_MINH_QUAN");
    assert.ok(savedS14 && savedS14.demoTotalScore > 0, "Seeded legacy Session 14 eval must have demoTotalScore > 0");

    const existingRob = studentRepo.findByClass(s14Cls, false);
    const s14Evals = session14EvalRepo.findByClass(s14Cls);
    const robSnap = ScoreScraper.extractReportCardSnapshotFromGql({
      classId: s14Cls,
      classCode: s14Cls,
      lmsClassId: hex(0x9992),
      isRobotics: true,
      classByIdGqlData: {
        id: hex(0x9992),
        name: s14Cls,
        students: [
          { activeInClass: true, student: { id: hex(0x31), fullName: "Nguyễn Minh Quân" } },
          { activeInClass: false, student: { id: hex(0x32), fullName: "Trần Gia Hân" } },
        ],
        slots: [],
      },
      existingStudents: existingRob,
      session14Evals: s14Evals,
    });
    assert.equal(robSnap.students.length, 2, `Robotics snapshot expected 2 rows, got ${robSnap.students.length}`);
    assert.equal(robSnap.students.filter((s) => /^STU_/i.test(s.studentId)).length, 0);
    const robActive = robSnap.students.find((s) => s.studentId === hex(0x31));
    assert.ok(robActive && robActive.isActive === true);
    assert.equal(
      robActive.stageScores.finalProduct,
      savedS14.demoTotalScore,
      `Legacy STU_* Session 14 evaluation must still attach to canonical student (got ${robActive.stageScores.finalProduct}, expected ${savedS14.demoTotalScore})`
    );
    const robDropped = robSnap.students.find((s) => s.studentId === hex(0x32));
    assert.ok(robDropped && robDropped.isActive === false);

    // Coding snapshot directly with raw existingStudents
    const existingCodingRaw = studentRepo.findByClass(clsCoding, false);
    const codingSnap = ScoreScraper.extractReportCardSnapshotFromGql({
      classId: clsCoding,
      classCode: clsCoding,
      lmsClassId: hex(0x9991),
      isRobotics: false,
      submissionGqlData: codingSubGql,
      classByIdGqlData: codingClassById,
      existingStudents: existingCodingRaw,
      session14Evals: [],
    });
    assert.equal(codingSnap.students.length, 8);
    assert.equal(codingSnap.students.filter((s) => /^STU_/i.test(s.studentId)).length, 0);
    assert.equal(codingSnap.students.filter((s) => s.isActive).length, 6);
    // [P2-1] Non-slug legacy Session 14 eval ID (`STU_<CLASS>_1`) via `processAndPersistScrapedGqlData`
    // MUST remain linked via `rawExistingById` for BOTH Robotics and Coding!
    const p21RobCls = "VT-ROB-P21TEST";
    const p21RobHex = hex(0xd101);
    studentRepo.upsert({ studentId: `STU_${p21RobCls}_1`, lmsStudentId: "", classId: p21RobCls, fullName: "Nguyễn Minh Quân", isActive: 0 });
    studentRepo.upsert({ studentId: p21RobHex, lmsStudentId: p21RobHex, classId: p21RobCls, fullName: "Nguyễn Minh Quân", isActive: 1 });
    session14EvalRepo.saveDraft({
      classId: p21RobCls,
      studentId: `STU_${p21RobCls}_1`,
      demoScores: { design: 4, functionality: 4, creativity: 4, presentation: 4, qa: 4 } as any,
      learnedFromMindx: "Đạt tiến bộ rõ rệt",
    });
    const p21RobEval = session14EvalRepo.findOne(p21RobCls, `STU_${p21RobCls}_1`);
    assert.ok(p21RobEval && p21RobEval.demoTotalScore > 0);
    const p21RobRes = await (ScoreScraper as any).processAndPersistScrapedGqlData({
      jobId: "test_p21_rob",
      classId: p21RobCls,
      classCode: p21RobCls,
      isRobotics: true,
      lmsClassId: hex(0x9998),
      classByIdGqlData: {
        id: hex(0x9998),
        name: p21RobCls,
        students: [{ activeInClass: true, student: { id: p21RobHex, fullName: "Nguyễn Minh Quân" } }],
        slots: [],
      },
      submissionGqlData: null,
      isDrawerDomVerified: false,
    });
    assert.equal(p21RobRes.rows.length, 1);
    assert.equal(
      p21RobRes.reportCardSnapshot?.students?.[0]?.stageScores?.finalProduct,
      p21RobEval.demoTotalScore,
      "[P2-1 Robotics] processAndPersistScrapedGqlData must preserve non-slug STU_*_1 Session 14 eval"
    );
    const { computeFinalStage } = await import("../src/lib/report-card/report-card-calculator");
    const expectedRobFinalTotal = computeFinalStage(
      p21RobEval.demoTotalScore,
      p21RobEval.competencyTotalScore
    ).total;
    assert.equal(
      p21RobRes.rows[0].cells.ROB_FINAL_S14?.score,
      Math.round((expectedRobFinalTotal ?? 0) * 20 * 100) / 100,
      "[P2-1 Robotics] ROB_FINAL_S14.score must reflect non-slug STU_*_1 Session 14 eval"
    );

    const p21CodCls = "VT-CSA-P21TEST";
    const p21CodHex = hex(0xd201);
    const p21CodUid = hex(0xd202);
    studentRepo.upsert({ studentId: `STU_${p21CodCls}_1`, lmsStudentId: "", classId: p21CodCls, fullName: "Lê Bảo An", isActive: 0 });
    studentRepo.upsert({ studentId: p21CodHex, lmsStudentId: p21CodHex, classId: p21CodCls, fullName: "Lê Bảo An", isActive: 1 });
    session14EvalRepo.saveDraft({
      classId: p21CodCls,
      studentId: `STU_${p21CodCls}_1`,
      demoScores: { design: 5, functionality: 5, creativity: 5, presentation: 5, qa: 5 } as any,
      learnedFromMindx: "Hoàn thành xuất sắc",
    });
    const p21CodEval = session14EvalRepo.findOne(p21CodCls, `STU_${p21CodCls}_1`);
    assert.ok(p21CodEval && p21CodEval.demoTotalScore > 0);
    const p21CodRes = await (ScoreScraper as any).processAndPersistScrapedGqlData({
      jobId: "test_p21_cod",
      classId: p21CodCls,
      classCode: p21CodCls,
      isRobotics: false,
      lmsClassId: hex(0x9997),
      classByIdGqlData: {
        id: hex(0x9997),
        name: p21CodCls,
        students: [{ activeInClass: true, student: { id: p21CodHex, fullName: "Lê Bảo An" } }],
        slots: [],
      },
      submissionGqlData: {
        lessons: [{ id: hex(0x5091), name: "Homework 1", type: "REVIEW_AND_PRACTICE", displayOrder: 1 }],
        students: [{ id: p21CodHex, studentUid: p21CodUid, displayName: "Lê Bảo An", lessonIds: [hex(0x5091)] }],
        submissions: [
          { id: hex(0x6091), studentUid: p21CodUid, lessonId: hex(0x5091), category: "PRACTICE_TASK1", type: "UPLOAD_FILE", status: "MARKED", score: 100, submittedCount: 1 },
        ],
      },
      isDrawerDomVerified: false,
    });
    assert.equal(p21CodRes.reportCardSnapshot?.students?.length, 1);
    assert.equal(
      p21CodRes.reportCardSnapshot?.students?.[0]?.stageScores?.finalProduct,
      p21CodEval.demoTotalScore,
      "[P2-1 Coding] processAndPersistScrapedGqlData must preserve non-slug STU_*_1 Session 14 eval"
    );
    console.log("  -> PASS [S3]");

    // -----------------------------------------------------------------------
    // [S4] Homonym `crmInfo` theft prevention (`64aa...` active vs `64bb...` inactive)
    // -----------------------------------------------------------------------
    console.log("\n[S4] Kiểm tra chống đánh cắp crmInfo với 2 học viên thật trùng tên...");
    const clsHom = "VT-JSA99-HOM";
    const homActiveId = hex(0xaa01);
    const homActiveUid = hex(0xab01);
    const homInactiveId = hex(0xbb02);
    studentRepo.upsert({ studentId: homActiveId, lmsStudentId: homActiveId, classId: clsHom, fullName: "Nguyễn Văn An", isActive: 1 });
    studentRepo.upsert({ studentId: homInactiveId, lmsStudentId: homInactiveId, classId: clsHom, fullName: "Nguyễn Văn An", isActive: 0 });
    studentRepo.upsert({ studentId: "STU_VT-JSA99-HOM_NGUYEN_VAN_AN", lmsStudentId: "", classId: clsHom, fullName: "Nguyễn Văn An", isActive: 0 });

    const homClassById = {
      id: hex(0x9993),
      name: clsHom,
      students: [{ activeInClass: true, student: { id: homActiveId, fullName: "Nguyễn Văn An" } }],
      slots: [],
    };
    const homSubGql = {
      lessons: [{ id: hex(0x5011), name: "Homework 1", type: "REVIEW_AND_PRACTICE", displayOrder: 1 }],
      students: [{ id: homActiveId, studentUid: homActiveUid, displayName: "Nguyễn Văn An", lessonIds: [hex(0x5011)] }],
      submissions: [
        { id: hex(0x6011), studentUid: homActiveUid, lessonId: hex(0x5011), category: "PRACTICE_TASK1", type: "UPLOAD_FILE", status: "MARKED", score: 100, submittedCount: 1 },
      ],
    };

    const homMat = await (ScoreScraper as any).processAndPersistScrapedGqlData({
      jobId: "test_s4_hom",
      classId: clsHom,
      classCode: clsHom,
      isRobotics: false,
      lmsClassId: hex(0x9993),
      classByIdGqlData: homClassById,
      submissionGqlData: homSubGql,
      isDrawerDomVerified: false,
    });
    assert.equal(homMat.rows.length, 2, `Expected 2 distinct 24-hex homonym rows, got ${homMat.rows.length}`);
    const rowHomActive = homMat.rows.find((r: any) => r.studentId === homActiveId);
    const rowHomInactive = homMat.rows.find((r: any) => r.studentId === homInactiveId);
    assert.equal(rowHomActive?.isActive, true, "Active homonym must stay active");
    assert.equal(rowHomInactive?.isActive, false, "Dropped homonym MUST stay inactive and NOT steal active crmInfo");

    const homSnap = ScoreScraper.extractReportCardSnapshotFromGql({
      classId: clsHom,
      classCode: clsHom,
      lmsClassId: hex(0x9993),
      isRobotics: false,
      submissionGqlData: homSubGql,
      classByIdGqlData: homClassById,
      existingStudents: studentRepo.findByClass(clsHom, false),
      session14Evals: [],
    });
    assert.equal(homSnap.students.length, 2);
    assert.equal(homSnap.students.find((s) => s.studentId === homActiveId)?.isActive, true);
    assert.equal(homSnap.students.find((s) => s.studentId === homInactiveId)?.isActive, false);
    console.log("  -> PASS [S4]");

    // -----------------------------------------------------------------------
    // [S6] Bound STU_* row (`studentId = "STU_..."`, `lmsStudentId = "<24-hex>"`) matches cleanly without dup
    // -----------------------------------------------------------------------
    console.log("\n[S6] Kiểm tra dòng STU_* đã gắn lmsStudentId 24-hex...");
    const clsBound = "VT-CSI99-BND";
    const boundHexId = hex(0xcc01);
    const boundHexUid = hex(0xcd01);
    const boundStuId = "STU_VT-CSI99-BND_DO_THANH_TAM";
    studentRepo.upsert({ studentId: boundStuId, lmsStudentId: boundHexId, classId: clsBound, fullName: "Đỗ Thanh Tâm", isActive: 1 });
    studentRepo.upsert({ studentId: "STU_VT-CSI99-BND_DO_THANH_TAM_LEGACY", lmsStudentId: "", classId: clsBound, fullName: "Đỗ Thanh Tâm", isActive: 0 });

    const boundClassById = {
      id: hex(0x9994),
      name: clsBound,
      students: [{ activeInClass: true, student: { id: boundHexId, fullName: "Đỗ Thanh Tâm" } }],
      slots: [],
    };
    const boundSubGql = {
      lessons: [{ id: hex(0x5021), name: "Homework 1", type: "REVIEW_AND_PRACTICE", displayOrder: 1 }],
      students: [{ id: boundHexId, studentUid: boundHexUid, displayName: "Đỗ Thanh Tâm", lessonIds: [hex(0x5021)] }],
      submissions: [
        { id: hex(0x6021), studentUid: boundHexUid, lessonId: hex(0x5021), category: "PRACTICE_TASK1", type: "UPLOAD_FILE", status: "MARKED", score: 95, submittedCount: 1 },
      ],
    };

    const boundMat = await (ScoreScraper as any).processAndPersistScrapedGqlData({
      jobId: "test_s6_bound",
      classId: clsBound,
      classCode: clsBound,
      isRobotics: false,
      lmsClassId: hex(0x9994),
      classByIdGqlData: boundClassById,
      submissionGqlData: boundSubGql,
      isDrawerDomVerified: false,
    });
    assert.equal(boundMat.rows.length, 1, `Expected 1 bound STU_* row, got ${boundMat.rows.length}`);
    assert.equal(boundMat.rows[0].studentId, boundStuId, "Bound STU_* ID must be preserved cleanly");
    assert.equal(boundMat.rows[0].isActive, true);
    assert.equal(boundMat.rows[0].gradedCount, 1);

    const boundSnap = ScoreScraper.extractReportCardSnapshotFromGql({
      classId: clsBound,
      classCode: clsBound,
      lmsClassId: hex(0x9994),
      isRobotics: false,
      submissionGqlData: boundSubGql,
      classByIdGqlData: boundClassById,
      existingStudents: studentRepo.findByClass(clsBound, false),
      session14Evals: [],
    });
    assert.equal(boundSnap.students.length, 1, `Expected 1 bound snapshot row, got ${boundSnap.students.length}`);
    assert.equal(boundSnap.students[0].studentId, boundStuId);

    // [P3-1a] Uppercase 24-hex lmsStudentId matches lowercase LMS id alongside a homonym classmate
    const clsCase = "VT-CSI99-CASE";
    const caseHexLower = "00000000000000000000cc01";
    const caseHexUpper = "00000000000000000000CC01";
    const caseHexOther = "00000000000000000000cc02";
    const caseStuId = "STU_VT-CSI99-CASE_MINH_ANH_1";
    studentRepo.upsert({ studentId: caseStuId, lmsStudentId: caseHexUpper, classId: clsCase, fullName: "Minh Anh", isActive: 1 });
    studentRepo.upsert({ studentId: caseHexOther, lmsStudentId: caseHexOther, classId: clsCase, fullName: "Minh Anh", isActive: 0 });
    const caseMat = await (ScoreScraper as any).processAndPersistScrapedGqlData({
      jobId: "test_p31_case",
      classId: clsCase,
      classCode: clsCase,
      isRobotics: false,
      lmsClassId: hex(0x9995),
      classByIdGqlData: {
        id: hex(0x9995),
        name: clsCase,
        students: [{ activeInClass: true, student: { id: caseHexLower, fullName: "Minh Anh" } }],
        slots: [],
      },
      submissionGqlData: {
        lessons: [{ id: hex(0x5031), name: "Homework 1", type: "REVIEW_AND_PRACTICE", displayOrder: 1 }],
        students: [{ id: caseHexLower, studentUid: hex(0xce01), displayName: "Minh Anh", lessonIds: [hex(0x5031)] }],
        submissions: [
          { id: hex(0x6031), studentUid: hex(0xce01), lessonId: hex(0x5031), category: "PRACTICE_TASK1", type: "UPLOAD_FILE", status: "MARKED", score: 88, submittedCount: 1 },
        ],
      },
      isDrawerDomVerified: false,
    });
    assert.equal(caseMat.rows.length, 2, "[P3-1a] Uppercase bound STU_* must match lowercase LMS id without conflict");
    assert.equal(caseMat.rows.find((r: any) => r.studentId === caseStuId)?.isActive, true);
    assert.equal(caseMat.rows.find((r: any) => r.studentId === caseHexOther)?.isActive, false);

    // [P3-1b] Duplicate case-variant lmsStudentId across 2 rows must NOT alias blindly (fail-closed)
    const clsDupCase = "VT-CSI99-DUPCASE";
    studentRepo.upsert({ studentId: "STU_DUP_1", lmsStudentId: caseHexLower, classId: clsDupCase, fullName: "Minh Anh", isActive: 1 });
    studentRepo.upsert({ studentId: "STU_DUP_2", lmsStudentId: caseHexUpper, classId: clsDupCase, fullName: "Minh Anh", isActive: 1 });
    await assert.rejects(
      () =>
        (ScoreScraper as any).processAndPersistScrapedGqlData({
          jobId: "test_p31_dupcase",
          classId: clsDupCase,
          classCode: clsDupCase,
          isRobotics: false,
          lmsClassId: hex(0x9996),
          classByIdGqlData: {
            id: hex(0x9996),
            name: clsDupCase,
            students: [{ activeInClass: true, student: { id: caseHexLower, fullName: "Minh Anh" } }],
            slots: [],
          },
          submissionGqlData: {
            lessons: [{ id: hex(0x5041), name: "Homework 1", type: "REVIEW_AND_PRACTICE", displayOrder: 1 }],
            students: [{ id: caseHexLower, studentUid: hex(0xcf01), displayName: "Minh Anh", lessonIds: [hex(0x5041)] }],
            submissions: [],
          },
          isDrawerDomVerified: false,
        }),
      /ít hơn danh sách học viên đã đồng bộ|Xung đột định danh học viên|không thể ánh xạ/i,
      "[P3-1b] Case-variant duplicate lmsStudentId must fail closed"
    );

    // [P3-1c] Empty-lmsStudentId 24-hex studentId row MUST be treated as bound and never steal another CRM row's activeInClass
    const clsEmptyLmsHex = "VT-CSI99-EMPTYHEX";
    const { getDb } = await import("../src/lib/db/sqlite");
    const db = getDb();
    db.prepare(
      `INSERT INTO students (studentId, lmsStudentId, classId, fullName, isActive) VALUES (?, '', ?, ?, 0)`
    ).run(hex(0xee01), clsEmptyLmsHex, "Trần Duy Khang");
    const emptyHexSnap = ScoreScraper.extractReportCardSnapshotFromGql({
      classId: clsEmptyLmsHex,
      classCode: clsEmptyLmsHex,
      lmsClassId: hex(0x9990),
      isRobotics: false,
      submissionGqlData: {
        lessons: [{ id: hex(0x5051), name: "Homework 1", type: "REVIEW_AND_PRACTICE", displayOrder: 1 }],
        students: [{ id: hex(0xee02), studentUid: hex(0xee02), displayName: "Trần Duy Khang", lessonIds: [hex(0x5051)] }],
        submissions: [],
      },
      classByIdGqlData: {
        id: hex(0x9990),
        name: clsEmptyLmsHex,
        students: [{ activeInClass: true, student: { id: hex(0xee02), fullName: "Trần Duy Khang" } }],
        slots: [],
      },
      existingStudents: studentRepo.findByClass(clsEmptyLmsHex, false),
      session14Evals: [],
    });
    const staleEmptyHexRow = emptyHexSnap.students.find((s) => s.studentId === hex(0xee01));
    assert.equal(staleEmptyHexRow?.isActive, false, "[P3-1c] 24-hex row with empty lmsStudentId must stay inactive");
    console.log("  -> PASS [S6]");

    console.log("\n✅ ALL v3.9.63 SUPERSEDED LEGACY STU_* REGRESSION TESTS [S1..S6] PASSED!");
  } finally {
    try { closeDb(); } catch {}
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error("❌ TEST FAILED:", err);
  process.exit(1);
});
