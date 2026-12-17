/**
 * MINDX AUTOMATION BOT — QC v3.9.42 CORE CHECKPOINT, HASH, SCHEDULE, L15 ALERT & ATOMIC AI TEST SUITE
 * 100% isolated in `os.tmpdir()` — zero touches to live `data/`, zero external network calls.
 *
 * Covers:
 * 1. [V05-V07, C06-C07, Q08, Q25] LEGO 7-key approval hash (schemaVersion 2 + isLego),
 *    legacy v1 migration safety (non-LEGO 9-key vs LEGO invalidation keeping text),
 *    and end-to-end API + Playwright write-path rejection of stale LEGO star edits.
 * 2. [C01-C05, V10, Q02, Q25, Q26] Strict star validation (rejects true/false/null/""),
 *    per-criterion `competencySourceByKey` & `competencySource` through parse/merge/save-draft/sync,
 *    strict 7-key LEGO preservation in `parseCheckpointDataJson`, C01 no fake LMS_CONFIRMED,
 *    and C02/C03/Q26 0-score init vs real teacher/graded 0 distinction.
 * 3. [V08, Q01] Unified custom `checkpointSessions` (`[6, 10]`, empty `[]`, CP2 stage `7..10`,
 *    LEGO protection from generic `ROB`) across resolver, process engine, routes, sync & write paths.
 * 4. [T03-T05, Q14] Truthful `buildCheckpointZaloSummaryBlock` (empty roster, partial 1/10 coverage,
 *    unverified comments, no fabricated 1-on-1 coaching claim, no raw `*` markdown wrapping).
 * 5. [V09, Q09, Q15] Separate `classes_sessions` columns (`lmsTopic`, `topicSource`, `lmsSlotId`,
 *    `scheduledDate`, `startTime`, `endTime`), `PRAGMA table_info` legacy migration, single VN UTC+7
 *    time conversion, no `_scheduledFutureDate` bleed into `date`, explicit reschedule/cancel clear.
 * 6. [L15, A01-A03, Q07, Q27, Q28] Dedicated `reconciliationAlert` column + legacy migration +
 *    preservation across save-draft/auto-save/approve/FAILED/AI-apply + clearing only on VERIFIED or
 *    explicit dismissal; atomic `applyAiProposal` 4-field update (`0` partial write, `409 Conflict` on
 *    every context pin mismatch).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-qc-v3942-core-"));
const tempConfigDir = path.join(tempRoot, "config");
fs.mkdirSync(tempConfigDir, { recursive: true });

process.env.MINDX_DB_PATH = path.join(tempRoot, "mindx_qc_v3942_core.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_LMS_API_WRITE = "true";
process.env.MINDX_LMS_API_READ = "true";
process.env.HEADLESS_MODE = "true";

function makeLocalReq(url: string, body: unknown, headers?: Record<string, string>): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Host: "127.0.0.1:3000",
      Origin: "http://127.0.0.1:3000",
      ...(headers || {}),
    },
    body: JSON.stringify(body),
  });
}

function makeFakeJwt(): string {
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(
    JSON.stringify({
      sub: "teacher_qc_v3942",
      role: "TEACHER",
      exp: Math.floor(Date.now() / 1000) + 7200,
    })
  ).toString("base64url");
  return `${h}.${p}.sig`;
}

async function main() {
  console.log("=== [v3.9.42] CORE QC REGRESSION SUITE ===");

  // Seed temp courses_syllabus.json with custom checkpoint course `JSA` -> [6, 10] and empty `NOCP` -> []
  const syllabusPath = path.join(tempConfigDir, "courses_syllabus.json");
  fs.writeFileSync(
    syllabusPath,
    JSON.stringify(
      [
        {
          courseCode: "JSA",
          courseName: "JS Advanced Custom CP",
          description: "Custom checkpoint course",
          checkpointSessions: [6, 10],
          sessions: [
            { sessionNumber: 5, topic: "Buổi 5: Ôn tập", keyKnowledge: [], homeworkBrief: "" },
            { sessionNumber: 6, topic: "Buổi 6: Checkpoint 1", keyKnowledge: [], homeworkBrief: "" },
            { sessionNumber: 10, topic: "Buổi 10: Checkpoint 2", keyKnowledge: [], homeworkBrief: "" },
          ],
        },
        {
          courseCode: "NOCP",
          courseName: "No Checkpoint Course",
          description: "Empty checkpoint list",
          checkpointSessions: [],
          sessions: [{ sessionNumber: 5, topic: "Buổi 5: Thường", keyKnowledge: [], homeworkBrief: "" }],
        },
        {
          courseCode: "ROB",
          courseName: "Generic Robotics",
          description: "VEX Robotics",
          checkpointSessions: [4, 8],
          sessions: [],
        },
      ],
      null,
      2
    ),
    "utf8"
  );

  const specsMod = await import("../src/lib/checkpoint/competency-specs");
  const cpMod = await import("../src/lib/checkpoint/checkpoint-competency");
  const qtMod = await import("../src/lib/quick-tags");
  const sqliteMod = await import("../src/lib/db/sqlite");
  const syncMod = await import("../src/lib/playwright/sync-class");
  const approveRoute = await import("../src/app/api/session-comments/approve/route");
  const saveDraftRoute = await import("../src/app/api/session-comments/save-draft/route");
  const lmsWriteMod = await import("../src/lib/lms/lms-write-client");
  const lmsHttpMod = await import("../src/lib/lms/lms-http-client");
  const saveCommentsMod = await import("../src/lib/playwright/save-comments");
  const jsonConfigMod = await import("../src/lib/db/json-config");

  const {
    COMPETENCY_KEYS,
    LEGO_COMPETENCY_AREA_SPECS,
    LEGO_COMPETENCY_KEYS,
    calculateCompetencyAverageForClassPure,
    clampCompetencyRating,
    getCompetencyKeysForClassPure,
    hasCompleteCompetencyScores,
    hasCompleteCompetencyScoresForClassPure,
    parseCompetencyScoresForClassPure,
    parseCompetencyScoresPure,
  } = specsMod;

  const {
    buildCheckpointZaloSummaryBlock,
    computeStudentProcessCompetency,
    extractLmsCheckpointFromCommentByAreas,
    mergeCheckpointStudentData,
    parseCheckpointDataJson,
    reconcileCheckpointTestScores,
    resolveCheckpointStageForSession,
  } = cpMod;

  const { resolveCheckpointSessionsForClass, isCheckpointSession } = qtMod;

  const {
    calculateSha256,
    classSessionRepo,
    closeDb,
    computeFeedbackContextPins,
    extractCheckpointCoreFields,
    extractCheckpointCoreSnapshotHash,
    extractLegacyV1CheckpointCoreSnapshotHash,
    getDb,
    isLegacyL15DriftErrorMessage,
    migrateLegacyReconciliationAlerts,
    sessionFeedbackRepo,
    studentRepo,
    verifyCheckpointSnapshotHash,
  } = sqliteMod;

  const {
    ClassSyncer,
    enrichClassSessionsWithScheduleDates,
    extractRealLmsSlotTopic,
    formatLmsTimeToVnHHMM,
  } = syncMod;

  const db = getDb();

  try {
    // =========================================================================
    // 1. [C01-C05, C07, V10, Q02, Q25, Q26] Strict stars & Per-criterion sources
    // =========================================================================
    console.log("1. [C01-C05, C07, V10, Q02, Q25, Q26] Strict star validation, per-key sources & 0-score rules...");
    {
      const key0 = COMPETENCY_KEYS[0];
      const base9 = parseCompetencyScoresPure({});
      assert.equal(Object.keys(base9).length, 9, "C04: default parseCompetencyScoresPure returns 9 keys");
      assert.equal(hasCompleteCompetencyScoresForClassPure(base9, "JSA01"), true);
      assert.equal(calculateCompetencyAverageForClassPure(base9, "JSA01"), 4);

      // C05: Reject boolean, null, empty string, non-int, out-of-range
      for (const bad of [true, false, null, undefined, "", "   ", 0, 6, 3.5, "true", [], {}]) {
        assert.equal(
          hasCompleteCompetencyScores({ ...base9, [key0]: bad }),
          false,
          `C05: hasCompleteCompetencyScores must reject ${JSON.stringify(bad)}`
        );
        assert.equal(
          hasCompleteCompetencyScoresForClassPure({ ...base9, [key0]: bad }, "JSA01"),
          false,
          `C05: hasCompleteCompetencyScoresForClassPure must reject ${JSON.stringify(bad)}`
        );
      }
      assert.equal(clampCompetencyRating(null, 4), 4, "C05: clampCompetencyRating(null, 4) must NOT turn into 1");
      assert.equal(clampCompetencyRating(true, 4), 4, "C05: clampCompetencyRating(true, 4) must NOT turn into 1");
      assert.equal(clampCompetencyRating(false, 4), 4, "C05: clampCompetencyRating(false, 4) must NOT turn into 1");
      assert.equal(clampCompetencyRating("", 4), 4, "C05: clampCompetencyRating('', 4) must NOT turn into 1");
      assert.equal(parseCompetencyScoresPure({ [key0]: null })[key0], 4, "C05: null falls back to 4, not 1");
      assert.equal(parseCompetencyScoresPure({ [key0]: true })[key0], 4, "C05: true falls back to 4, not 1");
      assert.equal(hasCompleteCompetencyScoresForClassPure({ ...base9, [key0]: "5" }, "JSA01"), true, "Numeric string '5' accepted");

      // C06-C07 & V10: LEGO strictly 7 keys preserved through parseCheckpointDataJson + competencySource preserved
      assert.equal(getCompetencyKeysForClassPure("LEGO").length, 7, "C06: LEGO has 7 keys");
      assert.equal(resolveCheckpointStageForSession("LEGO", 5).cpStage, 1, "C06: LEGO B5 is CP1");
      const lego7 = Object.fromEntries(LEGO_COMPETENCY_KEYS.map((k) => [k, 5]));
      assert.equal(Object.keys(parseCompetencyScoresForClassPure(lego7, "LEGO")).length, 7);
      assert.equal(calculateCompetencyAverageForClassPure(lego7, "LEGO"), 5);

      const v10Sample = {
        isLego: true,
        cpStage: 1,
        source: "AUTO_PROCESS",
        competencySource: "MANUAL_UI",
        competencyScores: lego7,
      };
      const v10Parsed = parseCheckpointDataJson(JSON.stringify(v10Sample))!;
      assert.ok(v10Parsed, "V10: parsed non-null");
      assert.equal(v10Parsed.competencySource, "MANUAL_UI", "V10: competencySource preserved");
      assert.equal(v10Parsed.source, "AUTO_PROCESS", "V10: source preserved");
      assert.equal(
        Object.keys(v10Parsed.competencyScores || {}).length,
        7,
        "V10: parseCheckpointDataJson must NOT pad 2 fake keys for LEGO"
      );
      assert.equal(Object.keys(v10Parsed.competencySourceByKey || {}).length, 7);
      for (const k of LEGO_COMPETENCY_KEYS) {
        assert.equal(v10Parsed.competencySourceByKey?.[k], "MANUAL_UI");
      }

      // Per-key mixed sources survive parseCheckpointDataJson
      const mixedSample = {
        isLego: true,
        cpStage: 1,
        competencyScores: lego7,
        competencySourceByKey: {
          ...Object.fromEntries(LEGO_COMPETENCY_KEYS.map((k) => [k, "LMS_CONFIRMED"])),
          skillCreativity: "MANUAL_UI",
        },
      };
      const mixedParsed = parseCheckpointDataJson(JSON.stringify(mixedSample))!;
      assert.equal(mixedParsed.competencySource, "MIXED");
      assert.equal(mixedParsed.competencySourceByKey?.skillCreativity, "MANUAL_UI");
      assert.equal(mixedParsed.competencySourceByKey?.knowledgeInClass, "LMS_CONFIRMED");

      // C01: mergeCheckpointStudentData MUST NOT mark AUTO_PROCESS fallback stars as LMS_CONFIRMED / LMS_SYNC
      const c01Fallback = {
        cpStage: 1 as const,
        isRobotics: false,
        source: "AUTO_PROCESS" as const,
        competencyScores: parseCompetencyScoresPure({}),
        competencyAverage: 4,
        theoryScore: 4,
        practiceScore: 3,
      };
      const c01Primary = {
        cpStage: 1 as const,
        isRobotics: false,
        source: "LMS_SYNC" as const,
        theoryScore: 0,
        practiceScore: 0,
        competencyScores: null,
        competencyAverage: null,
        lmsCompetencyScores: null,
      };
      const c01Merged = mergeCheckpointStudentData(c01Primary, c01Fallback)!;
      assert.equal(c01Merged.source, "AUTO_PROCESS", "C01: source must NOT stay LMS_SYNC when stars came from AUTO_PROCESS");
      assert.equal(c01Merged.competencySource, "AUTO_SUGGESTED", "C01: competencySource must be AUTO_SUGGESTED, not LMS_CONFIRMED");
      assert.equal(c01Merged.lmsCompetencyScores, null);
      for (const k of COMPETENCY_KEYS) {
        assert.equal(c01Merged.competencySourceByKey?.[k], "AUTO_SUGGESTED");
      }

      // C02, C03, Q26: LMS 0-score init guard vs real teacher/graded 0
      const c02 = reconcileCheckpointTestScores({
        slotPractice: 0,
        subPracticeStatus: "SUBMITTED_UNGRADED",
        subPracticeHasAttachments: true,
        subPractice: null,
      });
      assert.equal(c02.practiceScore, null, "C02: ungraded submission with init 0 -> null");
      assert.equal(c02.hasUngradedPractice, true, "C02: hasUngradedPractice = true");

      const c03 = reconcileCheckpointTestScores({
        slotTheory: 4,
        manualTheory: 0,
        userEditedTheory: true,
      });
      assert.equal(c03.theoryScore, 0, "C03: teacher-edited 0 preserved over slot 4");

      const q26GradedZero = reconcileCheckpointTestScores({
        slotPractice: 0,
        subPractice: 0,
        subPracticeStatus: "GRADED",
        subPracticeHasAttachments: true,
      });
      assert.equal(q26GradedZero.practiceScore, 0, "Q26: explicitly graded 0 preserved as 0");
      assert.equal(q26GradedZero.hasUngradedPractice, false);

      const q26MergeManualZero = mergeCheckpointStudentData(
        {
          ...c01Primary,
          theoryScore: 0,
          userEditedTheory: true,
        },
        c01Fallback
      )!;
      assert.equal(q26MergeManualZero.theoryScore, 0, "Q26: manual 0 preserved through merge");

      // LMS extractLmsCheckpointFromCommentByAreas rejects boolean grades and preserves 7 LEGO keys + LMS_CONFIRMED
      const legoAreas = LEGO_COMPETENCY_AREA_SPECS.map((s) => ({
        type: "RATE",
        commentAreaId: s.commentAreaId,
        grade: 4,
      }));
      const extLego = extractLmsCheckpointFromCommentByAreas(legoAreas, "", { classCode: "VT-KIRO03" });
      assert.ok(extLego.competencyScores);
      assert.equal(Object.keys(extLego.competencyScores!).length, 7);
      assert.equal(extLego.competencySourceByKey?.skillCreativity, "LMS_CONFIRMED");

      const badBoolAreas = legoAreas.map((a, i) => (i === 0 ? { ...a, grade: true } : a));
      const extBadBool = extractLmsCheckpointFromCommentByAreas(badBoolAreas, "", { classCode: "VT-KIRO03" });
      assert.equal(extBadBool.competencyScores, null, "Boolean grade must be rejected by LMS extractor");
    }
    console.log("  -> PASS [1/6].");

    // =========================================================================
    // 2. [V05-V07, Q08, Q25] LEGO 7-key Hash, Legacy Migration & API/Playwright Write Guard
    // =========================================================================
    console.log("2. [V05-V07, Q08, Q25] LEGO 7-key approval hash, legacy migration & write-path drift rejection...");
    {
      const lego7 = Object.fromEntries(LEGO_COMPETENCY_KEYS.map((k) => [k, 4]));
      const lego9 = parseCompetencyScoresPure(lego7);
      const makeHash = (scores: object, isLego: boolean, classId?: string) =>
        extractCheckpointCoreSnapshotHash(
          JSON.stringify({
            isLego,
            cpStage: 1,
            theoryScore: null,
            practiceScore: null,
            competencyScores: scores,
          }),
          classId
        );

      // V05: 7-key LEGO hash changes on EVERY ONE of the 7 LEGO keys!
      const v05Before = makeHash(lego7, true);
      assert.ok(v05Before.length === 64, "V05: valid SHA-256 hex");
      for (const k of LEGO_COMPETENCY_KEYS) {
        const v05After = makeHash({ ...lego7, [k]: 1 }, true);
        assert.notEqual(v05Before, v05After, `V05: changing LEGO key '${k}' MUST change snapshot hash`);
      }

      // V06: 9-key object with isLego: true hashes ONLY the 7 LEGO keys (identical to V05!)
      const v06Before = makeHash(lego9, true);
      assert.equal(v06Before, v05Before, "V06: LEGO hash ignores extra non-LEGO keys");
      const v06AfterLegoKey = makeHash({ ...lego9, skillCreativity: 1 }, true);
      assert.notEqual(v06Before, v06AfterLegoKey, "V06: changing LEGO star changes hash");
      const v06AfterNonLegoKey = makeHash({ ...lego9, attitudeHomework: 1 }, true);
      assert.equal(v06Before, v06AfterNonLegoKey, "V06: non-LEGO key does not pollute LEGO hash");

      // V07: non-LEGO 9-key hash differs from LEGO hash & includes schemaVersion: 2
      const v07Before = makeHash(lego9, false);
      assert.notEqual(v07Before, v06Before, "V07: LEGO vs non-LEGO domain separation");
      const v07After = makeHash({ ...lego9, skillCreativity: 1 }, false);
      assert.notEqual(v07Before, v07After, "V07: non-LEGO hash changes on star edit");

      // Core fields include schemaVersion: 2 and isLego
      const coreLego = extractCheckpointCoreFields(
        JSON.stringify({ cpStage: 1, competencyScores: lego7 }),
        "VT-KIND-ROB4I01"
      )!;
      assert.equal(coreLego.schemaVersion, 2);
      assert.equal(coreLego.isLego, true);
      assert.equal(Object.keys(coreLego.competencyScores || {}).length, 7);

      // Legacy v1 hash safe migration:
      // (a) Non-LEGO 9-key legacy v1 hash IS provably equivalent -> accepted until a star changes
      const nonLegoJson = JSON.stringify({
        cpStage: 1,
        isLego: false,
        theoryScore: 4.5,
        practiceScore: 4.0,
        competencyScores: lego9,
      });
      const legacyNonLegoV1Hash = extractLegacyV1CheckpointCoreSnapshotHash(nonLegoJson);
      assert.ok(legacyNonLegoV1Hash && legacyNonLegoV1Hash !== extractCheckpointCoreSnapshotHash(nonLegoJson));
      assert.equal(
        verifyCheckpointSnapshotHash(nonLegoJson, legacyNonLegoV1Hash, "VT-C4K-JSA15"),
        true,
        "Legacy non-LEGO 9-key v1 hash is provably equivalent"
      );
      const nonLegoTampered = JSON.stringify({
        cpStage: 1,
        isLego: false,
        theoryScore: 4.5,
        practiceScore: 4.0,
        competencyScores: { ...lego9, skillCreativity: 1 },
      });
      assert.equal(
        verifyCheckpointSnapshotHash(nonLegoTampered, legacyNonLegoV1Hash, "VT-C4K-JSA15"),
        false,
        "Tampered non-LEGO star rejects legacy v1 hash"
      );

      // (b) LEGO legacy v1 hash (7-key null-competency OR 9-key padded) MUST be rejected!
      const lego7Json = JSON.stringify({
        cpStage: 1,
        isLego: true,
        theoryScore: null,
        practiceScore: null,
        competencyScores: lego7,
      });
      const legacyLego7V1Hash = extractLegacyV1CheckpointCoreSnapshotHash(lego7Json);
      assert.equal(
        verifyCheckpointSnapshotHash(lego7Json, legacyLego7V1Hash, "VT-KIRO03"),
        false,
        "Legacy LEGO 7-key v1 hash (competencyScores: null) MUST be rejected"
      );
      const lego9Json = JSON.stringify({
        cpStage: 1,
        isLego: true,
        theoryScore: null,
        practiceScore: null,
        competencyScores: lego9,
      });
      const legacyLego9V1Hash = extractLegacyV1CheckpointCoreSnapshotHash(lego9Json);
      assert.equal(
        verifyCheckpointSnapshotHash(lego9Json, legacyLego9V1Hash, "VT-KIRO03"),
        false,
        "Legacy LEGO 9-key v1 hash without isLego isolation MUST be rejected"
      );

      // End-to-end Approve -> Tamper 1 LEGO star -> BOTH API write & Playwright write reject (0 LMS mutations, DRAFT, text preserved!)
      const legoCls = "VT-KIRO99";
      const legoSess5 = `${legoCls}_SESS_05`;
      const legoLmsId = "690000000000000000000099";
      const legoStuId = "690000000000000000000101";
      jsonConfigMod.saveLmsClassIdMapping(legoCls, legoLmsId);
      studentRepo.upsert({
        studentId: legoStuId,
        lmsStudentId: legoStuId,
        classId: legoCls,
        fullName: "Nguyễn Minh Khang",
        isActive: 1,
      });
      classSessionRepo.upsert({
        classId: legoCls,
        className: legoCls,
        sessionId: legoSess5,
        sessionNumber: 5,
        date: "16/12/2026",
        topic: "Buổi 5: Checkpoint 1 LEGO",
      });

      const legoCommentText = [
        "📊 **Kết quả Checkpoint 1:** Điểm năng lực **4.00/5.0**",
        "- **Điểm mạnh của học viên:** Con lắp ráp mô hình LEGO chắc chắn và biết kiểm tra lại mạch.",
        "- **Điểm cần cải thiện:** Chú ý sắp xếp linh kiện gọn hơn sau khi thực hành.",
        "- **Lời khuyên:** Ba mẹ khích lệ con duy trì thói quen tốt này nhé.",
      ].join("\n");

      const apRes = await approveRoute.POST(
        makeLocalReq("http://127.0.0.1:3000/api/session-comments/approve", {
          classId: legoCls,
          sessionId: legoSess5,
          studentId: legoStuId,
          attendanceStatus: "PRESENT",
          approvedText: legoCommentText,
          checkpointData: {
            cpStage: 1,
            isRobotics: true,
            isLego: true,
            theoryScore: null,
            practiceScore: null,
            competencyScores: lego7,
          },
        })
      );
      assert.equal(apRes.status, 200, "LEGO approve succeeds with 7 keys");
      const approvedLegoRow = sessionFeedbackRepo.findOne(legoCls, legoSess5, legoStuId)!;
      assert.equal(approvedLegoRow.status, "APPROVED");
      const approvedLegoCp = parseCheckpointDataJson(approvedLegoRow.checkpointDataJson)!;
      assert.equal(Object.keys(approvedLegoCp.competencyScores || {}).length, 7);
      assert.equal(approvedLegoCp.approvedSnapshotHash, v05Before);

      // Tamper 1 LEGO star in SQLite WITHOUT re-approving (leaving old approvedSnapshotHash)
      const tamperedLegoCpJson = JSON.stringify({
        ...approvedLegoCp,
        competencyScores: { ...lego7, skillCreativity: 1 },
      });
      db.prepare(
        `UPDATE session_feedbacks SET checkpointDataJson = ? WHERE classId = ? AND sessionId = ? AND studentId = ?`
      ).run(tamperedLegoCpJson, legoCls, legoSess5, legoStuId);

      // (a) API write path MUST reject stale LEGO star edit with 0 LMS writes, demote to DRAFT, keep teacher text
      let apiMutations = 0;
      const fakeJwt = makeFakeJwt();
      (lmsHttpMod.lmsHttpClient as any).getValidTokenRecord = async () => ({
        idToken: fakeJwt,
        refreshToken: "r",
        expiresAtMs: Date.now() + 7200_000,
        firebaseApiKey: "k",
        username: "teacher@mindx.edu.vn",
      });
      lmsHttpMod.setLmsHttpTransportForTest(async ({ body }) => {
        const parsed = JSON.parse(String(body || "{}"));
        const query = String(parsed?.query || "");
        if (query.includes("mutation") || query.includes("UpdateSlotComment")) {
          apiMutations++;
        }
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: {
                classesById: {
                  id: legoLmsId,
                  name: legoCls,
                  centre: { id: "ctr_1" },
                  course: { id: "c_lego", name: "Robotics 4+ LEGO" },
                  students: [
                    { activeInClass: true, student: { id: legoStuId, fullName: "Nguyễn Minh Khang" } },
                  ],
                  slots: [
                    {
                      _id: "slot_lego_5",
                      index: 4,
                      studentAttendance: [
                        {
                          _id: "att_lego_5",
                          status: "ATTENDED",
                          comment: "",
                          student: { id: legoStuId, fullName: "Nguyễn Minh Khang" },
                          commentByAreas: [],
                        },
                      ],
                    },
                  ],
                },
              },
            }),
            "utf8"
          ),
        };
      });

      const apiDriftRes = await lmsWriteMod.uploadSessionCommentsViaApi({
        classId: legoCls,
        classCode: legoCls,
        sessionId: legoSess5,
        lmsClassIdOverride: legoLmsId,
        preferApiWrite: true,
      });
      assert.equal(apiMutations, 0, "API write path MUST send 0 mutations on stale LEGO star edit");
      assert.equal(apiDriftRes.verifiedCount, 0);
      assert.equal(apiDriftRes.results[0]?.success, false);
      const afterApiDriftRow = sessionFeedbackRepo.findOne(legoCls, legoSess5, legoStuId)!;
      assert.equal(afterApiDriftRow.status, "DRAFT", "API drift demotes to DRAFT");
      assert.equal(afterApiDriftRow.finalText, legoCommentText, "API drift preserves teacher text 100%");

      // (b) Re-set to APPROVED with legacy v1 LEGO hash -> API write rejects & keeps text
      db.prepare(
        `UPDATE session_feedbacks SET status = 'APPROVED', checkpointDataJson = ? WHERE classId = ? AND sessionId = ? AND studentId = ?`
      ).run(
        JSON.stringify({ ...approvedLegoCp, approvedSnapshotHash: legacyLego7V1Hash }),
        legoCls,
        legoSess5,
        legoStuId
      );
      const apiLegacyRes = await lmsWriteMod.uploadSessionCommentsViaApi({
        classId: legoCls,
        classCode: legoCls,
        sessionId: legoSess5,
        lmsClassIdOverride: legoLmsId,
        preferApiWrite: true,
      });
      assert.equal(apiMutations, 0, "Legacy LEGO v1 hash blocked with 0 mutations");
      assert.equal(apiLegacyRes.verifiedCount, 0);
      assert.equal(sessionFeedbackRepo.findOne(legoCls, legoSess5, legoStuId)?.status, "DRAFT");
      assert.equal(sessionFeedbackRepo.findOne(legoCls, legoSess5, legoStuId)?.finalText, legoCommentText);

      // (c) Verify `isVerifiedFeedbackStillCurrent` rejects tampered LEGO star & legacy LEGO v1 hash
      assert.equal(
        lmsWriteMod.isVerifiedFeedbackStillCurrent(
          {
            ...approvedLegoRow,
            status: "VERIFIED",
            checkpointDataJson: tamperedLegoCpJson,
          },
          legoCls,
          5
        ),
        false,
        "isVerifiedFeedbackStillCurrent rejects tampered LEGO star"
      );

      // (d) Playwright write path (`forcePlaywright: true`) ALSO rejects tampered LEGO star pre-modal (0 Playwright save clicks!)
      db.prepare(
        `UPDATE session_feedbacks SET status = 'APPROVED', checkpointDataJson = ? WHERE classId = ? AND sessionId = ? AND studentId = ?`
      ).run(tamperedLegoCpJson, legoCls, legoSess5, legoStuId);
      const { BrowserManager } = await import("../src/lib/playwright/browser-manager");
      const { authService } = await import("../src/lib/playwright/auth");
      const { LmsHelpers } = await import("../src/lib/playwright/lms-helpers");
      const bm = BrowserManager.getInstance();
      const origGetPage = bm.getPage.bind(bm);
      const origEnsureAuth = authService.ensureAuthenticated.bind(authService);
      const origOpenDrawer = LmsHelpers.openClassDrawer.bind(LmsHelpers);
      const origSwitchTab = LmsHelpers.switchDrawerTab.bind(LmsHelpers);
      const origEnsureSlotReady = LmsHelpers.ensureCommentsSlotReady.bind(LmsHelpers);
      let pwModalOpened = 0;
      const makeFakeLocator = (sel = ""): any => {
        const isTargetSlot = sel.includes("class-comments-slot-carousel-4");
        return {
          first: () => makeFakeLocator(sel),
          nth: () => makeFakeLocator(sel),
          filter: () => makeFakeLocator(sel),
          locator: (childSel = "") => makeFakeLocator(childSel),
          getByRole: () => makeFakeLocator(),
          isVisible: async () => isTargetSlot,
          isEnabled: async () => true,
          count: async () => (isTargetSlot ? 1 : 0),
          waitFor: async () => {},
          scrollIntoViewIfNeeded: async () => {},
          innerText: async () => "",
          textContent: async () => "",
          getAttribute: async (attr: string) =>
            isTargetSlot && attr === "class" ? "slot-item active" : "",
          click: async () => {
            pwModalOpened++;
          },
          evaluate: async () => isTargetSlot,
        };
      };
      const fakePage: any = {
        on: () => {},
        off: () => {},
        removeListener: () => {},
        url: () => "https://lms.mindx.edu.vn/classes",
        waitForTimeout: async () => {},
        locator: (sel = "") => makeFakeLocator(sel),
        getByRole: () => makeFakeLocator(),
        evaluate: async () => undefined,
      };
      try {
        (bm as any).getPage = async () => fakePage;
        (authService as any).ensureAuthenticated = async () => {};
        (LmsHelpers as any).openClassDrawer = async () => {};
        (LmsHelpers as any).switchDrawerTab = async () => {};
        (LmsHelpers as any).ensureCommentsSlotReady = async () => ({
          slotItem: {
            ...makeFakeLocator(),
            count: async () => 1,
            isVisible: async () => true,
            evaluate: async () => true,
          },
          slotIndex: 4,
          slotNumber: 5,
        });
        const pwRes = await saveCommentsMod.CommentSaver.saveComments({
          classId: legoCls,
          classCode: legoCls,
          sessionId: legoSess5,
          forcePlaywright: true,
        });
        assert.equal(pwModalOpened, 0, "Playwright path must reject LEGO hash drift BEFORE touching modal");
        assert.equal(pwRes.verifiedCount, 0);
        assert.equal(pwRes.results[0]?.success, false);
        assert.match(String(pwRes.results[0]?.error || ""), /Hash drift/i);
        assert.equal(sessionFeedbackRepo.findOne(legoCls, legoSess5, legoStuId)?.status, "DRAFT");
        assert.equal(sessionFeedbackRepo.findOne(legoCls, legoSess5, legoStuId)?.finalText, legoCommentText);
      } finally {
        (bm as any).getPage = origGetPage;
        (authService as any).ensureAuthenticated = origEnsureAuth;
        (LmsHelpers as any).openClassDrawer = origOpenDrawer;
        (LmsHelpers as any).switchDrawerTab = origSwitchTab;
        (LmsHelpers as any).ensureCommentsSlotReady = origEnsureSlotReady;
      }

      // (e) markCheckpointLmsCompetencyVerified works cleanly with 7-key LEGO scores & marks LMS_CONFIRMED
      const reApproveRes = await approveRoute.POST(
        makeLocalReq("http://127.0.0.1:3000/api/session-comments/approve", {
          classId: legoCls,
          sessionId: legoSess5,
          studentId: legoStuId,
          attendanceStatus: "PRESENT",
          approvedText: legoCommentText,
          checkpointData: {
            cpStage: 1,
            isRobotics: true,
            isLego: true,
            theoryScore: null,
            practiceScore: null,
            competencyScores: lego7,
          },
        })
      );
      assert.equal(reApproveRes.status, 200);
      sessionFeedbackRepo.markVerified(legoCls, legoSess5, legoStuId, calculateSha256(legoCommentText));
      const markedOk = sessionFeedbackRepo.markCheckpointLmsCompetencyVerified(
        legoCls,
        legoSess5,
        legoStuId,
        lego7,
        "2026-12-17T08:00:00.000Z",
        calculateSha256(legoCommentText)
      );
      assert.equal(markedOk, true, "markCheckpointLmsCompetencyVerified accepts 7-key LEGO scores");
      const verifiedLegoCp = parseCheckpointDataJson(
        sessionFeedbackRepo.findOne(legoCls, legoSess5, legoStuId)?.checkpointDataJson
      )!;
      assert.equal(Object.keys(verifiedLegoCp.lmsCompetencyScores || {}).length, 7);
      assert.equal(verifiedLegoCp.competencySource, "LMS_CONFIRMED");
      assert.equal(verifiedLegoCp.competencySourceByKey?.skillCreativity, "LMS_CONFIRMED");
    }
    console.log("  -> PASS [2/6].");

    // =========================================================================
    // 3. [V08, Q01] Unified Custom Checkpoint Sessions
    // =========================================================================
    console.log("3. [V08, Q01] Unified custom checkpointSessions ([6, 10], empty [], CP2 stage, LEGO guard)...");
    {
      const customSyllabus = [{ courseCode: "JSA", checkpointSessions: [6, 10] }];
      const customList = resolveCheckpointSessionsForClass("VT-C4K-JSA15", customSyllabus);
      assert.deepEqual(customList, [6, 10], "V08: custom checkpoints resolved to [6, 10]");
      assert.equal(isCheckpointSession("VT-C4K-JSA15", 6, customSyllabus), true);
      assert.equal(isCheckpointSession("VT-C4K-JSA15", 5, customSyllabus), false);

      // Direct number[] customCheckpoints
      const stB6 = resolveCheckpointStageForSession("VT-C4K-JSA15", 6, customList);
      assert.equal(stB6.isCheckpoint, true);
      assert.equal(stB6.cpStage, 1);
      assert.equal(stB6.stageStartSession, 1);
      assert.equal(stB6.stageEndSession, 6);
      assert.equal(stB6.previousCpSession, null);

      const stB10 = resolveCheckpointStageForSession("VT-C4K-JSA15", 10, customList);
      assert.equal(stB10.isCheckpoint, true);
      assert.equal(stB10.cpStage, 2);
      assert.equal(stB10.stageStartSession, 7, "V08/Q01: CP2 starts at CP1 + 1 = 7");
      assert.equal(stB10.stageEndSession, 10);
      assert.equal(stB10.previousCpSession, 6, "V08/Q01: CP2 previousCpSession = 6");

      const stB5 = resolveCheckpointStageForSession("VT-C4K-JSA15", 5, customList);
      assert.equal(stB5.isCheckpoint, false);
      assert.equal(stB5.cpStage, null);

      // Course syllabus array & object forms
      assert.equal(resolveCheckpointStageForSession("VT-C4K-JSA15", 6, customSyllabus).cpStage, 1);
      assert.equal(
        resolveCheckpointStageForSession("VT-C4K-JSA15", 10, { syllabusList: customSyllabus }).cpStage,
        2
      );

      // Empty custom checkpoints [] disables checkpoints cleanly
      assert.equal(resolveCheckpointStageForSession("VT-C4K-JSA15", 5, []).isCheckpoint, false);
      assert.equal(
        resolveCheckpointStageForSession("VT-C4K-JSA15", 5, [{ courseCode: "JSA", checkpointSessions: [] }])
          .isCheckpoint,
        false
      );
      // Empty syllabusList falls back safely to defaults
      assert.equal(
        resolveCheckpointStageForSession("VT-C4K-JSA15", 5, { syllabusList: [] }).cpStage,
        1
      );

      // Generic ROB [4, 8] MUST NOT override LEGO [5, 9]
      const legoWithGenericRob = resolveCheckpointSessionsForClass("VT-KIND-ROB4I01", [
        { courseCode: "ROB", checkpointSessions: [4, 8] },
      ]);
      assert.deepEqual(legoWithGenericRob, [5, 9], "Generic ROB does not override LEGO [5, 9]");

      // Process engine respects custom checkpoints [6, 10]
      const computedCp2 = computeStudentProcessCompetency({
        classCode: "VT-C4K-JSA15",
        sessionNumber: 10,
        theoryScore: 4.5,
        practiceScore: 4.5,
        customCheckpoints: [6, 10],
        priorFeedbacks: [
          {
            sessionNumber: 6,
            attendanceStatus: "PRESENT",
            quickTags: [],
            teacherNote: "",
            finalText: "",
            checkpointData: {
              cpStage: 1,
              isRobotics: false,
              theoryScore: 3.5,
              practiceScore: 3.5,
              competencyScores: parseCompetencyScoresPure({}),
              competencyAverage: 4.0,
            },
          },
          {
            sessionNumber: 8,
            attendanceStatus: "PRESENT",
            quickTags: ["✅ Tiếp thu tốt"],
            teacherNote: "",
            finalText: "",
          },
        ],
        classroomLogs: [],
      });
      assert.equal(computedCp2.cpStage, 2);
      assert.equal(computedCp2.processSummary?.stageStartSession, 7);
      assert.equal(computedCp2.processSummary?.stageEndSession, 10);
      assert.equal(computedCp2.processSummary?.previousCheckpoint?.sessionNumber, 6);
      assert.equal(computedCp2.competencySource, "AUTO_SUGGESTED");

      // Route (approve) reads custom [6, 10] from temp courses_syllabus.json when cpStage is omitted
      const customCls = "VT-C4K-JSA15";
      const customStu = "STU_CUSTOM_1";
      studentRepo.upsert({
        studentId: customStu,
        classId: customCls,
        fullName: "Trần Gia Huy",
        isActive: 1,
      });
      const apCustom = await approveRoute.POST(
        makeLocalReq("http://127.0.0.1:3000/api/session-comments/approve", {
          classId: customCls,
          sessionId: `${customCls}_SESS_06`,
          studentId: customStu,
          attendanceStatus: "PRESENT",
          approvedText: "- **Điểm mạnh của học viên:** Tốt.\n- **Điểm cần cải thiện:** Không.\n- **Lời khuyên:** Tiếp tục.",
          checkpointData: {
            theoryScore: 4.5,
            practiceScore: 4.5,
            competencyScores: parseCompetencyScoresPure({}),
          },
        })
      );
      assert.equal(apCustom.status, 200, "Q01: approve infers cpStage=1 for custom B6");
      const savedCustomCp = parseCheckpointDataJson(
        sessionFeedbackRepo.findOne(customCls, `${customCls}_SESS_06`, customStu)?.checkpointDataJson
      )!;
      assert.equal(savedCustomCp.cpStage, 1);
    }
    console.log("  -> PASS [3/6].");

    // =========================================================================
    // 4. [T03-T05, Q14] Truthful Checkpoint Zalo Block
    // =========================================================================
    console.log("4. [T03-T05, Q14] Truthful Checkpoint Zalo summary block...");
    {
      // T03: Empty roster -> honest milestone phrasing, no fake "đã cập nhật đầy đủ"
      const t03 = buildCheckpointZaloSummaryBlock({
        cpStage: 1,
        isRobotics: false,
        students: [],
      });
      assert.ok(
        t03.includes("Buổi hôm nay có nội dung đánh giá Checkpoint 1. Thầy sẽ cập nhật kết quả sau khi hoàn tất đối chiếu."),
        `T03 unexpected: ${t03}`
      );
      assert.equal(/đã cập nhật đầy đủ|cập nhật đầy đủ/i.test(t03), false, "T03 must not claim full update");
      assert.equal(/đã hoàn thành bài kiểm tra/i.test(t03), false, "T03 must not fabricate completion");

      // T04: Incomplete coverage (1/10 scored) -> honest milestone phrasing, no class-wide praise, no raw `*`
      const highStudent = {
        fullName: "Nguyễn Minh An",
        isActive: true,
        attendanceStatus: "PRESENT",
        checkpointData: {
          cpStage: 1 as const,
          isRobotics: false,
          theoryScore: 5,
          practiceScore: 5,
          competencyScores: parseCompetencyScoresPure({}),
          competencyAverage: 5,
        },
      };
      const t04Students = [
        highStudent,
        ...Array.from({ length: 9 }, (_, i) => ({
          fullName: `Học sinh ${i}`,
          isActive: true,
          attendanceStatus: "PRESENT",
        })),
      ];
      const t04 = buildCheckpointZaloSummaryBlock({
        cpStage: 1,
        isRobotics: false,
        students: t04Students,
      });
      assert.ok(
        t04.includes("Buổi hôm nay có nội dung đánh giá Checkpoint 1. Thầy sẽ cập nhật kết quả sau khi hoàn tất đối chiếu."),
        `T04 unexpected: ${t04}`
      );
      assert.equal(/nắm vững kiến thức trọng tâm/i.test(t04), false, "T04 must not praise whole class from 1/10");
      assert.equal(/đã cập nhật đầy đủ/i.test(t04), false);
      assert.equal(t04.includes("*"), false, "T04 must not contain raw `*` markdown");

      // T05: 1/1 low score, unverified -> no fabricated 1-on-1 coaching claim, no fake "đã được cập nhật"
      const t05 = buildCheckpointZaloSummaryBlock({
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
              theoryScore: 1,
              practiceScore: 1,
              competencyScores: parseCompetencyScoresPure({}),
              competencyAverage: 1,
            },
          },
        ],
      });
      assert.equal(
        /giáo viên đã trao đổi trực tiếp hướng dẫn từng bước/i.test(t05),
        false,
        "T05 must NOT fabricate 1-on-1 coaching"
      );
      assert.equal(
        /đã được cập nhật riêng tới từng phụ huynh/i.test(t05),
        false,
        "T05 must NOT claim updates sent when comments are unverified"
      );
      assert.equal(t05.includes("*"), false, "T05 must have no raw `*`");

      // Complete coverage + VERIFIED -> praises standout without raw `*`, no numeric scores
      const fullVerified = buildCheckpointZaloSummaryBlock({
        cpStage: 1,
        isRobotics: false,
        students: [{ ...highStudent, status: "VERIFIED" }],
      });
      assert.ok(fullVerified.includes("Minh An"), "Full verified praises standout");
      assert.equal(fullVerified.includes("*"), false, "No raw `*` around names");
      assert.equal(fullVerified.includes("5.0"), false, "Never exposes numeric scores");
      assert.ok(/đã được giáo viên cập nhật trên hệ thống/i.test(fullVerified));

      // Complete coverage + DRAFT -> praises standout without `*`, does NOT claim already updated
      const fullDraft = buildCheckpointZaloSummaryBlock({
        cpStage: 1,
        isRobotics: false,
        students: [{ ...highStudent, status: "DRAFT" }],
      });
      assert.ok(fullDraft.includes("Minh An"));
      assert.equal(fullDraft.includes("*"), false);
      assert.equal(/đã được giáo viên cập nhật/i.test(fullDraft), false);
    }
    console.log("  -> PASS [4/6].");

    // =========================================================================
    // 5. [V09, Q09, Q15] Separate Schedule & LMS Topic Columns + Single VN Time Conversion
    // =========================================================================
    console.log("5. [V09, Q09, Q15] Separate schedule & LMS topic columns, PRAGMA migration & VN HH:MM...");
    {
      // Check PRAGMA table_info has all 6 new columns on classes_sessions
      const csCols = (db.prepare(`PRAGMA table_info(classes_sessions)`).all() as Array<{ name: string }>).map(
        (c) => c.name
      );
      for (const col of ["lmsTopic", "topicSource", "lmsSlotId", "scheduledDate", "startTime", "endTime"]) {
        assert.ok(csCols.includes(col), `classes_sessions must have column '${col}'`);
      }

      // V09: _scheduledFutureDate NEVER leaks into `date`!
      const v09Session: any = {
        classId: "V09_CLS",
        sessionId: "V09_CLS_SESS_03",
        className: "V09_CLS",
        sessionNumber: 3,
        date: "",
      };
      Object.defineProperty(v09Session, "_scheduledFutureDate", {
        value: "24/12/2026",
        enumerable: false,
      });
      classSessionRepo.upsert(v09Session);
      const readV09 = () =>
        db
          .prepare(
            `SELECT date, scheduledDate, startTime, endTime, lmsTopic, topicSource, lmsSlotId FROM classes_sessions WHERE classId = 'V09_CLS' AND sessionId = 'V09_CLS_SESS_03'`
          )
          .get() as any;
      const savedV09 = readV09();
      assert.equal(savedV09.date, "", "V09: future scheduled date MUST NOT pollute attended `date`");
      assert.equal(savedV09.scheduledDate, "24/12/2026", "V09: stored cleanly in `scheduledDate`");

      classSessionRepo.upsert({ ...v09Session });
      assert.equal(readV09().date, "", "V09: stays blank after second upsert");
      assert.equal(readV09().scheduledDate, "24/12/2026", "V09: scheduledDate preserved when undefined");

      // Explicit reschedule/cancel clear
      classSessionRepo.upsert({
        ...v09Session,
        date: "",
        scheduledDate: "",
        clearDate: true,
        clearScheduledDate: true,
      });
      assert.equal(readV09().date, "");
      assert.equal(readV09().scheduledDate, "", "Cancelled session clears scheduledDate cleanly");

      // Attended past session date is NOT corrupted by normal partial upsert without clearDate
      classSessionRepo.upsert({
        classId: "V09_CLS",
        sessionId: "V09_CLS_SESS_01",
        className: "V09_CLS",
        sessionNumber: 1,
        date: "10/12/2026",
        scheduledDate: "10/12/2026",
        startTime: "08:00",
        endTime: "10:00",
      });
      classSessionRepo.upsert({
        classId: "V09_CLS",
        sessionId: "V09_CLS_SESS_01",
        className: "V09_CLS",
        sessionNumber: 1,
        date: "",
      });
      const attendedS1 = db
        .prepare(`SELECT date, startTime, endTime FROM classes_sessions WHERE sessionId = 'V09_CLS_SESS_01'`)
        .get() as any;
      assert.equal(attendedS1.date, "10/12/2026", "Attended session date preserved");
      assert.equal(attendedS1.startTime, "08:00");
      assert.equal(attendedS1.endTime, "10:00");

      // Single UTC -> VN UTC+7 HH:MM conversion (ZERO double shift!)
      assert.equal(formatLmsTimeToVnHHMM("2026-12-20T01:00:00.000Z"), "08:00");
      assert.equal(formatLmsTimeToVnHHMM("2026-12-20T03:00:00.000Z"), "10:00");
      assert.equal(formatLmsTimeToVnHHMM("2026-12-20T08:00:00+07:00"), "08:00");
      assert.equal(formatLmsTimeToVnHHMM("2026-12-20T17:30:00.000Z"), "00:30");
      assert.equal(formatLmsTimeToVnHHMM("09:15:00"), "09:15");
      assert.equal(formatLmsTimeToVnHHMM("2026-12-20"), "", "Date-only string must not fabricate HH:MM");

      // Real LMS slot topic extraction (ignores long prose summary!)
      assert.equal(
        extractRealLmsSlotTopic({
          _id: "sl_1",
          summary: "Hôm nay lớp học rất vui và làm bài tập dài dòng mô tả quá trình học tập.",
        }),
        "",
        "Q09: MUST NOT guess topic from summary prose"
      );
      assert.equal(
        extractRealLmsSlotTopic({ _id: "sl_2", title: "Buổi 3: Vòng lặp for và while" }),
        "Buổi 3: Vòng lặp for và while"
      );
      assert.equal(
        extractRealLmsSlotTopic({ _id: "sl_3", lesson: { title: "DOM Events & getElementById" } }),
        "DOM Events & getElementById"
      );
      assert.equal(extractRealLmsSlotTopic({ _id: "sl_4", title: "Slot 3" }), "", "Rejects generic 'Slot 3'");

      // buildSessionsFromGetClassById + enrichClassSessionsWithScheduleDates keep latestActiveSessionId on past/today
      const pastIso = new Date(Date.now() - 2 * 86400_000).toISOString().slice(0, 10) + "T01:00:00.000Z";
      const pastEndIso = new Date(Date.now() - 2 * 86400_000).toISOString().slice(0, 10) + "T03:00:00.000Z";
      const futureIso = new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10) + "T01:00:00.000Z";
      const futureEndIso = new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10) + "T03:00:00.000Z";
      const built = ClassSyncer.buildSessionsFromGetClassById(
        {
          slots: [
            {
              _id: "slot_past_1",
              index: 0,
              startTime: pastIso,
              endTime: pastEndIso,
              title: "Giới thiệu HTML & CSS",
              summary: "Đoạn tổng kết dài không dùng làm tên bài",
              studentAttendance: [{ status: "ATTENDED" }],
            },
            {
              _id: "slot_future_2",
              index: 1,
              startTime: futureIso,
              endTime: futureEndIso,
              summary: "Nội dung tổng kết nháp tương lai",
              studentAttendance: [],
            },
          ],
        },
        "SCHED_CLS",
        "SCHED_CLS"
      );
      assert.equal(built.latestActiveSessionId, "SCHED_CLS_SESS_01", "latestActiveSessionId stays on past/today slot");
      const s1 = built.sessions.find((x) => x.sessionNumber === 1)!;
      const s2 = built.sessions.find((x) => x.sessionNumber === 2)!;
      assert.ok(Boolean(s1.date), "Past slot has attended date");
      assert.equal(s1.startTime, "08:00");
      assert.equal(s1.endTime, "10:00");
      assert.equal(s1.lmsTopic, "Giới thiệu HTML & CSS");
      assert.equal(s1.topicSource, "LMS");
      assert.equal(s1.lmsSlotId, "slot_past_1");

      assert.equal(s2.date, "", "Future slot date MUST stay empty");
      assert.ok(Boolean(s2.scheduledDate), "Future slot scheduledDate populated");
      assert.equal(s2.startTime, "08:00");
      assert.equal(s2.endTime, "10:00");
      assert.equal(s2.lmsTopic, "", "Summary prose not used as lmsTopic");
      assert.equal(s2.lmsSlotId, "slot_future_2");

      // Also directly exercise enrichClassSessionsWithScheduleDates on future slot
      const enrichSessions: any[] = [
        { classId: "EN_CLS", className: "EN_CLS", sessionId: "EN_CLS_SESS_01", sessionNumber: 1, date: "" },
        { classId: "EN_CLS", className: "EN_CLS", sessionId: "EN_CLS_SESS_02", sessionNumber: 2, date: "" },
      ];
      const enRes = enrichClassSessionsWithScheduleDates({
        classCode: "EN_CLS",
        sessions: enrichSessions,
        latestActiveSessionId: "EN_CLS_SESS_01",
        slots: [
          { _id: "en_1", index: 0, startTime: pastIso, endTime: pastEndIso, title: "Bài 1 Thực Tế" },
          { _id: "en_2", index: 1, startTime: futureIso, endTime: futureEndIso },
        ],
      });
      assert.equal(enRes.latestActiveSessionId, "EN_CLS_SESS_01");
      assert.equal(enrichSessions[0].lmsTopic, "Bài 1 Thực Tế");
      assert.equal(enrichSessions[1].date, "");
      assert.ok(Boolean(enrichSessions[1].scheduledDate));
      assert.equal(enrichSessions[1].startTime, "08:00");
      assert.equal(enrichSessions[1].endTime, "10:00");

      // Legacy SQLite table migration test on a separate temp DB file
      const legacyDbPath = path.join(tempRoot, "legacy_v3941.db");
      const legacyRawDb = new Database(legacyDbPath);
      legacyRawDb.exec(`
        CREATE TABLE classes_sessions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          classId TEXT NOT NULL,
          className TEXT NOT NULL,
          sessionId TEXT NOT NULL,
          sessionNumber INTEGER NOT NULL,
          topic TEXT DEFAULT '',
          date TEXT DEFAULT '',
          createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
          updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
          UNIQUE(classId, sessionId)
        );
        CREATE TABLE session_feedbacks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          classId TEXT NOT NULL,
          sessionId TEXT NOT NULL,
          studentId TEXT NOT NULL,
          attendanceStatus TEXT NOT NULL DEFAULT 'UNKNOWN',
          quickTagsJson TEXT DEFAULT '[]',
          teacherNote TEXT DEFAULT '',
          strengths TEXT DEFAULT '',
          improvements TEXT DEFAULT '',
          actionPlan TEXT DEFAULT '',
          finalText TEXT DEFAULT '',
          contentHash TEXT DEFAULT '',
          status TEXT NOT NULL DEFAULT 'DRAFT',
          verifiedAt TEXT DEFAULT NULL,
          errorMessage TEXT DEFAULT NULL,
          versionMetaJson TEXT DEFAULT '{}',
          checkpointDataJson TEXT DEFAULT '{}',
          createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
          updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
          UNIQUE(classId, sessionId, studentId)
        );
        INSERT INTO session_feedbacks (classId, sessionId, studentId, finalText, status, errorMessage)
        VALUES ('LEG_CLS', 'LEG_CLS_SESS_02', 'S1', 'LOCAL_TEXT', 'DRAFT',
          'Nhận xét trên LMS đã thay đổi khác với bản đã xác nhận — đã hạ về DRAFT để giáo viên kiểm tra (giữ nguyên nội dung cục bộ, không tự ghi đè hay đẩy lại).');
        INSERT INTO session_feedbacks (classId, sessionId, studentId, finalText, status, errorMessage)
        VALUES ('LEG_CLS', 'LEG_CLS_SESS_02', 'S2', 'LOCAL_TEXT_2', 'DRAFT',
          'Lỗi mạng tạm thời');
      `);
      legacyRawDb.close();

      closeDb();
      const origDbPath = process.env.MINDX_DB_PATH;
      process.env.MINDX_DB_PATH = legacyDbPath;
      try {
        const migratedDb = getDb();
        const migCsCols = (
          migratedDb.prepare(`PRAGMA table_info(classes_sessions)`).all() as Array<{ name: string }>
        ).map((c) => c.name);
        for (const col of ["lmsTopic", "topicSource", "lmsSlotId", "scheduledDate", "startTime", "endTime"]) {
          assert.ok(migCsCols.includes(col), `Legacy DB migration added '${col}'`);
        }
        const s1Mig = migratedDb
          .prepare(`SELECT reconciliationAlert FROM session_feedbacks WHERE studentId = 'S1'`)
          .get() as any;
        const s2Mig = migratedDb
          .prepare(`SELECT reconciliationAlert FROM session_feedbacks WHERE studentId = 'S2'`)
          .get() as any;
        assert.ok(
          isLegacyL15DriftErrorMessage(s1Mig.reconciliationAlert),
          "Legacy L15 drift errorMessage backfilled into reconciliationAlert"
        );
        assert.equal(s2Mig.reconciliationAlert, null, "Non-L15 network error NOT backfilled into reconciliationAlert");
        assert.equal(migrateLegacyReconciliationAlerts(migratedDb), 0, "Migration is idempotent");
      } finally {
        closeDb();
        process.env.MINDX_DB_PATH = origDbPath;
      }
      // Re-open primary temp DB
      getDb();
    }
    console.log("  -> PASS [5/6].");

    // =========================================================================
    // 6. [L15, A01-A03, Q07, Q27, Q28] Dedicated L15 Alert & Atomic AI Proposal Save
    // =========================================================================
    console.log("6. [L15, A01-A03, Q07, Q27, Q28] Dedicated L15 reconciliationAlert & atomic AI quick-fix save...");
    {
      const l15Cls = "L15_ATOMIC_CLS";
      const l15Sess = `${l15Cls}_SESS_02`;
      const l15Stu = "6a0000000000000000000001";
      const l15LmsClsId = "6b0000000000000000000001";

      studentRepo.upsert({
        studentId: l15Stu,
        lmsStudentId: l15Stu,
        classId: l15Cls,
        fullName: "Phạm Minh Anh",
        isActive: 1,
      });
      classSessionRepo.upsert({
        classId: l15Cls,
        className: l15Cls,
        sessionId: l15Sess,
        sessionNumber: 2,
        date: "16/12/2026",
        topic: "Buổi 2",
      });

      const originalLocalText = [
        "- **Điểm mạnh của học viên:** Con làm bài cẩn thận và hoàn thành đúng tiến độ.",
        "- **Điểm cần cải thiện:** Cần đọc kỹ đề trước khi gõ lệnh.",
        "- **Lời khuyên:** Ba mẹ nhắc con ôn bài 15 phút mỗi ngày nhé.",
      ].join("\n");
      sessionFeedbackRepo.upsert({
        classId: l15Cls,
        sessionId: l15Sess,
        studentId: l15Stu,
        attendanceStatus: "PRESENT",
        quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
        teacherNote: "Cần đọc kỹ đề",
        strengths: "Con làm bài cẩn thận và hoàn thành đúng tiến độ.",
        improvements: "Cần đọc kỹ đề trước khi gõ lệnh.",
        actionPlan: "Ba mẹ nhắc con ôn bài 15 phút mỗi ngày nhé.",
        finalText: originalLocalText,
        contentHash: calculateSha256(originalLocalText),
        status: "VERIFIED",
        verifiedAt: "2026-12-16 10:00:00",
        versionMetaJson: JSON.stringify({ rowVer: 1, fields: {} }),
      });

      // Trigger L15 drift via real syncClass persistence (LMS has different comment)
      const gqPayload = {
        id: l15LmsClsId,
        students: [{ activeInClass: true, student: { id: l15Stu, fullName: "Phạm Minh Anh" } }],
        slots: [
          {
            _id: "slot_l15_2",
            index: 1,
            studentAttendance: [
              {
                _id: "att_l15_2",
                status: "ATTENDED",
                comment: "LMS đã bị sửa bởi người khác trên web",
                commentByAreas: [
                  {
                    type: "CONTENT",
                    content: "LMS đã bị sửa bởi người khác trên web",
                    commentAreaId: "area_1",
                  },
                ],
                student: { id: l15Stu, fullName: "Phạm Minh Anh" },
              },
            ],
          },
        ],
      };
      (ClassSyncer as any).persistSyncedClassData({
        jobId: "test-l15-drift",
        classId: l15Cls,
        classCode: l15Cls,
        sessions: [
          {
            classId: l15Cls,
            className: l15Cls,
            sessionId: l15Sess,
            sessionNumber: 2,
            topic: "Buổi 2",
            date: "16/12/2026",
          },
        ],
        students: ClassSyncer.buildStudentsFromGetClassById(gqPayload, l15Cls),
        latestActiveSessionId: l15Sess,
        classByIdGqlData: gqPayload,
        syncedLmsClassId: l15LmsClsId,
        shouldSyncCompletion: true,
        preferLmsVerified: true,
      });

      const afterDrift = sessionFeedbackRepo.findOne(l15Cls, l15Sess, l15Stu)!;
      assert.equal(afterDrift.status, "DRAFT", "L15 demotes VERIFIED -> DRAFT");
      assert.equal(afterDrift.finalText, originalLocalText, "L15 preserves local finalText");
      assert.ok(
        Boolean(afterDrift.reconciliationAlert) &&
          /Nhận xét trên LMS đã thay đổi/i.test(String(afterDrift.reconciliationAlert)),
        `L15 sets dedicated reconciliationAlert, got: ${afterDrift.reconciliationAlert}`
      );
      const alertText = afterDrift.reconciliationAlert!;

      // Normal save-draft edit MUST preserve reconciliationAlert!
      const draftRes = await saveDraftRoute.POST(
        makeLocalReq("http://127.0.0.1:3000/api/session-comments/save-draft", {
          classId: l15Cls,
          sessionId: l15Sess,
          studentId: l15Stu,
          finalText: originalLocalText + " (sửa tay)",
          strengths: "Con làm bài cẩn thận và hoàn thành đúng tiến độ.",
          improvements: "Cần đọc kỹ đề trước khi gõ lệnh.",
          actionPlan: "Ba mẹ nhắc con ôn bài 15 phút mỗi ngày nhé.",
        })
      );
      assert.equal(draftRes.status, 200);
      const draftJson = await draftRes.json();
      assert.equal(draftJson.reconciliationAlert, alertText);
      const afterDraft = sessionFeedbackRepo.findOne(l15Cls, l15Sess, l15Stu)!;
      assert.equal(
        afterDraft.reconciliationAlert,
        alertText,
        "L15/Q07: save-draft MUST NOT wipe reconciliationAlert"
      );

      // Internal approve MUST preserve reconciliationAlert!
      const apKeepAlert = await approveRoute.POST(
        makeLocalReq("http://127.0.0.1:3000/api/session-comments/approve", {
          classId: l15Cls,
          sessionId: l15Sess,
          studentId: l15Stu,
          attendanceStatus: "PRESENT",
          approvedText: afterDraft.finalText,
        })
      );
      assert.equal(apKeepAlert.status, 200);
      assert.equal(
        sessionFeedbackRepo.findOne(l15Cls, l15Sess, l15Stu)?.reconciliationAlert,
        alertText,
        "Internal approve MUST preserve reconciliationAlert until verified on LMS"
      );

      // FAILED status update (network error) MUST preserve reconciliationAlert!
      sessionFeedbackRepo.updateStatus(l15Cls, l15Sess, l15Stu, "FAILED", null, "Network timeout");
      assert.equal(
        sessionFeedbackRepo.findOne(l15Cls, l15Sess, l15Stu)?.reconciliationAlert,
        alertText,
        "FAILED status MUST preserve reconciliationAlert"
      );

      // Reset to DRAFT with known field versions for A01-A03 & atomic AI quick-fix tests
      const baseMeta = {
        rowVer: 2,
        fields: {
          finalText: { ver: 1, cid: "TAB_B", rev: 2 },
          strengths: { ver: 2, cid: "TAB_B", rev: 2 },
          improvements: { ver: 1, cid: "TAB_B", rev: 2 },
          actionPlan: { ver: 1, cid: "TAB_B", rev: 2 },
        },
      };
      getDb()
        .prepare(
          `UPDATE session_feedbacks
           SET status = 'DRAFT',
               strengths = 'TAB_B_STRENGTHS',
               improvements = 'ORIG_IMPROVEMENTS',
               actionPlan = 'ORIG_ACTION',
               finalText = 'ORIG_FINAL',
               versionMetaJson = ?
           WHERE classId = ? AND sessionId = ? AND studentId = ?`
        )
        .run(JSON.stringify(baseMeta), l15Cls, l15Sess, l15Stu);

      const snapshotBeforeA02 = sessionFeedbackRepo.findOne(l15Cls, l15Sess, l15Stu)!;
      const pinsBeforeA02 = computeFeedbackContextPins(snapshotBeforeA02, l15Cls);

      // A02: Tab A tries atomic AI proposal with stale strengths fieldBaseVer=1 (< cur 2) while finalText=1 (== cur 1)
      // MUST reject ALL 4 fields with HTTP 409 (0 partial write, 0 hybrid state!)
      const a02Res = await saveDraftRoute.POST(
        makeLocalReq("http://127.0.0.1:3000/api/session-comments/save-draft", {
          classId: l15Cls,
          sessionId: l15Sess,
          studentId: l15Stu,
          applyAiProposal: true,
          strengths: "AI_STRENGTHS",
          improvements: "AI_IMPROVEMENTS",
          actionPlan: "AI_ACTION",
          finalText: "AI_FINAL",
          fieldBaseMap: { finalText: 1, strengths: 1 },
          contextPin: pinsBeforeA02,
        })
      );
      assert.equal(a02Res.status, 409, "A02: stale strengths rejects entire atomic AI proposal with 409");
      const a02Body = await a02Res.json();
      assert.equal(a02Body.conflict, true);
      const afterA02 = sessionFeedbackRepo.findOne(l15Cls, l15Sess, l15Stu)!;
      assert.equal(afterA02.strengths, "TAB_B_STRENGTHS", "A02: 0 partial write on strengths");
      assert.equal(afterA02.improvements, "ORIG_IMPROVEMENTS", "A02: 0 partial write on improvements");
      assert.equal(afterA02.actionPlan, "ORIG_ACTION", "A02: 0 partial write on actionPlan");
      assert.equal(afterA02.finalText, "ORIG_FINAL", "A02: 0 partial write on finalText (no hybrid!)");

      // A03: Every single pin mismatch rejects atomically with 409 & 0 writes
      const mismatchPins: Array<[string, Record<string, unknown>]> = [
        ["expectedRowVer", { expectedRowVer: 999 }],
        ["expectedStatus", { expectedStatus: "APPROVED" }],
        ["expectedReconciliationAlert", { expectedReconciliationAlert: null }],
        ["expectedDraftTextHash", { expectedDraftTextHash: "deadbeef" }],
        ["expectedTeacherNoteHash", { expectedTeacherNoteHash: "deadbeef" }],
        ["expectedQuickTagsHash", { expectedQuickTagsHash: "deadbeef" }],
        ["expectedAttendanceStatus", { expectedAttendanceStatus: "ABSENT" }],
        ["expectedCheckpointCoreHash", { expectedCheckpointCoreHash: "deadbeef" }],
      ];
      for (const [label, badPin] of mismatchPins) {
        const res = await saveDraftRoute.POST(
          makeLocalReq("http://127.0.0.1:3000/api/session-comments/save-draft", {
            classId: l15Cls,
            sessionId: l15Sess,
            studentId: l15Stu,
            applyAiProposal: true,
            strengths: "AI_STRENGTHS",
            improvements: "AI_IMPROVEMENTS",
            actionPlan: "AI_ACTION",
            finalText: "AI_FINAL",
            contextPin: { ...pinsBeforeA02, ...badPin },
          })
        );
        assert.equal(res.status, 409, `Q28: pin mismatch '${label}' MUST return 409`);
        const cur = sessionFeedbackRepo.findOne(l15Cls, l15Sess, l15Stu)!;
        assert.equal(cur.finalText, "ORIG_FINAL", `Q28: pin mismatch '${label}' writes 0 fields`);
        assert.equal(cur.strengths, "TAB_B_STRENGTHS");
      }

      // A01 / Happy path: ALL pins match -> atomically updates ALL 4 fields AND preserves reconciliationAlert!
      const a01Res = await saveDraftRoute.POST(
        makeLocalReq("http://127.0.0.1:3000/api/session-comments/save-draft", {
          classId: l15Cls,
          sessionId: l15Sess,
          studentId: l15Stu,
          applyAiProposal: true,
          strengths: "AI_STRENGTHS_OK",
          improvements: "AI_IMPROVEMENTS_OK",
          actionPlan: "AI_ACTION_OK",
          finalText: "AI_FINAL_OK",
          fieldBaseMap: { finalText: 1, strengths: 2, improvements: 1, actionPlan: 1 },
          contextPin: pinsBeforeA02,
        })
      );
      assert.equal(a01Res.status, 200, "A01: matching pins apply atomically with 200");
      const a01Body = await a01Res.json();
      assert.equal(a01Body.applied, true);
      assert.equal(a01Body.atomic, true);
      assert.equal(a01Body.reconciliationAlert, alertText, "AI apply preserves reconciliationAlert");
      const afterA01 = sessionFeedbackRepo.findOne(l15Cls, l15Sess, l15Stu)!;
      assert.equal(afterA01.strengths, "AI_STRENGTHS_OK");
      assert.equal(afterA01.improvements, "AI_IMPROVEMENTS_OK");
      assert.equal(afterA01.actionPlan, "AI_ACTION_OK");
      assert.equal(afterA01.finalText, "AI_FINAL_OK");
      assert.equal(afterA01.reconciliationAlert, alertText, "Q27: DB reconciliationAlert still intact after AI apply");

      // Explicit teacher dismissal clears reconciliationAlert
      const dismissRes = await saveDraftRoute.POST(
        makeLocalReq("http://127.0.0.1:3000/api/session-comments/save-draft", {
          classId: l15Cls,
          sessionId: l15Sess,
          studentId: l15Stu,
          finalText: "AI_FINAL_OK",
          clearReconciliationAlert: true,
        })
      );
      assert.equal(dismissRes.status, 200);
      assert.equal(
        sessionFeedbackRepo.findOne(l15Cls, l15Sess, l15Stu)?.reconciliationAlert,
        null,
        "Explicit clearReconciliationAlert: true clears alert"
      );

      // Re-seed alert and confirm markVerified ALSO clears it
      sessionFeedbackRepo.upsert({
        classId: l15Cls,
        sessionId: l15Sess,
        studentId: l15Stu,
        attendanceStatus: "PRESENT",
        finalText: "AI_FINAL_OK",
        contentHash: calculateSha256("AI_FINAL_OK"),
        status: "APPROVED",
        reconciliationAlert: alertText,
      });
      assert.equal(sessionFeedbackRepo.findOne(l15Cls, l15Sess, l15Stu)?.reconciliationAlert, alertText);
      sessionFeedbackRepo.markVerified(l15Cls, l15Sess, l15Stu, calculateSha256("AI_FINAL_OK"));
      assert.equal(
        sessionFeedbackRepo.findOne(l15Cls, l15Sess, l15Stu)?.reconciliationAlert,
        null,
        "markVerified clears reconciliationAlert"
      );

      // Per-criterion source tracking on save-draft (editing 1 star -> MIXED)
      const cpCls = "VT-C4K-JSA15";
      const cpSess6 = `${cpCls}_SESS_06`;
      const cpStu = "STU_CUSTOM_1";
      const full9 = parseCompetencyScoresPure({});
      const lmsSrc9 = Object.fromEntries(COMPETENCY_KEYS.map((k) => [k, "LMS_CONFIRMED"]));
      sessionFeedbackRepo.upsert({
        classId: cpCls,
        sessionId: cpSess6,
        studentId: cpStu,
        attendanceStatus: "PRESENT",
        finalText: "Draft text",
        status: "DRAFT",
        checkpointDataJson: JSON.stringify({
          cpStage: 1,
          isRobotics: false,
          theoryScore: 4,
          practiceScore: 4,
          competencyScores: full9,
          lmsCompetencyScores: full9,
          competencySourceByKey: lmsSrc9,
          competencySource: "LMS_CONFIRMED",
          source: "LMS_SYNC",
        }),
      });
      const editOneStarRes = await saveDraftRoute.POST(
        makeLocalReq("http://127.0.0.1:3000/api/session-comments/save-draft", {
          classId: cpCls,
          sessionId: cpSess6,
          studentId: cpStu,
          checkpointData: {
            cpStage: 1,
            competencyScores: { ...full9, skillCreativity: 2 },
          },
        })
      );
      assert.equal(editOneStarRes.status, 200);
      const afterEditStar = parseCheckpointDataJson(
        sessionFeedbackRepo.findOne(cpCls, cpSess6, cpStu)?.checkpointDataJson
      )!;
      assert.equal(afterEditStar.competencySource, "MIXED", "Editing 1 LMS star yields MIXED aggregate source");
      assert.equal(afterEditStar.competencySourceByKey?.skillCreativity, "MANUAL_UI");
      assert.equal(afterEditStar.competencySourceByKey?.knowledgeInClass, "LMS_CONFIRMED");
    }
    console.log("  -> PASS [6/6].");

    // =========================================================================
    // [7/7] P1 #3 Full V08/Q01 & V05-V07/V10 Wiring (checkpoint-sync, loader,
    //       list, comment-generator, preserveManualCompetency & LEGO 7-key hash)
    // =========================================================================
    console.log("7. [P1 #3] Full V08/Q01 & V05-V07/V10 wiring across checkpoint-sync, loader, list & comment-generator...");
    {
      const cpSyncRoute = await import("../src/app/api/session-comments/checkpoint-sync/route");
      const listRoute = await import("../src/app/api/session-comments/list/route");
      const loaderMod = await import("../src/lib/checkpoint/checkpoint-history-loader");
      const { CommentGenerator } = await import("../src/lib/gemini/comment-generator");
      const { computeCheckpointDataForSession } = loaderMod;

      // Seed VT-C4K-JSA15 (JSA custom [6, 10]) & VT-C4K-NOCP01 (NOCP custom [])
      const jsaCls = "VT-C4K-JSA15";
      const nocpCls = "VT-C4K-NOCP01";
      for (let s = 1; s <= 10; s++) {
        classSessionRepo.upsert({
          classId: jsaCls,
          className: jsaCls,
          sessionId: `${jsaCls}_SESS_${String(s).padStart(2, "0")}`,
          sessionNumber: s,
          topic: `Buổi ${s}`,
          date: `${String(s).padStart(2, "0")}/11/2026`,
        });
      }
      studentRepo.upsert({
        studentId: "STU_JSA_WIRING",
        classId: jsaCls,
        fullName: "Nguyễn Hải Đăng",
        isActive: 1,
      });
      sessionFeedbackRepo.upsert({
        classId: jsaCls,
        sessionId: `${jsaCls}_SESS_01`,
        studentId: "STU_JSA_WIRING",
        attendanceStatus: "PRESENT",
        quickTagsJson: JSON.stringify(["🌟 Xuất sắc, tư duy logic tốt"]),
        status: "VERIFIED",
        finalText: "Buổi 1 rất tốt.",
      });
      classSessionRepo.upsert({
        classId: nocpCls,
        className: nocpCls,
        sessionId: `${nocpCls}_SESS_05`,
        sessionNumber: 5,
        topic: "Buổi 5 thường",
        date: "05/11/2026",
      });
      studentRepo.upsert({
        studentId: "STU_NOCP_1",
        classId: nocpCls,
        fullName: "Trần Thanh Mai",
        isActive: 1,
      });
      sessionFeedbackRepo.upsert({
        classId: nocpCls,
        sessionId: `${nocpCls}_SESS_01`,
        studentId: "STU_NOCP_1",
        attendanceStatus: "PRESENT",
        quickTagsJson: JSON.stringify(["🌟 Xuất sắc, tư duy logic tốt"]),
        status: "VERIFIED",
        finalText: "Buổi 1 tốt.",
      });

      // 7a. checkpoint-sync/route.ts: JSA S6 & S10 -> 200; JSA S5 & NOCP S5 -> 400!
      const syncS6 = await cpSyncRoute.POST(
        makeLocalReq("http://127.0.0.1:3000/api/session-comments/checkpoint-sync", {
          classCode: jsaCls,
          sessionId: `${jsaCls}_SESS_06`,
          syncFromLms: false,
          forceRecalculate: false,
        })
      );
      const syncS6Json = await syncS6.json();
      assert.equal(syncS6.status, 200, `JSA custom [6,10] checkpoint-sync S6 MUST return 200: ${JSON.stringify(syncS6Json)}`);
      assert.equal(syncS6Json.cpStage, 1);
      assert.ok(syncS6Json.byStudent?.["STU_JSA_WIRING"], "JSA S6 must compute STU_JSA_WIRING");

      const syncS10 = await cpSyncRoute.POST(
        makeLocalReq("http://127.0.0.1:3000/api/session-comments/checkpoint-sync", {
          classCode: jsaCls,
          sessionId: `${jsaCls}_SESS_10`,
          syncFromLms: false,
          forceRecalculate: false,
        })
      );
      const syncS10Json = await syncS10.json();
      assert.equal(syncS10.status, 200, "JSA custom [6,10] checkpoint-sync S10 MUST return 200");
      assert.equal(syncS10Json.cpStage, 2);

      const syncS5 = await cpSyncRoute.POST(
        makeLocalReq("http://127.0.0.1:3000/api/session-comments/checkpoint-sync", {
          classCode: jsaCls,
          sessionId: `${jsaCls}_SESS_05`,
          syncFromLms: false,
        })
      );
      assert.equal(syncS5.status, 400, "JSA custom [6,10] checkpoint-sync S5 MUST return 400");

      const syncNocp5 = await cpSyncRoute.POST(
        makeLocalReq("http://127.0.0.1:3000/api/session-comments/checkpoint-sync", {
          classCode: nocpCls,
          sessionId: `${nocpCls}_SESS_05`,
          syncFromLms: false,
        })
      );
      assert.equal(syncNocp5.status, 400, "NOCP empty [] checkpoint-sync S5 MUST return 400");

      // 7b. checkpoint-history-loader.ts & list/route.ts
      const loaderS6 = computeCheckpointDataForSession({
        classId: jsaCls,
        sessionId: `${jsaCls}_SESS_06`,
        sessionNumber: 6,
        forceRecalculate: false,
        persist: false,
      });
      assert.equal(loaderS6.isCheckpoint, true);
      assert.equal(loaderS6.cpStage, 1);
      assert.ok(loaderS6.byStudent["STU_JSA_WIRING"]);

      const loaderS5 = computeCheckpointDataForSession({
        classId: jsaCls,
        sessionId: `${jsaCls}_SESS_05`,
        sessionNumber: 5,
        forceRecalculate: false,
        persist: false,
      });
      assert.equal(loaderS5.isCheckpoint, false);
      assert.deepEqual(loaderS5.byStudent, {});

      const loaderNocp5 = computeCheckpointDataForSession({
        classId: nocpCls,
        sessionId: `${nocpCls}_SESS_05`,
        sessionNumber: 5,
        forceRecalculate: false,
        persist: false,
      });
      assert.equal(loaderNocp5.isCheckpoint, false);

      const listJsaS6 = await (
        await listRoute.GET(
          new Request(
            `http://127.0.0.1:3000/api/session-comments/list?classId=${jsaCls}&sessionId=${jsaCls}_SESS_06`,
            { headers: { host: "127.0.0.1:3000" } }
          )
        )
      ).json();
      assert.equal(listJsaS6?.data?.checkpointStageInfo?.isCheckpoint, true);
      assert.equal(listJsaS6?.data?.checkpointStageInfo?.cpStage, 1);
      assert.ok(listJsaS6?.data?.checkpointByStudent?.["STU_JSA_WIRING"]);

      const listJsaS5 = await (
        await listRoute.GET(
          new Request(
            `http://127.0.0.1:3000/api/session-comments/list?classId=${jsaCls}&sessionId=${jsaCls}_SESS_05`,
            { headers: { host: "127.0.0.1:3000" } }
          )
        )
      ).json();
      assert.equal(listJsaS5?.data?.checkpointStageInfo?.isCheckpoint, false);
      assert.deepEqual(listJsaS5?.data?.checkpointByStudent || {}, {});

      // 7c. comment-generator.ts: JSA S5 & NOCP S5 with NO tags/note MUST return INSUFFICIENT_INFO (not forced Checkpoint!)
      const batchJsaS5 = await CommentGenerator.generateBatchComments(
        {
          classId: jsaCls,
          classCode: jsaCls,
          sessionId: `${jsaCls}_SESS_05`,
          sessionNumber: 5,
          topic: "Buổi 5 ôn tập",
        },
        [
          {
            studentId: "STU_JSA_WIRING",
            fullName: "Nguyễn Hải Đăng",
            isActive: true,
            attendanceStatus: "PRESENT",
            quickTags: [],
            teacherNote: "",
          },
        ]
      );
      assert.equal(
        batchJsaS5[0]?.status,
        "INSUFFICIENT_INFO",
        "JSA custom [6,10] S5 without tags/note MUST return INSUFFICIENT_INFO (not forced as B5 Checkpoint!)"
      );

      const batchNocpS5 = await CommentGenerator.generateBatchComments(
        {
          classId: nocpCls,
          classCode: nocpCls,
          sessionId: `${nocpCls}_SESS_05`,
          sessionNumber: 5,
          topic: "Buổi 5 thường",
        },
        [
          {
            studentId: "STU_NOCP_1",
            fullName: "Trần Thanh Mai",
            isActive: true,
            attendanceStatus: "PRESENT",
            quickTags: [],
            teacherNote: "",
          },
        ]
      );
      assert.equal(
        batchNocpS5[0]?.status,
        "INSUFFICIENT_INFO",
        "NOCP empty [] S5 without tags/note MUST return INSUFFICIENT_INFO"
      );

      // 7d. preserveManualCompetency (V10): MUST preserve MIXED + MANUAL_UI competencySourceByKey!
      const manualMixedSrcByKey = Object.fromEntries(
        COMPETENCY_KEYS.map((k) => [k, k === "knowledgeInClass" ? "MANUAL_UI" : "LMS_CONFIRMED"])
      );
      const manualScores9 = { ...parseCompetencyScoresPure({}), knowledgeInClass: 2 };
      sessionFeedbackRepo.upsert({
        classId: jsaCls,
        sessionId: `${jsaCls}_SESS_06`,
        studentId: "STU_JSA_WIRING",
        attendanceStatus: "PRESENT",
        finalText: "Nhận xét nháp CP1",
        status: "DRAFT",
        checkpointDataJson: JSON.stringify({
          cpStage: 1,
          isRobotics: false,
          theoryScore: 4,
          practiceScore: 4,
          competencyScores: manualScores9,
          competencyAverage: 3.78,
          competencySource: "MIXED",
          competencySourceByKey: manualMixedSrcByKey,
          userEditedCompetency: true,
          source: "MANUAL_UI",
        }),
      });
      const afterManualLoader = computeCheckpointDataForSession({
        classId: jsaCls,
        sessionId: `${jsaCls}_SESS_06`,
        sessionNumber: 6,
        forceRecalculate: false,
        persist: true,
      });
      const preservedCp = afterManualLoader.byStudent["STU_JSA_WIRING"];
      assert.equal(
        preservedCp.competencySource,
        "MIXED",
        "V10: preserveManualCompetency MUST preserve competencySource='MIXED' (not overwrite to AUTO_SUGGESTED)"
      );
      assert.equal(
        preservedCp.competencySourceByKey?.knowledgeInClass,
        "MANUAL_UI",
        "V10: preserveManualCompetency MUST preserve knowledgeInClass='MANUAL_UI'"
      );
      assert.equal(
        preservedCp.competencySourceByKey?.skillCommunication,
        "LMS_CONFIRMED",
        "V10: preserveManualCompetency MUST preserve unmodified LMS_CONFIRMED keys"
      );

      // 7e. LEGO 7-key hash inside checkpoint-history-loader persist (V05-V07):
      // Changing ONLY hidden 2 non-LEGO keys must NOT trigger coreScoresChanged or demote APPROVED!
      const legoLoaderCls = "VT-C4K-ROB4B99";
      const legoLoaderSess = `${legoLoaderCls}_SESS_05`;
      classSessionRepo.upsert({
        classId: legoLoaderCls,
        className: legoLoaderCls,
        sessionId: legoLoaderSess,
        sessionNumber: 5,
        topic: "Checkpoint 1 LEGO",
        date: "05/11/2026",
      });
      studentRepo.upsert({
        studentId: "STU_LEGO_LDR",
        classId: legoLoaderCls,
        fullName: "Phạm Gia Hưng",
        isActive: 1,
      });
      const legoManualScores = {
        knowledgeInClass: 5,
        knowledgeSelfStudy: 1, // non-LEGO hidden key
        skillCommunication: 4,
        skillComputerUse: 4,
        skillProblemSolving: 5,
        skillCreativity: 4,
        skillComputational: 5,
        attitudeHomework: 1, // non-LEGO hidden key
        attitudeInClass: 5,
      };
      const legoBasePayload = {
        cpStage: 1 as const,
        isRobotics: true,
        isLego: true,
        theoryScore: null,
        practiceScore: null,
        competencyScores: legoManualScores,
        competencyAverage: calculateCompetencyAverageForClassPure(legoManualScores, legoLoaderCls),
        competencySource: "MANUAL_UI" as const,
        competencySourceByKey: Object.fromEntries(LEGO_COMPETENCY_KEYS.map((k) => [k, "MANUAL_UI"])),
        userEditedCompetency: true,
        source: "MANUAL_UI" as const,
      };
      const legoSnapHash = extractCheckpointCoreSnapshotHash(
        JSON.stringify(legoBasePayload),
        legoLoaderCls
      );
      const legoApprovedText =
        "📊 **Kết quả Checkpoint 1:** Điểm năng lực **4.57/5.0**\n- **Điểm mạnh của học viên:** Tốt.";
      sessionFeedbackRepo.upsert({
        classId: legoLoaderCls,
        sessionId: legoLoaderSess,
        studentId: "STU_LEGO_LDR",
        attendanceStatus: "PRESENT",
        finalText: legoApprovedText,
        contentHash: calculateSha256(legoApprovedText),
        status: "APPROVED",
        checkpointDataJson: JSON.stringify({
          ...legoBasePayload,
          approvedSnapshotHash: legoSnapHash,
        }),
      });
      computeCheckpointDataForSession({
        classId: legoLoaderCls,
        sessionId: legoLoaderSess,
        sessionNumber: 5,
        forceRecalculate: false,
        persist: true,
      });
      const legoRowAfterLoader = sessionFeedbackRepo.findOne(
        legoLoaderCls,
        legoLoaderSess,
        "STU_LEGO_LDR"
      )!;
      assert.equal(
        legoRowAfterLoader.status,
        "APPROVED",
        "V05-V07: LEGO 7-key hash in checkpoint-history-loader MUST NOT falsely demote APPROVED row"
      );
      assert.equal(
        parseCheckpointDataJson(legoRowAfterLoader.checkpointDataJson)?.approvedSnapshotHash,
        legoSnapHash,
        "V05-V07: approvedSnapshotHash must remain intact"
      );
    }
    console.log("  -> PASS [7/7].");

    console.log("\n✅ ALL v3.9.42 CORE CHECKPOINT, HASH, SCHEDULE, L15 ALERT & ATOMIC AI TESTS PASSED!");
  } finally {
    closeDb();
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error("❌ TEST FAILED:", err);
  process.exit(1);
});
