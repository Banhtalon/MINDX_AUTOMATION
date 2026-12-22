/**
 * REGRESSION TEST — Audit v3.9.35 Fixes I17, I18, I19, I20 (v3.9.36)
 *
 * 100% isolated in `os.tmpdir()` (0 writes to live LMS or `data/`):
 * - [I17] Homework & Comments save-lms routes & workers:
 *     + Reject explicit blank/null/whitespace `submissionId`/`studentId` and empty/invalid `submissionIds`/`studentIds` (HTTP 400, 0 writes).
 *     + Preserve omitted ID = valid batch mode; return `success: false` when `failedCount > 0` on comments save-lms.
 * - [I18] Homework save idempotency & conflict preservation:
 *     + `already-graded` (different score OR different note) -> 0 mutations, conflict stop, live score preserved.
 *     + `already-graded` (exact score + note match) -> 0 duplicate mutations, promoted directly to VERIFIED.
 *     + `lost-response` (HTTP 502 after commit) -> Run 1 parks `PENDING_VERIFICATION`; Run 2 verifies read-only (total 1 mutation).
 *     + `manual-after-502` (teacher edits `90 -> 46` after 502) -> Run 2 stops with conflict, total 1 mutation, preserves `46`.
 * - [I19] Homework identity & roster drift guards:
 *     + Rejects `wrong-uid`, `no-uid` (`null`), `changed-roster` (swapped live UIDs vs cache), `missing-lesson` (`null`), `wrong-lesson`, and `resubmitted` with 0 mutations.
 * - [I20] Checkpoint API request + response verification (9 [ĐNL] RATE criteria + strict envelope):
 *     + Unit matrix (Coding 9 RATE, real MindX IDs, Lego 7 RATE, swapped IDs, partial counts, strict envelope).
 *     + Real Chromium Playwright E2E across all 12 modes (`matching-rates` PASS; all 11 negative modes FAIL; 0 LT/TH touches).
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const isolatedTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3936-hw-cp-"));
const tmpConfigDir = path.join(isolatedTmpRoot, "config");
const tmpTokenDir = path.join(isolatedTmpRoot, "tokens");
const tmpRoleStateDir = path.join(isolatedTmpRoot, "role-state");
const tmpDbPath = path.join(isolatedTmpRoot, "mindx_v3936_hw_cp.db");
const tmpRunningClassesPath = path.join(isolatedTmpRoot, "running_classes.json");
const tmpLmsClassIdsPath = path.join(tmpConfigDir, "lms_class_ids.json");
fs.mkdirSync(tmpConfigDir, { recursive: true });
fs.mkdirSync(tmpTokenDir, { recursive: true });
fs.mkdirSync(tmpRoleStateDir, { recursive: true });

const realConfigDir = path.resolve(process.cwd(), "data", "config");
for (const cfgFile of ["courses_syllabus.json", "quick_tags.json"]) {
  const srcPath = path.join(realConfigDir, cfgFile);
  if (fs.existsSync(srcPath)) {
    fs.copyFileSync(srcPath, path.join(tmpConfigDir, cfgFile));
  }
}

function makeFakeJwt(email: string): string {
  const h = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
  const p = Buffer.from(
    JSON.stringify({
      email,
      exp: Math.floor(Date.now() / 1000) + 7200,
      user_id: "uid_v3936_hw_cp_test",
    })
  ).toString("base64url");
  return `${h}.${p}.${crypto.randomBytes(8).toString("base64url")}`;
}

const TEACHER_TOKEN = makeFakeJwt("teacher.v3936@mindx.net.vn");
fs.writeFileSync(
  path.join(tmpTokenDir, "lms_token_teacher.json"),
  JSON.stringify({
    role: "TEACHER",
    username: "teacher.v3936@mindx.net.vn",
    email: "teacher.v3936@mindx.net.vn",
    userId: "uid_teacher_v3936",
    firebaseApiKey: "AIzaDummyV3936",
    idToken: TEACHER_TOKEN,
    refreshToken: "refresh_v3936",
    expiresAtMs: Date.now() + 3600_000,
    updatedAt: new Date().toISOString(),
  }),
  "utf8"
);

(process.env as Record<string, string | undefined>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = tmpDbPath;
process.env.MINDX_CONFIG_DIR = tmpConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = tmpRunningClassesPath;
process.env.MINDX_LMS_CLASS_IDS_PATH = tmpLmsClassIdsPath;
process.env.MINDX_ROLE_STATE_DIR = tmpRoleStateDir;
process.env.MINDX_LMS_TOKEN_DIR = tmpTokenDir;
process.env.ALLOWED_LOCAL_DIRS = isolatedTmpRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = isolatedTmpRoot;
process.env.MINDX_ALLOW_TEST_HOSTS = "1";
process.env.MINDX_LMS_API_READ = "true";
process.env.MINDX_LMS_API_WRITE = "true";
process.env.HEADLESS_MODE = "true";
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "DUMMY_OFFLINE_ONLY";

function sha256(text: string): string {
  return crypto.createHash("sha256").update(String(text || "").trim(), "utf8").digest("hex");
}

function localPost(urlPath: string, body: unknown): Request {
  return new Request(`http://127.0.0.1:3000${urlPath}`, {
    method: "POST",
    headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function main() {
  console.log("=== [v3.9.36] KIỂM THỬ HỒI QUY I17, I18, I19, I20 (HOMEWORK & CHECKPOINT COMMENTS) ===");

  const { chromium } = await import("playwright");
  const {
    calculateSha256,
    classSessionRepo,
    closeDb,
    computeHomeworkContentHash,
    computeSubmissionVersionToken,
    homeworkSubmissionRepo,
    scoreMatrixRepo,
    sessionFeedbackRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const {
    COMPETENCY_AREA_SPECS,
    LEGO_COMPETENCY_AREA_SPECS,
    calculateCompetencyAveragePure,
  } = await import("../src/lib/checkpoint/checkpoint-competency");
  const { POST: hwSaveLmsPost } = await import("../src/app/api/homework-grader/save-lms/route");
  const { POST: commentSaveLmsPost } = await import(
    "../src/app/api/session-comments/save-lms/route"
  );
  const { HomeworkGradeWorker } = await import("../src/lib/playwright/grade-worker");
  const { uploadHomeworkGradesViaApi } = await import(
    "../src/lib/lms/lms-homework-grade-writer"
  );
  const {
    CommentSaver,
    matchesSaveCommentMutationPayload,
    validateSaveCommentApiResponseBody,
  } = await import("../src/lib/playwright/save-comments");
  const { BrowserManager } = await import("../src/lib/playwright/browser-manager");
  const { authService } = await import("../src/lib/playwright/auth");
  const { LmsHelpers } = await import("../src/lib/playwright/lms-helpers");

  let server: http.Server | null = null;
  let browser: any = null;
  const bm = BrowserManager.getInstance();
  const origGetPage = bm.getPage.bind(bm);
  const origEnsureAuth = authService.ensureAuthenticated.bind(authService);
  const origOpenDrawer = LmsHelpers.openClassDrawer.bind(LmsHelpers);
  const origSwitchTab = LmsHelpers.switchDrawerTab.bind(LmsHelpers);
  const origEnsureClean = LmsHelpers.ensureCleanDialogAndToast.bind(LmsHelpers);
  const origEnsureSlotReady = LmsHelpers.ensureCommentsSlotReady.bind(LmsHelpers);

  const HW_CLASS = "VT-C4K-V3936";
  const HW_LMS_CLASS_ID = "67b100000000000000000001";
  const LESSON_HW1 = "LESSON_V3936_HW1";
  const LESSON_HW5 = "LESSON_V3936_HW5";

  const CMT_CLASS = "VT-JSA36";
  const CMT_LMS_CLASS_ID = "67b200000000000000000001";
  const CMT_SESS_B1 = `${CMT_CLASS}_SESS_01`;

  let hwMockStudents: any[] = [];
  let hwMockSubmissions: any[] = [];
  let hwMarksSent: string[] = [];
  let hwLostResponseOnce = false;

  let cmtSentStudentIds: string[] = [];
  let cmtSlot1Atts: any[] = [];
  const CMT_TRUNCATED_LMS_ID = "lms_stu_trunc_v3936";

  const resetHwState = () => {
    hwMarksSent = [];
    hwLostResponseOnce = false;
    hwMockStudents = [
      { id: "STU_01", studentUid: "UID_01", displayName: "Nguyễn Minh Anh" },
      { id: "STU_02", studentUid: "UID_02", displayName: "Trần Gia Bảo" },
    ];
    hwMockSubmissions = [
      {
        id: "SUB_HW1_S1",
        studentUid: "UID_01",
        classId: HW_LMS_CLASS_ID,
        lessonId: LESSON_HW1,
        status: "SUBMITTED",
        type: "UPLOAD_FILE",
        category: "PRACTICE_TASK1",
        score: null,
        note: "",
        submittedCount: 1,
      },
      {
        id: "SUB_HW1_S2",
        studentUid: "UID_02",
        classId: HW_LMS_CLASS_ID,
        lessonId: LESSON_HW1,
        status: "SUBMITTED",
        type: "UPLOAD_FILE",
        category: "PRACTICE_TASK1",
        score: null,
        note: "",
        submittedCount: 1,
      },
    ];
  };

  const seedHwDb = () => {
    studentRepo.upsert({ studentId: "STU_01", classId: HW_CLASS, fullName: "Nguyễn Minh Anh", isActive: 1 });
    studentRepo.upsert({ studentId: "STU_02", classId: HW_CLASS, fullName: "Trần Gia Bảo", isActive: 1 });
    scoreMatrixRepo.save(HW_CLASS, {
      success: true,
      classId: HW_CLASS,
      classCode: HW_CLASS,
      lmsClassId: HW_LMS_CLASS_ID,
      scrapedAt: "2026-12-15T08:00:00.000Z",
      columns: [
        { columnId: LESSON_HW1, lessonId: LESSON_HW1, title: "Homework 1", sessionNumber: 1, colIndex: 0, lessonType: "REVIEW_AND_PRACTICE" },
        { columnId: LESSON_HW5, lessonId: LESSON_HW5, title: "Homework 5", sessionNumber: 5, colIndex: 1, lessonType: "REVIEW_AND_PRACTICE" },
      ],
      rows: [
        {
          studentId: "STU_01",
          studentUid: "UID_01",
          fullName: "Nguyễn Minh Anh",
          isActive: true,
          cells: {
            [LESSON_HW1]: { columnId: LESSON_HW1, maxScore: 100, score: null, status: "SUBMITTED_UNGRADED", submissionId: "SUB_HW1_S1" },
            [LESSON_HW5]: { columnId: LESSON_HW5, maxScore: 100, score: null, status: "NOT_SUBMITTED" },
          },
        },
        {
          studentId: "STU_02",
          studentUid: "UID_02",
          fullName: "Trần Gia Bảo",
          isActive: true,
          cells: {
            [LESSON_HW1]: { columnId: LESSON_HW1, maxScore: 100, score: null, status: "SUBMITTED_UNGRADED", submissionId: "SUB_HW1_S2" },
            [LESSON_HW5]: { columnId: LESSON_HW5, maxScore: 100, score: null, status: "NOT_SUBMITTED" },
          },
        },
      ],
    });
  };

  const seedApprovedHw = (subId: string, stuId: string, score: number, feedbackHtml: string) => {
    const recBase: any = {
      submissionId: subId,
      classId: HW_CLASS,
      sessionId: `${HW_CLASS}_SESS_01`,
      studentId: stuId,
      fileName: "main.py",
      fileHash: `fh_${subId}`,
      parseStatus: "PARSED",
      criteriaGradesJson: JSON.stringify([
        { criterionId: "C1", earnedPoints: score, maxPoints: 100, comment: "OK" },
      ]),
      calculatedScore: score,
      teacherOverrideScore: score,
      feedbackHtml,
      decision: "GRADE",
      status: "APPROVED",
      verifiedAt: null,
      errorMessage: null,
      lmsSubmittedCount: 1,
      lmsSubmittedAt: null,
      lmsAttachmentsFingerprint: null,
      lmsSubmissionStatus: "SUBMITTED",
    };
    const hash = computeHomeworkContentHash(recBase);
    homeworkSubmissionRepo.upsert({ ...recBase, contentHash: hash });
  };

  const cmtGoodText = [
    "- **Điểm mạnh của học viên:** Con hoàn thành tốt bài thực hành **CSS Grid** trên lớp.",
    "- **Điểm cần cải thiện:** Cần rà soát lại thuộc tính căn lề trước khi nộp bài.",
    "- **Lời khuyên:** Ba mẹ động viên con ôn lại cú pháp cơ bản tại nhà.",
  ].join("\n");
  const cmtTruncText = [
    "- **Điểm mạnh của học viên:** Con nắm chắc phần **Flexbox** và làm đủ bài trên lớp.",
    "- **Điểm cần cải thiện:** Chú ý tốc độ gõ lệnh để theo kịp nhịp chung.",
    "- **Lời khuyên:** Gia đình hỗ trợ con thực hành thêm các ví dụ ngắn.",
  ].join("\n");

  const resetCmtState = () => {
    cmtSentStudentIds = [];
    cmtSlot1Atts = [
      {
        _id: "att_v3936_s1",
        status: "ATTENDED",
        comment: "",
        student: { id: "lms_stu_good_v3936", fullName: "Lê Minh Quân" },
        commentByAreas: [{ commentAreaId: "area_gen_1", type: "CONTENT", grade: 0, content: "" }],
      },
      {
        _id: "att_v3936_s2",
        status: "ATTENDED",
        comment: "",
        student: { id: CMT_TRUNCATED_LMS_ID, fullName: "Trần Kiểm Thử Lỗi" },
        commentByAreas: [{ commentAreaId: "area_gen_1", type: "CONTENT", grade: 0, content: "" }],
      },
    ];
    studentRepo.upsert({ studentId: "STU_GOOD", classId: CMT_CLASS, fullName: "Lê Minh Quân", isActive: 1 });
    studentRepo.upsert({ studentId: "STU_TRUNC", classId: CMT_CLASS, fullName: "Trần Kiểm Thử Lỗi", isActive: 1 });
    classSessionRepo.upsert({
      sessionId: CMT_SESS_B1,
      classId: CMT_CLASS,
      className: CMT_CLASS,
      sessionNumber: 1,
      topic: "CSS Grid",
      date: "15/12/2026",
    });
    sessionFeedbackRepo.upsert({
      classId: CMT_CLASS,
      sessionId: CMT_SESS_B1,
      studentId: "STU_GOOD",
      attendanceStatus: "PRESENT",
      quickTagsJson: JSON.stringify(["Tiếp thu tốt"]),
      teacherNote: "",
      finalText: cmtGoodText,
      contentHash: calculateSha256(cmtGoodText),
      status: "APPROVED",
    });
    sessionFeedbackRepo.upsert({
      classId: CMT_CLASS,
      sessionId: CMT_SESS_B1,
      studentId: "STU_TRUNC",
      attendanceStatus: "PRESENT",
      quickTagsJson: JSON.stringify(["Tiếp thu tốt"]),
      teacherNote: "",
      finalText: cmtTruncText,
      contentHash: calculateSha256(cmtTruncText),
      status: "APPROVED",
    });
  };

  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const op = String(parsed.operationName || "");
      const vars = parsed.variables || {};

      if (op === "FindStudentSubmissionByClass") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              findStudentSubmissionByClass: {
                lessons: [
                  { id: LESSON_HW1, name: "Homework 1", type: "REVIEW_AND_PRACTICE", isActive: true, displayOrder: 1 },
                  { id: LESSON_HW5, name: "Homework 5", type: "REVIEW_AND_PRACTICE", isActive: true, displayOrder: 5 },
                ],
                students: hwMockStudents,
                submissions: hwMockSubmissions,
              },
            },
          })
        );
        return;
      }

      if (op === "MarkStudentSubmission") {
        const p = vars.payload || {};
        hwMarksSent.push(String(p.id || ""));
        const target = hwMockSubmissions.find((s) => s.id === p.id);
        if (target) {
          target.status = "MARKED";
          target.score = Number.parseInt(String(p.score), 10);
          target.note = String(p.note || "");
          target.markedAt = "2026-12-15T10:00:00.000Z";
        }
        if (hwLostResponseOnce) {
          hwLostResponseOnce = false;
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ errors: [{ message: "Upstream gateway lost response after commit" }] }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: { studentHomework: { markStudentSubmission: { ...target } } } }));
        return;
      }

      if (op === "GetClassById" || op === "GetClassByIdMinimal" || op === "ClassDetail") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              classesById: {
                id: CMT_LMS_CLASS_ID,
                name: CMT_CLASS,
                course: { id: "course_jsa", name: "JSA" },
                centre: { id: "centre_vt", name: "Vung Tau" },
                students: cmtSlot1Atts.map((a) => ({ activeInClass: true, student: a.student })),
                slots: [
                  {
                    _id: "slot_v3936_b1",
                    index: 0,
                    summary: "",
                    homework: "",
                    studentAttendance: cmtSlot1Atts,
                  },
                ],
              },
            },
          })
        );
        return;
      }

      if (op === "UpdateSlotComment") {
        const p = vars.payload || {};
        const sc = p.studentComment;
        if (sc?.studentAttendanceId) {
          const att = cmtSlot1Atts.find((a) => a._id === sc.studentAttendanceId);
          if (att) {
            cmtSentStudentIds.push(att.student.id);
            const rawHtml =
              typeof sc.content === "string" && sc.content
                ? sc.content
                : Array.isArray(sc.byAreas)
                ? String(sc.byAreas.find((x: any) => x.type === "CONTENT")?.content || "")
                : "";
            const storedHtml =
              att.student.id === CMT_TRUNCATED_LMS_ID ? "<p>Nội dung bị cắt cụt trên LMS.</p>" : rawHtml;
            att.comment = storedHtml;
            att.commentByAreas = [
              { commentAreaId: "area_gen_1", type: "CONTENT", grade: 0, content: storedHtml },
            ];
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              classes: {
                updateSlotComment: {
                  id: CMT_LMS_CLASS_ID,
                  name: CMT_CLASS,
                  slots: [{ _id: "slot_v3936_b1", index: 0, studentAttendance: cmtSlot1Atts }],
                },
              },
            },
          })
        );
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ errors: [{ message: `Unhandled op ${op}` }] }));
    });
  });

  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as any).port;
  const mockGraphqlUrl = `http://127.0.0.1:${port}/graphql`;
  process.env.MINDX_LMS_API_URL = mockGraphqlUrl;
  fs.writeFileSync(
    tmpLmsClassIdsPath,
    JSON.stringify({ [HW_CLASS]: HW_LMS_CLASS_ID, [CMT_CLASS]: CMT_LMS_CLASS_ID }),
    "utf8"
  );

  let browserCalls = 0;
  (bm as any).getPage = async () => {
    browserCalls++;
    throw new Error("UNEXPECTED_PLAYWRIGHT_LAUNCH");
  };

  try {
    // =========================================================================
    // [SECTION A — I17] Homework & Comments blank/null/spaces IDs + failedCount > 0
    // =========================================================================
    console.log("\n[I17] Kiểm tra chặn submissionId/studentId rỗng/null/spaces & failedCount > 0...");
    seedHwDb();
    resetHwState();
    seedApprovedHw("SUB_HW1_S1", "STU_01", 90, "<p>Minh Anh làm tốt 90đ.</p>");
    seedApprovedHw("SUB_HW1_S2", "STU_02", 85, "<p>Gia Bảo làm tốt 85đ.</p>");

    for (const badId of ["", null, "   ", 42, {}]) {
      hwMarksSent = [];
      const res = await hwSaveLmsPost(
        localPost("/api/homework-grader/save-lms", {
          classId: HW_CLASS,
          classCode: HW_CLASS,
          sessionId: `${HW_CLASS}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          submissionId: badId,
          refreshScores: false,
        })
      );
      const json = await res.json();
      assert.equal(res.status, 400, `Homework submissionId=${JSON.stringify(badId)} phải trả 400`);
      assert.equal(json.success, false);
      assert.deepEqual(hwMarksSent, [], `Homework submissionId=${JSON.stringify(badId)} cấm gửi mutation`);
    }
    for (const badArr of [[], [""], ["  "], null, "SUB_HW1_S1"]) {
      hwMarksSent = [];
      const res = await hwSaveLmsPost(
        localPost("/api/homework-grader/save-lms", {
          classId: HW_CLASS,
          classCode: HW_CLASS,
          sessionId: `${HW_CLASS}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          submissionIds: badArr,
          refreshScores: false,
        })
      );
      assert.equal(res.status, 400, `Homework submissionIds=${JSON.stringify(badArr)} phải trả 400`);
      assert.deepEqual(hwMarksSent, []);
    }

    // Defense-in-depth direct calls
    await assert.rejects(() =>
      HomeworkGradeWorker.saveApprovedGrades({
        classId: HW_CLASS,
        classCode: HW_CLASS,
        sessionId: `${HW_CLASS}_SESS_01`,
        lessonId: LESSON_HW1,
        submissionId: "   ",
      })
    );
    await assert.rejects(() =>
      uploadHomeworkGradesViaApi({
        classId: HW_CLASS,
        classCode: HW_CLASS,
        sessionId: `${HW_CLASS}_SESS_01`,
        lessonId: LESSON_HW1,
        submissionId: null as any,
      })
    );

    const hwTargetsFor = (ids: string[]) =>
      ids.map((id) => {
        const rec = homeworkSubmissionRepo.findBySubmissionId(id)!;
        return {
          submissionId: id,
          expectedContentHash: String(rec.contentHash || "").trim(),
          expectedDraftVersion: Number((rec as any)._draftVersion ?? rec.draftVersion ?? 1),
          expectedSubmissionVersionToken: computeSubmissionVersionToken(rec),
        };
      });

    // Valid single & batch homework save
    hwMarksSent = [];
    const hwOneRes = await hwSaveLmsPost(
      localPost("/api/homework-grader/save-lms", {
        classId: HW_CLASS,
        classCode: HW_CLASS,
        sessionId: `${HW_CLASS}_SESS_01`,
        lessonId: LESSON_HW1,
        lessonKind: "HOMEWORK",
        submissionId: "SUB_HW1_S1",
        expectedTargets: hwTargetsFor(["SUB_HW1_S1"]),
        refreshScores: false,
      })
    );
    const hwOneJson = await hwOneRes.json();
    assert.equal(hwOneRes.status, 200);
    assert.equal(hwOneJson.success, true);
    assert.equal(hwOneJson.data.verifiedCount, 1);
    assert.deepEqual(hwMarksSent, ["SUB_HW1_S1"]);

    resetHwState();
    seedApprovedHw("SUB_HW1_S1", "STU_01", 90, "<p>Minh Anh làm tốt 90đ.</p>");
    seedApprovedHw("SUB_HW1_S2", "STU_02", 85, "<p>Gia Bảo làm tốt 85đ.</p>");
    const hwBatchRes = await hwSaveLmsPost(
      localPost("/api/homework-grader/save-lms", {
        classId: HW_CLASS,
        classCode: HW_CLASS,
        sessionId: `${HW_CLASS}_SESS_01`,
        lessonId: LESSON_HW1,
        lessonKind: "HOMEWORK",
        submissionIds: ["SUB_HW1_S1", "SUB_HW1_S2"],
        expectedTargets: hwTargetsFor(["SUB_HW1_S1", "SUB_HW1_S2"]),
        refreshScores: false,
      })
    );
    const hwBatchJson = await hwBatchRes.json();
    assert.equal(hwBatchRes.status, 200);
    assert.equal(hwBatchJson.success, true);
    assert.equal(hwBatchJson.data.verifiedCount, 2);
    assert.deepEqual(hwMarksSent, ["SUB_HW1_S1", "SUB_HW1_S2"]);

    // Comments route I17 checks
    resetCmtState();
    for (const badStuId of ["", null, "   ", 99]) {
      cmtSentStudentIds = [];
      const res = await commentSaveLmsPost(
        localPost("/api/session-comments/save-lms", {
          classId: CMT_CLASS,
          classCode: CMT_CLASS,
          sessionId: CMT_SESS_B1,
          studentId: badStuId,
        })
      );
      const json = await res.json();
      assert.equal(res.status, 400, `Comments studentId=${JSON.stringify(badStuId)} phải trả 400`);
      assert.equal(json.success, false);
      assert.deepEqual(cmtSentStudentIds, [], "Cấm gửi nhận xét khi studentId rỗng/null/spaces");
    }
    for (const badStuArr of [[], [""], ["  "], null]) {
      cmtSentStudentIds = [];
      const res = await commentSaveLmsPost(
        localPost("/api/session-comments/save-lms", {
          classId: CMT_CLASS,
          classCode: CMT_CLASS,
          sessionId: CMT_SESS_B1,
          studentIds: badStuArr,
        })
      );
      assert.equal(res.status, 400, `Comments studentIds=${JSON.stringify(badStuArr)} phải trả 400`);
      assert.deepEqual(cmtSentStudentIds, []);
    }
    await assert.rejects(() =>
      CommentSaver.saveComments({
        classId: CMT_CLASS,
        classCode: CMT_CLASS,
        sessionId: CMT_SESS_B1,
        studentId: "   ",
      })
    );

    // Comments single OK
    resetCmtState();
    const cmtOneRes = await commentSaveLmsPost(
      localPost("/api/session-comments/save-lms", {
        classId: CMT_CLASS,
        classCode: CMT_CLASS,
        sessionId: CMT_SESS_B1,
        studentId: "STU_GOOD",
      })
    );
    const cmtOneJson = await cmtOneRes.json();
    assert.equal(cmtOneRes.status, 200);
    assert.equal(cmtOneJson.success, true);
    assert.equal(cmtOneJson.data.verifiedCount, 1);
    assert.equal(cmtSentStudentIds.length, 1);

    // Comments batch with 1 failure MUST return success: false
    resetCmtState();
    const cmtBatchRes = await commentSaveLmsPost(
      localPost("/api/session-comments/save-lms", {
        classId: CMT_CLASS,
        classCode: CMT_CLASS,
        sessionId: CMT_SESS_B1,
      })
    );
    const cmtBatchJson = await cmtBatchRes.json();
    assert.equal(cmtBatchRes.status, 200);
    assert.equal(cmtBatchJson.success, false, "Comments batch có failedCount > 0 PHẢI trả success: false");
    assert.equal(cmtBatchJson.data.verifiedCount, 1);
    assert.equal(cmtBatchJson.data.failedCount, 1);
    assert.equal(cmtSentStudentIds.length, 2);
    assert.ok(cmtBatchJson.error, "Comments batch thất bại phải kèm thông điệp error rõ ràng");
    assert.equal(browserCalls, 0);
    console.log("  -> PASS [I17].");

    // =========================================================================
    // [SECTION B — I18] Already-graded conflict / match, lost-response 502, manual-after-502
    // =========================================================================
    console.log("\n[I18] Kiểm tra already-graded, lost-response 502 và manual-after-502...");

    // 1) already-graded with different score (46 vs 90) -> 0 mutations, live score 46 preserved
    resetHwState();
    seedApprovedHw("SUB_HW1_S1", "STU_01", 90, "<p>Minh Anh làm tốt 90đ.</p>");
    Object.assign(hwMockSubmissions[0], { status: "MARKED", score: 46, note: "<p>Điểm thầy chấm tay 46đ.</p>" });
    const resAlreadyDiffScore = await hwSaveLmsPost(
      localPost("/api/homework-grader/save-lms", {
        classId: HW_CLASS,
        classCode: HW_CLASS,
        sessionId: `${HW_CLASS}_SESS_01`,
        lessonId: LESSON_HW1,
        lessonKind: "HOMEWORK",
        submissionId: "SUB_HW1_S1",
        expectedTargets: hwTargetsFor(["SUB_HW1_S1"]),
        refreshScores: false,
      })
    );
    const jsonAlreadyDiffScore = await resAlreadyDiffScore.json();
    assert.equal(jsonAlreadyDiffScore.success, false);
    assert.equal(jsonAlreadyDiffScore.data.verifiedCount, 0);
    assert.deepEqual(hwMarksSent, [], "already-graded khác điểm cấm gửi MarkStudentSubmission");
    assert.equal(hwMockSubmissions[0].score, 46, "Điểm chấm tay 46 trên LMS phải được bảo toàn");

    // 2) already-graded with same score (90) but different note -> 0 mutations, live note preserved
    resetHwState();
    seedApprovedHw("SUB_HW1_S1", "STU_01", 90, "<p>Minh Anh làm tốt 90đ.</p>");
    Object.assign(hwMockSubmissions[0], { status: "MARKED", score: 90, note: "<p>Nhận xét thầy sửa tay khác hoàn toàn.</p>" });
    const resAlreadyDiffNote = await hwSaveLmsPost(
      localPost("/api/homework-grader/save-lms", {
        classId: HW_CLASS,
        classCode: HW_CLASS,
        sessionId: `${HW_CLASS}_SESS_01`,
        lessonId: LESSON_HW1,
        lessonKind: "HOMEWORK",
        submissionId: "SUB_HW1_S1",
        expectedTargets: hwTargetsFor(["SUB_HW1_S1"]),
        refreshScores: false,
      })
    );
    assert.equal((await resAlreadyDiffNote.json()).success, false);
    assert.deepEqual(hwMarksSent, [], "already-graded khác note cấm gửi MarkStudentSubmission");

    // 3) already-graded with exact matching score + note -> 0 mutations, promoted VERIFIED
    resetHwState();
    seedApprovedHw("SUB_HW1_S1", "STU_01", 90, "<p>Minh Anh làm tốt 90đ.</p>");
    Object.assign(hwMockSubmissions[0], { status: "MARKED", score: 90, note: "<p>Minh Anh làm tốt 90đ.</p>" });
    const resAlreadyMatch = await hwSaveLmsPost(
      localPost("/api/homework-grader/save-lms", {
        classId: HW_CLASS,
        classCode: HW_CLASS,
        sessionId: `${HW_CLASS}_SESS_01`,
        lessonId: LESSON_HW1,
        lessonKind: "HOMEWORK",
        submissionId: "SUB_HW1_S1",
        expectedTargets: hwTargetsFor(["SUB_HW1_S1"]),
        refreshScores: false,
      })
    );
    const jsonAlreadyMatch = await resAlreadyMatch.json();
    assert.equal(jsonAlreadyMatch.success, true);
    assert.equal(jsonAlreadyMatch.data.verifiedCount, 1);
    assert.deepEqual(hwMarksSent, [], "already-graded khớp sẵn 100% phải VERIFIED với 0 mutation trùng");
    assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "VERIFIED");

    // 4) lost-response: Run 1 commits 90 + returns 502 -> PENDING_VERIFICATION; Run 2 verifies read-only (total 1 mark!)
    resetHwState();
    seedApprovedHw("SUB_HW1_S1", "STU_01", 90, "<p>Minh Anh làm tốt 90đ.</p>");
    hwLostResponseOnce = true;
    const lostRun1 = await (
      await hwSaveLmsPost(
        localPost("/api/homework-grader/save-lms", {
          classId: HW_CLASS,
          classCode: HW_CLASS,
          sessionId: `${HW_CLASS}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          submissionId: "SUB_HW1_S1",
          expectedTargets: hwTargetsFor(["SUB_HW1_S1"]),
          refreshScores: false,
        })
      )
    ).json();
    assert.equal(lostRun1.success, false);
    assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "PENDING_VERIFICATION");
    assert.deepEqual(hwMarksSent, ["SUB_HW1_S1"]);

    const lostRun2 = await (
      await hwSaveLmsPost(
        localPost("/api/homework-grader/save-lms", {
          classId: HW_CLASS,
          classCode: HW_CLASS,
          sessionId: `${HW_CLASS}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          submissionId: "SUB_HW1_S1",
          expectedTargets: hwTargetsFor(["SUB_HW1_S1"]),
          refreshScores: false,
        })
      )
    ).json();
    assert.equal(lostRun2.success, true);
    assert.equal(lostRun2.data.verifiedCount, 1);
    assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "VERIFIED");
    assert.deepEqual(hwMarksSent, ["SUB_HW1_S1"], "lost-response retry cấm gửi mutation lần 2");
    assert.equal(hwMockSubmissions[0].score, 90);

    // 5) manual-after-502: Run 1 commits 90 + returns 502; teacher edits LMS to 46; Run 2 stops with conflict, preserves 46!
    resetHwState();
    seedApprovedHw("SUB_HW1_S1", "STU_01", 90, "<p>Minh Anh làm tốt 90đ.</p>");
    hwLostResponseOnce = true;
    await hwSaveLmsPost(
      localPost("/api/homework-grader/save-lms", {
        classId: HW_CLASS,
        classCode: HW_CLASS,
        sessionId: `${HW_CLASS}_SESS_01`,
        lessonId: LESSON_HW1,
        lessonKind: "HOMEWORK",
        submissionId: "SUB_HW1_S1",
        expectedTargets: hwTargetsFor(["SUB_HW1_S1"]),
        refreshScores: false,
      })
    );
    assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "PENDING_VERIFICATION");
    Object.assign(hwMockSubmissions[0], { score: 46, note: "<p>Thầy vừa chỉnh tay 46đ.</p>" });
    const manualAfter502Run2 = await (
      await hwSaveLmsPost(
        localPost("/api/homework-grader/save-lms", {
          classId: HW_CLASS,
          classCode: HW_CLASS,
          sessionId: `${HW_CLASS}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          submissionId: "SUB_HW1_S1",
          expectedTargets: hwTargetsFor(["SUB_HW1_S1"]),
          refreshScores: false,
        })
      )
    ).json();
    assert.equal(manualAfter502Run2.success, false);
    assert.equal(manualAfter502Run2.data.verifiedCount, 0);
    assert.deepEqual(hwMarksSent, ["SUB_HW1_S1"], "manual-after-502 cấm gửi lại MarkStudentSubmission");
    assert.equal(hwMockSubmissions[0].score, 46, "Điểm 46 thầy sửa tay sau 502 phải được bảo toàn");
    assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "WAITING_APPROVAL");
    assert.equal(browserCalls, 0);
    console.log("  -> PASS [I18].");

    // =========================================================================
    // [SECTION C — I19] Wrong UID, null UID, changed-roster, missing/wrong lessonId, resubmitted
    // =========================================================================
    console.log("\n[I19] Kiểm tra wrong-uid, no-uid, changed-roster, missing-lesson, wrong-lesson...");
    const i19Cases: Array<{ name: string; mutate: () => void }> = [
      { name: "wrong-uid", mutate: () => { hwMockSubmissions[0].studentUid = "UID_02"; } },
      { name: "no-uid", mutate: () => { hwMockSubmissions[0].studentUid = null; } },
      {
        name: "changed-roster",
        mutate: () => {
          hwMockStudents[0].studentUid = "UID_02";
          hwMockStudents[1].studentUid = "UID_01";
        },
      },
      { name: "missing-lesson", mutate: () => { hwMockSubmissions[0].lessonId = null; } },
      { name: "wrong-lesson", mutate: () => { hwMockSubmissions[0].lessonId = LESSON_HW5; } },
      { name: "resubmitted", mutate: () => { hwMockSubmissions[0].submittedCount = 2; } },
    ];
    for (const tc of i19Cases) {
      resetHwState();
      seedApprovedHw("SUB_HW1_S1", "STU_01", 90, "<p>Minh Anh làm tốt 90đ.</p>");
      tc.mutate();
      const json = await (
        await hwSaveLmsPost(
          localPost("/api/homework-grader/save-lms", {
            classId: HW_CLASS,
            classCode: HW_CLASS,
            sessionId: `${HW_CLASS}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            submissionId: "SUB_HW1_S1",
            expectedTargets: hwTargetsFor(["SUB_HW1_S1"]),
            refreshScores: false,
          })
        )
      ).json();
      assert.equal(json.success, false, `I19 ${tc.name} PHẢI thất bại`);
      assert.equal(json.data.verifiedCount, 0, `I19 ${tc.name} verifiedCount PHẢI = 0`);
      assert.deepEqual(hwMarksSent, [], `I19 ${tc.name} PHẢI gửi 0 mutation`);
    }
    assert.equal(browserCalls, 0);
    console.log("  -> PASS [I19].");

    // =========================================================================
    // [SECTION D — I20] Checkpoint 9 RATE criteria + strict envelope (Unit + Real Chromium E2E)
    // =========================================================================
    console.log("\n[I20] Kiểm tra Checkpoint 9 [ĐNL] RATE (request + response) & envelope nghiêm ngặt...");
    const cpClassCode = "VT-CSA04-HB";
    const cpSessionId = `${cpClassCode}_SESS_05`;
    const desiredComp = {
      knowledgeSelfStudy: 5,
      knowledgeInClass: 4,
      skillCommunication: 5,
      skillComputerUse: 4,
      skillProblemSolving: 5,
      skillCreativity: 4,
      skillComputational: 5,
      attitudeHomework: 4,
      attitudeInClass: 5,
    };
    const desiredOrdered = COMPETENCY_AREA_SPECS.map((s) => desiredComp[s.key]);
    const sampleComment = [
      "📊 **Kết quả Checkpoint 1:** Lý thuyết **4.5/5.0** | Thực hành **5.0/5.0** | Điểm năng lực **4.56/5.0**",
      "- **Điểm mạnh của học viên:** Con nắm chắc vòng lặp và hoàn thành tốt bài thực hành.",
      "- **Điểm cần cải thiện:** Chú ý rà soát lại điều kiện biên trước khi nộp.",
      "- **Lời khuyên:** Ba mẹ tiếp tục đồng hành động viên con ở chặng tiếp theo.",
    ].join("\n");
    const sampleHtml = sampleComment
      .split("\n")
      .map((line) => `<p>${line.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")}</p>`)
      .join("");

    const cpCtx = {
      classId: cpClassCode,
      classCode: cpClassCode,
      sessionId: cpSessionId,
      slotNumber: 5,
      studentId: "ST_QA",
      commentText: sampleComment,
      isCheckpointModal: true,
      resolvedLmsClassId: "67a100000000000000000001",
      resolvedLmsSlotId: "67a100000000000000000005",
      resolvedLmsStudentId: "67a1000000000000000000a1",
      resolvedLmsAttendanceId: "67a1000000000000000000b1",
      expectedCompetencyScores: desiredComp,
    };

    // Unit checks on matchesSaveCommentMutationPayload (request RATE + mixed CONTENT)
    const buildReq = (byAreas: any[]) =>
      JSON.stringify({
        operationName: "UpdateSlotComment",
        variables: {
          payload: {
            classId: cpCtx.resolvedLmsClassId,
            slotId: cpCtx.resolvedLmsSlotId,
            sessionNumber: 5,
            studentComment: {
              studentAttendanceId: cpCtx.resolvedLmsAttendanceId,
              studentId: cpCtx.resolvedLmsStudentId,
              content: sampleHtml,
              byAreas,
            },
          },
        },
      });

    const validSyntheticRates = desiredOrdered.map((g, i) => ({
      commentAreaId: `r${i}`,
      type: "RATE",
      grade: g,
    }));
    const validRealMindxRates = COMPETENCY_AREA_SPECS.map((s) => ({
      commentAreaId: s.commentAreaId,
      type: "RATE",
      grade: desiredComp[s.key],
    })).reverse(); // Any order works when real MindX IDs match!

    assert.equal(
      matchesSaveCommentMutationPayload(
        buildReq([...validSyntheticRates, { type: "CONTENT", content: sampleHtml }]),
        cpCtx
      ),
      true,
      "Request khớp đủ 9 RATE (r0..r8) + CONTENT phải PASS"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        buildReq([...validRealMindxRates, { type: "CONTENT", content: sampleHtml }]),
        cpCtx
      ),
      true,
      "Request khớp đủ 9 RATE theo MindX commentAreaId thật (bất kể thứ tự) phải PASS"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        buildReq([
          ...desiredOrdered.map((_, i) => ({ commentAreaId: `r${i}`, type: "RATE", grade: 1 })),
          { type: "CONTENT", content: sampleHtml },
        ]),
        cpCtx
      ),
      false,
      "bad-grade-request (9 RATE sai điểm) PHẢI bị chặn"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        buildReq([...validSyntheticRates.slice(0, 8), { type: "CONTENT", content: sampleHtml }]),
        cpCtx
      ),
      false,
      "Request chỉ có 8/9 RATE PHẢI bị chặn"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        buildReq([
          ...validSyntheticRates,
          { type: "CONTENT", commentAreaId: "c", content: "Văn bản sai." },
          { type: "CONTENT", commentAreaId: "c", content: sampleHtml },
        ]),
        cpCtx
      ),
      false,
      "Request mixed-content PHẢI bị chặn"
    );

    // Lego 7-criteria check
    const legoScores = {
      knowledgeSelfStudy: 5,
      knowledgeInClass: 4,
      skillCommunication: 5,
      skillComputerUse: 4,
      skillProblemSolving: 5,
      skillCreativity: 4,
      skillComputational: 5,
      attitudeHomework: 4,
      attitudeInClass: 5,
    };
    const legoCtx = {
      ...cpCtx,
      classId: "VT-ROB-LEGO01",
      classCode: "VT-ROB-LEGO01",
      sessionId: "VT-ROB-LEGO01_SESS_05",
      expectedCompetencyScores: legoScores,
    };
    const validLegoRates = LEGO_COMPETENCY_AREA_SPECS.map((s) => ({
      commentAreaId: s.commentAreaId,
      type: "RATE",
      grade: legoScores[s.key],
    }));
    assert.equal(
      validateSaveCommentApiResponseBody(
        {
          data: {
            classes: {
              updateSlotComment: {
                id: legoCtx.resolvedLmsClassId,
                name: legoCtx.classCode,
                slots: [
                  {
                    _id: legoCtx.resolvedLmsSlotId,
                    index: 4,
                    studentAttendance: [
                      {
                        _id: legoCtx.resolvedLmsAttendanceId,
                        comment: sampleHtml,
                        student: { id: legoCtx.resolvedLmsStudentId },
                        commentByAreas: [...validLegoRates, { type: "CONTENT", content: sampleHtml }],
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
        legoCtx
      ).valid,
      true,
      "Lego 7-criteria RATE khớp đủ phải PASS"
    );

    // Unit check: swapped RATE IDs between request & response MUST fail
    const reqRateMap = Object.fromEntries(desiredOrdered.map((g, i) => [`r${i}`, g]));
    const swappedRates = [...validSyntheticRates];
    swappedRates[0] = { commentAreaId: "r1", type: "RATE", grade: desiredOrdered[0] };
    swappedRates[1] = { commentAreaId: "r0", type: "RATE", grade: desiredOrdered[1] };
    assert.equal(
      validateSaveCommentApiResponseBody(
        {
          data: {
            classes: {
              updateSlotComment: {
                id: cpCtx.resolvedLmsClassId,
                name: cpClassCode,
                slots: [
                  {
                    _id: cpCtx.resolvedLmsSlotId,
                    index: 4,
                    studentAttendance: [
                      {
                        _id: cpCtx.resolvedLmsAttendanceId,
                        comment: sampleHtml,
                        student: { id: cpCtx.resolvedLmsStudentId },
                        commentByAreas: [...swappedRates, { type: "CONTENT", content: sampleHtml }],
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
        { ...cpCtx, expectedRateByAreaId: reqRateMap }
      ).valid,
      false,
      "Response tráo đổi mã tiêu chí RATE r0 <-> r1 PHẢI bị chặn"
    );

    // Real Chromium Playwright E2E across all 12 Checkpoint modes
    process.env.MINDX_LMS_API_WRITE = "false";
    classSessionRepo.upsert({
      classId: cpClassCode,
      className: cpClassCode,
      sessionId: cpSessionId,
      sessionNumber: 5,
      date: "22/11/2026",
      topic: "Checkpoint 1",
    });
    studentRepo.upsert({
      studentId: "ST_QA",
      classId: cpClassCode,
      fullName: "Nguyễn Quang Anh",
      isActive: 1,
    });

    browser = await chromium.launch({ headless: true });
    type CpMode =
      | "matching-rates"
      | "wrong-comment"
      | "wrong-rates"
      | "null-comment"
      | "malformed-feedback"
      | "no-attendance"
      | "no-slot"
      | "mixed-content"
      | "class-id-only"
      | "one-unknown"
      | "other-field"
      | "bad-grade-request";

    const runCpCase = async (mode: CpMode) => {
      sessionFeedbackRepo.upsert({
        classId: cpClassCode,
        sessionId: cpSessionId,
        studentId: "ST_QA",
        attendanceStatus: "PRESENT",
        finalText: sampleComment,
        contentHash: sha256(sampleComment),
        status: "APPROVED",
        checkpointDataJson: JSON.stringify({
          cpStage: 1,
          isRobotics: false,
          theoryScore: 4.5,
          practiceScore: 5.0,
          competencyScores: desiredComp,
          competencyAverage: calculateCompetencyAveragePure(desiredComp),
        }),
      });

      const context = await browser.newContext();
      const page = await context.newPage();
      const origWait = page.waitForResponse.bind(page);
      (page as any).waitForResponse = (pred: any, opts?: any) => {
        const nextOpts =
          opts && typeof opts.timeout === "number" && opts.timeout >= 10000
            ? { ...opts, timeout: 600 }
            : opts;
        return origWait(pred, nextOpts);
      };
      (page as any).screenshot = async () => Buffer.alloc(0);

      await page.route("https://lms.mindx.edu.vn/**", async (route: any) => {
        await route.fulfill({ status: 200, contentType: "text/html", body: "<html><body></body></html>" });
      });
      await page.route("https://lms-api.mindx.edu.vn/**", async (route: any) => {
        if (route.request().method() === "OPTIONS") {
          await route.fulfill({
            status: 204,
            headers: {
              "Access-Control-Allow-Origin": "*",
              "Access-Control-Allow-Methods": "POST, OPTIONS",
              "Access-Control-Allow-Headers": "Content-Type, Authorization",
            },
          });
          return;
        }
        const parsed = JSON.parse(route.request().postData() || "{}");
        const op = String(parsed?.operationName || "");
        if (op === "GetClassById") {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: { "Access-Control-Allow-Origin": "*" },
            body: JSON.stringify({
              data: {
                classesById: {
                  id: cpCtx.resolvedLmsClassId,
                  name: cpClassCode,
                  students: [{ student: { id: cpCtx.resolvedLmsStudentId, fullName: "Nguyễn Quang Anh" } }],
                  slots: [
                    {
                      _id: cpCtx.resolvedLmsSlotId,
                      index: 4,
                      studentAttendance: [
                        {
                          _id: cpCtx.resolvedLmsAttendanceId,
                          student: { id: cpCtx.resolvedLmsStudentId, fullName: "Nguyễn Quang Anh" },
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

        const att: any = {
          _id: cpCtx.resolvedLmsAttendanceId,
          comment: sampleHtml,
          student: { id: cpCtx.resolvedLmsStudentId },
          commentByAreas: [
            ...desiredOrdered.map((g, i) => ({
              type: "RATE",
              commentAreaId: `r${i}`,
              grade: mode === "wrong-rates" ? 1 : g,
            })),
            { type: "CONTENT", content: sampleHtml },
          ],
        };
        const slot: any = {
          _id: cpCtx.resolvedLmsSlotId,
          index: 4,
          studentAttendance: [att],
        };
        const result: any = {
          id: cpCtx.resolvedLmsClassId,
          name: cpClassCode,
          slots: [slot],
        };
        if (mode === "wrong-comment") att.comment = "Văn bản sai.";
        if (mode === "null-comment") {
          att.comment = null;
          att.commentByAreas = [{ type: "CONTENT", content: null }];
        }
        if (mode === "malformed-feedback") {
          att.comment = null;
          att.commentByAreas = [];
        }
        if (mode === "no-attendance") slot.studentAttendance = null;
        if (mode === "no-slot") result.slots = null;
        if (mode === "mixed-content") {
          att.commentByAreas = [
            { type: "CONTENT", commentAreaId: "c", content: "Văn bản sai." },
            { type: "CONTENT", commentAreaId: "c", content: sampleHtml },
          ];
        }
        if (mode === "one-unknown") slot.studentAttendance = [{ comment: sampleHtml }];
        if (mode === "bad-grade-request") {
          att.commentByAreas = [{ type: "CONTENT", content: sampleHtml }];
        }
        if (mode === "class-id-only") {
          delete result.slots;
          delete result.name;
          result.id = "67a100000000000000000099";
        }
        const responseBody =
          mode === "other-field"
            ? { data: { serverTime: "2026-12-15" } }
            : { data: { classes: { updateSlotComment: result } } };
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          headers: { "Access-Control-Allow-Origin": "*" },
          body: JSON.stringify(responseBody),
        });
      });

      const dnlBlocksHtml = COMPETENCY_AREA_SPECS.map(
        (spec, idx) => `
          <div class="dnl-row" data-idx="${idx}">
            <p>${spec.labelVi}</p>
            <div class="radios">
              ${[1, 2, 3, 4, 5]
                .map((v) => `<label><span>${v}</span><input type="radio" name="dnl_${idx}" value="${v}" /></label>`)
                .join("")}
            </div>
            <textarea class="dnl-note"></textarea>
          </div>
        `
      ).join("");

      await page.goto("https://lms.mindx.edu.vn/admin/classes");
      await page.setContent(`
        <html><body>
          <div aria-labelledby="class-detail" class="MuiDrawer-paperAnchorRight">
            <div id="class-comments-slot-carousel-4" class="slot-item active"><div class="info-container">#5</div></div>
            <div class="comment-list-table">
              <table><tbody>
                <tr data-student-id="ST_QA">
                  <td>Nguyễn Quang Anh</td>
                  <td><button type="button" class="open-btn" data-stu="ST_QA">Nhận xét học sinh</button></td>
                </tr>
              </tbody></table>
            </div>
          </div>
          <div id="modal-root"></div>
        </body></html>
      `);

      await page.addScriptTag({
        content: `
          (function() {
            var dnlBlocksHtml = ${JSON.stringify(dnlBlocksHtml)};
            var mapped = ${JSON.stringify(cpCtx)};
            var mode = ${JSON.stringify(mode)};
            window.savedHtml = "";
            window.savedRadioVals = [];
            window.ltTouches = 0;

            document.addEventListener("keydown", function(e) {
              if (e.key === "Escape") document.getElementById("modal-root").innerHTML = "";
            });

            function buildEditDialog(initialHtml, initialRadios) {
              var modalRoot = document.getElementById("modal-root");
              modalRoot.innerHTML =
                '<div role="dialog">' +
                '<input type="number" id="lt-num" value="4.5" />' +
                '<input type="number" id="th-num" value="5.0" />' +
                dnlBlocksHtml +
                '<div class="ql-editor" contenteditable="true" id="cp-editor">' + initialHtml + '</div>' +
                '<button type="button" id="cp-save">Save</button>' +
                '</div>';
              document.getElementById("lt-num").addEventListener("input", function() { window.ltTouches++; });
              document.getElementById("th-num").addEventListener("input", function() { window.ltTouches++; });
              if (initialRadios.length === 9) {
                for (var idx = 0; idx < 9; idx++) {
                  var r = modalRoot.querySelector('input[name="dnl_' + idx + '"][value="' + initialRadios[idx] + '"]');
                  if (r) r.checked = true;
                }
              }
              document.getElementById("cp-save").onclick = async function() {
                var html = document.getElementById("cp-editor").innerHTML;
                var vals = [];
                for (var i = 0; i < 9; i++) {
                  var checked = modalRoot.querySelector('input[name="dnl_' + i + '"]:checked');
                  vals.push(checked ? Number(checked.value) : 0);
                }
                window.savedHtml = html;
                window.savedRadioVals = vals;
                modalRoot.innerHTML = "";
                await fetch("https://lms-api.mindx.edu.vn/graphql", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    operationName: "UpdateSlotComment",
                    variables: {
                      payload: {
                        classId: mapped.resolvedLmsClassId,
                        slotId: mapped.resolvedLmsSlotId,
                        sessionNumber: 5,
                        studentComment: {
                          studentAttendanceId: mapped.resolvedLmsAttendanceId,
                          studentId: mapped.resolvedLmsStudentId,
                          content: html,
                          byAreas: vals
                            .map(function(v, idx) {
                              return { commentAreaId: "r" + idx, type: "RATE", grade: mode === "bad-grade-request" ? 1 : v };
                            })
                            .concat([{ type: "CONTENT", content: html }]),
                        },
                      },
                    },
                  }),
                });
              };
            }

            document.querySelectorAll(".open-btn").forEach(function(btn) {
              btn.addEventListener("click", function() {
                if (window.savedHtml) buildEditDialog(window.savedHtml, window.savedRadioVals);
                else buildEditDialog("", []);
              });
            });
          })();
        `,
      });

      bm.getPage = async () => page;
      authService.ensureAuthenticated = async () => {};
      LmsHelpers.openClassDrawer = async (p: any) => {
        await p.evaluate(async () => {
          await fetch("https://lms-api.mindx.edu.vn/graphql", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ operationName: "GetClassById", variables: { id: "67a100000000000000000001" } }),
          });
        });
      };
      LmsHelpers.switchDrawerTab = async () => {};
      LmsHelpers.ensureCleanDialogAndToast = async () => {};
      LmsHelpers.ensureCommentsSlotReady = async () => ({
        drawer: page.locator('[aria-labelledby="class-detail"]').first(),
        slotItem: page.locator("#class-comments-slot-carousel-4").first(),
        isSlotActive: true,
      });

      const res = await CommentSaver.saveComments({
        classId: cpClassCode,
        classCode: cpClassCode,
        sessionId: cpSessionId,
        studentId: "ST_QA",
        forcePlaywright: true,
      });
      const ltTouches = await page.evaluate(() => (window as any).ltTouches);
      const dbRow = sessionFeedbackRepo.findOne(cpClassCode, cpSessionId, "ST_QA");
      await context.close();
      return { res, ltTouches, dbRow };
    };

    const okOut = await runCpCase("matching-rates");
    assert.equal(okOut.res.verifiedCount, 1, "matching-rates PHẢI VERIFIED");
    assert.equal(okOut.dbRow?.status, "VERIFIED");
    assert.equal(okOut.ltTouches, 0);

    for (const badMode of [
      "wrong-comment",
      "wrong-rates",
      "null-comment",
      "malformed-feedback",
      "no-attendance",
      "no-slot",
      "mixed-content",
      "class-id-only",
      "one-unknown",
      "other-field",
      "bad-grade-request",
    ] as const) {
      const out = await runCpCase(badMode);
      assert.equal(out.res.verifiedCount, 0, `${badMode}: verifiedCount PHẢI = 0`);
      assert.equal(out.dbRow?.status, "FAILED", `${badMode}: SQLite PHẢI = FAILED`);
      assert.equal(out.ltTouches, 0, `${badMode}: tuyệt đối 0 chạm LT/TH`);
    }
    console.log("  -> PASS [I20] (unit matrix + 12/12 Chromium E2E cases, 0 LT/TH touches).");
    console.log("\n=== ✅ TẤT CẢ KIỂM THỬ HỒI QUY v3.9.36 I17/I18/I19/I20 ĐỀU ĐẠT 100%! ===");
  } finally {
    bm.getPage = origGetPage;
    authService.ensureAuthenticated = origEnsureAuth;
    LmsHelpers.openClassDrawer = origOpenDrawer;
    LmsHelpers.switchDrawerTab = origSwitchTab;
    LmsHelpers.ensureCleanDialogAndToast = origEnsureClean;
    LmsHelpers.ensureCommentsSlotReady = origEnsureSlotReady;
    if (browser) await browser.close().catch(() => {});
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    try {
      closeDb();
    } catch {}
    fs.rmSync(isolatedTmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("❌ FAIL test-audit-v3936-hw-comments:", err);
  process.exit(1);
});
