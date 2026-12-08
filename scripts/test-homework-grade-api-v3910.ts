/**
 * MINDX AUTOMATION BOT - v3.9.10 DIRECT LMS HOMEWORK GRADING API TEST SUITE
 * Strictly isolated in os.tmpdir() with local mock GraphQL server (0 live LMS/data mutation).
 *
 * Covers [GAPI-01..10]:
 * - [GAPI-01] Pure helpers (XSS-safe Quill HTML rendering, bare '<', ANSI strip, note match)
 * - [GAPI-02] Happy path MarkStudentSubmission (BTVN + Checkpoint, string score, markedBy, 2-layer Read-after-Write, 0 browser)
 * - [GAPI-03] Happy path RequestRedoSubmission (RequestRedoSubmissionCommand!, update note on existing REDO)
 * - [GAPI-04] Live REDO-lock parity (batch skips cleanly with skippedRedoLockedCount; single-item fails closed with 0 mutation & 0 fallback)
 * - [GAPI-05] Strict security/integrity guards (Robotics, class mismatch, cross-column otherColSubIds, Checkpoint REDO local & live,
 *             non-integer/out-of-range score, PARSE_ERROR vs MANUAL_PARSE_ERROR_GRADE, inactive student, empty note, duplicate names!)
 * - [GAPI-06] 3-point SQLite CAS Hash Drift (pre-mutation, post-save, post-readback) & in-flight DRAFT protection
 * - [GAPI-07] Independent Layer 2 Read-after-Write fail-closed (wrong score/status/note/lessonId/studentUid/missing id -> FAILED, 0 fallback)
 * - [GAPI-08] Surgical Playwright fallback boundary (pre-flight 503 & first-item schema error -> fallback; post-send 500 -> NO fallback)
 * - [GAPI-09] Queue Stop mid-batch + Bearer secret redaction in errors & job_logs
 * - [GAPI-10] Env/option switches (MINDX_LMS_API_WRITE=false, forcePlaywright=true, MINDX_LMS_API_READ=false)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-gapi-v3910-"));
const tmpConfigDir = path.join(tmpRoot, "config");
fs.mkdirSync(tmpConfigDir, { recursive: true });

process.env.MINDX_DB_PATH = path.join(tmpRoot, "test_gapi_v3910.db");
process.env.MINDX_CONFIG_DIR = tmpConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tmpRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tmpRoot, "lms_class_ids.json");
process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;

interface MockSubmissionState {
  id: string;
  studentUid: string;
  studentOriginalId?: string;
  classId: string;
  lessonId: string;
  status: string;
  type: string;
  category: string;
  score: number | null;
  note: string;
  markedBy?: string;
  markedAt?: string;
  submittedCount: number;
}

interface CapturedGqlCall {
  operationName: string;
  query: string;
  variables: any;
  authorization: string;
}

async function main() {
  console.log("=== [v3.9.10] STARTING DIRECT LMS HOMEWORK GRADING API TEST SUITE ===");

  const {
    closeDb,
    computeHomeworkContentHash,
    getDb,
    homeworkSubmissionRepo,
    jobLogRepo,
    scoreMatrixRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const {
    doesNormalizedNoteMatch,
    renderSafeFeedbackHtmlForLms,
    stripAnsiCodes,
  } = await import("../src/lib/lms/lms-homework-grade-helpers");
  const { HomeworkGradeWorker } = await import("../src/lib/playwright/grade-worker");
  const { BrowserManager } = await import("../src/lib/playwright/browser-manager");

  // ---------------------------------------------------------------------------
  // [GAPI-01] Pure helpers (XSS-safe Quill HTML, bare '<', ANSI strip, note match)
  // ---------------------------------------------------------------------------
  console.log("\n[GAPI-01] Testing pure note helpers & XSS sanitization...");
  {
    const xssInput =
      `<p>Thầy khen <strong>Minh Anh</strong> dùng <code>if a < b && c > 0</code> rất tốt!</p>` +
      `<script>alert("xss")</script>` +
      `<img src="a>b" onerror="alert(1)" />` +
      `<p><em>Cần xem lại</em> dòng <code>x = "hi"</code> &amp; lưu ý.</p>`;
    const rendered = renderSafeFeedbackHtmlForLms(xssInput);
    assert.ok(!rendered.html.includes("<script"), "Must strip <script> blocks");
    assert.ok(!rendered.html.includes("alert("), "Must strip script body text");
    assert.ok(!rendered.html.includes("<img"), "Must strip <img> tags");
    assert.ok(!rendered.html.includes("onerror"), "Must strip event handler attributes");
    assert.ok(rendered.html.includes("<strong>Minh Anh</strong>"), "Must preserve <strong>");
    assert.ok(rendered.html.includes("<code>if a &lt; b &amp;&amp; c &gt; 0</code>"), "Must escape <, >, & inside <code>");
    assert.ok(rendered.html.includes("<em>Cần xem lại</em>"), "Must preserve <em>");
    assert.equal(
      doesNormalizedNoteMatch({
        actualRaw: rendered.html,
        expectedHtml: rendered.html,
        expectedPlainLines: rendered.plainLines,
        actualIsPlainEditorText: false,
      }),
      true,
      "Rendered HTML must match itself via doesNormalizedNoteMatch"
    );
    assert.equal(stripAnsiCodes("\x1b[31mLỗi\x1b[0m \x1b[2mnhỏ\x1b[22m"), "Lỗi nhỏ");
    assert.equal(renderSafeFeedbackHtmlForLms("   <script>evil()</script>   ").html, "");
  }
  console.log("  -> [GAPI-01] PASS");

  // Shared mock GraphQL server
  const CLASS_ID = "VT-C4K-GAPI10";
  const LMS_CLASS_ID = "67a1b2c3d4e5f60718293a4b";
  const LESSON_HW1 = "LESSON_HW_01";
  const LESSON_HW5 = "LESSON_HW_05";
  const LESSON_CP1 = "LESSON_CP_01";
  const MOCK_TOKEN = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.SECRET_MOCK_TOKEN_DO_NOT_LEAK_XYZ";
  const MOCK_TEACHER_OID = "65f0112233445566778899aa";

  let mockLessons: any[] = [];
  let mockStudents: any[] = [];
  let mockSubmissions: MockSubmissionState[] = [];
  let capturedCalls: CapturedGqlCall[] = [];
  let serverBehavior: {
    preflightHttpStatus?: number;
    mutationSchemaError?: string;
    mutationHttpStatus?: number;
    mutateReadbackTamper?: (sub: MockSubmissionState) => Partial<MockSubmissionState> | null;
    dropSubOnReadback?: boolean;
    onAfterMutationBeforeReadback?: (opName: string, subId: string) => void;
    onAfterReadbackBeforeVerify?: (subId: string) => void;
    onMutationCallCount?: number;
  } = {};

  const resetMockServer = () => {
    capturedCalls = [];
    serverBehavior = {};
    mockLessons = [
      { id: LESSON_HW1, name: "Homework 1 - Cơ bản", type: "REVIEW_AND_PRACTICE", isActive: true, displayOrder: 1 },
      { id: LESSON_HW5, name: "Homework 5 - Ôn tập", type: "REVIEW_AND_PRACTICE", isActive: true, displayOrder: 5 },
      { id: LESSON_CP1, name: "Bài kiểm tra định kỳ lần 1 - CP1", type: "CHECKPOINT", isActive: true, displayOrder: 6 },
    ];
    mockStudents = [
      { id: "STU_01", studentUid: "UID_01", displayName: "Nguyễn Minh Anh" },
      { id: "STU_02", studentUid: "UID_02", displayName: "Nguyễn Minh Anh" }, // Duplicate name!
      { id: "STU_03", studentUid: "UID_03", displayName: "Trần Gia Bảo" },
      { id: "STU_04", studentUid: "UID_04", displayName: "Lê Hoàng Nam" },
      { id: "STU_INACTIVE", studentUid: "UID_INACTIVE", displayName: "Phạm Quốc Đạt" },
    ];
    mockSubmissions = [
      {
        id: "SUB_HW1_S1",
        studentUid: "UID_01",
        classId: LMS_CLASS_ID,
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
        classId: LMS_CLASS_ID,
        lessonId: LESSON_HW1,
        status: "RE_SUBMITTED",
        type: "UPLOAD_FILE",
        category: "PRACTICE_TASK1",
        score: null,
        note: "",
        submittedCount: 2,
      },
      {
        id: "SUB_HW1_S3_REDO_LOCKED",
        studentUid: "UID_03",
        classId: LMS_CLASS_ID,
        lessonId: LESSON_HW1,
        status: "REDO",
        type: "UPLOAD_FILE",
        category: "PRACTICE_TASK1",
        score: null,
        note: "<p>Ghi chú cũ</p>",
        submittedCount: 1,
      },
      {
        id: "SUB_HW1_S4_NOT_SUB",
        studentUid: "UID_04",
        classId: LMS_CLASS_ID,
        lessonId: LESSON_HW1,
        status: "NOT_SUBMITTED",
        type: "UPLOAD_FILE",
        category: "PRACTICE_TASK1",
        score: null,
        note: "",
        submittedCount: 0,
      },
      {
        id: "SUB_HW5_S1",
        studentUid: "UID_01",
        classId: LMS_CLASS_ID,
        lessonId: LESSON_HW5,
        status: "SUBMITTED",
        type: "UPLOAD_FILE",
        category: "PRACTICE_TASK1",
        score: null,
        note: "",
        submittedCount: 1,
      },
      {
        id: "SUB_CP1_S1",
        studentUid: "UID_01",
        classId: LMS_CLASS_ID,
        lessonId: LESSON_CP1,
        status: "SUBMITTED",
        type: "UPLOAD_FILE",
        category: "PRACTICE_TASK1",
        score: null,
        note: "",
        submittedCount: 1,
      },
      {
        id: "SUB_CP1_S2",
        studentUid: "UID_02",
        classId: LMS_CLASS_ID,
        lessonId: LESSON_CP1,
        status: "SUBMITTED",
        type: "UPLOAD_FILE",
        category: "PRACTICE_TASK1",
        score: null,
        note: "",
        submittedCount: 1,
      },
      {
        id: "SUB_HW1_INACTIVE",
        studentUid: "UID_INACTIVE",
        classId: LMS_CLASS_ID,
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

  let findSubCallsAfterMutation = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(raw || "{}");
      const opName = String(parsed.operationName || "");
      const query = String(parsed.query || "");
      const variables = parsed.variables || {};
      const auth = String(req.headers.authorization || "");
      capturedCalls.push({ operationName: opName, query, variables, authorization: auth });

      if (opName === "FindStudentSubmissionByClass" || opName === "FindStudentSubmissionByClassLegacy") {
        if (serverBehavior.preflightHttpStatus && findSubCallsAfterMutation === 0) {
          res.writeHead(serverBehavior.preflightHttpStatus, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ errors: [{ message: `Upstream error with token ${auth}` }] }));
          return;
        }
        const subsOut = mockSubmissions
          .filter((s) => !(serverBehavior.dropSubOnReadback && findSubCallsAfterMutation > 0 && s.id === "SUB_HW1_S1"))
          .map((s) => {
            if (findSubCallsAfterMutation > 0 && serverBehavior.mutateReadbackTamper) {
              const patch = serverBehavior.mutateReadbackTamper(s);
              if (patch) return { ...s, ...patch };
            }
            return { ...s };
          });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              findStudentSubmissionByClass: {
                lessons: mockLessons,
                students: mockStudents,
                submissions: subsOut,
              },
            },
          })
        );
        if (findSubCallsAfterMutation > 0 && serverBehavior.onAfterReadbackBeforeVerify) {
          const lastMut = [...capturedCalls]
            .reverse()
            .find((c) => c.operationName === "MarkStudentSubmission" || c.operationName === "RequestRedoSubmission");
          if (lastMut?.variables?.payload?.id) {
            serverBehavior.onAfterReadbackBeforeVerify(String(lastMut.variables.payload.id));
          }
        }
        return;
      }

      if (opName === "MarkStudentSubmission") {
        if (serverBehavior.mutationSchemaError) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ errors: [{ message: serverBehavior.mutationSchemaError }] }));
          return;
        }
        if (serverBehavior.mutationHttpStatus) {
          res.writeHead(serverBehavior.mutationHttpStatus, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ errors: [{ message: `Internal error ${auth}` }] }));
          return;
        }
        const p = variables.payload || {};
        // Enforce real MindX LMS GraphQL contract: score MUST be String!
        if (typeof p.score !== "string") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ errors: [{ message: `Variable "$payload.score" got invalid value ${JSON.stringify(p.score)}; String cannot represent a non string value` }] }));
          return;
        }
        const target = mockSubmissions.find((s) => s.id === p.id);
        if (!target) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ errors: [{ message: "Submission not found" }] }));
          return;
        }
        target.status = "MARKED";
        target.score = Number.parseInt(p.score, 10);
        target.note = String(p.note || "");
        target.markedBy = p.markedBy ? String(p.markedBy) : target.markedBy;
        target.markedAt = "2026-12-08T15:00:00.000Z";
        findSubCallsAfterMutation++;
        if (serverBehavior.onAfterMutationBeforeReadback) {
          serverBehavior.onAfterMutationBeforeReadback(opName, target.id);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              studentHomework: {
                markStudentSubmission: { ...target },
              },
            },
          })
        );
        return;
      }

      if (opName === "RequestRedoSubmission") {
        // Enforce real MindX LMS GraphQL contract: RequestRedoSubmissionCommand!
        if (!query.includes("RequestRedoSubmissionCommand!")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ errors: [{ message: 'Unknown type "RequestRedoCommand"' }] }));
          return;
        }
        const p = variables.payload || {};
        const target = mockSubmissions.find((s) => s.id === p.id);
        if (!target) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ errors: [{ message: "Submission not found" }] }));
          return;
        }
        target.status = "REDO";
        target.note = String(p.note || "");
        target.markedAt = "2026-12-08T15:00:00.000Z";
        findSubCallsAfterMutation++;
        if (serverBehavior.onAfterMutationBeforeReadback) {
          serverBehavior.onAfterMutationBeforeReadback(opName, target.id);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              studentHomework: {
                requestRedoSubmission: { ...target },
              },
            },
          })
        );
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ errors: [{ message: `Unhandled op ${opName}` }] }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as any).port;
  const mockGraphqlUrl = `http://127.0.0.1:${port}/graphql`;

  // Spy on BrowserManager.getPage to guarantee ZERO browser launches in pure API tests
  const bm = BrowserManager.getInstance();
  const origGetPage = bm.getPage.bind(bm);
  let browserGetPageCalls = 0;
  let browserGetPageThrowMsg = "PLAYWRIGHT_FALLBACK_TRIGGERED";
  (bm as any).getPage = async () => {
    browserGetPageCalls++;
    throw new Error(browserGetPageThrowMsg);
  };

  // Seed SQLite students & score matrix
  const seedBaseDb = () => {
    studentRepo.upsert({ studentId: "STU_01", classId: CLASS_ID, fullName: "Nguyễn Minh Anh", isActive: 1 });
    studentRepo.upsert({ studentId: "STU_02", classId: CLASS_ID, fullName: "Nguyễn Minh Anh", isActive: 1 });
    studentRepo.upsert({ studentId: "STU_03", classId: CLASS_ID, fullName: "Trần Gia Bảo", isActive: 1 });
    studentRepo.upsert({ studentId: "STU_04", classId: CLASS_ID, fullName: "Lê Hoàng Nam", isActive: 1 });
    studentRepo.upsert({ studentId: "STU_INACTIVE", classId: CLASS_ID, fullName: "Phạm Quốc Đạt", isActive: 0 });

    const mkCell = (columnId: string, submissionId?: string, status = "SUBMITTED_UNGRADED") => ({
      columnId,
      maxScore: 100,
      score: null,
      status,
      ...(submissionId ? { submissionId } : {}),
    });

    scoreMatrixRepo.save(CLASS_ID, {
      success: true,
      classId: CLASS_ID,
      classCode: CLASS_ID,
      lmsClassId: LMS_CLASS_ID,
      scrapedAt: "2026-12-08T10:00:00.000Z",
      columns: [
        { columnId: LESSON_HW1, lessonId: LESSON_HW1, title: "Homework 1 - Cơ bản", sessionNumber: 1, colIndex: 0, lessonType: "REVIEW_AND_PRACTICE" },
        { columnId: LESSON_HW5, lessonId: LESSON_HW5, title: "Homework 5 - Ôn tập", sessionNumber: 5, colIndex: 1, lessonType: "REVIEW_AND_PRACTICE" },
        { columnId: LESSON_CP1, lessonId: LESSON_CP1, title: "Bài kiểm tra định kỳ lần 1 - CP1", sessionNumber: 5, colIndex: 2, lessonType: "CHECKPOINT" },
      ],
      rows: [
        {
          studentId: "STU_01",
          studentUid: "UID_01",
          fullName: "Nguyễn Minh Anh",
          isActive: true,
          cells: {
            [LESSON_HW1]: mkCell(LESSON_HW1, "SUB_HW1_S1", "SUBMITTED_UNGRADED"),
            [LESSON_HW5]: mkCell(LESSON_HW5, "SUB_HW5_S1", "SUBMITTED_UNGRADED"),
            [LESSON_CP1]: mkCell(LESSON_CP1, "SUB_CP1_S1", "SUBMITTED_UNGRADED"),
          },
        },
        {
          studentId: "STU_02",
          studentUid: "UID_02",
          fullName: "Nguyễn Minh Anh",
          isActive: true,
          cells: {
            [LESSON_HW1]: mkCell(LESSON_HW1, "SUB_HW1_S2", "SUBMITTED_UNGRADED"),
            [LESSON_HW5]: mkCell(LESSON_HW5, undefined, "NOT_SUBMITTED"),
            [LESSON_CP1]: mkCell(LESSON_CP1, "SUB_CP1_S2", "SUBMITTED_UNGRADED"),
          },
        },
        {
          studentId: "STU_03",
          studentUid: "UID_03",
          fullName: "Trần Gia Bảo",
          isActive: true,
          cells: {
            // Cached as SUBMITTED_UNGRADED intentionally to test LIVE REDO-lock detection!
            [LESSON_HW1]: mkCell(LESSON_HW1, "SUB_HW1_S3_REDO_LOCKED", "SUBMITTED_UNGRADED"),
            [LESSON_HW5]: mkCell(LESSON_HW5, undefined, "NOT_SUBMITTED"),
            [LESSON_CP1]: mkCell(LESSON_CP1, undefined, "NOT_SUBMITTED"),
          },
        },
        {
          studentId: "STU_04",
          studentUid: "UID_04",
          fullName: "Lê Hoàng Nam",
          isActive: true,
          cells: {
            [LESSON_HW1]: mkCell(LESSON_HW1, "SUB_HW1_S4_NOT_SUB", "NOT_SUBMITTED"),
            [LESSON_HW5]: mkCell(LESSON_HW5, undefined, "NOT_SUBMITTED"),
            [LESSON_CP1]: mkCell(LESSON_CP1, undefined, "NOT_SUBMITTED"),
          },
        },
        {
          studentId: "STU_INACTIVE",
          studentUid: "UID_INACTIVE",
          fullName: "Phạm Quốc Đạt",
          isActive: false,
          cells: {
            [LESSON_HW1]: mkCell(LESSON_HW1, "SUB_HW1_INACTIVE", "SUBMITTED_UNGRADED"),
            [LESSON_HW5]: mkCell(LESSON_HW5, undefined, "NOT_SUBMITTED"),
            [LESSON_CP1]: mkCell(LESSON_CP1, undefined, "NOT_SUBMITTED"),
          },
        },
      ],
    });
  };

  const seedApprovedSub = (params: {
    submissionId: string;
    studentId: string;
    sessionId: string;
    score: number;
    feedbackHtml: string;
    decision?: "GRADE" | "REDO";
    parseStatus?: "PARSED" | "PARSE_ERROR";
    criteriaGrades?: any[];
    status?: "APPROVED" | "FAILED" | "PENDING" | "WAITING_APPROVAL";
    overrideHash?: string | undefined;
  }) => {
    const decision = params.decision || "GRADE";
    const criteria = params.criteriaGrades ?? [
      { criterionId: "CRIT_1", earnedPoints: params.score, maxPoints: 100, comment: "OK" },
    ];
    const recBase: any = {
      submissionId: params.submissionId,
      classId: CLASS_ID,
      sessionId: params.sessionId,
      studentId: params.studentId,
      fileName: "main.py",
      fileHash: `fh_${params.submissionId}`,
      parseStatus: params.parseStatus || "PARSED",
      criteriaGradesJson: JSON.stringify(criteria),
      calculatedScore: params.score,
      teacherOverrideScore: params.score,
      feedbackHtml: params.feedbackHtml,
      decision,
      status: params.status || "APPROVED",
      verifiedAt: null,
      errorMessage: null,
    };
    const hash =
      params.overrideHash !== undefined
        ? params.overrideHash
        : computeHomeworkContentHash({
            submissionId: recBase.submissionId,
            classId: recBase.classId,
            sessionId: recBase.sessionId,
            studentId: recBase.studentId,
            fileHash: recBase.fileHash,
            calculatedScore: recBase.calculatedScore,
            teacherOverrideScore: recBase.teacherOverrideScore,
            criteriaGradesJson: recBase.criteriaGradesJson,
            feedbackHtml: recBase.feedbackHtml,
            decision: recBase.decision,
          });
    homeworkSubmissionRepo.upsert({ ...recBase, contentHash: hash });
    return hash;
  };

  try {
    seedBaseDb();

    // -------------------------------------------------------------------------
    // [GAPI-02] Happy path MarkStudentSubmission (BTVN + Checkpoint, duplicate names!)
    // -------------------------------------------------------------------------
    console.log("\n[GAPI-02] Testing happy path MarkStudentSubmission (BTVN + Checkpoint + duplicate names)...");
    resetMockServer();
    findSubCallsAfterMutation = 0;
    browserGetPageCalls = 0;

    seedApprovedSub({
      submissionId: "SUB_HW1_S1",
      studentId: "STU_01",
      sessionId: `${CLASS_ID}_SESS_01`,
      score: 90,
      feedbackHtml: "<p>Thầy khen <strong>Minh Anh</strong> viết hàm <code>calc()</code> gọn và đúng!</p>",
    });
    seedApprovedSub({
      submissionId: "SUB_HW1_S2",
      studentId: "STU_02",
      sessionId: `${CLASS_ID}_SESS_01`,
      score: 85,
      feedbackHtml: "<p>Minh Anh nộp lại tốt lắm, con nhớ xử lý thêm điều kiện <code>x &lt; 0</code> nhé.</p>",
    });

    const resG2 = await HomeworkGradeWorker.saveApprovedGrades({
      classId: CLASS_ID,
      classCode: CLASS_ID,
      sessionId: `${CLASS_ID}_SESS_01`,
      lessonId: LESSON_HW1,
      lessonKind: "HOMEWORK",
      preferApiWrite: true,
      graphqlEndpoint: mockGraphqlUrl,
      authTokenOverride: MOCK_TOKEN,
      markedByOverride: MOCK_TEACHER_OID,
    });
    assert.equal(browserGetPageCalls, 0, "Pure API grading must NEVER launch Playwright browser");
    assert.equal(resG2.verifiedCount, 2, "Both duplicate-named students must be VERIFIED via submissionId");
    assert.equal(resG2.failedCount, 0);
    assert.equal(resG2.savedCount, 2);

    const markCalls = capturedCalls.filter((c) => c.operationName === "MarkStudentSubmission");
    assert.equal(markCalls.length, 2);
    assert.equal(typeof markCalls[0].variables.payload.score, "string", "score payload MUST be string");
    assert.equal(markCalls[0].variables.payload.score, "90");
    assert.equal(markCalls[0].variables.payload.markedBy, MOCK_TEACHER_OID);
    assert.equal(markCalls[1].variables.payload.score, "85");
    assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "VERIFIED");
    assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S2")?.status, "VERIFIED");

    // Checkpoint single-item MarkStudentSubmission
    seedApprovedSub({
      submissionId: "SUB_CP1_S1",
      studentId: "STU_01",
      sessionId: `${CLASS_ID}_SESS_05`,
      score: 75,
      feedbackHtml: "<p>Bài Checkpoint 1 của Minh Anh đạt <strong>75đ</strong>, ôn lại vòng lặp <code>for</code> nhé.</p>",
    });
    const resCp = await HomeworkGradeWorker.saveApprovedGrades({
      classId: CLASS_ID,
      classCode: CLASS_ID,
      sessionId: `${CLASS_ID}_SESS_05`,
      lessonId: LESSON_CP1,
      lessonKind: "CHECKPOINT",
      submissionId: "SUB_CP1_S1",
      preferApiWrite: true,
      graphqlEndpoint: mockGraphqlUrl,
      authTokenOverride: MOCK_TOKEN,
      markedByOverride: MOCK_TEACHER_OID,
    });
    assert.equal(browserGetPageCalls, 0);
    assert.equal(resCp.verifiedCount, 1);
    assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_CP1_S1")?.status, "VERIFIED");
    console.log("  -> [GAPI-02] PASS");

    // -------------------------------------------------------------------------
    // [GAPI-03] Happy path RequestRedoSubmission + update note on existing REDO
    // -------------------------------------------------------------------------
    console.log("\n[GAPI-03] Testing RequestRedoSubmission (RequestRedoSubmissionCommand! + existing REDO note update)...");
    resetMockServer();
    findSubCallsAfterMutation = 0;
    browserGetPageCalls = 0;

    seedApprovedSub({
      submissionId: "SUB_HW1_S3_REDO_LOCKED",
      studentId: "STU_03",
      sessionId: `${CLASS_ID}_SESS_01`,
      score: 30,
      decision: "REDO",
      feedbackHtml: "<p>Gia Bảo bổ sung vòng lặp <code>while</code> rồi nộp lại cho thầy nhé.</p>",
    });
    const resG3 = await HomeworkGradeWorker.saveApprovedGrades({
      classId: CLASS_ID,
      classCode: CLASS_ID,
      sessionId: `${CLASS_ID}_SESS_01`,
      lessonId: LESSON_HW1,
      lessonKind: "HOMEWORK",
      submissionId: "SUB_HW1_S3_REDO_LOCKED",
      preferApiWrite: true,
      graphqlEndpoint: mockGraphqlUrl,
      authTokenOverride: MOCK_TOKEN,
    });
    assert.equal(browserGetPageCalls, 0);
    assert.equal(resG3.verifiedCount, 1);
    assert.equal(resG3.failedCount, 0);
    const redoCalls = capturedCalls.filter((c) => c.operationName === "RequestRedoSubmission");
    assert.equal(redoCalls.length, 1);
    assert.equal(redoCalls[0].variables.payload.id, "SUB_HW1_S3_REDO_LOCKED");
    assert.equal("score" in redoCalls[0].variables.payload, false, "RequestRedoSubmission must NOT send score");
    assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S3_REDO_LOCKED")?.status, "VERIFIED");
    console.log("  -> [GAPI-03] PASS");

    // -------------------------------------------------------------------------
    // [GAPI-04] Live REDO-lock parity (batch skips cleanly; single fails closed)
    // -------------------------------------------------------------------------
    console.log("\n[GAPI-04] Testing live REDO-lock handling (batch skip vs single fail-closed)...");
    resetMockServer();
    findSubCallsAfterMutation = 0;
    browserGetPageCalls = 0;

    // Seed S1 (SUBMITTED, GRADE) + S3 (live REDO, GRADE) in the same session
    seedApprovedSub({
      submissionId: "SUB_HW1_S1",
      studentId: "STU_01",
      sessionId: `${CLASS_ID}_SESS_01`,
      score: 95,
      decision: "GRADE",
      feedbackHtml: "<p>Bài làm xuất sắc 95đ.</p>",
    });
    seedApprovedSub({
      submissionId: "SUB_HW1_S3_REDO_LOCKED",
      studentId: "STU_03",
      sessionId: `${CLASS_ID}_SESS_01`,
      score: 80,
      decision: "GRADE",
      feedbackHtml: "<p>Thầy chấm 80đ nhưng LMS đang khóa REDO.</p>",
    });
    // Reset S2 to PENDING so only S1 + S3 are actionable
    seedApprovedSub({
      submissionId: "SUB_HW1_S2",
      studentId: "STU_02",
      sessionId: `${CLASS_ID}_SESS_01`,
      score: 85,
      status: "PENDING",
      feedbackHtml: "<p>Nháp</p>",
    });

    const resG4Batch = await HomeworkGradeWorker.saveApprovedGrades({
      classId: CLASS_ID,
      classCode: CLASS_ID,
      sessionId: `${CLASS_ID}_SESS_01`,
      lessonId: LESSON_HW1,
      lessonKind: "HOMEWORK",
      preferApiWrite: true,
      graphqlEndpoint: mockGraphqlUrl,
      authTokenOverride: MOCK_TOKEN,
    });
    assert.equal(browserGetPageCalls, 0);
    assert.equal(resG4Batch.verifiedCount, 1, "S1 must still succeed in batch");
    assert.equal(resG4Batch.failedCount, 0, "Live REDO-locked S3 must NOT fail the batch");
    assert.equal(resG4Batch.skippedRedoLockedCount, 1, "S3 must be counted in skippedRedoLockedCount");
    assert.equal(
      capturedCalls.some((c) => c.operationName === "MarkStudentSubmission" && c.variables?.payload?.id === "SUB_HW1_S3_REDO_LOCKED"),
      false,
      "Must NEVER send MarkStudentSubmission for live REDO-locked submission"
    );

    // Single-item push on REDO-locked submission -> fail-closed with 0 mutation & 0 Playwright fallback
    const resG4Single = await HomeworkGradeWorker.saveApprovedGrades({
      classId: CLASS_ID,
      classCode: CLASS_ID,
      sessionId: `${CLASS_ID}_SESS_01`,
      lessonId: LESSON_HW1,
      lessonKind: "HOMEWORK",
      submissionId: "SUB_HW1_S3_REDO_LOCKED",
      preferApiWrite: true,
      graphqlEndpoint: mockGraphqlUrl,
      authTokenOverride: MOCK_TOKEN,
    });
    assert.equal(browserGetPageCalls, 0, "Single REDO-lock must NOT fall back to Playwright");
    assert.equal(resG4Single.verifiedCount, 0);
    assert.equal(resG4Single.failedCount, 1);
    assert.ok(resG4Single.results[0].error?.includes("khóa Chấm điểm"));
    console.log("  -> [GAPI-04] PASS");

    // -------------------------------------------------------------------------
    // [GAPI-05] Strict security & integrity guards
    // -------------------------------------------------------------------------
    console.log("\n[GAPI-05] Testing strict security & integrity guards...");
    resetMockServer();
    browserGetPageCalls = 0;

    // 5a. Robotics blocked
    await assert.rejects(
      () =>
        HomeworkGradeWorker.saveApprovedGrades({
          classId: "VT-ROB-ARMI13",
          classCode: "VT-ROB-ARMI13",
          sessionId: "VT-ROB-ARMI13_SESS_04",
          preferApiWrite: true,
          graphqlEndpoint: mockGraphqlUrl,
          authTokenOverride: MOCK_TOKEN,
        }),
      /Robotics/
    );

    // 5b. Cross-column otherColSubIds (Homework 5 sub passed with CP1 lessonId)
    seedApprovedSub({
      submissionId: "SUB_HW5_S1",
      studentId: "STU_01",
      sessionId: `${CLASS_ID}_SESS_05`,
      score: 90,
      feedbackHtml: "<p>Homework 5</p>",
    });
    await assert.rejects(
      () =>
        HomeworkGradeWorker.saveApprovedGrades({
          classId: CLASS_ID,
          classCode: CLASS_ID,
          sessionId: `${CLASS_ID}_SESS_05`,
          lessonId: LESSON_CP1,
          lessonKind: "CHECKPOINT",
          submissionId: "SUB_HW5_S1",
          preferApiWrite: true,
          graphqlEndpoint: mockGraphqlUrl,
          authTokenOverride: MOCK_TOKEN,
        }),
      /thuộc cột bài tập khác/
    );
    assert.equal(browserGetPageCalls, 0);

    // 5c. Checkpoint REDO blocked (live lesson.type === CHECKPOINT even if lessonKind omitted)
    seedApprovedSub({
      submissionId: "SUB_CP1_S2",
      studentId: "STU_02",
      sessionId: `${CLASS_ID}_SESS_05`,
      score: 40,
      decision: "REDO",
      feedbackHtml: "<p>Ôn tập thêm cho bài kiểm tra sau nhé.</p>",
    });
    const resCpRedo = await HomeworkGradeWorker.saveApprovedGrades({
      classId: CLASS_ID,
      classCode: CLASS_ID,
      sessionId: `${CLASS_ID}_SESS_05`,
      lessonId: LESSON_CP1,
      lessonKind: "CHECKPOINT",
      submissionId: "SUB_CP1_S2",
      preferApiWrite: true,
      graphqlEndpoint: mockGraphqlUrl,
      authTokenOverride: MOCK_TOKEN,
    });
    assert.equal(resCpRedo.failedCount, 1);
    assert.ok(resCpRedo.results[0].error?.includes("khóa tùy chọn Yêu cầu làm lại"));
    assert.equal(capturedCalls.filter((c) => c.operationName === "RequestRedoSubmission").length, 0);

    // 5d. PARSE_ERROR without manual marker blocked; WITH MANUAL_PARSE_ERROR_GRADE allowed
    seedApprovedSub({
      submissionId: "SUB_HW1_S1",
      studentId: "STU_01",
      sessionId: `${CLASS_ID}_SESS_01`,
      score: 50,
      parseStatus: "PARSE_ERROR",
      criteriaGrades: [],
      feedbackHtml: "<p>Tệp lỗi chưa chấm tay hợp lệ.</p>",
    });
    const resPeBlock = await HomeworkGradeWorker.saveApprovedGrades({
      classId: CLASS_ID,
      classCode: CLASS_ID,
      sessionId: `${CLASS_ID}_SESS_01`,
      lessonId: LESSON_HW1,
      lessonKind: "HOMEWORK",
      submissionId: "SUB_HW1_S1",
      preferApiWrite: true,
      graphqlEndpoint: mockGraphqlUrl,
      authTokenOverride: MOCK_TOKEN,
    });
    assert.equal(resPeBlock.failedCount, 1);
    assert.ok(resPeBlock.results[0].error?.includes("PARSE_ERROR"));

    seedApprovedSub({
      submissionId: "SUB_HW1_S1",
      studentId: "STU_01",
      sessionId: `${CLASS_ID}_SESS_01`,
      score: 70,
      parseStatus: "PARSE_ERROR",
      criteriaGrades: [{ criterionId: "MANUAL_PARSE_ERROR_GRADE", earnedPoints: 70, maxPoints: 100 }],
      feedbackHtml: "<p>Thầy mở file gốc chấm tay 70đ cho con.</p>",
    });
    const resPeOk = await HomeworkGradeWorker.saveApprovedGrades({
      classId: CLASS_ID,
      classCode: CLASS_ID,
      sessionId: `${CLASS_ID}_SESS_01`,
      lessonId: LESSON_HW1,
      lessonKind: "HOMEWORK",
      submissionId: "SUB_HW1_S1",
      preferApiWrite: true,
      graphqlEndpoint: mockGraphqlUrl,
      authTokenOverride: MOCK_TOKEN,
    });
    assert.equal(resPeOk.verifiedCount, 1);

    // 5e. Inactive student & NOT_SUBMITTED blocked
    seedApprovedSub({
      submissionId: "SUB_HW1_INACTIVE",
      studentId: "STU_INACTIVE",
      sessionId: `${CLASS_ID}_SESS_01`,
      score: 80,
      feedbackHtml: "<p>Nhận xét hợp lệ dài đủ ký tự.</p>",
    });
    const resInactive = await HomeworkGradeWorker.saveApprovedGrades({
      classId: CLASS_ID,
      classCode: CLASS_ID,
      sessionId: `${CLASS_ID}_SESS_01`,
      lessonId: LESSON_HW1,
      lessonKind: "HOMEWORK",
      submissionId: "SUB_HW1_INACTIVE",
      preferApiWrite: true,
      graphqlEndpoint: mockGraphqlUrl,
      authTokenOverride: MOCK_TOKEN,
    });
    assert.equal(resInactive.failedCount, 1);
    assert.ok(resInactive.results[0].error?.includes("không còn ở trạng thái active"));

    seedApprovedSub({
      submissionId: "SUB_HW1_S4_NOT_SUB",
      studentId: "STU_04",
      sessionId: `${CLASS_ID}_SESS_01`,
      score: 80,
      feedbackHtml: "<p>Nhận xét hợp lệ dài đủ ký tự.</p>",
    });
    const resNotSub = await HomeworkGradeWorker.saveApprovedGrades({
      classId: CLASS_ID,
      classCode: CLASS_ID,
      sessionId: `${CLASS_ID}_SESS_01`,
      lessonId: LESSON_HW1,
      lessonKind: "HOMEWORK",
      submissionId: "SUB_HW1_S4_NOT_SUB",
      preferApiWrite: true,
      graphqlEndpoint: mockGraphqlUrl,
      authTokenOverride: MOCK_TOKEN,
    });
    assert.equal(resNotSub.failedCount, 1);
    assert.ok(resNotSub.results[0].error?.includes("NOT_SUBMITTED"));
    assert.equal(browserGetPageCalls, 0);
    console.log("  -> [GAPI-05] PASS");

    // -------------------------------------------------------------------------
    // [GAPI-06] 3-point SQLite CAS Hash Drift & in-flight DRAFT protection
    // -------------------------------------------------------------------------
    console.log("\n[GAPI-06] Testing 3-point SQLite CAS Hash Drift guards...");
    resetMockServer();
    findSubCallsAfterMutation = 0;
    browserGetPageCalls = 0;

    // 6a. Pre-mutation hash drift (simulate raw DB tamper while status remains APPROVED)
    seedApprovedSub({
      submissionId: "SUB_HW1_S1",
      studentId: "STU_01",
      sessionId: `${CLASS_ID}_SESS_01`,
      score: 88,
      feedbackHtml: "<p>Nhận xét ban đầu đã duyệt 88đ.</p>",
    });
    getDb()
      .prepare(`UPDATE homework_submissions SET feedbackHtml = ? WHERE submissionId = ?`)
      .run("<p>Nhận xét bị chỉnh sửa sau khi duyệt.</p>", "SUB_HW1_S1");
    const resDrift1 = await HomeworkGradeWorker.saveApprovedGrades({
      classId: CLASS_ID,
      classCode: CLASS_ID,
      sessionId: `${CLASS_ID}_SESS_01`,
      lessonId: LESSON_HW1,
      lessonKind: "HOMEWORK",
      submissionId: "SUB_HW1_S1",
      preferApiWrite: true,
      graphqlEndpoint: mockGraphqlUrl,
      authTokenOverride: MOCK_TOKEN,
    });
    assert.equal(resDrift1.failedCount, 1);
    assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "WAITING_APPROVAL");
    assert.equal(capturedCalls.filter((c) => c.operationName === "MarkStudentSubmission").length, 0);

    // 6b. Post-save mid-flight edit -> must downgrade to WAITING_APPROVAL, NOT VERIFIED
    resetMockServer();
    findSubCallsAfterMutation = 0;
    seedApprovedSub({
      submissionId: "SUB_HW1_S1",
      studentId: "STU_01",
      sessionId: `${CLASS_ID}_SESS_01`,
      score: 88,
      feedbackHtml: "<p>Bản gốc đã duyệt 88đ.</p>",
    });
    serverBehavior.onAfterMutationBeforeReadback = (_op, sid) => {
      const cur = homeworkSubmissionRepo.findBySubmissionId(sid);
      if (cur) {
        homeworkSubmissionRepo.upsert({
          ...cur,
          teacherOverrideScore: 92,
          status: "WAITING_APPROVAL",
          contentHash: undefined,
        });
      }
    };
    const resDrift2 = await HomeworkGradeWorker.saveApprovedGrades({
      classId: CLASS_ID,
      classCode: CLASS_ID,
      sessionId: `${CLASS_ID}_SESS_01`,
      lessonId: LESSON_HW1,
      lessonKind: "HOMEWORK",
      submissionId: "SUB_HW1_S1",
      preferApiWrite: true,
      graphqlEndpoint: mockGraphqlUrl,
      authTokenOverride: MOCK_TOKEN,
    });
    assert.equal(resDrift2.verifiedCount, 0);
    assert.equal(resDrift2.failedCount, 1);
    assert.equal(
      homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status,
      "WAITING_APPROVAL",
      "Post-save drift must downgrade to WAITING_APPROVAL and never overwrite with VERIFIED"
    );

    // 6c. Post-readback mid-flight edit before markVerified -> must NOT mark VERIFIED
    resetMockServer();
    findSubCallsAfterMutation = 0;
    seedApprovedSub({
      submissionId: "SUB_HW1_S1",
      studentId: "STU_01",
      sessionId: `${CLASS_ID}_SESS_01`,
      score: 86,
      feedbackHtml: "<p>Bản gốc 86đ.</p>",
    });
    serverBehavior.onAfterReadbackBeforeVerify = (sid) => {
      const cur = homeworkSubmissionRepo.findBySubmissionId(sid);
      if (cur) {
        homeworkSubmissionRepo.upsert({
          ...cur,
          feedbackHtml: "<p>Thầy vừa sửa thành bản nháp mới.</p>",
          status: "WAITING_APPROVAL",
          contentHash: undefined,
        });
      }
    };
    const resDrift3 = await HomeworkGradeWorker.saveApprovedGrades({
      classId: CLASS_ID,
      classCode: CLASS_ID,
      sessionId: `${CLASS_ID}_SESS_01`,
      lessonId: LESSON_HW1,
      lessonKind: "HOMEWORK",
      submissionId: "SUB_HW1_S1",
      preferApiWrite: true,
      graphqlEndpoint: mockGraphqlUrl,
      authTokenOverride: MOCK_TOKEN,
    });
    assert.equal(resDrift3.verifiedCount, 0);
    assert.equal(resDrift3.failedCount, 1);
    assert.notEqual(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "VERIFIED");
    console.log("  -> [GAPI-06] PASS");

    // -------------------------------------------------------------------------
    // [GAPI-07] Independent Layer 2 Read-after-Write fail-closed tests
    // -------------------------------------------------------------------------
    console.log("\n[GAPI-07] Testing Layer 2 Read-after-Write fail-closed checks...");
    const tamperCases: Array<{ name: string; tamper: (s: MockSubmissionState) => Partial<MockSubmissionState> | null; drop?: boolean }> = [
      { name: "wrong score", tamper: () => ({ score: 12 }) },
      { name: "wrong status", tamper: () => ({ status: "SUBMITTED" }) },
      { name: "wrong note", tamper: () => ({ note: "<p>Nhận xét bị sai lệch hoàn toàn</p>" }) },
      { name: "wrong lessonId", tamper: () => ({ lessonId: "OTHER_LESSON_999" }) },
      { name: "wrong studentUid", tamper: () => ({ studentUid: "WRONG_UID_999" }) },
      { name: "missing id on readback", tamper: () => null, drop: true },
    ];
    for (const tc of tamperCases) {
      resetMockServer();
      findSubCallsAfterMutation = 0;
      browserGetPageCalls = 0;
      serverBehavior.mutateReadbackTamper = tc.tamper;
      serverBehavior.dropSubOnReadback = Boolean(tc.drop);

      seedApprovedSub({
        submissionId: "SUB_HW1_S1",
        studentId: "STU_01",
        sessionId: `${CLASS_ID}_SESS_01`,
        score: 84,
        feedbackHtml: "<p>Nhận xét chuẩn 84đ để kiểm tra Read-after-Write.</p>",
      });
      const rRb = await HomeworkGradeWorker.saveApprovedGrades({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: `${CLASS_ID}_SESS_01`,
        lessonId: LESSON_HW1,
        lessonKind: "HOMEWORK",
        submissionId: "SUB_HW1_S1",
        preferApiWrite: true,
        graphqlEndpoint: mockGraphqlUrl,
        authTokenOverride: MOCK_TOKEN,
      });
      assert.equal(browserGetPageCalls, 0, `Read-after-Write mismatch (${tc.name}) must NEVER trigger Playwright fallback`);
      assert.equal(rRb.verifiedCount, 0, `Read-after-Write mismatch (${tc.name}) must NOT verify`);
      assert.equal(rRb.failedCount, 1, `Read-after-Write mismatch (${tc.name}) must fail`);
      assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "FAILED");
    }
    console.log("  -> [GAPI-07] PASS");

    // -------------------------------------------------------------------------
    // [GAPI-08] Surgical Playwright fallback boundary (pre-flight vs post-send)
    // -------------------------------------------------------------------------
    console.log("\n[GAPI-08] Testing Playwright fallback boundary...");
    // 8a. Pre-flight HTTP 503 BEFORE any mutation -> MUST trigger Playwright fallback
    resetMockServer();
    findSubCallsAfterMutation = 0;
    browserGetPageCalls = 0;
    serverBehavior.preflightHttpStatus = 503;
    seedApprovedSub({
      submissionId: "SUB_HW1_S1",
      studentId: "STU_01",
      sessionId: `${CLASS_ID}_SESS_01`,
      score: 82,
      feedbackHtml: "<p>Kiểm tra fallback khi preflight lỗi 503.</p>",
    });
    await assert.rejects(
      () =>
        HomeworkGradeWorker.saveApprovedGrades({
          classId: CLASS_ID,
          classCode: CLASS_ID,
          sessionId: `${CLASS_ID}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          submissionId: "SUB_HW1_S1",
          preferApiWrite: true,
          graphqlEndpoint: mockGraphqlUrl,
          authTokenOverride: MOCK_TOKEN,
        }),
      /PLAYWRIGHT_FALLBACK_TRIGGERED/
    );
    assert.equal(browserGetPageCalls, 1, "Pre-flight 503 must fall back cleanly to Playwright");

    // 8b. First-item GraphQL schema error BEFORE any mutation applied -> MUST trigger Playwright fallback
    resetMockServer();
    findSubCallsAfterMutation = 0;
    browserGetPageCalls = 0;
    serverBehavior.mutationSchemaError = 'Unknown type "MarkStudentSubmissionCommand"';
    await assert.rejects(
      () =>
        HomeworkGradeWorker.saveApprovedGrades({
          classId: CLASS_ID,
          classCode: CLASS_ID,
          sessionId: `${CLASS_ID}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          submissionId: "SUB_HW1_S1",
          preferApiWrite: true,
          graphqlEndpoint: mockGraphqlUrl,
          authTokenOverride: MOCK_TOKEN,
        }),
      /PLAYWRIGHT_FALLBACK_TRIGGERED/
    );
    assert.equal(browserGetPageCalls, 1, "First-item schema mismatch must fall back cleanly to Playwright");

    // 8c. HTTP 500 AFTER sending mutation -> MUST NOT fall back to Playwright (no blind double-submit!)
    resetMockServer();
    findSubCallsAfterMutation = 0;
    browserGetPageCalls = 0;
    serverBehavior.mutationHttpStatus = 500;
    const resPost500 = await HomeworkGradeWorker.saveApprovedGrades({
      classId: CLASS_ID,
      classCode: CLASS_ID,
      sessionId: `${CLASS_ID}_SESS_01`,
      lessonId: LESSON_HW1,
      lessonKind: "HOMEWORK",
      submissionId: "SUB_HW1_S1",
      preferApiWrite: true,
      graphqlEndpoint: mockGraphqlUrl,
      authTokenOverride: MOCK_TOKEN,
    });
    assert.equal(browserGetPageCalls, 0, "HTTP 500 on mutation must NOT fall back to Playwright");
    assert.equal(resPost500.failedCount, 1);
    assert.equal(resPost500.results[0].error?.includes(MOCK_TOKEN), false, "Must scrub Bearer token from error");
    console.log("  -> [GAPI-08] PASS");

    // -------------------------------------------------------------------------
    // [GAPI-09] Queue Stop mid-batch & Bearer secret redaction in job_logs
    // -------------------------------------------------------------------------
    console.log("\n[GAPI-09] Testing Queue Stop mid-batch & secret redaction...");
    resetMockServer();
    findSubCallsAfterMutation = 0;
    browserGetPageCalls = 0;
    seedApprovedSub({
      submissionId: "SUB_HW1_S1",
      studentId: "STU_01",
      sessionId: `${CLASS_ID}_SESS_01`,
      score: 91,
      feedbackHtml: "<p>Bài 1 xong trước khi bấm dừng.</p>",
    });
    seedApprovedSub({
      submissionId: "SUB_HW1_S2",
      studentId: "STU_02",
      sessionId: `${CLASS_ID}_SESS_01`,
      score: 89,
      feedbackHtml: "<p>Bài 2 phải dừng lại không gửi.</p>",
    });
    // Ensure S3/S4/INACTIVE are not actionable
    seedApprovedSub({ submissionId: "SUB_HW1_S3_REDO_LOCKED", studentId: "STU_03", sessionId: `${CLASS_ID}_SESS_01`, score: 50, status: "PENDING", feedbackHtml: "<p>x</p>" });
    seedApprovedSub({ submissionId: "SUB_HW1_S4_NOT_SUB", studentId: "STU_04", sessionId: `${CLASS_ID}_SESS_01`, score: 50, status: "PENDING", feedbackHtml: "<p>x</p>" });
    seedApprovedSub({ submissionId: "SUB_HW1_INACTIVE", studentId: "STU_INACTIVE", sessionId: `${CLASS_ID}_SESS_01`, score: 50, status: "PENDING", feedbackHtml: "<p>x</p>" });

    serverBehavior.onAfterReadbackBeforeVerify = () => {
      // Simulate user clicking Stop Bot right as item #1 finishes verifying
      setTimeout(() => {}, 0);
    };
    const origMarkVerified = homeworkSubmissionRepo.markVerified.bind(homeworkSubmissionRepo);
    (homeworkSubmissionRepo as any).markVerified = (sid: string, hash: string) => {
      const r = origMarkVerified(sid, hash);
      if (sid === "SUB_HW1_S1") {
        (process as any).__mindxQueueStopped = true;
      }
      return r;
    };
    try {
      const resStop = await HomeworkGradeWorker.saveApprovedGrades({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: `${CLASS_ID}_SESS_01`,
        lessonId: LESSON_HW1,
        lessonKind: "HOMEWORK",
        preferApiWrite: true,
        graphqlEndpoint: mockGraphqlUrl,
        authTokenOverride: MOCK_TOKEN,
      });
      assert.equal(resStop.verifiedCount, 1, "Student 1 must stay VERIFIED when queue stops after item 1");
      assert.equal(browserGetPageCalls, 0);
      assert.equal(
        capturedCalls.some((c) => c.operationName === "MarkStudentSubmission" && c.variables?.payload?.id === "SUB_HW1_S2"),
        false,
        "Student 2 must NOT be mutated after Queue Stop"
      );
    } finally {
      (process as any).__mindxQueueStopped = false;
      (homeworkSubmissionRepo as any).markVerified = origMarkVerified;
    }

    // Verify zero secret token leaked in job_logs
    const recentLogs = jobLogRepo.getRecentLogs(200);
    for (const log of recentLogs) {
      assert.equal(String(log.message || "").includes(MOCK_TOKEN), false, "MOCK_TOKEN must NEVER appear in job_logs");
    }
    console.log("  -> [GAPI-09] PASS");

    // -------------------------------------------------------------------------
    // [GAPI-10] Env & option switches (forcePlaywright, MINDX_LMS_API_WRITE=false, MINDX_LMS_API_READ=false)
    // -------------------------------------------------------------------------
    console.log("\n[GAPI-10] Testing API write/read toggle switches...");
    resetMockServer();
    seedApprovedSub({
      submissionId: "SUB_HW1_S1",
      studentId: "STU_01",
      sessionId: `${CLASS_ID}_SESS_01`,
      score: 90,
      feedbackHtml: "<p>Kiểm tra công tắc fallback.</p>",
    });

    // 10a. forcePlaywright: true -> bypasses API directly to Playwright
    browserGetPageCalls = 0;
    await assert.rejects(
      () =>
        HomeworkGradeWorker.saveApprovedGrades({
          classId: CLASS_ID,
          classCode: CLASS_ID,
          sessionId: `${CLASS_ID}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          submissionId: "SUB_HW1_S1",
          preferApiWrite: true,
          forcePlaywright: true,
          graphqlEndpoint: mockGraphqlUrl,
          authTokenOverride: MOCK_TOKEN,
        }),
      /PLAYWRIGHT_FALLBACK_TRIGGERED/
    );
    assert.equal(browserGetPageCalls, 1);
    assert.equal(capturedCalls.length, 0, "forcePlaywright must make 0 GraphQL API calls");

    // 10b. MINDX_LMS_API_WRITE=false -> bypasses API even with preferApiWrite=true
    const origWriteEnv = process.env.MINDX_LMS_API_WRITE;
    const origReadEnv = process.env.MINDX_LMS_API_READ;
    try {
      process.env.MINDX_LMS_API_WRITE = "false";
      browserGetPageCalls = 0;
      await assert.rejects(
        () =>
          HomeworkGradeWorker.saveApprovedGrades({
            classId: CLASS_ID,
            classCode: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            submissionId: "SUB_HW1_S1",
            preferApiWrite: true,
            graphqlEndpoint: mockGraphqlUrl,
            authTokenOverride: MOCK_TOKEN,
          }),
        /PLAYWRIGHT_FALLBACK_TRIGGERED/
      );
      assert.equal(browserGetPageCalls, 1);
      assert.equal(capturedCalls.length, 0);

      // 10c. MINDX_LMS_API_READ=false without custom endpoint -> falls back to Playwright (never skips Read-after-Write!)
      process.env.MINDX_LMS_API_WRITE = "true";
      process.env.MINDX_LMS_API_READ = "false";
      browserGetPageCalls = 0;
      await assert.rejects(
        () =>
          HomeworkGradeWorker.saveApprovedGrades({
            classId: CLASS_ID,
            classCode: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            submissionId: "SUB_HW1_S1",
            preferApiWrite: true,
          }),
        /PLAYWRIGHT_FALLBACK_TRIGGERED/
      );
      assert.equal(browserGetPageCalls, 1);
    } finally {
      if (origWriteEnv === undefined) delete process.env.MINDX_LMS_API_WRITE;
      else process.env.MINDX_LMS_API_WRITE = origWriteEnv;
      if (origReadEnv === undefined) delete process.env.MINDX_LMS_API_READ;
      else process.env.MINDX_LMS_API_READ = origReadEnv;
    }
    console.log("  -> [GAPI-10] PASS");

    console.log("\n✅ ALL v3.9.10 DIRECT LMS HOMEWORK GRADING API TESTS [GAPI-01..10] PASSED 100%!");
  } finally {
    (bm as any).getPage = origGetPage;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

main().catch((err) => {
  console.error("❌ TEST FAILED:", err);
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {}
  process.exit(1);
});
