/**
 * ISOLATED TEST SUITE — v3.9.50 Robotics Checkpoint 4 & 8 Full Atomic Write to MindX LMS
 *
 * Strictly isolated in os.tmpdir() (0 touches to live data/, playwright-auth/, or live MindX LMS):
 *  [T01] Pure Cách A helpers, 2dp/1dp precision, v2 backward-compatible hash, totalScore & rank
 *  [T02] Robotics empty slot (Session 8 shape): atomic CHECKPOINT + 9 RATE + CONTENT + slotType/totalScore/rank + explicit 0/0
 *  [T03] Robotics Cách A custom Q1..Q10 + dynamic courseProcess questions + Read-after-Write tamper detection
 *  [T04] Fail-closed guards: partial score (LT without TH / TH without LT), invalid LT (3.7), question sum mismatch, header mismatch
 *  [T05] Robotics Overwrite Policy (Phương án 1): identical (0 prompt), conflict (0 write + keep APPROVED), stale snapshot blocked, confirmed overwrite succeeds, custom Q1..Q10 diff
 *  [T06] Coding (B5/B9) Denise/LMS strict read-only priority (never overwrite even with confirm), Denise 3.75 preserved, manual empty-slot write allowed, CSA04 unedited preserved
 *  [T07] LEGO 7-competency intact (no CHECKPOINT area without schema; writes cleanly when schema has checkpointCommentArea)
 *  [T08] sync-class.ts + checkpoint-history-loader.ts zero false VERIFIED->DRAFT drift + detects subsequent real LMS edit
 *  [T09] POST /api/session-comments/save-lms 400 validation + conflict response + GetClassWriteContextSafe fallback
 *  [T10] Playwright fallback modal (headless Chromium): write-eligible Robotics fill+verify, conflict fail-closed, Coding read-only 0-touch guard
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3950-cp-core-"));
const tempConfigDir = path.join(tempRoot, "config");
const tempTokenDir = path.join(tempRoot, "tokens");
fs.mkdirSync(tempConfigDir, { recursive: true });
fs.mkdirSync(tempTokenDir, { recursive: true });

process.env.MINDX_DB_PATH = path.join(tempRoot, "v3950_cp.db");
process.env.MINDX_DATA_DIR = tempRoot;
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_LMS_TOKEN_DIR = tempTokenDir;
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempRoot, "lms_class_ids.json");
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_LMS_API_WRITE = "true";

const ROB_COMP_9 = {
  knowledgeSelfStudy: 4,
  knowledgeInClass: 4,
  skillCommunication: 5,
  skillComputerUse: 4,
  skillProblemSolving: 4,
  skillCreativity: 4,
  skillComputational: 4,
  attitudeHomework: 4,
  attitudeInClass: 4,
};

const LEGO_COMP_7 = {
  knowledgeInClass: 4,
  skillComputational: 4,
  skillProblemSolving: 4,
  skillCreativity: 5,
  skillComputerUse: 4,
  skillCommunication: 4,
  attitudeInClass: 5,
};

function buildLiveRoboticsCourseProcess(customQuestions?: Array<{ id: string; question: string; grade: number }>) {
  const qs = customQuestions || [
    { id: "668e2f99e71f90e7630d4594", question: "1. ", grade: 0.5 },
    { id: "668e2f99e71f90e7630d4595", question: "2. ", grade: 0.5 },
    { id: "668e2f99e71f90e7630d4596", question: "3. ", grade: 0.5 },
    { id: "668e2f99e71f90e7630d4597", question: "4. ", grade: 0.5 },
    { id: "668e2f99e71f90e7630d4598", question: "5. ", grade: 0.5 },
    { id: "668e2f99e71f90e7630d4599", question: "6. ", grade: 0.5 },
    { id: "668e2f99e71f90e7630d459a", question: "7. ", grade: 0.5 },
    { id: "668e2f99e71f90e7630d459b", question: "8. ", grade: 0.5 },
    { id: "668e2f99e71f90e7630d459c", question: "9. ", grade: 0.5 },
    { id: "668e2f99e71f90e7630d459d", question: "10. ", grade: 0.5 },
  ];
  const makeCpSession = (session: number) => ({
    id: `cs_rob_${session}`,
    session,
    checkpointCommentArea: {
      id: "668e2f99e71f90e7630d4593",
      name: "[ĐNL2024] Checkpoint",
      fieldName: "checkpointForCodingDnl2024",
      type: "CHECKPOINT",
      isRequired: false,
      checkpoint: { gradeFrom: 0, gradeTo: 5, questions: qs },
    },
    evaluations: [
      {
        id: "ev_k",
        title: "KIẾN THỨC",
        commentAreas: [
          { id: "668d69d8e71f90e7630ce16c", name: "[ĐNL] Kiến thức học viên đã được học tại lớp", type: "RATE" },
          { id: "665e7d33181e0e47f6c63768", name: "[ĐNL] Kiến thức học viên tự học", type: "RATE" },
        ],
      },
      {
        id: "ev_s",
        title: "KỸ NĂNG",
        commentAreas: [
          { id: "668e5146e71f90e7630da552", name: "[ROB-ĐNL] Kỹ năng sử dụng máy tính", type: "RATE" },
          { id: "668e50ade71f90e7630da4b2", name: "[ROB-ĐNL] Tư duy sáng tạo mô hình", type: "RATE" },
          { id: "668e5005e71f90e7630da316", name: "[ROB-ĐNL] Kỹ năng giải quyết vấn đề", type: "RATE" },
          { id: "668e49ebe71f90e7630d9433", name: "Tư duy máy tính, tư duy thuật toán.ROB.ĐNL2024", type: "RATE" },
          { id: "668e2e7de71f90e7630d4316", name: "[ĐNL] Kỹ năng giao tiếp, hợp tác", type: "RATE" },
        ],
      },
      {
        id: "ev_a",
        title: "THÁI ĐỘ",
        commentAreas: [
          { id: "668e2f5be71f90e7630d44c1", name: "[ĐNL] Thái độ luyện tập về nhà", type: "RATE" },
          { id: "668e2eaee71f90e7630d434f", name: "[ĐNL] Thái độ học tập trên lớp", type: "RATE" },
        ],
      },
    ],
    otherComments: [
      { id: "67b54307f79c7bc326e017ff", name: "Đánh giá chung", type: "CONTENT" },
      { id: "670777c055bde44038509a1b", name: "KHẢO SÁT ĐÁNH GIÁ CHẤT LƯỢNG DỊCH VỤ - DÀNH CHO PHỤ HUYNH", type: "RATE" },
    ],
  });
  return {
    id: "cp_rob_2024",
    name: "[New] ROB (Version 2024)",
    configEvaluationRank: {
      isCalculate: true,
      evaluationRanks: [
        { minScore: "0", maxScore: "2.49", rank: "D" },
        { minScore: "2.5", maxScore: "3.99", rank: "C" },
        { minScore: "4", maxScore: "4.49", rank: "B" },
        { minScore: "4.5", maxScore: "5", rank: "A" },
      ],
    },
    checkpointSessions: [makeCpSession(4), makeCpSession(8)],
  };
}

function buildCommentWithHeader(header: string) {
  return (
    `${header}\n` +
    `- **Điểm mạnh của học viên:** Con hoàn thành tốt bài thực hành mô hình robot và giải thích logic rõ ràng.\n` +
    `- **Điểm cần cải thiện:** Con cần đọc kỹ yêu cầu trắc nghiệm trước khi chọn đáp án.\n` +
    `- **Lời khuyên:** Ba mẹ đồng hành cùng con ôn lại kiến thức cảm biến ở chặng tới.`
  );
}

interface MockGqlState {
  classesById: Record<string, any>;
  updateCalls: Array<any>;
  rejectNewWriteContextFields: boolean;
  tamperNextCheckpointReadback: null | ((cpArea: any) => void);
  tamperNextByAreasReadback?: null | ((areas: any[]) => void);
  enforceCheckpointGradeTreeRequired?: boolean;
}

function startMockLmsServer(state: MockGqlState): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        let parsed: any = {};
        try {
          parsed = JSON.parse(body || "{}");
        } catch {}
        const op = String(parsed.operationName || "");
        const query = String(parsed.query || "");
        const vars = parsed.variables || {};

        if (op === "GetClassWriteContext" && state.rejectNewWriteContextFields) {
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              errors: [{ message: 'Cannot query field "configEvaluationRank" on type "CourseProcess".' }],
            })
          );
          return;
        }

        if (
          op === "GetClassWriteContext" ||
          op === "GetClassWriteContextSafe" ||
          op === "GetClassById" ||
          op === "GetClassByIdSafe"
        ) {
          const doc = state.classesById[String(vars.id || "")];
          res.statusCode = 200;
          res.end(JSON.stringify({ data: { classesById: doc || null } }));
          return;
        }

        if (op === "UpdateSlotComment") {
          const payload = vars.payload || {};
          state.updateCalls.push(JSON.parse(JSON.stringify(payload)));
          const doc = state.classesById[String(payload.classId || "")];
          if (state.enforceCheckpointGradeTreeRequired && doc?.courseProcess?.checkpointGradeTrees && payload.studentComment) {
            const trees = doc.courseProcess.checkpointGradeTrees || [];
            const slotNum = Number(payload.sessionNumber);
            const tree = trees.find((t: any) => Number(t?.slot) === slotNum);
            const sentAreas = Array.isArray(payload.studentComment.byAreas) ? payload.studentComment.byAreas : [];
            const otherList =
              (doc.courseProcess.checkpointSessions || []).find((cs: any) => Number(cs?.session) === slotNum)
                ?.otherComments || [];
            if (tree && Array.isArray(tree.categories)) {
              const missingNames: string[] = [];
              for (const cat of tree.categories) {
                for (const item of cat?.items || []) {
                  if (!item?.required || item?.scorePart) continue;
                  const aidLower = String(item.commentAreaId || "").toLowerCase();
                  const found = sentAreas.find(
                    (a: any) =>
                      String(a?.commentAreaId || "").toLowerCase() === aidLower &&
                      a?.grade !== undefined &&
                      a?.grade !== null &&
                      Number.isFinite(Number(a.grade))
                  );
                  if (!found) {
                    const meta = otherList.find((o: any) => String(o?.id || "").toLowerCase() === aidLower);
                    missingNames.push(meta?.name || String(item.commentAreaId || ""));
                  }
                }
              }
              if (missingNames.length > 0) {
                res.statusCode = 200;
                res.end(
                  JSON.stringify({
                    data: null,
                    errors: [
                      {
                        message: `Required checkpoint items have no score: ${missingNames.join(", ")}`,
                        extensions: { code: "CHECKPOINT_REQUIRED_ITEMS_MISSING" },
                      },
                    ],
                  })
                );
                return;
              }
            }
          }
          if (doc && payload.studentComment) {
            const slot = (doc.slots || []).find((s: any) => String(s._id) === String(payload.slotId));
            const att = slot?.studentAttendance?.find(
              (a: any) => String(a._id) === String(payload.studentComment.studentAttendanceId)
            );
            if (att) {
              att.comment = payload.studentComment.content || att.comment;
              const nextAreas = JSON.parse(JSON.stringify(payload.studentComment.byAreas || []));
              if (state.tamperNextCheckpointReadback) {
                const cpArea = nextAreas.find(
                  (a: any) => String(a?.type || "").toUpperCase() === "CHECKPOINT" || a?.checkpoint
                );
                if (cpArea) {
                  state.tamperNextCheckpointReadback(cpArea);
                }
                state.tamperNextCheckpointReadback = null;
              }
              if (state.tamperNextByAreasReadback) {
                state.tamperNextByAreasReadback(nextAreas);
                state.tamperNextByAreasReadback = null;
              }
              att.commentByAreas = nextAreas;
            }
          }
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              data: {
                classes: {
                  updateSlotComment: doc || { id: payload.classId, slots: [] },
                },
              },
            })
          );
          return;
        }

        if (query.includes("classes(")) {
          res.statusCode = 200;
          res.end(JSON.stringify({ data: { classes: { data: [] } } }));
          return;
        }

        res.statusCode = 200;
        res.end(JSON.stringify({ data: {} }));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/graphql`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

async function run() {
  const {
    DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT,
    DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE,
    computeTheoryScoreFromQuestionResults,
    extractLmsCheckpointFromCommentByAreas,
    formatCheckpointScoreDisplay,
    formatCheckpointScoreHeaderLine,
    isCheckpointScoreEquivalentToLiveLms,
    isTheoryScoreValidForCheckpointQuestions,
    mapTheoryScoreToQuestionResults,
    normalizeCheckpointAutoScaleTo5,
    parseCheckpointDataJson,
    sanitizeTheoryQuestionResults,
  } = await import("../src/lib/checkpoint/checkpoint-competency");
  const {
    calculateSha256,
    classSessionRepo,
    closeDb,
    extractCheckpointCoreSnapshotHash,
    getDb,
    sessionFeedbackRepo,
    studentRepo,
    verifyCheckpointSnapshotHash,
  } = await import("../src/lib/db/sqlite");
  const {
    computeCheckpointTotalScoreAndRank,
    uploadSessionCommentsViaApi,
  } = await import("../src/lib/lms/lms-write-client");
  const { computeCheckpointDataForSession } = await import(
    "../src/lib/checkpoint/checkpoint-history-loader"
  );
  const { ClassSyncer } = await import("../src/lib/playwright/sync-class");
  const { CommentSaver } = await import("../src/lib/playwright/save-comments");
  const { BrowserManager } = await import("../src/lib/playwright/browser-manager");
  const { authService } = await import("../src/lib/playwright/auth");
  const { LmsHelpers } = await import("../src/lib/playwright/lms-helpers");
  const saveLmsRoute = await import("../src/app/api/session-comments/save-lms/route");

  const mockState: MockGqlState = {
    classesById: {},
    updateCalls: [],
    rejectNewWriteContextFields: false,
    tamperNextCheckpointReadback: null,
  };
  const mockServer = await startMockLmsServer(mockState);
  let passed = 0;

  const check = async (name: string, fn: () => void | Promise<void>) => {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  };

  try {
    console.log("=== [v3.9.50] Robotics Checkpoint 4 & 8 Core Write / Policy / Sync / Fallback Suite ===");

    // [T01] Pure Cách A helpers, 2dp/1dp precision, v2 hash compatibility, totalScore & rank
    await check("[T01] Pure Cách A helpers, 2dp/1dp precision, v2 hash compat, totalScore & rank", () => {
      assert.equal(DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT, 10);
      assert.equal(DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE, 0.5);

      const q7 = mapTheoryScoreToQuestionResults(3.5);
      assert.deepEqual(q7, [true, true, true, true, true, true, true, false, false, false]);
      assert.equal(computeTheoryScoreFromQuestionResults(q7!), 3.5);
      assert.deepEqual(mapTheoryScoreToQuestionResults(0), Array(10).fill(false));
      assert.deepEqual(mapTheoryScoreToQuestionResults(5), Array(10).fill(true));
      assert.equal(mapTheoryScoreToQuestionResults(3.7), null);
      assert.equal(mapTheoryScoreToQuestionResults(3.75), null);
      assert.equal(mapTheoryScoreToQuestionResults(5.5), null);
      assert.equal(mapTheoryScoreToQuestionResults(-0.5), null);
      assert.equal(mapTheoryScoreToQuestionResults(null), null);

      assert.equal(isTheoryScoreValidForCheckpointQuestions(0), true);
      assert.equal(isTheoryScoreValidForCheckpointQuestions(4.5), true);
      assert.equal(isTheoryScoreValidForCheckpointQuestions(3.75), false);
      assert.equal(isTheoryScoreValidForCheckpointQuestions(null), false);

      // Non-uniform question grades (prefix + subset sum + fail-closed)
      const customGrades = [0.5, 0.5, 1, 1, 2];
      assert.deepEqual(mapTheoryScoreToQuestionResults(2, customGrades), [true, true, true, false, false]);
      const sum35 = mapTheoryScoreToQuestionResults(3.5, customGrades);
      assert.ok(sum35 && Math.abs(computeTheoryScoreFromQuestionResults(sum35, customGrades)! - 3.5) <= 0.001);
      assert.equal(mapTheoryScoreToQuestionResults(0.25, customGrades), null);

      // Strict sanitizeTheoryQuestionResults
      assert.equal(sanitizeTheoryQuestionResults([true, false]), null);
      assert.deepEqual(sanitizeTheoryQuestionResults([true, false], 2), [true, false]);
      assert.equal(sanitizeTheoryQuestionResults([1, 0, 1, 0, 1, 0, 1, 0, 1, 0]), null);
      assert.equal(sanitizeTheoryQuestionResults(null), null);

      // Precision rule: 2dp when <= 5, 1dp when auto-scaling > 5
      assert.equal(normalizeCheckpointAutoScaleTo5("8,5"), 4.3);
      assert.equal(normalizeCheckpointAutoScaleTo5(90), 4.5);
      assert.equal(normalizeCheckpointAutoScaleTo5(3.75), 3.75);
      assert.equal(normalizeCheckpointAutoScaleTo5(4.25), 4.25);
      assert.equal(
        formatCheckpointScoreHeaderLine({ cpStage: 1, theoryScore: 3.5, practiceScore: 3.75, competencyAverage: 4.11 }),
        "📊 **Kết quả Checkpoint 1:** Lý thuyết **3.5/5.0** | Thực hành **3.75/5.0** | Điểm năng lực **4.11/5.0**"
      );

      // Backward-compatible v2 hash: null/omitted theoryQuestionResults produces IDENTICAL hash!
      const hOmitted = extractCheckpointCoreSnapshotHash(
        JSON.stringify({ cpStage: 1, theoryScore: 1, practiceScore: 4, competencyScores: ROB_COMP_9 }),
        "VT-ROB-ARMI01"
      );
      const hNull = extractCheckpointCoreSnapshotHash(
        JSON.stringify({ cpStage: 1, theoryScore: 1, practiceScore: 4, competencyScores: ROB_COMP_9, theoryQuestionResults: null }),
        "VT-ROB-ARMI01"
      );
      assert.equal(hOmitted, hNull, "null theoryQuestionResults MUST keep v2 hash bit-for-bit identical");

      const hQ12 = extractCheckpointCoreSnapshotHash(
        JSON.stringify({
          cpStage: 1,
          theoryScore: 1,
          practiceScore: 4,
          competencyScores: ROB_COMP_9,
          theoryQuestionResults: [true, true, false, false, false, false, false, false, false, false],
        }),
        "VT-ROB-ARMI01"
      );
      const hQ13 = extractCheckpointCoreSnapshotHash(
        JSON.stringify({
          cpStage: 1,
          theoryScore: 1,
          practiceScore: 4,
          competencyScores: ROB_COMP_9,
          theoryQuestionResults: [true, false, true, false, false, false, false, false, false, false],
        }),
        "VT-ROB-ARMI01"
      );
      assert.notEqual(hQ12, hOmitted);
      assert.notEqual(hQ12, hQ13, "Distinct Q1..Q10 selections with same LT total must produce distinct approval hashes");

      // totalScore & rank with live string minScore/maxScore & isCalculate=false
      const robCp = buildLiveRoboticsCourseProcess();
      const r1 = computeCheckpointTotalScoreAndRank({
        practiceScore: 3,
        checkpointScore: 3.5,
        activeRateGrades: [4, 4, 4, 4, 4, 4, 4, 4, 4],
        courseProcess: robCp,
      });
      assert.equal(r1.totalScore, 3.7);
      assert.equal(r1.rank, "C");

      const rNoCalc = computeCheckpointTotalScoreAndRank({
        practiceScore: 5,
        checkpointScore: 5,
        activeRateGrades: [5, 5, 5, 5, 5, 5, 5, 5, 5],
        courseProcess: { configEvaluationRank: { isCalculate: false, evaluationRanks: [] } },
      });
      assert.equal(rNoCalc.totalScore, 5);
      assert.equal(rNoCalc.rank, undefined);
    });

    // Helper to seed Robotics student & feedback
    const seedStudentAndApprovedFeedback = (params: {
      classId: string;
      sessionNumber: number;
      studentId: string;
      lmsStudentId: string;
      fullName: string;
      cpData: Record<string, unknown>;
      customHeader?: string;
    }) => {
      const sessionId = `${params.classId}_SESS_${String(params.sessionNumber).padStart(2, "0")}`;
      classSessionRepo.upsert({
        classId: params.classId,
        className: params.classId,
        sessionId,
        sessionNumber: params.sessionNumber,
        topic: `Checkpoint ${params.cpData.cpStage}`,
        date: "19/12/2026",
      });
      studentRepo.upsert({
        studentId: params.studentId,
        lmsStudentId: params.lmsStudentId,
        classId: params.classId,
        fullName: params.fullName,
        isActive: 1,
      });
      const header =
        params.customHeader ??
        formatCheckpointScoreHeaderLine({
          cpStage: params.cpData.cpStage as 1 | 2,
          theoryScore: (params.cpData.theoryScore as number | null) ?? null,
          practiceScore: (params.cpData.practiceScore as number | null) ?? null,
          competencyAverage: (params.cpData.competencyAverage as number | null) ?? 4.11,
          isLego: Boolean(params.cpData.isLego),
        });
      const finalText = buildCommentWithHeader(header);
      const cpJsonNoSnap = JSON.stringify(params.cpData);
      const snapHash = extractCheckpointCoreSnapshotHash(cpJsonNoSnap, params.classId);
      const cpJson = JSON.stringify({ ...params.cpData, approvedSnapshotHash: snapHash });
      sessionFeedbackRepo.upsert({
        classId: params.classId,
        sessionId,
        studentId: params.studentId,
        attendanceStatus: "PRESENT",
        finalText,
        contentHash: calculateSha256(finalText),
        status: "APPROVED",
        checkpointDataJson: cpJson,
      });
      return { sessionId, finalText, snapHash };
    };

    // [T02] Robotics Session 8 empty commentByAreas: [] -> atomic write (normal + explicit 0/0)
    await check("[T02] Robotics Session 8 empty commentByAreas:[] atomic write (normal 3.5/3.25 & explicit 0/0)", async () => {
      const cls = "VT-ROB-ARMI88";
      const lmsClassId = "668e00000000000000000088";
      const lmsStu1 = "570000000000000000000101";
      const lmsStu2 = "570000000000000000000102";

      const { sessionId } = seedStudentAndApprovedFeedback({
        classId: cls,
        sessionNumber: 8,
        studentId: lmsStu1,
        lmsStudentId: lmsStu1,
        fullName: "STUDENT_01",
        cpData: {
          cpStage: 2,
          isRobotics: true,
          theoryScore: 3.5,
          practiceScore: 3.25,
          slotTheoryScore: null,
          slotPracticeScore: null,
          userEditedTheory: true,
          userEditedPractice: true,
          competencyScores: ROB_COMP_9,
          competencyAverage: 4.11,
        },
      });
      seedStudentAndApprovedFeedback({
        classId: cls,
        sessionNumber: 8,
        studentId: lmsStu2,
        lmsStudentId: lmsStu2,
        fullName: "STUDENT_02",
        cpData: {
          cpStage: 2,
          isRobotics: true,
          theoryScore: 0,
          practiceScore: 0,
          slotTheoryScore: null,
          slotPracticeScore: null,
          userEditedTheory: true,
          userEditedPractice: true,
          competencyScores: ROB_COMP_9,
          competencyAverage: 4.11,
        },
      });

      mockState.classesById[lmsClassId] = {
        id: lmsClassId,
        name: cls,
        status: "RUNNING",
        centre: { id: "ctr_1" },
        courseProcessId: "cp_rob_2024",
        courseProcess: buildLiveRoboticsCourseProcess(),
        students: [
          { activeInClass: true, student: { id: lmsStu1, fullName: "STUDENT_01" } },
          { activeInClass: true, student: { id: lmsStu2, fullName: "STUDENT_02" } },
        ],
        slots: [
          {
            _id: "slot_rob_8",
            index: 7,
            studentAttendance: [
              { _id: "att_1", status: "ATTENDED", comment: "", student: { id: lmsStu1, fullName: "STUDENT_01" }, commentByAreas: [] },
              { _id: "att_2", status: "ATTENDED", comment: "", student: { id: lmsStu2, fullName: "STUDENT_02" }, commentByAreas: [] },
            ],
          },
        ],
      };
      mockState.updateCalls = [];

      const res = await uploadSessionCommentsViaApi({
        classId: cls,
        classCode: cls,
        sessionId,
        preferApiWrite: true,
        lmsClassIdOverride: lmsClassId,
        graphqlEndpoint: mockServer.url,
        authTokenOverride: "mock-token",
      });

      assert.equal(res.verifiedCount, 2);
      assert.equal(res.failedCount, 0);
      assert.equal(mockState.updateCalls.length, 2, "Must write each student in ONE atomic UpdateSlotComment call");

      const call1 = mockState.updateCalls[0];
      assert.equal(call1.slotType, "CheckPoint");
      // (3.25*0.5 + 3.5*0.5)*0.4 + (37/9)*0.6 = 3.375*0.4 + 4.1111*0.6 = 1.35 + 2.46666 = 3.81666 -> 3.82 (rank C)
      assert.equal(call1.totalScore, 3.82);
      assert.equal(call1.rank, "C");
      const cpArea1 = call1.studentComment.byAreas.find((a: any) => a.type === "CHECKPOINT");
      assert.ok(cpArea1);
      assert.equal(cpArea1.commentAreaId, "668e2f99e71f90e7630d4593");
      assert.equal(cpArea1.content, "Điểm thực hành: 3.25\n    <p>Điểm trắc nghiệm: 3.5</p>");
      assert.equal(cpArea1.checkpoint.checkpointScore, 3.5);
      assert.equal(cpArea1.checkpoint.practiceScore, 3.25);
      assert.equal(cpArea1.checkpoint.checkpointQuestions.length, 10);
      assert.deepEqual(
        cpArea1.checkpoint.checkpointQuestions.map((q: any) => q.result),
        [true, true, true, true, true, true, true, false, false, false]
      );
      // LIVE CONTRACT: score MUST be 0.5 even for result=false!
      assert.ok(cpArea1.checkpoint.checkpointQuestions.every((q: any) => q.score === 0.5));

      const call2 = mockState.updateCalls[1];
      const cpArea2 = call2.studentComment.byAreas.find((a: any) => a.type === "CHECKPOINT");
      assert.equal(cpArea2.checkpoint.checkpointScore, 0);
      assert.equal(cpArea2.checkpoint.practiceScore, 0);
      assert.deepEqual(cpArea2.checkpoint.checkpointQuestions.map((q: any) => q.result), Array(10).fill(false));
      assert.ok(cpArea2.checkpoint.checkpointQuestions.every((q: any) => q.score === 0.5));

      // Verify SQLite post-verification state & valid approvedSnapshotHash
      const fb1 = sessionFeedbackRepo.findOne(cls, sessionId, lmsStu1)!;
      assert.equal(fb1.status, "VERIFIED");
      const parsed1 = parseCheckpointDataJson(fb1.checkpointDataJson)!;
      assert.equal(parsed1.slotTheoryScore, 3.5);
      assert.equal(parsed1.slotPracticeScore, 3.25);
      assert.equal(parsed1.userEditedTheory, false);
      assert.equal(parsed1.userEditedPractice, false);
      assert.deepEqual(parsed1.lmsTheoryQuestionResults, [true, true, true, true, true, true, true, false, false, false]);
      assert.equal(verifyCheckpointSnapshotHash(fb1.checkpointDataJson, parsed1.approvedSnapshotHash, cls), true);
    });

    // [T03] Custom Q1..Q10 + dynamic courseProcess question IDs + Read-after-Write tamper detection
    await check("[T03] Custom Q1..Q10, dynamic courseProcess IDs & Read-after-Write tamper fail-closed", async () => {
      const cls = "VT-ROB-ARMI89";
      const lmsClassId = "668e00000000000000000089";
      const lmsStu = "570000000000000000000103";
      const customQs = Array.from({ length: 10 }, (_, i) => ({
        id: `custom_q_${i + 1}`,
        question: `Câu ${i + 1}: `,
        grade: 0.5,
      }));
      const alternating = [true, false, true, false, true, false, true, false, true, false]; // sum = 2.5

      const { sessionId } = seedStudentAndApprovedFeedback({
        classId: cls,
        sessionNumber: 4,
        studentId: lmsStu,
        lmsStudentId: lmsStu,
        fullName: "STUDENT_03",
        cpData: {
          cpStage: 1,
          isRobotics: true,
          theoryScore: 2.5,
          practiceScore: 4.0,
          slotTheoryScore: null,
          slotPracticeScore: null,
          userEditedTheory: true,
          userEditedPractice: true,
          theoryQuestionResults: alternating,
          competencyScores: ROB_COMP_9,
          competencyAverage: 4.11,
        },
      });

      mockState.classesById[lmsClassId] = {
        id: lmsClassId,
        name: cls,
        status: "RUNNING",
        centre: { id: "ctr_1" },
        courseProcessId: "cp_rob_custom",
        courseProcess: buildLiveRoboticsCourseProcess(customQs),
        students: [{ activeInClass: true, student: { id: lmsStu, fullName: "STUDENT_03" } }],
        slots: [
          {
            _id: "slot_rob_4c",
            index: 3,
            studentAttendance: [
              { _id: "att_3", status: "ATTENDED", comment: "", student: { id: lmsStu, fullName: "STUDENT_03" }, commentByAreas: [] },
            ],
          },
        ],
      };

      // First: server tampers with question #1 boolean -> Read-after-Write MUST FAIL!
      mockState.tamperNextCheckpointReadback = (cpArea) => {
        cpArea.checkpoint.checkpointQuestions[0].result = false;
      };
      mockState.updateCalls = [];
      const tamperRes = await uploadSessionCommentsViaApi({
        classId: cls,
        classCode: cls,
        sessionId,
        studentId: lmsStu,
        preferApiWrite: true,
        lmsClassIdOverride: lmsClassId,
        graphqlEndpoint: mockServer.url,
        authTokenOverride: "mock-token",
      });
      assert.equal(tamperRes.verifiedCount, 0);
      assert.equal(tamperRes.failedCount, 1);
      assert.match(tamperRes.results[0].error || "", /Read-after-Write/i);

      // Reset LMS slot to empty and re-approve -> clean write with exact custom IDs & booleans!
      mockState.classesById[lmsClassId].slots[0].studentAttendance[0].commentByAreas = [];
      seedStudentAndApprovedFeedback({
        classId: cls,
        sessionNumber: 4,
        studentId: lmsStu,
        lmsStudentId: lmsStu,
        fullName: "STUDENT_03",
        cpData: {
          cpStage: 1,
          isRobotics: true,
          theoryScore: 2.5,
          practiceScore: 4.0,
          slotTheoryScore: null,
          slotPracticeScore: null,
          userEditedTheory: true,
          userEditedPractice: true,
          theoryQuestionResults: alternating,
          competencyScores: ROB_COMP_9,
          competencyAverage: 4.11,
        },
      });
      mockState.updateCalls = [];
      const okRes = await uploadSessionCommentsViaApi({
        classId: cls,
        classCode: cls,
        sessionId,
        studentId: lmsStu,
        preferApiWrite: true,
        lmsClassIdOverride: lmsClassId,
        graphqlEndpoint: mockServer.url,
        authTokenOverride: "mock-token",
      });
      assert.equal(okRes.verifiedCount, 1);
      const sentCp = mockState.updateCalls[0].studentComment.byAreas.find((a: any) => a.type === "CHECKPOINT");
      assert.deepEqual(sentCp.checkpoint.checkpointQuestions.map((q: any) => q.id), customQs.map((q) => q.id));
      assert.deepEqual(sentCp.checkpoint.checkpointQuestions.map((q: any) => q.result), alternating);
    });

    // [T04] Fail-closed guards: partial LT/null TH, invalid LT=3.7, mismatched question sum
    await check("[T04] Fail-closed guards: partial LT/TH null, invalid LT=3.7, Q1..Q10 sum mismatch", async () => {
      const cls = "VT-ROB-ARMI90";
      const lmsClassId = "668e00000000000000000090";
      const stuPartial = "570000000000000000000104";
      const stuBadStep = "570000000000000000000105";
      const stuBadSum = "570000000000000000000106";

      const { sessionId } = seedStudentAndApprovedFeedback({
        classId: cls,
        sessionNumber: 8,
        studentId: stuPartial,
        lmsStudentId: stuPartial,
        fullName: "STUDENT_04",
        cpData: {
          cpStage: 2,
          isRobotics: true,
          theoryScore: 3.5,
          practiceScore: null, // partial! must NEVER fabricate 0!
          slotTheoryScore: null,
          slotPracticeScore: null,
          userEditedTheory: true,
          competencyScores: ROB_COMP_9,
          competencyAverage: 4.11,
        },
      });
      seedStudentAndApprovedFeedback({
        classId: cls,
        sessionNumber: 8,
        studentId: stuBadStep,
        lmsStudentId: stuBadStep,
        fullName: "STUDENT_05",
        cpData: {
          cpStage: 2,
          isRobotics: true,
          theoryScore: 3.7, // not representable in 0.5 steps!
          practiceScore: 4.0,
          slotTheoryScore: null,
          slotPracticeScore: null,
          userEditedTheory: true,
          userEditedPractice: true,
          competencyScores: ROB_COMP_9,
          competencyAverage: 4.11,
        },
      });
      seedStudentAndApprovedFeedback({
        classId: cls,
        sessionNumber: 8,
        studentId: stuBadSum,
        lmsStudentId: stuBadSum,
        fullName: "STUDENT_06",
        cpData: {
          cpStage: 2,
          isRobotics: true,
          theoryScore: 3.5,
          practiceScore: 4.0,
          theoryQuestionResults: [true, true, false, false, false, false, false, false, false, false], // sum=1.0 != 3.5!
          slotTheoryScore: null,
          slotPracticeScore: null,
          userEditedTheory: true,
          userEditedPractice: true,
          competencyScores: ROB_COMP_9,
          competencyAverage: 4.11,
        },
      });

      mockState.classesById[lmsClassId] = {
        id: lmsClassId,
        name: cls,
        status: "RUNNING",
        centre: { id: "ctr_1" },
        courseProcessId: "cp_rob_2024",
        courseProcess: buildLiveRoboticsCourseProcess(),
        students: [
          { activeInClass: true, student: { id: stuPartial, fullName: "STUDENT_04" } },
          { activeInClass: true, student: { id: stuBadStep, fullName: "STUDENT_05" } },
          { activeInClass: true, student: { id: stuBadSum, fullName: "STUDENT_06" } },
        ],
        slots: [
          {
            _id: "slot_rob_8f",
            index: 7,
            studentAttendance: [
              { _id: "att_4", status: "ATTENDED", comment: "", student: { id: stuPartial, fullName: "STUDENT_04" }, commentByAreas: [] },
              { _id: "att_5", status: "ATTENDED", comment: "", student: { id: stuBadStep, fullName: "STUDENT_05" }, commentByAreas: [] },
              { _id: "att_6", status: "ATTENDED", comment: "", student: { id: stuBadSum, fullName: "STUDENT_06" }, commentByAreas: [] },
            ],
          },
        ],
      };
      mockState.updateCalls = [];

      const res = await uploadSessionCommentsViaApi({
        classId: cls,
        classCode: cls,
        sessionId,
        preferApiWrite: true,
        lmsClassIdOverride: lmsClassId,
        graphqlEndpoint: mockServer.url,
        authTokenOverride: "mock-token",
      });
      assert.equal(res.verifiedCount, 0);
      assert.equal(res.failedCount, 3);
      assert.equal(mockState.updateCalls.length, 0, "0 LMS mutations allowed on partial/invalid scores");
    });

    // [T05] Robotics Overwrite Policy (Phương án 1): identical, conflict, stale snapshot, confirmed, Q1..Q10 diff
    await check("[T05] Robotics Overwrite Policy: identical (0 prompt), conflict (keep APPROVED), stale snapshot blocked, confirmed write", async () => {
      const cls = "VT-ROB-ARMI91";
      const lmsClassId = "668e00000000000000000091";
      const stuSame = "570000000000000000000107";
      const stuDiff = "570000000000000000000108";

      const makeExistingCpArea = (lt: number, th: number) => ({
        commentAreaId: "668e2f99e71f90e7630d4593",
        type: "CHECKPOINT",
        grade: 0,
        content: `Điểm thực hành: ${th}\n    <p>Điểm trắc nghiệm: ${lt}</p>`,
        checkpoint: {
          checkpointScore: lt,
          practiceScore: th,
          checkpointQuestions: mapTheoryScoreToQuestionResults(lt)!.map((r, i) => ({
            id: `668e2f99e71f90e7630d459${(4 + i).toString(16)}`,
            title: `${i + 1}. `,
            result: r,
            score: 0.5,
          })),
        },
      });
      const surveyRateArea = { commentAreaId: "670777c055bde44038509a1b", type: "RATE", grade: 0 };

      const { sessionId } = seedStudentAndApprovedFeedback({
        classId: cls,
        sessionNumber: 4,
        studentId: stuSame,
        lmsStudentId: stuSame,
        fullName: "STUDENT_07",
        cpData: {
          cpStage: 1,
          isRobotics: true,
          theoryScore: 3.5,
          practiceScore: 3.0,
          slotTheoryScore: 3.5,
          slotPracticeScore: 3.0,
          competencyScores: ROB_COMP_9,
          competencyAverage: 4.11,
        },
      });
      seedStudentAndApprovedFeedback({
        classId: cls,
        sessionNumber: 4,
        studentId: stuDiff,
        lmsStudentId: stuDiff,
        fullName: "STUDENT_08",
        cpData: {
          cpStage: 1,
          isRobotics: true,
          theoryScore: 4.0,
          practiceScore: 4.5,
          slotTheoryScore: 3.5,
          slotPracticeScore: 3.0,
          userEditedTheory: true,
          userEditedPractice: true,
          competencyScores: ROB_COMP_9,
          competencyAverage: 4.11,
        },
      });

      mockState.classesById[lmsClassId] = {
        id: lmsClassId,
        name: cls,
        status: "RUNNING",
        centre: { id: "ctr_1" },
        courseProcessId: "cp_rob_2024",
        courseProcess: buildLiveRoboticsCourseProcess(),
        students: [
          { activeInClass: true, student: { id: stuSame, fullName: "STUDENT_07" } },
          { activeInClass: true, student: { id: stuDiff, fullName: "STUDENT_08" } },
        ],
        slots: [
          {
            _id: "slot_rob_4p",
            index: 3,
            studentAttendance: [
              {
                _id: "att_7",
                status: "ATTENDED",
                comment: "",
                student: { id: stuSame, fullName: "STUDENT_07" },
                commentByAreas: [makeExistingCpArea(3.5, 3.0), surveyRateArea],
              },
              {
                _id: "att_8",
                status: "ATTENDED",
                comment: "",
                student: { id: stuDiff, fullName: "STUDENT_08" },
                commentByAreas: [makeExistingCpArea(3.5, 3.0), surveyRateArea],
              },
            ],
          },
        ],
      };
      mockState.updateCalls = [];

      // (a)+(b) Batch push without confirmation: stuSame succeeds (0 prompt), stuDiff returns CONFLICT (0 write + stays APPROVED!)
      const batchRes = await uploadSessionCommentsViaApi({
        classId: cls,
        classCode: cls,
        sessionId,
        preferApiWrite: true,
        lmsClassIdOverride: lmsClassId,
        graphqlEndpoint: mockServer.url,
        authTokenOverride: "mock-token",
      });
      assert.equal(batchRes.verifiedCount, 1);
      assert.equal(batchRes.failedCount, 1);
      assert.equal(mockState.updateCalls.length, 1, "Only stuSame may mutate LMS; stuDiff MUST NOT mutate");
      assert.equal(batchRes.checkpointScoreConflicts?.length, 1);
      const conflict = batchRes.checkpointScoreConflicts![0];
      assert.equal(conflict.code, "CHECKPOINT_SCORE_OVERWRITE_CONFIRM_REQUIRED");
      assert.equal(conflict.studentId, stuDiff);
      assert.equal(conflict.liveTheoryScore, 3.5);
      assert.equal(conflict.livePracticeScore, 3.0);
      assert.equal(conflict.localTheoryScore, 4.0);
      assert.equal(conflict.localPracticeScore, 4.5);
      assert.equal(
        sessionFeedbackRepo.findOne(cls, sessionId, stuDiff)?.status,
        "APPROVED",
        "Conflicted student must stay APPROVED so confirmed retry works immediately"
      );

      // (c) Retry WITH confirmation BUT stale snapshot (simulate live LMS drifted 3.5 -> 2.5!)
      mockState.classesById[lmsClassId].slots[0].studentAttendance[1].commentByAreas[0] = makeExistingCpArea(2.5, 3.0);
      mockState.updateCalls = [];
      const staleSnapRes = await uploadSessionCommentsViaApi({
        classId: cls,
        classCode: cls,
        sessionId,
        studentId: stuDiff,
        confirmOverwriteCheckpointStudentIds: [stuDiff],
        confirmOverwriteCheckpointSnapshots: {
          [stuDiff]: {
            liveTheoryScore: 3.5,
            livePracticeScore: 3.0,
            localTheoryScore: 4.0,
            localPracticeScore: 4.5,
          },
        },
        preferApiWrite: true,
        lmsClassIdOverride: lmsClassId,
        graphqlEndpoint: mockServer.url,
        authTokenOverride: "mock-token",
      });
      assert.equal(staleSnapRes.verifiedCount, 0);
      assert.equal(mockState.updateCalls.length, 0, "Stale pinned snapshot MUST STILL block overwrite!");
      assert.equal(staleSnapRes.checkpointScoreConflicts?.[0]?.liveTheoryScore, 2.5);

      // (d) Retry WITH matching pinned snapshot -> succeeds atomically & preserves survey RATE!
      const confirmedRes = await uploadSessionCommentsViaApi({
        classId: cls,
        classCode: cls,
        sessionId,
        studentId: stuDiff,
        confirmOverwriteCheckpointStudentIds: [stuDiff],
        confirmOverwriteCheckpointSnapshots: {
          [stuDiff]: {
            liveTheoryScore: 2.5,
            livePracticeScore: 3.0,
            localTheoryScore: 4.0,
            localPracticeScore: 4.5,
          },
        },
        preferApiWrite: true,
        lmsClassIdOverride: lmsClassId,
        graphqlEndpoint: mockServer.url,
        authTokenOverride: "mock-token",
      });
      assert.equal(confirmedRes.verifiedCount, 1);
      assert.equal(mockState.updateCalls.length, 1);
      const sentAreas = mockState.updateCalls[0].studentComment.byAreas;
      const sentCp = sentAreas.find((a: any) => a.type === "CHECKPOINT");
      assert.equal(sentCp.checkpoint.checkpointScore, 4.0);
      assert.equal(sentCp.checkpoint.practiceScore, 4.5);
      assert.ok(sentAreas.some((a: any) => a.commentAreaId === "670777c055bde44038509a1b" && a.grade === 0));
      // totalScore = ((4.5*0.5 + 4.0*0.5)*0.4) + (37/9)*0.6 = 1.7 + 2.4666 = 4.17 -> rank B
      assert.equal(mockState.updateCalls[0].totalScore, 4.17);
      assert.equal(mockState.updateCalls[0].rank, "B");
    });

    // [T06] Coding (B5/B9) strict Denise/LMS read-only priority + manual empty-slot escape hatch
    await check("[T06] Coding Denise read-only priority (never overwrite even with confirm) + manual empty-slot write", async () => {
      const cls = "VT-C4K-CP50";
      const lmsClassId = "668e00000000000000000050";
      const stuDeniseConflict = "570000000000000000000201";
      const stuDeniseMatch375 = "570000000000000000000202";
      const stuManualEmpty = "570000000000000000000203";
      const stuCsa04Unedited = "570000000000000000000204";

      const { sessionId } = seedStudentAndApprovedFeedback({
        classId: cls,
        sessionNumber: 5,
        studentId: stuDeniseConflict,
        lmsStudentId: stuDeniseConflict,
        fullName: "STUDENT_11",
        cpData: {
          cpStage: 1,
          isRobotics: false,
          theoryScore: 4.5,
          practiceScore: 4.5,
          slotTheoryScore: 3.75,
          slotPracticeScore: 4.0,
          userEditedTheory: true,
          userEditedPractice: true,
          competencyScores: ROB_COMP_9,
          competencyAverage: 4.11,
        },
      });
      seedStudentAndApprovedFeedback({
        classId: cls,
        sessionNumber: 5,
        studentId: stuDeniseMatch375,
        lmsStudentId: stuDeniseMatch375,
        fullName: "STUDENT_12",
        cpData: {
          cpStage: 1,
          isRobotics: false,
          theoryScore: 3.75,
          practiceScore: 4.0,
          slotTheoryScore: 3.75,
          slotPracticeScore: 4.0,
          competencyScores: ROB_COMP_9,
          competencyAverage: 4.11,
        },
      });
      seedStudentAndApprovedFeedback({
        classId: cls,
        sessionNumber: 5,
        studentId: stuManualEmpty,
        lmsStudentId: stuManualEmpty,
        fullName: "STUDENT_13",
        cpData: {
          cpStage: 1,
          isRobotics: false,
          theoryScore: 4.0,
          practiceScore: 3.5,
          slotTheoryScore: null,
          slotPracticeScore: null,
          userEditedTheory: true,
          userEditedPractice: true,
          competencyScores: ROB_COMP_9,
          competencyAverage: 4.11,
        },
      });
      seedStudentAndApprovedFeedback({
        classId: cls,
        sessionNumber: 5,
        studentId: stuCsa04Unedited,
        lmsStudentId: stuCsa04Unedited,
        fullName: "STUDENT_14",
        cpData: {
          cpStage: 1,
          isRobotics: false,
          theoryScore: 3.75,
          practiceScore: 4.0,
          slotTheoryScore: null,
          slotPracticeScore: null,
          userEditedTheory: false,
          userEditedPractice: false,
          competencyScores: ROB_COMP_9,
          competencyAverage: 4.11,
        },
      });

      const deniseCpArea = {
        commentAreaId: "668e2f99e71f90e7630d4593",
        type: "CHECKPOINT",
        grade: 0,
        content: "Điểm thực hành: 4\n    <p>Điểm trắc nghiệm: 3.75</p>",
        checkpoint: {
          checkpointScore: 3.75,
          practiceScore: 4.0,
          checkpointQuestions: [{ id: "q1", title: "1. ", result: true, score: 3.75 }],
        },
      };

      mockState.classesById[lmsClassId] = {
        id: lmsClassId,
        name: cls,
        status: "RUNNING",
        centre: { id: "ctr_1" },
        courseProcessId: "cp_coding_2024",
        courseProcess: {
          ...buildLiveRoboticsCourseProcess(),
          checkpointSessions: buildLiveRoboticsCourseProcess().checkpointSessions.map((cs, i) => ({
            ...cs,
            session: i === 0 ? 5 : 9,
          })),
        },
        students: [
          { activeInClass: true, student: { id: stuDeniseConflict, fullName: "STUDENT_11" } },
          { activeInClass: true, student: { id: stuDeniseMatch375, fullName: "STUDENT_12" } },
          { activeInClass: true, student: { id: stuManualEmpty, fullName: "STUDENT_13" } },
          { activeInClass: true, student: { id: stuCsa04Unedited, fullName: "STUDENT_14" } },
        ],
        slots: [
          {
            _id: "slot_cod_5",
            index: 4,
            studentAttendance: [
              { _id: "att_11", status: "ATTENDED", comment: "", student: { id: stuDeniseConflict, fullName: "STUDENT_11" }, commentByAreas: [JSON.parse(JSON.stringify(deniseCpArea))] },
              { _id: "att_12", status: "ATTENDED", comment: "", student: { id: stuDeniseMatch375, fullName: "STUDENT_12" }, commentByAreas: [JSON.parse(JSON.stringify(deniseCpArea))] },
              { _id: "att_13", status: "ATTENDED", comment: "", student: { id: stuManualEmpty, fullName: "STUDENT_13" }, commentByAreas: [] },
              { _id: "att_14", status: "ATTENDED", comment: "", student: { id: stuCsa04Unedited, fullName: "STUDENT_14" }, commentByAreas: [] },
            ],
          },
        ],
      };

      // (a) Coding Denise conflict MUST NEVER overwrite EVEN IF confirmOverwriteCheckpointStudentIds is passed!
      mockState.updateCalls = [];
      const denyCodingRes = await uploadSessionCommentsViaApi({
        classId: cls,
        classCode: cls,
        sessionId,
        studentId: stuDeniseConflict,
        confirmOverwriteCheckpointStudentIds: [stuDeniseConflict],
        confirmOverwriteCheckpointSnapshots: {
          [stuDeniseConflict]: {
            liveTheoryScore: 3.75,
            livePracticeScore: 4.0,
            localTheoryScore: 4.5,
            localPracticeScore: 4.5,
          },
        },
        preferApiWrite: true,
        lmsClassIdOverride: lmsClassId,
        graphqlEndpoint: mockServer.url,
        authTokenOverride: "mock-token",
      });
      assert.equal(denyCodingRes.verifiedCount, 0);
      assert.equal(mockState.updateCalls.length, 0, "Coding LMS/Denise scores must NEVER be overwritten!");
      assert.equal(denyCodingRes.results[0].errorCode, undefined, "Coding must use Integrity Guard, not overwrite confirm");
      assert.match(denyCodingRes.results[0].error || "", /Integrity Guard/i);
      assert.equal(sessionFeedbackRepo.findOne(cls, sessionId, stuDeniseConflict)?.status, "DRAFT");

      // (b) Coding Denise matching 3.75 succeeds cleanly preserving LMS CHECKPOINT untouched
      mockState.updateCalls = [];
      const matchCodingRes = await uploadSessionCommentsViaApi({
        classId: cls,
        classCode: cls,
        sessionId,
        studentId: stuDeniseMatch375,
        preferApiWrite: true,
        lmsClassIdOverride: lmsClassId,
        graphqlEndpoint: mockServer.url,
        authTokenOverride: "mock-token",
      });
      assert.equal(matchCodingRes.verifiedCount, 1);
      assert.equal(
        mockState.updateCalls[0].studentComment.byAreas.find((a: any) => a.type === "CHECKPOINT").checkpoint.checkpointScore,
        3.75
      );

      // (c) Coding empty slot + manual edit writes CHECKPOINT atomically
      mockState.updateCalls = [];
      const manualCodingRes = await uploadSessionCommentsViaApi({
        classId: cls,
        classCode: cls,
        sessionId,
        studentId: stuManualEmpty,
        preferApiWrite: true,
        lmsClassIdOverride: lmsClassId,
        graphqlEndpoint: mockServer.url,
        authTokenOverride: "mock-token",
      });
      assert.equal(manualCodingRes.verifiedCount, 1);
      const sentCodingCp = mockState.updateCalls[0].studentComment.byAreas.find((a: any) => a.type === "CHECKPOINT");
      assert.ok(sentCodingCp);
      assert.equal(sentCodingCp.checkpoint.checkpointScore, 4.0);
      assert.equal(sentCodingCp.checkpoint.practiceScore, 3.5);

      // (d) Coding CSA04 unedited empty slot writes ONLY 9 RATE + CONTENT (0 CHECKPOINT area fabricated!)
      mockState.updateCalls = [];
      const csa04Res = await uploadSessionCommentsViaApi({
        classId: cls,
        classCode: cls,
        sessionId,
        studentId: stuCsa04Unedited,
        preferApiWrite: true,
        lmsClassIdOverride: lmsClassId,
        graphqlEndpoint: mockServer.url,
        authTokenOverride: "mock-token",
      });
      assert.equal(csa04Res.verifiedCount, 1);
      assert.equal(
        mockState.updateCalls[0].studentComment.byAreas.some((a: any) => a.type === "CHECKPOINT"),
        false,
        "Unedited Coding CSA04 must NOT fabricate CHECKPOINT area"
      );
    });

    // [T07] LEGO 7-competency preservation
    await check("[T07] LEGO 7-competency intact (no CHECKPOINT without schema; writes if schema has checkpointCommentArea)", async () => {
      const clsNoCp = "VT-ROB-LEGO50";
      const lmsIdNoCp = "668e00000000000000000060";
      const stuLego1 = "570000000000000000000301";
      const { sessionId } = seedStudentAndApprovedFeedback({
        classId: clsNoCp,
        sessionNumber: 5,
        studentId: stuLego1,
        lmsStudentId: stuLego1,
        fullName: "STUDENT_15",
        cpData: {
          cpStage: 1,
          isRobotics: true,
          isLego: true,
          theoryScore: null,
          practiceScore: null,
          competencyScores: LEGO_COMP_7,
          competencyAverage: 4.29,
        },
      });
      mockState.classesById[lmsIdNoCp] = {
        id: lmsIdNoCp,
        name: clsNoCp,
        status: "RUNNING",
        centre: { id: "ctr_1" },
        courseProcessId: "cp_lego_7",
        courseProcess: {
          id: "cp_lego_7",
          name: "RBT 4+ Lego",
          checkpointSessions: [{ id: "cs_lego_5", session: 5, evaluations: [], otherComments: [{ id: "67b54307f79c7bc326e017ff", name: "Đánh giá chung", type: "CONTENT" }] }],
        },
        students: [{ activeInClass: true, student: { id: stuLego1, fullName: "STUDENT_15" } }],
        slots: [
          {
            _id: "slot_lego_5",
            index: 4,
            studentAttendance: [
              { _id: "att_15", status: "ATTENDED", comment: "", student: { id: stuLego1, fullName: "STUDENT_15" }, commentByAreas: [] },
            ],
          },
        ],
      };
      mockState.updateCalls = [];
      const legoRes = await uploadSessionCommentsViaApi({
        classId: clsNoCp,
        classCode: clsNoCp,
        sessionId,
        preferApiWrite: true,
        lmsClassIdOverride: lmsIdNoCp,
        graphqlEndpoint: mockServer.url,
        authTokenOverride: "mock-token",
      });
      assert.equal(legoRes.verifiedCount, 1);
      const sentAreas = mockState.updateCalls[0].studentComment.byAreas;
      assert.equal(sentAreas.filter((a: any) => a.type === "RATE").length, 7);
      assert.equal(sentAreas.some((a: any) => a.type === "CHECKPOINT"), false);
    });

    // [T08] sync-class.ts + checkpoint-history-loader.ts zero false VERIFIED->DRAFT drift + real LMS edit detection
    await check("[T08] sync-class.ts & checkpoint-history-loader.ts keep VERIFIED after Bot write & detect real LMS change", async () => {
      const cls = "VT-ROB-ARMI89"; // Custom Q1..Q10 written & VERIFIED in T03!
      const sessionId = `${cls}_SESS_04`;
      const lmsStu = "570000000000000000000103";
      const lmsDoc = mockState.classesById["668e00000000000000000089"];

      // Run sync-class right after Bot write -> MUST stay VERIFIED, preserve theoryQuestionResults & lmsTheoryQuestionResults!
      ClassSyncer.syncLmsSlotCompletionToSqlite({
        db: getDb(),
        classId: cls,
        students: studentRepo.findByClass(cls, true),
        slots: lmsDoc.slots,
        preferLmsVerified: true,
      });
      const afterSync1 = sessionFeedbackRepo.findOne(cls, sessionId, lmsStu)!;
      assert.equal(afterSync1.status, "VERIFIED", "Must NOT false-demote VERIFIED -> DRAFT after Bot-written Robotics LT/TH");
      const cpAfterSync1 = parseCheckpointDataJson(afterSync1.checkpointDataJson)!;
      assert.deepEqual(cpAfterSync1.theoryQuestionResults, [true, false, true, false, true, false, true, false, true, false]);
      assert.deepEqual(cpAfterSync1.lmsTheoryQuestionResults, [true, false, true, false, true, false, true, false, true, false]);
      assert.equal(verifyCheckpointSnapshotHash(afterSync1.checkpointDataJson, cpAfterSync1.approvedSnapshotHash, cls), true);

      // Run checkpoint-history-loader persist:true -> MUST preserve theoryQuestionResults & lmsTheoryQuestionResults & stay VERIFIED!
      const histRes = computeCheckpointDataForSession({
        classId: cls,
        sessionId,
        forceRecalculate: false,
        persist: true,
      });
      assert.deepEqual(histRes.byStudent[lmsStu]?.theoryQuestionResults, [true, false, true, false, true, false, true, false, true, false]);
      assert.deepEqual(histRes.byStudent[lmsStu]?.lmsTheoryQuestionResults, [true, false, true, false, true, false, true, false, true, false]);
      assert.equal(sessionFeedbackRepo.findOne(cls, sessionId, lmsStu)?.status, "VERIFIED");

      // Now simulate teacher editing LT directly on LMS web 2.5 -> 4.5 and re-sync -> MUST detect drift!
      const liveCpArea = lmsDoc.slots[0].studentAttendance[0].commentByAreas.find((a: any) => a.type === "CHECKPOINT");
      liveCpArea.checkpoint.checkpointScore = 4.5;
      liveCpArea.checkpoint.checkpointQuestions = mapTheoryScoreToQuestionResults(4.5)!.map((r, i) => ({
        id: `custom_q_${i + 1}`,
        title: `Câu ${i + 1}: `,
        result: r,
        score: 0.5,
      }));
      ClassSyncer.syncLmsSlotCompletionToSqlite({
        db: getDb(),
        classId: cls,
        students: studentRepo.findByClass(cls, true),
        slots: lmsDoc.slots,
        preferLmsVerified: false,
      });
      const afterRealDrift = sessionFeedbackRepo.findOne(cls, sessionId, lmsStu)!;
      assert.equal(afterRealDrift.status, "DRAFT", "Real LMS score edit after Bot write MUST trigger drift demotion");
      const cpAfterDrift = parseCheckpointDataJson(afterRealDrift.checkpointDataJson)!;
      assert.equal(cpAfterDrift.theoryScore, 4.5);
      assert.equal(cpAfterDrift.theoryQuestionResults, null, "Stale custom Q1..Q10 must clear when LMS score changed");
      assert.deepEqual(cpAfterDrift.lmsTheoryQuestionResults, mapTheoryScoreToQuestionResults(4.5));
    });

    // [T09] POST /api/session-comments/save-lms 400 validation + GetClassWriteContextSafe fallback
    await check("[T09] save-lms route 400 validation & GetClassWriteContextSafe older-schema fallback", async () => {
      const makeReq = (body: unknown) =>
        new Request("http://127.0.0.1:3000/api/session-comments/save-lms", {
          method: "POST",
          headers: { "Content-Type": "application/json", host: "127.0.0.1:3000" },
          body: JSON.stringify(body),
        });

      const badPayloads = [
        { classId: "VT-ROB-ARMI88", classCode: "VT-ROB-ARMI88", sessionId: "VT-ROB-ARMI88_SESS_08", confirmOverwriteCheckpointStudentIds: [] },
        { classId: "VT-ROB-ARMI88", classCode: "VT-ROB-ARMI88", sessionId: "VT-ROB-ARMI88_SESS_08", confirmOverwriteCheckpointStudentIds: ["  "] },
        {
          classId: "VT-ROB-ARMI88",
          classCode: "VT-ROB-ARMI88",
          sessionId: "VT-ROB-ARMI88_SESS_08",
          confirmOverwriteCheckpointSnapshots: { s1: { liveTheoryScore: 3, livePracticeScore: 3, localTheoryScore: 4, localPracticeScore: 4 } },
        },
        {
          classId: "VT-ROB-ARMI88",
          classCode: "VT-ROB-ARMI88",
          sessionId: "VT-ROB-ARMI88_SESS_08",
          confirmOverwriteCheckpointStudentIds: ["s1"],
          confirmOverwriteCheckpointSnapshots: { s1: { liveTheoryScore: 3, livePracticeScore: 3, localTheoryScore: null, localPracticeScore: 4 } },
        },
        {
          classId: "VT-ROB-ARMI88",
          classCode: "VT-ROB-ARMI88",
          sessionId: "VT-ROB-ARMI88_SESS_08",
          confirmOverwriteCheckpointStudentIds: ["s1"],
          confirmOverwriteCheckpointSnapshots: { s1: { liveTheoryScore: 3, livePracticeScore: 3, localTheoryScore: 6, localPracticeScore: 4 } },
        },
      ];
      for (const bad of badPayloads) {
        const res = await saveLmsRoute.POST(makeReq(bad));
        assert.equal(res.status, 400, `Expected HTTP 400 for malformed payload: ${JSON.stringify(bad)}`);
      }

      // Test GetClassWriteContextSafe fallback when GetClassWriteContext rejects new fields
      mockState.rejectNewWriteContextFields = true;
      const clsSafe = "VT-ROB-ARMI92";
      const lmsIdSafe = "668e00000000000000000092";
      const stuSafe = "570000000000000000000401";
      const { sessionId } = seedStudentAndApprovedFeedback({
        classId: clsSafe,
        sessionNumber: 8,
        studentId: stuSafe,
        lmsStudentId: stuSafe,
        fullName: "STUDENT_16",
        cpData: {
          cpStage: 2,
          isRobotics: true,
          theoryScore: 4.5,
          practiceScore: 4.0,
          slotTheoryScore: null,
          slotPracticeScore: null,
          userEditedTheory: true,
          userEditedPractice: true,
          competencyScores: ROB_COMP_9,
          competencyAverage: 4.11,
        },
      });
      mockState.classesById[lmsIdSafe] = {
        id: lmsIdSafe,
        name: clsSafe,
        status: "RUNNING",
        centre: { id: "ctr_1" },
        courseProcessId: "cp_old",
        courseProcess: {
          id: "cp_old",
          name: "Old Mock Schema",
          checkpointSessions: [{ id: "cs_old_8", session: 8, evaluations: [], otherComments: [{ id: "67b54307f79c7bc326e017ff", name: "Đánh giá chung", type: "CONTENT" }] }],
        },
        students: [{ activeInClass: true, student: { id: stuSafe, fullName: "STUDENT_16" } }],
        slots: [
          {
            _id: "slot_old_8",
            index: 7,
            studentAttendance: [{ _id: "att_16", status: "ATTENDED", comment: "", student: { id: stuSafe, fullName: "STUDENT_16" }, commentByAreas: [] }],
          },
        ],
      };
      mockState.updateCalls = [];
      const safeRes = await uploadSessionCommentsViaApi({
        classId: clsSafe,
        classCode: clsSafe,
        sessionId,
        preferApiWrite: true,
        lmsClassIdOverride: lmsIdSafe,
        graphqlEndpoint: mockServer.url,
        authTokenOverride: "mock-token",
      });
      mockState.rejectNewWriteContextFields = false;
      assert.equal(safeRes.verifiedCount, 1, "GetClassWriteContextSafe fallback must succeed cleanly with default 10 questions");
      assert.equal(mockState.updateCalls[0].studentComment.byAreas.find((a: any) => a.type === "CHECKPOINT").commentAreaId, "668e2f99e71f90e7630d4593");
    });

    // [T10] Playwright fallback modal (headless Chromium): write-eligible Robotics, conflict fail-closed, Coding read-only 0-touch
    await check("[T10] Playwright fallback modal: Robotics fill+verify, conflict fail-closed, Coding read-only 0-touch", async () => {
      const browser = await chromium.launch({ headless: true });
      const origGetInstance = BrowserManager.getInstance;
      const origEnsureAuth = authService.ensureAuthenticated;
      const origOpenDrawer = LmsHelpers.openClassDrawer;
      const origSwitchTab = LmsHelpers.switchDrawerTab;
      const origCleanDialog = LmsHelpers.ensureCleanDialogAndToast;
      const origEnsureSlot = LmsHelpers.ensureCommentsSlotReady;

      try {
        const ctx = await browser.newContext();
        let pwScenarioSeq = 0;

        const runPlaywrightScenario = async (scenario: {
          classId: string;
          sessionNumber: number;
          studentId: string;
          fullName: string;
          initialPracticeValue: string;
          initialCheckedCount: number;
          cpData: Record<string, unknown>;
          confirmOverwriteIds?: string[];
        }) => {
          pwScenarioSeq++;
          const seqHex = String(pwScenarioSeq).padStart(2, "0");
          const page = await ctx.newPage();
          try {
          const { sessionId } = seedStudentAndApprovedFeedback({
            classId: scenario.classId,
            sessionNumber: scenario.sessionNumber,
            studentId: scenario.studentId,
            lmsStudentId: scenario.studentId,
            fullName: scenario.fullName,
            cpData: scenario.cpData,
          });

          let savePostCount = 0;
          let lastSavedPayload: any = null;
          let persistedHtml = "";
          let persistedPractice = scenario.initialPracticeValue;
          let persistedChecks = Array.from({ length: 10 }, (_, i) => i < scenario.initialCheckedCount);
          let persistedRadios = Array(9).fill(0);

          const slotIdx = scenario.sessionNumber - 1;
          const pwLmsClassId = `668e999900000000000000${seqHex}`;
          const pwLmsSlotId = `668e888800000000000000${seqHex}`;
          const pwLmsAttId = `668e777700000000000000${seqHex}`;

          await page.unrouteAll().catch(() => {});
          await page.route("https://lms-api.mindx.edu.vn/graphql", async (route) => {
            const corsHeaders = {
              "Access-Control-Allow-Origin": "*",
              "Access-Control-Allow-Methods": "POST, OPTIONS",
              "Access-Control-Allow-Headers": "Content-Type, Authorization",
            };
            if (route.request().method() === "OPTIONS") {
              await route.fulfill({ status: 204, headers: corsHeaders });
              return;
            }
            const reqBody = JSON.parse(route.request().postData() || "{}");
            if (reqBody.operationName === "GetClassById") {
              const initAreas: any[] = [];
              if (scenario.initialPracticeValue !== "" || scenario.initialCheckedCount > 0) {
                const initLt = Number((scenario.initialCheckedCount * 0.5).toFixed(2));
                const initTh = scenario.initialPracticeValue !== "" ? Number(scenario.initialPracticeValue) : 0;
                initAreas.push({
                  commentAreaId: "668e2f99e71f90e7630d4593",
                  type: "CHECKPOINT",
                  grade: 0,
                  content: `Điểm thực hành: ${initTh}\n    <p>Điểm trắc nghiệm: ${initLt}</p>`,
                  checkpoint: {
                    checkpointScore: initLt,
                    practiceScore: initTh,
                    checkpointQuestions: Array.from({ length: 10 }, (_, idx) => ({
                      id: `q${idx}`,
                      title: `${idx + 1}. `,
                      result: idx < scenario.initialCheckedCount,
                      score: 0.5,
                    })),
                  },
                });
              }
              await route.fulfill({
                status: 200,
                contentType: "application/json",
                headers: corsHeaders,
                body: JSON.stringify({
                  data: {
                    classesById: {
                      id: pwLmsClassId,
                      name: scenario.classId,
                      students: [{ activeInClass: true, student: { id: scenario.studentId, fullName: scenario.fullName } }],
                      slots: [
                        {
                          _id: pwLmsSlotId,
                          index: slotIdx,
                          studentAttendance: [
                            {
                              _id: pwLmsAttId,
                              status: "ATTENDED",
                              student: { id: scenario.studentId, fullName: scenario.fullName },
                              comment: persistedHtml,
                              commentByAreas: initAreas,
                            },
                          ],
                        },
                      ],
                    },
                  },
                }),
              });
              return;
            }
            if (reqBody.operationName === "UpdateSlotComment") {
              savePostCount++;
              lastSavedPayload = reqBody.variables.payload;
              const sc = reqBody.variables.payload.studentComment;
              persistedHtml = sc.content || "";
              const cpA = (sc.byAreas || []).find((a: any) => a.type === "CHECKPOINT");
              if (cpA?.checkpoint) {
                persistedPractice = String(cpA.checkpoint.practiceScore);
                persistedChecks = (cpA.checkpoint.checkpointQuestions || []).map((q: any) => Boolean(q.result));
              }
              const rates = (sc.byAreas || []).filter((a: any) => a.type === "RATE");
              persistedRadios = rates.map((r: any) => Number(r.grade));
              await route.fulfill({
                status: 200,
                contentType: "application/json",
                headers: corsHeaders,
                body: JSON.stringify({
                  data: {
                    classes: {
                      updateSlotComment: {
                        id: pwLmsClassId,
                        slots: [
                          {
                            _id: pwLmsSlotId,
                            index: slotIdx,
                            studentAttendance: [
                              {
                                _id: pwLmsAttId,
                                student: { id: scenario.studentId, fullName: scenario.fullName },
                                comment: persistedHtml,
                                commentByAreas: sc.byAreas,
                              },
                            ],
                          },
                        ],
                      },
                    },
                  },
                }),
              });
              return;
            }
            await route.continue();
          });

          const radioLabels = [
            "[ĐNL] Kiến thức học viên tự học",
            "[ĐNL] Kiến thức học viên đã được học tại lớp",
            "[ĐNL] Kỹ năng giao tiếp, hợp tác",
            "[ROB-ĐNL] Kỹ năng sử dụng máy tính",
            "[ROB-ĐNL] Kỹ năng giải quyết vấn đề",
            "[ROB-ĐNL] Tư duy sáng tạo mô hình",
            "Tư duy máy tính, tư duy thuật toán.ROB.ĐNL2024",
            "[ĐNL] Thái độ luyện tập về nhà",
            "[ĐNL] Thái độ học tập trên lớp",
          ];
          const radioAreaIds = [
            "665e7d33181e0e47f6c63768",
            "668d69d8e71f90e7630ce16c",
            "668e2e7de71f90e7630d4316",
            "668e5146e71f90e7630da552",
            "668e5005e71f90e7630da316",
            "668e50ade71f90e7630da4b2",
            "668e49ebe71f90e7630d9433",
            "668e2f5be71f90e7630d44c1",
            "668e2eaee71f90e7630d434f",
          ];

          await page.setContent(`
            <div aria-labelledby="class-detail">
              <div id="class-comments-slot-carousel-${slotIdx}" class="active"><div class="info-container">Slot</div></div>
              <div class="comment-list-table">
                <table><tbody>
                  <tr>
                    <td>${scenario.fullName}</td>
                    <td><button id="open-btn" type="button">Nhận xét học sinh</button></td>
                  </tr>
                </tbody></table>
              </div>
            </div>
            <div role="dialog" id="cp-dialog" style="display:none">
              <div>
                <label for="practice-input">Điểm thực hành</label>
                <input id="practice-input" type="number" value="${scenario.initialPracticeValue}" />
              </div>
              <div id="theory-qs">
                ${Array.from(
                  { length: 10 },
                  (_, i) =>
                    `<label><input type="checkbox" data-q="${i}" ${i < scenario.initialCheckedCount ? "checked" : ""} />${i + 1}. </label>`
                ).join("")}
              </div>
              <div id="dnl-radios">
                ${radioLabels
                  .map(
                    (lbl, gIdx) =>
                      `<div class="dnl-group"><div>${lbl}</div>${[1, 2, 3, 4, 5]
                        .map((v) => `<input type="radio" name="dnl_${gIdx}" value="${v}" />`)
                        .join("")}</div>`
                  )
                  .join("")}
              </div>
              <div>
                <h4>Other Comments</h4>
                <div><p>Đánh giá chung *</p><div class="ql-editor" contenteditable="true"></div></div>
                <div class="MuiArea-container" style="display:flex">
                  <div class="MuiArea-name">KHẢO SÁT ĐÁNH GIÁ CHẤT LƯỢNG DỊCH VỤ - DÀNH CHO PHỤ HUYNH</div>
                  <div class="MuiArea-inputContainer">
                    <div style="display:flex">
                      <label class="MuiFormControlLabel-root">
                        <span>0</span>
                        <span class="MuiRadio-root"><span><input id="survey-radio-0" type="radio" /></span></span>
                      </label>
                    </div>
                    <textarea></textarea>
                  </div>
                </div>
              </div>
              <button id="save-btn" type="button">Save</button>
              <button id="close-btn" type="button" aria-label="close">X</button>
            </div>
            <script>
              const dialog = document.getElementById("cp-dialog");
              let savedHtml = "";
              document.getElementById("open-btn").addEventListener("click", () => {
                dialog.style.display = "block";
                if (savedHtml) document.querySelector(".ql-editor").innerHTML = savedHtml;
              });
              document.getElementById("close-btn").addEventListener("click", () => {
                dialog.style.display = "none";
              });
              document.getElementById("save-btn").addEventListener("click", async () => {
                const surveyRadio = document.getElementById("survey-radio-0");
                if (!surveyRadio || !surveyRadio.checked) {
                  // Mimics live MindX LMS checkpointGradeTrees client validation blocking Save until survey radio 0 is ticked!
                  return;
                }
                const practiceVal = Number(document.getElementById("practice-input").value);
                const cbs = Array.from(document.querySelectorAll('#theory-qs input[type="checkbox"]'));
                const ltVal = cbs.filter(c => c.checked).length * 0.5;
                const html = document.querySelector(".ql-editor").innerHTML;
                savedHtml = html;
                const areaIds = ${JSON.stringify(radioAreaIds)};
                const rateAreas = areaIds.map((aid, idx) => {
                  const sel = document.querySelector('input[name="dnl_' + idx + '"]:checked');
                  return { commentAreaId: aid, type: "RATE", grade: sel ? Number(sel.value) : 0 };
                });
                const payload = {
                  classId: ${JSON.stringify(pwLmsClassId)},
                  slotId: ${JSON.stringify(pwLmsSlotId)},
                  sessionNumber: ${scenario.sessionNumber},
                  studentComment: {
                    studentAttendanceId: ${JSON.stringify(pwLmsAttId)},
                    studentId: ${JSON.stringify(scenario.studentId)},
                    content: html,
                    byAreas: [
                      {
                        commentAreaId: "668e2f99e71f90e7630d4593",
                        type: "CHECKPOINT",
                        grade: 0,
                        content: "Điểm thực hành: " + practiceVal + "\\n    <p>Điểm trắc nghiệm: " + ltVal + "</p>",
                        checkpoint: {
                          checkpointScore: ltVal,
                          practiceScore: practiceVal,
                          checkpointQuestions: cbs.map((c, idx) => ({ id: "q" + idx, title: (idx + 1) + ". ", result: c.checked, score: 0.5 }))
                        }
                      },
                      ...rateAreas,
                      { commentAreaId: "670777c055bde44038509a1b", type: "RATE", grade: 0, content: "Survey sample" },
                      { commentAreaId: "67b54307f79c7bc326e017ff", type: "CONTENT", grade: 0, content: html }
                    ]
                  }
                };
                await fetch("https://lms-api.mindx.edu.vn/graphql", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ operationName: "UpdateSlotComment", variables: { payload } })
                });
                dialog.style.display = "none";
              });
            </script>
          `);

          (BrowserManager as any).getInstance = () => ({ getPage: async () => page });
          (authService as any).ensureAuthenticated = async () => true;
          (LmsHelpers as any).openClassDrawer = async (p: any) => {
            await p.evaluate(async (cid: string) => {
              await fetch("https://lms-api.mindx.edu.vn/graphql", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ operationName: "GetClassById", variables: { id: cid } }),
              });
            }, pwLmsClassId);
          };
          (LmsHelpers as any).switchDrawerTab = async () => {};
          (LmsHelpers as any).ensureCleanDialogAndToast = async () => {};
          (LmsHelpers as any).ensureCommentsSlotReady = async () => ({
            drawer: page.locator('[aria-labelledby="class-detail"]').first(),
            slotItem: page.locator(`#class-comments-slot-carousel-${slotIdx}`).first(),
            isSlotActive: true,
          });

          const res = await CommentSaver.saveComments({
            classId: scenario.classId,
            classCode: scenario.classId,
            sessionId,
            studentId: scenario.studentId,
            forcePlaywright: true,
            ...(scenario.confirmOverwriteIds
              ? { confirmOverwriteCheckpointStudentIds: scenario.confirmOverwriteIds }
              : {}),
          });
          return { res, savePostCount, lastSavedPayload, persistedPractice, persistedChecks, persistedRadios };
          } finally {
            await page.close().catch(() => {});
          }
        };

        // 10a) Robotics empty modal -> Playwright fills practice=3.5 + ticks 8 checkboxes (LT=4.0) + verifies Read-after-Write!
        const pwRobNew = await runPlaywrightScenario({
          classId: "VT-ROB-PW01",
          sessionNumber: 8,
          studentId: "570000000000000000000501",
          fullName: "STUDENT_21",
          initialPracticeValue: "",
          initialCheckedCount: 0,
          cpData: {
            cpStage: 2,
            isRobotics: true,
            theoryScore: 4.0,
            practiceScore: 3.5,
            slotTheoryScore: null,
            slotPracticeScore: null,
            userEditedTheory: true,
            userEditedPractice: true,
            competencyScores: ROB_COMP_9,
            competencyAverage: 4.11,
          },
        });
        assert.equal(pwRobNew.res.verifiedCount, 1, `10a failed: ${JSON.stringify(pwRobNew.res)}`);
        assert.equal(pwRobNew.savePostCount, 1);
        assert.equal(pwRobNew.persistedPractice, "3.5");
        assert.equal(pwRobNew.persistedChecks.filter(Boolean).length, 8);
        const fbPwNew = parseCheckpointDataJson(
          sessionFeedbackRepo.findOne("VT-ROB-PW01", "VT-ROB-PW01_SESS_08", "570000000000000000000501")?.checkpointDataJson
        )!;
        assert.equal(fbPwNew.slotTheoryScore, 4.0);
        assert.equal(fbPwNew.slotPracticeScore, 3.5);

        // 10b) Robotics existing score in modal (LT=2.5, TH=2.0) vs local (LT=4.0, TH=3.5) WITHOUT confirm -> CONFLICT, 0 Save!
        const pwRobConflict = await runPlaywrightScenario({
          classId: "VT-ROB-PW02",
          sessionNumber: 4,
          studentId: "570000000000000000000502",
          fullName: "STUDENT_22",
          initialPracticeValue: "2",
          initialCheckedCount: 5, // 2.5
          cpData: {
            cpStage: 1,
            isRobotics: true,
            theoryScore: 4.0,
            practiceScore: 3.5,
            slotTheoryScore: 2.5,
            slotPracticeScore: 2.0,
            userEditedTheory: true,
            userEditedPractice: true,
            competencyScores: ROB_COMP_9,
            competencyAverage: 4.11,
          },
        });
        assert.equal(pwRobConflict.res.verifiedCount, 0);
        assert.equal(pwRobConflict.savePostCount, 0);
        assert.equal(pwRobConflict.res.checkpointScoreConflicts?.[0]?.code, "CHECKPOINT_SCORE_OVERWRITE_CONFIRM_REQUIRED");
        assert.equal(
          sessionFeedbackRepo.findOne("VT-ROB-PW02", "VT-ROB-PW02_SESS_04", "570000000000000000000502")?.status,
          "APPROVED"
        );

        // 10c) Coding existing score in modal (TH=2.0, LT=2.5) vs local (4.0/3.5) EVEN WITH confirm -> 0 Save, read-only guard!
        const pwCodingGuard = await runPlaywrightScenario({
          classId: "VT-C4K-PW03",
          sessionNumber: 5,
          studentId: "570000000000000000000503",
          fullName: "STUDENT_23",
          initialPracticeValue: "2",
          initialCheckedCount: 5,
          cpData: {
            cpStage: 1,
            isRobotics: false,
            theoryScore: 4.0,
            practiceScore: 3.5,
            slotTheoryScore: 2.5,
            slotPracticeScore: 2.0,
            userEditedTheory: true,
            userEditedPractice: true,
            competencyScores: ROB_COMP_9,
            competencyAverage: 4.11,
          },
          confirmOverwriteIds: ["570000000000000000000503"],
        });
        assert.equal(pwCodingGuard.res.verifiedCount, 0);
        assert.equal(pwCodingGuard.savePostCount, 0, "Coding modal MUST NEVER overwrite existing score!");
        assert.equal(pwCodingGuard.res.checkpointScoreConflicts, undefined);
        assert.match(pwCodingGuard.res.results[0].error || "", /Checkpoint Score Drift/i);

        // 10d) [A9-PW] Legacy 1dp Coding row (stored TH=4.8) vs live LMS modal/GetClassById TH=4.75 -> PASS, 0 touches!
        const pwCodingLegacy1dp = await runPlaywrightScenario({
          classId: "VT-C4K-PW04",
          sessionNumber: 5,
          studentId: "570000000000000000000504",
          fullName: "STUDENT_24",
          initialPracticeValue: "4.75",
          initialCheckedCount: 9, // 4.5
          cpData: {
            cpStage: 1,
            isRobotics: false,
            theoryScore: 4.5,
            practiceScore: 4.8,
            slotTheoryScore: 4.5,
            slotPracticeScore: 4.8,
            userEditedTheory: false,
            userEditedPractice: false,
            competencyScores: ROB_COMP_9,
            competencyAverage: 4.11,
          },
        });
        assert.equal(pwCodingLegacy1dp.res.verifiedCount, 1, `10d failed: ${JSON.stringify(pwCodingLegacy1dp.res)}`);
        assert.equal(pwCodingLegacy1dp.savePostCount, 1);
        assert.equal(pwCodingLegacy1dp.persistedPractice, "4.75", "Playwright MUST keep live LMS 4.75 untouched on Coding");

        await ctx.close();
      } finally {
        (BrowserManager as any).getInstance = origGetInstance;
        (authService as any).ensureAuthenticated = origEnsureAuth;
        (LmsHelpers as any).openClassDrawer = origOpenDrawer;
        (LmsHelpers as any).switchDrawerTab = origSwitchTab;
        (LmsHelpers as any).ensureCleanDialogAndToast = origCleanDialog;
        (LmsHelpers as any).ensureCommentsSlotReady = origEnsureSlot;
        await browser.close().catch(() => {});
      }
    });

    // [T11] Legacy 1dp compatibility (Opus P1 A8 & A9: real VT-C4K-PTI11 live 4.75 vs legacy stored 4.8)
    await check("[T11] Legacy 1dp compat (A8 sync+loader & A9 Coding API push for live 4.75 vs stored 4.8 + negative controls)", async () => {
      // Pure helper boundary assertions
      assert.equal(isCheckpointScoreEquivalentToLiveLms(4.75, 4.8, { allowLegacy1dpRounding: true }), true);
      assert.equal(isCheckpointScoreEquivalentToLiveLms(4.75, 4.8, { allowLegacy1dpRounding: false }), false);
      assert.equal(isCheckpointScoreEquivalentToLiveLms(4.7, 4.8, { allowLegacy1dpRounding: true }), false);
      assert.equal(isCheckpointScoreEquivalentToLiveLms(4.75, 4.7, { allowLegacy1dpRounding: true }), false);
      assert.equal(isCheckpointScoreEquivalentToLiveLms(4.8, 4.75, { allowLegacy1dpRounding: true }), false);
      assert.equal(isCheckpointScoreEquivalentToLiveLms(4.75, 4.65, { allowLegacy1dpRounding: true }), false);
      assert.equal(formatCheckpointScoreDisplay(4.75), "4.75");
      assert.equal(formatCheckpointScoreDisplay(4.8), "4.8");

      const cls = "VT-C4K-PTI11";
      const lmsClassId = "668e00000000000000000111";
      const stuA8Verified = "570000000000000000000601";
      const stuA8Draft = "570000000000000000000602";
      const stuA9ApprovedOk = "570000000000000000000603";
      const stuA9ApprovedRealDiff = "570000000000000000000604";

      // Seed A8 VERIFIED legacy row (practiceScore/slotPracticeScore = 4.8 from pre-v3.9.50 rounding of 4.75)
      const { sessionId, finalText: textA8 } = seedStudentAndApprovedFeedback({
        classId: cls,
        sessionNumber: 5,
        studentId: stuA8Verified,
        lmsStudentId: stuA8Verified,
        fullName: "STUDENT_31",
        cpData: {
          cpStage: 1,
          isRobotics: false,
          theoryScore: 4.5,
          practiceScore: 4.8,
          slotTheoryScore: 4.5,
          slotPracticeScore: 4.8,
          userEditedTheory: false,
          userEditedPractice: false,
          competencyScores: ROB_COMP_9,
          lmsCompetencyScores: ROB_COMP_9,
          competencyAverage: 4.11,
          competencySource: "LMS_CONFIRMED",
        },
      });
      sessionFeedbackRepo.markVerified(cls, sessionId, stuA8Verified, calculateSha256(textA8));

      // Seed A8 DRAFT row -> should upgrade cleanly to exact 2dp 4.75 on sync
      studentRepo.upsert({
        studentId: stuA8Draft,
        lmsStudentId: stuA8Draft,
        classId: cls,
        fullName: "STUDENT_32",
        isActive: 1,
      });
      sessionFeedbackRepo.upsert({
        classId: cls,
        sessionId,
        studentId: stuA8Draft,
        attendanceStatus: "PRESENT",
        finalText: "",
        contentHash: "",
        status: "DRAFT",
        checkpointDataJson: JSON.stringify({
          cpStage: 1,
          isRobotics: false,
          theoryScore: 4.5,
          practiceScore: 4.8,
          slotTheoryScore: 4.5,
          slotPracticeScore: 4.8,
          userEditedTheory: false,
          userEditedPractice: false,
        }),
      });

      // Seed A9 APPROVED legacy row (4.8 vs live 4.75 -> MUST succeed on push!)
      seedStudentAndApprovedFeedback({
        classId: cls,
        sessionNumber: 5,
        studentId: stuA9ApprovedOk,
        lmsStudentId: stuA9ApprovedOk,
        fullName: "STUDENT_33",
        cpData: {
          cpStage: 1,
          isRobotics: false,
          theoryScore: 4.5,
          practiceScore: 4.8,
          slotTheoryScore: 4.5,
          slotPracticeScore: 4.8,
          userEditedTheory: false,
          userEditedPractice: false,
          userEditedCompetency: true,
          competencyScores: ROB_COMP_9,
          competencyAverage: 4.11,
        },
      });

      // Seed A9 negative control: APPROVED row with 4.7 vs live 4.75 -> MUST fail with exact 4.75/5.0 vs 4.7/5.0!
      seedStudentAndApprovedFeedback({
        classId: cls,
        sessionNumber: 5,
        studentId: stuA9ApprovedRealDiff,
        lmsStudentId: stuA9ApprovedRealDiff,
        fullName: "STUDENT_34",
        cpData: {
          cpStage: 1,
          isRobotics: false,
          theoryScore: 4.5,
          practiceScore: 4.7,
          slotTheoryScore: 4.5,
          slotPracticeScore: 4.7,
          userEditedTheory: false,
          userEditedPractice: false,
          userEditedCompetency: true,
          competencyScores: ROB_COMP_9,
          competencyAverage: 4.11,
        },
      });

      const makeCodingRateAreas = () => [
        { commentAreaId: "665e7d33181e0e47f6c63768", type: "RATE", grade: 4 },
        { commentAreaId: "668d69d8e71f90e7630ce16c", type: "RATE", grade: 4 },
        { commentAreaId: "668e2e7de71f90e7630d4316", type: "RATE", grade: 5 },
        { commentAreaId: "668e5146e71f90e7630da552", type: "RATE", grade: 4 },
        { commentAreaId: "668e5005e71f90e7630da316", type: "RATE", grade: 4 },
        { commentAreaId: "668e50ade71f90e7630da4b2", type: "RATE", grade: 4 },
        { commentAreaId: "668e49ebe71f90e7630d9433", type: "RATE", grade: 4 },
        { commentAreaId: "668e2f5be71f90e7630d44c1", type: "RATE", grade: 4 },
        { commentAreaId: "668e2eaee71f90e7630d434f", type: "RATE", grade: 4 },
      ];
      const makeCp475Area = () => ({
        commentAreaId: "668e2f99e71f90e7630d4593",
        type: "CHECKPOINT",
        grade: 0,
        content: "Điểm thực hành: 4.75\n    <p>Điểm trắc nghiệm: 4.5</p>",
        checkpoint: { checkpointScore: 4.5, practiceScore: 4.75 },
      });

      mockState.classesById[lmsClassId] = {
        id: lmsClassId,
        name: cls,
        status: "RUNNING",
        centre: { id: "ctr_1" },
        courseProcessId: "cp_coding_2024",
        courseProcess: {
          ...buildLiveRoboticsCourseProcess(),
          checkpointSessions: [{ ...buildLiveRoboticsCourseProcess().checkpointSessions[0], session: 5 }],
        },
        students: [
          { activeInClass: true, student: { id: stuA8Verified, fullName: "STUDENT_31" } },
          { activeInClass: true, student: { id: stuA8Draft, fullName: "STUDENT_32" } },
          { activeInClass: true, student: { id: stuA9ApprovedOk, fullName: "STUDENT_33" } },
          { activeInClass: true, student: { id: stuA9ApprovedRealDiff, fullName: "STUDENT_34" } },
        ],
        slots: [
          {
            _id: "slot_pti11_5",
            index: 4,
            studentAttendance: [
              {
                _id: "att_a8_ver",
                status: "ATTENDED",
                comment: textA8,
                student: { id: stuA8Verified, fullName: "STUDENT_31" },
                commentByAreas: [
                  makeCp475Area(),
                  ...makeCodingRateAreas(),
                  { commentAreaId: "67b54307f79c7bc326e017ff", type: "CONTENT", grade: 0, content: textA8 },
                ],
              },
              {
                _id: "att_a8_draft",
                status: "ATTENDED",
                comment: "",
                student: { id: stuA8Draft, fullName: "STUDENT_32" },
                commentByAreas: [makeCp475Area()],
              },
              {
                _id: "att_a9_ok",
                status: "ATTENDED",
                comment: "",
                student: { id: stuA9ApprovedOk, fullName: "STUDENT_33" },
                commentByAreas: [makeCp475Area()],
              },
              {
                _id: "att_a9_diff",
                status: "ATTENDED",
                comment: "",
                student: { id: stuA9ApprovedRealDiff, fullName: "STUDENT_34" },
                commentByAreas: [makeCp475Area()],
              },
            ],
          },
        ],
      };

      // (A8-1) Sync live 4.75 against legacy VERIFIED 4.8 -> MUST stay VERIFIED + valid snapshot hash!
      ClassSyncer.syncLmsSlotCompletionToSqlite({
        db: getDb(),
        classId: cls,
        students: studentRepo.findByClass(cls, true),
        slots: mockState.classesById[lmsClassId].slots,
        preferLmsVerified: true,
      });
      const afterA8Sync = sessionFeedbackRepo.findOne(cls, sessionId, stuA8Verified)!;
      assert.equal(afterA8Sync.status, "VERIFIED", "A8: Legacy VERIFIED 4.8 vs live 4.75 MUST NOT false-demote to DRAFT");
      assert.equal(
        sessionFeedbackRepo.findOne(cls, sessionId, stuA9ApprovedOk)?.status,
        "APPROVED",
        "A8: Legacy APPROVED 4.8 vs live 4.75 MUST also stay APPROVED after sync"
      );
      const cpA8Sync = parseCheckpointDataJson(afterA8Sync.checkpointDataJson)!;
      assert.equal(cpA8Sync.practiceScore, 4.8);
      assert.equal(verifyCheckpointSnapshotHash(afterA8Sync.checkpointDataJson, cpA8Sync.approvedSnapshotHash, cls), true);

      // (A8-2) History loader persist:true -> MUST also stay VERIFIED!
      computeCheckpointDataForSession({ classId: cls, sessionId, forceRecalculate: false, persist: true });
      assert.equal(sessionFeedbackRepo.findOne(cls, sessionId, stuA8Verified)?.status, "VERIFIED");

      // (A8-3) DRAFT row upgrades cleanly to exact 2dp 4.75!
      const draftCp = parseCheckpointDataJson(sessionFeedbackRepo.findOne(cls, sessionId, stuA8Draft)?.checkpointDataJson)!;
      assert.equal(draftCp.practiceScore, 4.75, "Unapproved DRAFT row should upgrade to exact 2dp 4.75");

      // (A8-4) Genuine LMS edit 4.75 -> 4.7 on VERIFIED 4.8 row -> MUST demote to DRAFT!
      mockState.classesById[lmsClassId].slots[0].studentAttendance[0].commentByAreas[0].checkpoint.practiceScore = 4.7;
      ClassSyncer.syncLmsSlotCompletionToSqlite({
        db: getDb(),
        classId: cls,
        students: studentRepo.findByClass(cls, true),
        slots: mockState.classesById[lmsClassId].slots,
        preferLmsVerified: false,
      });
      assert.equal(
        sessionFeedbackRepo.findOne(cls, sessionId, stuA8Verified)?.status,
        "DRAFT",
        "Genuine LMS edit 4.75->4.7 vs stored 4.8 MUST demote to DRAFT"
      );

      // (A9-1) Legacy APPROVED Coding row (4.8) vs live 4.75 -> push MUST SUCCEED & keep LMS 4.75 untouched!
      mockState.updateCalls = [];
      const a9OkRes = await uploadSessionCommentsViaApi({
        classId: cls,
        classCode: cls,
        sessionId,
        studentId: stuA9ApprovedOk,
        preferApiWrite: true,
        lmsClassIdOverride: lmsClassId,
        graphqlEndpoint: mockServer.url,
        authTokenOverride: "mock-token",
      });
      assert.equal(a9OkRes.verifiedCount, 1, `A9-1 failed: ${JSON.stringify(a9OkRes)}`);
      assert.equal(mockState.updateCalls.length, 1);
      const sentCpA9 = mockState.updateCalls[0].studentComment.byAreas.find((a: any) => a.type === "CHECKPOINT");
      assert.equal(sentCpA9.checkpoint.practiceScore, 4.75, "Coding push MUST preserve live LMS 4.75 untouched");
      // Post-push history loader must keep VERIFIED!
      computeCheckpointDataForSession({ classId: cls, sessionId, forceRecalculate: false, persist: true });
      assert.equal(sessionFeedbackRepo.findOne(cls, sessionId, stuA9ApprovedOk)?.status, "VERIFIED");

      // (A9-2) Negative control: APPROVED 4.7 vs live 4.75 -> MUST fail-closed & show 4.75/5.0 vs 4.7/5.0!
      // Re-approve stuA9ApprovedRealDiff after A8 sync (which legitimately demoted it for 4.7 vs 4.75 drift)
      // so we test lms-write-client's live Integrity Guard directly!
      seedStudentAndApprovedFeedback({
        classId: cls,
        sessionNumber: 5,
        studentId: stuA9ApprovedRealDiff,
        lmsStudentId: stuA9ApprovedRealDiff,
        fullName: "STUDENT_34",
        cpData: {
          cpStage: 1,
          isRobotics: false,
          theoryScore: 4.5,
          practiceScore: 4.7,
          slotTheoryScore: 4.5,
          slotPracticeScore: 4.7,
          userEditedTheory: false,
          userEditedPractice: false,
          userEditedCompetency: true,
          competencyScores: ROB_COMP_9,
          competencyAverage: 4.11,
        },
      });
      mockState.updateCalls = [];
      const a9DiffRes = await uploadSessionCommentsViaApi({
        classId: cls,
        classCode: cls,
        sessionId,
        studentId: stuA9ApprovedRealDiff,
        preferApiWrite: true,
        lmsClassIdOverride: lmsClassId,
        graphqlEndpoint: mockServer.url,
        authTokenOverride: "mock-token",
      });
      assert.equal(a9DiffRes.verifiedCount, 0);
      assert.equal(mockState.updateCalls.length, 0);
      assert.match(a9DiffRes.results[0].error || "", /4\.75\/5\.0.*4\.7\/5\.0/);

      // (A9-3) Robotics intentional manual edit (userEditedPractice=true: 4.8) vs live 4.75 -> MUST still require overwrite confirm!
      const robCls = "VT-ROB-ARMI99";
      const robLmsId = "668e00000000000000000199";
      const robStu = "570000000000000000000605";
      const { sessionId: robSessId } = seedStudentAndApprovedFeedback({
        classId: robCls,
        sessionNumber: 4,
        studentId: robStu,
        lmsStudentId: robStu,
        fullName: "STUDENT_35",
        cpData: {
          cpStage: 1,
          isRobotics: true,
          theoryScore: 4.5,
          practiceScore: 4.8,
          slotTheoryScore: 4.5,
          slotPracticeScore: 4.75,
          userEditedTheory: false,
          userEditedPractice: true,
          competencyScores: ROB_COMP_9,
          competencyAverage: 4.11,
        },
      });
      mockState.classesById[robLmsId] = {
        id: robLmsId,
        name: robCls,
        status: "RUNNING",
        centre: { id: "ctr_1" },
        courseProcessId: "cp_rob_2024",
        courseProcess: buildLiveRoboticsCourseProcess(),
        students: [{ activeInClass: true, student: { id: robStu, fullName: "STUDENT_35" } }],
        slots: [
          {
            _id: "slot_rob_99_4",
            index: 3,
            studentAttendance: [
              {
                _id: "att_rob_99",
                status: "ATTENDED",
                comment: "",
                student: { id: robStu, fullName: "STUDENT_35" },
                commentByAreas: [makeCp475Area()],
              },
            ],
          },
        ],
      };
      mockState.updateCalls = [];
      const robEditRes = await uploadSessionCommentsViaApi({
        classId: robCls,
        classCode: robCls,
        sessionId: robSessId,
        studentId: robStu,
        preferApiWrite: true,
        lmsClassIdOverride: robLmsId,
        graphqlEndpoint: mockServer.url,
        authTokenOverride: "mock-token",
      });
      assert.equal(robEditRes.verifiedCount, 0);
      assert.equal(mockState.updateCalls.length, 0);
      assert.equal(robEditRes.checkpointScoreConflicts?.[0]?.code, "CHECKPOINT_SCORE_OVERWRITE_CONFIRM_REQUIRED");
      assert.equal(robEditRes.checkpointScoreConflicts?.[0]?.livePracticeScore, 4.75);
      assert.equal(robEditRes.checkpointScoreConflicts?.[0]?.localPracticeScore, 4.8);
    });

    // [T12] Live v3.9.51 MindX LMS checkpointGradeTrees required parent-survey RATE (670777c055bde44038509a1b)
    await check("[T12] Required checkpointGradeTrees parent-survey RATE (670777c055bde44038509a1b) in API, RaW, fail-closed & Playwright", async () => {
      const SURVEY_ID = "670777c055bde44038509a1b";
      const SURVEY_SAMPLE =
        "Chúng tôi rất cảm ơn Quý phụ huynh đã tin tưởng và lựa chọn đăng ký học cho con tại Học viện công nghệ MindX. Để nâng cao chất lượng đào tạo và dịch vụ, xin Quý phụ huynh dành chút thời gian để hoàn thành khảo sát dưới đây.\nhttps://forms.office.com/r/aD9aPGAw2A";

      const buildLiveTreeCourseProcess = (opts?: {
        sessionNum?: number;
        surveyRates?: Array<{ value: number; commentSamples?: string[] }>;
      }) => {
        const sNum = opts?.sessionNum ?? 8;
        const base = buildLiveRoboticsCourseProcess();
        const sess = {
          ...base.checkpointSessions[1],
          session: sNum,
          otherComments: [
            {
              id: "67b54307f79c7bc326e017ff",
              name: "Đánh giá chung",
              type: "CONTENT",
              isRequired: true,
              rates: [],
            },
            {
              id: SURVEY_ID,
              name: "KHẢO SÁT ĐÁNH GIÁ CHẤT LƯỢNG DỊCH VỤ - DÀNH CHO PHỤ HUYNH",
              type: "RATE",
              isRequired: false,
              rates: opts?.surveyRates ?? [{ value: 0, commentSamples: [SURVEY_SAMPLE] }],
            },
          ],
        };
        return {
          ...base,
          checkpointSessions: [sess],
          checkpointGradeTrees: [
            {
              slot: sNum,
              categories: [
                {
                  id: "cat_pq",
                  name: "Practice And Quiz Scores",
                  parentCategoryId: null,
                  weight: 0.4,
                  componentType: "PRACTICE_AND_QUIZ",
                  items: [
                    { commentAreaId: "668e2f99e71f90e7630d4593", weight: 1, required: true, scorePart: "QUIZ" },
                    { commentAreaId: "668e2f99e71f90e7630d4593", weight: 1, required: true, scorePart: "PRACTICE" },
                  ],
                },
                {
                  id: "cat_other",
                  name: "Other Comment Areas",
                  parentCategoryId: null,
                  weight: 0,
                  componentType: null,
                  items: [
                    { commentAreaId: "67b54307f79c7bc326e017ff", weight: 0, required: false, scorePart: null },
                    { commentAreaId: SURVEY_ID, weight: 1, required: true, scorePart: null },
                  ],
                },
              ],
            },
          ],
        };
      };

      mockState.enforceCheckpointGradeTreeRequired = true;
      try {
        // 12a) Robotics Session 8 empty slot (exact VT-ROB-ARMI13 live failure shape) -> MUST include 670777c055bde44038509a1b grade:0 + sample, pass LMS check, keep totalScore excluding survey 0!
        const clsRob = "VT-ROB-ARMI51";
        const lmsRobId = "668e00000000000000000511";
        const stuRob = "570000000000000000000701";
        const { sessionId: robSess } = seedStudentAndApprovedFeedback({
          classId: clsRob,
          sessionNumber: 8,
          studentId: stuRob,
          lmsStudentId: stuRob,
          fullName: "STUDENT_41",
          cpData: {
            cpStage: 2,
            isRobotics: true,
            theoryScore: 4.5,
            practiceScore: 4.0,
            slotTheoryScore: null,
            slotPracticeScore: null,
            userEditedTheory: true,
            userEditedPractice: true,
            competencyScores: ROB_COMP_9,
            competencyAverage: 4.11,
          },
        });
        mockState.classesById[lmsRobId] = {
          id: lmsRobId,
          name: clsRob,
          status: "RUNNING",
          centre: { id: "ctr_1" },
          courseProcessId: "cp_rob_2024",
          courseProcess: buildLiveTreeCourseProcess({ sessionNum: 8 }),
          students: [{ activeInClass: true, student: { id: stuRob, fullName: "STUDENT_41" } }],
          slots: [
            {
              _id: "slot_armi51_8",
              index: 7,
              studentAttendance: [
                {
                  _id: "att_armi51_8_1",
                  status: "ATTENDED",
                  comment: "",
                  student: { id: stuRob, fullName: "STUDENT_41" },
                  commentByAreas: [],
                },
              ],
            },
          ],
        };
        mockState.updateCalls = [];
        const resRob = await uploadSessionCommentsViaApi({
          classId: clsRob,
          classCode: clsRob,
          sessionId: robSess,
          studentId: stuRob,
          preferApiWrite: true,
          lmsClassIdOverride: lmsRobId,
          graphqlEndpoint: mockServer.url,
          authTokenOverride: "mock-token",
        });
        assert.equal(resRob.verifiedCount, 1, `12a failed: ${JSON.stringify(resRob)}`);
        assert.equal(mockState.updateCalls.length, 1);
        const sentPayload = mockState.updateCalls[0];
        const sentSurvey = (sentPayload.studentComment.byAreas || []).find(
          (a: any) => a.commentAreaId === SURVEY_ID
        );
        assert.ok(sentSurvey, "12a: UpdateSlotComment MUST include required parent-survey RATE area 670777c055bde44038509a1b");
        assert.equal(sentSurvey.type, "RATE");
        assert.equal(sentSurvey.grade, 0);
        assert.equal(sentSurvey.content, SURVEY_SAMPLE);
        assert.equal(sentSurvey.courseProcessCheckpointEvaluationId, undefined, "otherComments MUST NOT carry checkpoint evaluationId");
        // Verify totalScore STILL excludes survey grade=0: ((4.0*0.5+4.5*0.5)*0.4 + (37/9)*0.6) = 1.7 + 2.4667 = 4.17 -> B
        assert.equal(sentPayload.totalScore, 4.17);
        assert.equal(sentPayload.rank, "B");
        assert.equal(sessionFeedbackRepo.findOne(clsRob, robSess, stuRob)?.status, "VERIFIED");

        // Post-write sync with survey RATE grade:0 returned by LMS MUST NOT demote VERIFIED -> DRAFT!
        ClassSyncer.syncLmsSlotCompletionToSqlite({
          db: getDb(),
          classId: clsRob,
          students: studentRepo.findByClass(clsRob, true),
          slots: mockState.classesById[lmsRobId].slots,
          preferLmsVerified: true,
        });
        assert.equal(sessionFeedbackRepo.findOne(clsRob, robSess, stuRob)?.status, "VERIFIED");

        // 12b) Existing survey RATE area on LMS -> MUST be preserved 100% untouched (not overwritten or duplicated)
        const clsKeep = "VT-ROB-ARMI52";
        const lmsKeepId = "668e00000000000000000512";
        const stuKeep = "570000000000000000000702";
        const { sessionId: keepSess } = seedStudentAndApprovedFeedback({
          classId: clsKeep,
          sessionNumber: 8,
          studentId: stuKeep,
          lmsStudentId: stuKeep,
          fullName: "STUDENT_42",
          cpData: {
            cpStage: 2,
            isRobotics: true,
            theoryScore: 4.5,
            practiceScore: 4.0,
            slotTheoryScore: null,
            slotPracticeScore: null,
            userEditedTheory: true,
            userEditedPractice: true,
            competencyScores: ROB_COMP_9,
            competencyAverage: 4.11,
          },
        });
        mockState.classesById[lmsKeepId] = {
          id: lmsKeepId,
          name: clsKeep,
          status: "RUNNING",
          centre: { id: "ctr_1" },
          courseProcessId: "cp_rob_2024",
          courseProcess: buildLiveTreeCourseProcess({ sessionNum: 8 }),
          students: [{ activeInClass: true, student: { id: stuKeep, fullName: "STUDENT_42" } }],
          slots: [
            {
              _id: "slot_armi52_8",
              index: 7,
              studentAttendance: [
                {
                  _id: "att_armi52_8_1",
                  status: "ATTENDED",
                  comment: "",
                  student: { id: stuKeep, fullName: "STUDENT_42" },
                  commentByAreas: [
                    { commentAreaId: SURVEY_ID, type: "RATE", grade: 0, content: "CUSTOM_EXISTING_SURVEY_TEXT" },
                  ],
                },
              ],
            },
          ],
        };
        mockState.updateCalls = [];
        const resKeep = await uploadSessionCommentsViaApi({
          classId: clsKeep,
          classCode: clsKeep,
          sessionId: keepSess,
          studentId: stuKeep,
          preferApiWrite: true,
          lmsClassIdOverride: lmsKeepId,
          graphqlEndpoint: mockServer.url,
          authTokenOverride: "mock-token",
        });
        assert.equal(resKeep.verifiedCount, 1);
        const keepSurveys = (mockState.updateCalls[0].studentComment.byAreas || []).filter(
          (a: any) => a.commentAreaId === SURVEY_ID
        );
        assert.equal(keepSurveys.length, 1);
        assert.equal(keepSurveys[0].content, "CUSTOM_EXISTING_SURVEY_TEXT");

        // 12c) Ambiguous multi-rate required otherComments item (rates.length > 1) -> MUST fail-closed (0 writes, never guess!)
        const clsAmb = "VT-ROB-ARMI53";
        const lmsAmbId = "668e00000000000000000513";
        const stuAmb = "570000000000000000000703";
        const { sessionId: ambSess } = seedStudentAndApprovedFeedback({
          classId: clsAmb,
          sessionNumber: 8,
          studentId: stuAmb,
          lmsStudentId: stuAmb,
          fullName: "STUDENT_43",
          cpData: {
            cpStage: 2,
            isRobotics: true,
            theoryScore: 4.5,
            practiceScore: 4.0,
            slotTheoryScore: null,
            slotPracticeScore: null,
            userEditedTheory: true,
            userEditedPractice: true,
            competencyScores: ROB_COMP_9,
            competencyAverage: 4.11,
          },
        });
        mockState.classesById[lmsAmbId] = {
          id: lmsAmbId,
          name: clsAmb,
          status: "RUNNING",
          centre: { id: "ctr_1" },
          courseProcessId: "cp_rob_2024",
          courseProcess: buildLiveTreeCourseProcess({
            sessionNum: 8,
            surveyRates: [
              { value: 1, commentSamples: ["Opt 1"] },
              { value: 2, commentSamples: ["Opt 2"] },
            ],
          }),
          students: [{ activeInClass: true, student: { id: stuAmb, fullName: "STUDENT_43" } }],
          slots: [
            {
              _id: "slot_armi53_8",
              index: 7,
              studentAttendance: [
                {
                  _id: "att_armi53_8_1",
                  status: "ATTENDED",
                  comment: "",
                  student: { id: stuAmb, fullName: "STUDENT_43" },
                  commentByAreas: [],
                },
              ],
            },
          ],
        };
        mockState.updateCalls = [];
        const resAmb = await uploadSessionCommentsViaApi({
          classId: clsAmb,
          classCode: clsAmb,
          sessionId: ambSess,
          studentId: stuAmb,
          preferApiWrite: true,
          lmsClassIdOverride: lmsAmbId,
          graphqlEndpoint: mockServer.url,
          authTokenOverride: "mock-token",
        });
        assert.equal(resAmb.verifiedCount, 0);
        assert.equal(mockState.updateCalls.length, 0, "Ambiguous multi-option required otherComments RATE MUST NOT mutate LMS");

        // 12d) Read-after-Write tamper on newly appended survey RATE (LMS drops it on readback) -> MUST NOT mark VERIFIED!
        const clsTamper = "VT-ROB-ARMI54";
        const lmsTamperId = "668e00000000000000000514";
        const stuTamper = "570000000000000000000704";
        const { sessionId: tamperSess } = seedStudentAndApprovedFeedback({
          classId: clsTamper,
          sessionNumber: 8,
          studentId: stuTamper,
          lmsStudentId: stuTamper,
          fullName: "STUDENT_44",
          cpData: {
            cpStage: 2,
            isRobotics: true,
            theoryScore: 4.5,
            practiceScore: 4.0,
            slotTheoryScore: null,
            slotPracticeScore: null,
            userEditedTheory: true,
            userEditedPractice: true,
            competencyScores: ROB_COMP_9,
            competencyAverage: 4.11,
          },
        });
        mockState.classesById[lmsTamperId] = {
          id: lmsTamperId,
          name: clsTamper,
          status: "RUNNING",
          centre: { id: "ctr_1" },
          courseProcessId: "cp_rob_2024",
          courseProcess: buildLiveTreeCourseProcess({ sessionNum: 8 }),
          students: [{ activeInClass: true, student: { id: stuTamper, fullName: "STUDENT_44" } }],
          slots: [
            {
              _id: "slot_armi54_8",
              index: 7,
              studentAttendance: [
                {
                  _id: "att_armi54_8_1",
                  status: "ATTENDED",
                  comment: "",
                  student: { id: stuTamper, fullName: "STUDENT_44" },
                  commentByAreas: [],
                },
              ],
            },
          ],
        };
        mockState.tamperNextByAreasReadback = (areas) => {
          const idx = areas.findIndex((a: any) => a?.commentAreaId === SURVEY_ID);
          if (idx >= 0) areas.splice(idx, 1);
        };
        const resTamper = await uploadSessionCommentsViaApi({
          classId: clsTamper,
          classCode: clsTamper,
          sessionId: tamperSess,
          studentId: stuTamper,
          preferApiWrite: true,
          lmsClassIdOverride: lmsTamperId,
          graphqlEndpoint: mockServer.url,
          authTokenOverride: "mock-token",
        });
        assert.equal(resTamper.verifiedCount, 0);
        assert.notEqual(sessionFeedbackRepo.findOne(clsTamper, tamperSess, stuTamper)?.status, "VERIFIED");

        // 12e) Coding Checkpoint Session 5 with existing Denise CHECKPOINT but missing survey RATE -> auto-adds 670777c055bde44038509a1b & preserves Denise LT/TH!
        const clsCod = "VT-C4K-PTI51";
        const lmsCodId = "668e00000000000000000515";
        const stuCod = "570000000000000000000705";
        const { sessionId: codSess } = seedStudentAndApprovedFeedback({
          classId: clsCod,
          sessionNumber: 5,
          studentId: stuCod,
          lmsStudentId: stuCod,
          fullName: "STUDENT_45",
          cpData: {
            cpStage: 1,
            isRobotics: false,
            theoryScore: 4.5,
            practiceScore: 4.75,
            slotTheoryScore: 4.5,
            slotPracticeScore: 4.75,
            userEditedTheory: false,
            userEditedPractice: false,
            competencyScores: ROB_COMP_9,
            competencyAverage: 4.11,
          },
        });
        mockState.classesById[lmsCodId] = {
          id: lmsCodId,
          name: clsCod,
          status: "RUNNING",
          centre: { id: "ctr_1" },
          courseProcessId: "cp_cod_2024",
          courseProcess: buildLiveTreeCourseProcess({ sessionNum: 5 }),
          students: [{ activeInClass: true, student: { id: stuCod, fullName: "STUDENT_45" } }],
          slots: [
            {
              _id: "slot_pti51_5",
              index: 4,
              studentAttendance: [
                {
                  _id: "att_pti51_5_1",
                  status: "ATTENDED",
                  comment: "",
                  student: { id: stuCod, fullName: "STUDENT_45" },
                  commentByAreas: [
                    {
                      commentAreaId: "668e2f99e71f90e7630d4593",
                      type: "CHECKPOINT",
                      grade: 0,
                      content: "Điểm thực hành: 4.75\n    <p>Điểm trắc nghiệm: 4.5</p>",
                      checkpoint: { checkpointScore: 4.5, practiceScore: 4.75 },
                    },
                  ],
                },
              ],
            },
          ],
        };
        mockState.updateCalls = [];
        const resCod = await uploadSessionCommentsViaApi({
          classId: clsCod,
          classCode: clsCod,
          sessionId: codSess,
          studentId: stuCod,
          preferApiWrite: true,
          lmsClassIdOverride: lmsCodId,
          graphqlEndpoint: mockServer.url,
          authTokenOverride: "mock-token",
        });
        assert.equal(resCod.verifiedCount, 1, `12e Coding failed: ${JSON.stringify(resCod)}`);
        assert.ok(
          (mockState.updateCalls[0].studentComment.byAreas || []).some(
            (a: any) => a.commentAreaId === SURVEY_ID && a.grade === 0
          )
        );

        // 12f) [Reviewer P3 #1] Existing uppercase survey ID with grade:null -> repaired to 0 & passes case-insensitive RaW!
        const clsUpper = "VT-ROB-ARMI55";
        const lmsUpperId = "668e00000000000000000516";
        const stuUpper = "570000000000000000000706";
        const { sessionId: upperSess } = seedStudentAndApprovedFeedback({
          classId: clsUpper,
          sessionNumber: 8,
          studentId: stuUpper,
          lmsStudentId: stuUpper,
          fullName: "STUDENT_46",
          cpData: {
            cpStage: 2,
            isRobotics: true,
            theoryScore: 4.5,
            practiceScore: 4.0,
            slotTheoryScore: null,
            slotPracticeScore: null,
            userEditedTheory: true,
            userEditedPractice: true,
            competencyScores: ROB_COMP_9,
            competencyAverage: 4.11,
          },
        });
        mockState.classesById[lmsUpperId] = {
          id: lmsUpperId,
          name: clsUpper,
          status: "RUNNING",
          centre: { id: "ctr_1" },
          courseProcessId: "cp_rob_2024",
          courseProcess: buildLiveTreeCourseProcess({ sessionNum: 8 }),
          students: [{ activeInClass: true, student: { id: stuUpper, fullName: "STUDENT_46" } }],
          slots: [
            {
              _id: "slot_armi55_8",
              index: 7,
              studentAttendance: [
                {
                  _id: "att_armi55_8_1",
                  status: "ATTENDED",
                  comment: "",
                  student: { id: stuUpper, fullName: "STUDENT_46" },
                  commentByAreas: [
                    { commentAreaId: SURVEY_ID.toUpperCase(), type: "RATE", grade: null, content: "" },
                  ],
                },
              ],
            },
          ],
        };
        mockState.updateCalls = [];
        const resUpper = await uploadSessionCommentsViaApi({
          classId: clsUpper,
          classCode: clsUpper,
          sessionId: upperSess,
          studentId: stuUpper,
          preferApiWrite: true,
          lmsClassIdOverride: lmsUpperId,
          graphqlEndpoint: mockServer.url,
          authTokenOverride: "mock-token",
        });
        assert.equal(resUpper.verifiedCount, 1, `12f uppercase survey repair failed: ${JSON.stringify(resUpper)}`);

        // 12g) [Reviewer P2] Adversarial crafted-label / zero-variant probes on matchesSaveCommentMutationPayload
        const { matchesSaveCommentMutationPayload } = await import("../src/lib/playwright/save-comments");
        const baseAdvCtx = {
          classId: "VT-ROB-ARMI55",
          classCode: "VT-ROB-ARMI55",
          sessionId: "VT-ROB-ARMI55_SESS_08",
          slotNumber: 8,
          studentId: "570000000000000000000706",
          commentText: "Nhận xét kiểm tra",
          isCheckpointModal: true,
          resolvedLmsClassId: lmsUpperId,
          resolvedLmsSlotId: "slot_armi55_8",
          resolvedLmsStudentId: stuUpper,
          resolvedLmsAttendanceId: "att_armi55_8_1",
          expectedCompetencyScores: ROB_COMP_9,
        };
        const valid9Rates = [
          { commentAreaId: "665e7d33181e0e47f6c63768", type: "RATE", grade: 4 },
          { commentAreaId: "668d69d8e71f90e7630ce16c", type: "RATE", grade: 4 },
          { commentAreaId: "668e2e7de71f90e7630d4316", type: "RATE", grade: 5 },
          { commentAreaId: "668e5146e71f90e7630da552", type: "RATE", grade: 4 },
          { commentAreaId: "668e5005e71f90e7630da316", type: "RATE", grade: 4 },
          { commentAreaId: "668e50ade71f90e7630da4b2", type: "RATE", grade: 4 },
          { commentAreaId: "668e49ebe71f90e7630d9433", type: "RATE", grade: 4 },
          { commentAreaId: "668e2f5be71f90e7630d44c1", type: "RATE", grade: 4 },
          { commentAreaId: "668e2eaee71f90e7630d434f", type: "RATE", grade: 4 },
        ];
        const buildAdvMutation = (extraRate: any) =>
          JSON.stringify({
            operationName: "UpdateSlotComment",
            variables: {
              payload: {
                classId: lmsUpperId,
                slotId: "slot_armi55_8",
                sessionNumber: 8,
                studentComment: {
                  studentAttendanceId: "att_armi55_8_1",
                  studentId: stuUpper,
                  content: "<p>Nhận xét kiểm tra</p>",
                  byAreas: [
                    ...valid9Rates,
                    ...(extraRate ? [extraRate] : []),
                    { commentAreaId: "67b54307f79c7bc326e017ff", type: "CONTENT", grade: 0, content: "<p>Nhận xét kiểm tra</p>" },
                  ],
                },
              },
            },
          });
        // Legitimate survey ID grade:0 -> ACCEPTED
        assert.equal(
          matchesSaveCommentMutationPayload(
            buildAdvMutation({ commentAreaId: SURVEY_ID, type: "RATE", grade: 0 }),
            baseAdvCtx
          ),
          true
        );
        // Known [ĐNL] competency ID with crafted label "Phụ huynh" + grade:0 -> REJECTED!
        assert.equal(
          matchesSaveCommentMutationPayload(
            buildAdvMutation({ commentAreaId: "665e7d33181e0e47f6c63768", type: "RATE", name: "Phụ huynh", grade: 0 }),
            baseAdvCtx
          ),
          false
        );
        // Unknown ID with single-word "Phụ huynh" or "[ĐNL] Khảo sát" + grade:0 -> REJECTED!
        assert.equal(
          matchesSaveCommentMutationPayload(
            buildAdvMutation({ commentAreaId: "670777c055bde44038509fff", type: "RATE", name: "Phụ huynh", grade: 0 }),
            baseAdvCtx
          ),
          false
        );
        assert.equal(
          matchesSaveCommentMutationPayload(
            buildAdvMutation({ commentAreaId: "670777c055bde44038509fff", type: "RATE", name: "[ĐNL] Khảo sát năng lực", grade: 0 }),
            baseAdvCtx
          ),
          false
        );
        // Empty commentAreaId or non-canonical zero ("0x0", "-0") -> REJECTED!
        assert.equal(
          matchesSaveCommentMutationPayload(
            buildAdvMutation({ commentAreaId: "", type: "RATE", name: "KHẢO SÁT ĐÁNH GIÁ CHẤT LƯỢNG DỊCH VỤ - DÀNH CHO PHỤ HUYNH", grade: 0 }),
            baseAdvCtx
          ),
          false
        );
        assert.equal(
          matchesSaveCommentMutationPayload(
            buildAdvMutation({ commentAreaId: SURVEY_ID, type: "RATE", grade: "0x0" }),
            baseAdvCtx
          ),
          false
        );
        assert.equal(
          matchesSaveCommentMutationPayload(
            buildAdvMutation({ commentAreaId: SURVEY_ID, type: "RATE", grade: "-0" }),
            baseAdvCtx
          ),
          false
        );
      } finally {
        mockState.enforceCheckpointGradeTreeRequired = false;
        mockState.tamperNextByAreasReadback = null;
      }
    });

    console.log(`\n✅ PASS ${passed}/12 v3.9.50 Robotics Checkpoint Write Core tests!`);
  } finally {
    await mockServer.close().catch(() => {});
    try {
      closeDb();
    } catch {}
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  }
}

run().catch((err) => {
  console.error("❌ v3.9.50 core test failed:", err);
  process.exit(1);
});
