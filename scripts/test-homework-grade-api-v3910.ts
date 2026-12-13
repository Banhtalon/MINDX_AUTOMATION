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
  submittedAt?: string;
  content?: {
    attachments?: any[];
    type?: string;
    practiceFormat?: string;
  };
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
    computeLmsAttachmentsFingerprint,
    computeSubmissionVersionToken,
    getDb,
    homeworkSubmissionRepo,
    jobLogRepo,
    scoreMatrixRepo,
    studentRepo,
    verifyHomeworkContentIntegrity,
  } = await import("../src/lib/db/sqlite");
  const { SubmissionDownloader } = await import("../src/lib/playwright/download-submissions");
  const {
    GET: getSubmissionsRoute,
    POST: postSubmissionDraftRoute,
  } = await import("../src/app/api/homework-grader/submissions/route");
  const { POST: approveSubmissionsRoute } = await import(
    "../src/app/api/homework-grader/approve/route"
  );
  const { POST: downloadAndGradeRoute } = await import(
    "../src/app/api/homework-grader/download-and-grade/route"
  );
  const { HomeworkAiGrader } = await import("../src/lib/gemini/homework-grader");
  const {
    doesNormalizedNoteMatch,
    renderSafeFeedbackHtmlForLms,
    stripAnsiCodes,
  } = await import("../src/lib/lms/lms-homework-grade-helpers");
  const { HomeworkGradeWorker } = await import("../src/lib/playwright/grade-worker");
  const { BrowserManager } = await import("../src/lib/playwright/browser-manager");
  const { authService } = await import("../src/lib/playwright/auth");
  const { LmsHelpers } = await import("../src/lib/playwright/lms-helpers");
  const { chromium } = await import("playwright");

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
    failPrimaryQuery?: boolean;
    failPrimaryQueryAfterMutation?: boolean;
    supportLegacyWithNoteQuery?: boolean;
    failLegacyWithNoteQuery?: boolean;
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

      if (
        opName === "FindStudentSubmissionByClass" ||
        opName === "FindStudentSubmissionByClassLegacyWithNote" ||
        opName === "FindStudentSubmissionByClassLegacy"
      ) {
        if (opName === "FindStudentSubmissionByClass") {
          if (
            serverBehavior.failPrimaryQuery ||
            (serverBehavior.failPrimaryQueryAfterMutation && findSubCallsAfterMutation > 0)
          ) {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ errors: [{ message: "Primary FindStudentSubmissionByClass temporarily unavailable" }] }));
            return;
          }
        }
        if (opName === "FindStudentSubmissionByClassLegacyWithNote") {
          if (serverBehavior.failLegacyWithNoteQuery || !serverBehavior.supportLegacyWithNoteQuery) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                errors: [{ message: 'Cannot query field "note" on type "StudentHomeworkLegacy".' }],
              })
            );
            return;
          }
        }
        if (serverBehavior.preflightHttpStatus && findSubCallsAfterMutation === 0) {
          res.writeHead(serverBehavior.preflightHttpStatus, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ errors: [{ message: `Upstream error with token ${auth}` }] }));
          return;
        }
        const isLegacyWithoutNote = opName === "FindStudentSubmissionByClassLegacy";
        const subsOut = mockSubmissions
          .filter((s) => !(serverBehavior.dropSubOnReadback && findSubCallsAfterMutation > 0 && s.id === "SUB_HW1_S1"))
          .map((s) => {
            let item: any = { ...s };
            if (findSubCallsAfterMutation > 0 && serverBehavior.mutateReadbackTamper) {
              const patch = serverBehavior.mutateReadbackTamper(s);
              if (patch) item = { ...item, ...patch };
            }
            if (isLegacyWithoutNote) {
              // Real LMS_FIND_STUDENT_SUBMISSION_BY_CLASS_LEGACY_QUERY omits `note`
              const { note: _omittedNote, ...withoutNote } = item;
              return withoutNote;
            }
            return item;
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
    status?: "APPROVED" | "FAILED" | "PENDING" | "WAITING_APPROVAL" | "PENDING_VERIFICATION";
    overrideHash?: string | undefined;
    legacyUnversioned?: boolean;
    lmsSubmittedCount?: number | null;
    lmsSubmittedAt?: string | null;
    lmsAttachmentsFingerprint?: string | null;
    lmsSubmissionStatus?: string | null;
  }) => {
    const decision = params.decision || "GRADE";
    const criteria = params.criteriaGrades ?? [
      { criterionId: "CRIT_1", earnedPoints: params.score, maxPoints: 100, comment: "OK" },
    ];
    const matchedMock = mockSubmissions.find((s) => s.id === params.submissionId);
    const defaultCount = params.legacyUnversioned
      ? null
      : params.lmsSubmittedCount !== undefined
      ? params.lmsSubmittedCount
      : matchedMock?.submittedCount ?? 1;
    const defaultAt = params.legacyUnversioned
      ? null
      : params.lmsSubmittedAt !== undefined
      ? params.lmsSubmittedAt
      : matchedMock?.submittedAt ?? null;
    const defaultFp = params.legacyUnversioned
      ? null
      : params.lmsAttachmentsFingerprint !== undefined
      ? params.lmsAttachmentsFingerprint
      : matchedMock?.content?.attachments
      ? computeLmsAttachmentsFingerprint(matchedMock.content.attachments)
      : null;
    const defaultLmsStatus = params.legacyUnversioned
      ? null
      : params.lmsSubmissionStatus !== undefined
      ? params.lmsSubmissionStatus
      : matchedMock?.status ?? null;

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
      lmsSubmittedCount: defaultCount,
      lmsSubmittedAt: defaultAt,
      lmsAttachmentsFingerprint: defaultFp,
      lmsSubmissionStatus: defaultLmsStatus,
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
            lmsSubmittedCount: recBase.lmsSubmittedCount,
            lmsSubmittedAt: recBase.lmsSubmittedAt,
            lmsAttachmentsFingerprint: recBase.lmsAttachmentsFingerprint,
            lmsSubmissionStatus: recBase.lmsSubmissionStatus,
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

    // -------------------------------------------------------------------------
    // [GAPI-11] P1-01: Live submission version persistence, hash-locking,
    //           pre-batch resubmission, mid-batch resubmission & readback version drift
    // -------------------------------------------------------------------------
    console.log("\n[GAPI-11] Testing P1-01 submission version lock & pre-batch / mid-batch resubmission guards...");
    {
      // 11a. Deterministic attachments fingerprint & hash backward compatibility + locking
      const fpOrder1 = computeLmsAttachmentsFingerprint(["uploads/1001-A.py", "uploads/1002-data.csv"]);
      const fpOrder2 = computeLmsAttachmentsFingerprint(["uploads/1002-data.csv", "uploads/1001-A.py"]);
      const fpChanged = computeLmsAttachmentsFingerprint(["uploads/2002-B.py", "uploads/1002-data.csv"]);
      const fpReuploadedSameName = computeLmsAttachmentsFingerprint(["uploads/9999-A.py", "uploads/1002-data.csv"]);
      assert.ok(fpOrder1 && fpOrder1.length === 64, "Fingerprint must be SHA-256 hex");
      assert.equal(fpOrder1, fpOrder2, "Attachments fingerprint must be order-independent");
      assert.notEqual(fpOrder1, fpChanged, "Changing A.py -> B.py must change fingerprint");
      assert.notEqual(fpOrder1, fpReuploadedSameName, "New MindX upload prefix on same filename must change fingerprint");

      const fpUrlSig1 = computeLmsAttachmentsFingerprint([
        "https://resources.mindx.edu.vn/uploads/1001-A.py?X-Amz-Signature=aaa&X-Amz-Expires=60",
      ]);
      const fpUrlSig2 = computeLmsAttachmentsFingerprint([
        "https://resources.mindx.edu.vn/uploads/1001-A.py?X-Amz-Signature=bbb&X-Amz-Expires=300",
      ]);
      assert.equal(fpUrlSig1, fpUrlSig2, "Ephemeral presigned query params must be stripped for stable fingerprint");
      assert.equal(computeLmsAttachmentsFingerprint(null), null);
      assert.equal(computeLmsAttachmentsFingerprint(undefined), null);

      // Backward compatibility: legacy hash (all version fields null/undefined) MUST stay byte-identical
      const legacyBase = {
        submissionId: "SUB_LEGACY_CHECK",
        studentId: "STU_01",
        classId: CLASS_ID,
        sessionId: `${CLASS_ID}_SESS_01`,
        fileHash: "fh_legacy",
        decision: "GRADE" as const,
        calculatedScore: 80,
        teacherOverrideScore: 80,
        criteriaGradesJson: "[]",
        feedbackHtml: "<p>Legacy OK</p>",
      };
      const hLegacyImplicit = computeHomeworkContentHash(legacyBase);
      const hLegacyExplicitNull = computeHomeworkContentHash({
        ...legacyBase,
        lmsSubmittedCount: null,
        lmsSubmittedAt: null,
        lmsAttachmentsFingerprint: null,
        lmsSubmissionStatus: null,
      });
      assert.equal(hLegacyImplicit, hLegacyExplicitNull, "Legacy rows with null version fields must keep identical contentHash");

      const hVersionedV1 = computeHomeworkContentHash({
        ...legacyBase,
        lmsSubmittedCount: 1,
        lmsSubmittedAt: "2026-12-08T08:00:00.000Z",
        lmsAttachmentsFingerprint: fpOrder1,
        lmsSubmissionStatus: "SUBMITTED",
      });
      const hVersionedV2 = computeHomeworkContentHash({
        ...legacyBase,
        lmsSubmittedCount: 2,
        lmsSubmittedAt: "2026-12-08T08:00:00.000Z",
        lmsAttachmentsFingerprint: fpOrder1,
        lmsSubmissionStatus: "SUBMITTED",
      });
      assert.notEqual(hVersionedV1, hLegacyImplicit, "Versioned hash must bind LMS version fields");
      assert.notEqual(hVersionedV1, hVersionedV2, "Incrementing submittedCount must change contentHash");

      // Verify additive SQLite columns exist on homework_submissions
      const hwCols = getDb()
        .prepare(`PRAGMA table_info(homework_submissions)`)
        .all() as Array<{ name: string }>;
      for (const col of [
        "lmsSubmittedCount",
        "lmsSubmittedAt",
        "lmsAttachmentsFingerprint",
        "lmsSubmissionStatus",
      ]) {
        assert.ok(
          hwCols.some((c) => c.name === col),
          `homework_submissions must have column ${col}`
        );
      }

      // End-to-end download-submissions -> SQLite version persistence -> approve route binding & stale rejection
      const origDlPresigned = (SubmissionDownloader as any).downloadViaPresignedUrl;
      (SubmissionDownloader as any).downloadViaPresignedUrl = async () =>
        Buffer.from("print('student v1 code')\n", "utf8");
      try {
        const versionMatrix = {
          success: true,
          classId: CLASS_ID,
          classCode: CLASS_ID,
          lmsClassId: LMS_CLASS_ID,
          scrapedAt: "2026-12-08T08:05:00.000Z",
          columns: [
            {
              columnId: LESSON_HW1,
              lessonId: LESSON_HW1,
              title: "Homework 1 - Cơ bản",
              sessionNumber: 1,
              colIndex: 0,
              lessonType: "REVIEW_AND_PRACTICE",
            },
          ],
          rows: [
            {
              studentId: "STU_01",
              studentUid: "UID_01",
              fullName: "Nguyễn Minh Anh",
              isActive: true,
              cells: {
                [LESSON_HW1]: {
                  columnId: LESSON_HW1,
                  lessonId: LESSON_HW1,
                  sessionNumber: 1,
                  status: "SUBMITTED_UNGRADED" as const,
                  score: null,
                  maxScore: 100,
                  submissionId: "SUB_HW1_S1",
                  attachments: ["uploads/1001-A.py"],
                  submittedAt: "2026-12-08T08:00:00.000Z",
                  submittedCount: 1,
                  rawLmsStatus: "SUBMITTED",
                  rawText: "Chưa chấm",
                  practiceTasks: [
                    {
                      submissionId: "SUB_HW1_S1",
                      category: "PRACTICE_TASK1",
                      taskIndex: 1,
                      status: "SUBMITTED_UNGRADED" as const,
                      score: null,
                      attachments: ["uploads/1001-A.py"],
                      teacherNote: "",
                      submittedAt: "2026-12-08T08:00:00.000Z",
                      submittedCount: 1,
                      rawLmsStatus: "SUBMITTED",
                    },
                  ],
                },
              },
              averageScore: null,
              gradedCount: 0,
              submittedUngradedCount: 1,
              notSubmittedCount: 0,
              redoCount: 0,
            },
          ],
          summary: {
            totalStudents: 1,
            totalColumns: 1,
            gradedCells: 0,
            submittedUngradedCells: 1,
            notSubmittedCells: 0,
            redoCells: 0,
            zeroScoreCells: 0,
          },
        };
        scoreMatrixRepo.save(CLASS_ID, versionMatrix);

        const dlRes = await SubmissionDownloader.downloadLessonSubmissions({
          classId: CLASS_ID,
          classCode: CLASS_ID,
          sessionId: `${CLASS_ID}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          sessionNumber: 1,
          studentId: "STU_01",
          forceScrapeMatrix: false,
        });
        assert.equal(dlRes.success, true);
        const dlRec = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
        assert.equal(dlRec.lmsSubmittedCount, 1, "Downloader must persist lmsSubmittedCount");
        assert.equal(dlRec.lmsSubmittedAt, "2026-12-08T08:00:00.000Z", "Downloader must persist lmsSubmittedAt");
        assert.equal(
          dlRec.lmsAttachmentsFingerprint,
          computeLmsAttachmentsFingerprint(["uploads/1001-A.py"]),
          "Downloader must persist stable attachments fingerprint"
        );
        assert.equal(dlRec.lmsSubmissionStatus, "SUBMITTED", "Downloader must persist lmsSubmissionStatus");

        // Save draft (omitting lms* fields like AI grader / draft editor does) -> sqlite MUST preserve lms* version metadata!
        const critV1 = [
          {
            criterionId: "C1",
            criterionName: "Chức năng",
            earnedPoints: 60,
            maxPoints: 100,
            evidenceSnippet: "print('student v1 code')",
            deductionReason: "Thiếu phần 2",
          },
        ];
        const draftFeedback = "<p>Con làm được phần đầu 60đ, bổ sung thêm nhé.</p>";
        homeworkSubmissionRepo.upsert({
          classId: CLASS_ID,
          sessionId: `${CLASS_ID}_SESS_01`,
          studentId: "STU_01",
          submissionId: "SUB_HW1_S1",
          originalFileName: dlRec.originalFileName,
          localFilePath: dlRec.localFilePath,
          fileHash: dlRec.fileHash,
          parseStatus: "PARSED",
          parseErrorReason: null,
          criteriaGradesJson: JSON.stringify(critV1),
          calculatedScore: 60,
          teacherOverrideScore: null,
          decision: "GRADE",
          feedbackHtml: draftFeedback,
          contentHash: "",
          status: "WAITING_APPROVAL",
          verifiedAt: null,
          errorMessage: null,
          _freshlyGraded: true,
        } as any);
        const afterDraft = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
        assert.equal(afterDraft.lmsSubmittedCount, 1, "Upsert omitting lmsSubmittedCount must preserve it");
        assert.equal(
          afterDraft.lmsAttachmentsFingerprint,
          computeLmsAttachmentsFingerprint(["uploads/1001-A.py"]),
          "Upsert omitting lmsAttachmentsFingerprint must preserve it"
        );

        // Approve via /api/homework-grader/approve -> locks version fields into contentHash
        const afterDraftToken = computeSubmissionVersionToken(afterDraft);
        const appReq = new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({
            classId: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            submissionId: "SUB_HW1_S1",
            studentId: "STU_01",
            fileHash: afterDraft.fileHash,
            submissionVersionToken: afterDraftToken,
            lmsSubmittedCount: afterDraft.lmsSubmittedCount,
            lmsSubmittedAt: afterDraft.lmsSubmittedAt,
            lmsAttachmentsFingerprint: afterDraft.lmsAttachmentsFingerprint,
            feedbackHtml: draftFeedback,
            decision: "GRADE",
            teacherOverrideScore: null,
            criteriaGrades: critV1,
          }),
        });
        const appRes = await approveSubmissionsRoute(appReq);
        assert.equal(appRes.status, 200);
        const approvedFromRoute = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
        assert.equal(approvedFromRoute.status, "APPROVED");
        assert.equal(verifyHomeworkContentIntegrity(approvedFromRoute), true);
        assert.notEqual(
          approvedFromRoute.contentHash,
          computeHomeworkContentHash({
            ...approvedFromRoute,
            lmsSubmittedCount: 2,
          }),
          "Approved contentHash must be locked to submittedCount=1"
        );

        // If scoreMatrix updates to v2 before approval, /approve MUST reject with 409 Stale Conflict
        const v2Matrix = structuredClone(versionMatrix);
        v2Matrix.rows[0].cells[LESSON_HW1].submittedCount = 2;
        v2Matrix.rows[0].cells[LESSON_HW1].attachments = ["uploads/2002-B.py"];
        v2Matrix.rows[0].cells[LESSON_HW1].practiceTasks[0].submittedCount = 2;
        v2Matrix.rows[0].cells[LESSON_HW1].practiceTasks[0].attachments = ["uploads/2002-B.py"];
        v2Matrix.rows[0].cells[LESSON_HW1].practiceTasks[0].rawLmsStatus = "RE_SUBMITTED";
        scoreMatrixRepo.save(CLASS_ID, v2Matrix);
        const staleAppReq = new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({
            classId: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            submissionId: "SUB_HW1_S1",
            studentId: "STU_01",
            fileHash: afterDraft.fileHash,
            feedbackHtml: draftFeedback,
            decision: "GRADE",
            teacherOverrideScore: null,
            criteriaGrades: critV1,
          }),
        });
        const staleAppRes = await approveSubmissionsRoute(staleAppReq);
        assert.equal(staleAppRes.status, 409, "Approving against newer LMS matrix version must return 409 Stale Conflict");
      } finally {
        (SubmissionDownloader as any).downloadViaPresignedUrl = origDlPresigned;
        seedBaseDb(); // restore standard scoreMatrix for subsequent tests
      }

      // 11b. Student resubmits BEFORE write run with same submissionId (RE_SUBMITTED, count 1->2, A.py->B.py)
      resetMockServer();
      findSubCallsAfterMutation = 0;
      browserGetPageCalls = 0;
      const fpA = computeLmsAttachmentsFingerprint(["uploads/1001-A.py"])!;
      const subS1Mock = mockSubmissions.find((s) => s.id === "SUB_HW1_S1")!;
      // Live LMS already has the student's resubmitted v2 work!
      subS1Mock.status = "RE_SUBMITTED";
      subS1Mock.submittedCount = 2;
      subS1Mock.submittedAt = "2026-12-08T09:15:00.000Z";
      subS1Mock.content = { attachments: ["uploads/2002-B.py"], type: "UPLOAD_FILE" };

      // Local SQLite still holds the old approved score (45) for v1 (A.py, count 1)
      seedApprovedSub({
        submissionId: "SUB_HW1_S1",
        studentId: "STU_01",
        sessionId: `${CLASS_ID}_SESS_01`,
        score: 45,
        feedbackHtml: "<p>Bản cũ A.py mới hoàn thành một phần (45đ).</p>",
        lmsSubmittedCount: 1,
        lmsSubmittedAt: "2026-12-08T08:00:00.000Z",
        lmsAttachmentsFingerprint: fpA,
        lmsSubmissionStatus: "SUBMITTED",
      });

      const resPreBatchStale = await HomeworkGradeWorker.saveApprovedGrades({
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
      assert.equal(browserGetPageCalls, 0, "Pre-batch version mismatch must NEVER launch Playwright");
      assert.equal(
        capturedCalls.filter(
          (c) => c.operationName === "MarkStudentSubmission" || c.operationName === "RequestRedoSubmission"
        ).length,
        0,
        "Pre-batch resubmission MUST send ZERO write mutations"
      );
      assert.equal(resPreBatchStale.verifiedCount, 0);
      assert.equal(resPreBatchStale.savedCount, 0);
      assert.equal(resPreBatchStale.failedCount, 1);
      assert.ok(
        resPreBatchStale.results[0].error?.includes("[LMS Version Changed]"),
        "Error must clearly report [LMS Version Changed] requiring re-download & re-approval"
      );
      const dbAfterPreBatchStale = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
      assert.equal(dbAfterPreBatchStale.status, "PENDING", "Stale approval must be invalidated to PENDING");
      assert.equal(dbAfterPreBatchStale.parseStatus, "PENDING", "Stale record must require re-download (parseStatus=PENDING)");
      assert.equal(dbAfterPreBatchStale.contentHash, "", "Stale contentHash must be cleared to block retry");
      assert.equal(subS1Mock.status, "RE_SUBMITTED", "Mock LMS must remain untouched");

      // Second save call must also send 0 write mutations
      const resPreBatchRetry = await HomeworkGradeWorker.saveApprovedGrades({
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
      assert.equal(resPreBatchRetry.savedCount, 0);
      assert.equal(
        capturedCalls.filter(
          (c) => c.operationName === "MarkStudentSubmission" || c.operationName === "RequestRedoSubmission"
        ).length,
        0,
        "Retry after version mismatch must STILL send 0 write mutations"
      );

      // 11c. Student resubmits MID-BATCH while another student is being graded!
      resetMockServer();
      findSubCallsAfterMutation = 0;
      browserGetPageCalls = 0;
      const fpS1 = computeLmsAttachmentsFingerprint(["uploads/1010-S1_A.py"])!;
      const fpS2 = computeLmsAttachmentsFingerprint(["uploads/1020-S2_A.py"])!;
      const mS1 = mockSubmissions.find((s) => s.id === "SUB_HW1_S1")!;
      const mS2 = mockSubmissions.find((s) => s.id === "SUB_HW1_S2")!;
      mS1.status = "SUBMITTED";
      mS1.submittedCount = 1;
      mS1.submittedAt = "2026-12-08T08:00:00.000Z";
      mS1.content = { attachments: ["uploads/1010-S1_A.py"], type: "UPLOAD_FILE" };
      mS2.status = "SUBMITTED";
      mS2.submittedCount = 1;
      mS2.submittedAt = "2026-12-08T08:00:00.000Z";
      mS2.content = { attachments: ["uploads/1020-S2_A.py"], type: "UPLOAD_FILE" };

      seedApprovedSub({
        submissionId: "SUB_HW1_S1",
        studentId: "STU_01",
        sessionId: `${CLASS_ID}_SESS_01`,
        score: 92,
        feedbackHtml: "<p>Bài S1 làm tốt lắm (92đ).</p>",
        lmsSubmittedCount: 1,
        lmsSubmittedAt: "2026-12-08T08:00:00.000Z",
        lmsAttachmentsFingerprint: fpS1,
        lmsSubmissionStatus: "SUBMITTED",
      });
      seedApprovedSub({
        submissionId: "SUB_HW1_S2",
        studentId: "STU_02",
        sessionId: `${CLASS_ID}_SESS_01`,
        score: 50,
        feedbackHtml: "<p>Bài S2 bản cũ mới đạt 50đ.</p>",
        lmsSubmittedCount: 1,
        lmsSubmittedAt: "2026-12-08T08:00:00.000Z",
        lmsAttachmentsFingerprint: fpS2,
        lmsSubmissionStatus: "SUBMITTED",
      });
      // Ensure other session 1 rows are PENDING
      seedApprovedSub({ submissionId: "SUB_HW1_S3_REDO_LOCKED", studentId: "STU_03", sessionId: `${CLASS_ID}_SESS_01`, score: 50, status: "PENDING", feedbackHtml: "<p>x</p>" });
      seedApprovedSub({ submissionId: "SUB_HW1_S4_NOT_SUB", studentId: "STU_04", sessionId: `${CLASS_ID}_SESS_01`, score: 50, status: "PENDING", feedbackHtml: "<p>x</p>" });
      seedApprovedSub({ submissionId: "SUB_HW1_INACTIVE", studentId: "STU_INACTIVE", sessionId: `${CLASS_ID}_SESS_01`, score: 50, status: "PENDING", feedbackHtml: "<p>x</p>" });

      // While S1 is being graded, S2 resubmits on LMS mid-batch!
      serverBehavior.onAfterMutationBeforeReadback = (_op, mutatedSubId) => {
        if (mutatedSubId === "SUB_HW1_S1") {
          mS2.status = "RE_SUBMITTED";
          mS2.submittedCount = 2;
          mS2.submittedAt = "2026-12-08T09:45:00.000Z";
          mS2.content = { attachments: ["uploads/2020-S2_B.py"], type: "UPLOAD_FILE" };
        }
      };

      const resMidBatch = await HomeworkGradeWorker.saveApprovedGrades({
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
      assert.equal(resMidBatch.verifiedCount, 1, "Unchanged S1 must still be VERIFIED");
      assert.equal(resMidBatch.failedCount, 1, "Mid-batch changed S2 must fail closed");
      assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "VERIFIED");
      assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S2")?.status, "PENDING");
      assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S2")?.contentHash, "");
      const midBatchMarkCalls = capturedCalls.filter((c) => c.operationName === "MarkStudentSubmission");
      assert.equal(midBatchMarkCalls.length, 1, "Only S1 should receive MarkStudentSubmission");
      assert.equal(midBatchMarkCalls[0].variables.payload.id, "SUB_HW1_S1");
      assert.equal(
        capturedCalls.some(
          (c) =>
            (c.operationName === "MarkStudentSubmission" || c.operationName === "RequestRedoSubmission") &&
            c.variables?.payload?.id === "SUB_HW1_S2"
        ),
        false,
        "Mid-batch resubmitted S2 MUST receive ZERO write mutations"
      );

      // 11d. P1-01 #2: Legacy APPROVED rows missing LMS version fields MUST FAIL CLOSED (0 write mutations!)
      //      even if student resubmitted B before the write run, and re-download populates fresh version fields
      //      without blindly preserving unversioned legacy approval!
      resetMockServer();
      findSubCallsAfterMutation = 0;
      browserGetPageCalls = 0;
      const mS1Leg = mockSubmissions.find((s) => s.id === "SUB_HW1_S1")!;
      mS1Leg.status = "RE_SUBMITTED";
      mS1Leg.submittedCount = 2;
      mS1Leg.submittedAt = "2026-12-08T10:30:00.000Z";
      mS1Leg.content = { attachments: ["uploads/2020-Legacy_B.py"] };

      seedApprovedSub({
        submissionId: "SUB_HW1_S1",
        studentId: "STU_01",
        sessionId: `${CLASS_ID}_SESS_01`,
        score: 42,
        feedbackHtml: "<p>Bản duyệt legacy (chưa có cột version) chấm 42đ.</p>",
        legacyUnversioned: true,
      });
      const seededLegacyRec = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
      assert.equal(seededLegacyRec.lmsSubmittedCount, null);
      assert.equal(seededLegacyRec.lmsSubmittedAt, null);
      assert.equal(seededLegacyRec.lmsAttachmentsFingerprint, null);

      const resLegacyFailClosed = await HomeworkGradeWorker.saveApprovedGrades({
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
      assert.equal(browserGetPageCalls, 0, "Legacy unversioned row must NOT fall back to Playwright");
      assert.equal(
        capturedCalls.filter(
          (c) =>
            c.operationName === "MarkStudentSubmission" ||
            c.operationName === "RequestRedoSubmission"
        ).length,
        0,
        "Legacy unversioned APPROVED row MUST send STRICTLY 0 write mutations!"
      );
      assert.equal(resLegacyFailClosed.savedCount, 0);
      assert.equal(resLegacyFailClosed.verifiedCount, 0);
      assert.equal(resLegacyFailClosed.failedCount, 1);
      assert.ok(
        resLegacyFailClosed.results[0].error?.includes("[LMS Version Required]"),
        `Error must clearly require re-download & re-approval: ${resLegacyFailClosed.results[0].error}`
      );
      const dbAfterLegacyBlock = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
      assert.equal(dbAfterLegacyBlock.status, "PENDING", "Legacy approval must be invalidated");
      assert.equal(dbAfterLegacyBlock.contentHash, "", "Legacy contentHash must be cleared");
      assert.equal(mS1Leg.status, "RE_SUBMITTED", "Live LMS resubmission B must remain untouched");

      // Re-downloading a legacy unversioned APPROVED row (even with identical fileHash!) MUST populate
      // fresh version fields and NOT blindly preserve legacy APPROVED without re-approval!
      const origDlLegacy = (SubmissionDownloader as any).downloadViaPresignedUrl;
      const legacyBuf = Buffer.from("print('legacy same bytes')\n", "utf8");
      const legacyHash = (await import("node:crypto")).createHash("sha256").update(legacyBuf).digest("hex");
      (SubmissionDownloader as any).downloadViaPresignedUrl = async () => legacyBuf;
      try {
        const legacyReDlRec: any = {
          classId: CLASS_ID,
          sessionId: `${CLASS_ID}_SESS_01`,
          studentId: "STU_01",
          submissionId: "SUB_HW1_S1",
          originalFileName: "legacy.py",
          localFilePath: "",
          fileHash: legacyHash,
          parseStatus: "PARSED",
          parseErrorReason: null,
          criteriaGradesJson: JSON.stringify([
            { criterionId: "C1", earnedPoints: 80, maxPoints: 100, evidenceSnippet: "ok", deductionReason: "ok" },
          ]),
          calculatedScore: 80,
          teacherOverrideScore: 80,
          decision: "GRADE",
          feedbackHtml: "<p>Legacy approved feedback.</p>",
          contentHash: "",
          status: "APPROVED",
          verifiedAt: null,
          errorMessage: null,
          lmsSubmittedCount: null,
          lmsSubmittedAt: null,
          lmsAttachmentsFingerprint: null,
          lmsSubmissionStatus: null,
        };
        legacyReDlRec.contentHash = computeHomeworkContentHash(legacyReDlRec);
        homeworkSubmissionRepo.upsert(legacyReDlRec);
        assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "APPROVED");

        const legacyMatrix = {
          success: true,
          classId: CLASS_ID,
          classCode: CLASS_ID,
          lmsClassId: LMS_CLASS_ID,
          scrapedAt: "2026-12-08T10:35:00.000Z",
          columns: [
            {
              columnId: LESSON_HW1,
              lessonId: LESSON_HW1,
              title: "Homework 1 - Cơ bản",
              sessionNumber: 1,
              colIndex: 0,
              lessonType: "REVIEW_AND_PRACTICE",
            },
          ],
          rows: [
            {
              studentId: "STU_01",
              studentUid: "UID_01",
              fullName: "Nguyễn Minh Anh",
              isActive: true,
              cells: {
                [LESSON_HW1]: {
                  columnId: LESSON_HW1,
                  lessonId: LESSON_HW1,
                  sessionNumber: 1,
                  status: "SUBMITTED_UNGRADED" as const,
                  score: null,
                  maxScore: 100,
                  submissionId: "SUB_HW1_S1",
                  attachments: ["uploads/3001-legacy.py"],
                  submittedAt: "2026-12-08T10:30:00.000Z",
                  submittedCount: 2,
                  rawLmsStatus: "RE_SUBMITTED",
                  rawText: "Chưa chấm",
                  practiceTasks: [
                    {
                      submissionId: "SUB_HW1_S1",
                      category: "PRACTICE_TASK1",
                      taskIndex: 1,
                      status: "SUBMITTED_UNGRADED" as const,
                      score: null,
                      attachments: ["uploads/3001-legacy.py"],
                      teacherNote: "",
                      submittedAt: "2026-12-08T10:30:00.000Z",
                      submittedCount: 2,
                      rawLmsStatus: "RE_SUBMITTED",
                    },
                  ],
                },
              },
            },
          ],
        };
        scoreMatrixRepo.save(CLASS_ID, legacyMatrix as any);
        const dlLegRes = await SubmissionDownloader.downloadLessonSubmissions({
          classId: CLASS_ID,
          classCode: CLASS_ID,
          sessionId: `${CLASS_ID}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          sessionNumber: 1,
          studentId: "STU_01",
          forceScrapeMatrix: false,
        });
        assert.equal(dlLegRes.success, true);
        const afterLegDl = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
        assert.equal(afterLegDl.lmsSubmittedCount, 2, "Must populate fresh lmsSubmittedCount (NOT strip to null!)");
        assert.equal(afterLegDl.lmsSubmittedAt, "2026-12-08T10:30:00.000Z", "Must populate fresh lmsSubmittedAt");
        assert.equal(
          afterLegDl.lmsAttachmentsFingerprint,
          computeLmsAttachmentsFingerprint(["uploads/3001-legacy.py"]),
          "Must populate fresh lmsAttachmentsFingerprint"
        );
        assert.notEqual(
          afterLegDl.status,
          "APPROVED",
          "Must NOT blindly preserve unversioned legacy APPROVED without re-approval!"
        );
        assert.equal(afterLegDl.contentHash, "", "Must clear legacy contentHash to require re-approval");
      } finally {
        (SubmissionDownloader as any).downloadViaPresignedUrl = origDlLegacy;
        seedBaseDb();
      }

      // 11e. Readback version drift (resubmitted in-flight between mutation & Layer 2 readback) -> NOT VERIFIED
      resetMockServer();
      findSubCallsAfterMutation = 0;
      browserGetPageCalls = 0;
      const mS1Rb = mockSubmissions.find((s) => s.id === "SUB_HW1_S1")!;
      mS1Rb.status = "SUBMITTED";
      mS1Rb.submittedCount = 1;
      mS1Rb.submittedAt = "2026-12-08T08:00:00.000Z";
      mS1Rb.content = { attachments: ["uploads/1010-A.py"] };
      seedApprovedSub({
        submissionId: "SUB_HW1_S1",
        studentId: "STU_01",
        sessionId: `${CLASS_ID}_SESS_01`,
        score: 80,
        feedbackHtml: "<p>Bài S1 80đ.</p>",
        lmsSubmittedCount: 1,
        lmsSubmittedAt: "2026-12-08T08:00:00.000Z",
        lmsAttachmentsFingerprint: computeLmsAttachmentsFingerprint(["uploads/1010-A.py"])!,
        lmsSubmissionStatus: "SUBMITTED",
      });
      serverBehavior.mutateReadbackTamper = (s) =>
        s.id === "SUB_HW1_S1"
          ? { submittedCount: 2, content: { attachments: ["uploads/2099-B.py"] } }
          : null;
      const resRbVersion = await HomeworkGradeWorker.saveApprovedGrades({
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
      assert.equal(resRbVersion.verifiedCount, 0, "Readback version drift must NEVER mark VERIFIED");
      assert.equal(resRbVersion.failedCount, 1);
      assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "PENDING");
      assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.contentHash, "");
    }
    console.log("  -> [GAPI-11] PASS");

    // -------------------------------------------------------------------------
    // [GAPI-12] P2-04: Legacy LMS fallback query omitting `note` after MARKED
    //           -> PENDING_VERIFICATION (NOT auto-retryable FAILED), 0 duplicate writes,
    //              read-only re-verification on retry + pre-write note readability guard
    // -------------------------------------------------------------------------
    console.log("\n[GAPI-12] Testing P2-04 legacy fallback without `note` & read-only re-verification...");
    {
      // 12a. Primary succeeds pre-write -> MarkStudentSubmission saves MARKED ->
      //      Layer 2 readback fails primary + LegacyWithNote -> falls back to Legacy WITHOUT `note`
      resetMockServer();
      findSubCallsAfterMutation = 0;
      browserGetPageCalls = 0;
      serverBehavior.failPrimaryQueryAfterMutation = true;
      serverBehavior.failLegacyWithNoteQuery = true;

      seedApprovedSub({
        submissionId: "SUB_HW1_S1",
        studentId: "STU_01",
        sessionId: `${CLASS_ID}_SESS_01`,
        score: 88,
        feedbackHtml: "<p>Thầy khen con làm tốt 88đ, giữ phong độ nhé!</p>",
      });

      // Run 1: dispatches MarkStudentSubmission once; readback falls back to legacy without `note`
      const resP24Run1 = await HomeworkGradeWorker.saveApprovedGrades({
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
      assert.equal(browserGetPageCalls, 0, "Post-write legacy readback must NEVER launch Playwright");
      assert.equal(resP24Run1.savedCount, 1, "Mutation DID save on LMS");
      assert.equal(resP24Run1.verifiedCount, 0, "Must NOT mark VERIFIED when note was unreadable");
      assert.equal(resP24Run1.pendingVerificationCount, 1, "Must report pendingVerificationCount=1 cleanly");
      assert.equal(resP24Run1.failedCount, 0, "PENDING_VERIFICATION must NOT be confused with a hard write failure");
      assert.equal(resP24Run1.results[0]?.pendingVerification, true);
      assert.equal(
        capturedCalls.filter((c) => c.operationName === "MarkStudentSubmission").length,
        1,
        "Run 1 must dispatch exactly 1 MarkStudentSubmission"
      );
      assert.ok(
        capturedCalls.some((c) => c.operationName === "FindStudentSubmissionByClassLegacy"),
        "Run 1 readback must have fallen back to FindStudentSubmissionByClassLegacy"
      );
      const dbAfterRun1 = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
      assert.equal(
        dbAfterRun1.status,
        "PENDING_VERIFICATION",
        "Must store PENDING_VERIFICATION (NEVER auto-retryable FAILED!)"
      );
      assert.notEqual(dbAfterRun1.status, "FAILED");
      assert.ok(dbAfterRun1.contentHash, "PENDING_VERIFICATION must retain contentHash for read-only verification");
      assert.ok(dbAfterRun1.errorMessage?.includes("[Unverified Readback]"));

      // Regression guard: calling approveAll (to approve another student S2) or single approve on S1
      // while S1 is PENDING_VERIFICATION MUST NOT overwrite S1 back to APPROVED!
      const s2DraftCrit = [
        {
          criterionId: "CRIT_1",
          criterionName: "Chức năng",
          earnedPoints: 77,
          maxPoints: 100,
          evidenceSnippet: "print('s2')",
          deductionReason: "Khá tốt",
        },
      ];
      const s2DraftFeedback = "<p>Minh Anh S2 làm bài khá tốt 77đ.</p>";
      homeworkSubmissionRepo.upsert({
        classId: CLASS_ID,
        sessionId: `${CLASS_ID}_SESS_01`,
        studentId: "STU_02",
        submissionId: "SUB_HW1_S2",
        originalFileName: "s2.py",
        localFilePath: "",
        fileHash: "fh_SUB_HW1_S2_pending_test",
        parseStatus: "PARSED",
        parseErrorReason: null,
        criteriaGradesJson: JSON.stringify(s2DraftCrit),
        calculatedScore: 77,
        teacherOverrideScore: null,
        decision: "GRADE",
        feedbackHtml: s2DraftFeedback,
        contentHash: "",
        status: "WAITING_APPROVAL",
        verifiedAt: null,
        errorMessage: null,
        _freshlyGraded: true,
      } as any);

      const s1Crit = JSON.parse(dbAfterRun1.criteriaGradesJson || "[]");
      const approveAllDuringPendingReq = new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
        method: "POST",
        headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
        body: JSON.stringify({
          classId: CLASS_ID,
          sessionId: `${CLASS_ID}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          approveAll: true,
          reviewedSubmissions: [
            {
              submissionId: "SUB_HW1_S1",
              fileHash: dbAfterRun1.fileHash,
              submissionVersionToken: computeSubmissionVersionToken(dbAfterRun1),
              lmsSubmittedCount: dbAfterRun1.lmsSubmittedCount,
              lmsSubmittedAt: dbAfterRun1.lmsSubmittedAt,
              lmsAttachmentsFingerprint: dbAfterRun1.lmsAttachmentsFingerprint,
              feedbackHtml: dbAfterRun1.feedbackHtml,
              decision: dbAfterRun1.decision,
              teacherOverrideScore: dbAfterRun1.teacherOverrideScore,
              criteriaGrades: s1Crit,
            },
            {
              submissionId: "SUB_HW1_S2",
              fileHash: "fh_SUB_HW1_S2_pending_test",
              submissionVersionToken: computeSubmissionVersionToken(
                homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S2")!
              ),
              feedbackHtml: s2DraftFeedback,
              decision: "GRADE",
              teacherOverrideScore: null,
              criteriaGrades: s2DraftCrit,
            },
          ],
        }),
      });
      const approveAllDuringPendingRes = await approveSubmissionsRoute(approveAllDuringPendingReq);
      assert.equal(approveAllDuringPendingRes.status, 200);
      const approveAllDuringPendingJson = await approveAllDuringPendingRes.json();
      assert.ok(
        approveAllDuringPendingJson.data.approvedIds.includes("SUB_HW1_S2"),
        "approveAll must still approve other eligible student S2"
      );
      assert.ok(
        !approveAllDuringPendingJson.data.approvedIds.includes("SUB_HW1_S1"),
        "approveAll must NOT re-approve PENDING_VERIFICATION S1"
      );
      assert.ok(
        approveAllDuringPendingJson.data.skippedIds.some(
          (x: any) => x.submissionId === "SUB_HW1_S1" && String(x.reason).includes("PENDING_VERIFICATION")
        ),
        "approveAll must report PENDING_VERIFICATION S1 in skippedIds"
      );
      assert.equal(
        homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status,
        "PENDING_VERIFICATION",
        "approveAll must preserve S1 as PENDING_VERIFICATION (NEVER flip back to APPROVED)"
      );

      const singleApproveDuringPendingReq = new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
        method: "POST",
        headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
        body: JSON.stringify({
          classId: CLASS_ID,
          sessionId: `${CLASS_ID}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          submissionId: "SUB_HW1_S1",
          studentId: "STU_01",
          fileHash: dbAfterRun1.fileHash,
          submissionVersionToken: computeSubmissionVersionToken(dbAfterRun1),
          lmsSubmittedCount: dbAfterRun1.lmsSubmittedCount,
          lmsSubmittedAt: dbAfterRun1.lmsSubmittedAt,
          lmsAttachmentsFingerprint: dbAfterRun1.lmsAttachmentsFingerprint,
          feedbackHtml: dbAfterRun1.feedbackHtml,
          decision: dbAfterRun1.decision,
          teacherOverrideScore: dbAfterRun1.teacherOverrideScore,
          criteriaGrades: s1Crit,
        }),
      });
      const singleApproveDuringPendingRes = await approveSubmissionsRoute(singleApproveDuringPendingReq);
      assert.equal(
        singleApproveDuringPendingRes.status,
        409,
        "Single approve on unchanged PENDING_VERIFICATION S1 must return 409"
      );
      assert.equal(
        homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status,
        "PENDING_VERIFICATION",
        "Single approve must keep S1 in PENDING_VERIFICATION"
      );
      // Reset S2 back to PENDING so Run 2/3 isolate S1 cleanly
      seedApprovedSub({
        submissionId: "SUB_HW1_S2",
        studentId: "STU_02",
        sessionId: `${CLASS_ID}_SESS_01`,
        score: 77,
        status: "PENDING",
        feedbackHtml: s2DraftFeedback,
      });

      // Run 2 (Retry while primary STILL fails -> still legacy without `note`):
      // MUST NOT send a second MarkStudentSubmission mutation!
      serverBehavior.failPrimaryQuery = true;
      serverBehavior.failLegacyWithNoteQuery = true;
      const resP24Run2 = await HomeworkGradeWorker.saveApprovedGrades({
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
      assert.equal(browserGetPageCalls, 0, "PENDING_VERIFICATION retry must NEVER launch Playwright");
      assert.equal(
        capturedCalls.filter((c) => c.operationName === "MarkStudentSubmission").length,
        1,
        "Retry on PENDING_VERIFICATION MUST NOT send a second MarkStudentSubmission mutation!"
      );
      assert.equal(resP24Run2.savedCount, 0);
      assert.equal(resP24Run2.verifiedCount, 0);
      assert.equal(resP24Run2.pendingVerificationCount, 1);
      assert.equal(resP24Run2.failedCount, 0);
      assert.equal(
        homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status,
        "PENDING_VERIFICATION",
        "Must stay PENDING_VERIFICATION while note remains unreadable"
      );

      // Run 3 (Retry after primary query RECOVERS):
      // Read-only re-verification verifies MARKED + score + note and promotes directly to VERIFIED with 0 new mutations!
      serverBehavior.failPrimaryQuery = false;
      serverBehavior.failPrimaryQueryAfterMutation = false;
      const resP24Run3 = await HomeworkGradeWorker.saveApprovedGrades({
        classId: CLASS_ID,
        classCode: CLASS_ID,
        sessionId: `${CLASS_ID}_SESS_01`,
        lessonId: LESSON_HW1,
        lessonKind: "HOMEWORK",
        submissionId: "SUB_HW1_S1",
        verifyOnly: true,
        preferApiWrite: true,
        graphqlEndpoint: mockGraphqlUrl,
        authTokenOverride: MOCK_TOKEN,
      });
      assert.equal(browserGetPageCalls, 0);
      assert.equal(
        capturedCalls.filter((c) => c.operationName === "MarkStudentSubmission").length,
        1,
        "Read-only re-verification MUST send 0 new MarkStudentSubmission mutations (still 1 total!)"
      );
      assert.equal(resP24Run3.savedCount, 0);
      assert.equal(resP24Run3.verifiedCount, 1, "Read-only re-verification must promote to VERIFIED once note is readable");
      assert.equal(resP24Run3.pendingVerificationCount, 0);
      assert.equal(resP24Run3.failedCount, 0);
      assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "VERIFIED");

      // 12b. When primary fails but server supports LegacyWithNote, `note` IS read and verification succeeds cleanly
      resetMockServer();
      findSubCallsAfterMutation = 0;
      browserGetPageCalls = 0;
      serverBehavior.failPrimaryQuery = true;
      serverBehavior.supportLegacyWithNoteQuery = true;
      seedApprovedSub({
        submissionId: "SUB_HW1_S1",
        studentId: "STU_01",
        sessionId: `${CLASS_ID}_SESS_01`,
        score: 93,
        feedbackHtml: "<p>Kiểm tra fallback LegacyWithNote hoạt động trơn tru 93đ.</p>",
      });
      const resLegNote = await HomeworkGradeWorker.saveApprovedGrades({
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
      assert.equal(browserGetPageCalls, 0);
      assert.equal(resLegNote.verifiedCount, 1);
      assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "VERIFIED");
      assert.ok(
        capturedCalls.some((c) => c.operationName === "FindStudentSubmissionByClassLegacyWithNote"),
        "Must attempt FindStudentSubmissionByClassLegacyWithNote before falling back to schema without note"
      );

      // 12c. Pre-write check: if ONLY legacy query WITHOUT `note` works BEFORE writing,
      //      block writing BEFORE sending any MarkStudentSubmission mutation!
      resetMockServer();
      findSubCallsAfterMutation = 0;
      browserGetPageCalls = 0;
      serverBehavior.failPrimaryQuery = true;
      serverBehavior.failLegacyWithNoteQuery = true;
      seedApprovedSub({
        submissionId: "SUB_HW1_S1",
        studentId: "STU_01",
        sessionId: `${CLASS_ID}_SESS_01`,
        score: 81,
        feedbackHtml: "<p>Kiểm tra chặn ghi trước khi mutation nếu không đọc được note.</p>",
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
      assert.equal(
        capturedCalls.filter((c) => c.operationName === "MarkStudentSubmission").length,
        0,
        "Pre-write note readability guard must send 0 MarkStudentSubmission mutations when note is unreadable"
      );
      assert.equal(browserGetPageCalls, 1, "Pre-write unreadable note cleanly falls back to Playwright before mutating");
    }
    console.log("  -> [GAPI-12] PASS");

    // -------------------------------------------------------------------------
    // [GAPI-13] P1-01 #1: Stale Tab 1 save draft / approve (single, manual PARSE_ERROR,
    //           approveAll) after Tab 2 downloads resubmission B -> strictly HTTP 409 / skipped!
    // -------------------------------------------------------------------------
    console.log("\n[GAPI-13] Testing P1-01 #1 stale-tab draft save & approve rejection (409)...");
    {
      resetMockServer();
      seedBaseDb();
      const fpA = computeLmsAttachmentsFingerprint(["uploads/1001-vA.py"])!;
      const fpB = computeLmsAttachmentsFingerprint(["uploads/2002-vB.py"])!;
      const critA = [
        {
          criterionId: "CRIT_1",
          criterionName: "Chức năng",
          earnedPoints: 83,
          maxPoints: 100,
          evidenceSnippet: "print('vA')",
          deductionReason: "Tốt",
        },
      ];
      // Step 1: Version A downloaded & stored in DB
      homeworkSubmissionRepo.upsert({
        classId: CLASS_ID,
        sessionId: `${CLASS_ID}_SESS_01`,
        studentId: "STU_01",
        submissionId: "SUB_HW1_S1",
        originalFileName: "vA.py",
        localFilePath: "",
        fileHash: "hash_version_A",
        parseStatus: "PARSED",
        parseErrorReason: null,
        criteriaGradesJson: JSON.stringify(critA),
        calculatedScore: 83,
        teacherOverrideScore: null,
        decision: "GRADE",
        feedbackHtml: "<p>Nhận xét bản A (83đ).</p>",
        contentHash: "",
        status: "WAITING_APPROVAL",
        verifiedAt: null,
        errorMessage: null,
        lmsSubmittedCount: 1,
        lmsSubmittedAt: "2026-12-08T08:00:00.000Z",
        lmsAttachmentsFingerprint: fpA,
        lmsSubmissionStatus: "SUBMITTED",
        _freshlyGraded: true,
      } as any);

      // Step 2: Tab 1 opens GET /api/homework-grader/submissions and caches version A token
      const getTab1Res = await getSubmissionsRoute(
        new Request(
          `http://127.0.0.1:3000/api/homework-grader/submissions?classId=${CLASS_ID}&sessionId=${CLASS_ID}_SESS_01&lessonId=${LESSON_HW1}&lessonKind=HOMEWORK`,
          { headers: { host: "127.0.0.1:3000" } }
        )
      );
      assert.equal(getTab1Res.status, 200);
      const tab1Json = await getTab1Res.json();
      const tab1SubA = tab1Json.data.submissions.find((s: any) => s.submissionId === "SUB_HW1_S1");
      assert.ok(tab1SubA?.submissionVersionToken, "GET /submissions must return submissionVersionToken");
      assert.equal(tab1SubA.lmsSubmittedCount, 1);
      assert.equal(tab1SubA.lmsAttachmentsFingerprint, fpA);

      // Step 3: Tab 2 downloads resubmission B (same submissionId, submittedCount=2, even SAME fileHash!)
      homeworkSubmissionRepo.upsert({
        classId: CLASS_ID,
        sessionId: `${CLASS_ID}_SESS_01`,
        studentId: "STU_01",
        submissionId: "SUB_HW1_S1",
        originalFileName: "vB.py",
        localFilePath: "",
        fileHash: "hash_version_A", // even identical file bytes, only LMS count/at/fp changed!
        parseStatus: "PARSED",
        parseErrorReason: null,
        criteriaGradesJson: "[]",
        calculatedScore: 0,
        teacherOverrideScore: null,
        decision: "GRADE",
        feedbackHtml: "",
        contentHash: "",
        status: "PENDING",
        verifiedAt: null,
        errorMessage: null,
        lmsSubmittedCount: 2,
        lmsSubmittedAt: "2026-12-08T09:00:00.000Z",
        lmsAttachmentsFingerprint: fpB,
        lmsSubmissionStatus: "RE_SUBMITTED",
      });

      // Step 4a: Stale Tab 1 saves draft with token A -> MUST return 409 [Stale Conflict] & NOT overwrite B!
      const staleDraftWithTokenA = await postSubmissionDraftRoute(
        new Request("http://127.0.0.1:3000/api/homework-grader/submissions", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({
            classId: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            studentId: "STU_01",
            submissionId: "SUB_HW1_S1",
            fileHash: tab1SubA.fileHash,
            submissionVersionToken: tab1SubA.submissionVersionToken,
            lmsSubmittedCount: tab1SubA.lmsSubmittedCount,
            lmsSubmittedAt: tab1SubA.lmsSubmittedAt,
            lmsAttachmentsFingerprint: tab1SubA.lmsAttachmentsFingerprint,
            teacherOverrideScore: 83,
            decision: "GRADE",
            feedbackHtml: "<p>Điểm 83 bản A từ Tab 1 cũ.</p>",
          }),
        })
      );
      assert.equal(staleDraftWithTokenA.status, 409, "Stale Tab 1 draft save with old token A MUST return 409");

      // Step 4b: Stale Tab 1 saves draft OMITTING version token/lms* against versioned DB row B -> MUST return 409!
      const staleDraftVersionless = await postSubmissionDraftRoute(
        new Request("http://127.0.0.1:3000/api/homework-grader/submissions", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({
            classId: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            studentId: "STU_01",
            submissionId: "SUB_HW1_S1",
            teacherOverrideScore: 83,
            decision: "GRADE",
            feedbackHtml: "<p>Điểm 83 không gửi token từ Tab 1 cũ.</p>",
          }),
        })
      );
      assert.equal(staleDraftVersionless.status, 409, "Versionless draft save against versioned DB row B MUST return 409");
      const dbStillB = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
      assert.equal(dbStillB.lmsSubmittedCount, 2);
      assert.equal(dbStillB.teacherOverrideScore, null, "DB row B must NOT receive stale Tab 1 score 83!");
      assert.equal(dbStillB.feedbackHtml, "", "DB row B must NOT receive stale Tab 1 feedback!");

      // Step 4c: Stale Tab 1 calls single approve (with old token A AND versionless) -> MUST return 409!
      // Put a draft on B first so feedback/score match, testing pure version-token rejection on approve
      const tokenB = computeSubmissionVersionToken(dbStillB);
      const validDraftB = await postSubmissionDraftRoute(
        new Request("http://127.0.0.1:3000/api/homework-grader/submissions", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({
            classId: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            studentId: "STU_01",
            submissionId: "SUB_HW1_S1",
            fileHash: dbStillB.fileHash,
            submissionVersionToken: tokenB,
            lmsSubmittedCount: 2,
            lmsSubmittedAt: "2026-12-08T09:00:00.000Z",
            lmsAttachmentsFingerprint: fpB,
            teacherOverrideScore: 95,
            decision: "GRADE",
            feedbackHtml: "<p>Nhận xét bản B (95đ).</p>",
          }),
        })
      );
      assert.equal(validDraftB.status, 200);
      const validDraftBJson = await validDraftB.json();
      assert.equal(validDraftBJson.data.submissionVersionToken, tokenB);

      const staleSingleApp = await approveSubmissionsRoute(
        new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({
            classId: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            studentId: "STU_01",
            submissionId: "SUB_HW1_S1",
            fileHash: tab1SubA.fileHash,
            submissionVersionToken: tab1SubA.submissionVersionToken,
            lmsSubmittedCount: 1,
            feedbackHtml: "<p>Nhận xét bản B (95đ).</p>",
            decision: "GRADE",
            teacherOverrideScore: 95,
            criteriaGrades: [],
          }),
        })
      );
      assert.equal(staleSingleApp.status, 409, "Single approve with stale version token A MUST return 409");

      const versionlessSingleApp = await approveSubmissionsRoute(
        new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({
            classId: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            studentId: "STU_01",
            submissionId: "SUB_HW1_S1",
            fileHash: dbStillB.fileHash,
            feedbackHtml: "<p>Nhận xét bản B (95đ).</p>",
            decision: "GRADE",
            teacherOverrideScore: 95,
            criteriaGrades: [],
          }),
        })
      );
      assert.equal(versionlessSingleApp.status, 409, "Versionless single approve against versioned row B MUST return 409");

      // Step 4d: Stale approveAll (old token A or versionless) MUST skip with [Stale Conflict]
      const staleApproveAll = await approveSubmissionsRoute(
        new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({
            classId: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            approveAll: true,
            reviewedSubmissions: [
              {
                submissionId: "SUB_HW1_S1",
                fileHash: tab1SubA.fileHash,
                submissionVersionToken: tab1SubA.submissionVersionToken,
                feedbackHtml: "<p>Nhận xét bản B (95đ).</p>",
                decision: "GRADE",
                teacherOverrideScore: 95,
                criteriaGrades: [],
              },
            ],
          }),
        })
      );
      assert.equal(staleApproveAll.status, 200);
      const staleAllJson = await staleApproveAll.json();
      assert.equal(staleAllJson.data.approvedIds.includes("SUB_HW1_S1"), false);
      assert.ok(
        staleAllJson.data.skippedIds.some(
          (x: any) => x.submissionId === "SUB_HW1_S1" && String(x.reason).includes("[Stale Conflict]")
        ),
        "approveAll with stale token A must skip with [Stale Conflict]"
      );
      assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "WAITING_APPROVAL");

      // Step 4e: Manual PARSE_ERROR approve with stale token A OR versionless against versioned B MUST return 409!
      homeworkSubmissionRepo.upsert({
        ...homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!,
        parseStatus: "PARSE_ERROR",
        parseErrorReason: "Corrupt docx B",
        status: "PENDING",
        contentHash: "",
      });
      const staleManualPe = await approveSubmissionsRoute(
        new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({
            classId: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            studentId: "STU_01",
            submissionId: "SUB_HW1_S1",
            submissionVersionToken: tab1SubA.submissionVersionToken,
            manualTeacherGradeOnParseError: true,
            teacherOverrideScore: 83,
            feedbackHtml: "<p>Chấm tay bản A cũ trên bài PARSE_ERROR.</p>",
            decision: "GRADE",
          }),
        })
      );
      assert.equal(staleManualPe.status, 409, "Manual PARSE_ERROR approve with stale token A MUST return 409");

      const versionlessManualPe = await approveSubmissionsRoute(
        new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({
            classId: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            studentId: "STU_01",
            submissionId: "SUB_HW1_S1",
            manualTeacherGradeOnParseError: true,
            teacherOverrideScore: 83,
            feedbackHtml: "<p>Chấm tay thiếu version token trên bài PARSE_ERROR.</p>",
            decision: "GRADE",
          }),
        })
      );
      assert.equal(versionlessManualPe.status, 409, "Versionless manual PARSE_ERROR approve against versioned row B MUST return 409");

      // Matching token B succeeds cleanly!
      const freshManualPe = await approveSubmissionsRoute(
        new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({
            classId: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            studentId: "STU_01",
            submissionId: "SUB_HW1_S1",
            fileHash: dbStillB.fileHash,
            submissionVersionToken: tokenB,
            manualTeacherGradeOnParseError: true,
            teacherOverrideScore: 95,
            feedbackHtml: "<p>Chấm tay bản B mới nhất đầy đủ tiêu chí.</p>",
            decision: "GRADE",
          }),
        })
      );
      assert.equal(freshManualPe.status, 200, "Manual PARSE_ERROR approve with matching token B must succeed");
    }
    console.log("  -> [GAPI-13] PASS");

    // -------------------------------------------------------------------------
    // [GAPI-14] P1-01 #3: Playwright fallback branch MUST verify live LMS submission
    //           version immediately before clicking Save (0 Save clicks on missing/drifted/unreadable!)
    // -------------------------------------------------------------------------
    console.log("\n[GAPI-14] Testing P1-01 #3 Playwright fallback live LMS version check before Save...");
    {
      resetMockServer();
      seedBaseDb();
      const pwBrowser = await chromium.launch({ headless: true });
      const origAuthPw = authService.ensureAuthenticated;
      const origOpenDrawerPw = LmsHelpers.openClassDrawer;
      const origSwitchTabPw = LmsHelpers.switchDrawerTab;
      const savedGetPageSpy = (bm as any).getPage;
      try {
        const pwCtx = await pwBrowser.newContext();
        const pwPage = await pwCtx.newPage();
        await pwPage.route("https://lms.mindx.edu.vn/**", async (route: any) => {
          await route.fulfill({ status: 200, contentType: "text/html", body: "<html><body></body></html>" });
        });
        await pwPage.route("https://lms-api.mindx.edu.vn/**", async (route: any) => {
          const body = route.request().postDataJSON?.() || {};
          if (body.operationName === "MarkStudentSubmission") {
            const p = body.variables?.payload || {};
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                data: {
                  studentHomework: {
                    markStudentSubmission: {
                      id: p.id,
                      score: Number(p.score),
                      status: "MARKED",
                      note: p.note,
                      classId: LMS_CLASS_ID,
                      lessonId: LESSON_HW1,
                      studentUid: "UID_01",
                    },
                  },
                },
              }),
            });
            return;
          }
          await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
        });

        const renderPwBoard = async () => {
          await pwPage.goto("https://lms.mindx.edu.vn/admin/classes");
          await pwPage.setContent(`
            <div aria-labelledby="class-detail" class="MuiDrawer-paperAnchorRight">
              <div id="tabpanel-3">
                <div class="lms-row">
                  <div><div>Nguyễn Minh Anh</div><svg data-testid="ExpandMoreIcon"></svg></div>
                  <div id="cell-pw">Submitted(1/1)</div>
                  <div>Not submitted</div>
                  <div>Not submitted</div>
                </div>
              </div>
            </div>
            <div id="mui-dialog-host"></div>
            <script>
              (() => {
                window.__saveClicks = 0;
                window.__pwState = { expanded: false, status: 'SUBMITTED', score: 0, noteHtml: '' };
                function closeModal() { document.getElementById('mui-dialog-host').innerHTML = ''; }
                function renderCell() {
                  const c = document.getElementById('cell-pw');
                  if (!window.__pwState.expanded) {
                    c.textContent = window.__pwState.status === 'MARKED' ? (window.__pwState.score + '/100') : 'Submitted(1/1)';
                    c.onclick = () => { window.__pwState.expanded = true; renderCell(); };
                  } else {
                    const lbl = window.__pwState.status === 'MARKED' ? (window.__pwState.score + '/100') : '--/100';
                    const btn = window.__pwState.status === 'MARKED' ? 'Update' : 'Mark';
                    c.innerHTML = '<div><h6>Practice task (No 1)</h6><h5>' + lbl + '</h5><button type="button" id="pw-open-btn">' + btn + '</button></div>';
                    c.onclick = null;
                    c.querySelector('button').onclick = (ev) => { ev.stopPropagation(); openModal(); };
                  }
                }
                function openModal() {
                  const host = document.getElementById('mui-dialog-host');
                  host.innerHTML =
                    '<div role="dialog" aria-labelledby="alert-dialog-title" class="MuiDialog-paper">' +
                    '  <div id="alert-dialog-title">${CLASS_ID}-Lesson 1-Nguyễn Minh Anh-Practice task 1</div>' +
                    '  <div>Submission</div>' +
                    '  <div><a href="https://mindx-learning-materials.hn.ss.bfcplatform.vn/uploads/1001-main.py">1001-main.py</a></div>' +
                    '  <label><input type="radio" name="act" value="MARK" checked /> Mark Submission</label>' +
                    '  <input type="text" placeholder="Input score" id="pw-sc" />' +
                    '  <div class="ql-editor" contenteditable="true" id="pw-q"></div>' +
                    '  <button type="button" id="pw-ex">Exit</button>' +
                    '  <button type="button" id="pw-sv">Save</button>' +
                    '</div>';
                  document.getElementById('pw-sc').value = String(window.__pwState.score || 0);
                  document.getElementById('pw-q').innerHTML = window.__pwState.noteHtml || '';
                  document.getElementById('pw-ex').onclick = closeModal;
                  document.getElementById('pw-sv').onclick = async () => {
                    window.__saveClicks++;
                    const sc = document.getElementById('pw-sc').value;
                    const noteHtml = document.getElementById('pw-q').innerHTML;
                    const res = await fetch('https://lms-api.mindx.edu.vn/', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        operationName: 'MarkStudentSubmission',
                        query: 'mutation MarkStudentSubmission',
                        variables: { payload: { id: 'SUB_HW1_S1', score: String(sc), note: noteHtml } },
                      }),
                    });
                    if (res.ok) {
                      window.__pwState.status = 'MARKED';
                      window.__pwState.score = Number(sc);
                      window.__pwState.noteHtml = noteHtml;
                      closeModal();
                      renderCell();
                    }
                  };
                }
                document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });
                renderCell();
              })();
            </script>
          `);
        };

        (bm as any).getPage = async () => pwPage;
        authService.ensureAuthenticated = async () => true as any;
        LmsHelpers.openClassDrawer = async () => ({} as any);
        LmsHelpers.switchDrawerTab = async () => {};

        // Temporarily mark duplicate-named STU_02 inactive so Playwright row matcher finds unique active Nguyễn Minh Anh
        studentRepo.upsert({ studentId: "STU_02", classId: CLASS_ID, fullName: "Nguyễn Minh Anh", isActive: 0 });
        const pwMatrix = scoreMatrixRepo.findByClass(CLASS_ID)!.matrix;
        const st2Row = pwMatrix.rows.find((r: any) => r.studentId === "STU_02");
        if (st2Row) st2Row.isActive = false;
        scoreMatrixRepo.save(CLASS_ID, pwMatrix);

        // 14a. Legacy unversioned APPROVED row in Playwright fallback -> 0 Save clicks!
        await renderPwBoard();
        seedApprovedSub({
          submissionId: "SUB_HW1_S1",
          studentId: "STU_01",
          sessionId: `${CLASS_ID}_SESS_01`,
          score: 70,
          feedbackHtml: "<p>Legacy Playwright row.</p>",
          legacyUnversioned: true,
        });
        const pwLegacyRes = await HomeworkGradeWorker.saveApprovedGrades({
          classId: CLASS_ID,
          classCode: CLASS_ID,
          sessionId: `${CLASS_ID}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          submissionId: "SUB_HW1_S1",
          forcePlaywright: true,
          graphqlEndpoint: mockGraphqlUrl,
          authTokenOverride: MOCK_TOKEN,
        });
        assert.equal(pwLegacyRes.failedCount, 1);
        assert.equal(pwLegacyRes.verifiedCount, 0);
        assert.equal(await pwPage.evaluate(() => (window as any).__saveClicks), 0, "Legacy row in Playwright MUST click Save 0 times!");
        assert.ok(pwLegacyRes.results[0].error?.includes("[LMS Version Required]"));
        assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "PENDING");

        // 14b. Drifted live LMS version (submittedCount 1 -> 2) in Playwright fallback -> 0 Save clicks!
        await renderPwBoard();
        const mPw = mockSubmissions.find((s) => s.id === "SUB_HW1_S1")!;
        mPw.status = "RE_SUBMITTED";
        mPw.submittedCount = 2;
        mPw.submittedAt = "2026-12-08T11:00:00.000Z";
        mPw.content = { attachments: ["uploads/2002-new.py"] };
        seedApprovedSub({
          submissionId: "SUB_HW1_S1",
          studentId: "STU_01",
          sessionId: `${CLASS_ID}_SESS_01`,
          score: 65,
          feedbackHtml: "<p>Bản cũ 65đ trước khi HV nộp lại.</p>",
          lmsSubmittedCount: 1,
          lmsSubmittedAt: "2026-12-08T08:00:00.000Z",
          lmsAttachmentsFingerprint: computeLmsAttachmentsFingerprint(["uploads/1001-main.py"])!,
          lmsSubmissionStatus: "SUBMITTED",
        });
        const pwDriftRes = await HomeworkGradeWorker.saveApprovedGrades({
          classId: CLASS_ID,
          classCode: CLASS_ID,
          sessionId: `${CLASS_ID}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          submissionId: "SUB_HW1_S1",
          forcePlaywright: true,
          graphqlEndpoint: mockGraphqlUrl,
          authTokenOverride: MOCK_TOKEN,
        });
        assert.equal(pwDriftRes.failedCount, 1);
        assert.equal(pwDriftRes.verifiedCount, 0);
        assert.equal(await pwPage.evaluate(() => (window as any).__saveClicks), 0, "Drifted live LMS version in Playwright MUST click Save 0 times!");
        assert.ok(pwDriftRes.results[0].error?.includes("[LMS Version Changed]"));
        assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "PENDING");
        assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.contentHash, "");

        // 14c. Unreachable live LMS version check (HTTP 503) in Playwright fallback -> 0 Save clicks!
        await renderPwBoard();
        resetMockServer();
        serverBehavior.preflightHttpStatus = 503;
        seedApprovedSub({
          submissionId: "SUB_HW1_S1",
          studentId: "STU_01",
          sessionId: `${CLASS_ID}_SESS_01`,
          score: 88,
          feedbackHtml: "<p>Kiểm tra lỗi không đọc được live version.</p>",
          lmsSubmittedCount: 1,
          lmsSubmissionStatus: "SUBMITTED",
        });
        const pwUnreachRes = await HomeworkGradeWorker.saveApprovedGrades({
          classId: CLASS_ID,
          classCode: CLASS_ID,
          sessionId: `${CLASS_ID}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          submissionId: "SUB_HW1_S1",
          forcePlaywright: true,
          graphqlEndpoint: mockGraphqlUrl,
          authTokenOverride: MOCK_TOKEN,
        });
        assert.equal(pwUnreachRes.failedCount, 1);
        assert.equal(pwUnreachRes.verifiedCount, 0);
        assert.equal(await pwPage.evaluate(() => (window as any).__saveClicks), 0, "Unreadable live LMS version in Playwright MUST click Save 0 times!");
        assert.ok(pwUnreachRes.results[0].error?.includes("[LMS Version Check Failed]"));

        // 14d. Matching live LMS version in Playwright fallback -> Save clicks === 1 & VERIFIED!
        await renderPwBoard();
        resetMockServer();
        const mPwOk = mockSubmissions.find((s) => s.id === "SUB_HW1_S1")!;
        mPwOk.status = "SUBMITTED";
        mPwOk.submittedCount = 1;
        mPwOk.submittedAt = "2026-12-08T08:00:00.000Z";
        mPwOk.content = { attachments: ["uploads/1001-main.py"] };
        seedApprovedSub({
          submissionId: "SUB_HW1_S1",
          studentId: "STU_01",
          sessionId: `${CLASS_ID}_SESS_01`,
          score: 88,
          feedbackHtml: "<p>Bản khớp phiên bản sống trên Playwright (88đ).</p>",
          lmsSubmittedCount: 1,
          lmsSubmittedAt: "2026-12-08T08:00:00.000Z",
          lmsAttachmentsFingerprint: computeLmsAttachmentsFingerprint(["uploads/1001-main.py"])!,
          lmsSubmissionStatus: "SUBMITTED",
        });
        const pwOkRes = await HomeworkGradeWorker.saveApprovedGrades({
          classId: CLASS_ID,
          classCode: CLASS_ID,
          sessionId: `${CLASS_ID}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          submissionId: "SUB_HW1_S1",
          forcePlaywright: true,
          graphqlEndpoint: mockGraphqlUrl,
          authTokenOverride: MOCK_TOKEN,
        });
        assert.equal(pwOkRes.failedCount, 0, `Playwright with matching version must succeed: ${JSON.stringify(pwOkRes.results)}`);
        assert.equal(pwOkRes.verifiedCount, 1);
        assert.equal(await pwPage.evaluate(() => (window as any).__saveClicks), 1);
        assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "VERIFIED");

        // 14e. Legacy modal branch (no #tabpanel-3) with drifted live LMS version -> 0 Save clicks!
        resetMockServer();
        const mPwLeg = mockSubmissions.find((s) => s.id === "SUB_HW1_S1")!;
        mPwLeg.status = "RE_SUBMITTED";
        mPwLeg.submittedCount = 2;
        mPwLeg.submittedAt = "2026-12-08T12:00:00.000Z";
        mPwLeg.content = { attachments: ["uploads/9002-new.py"] };
        seedApprovedSub({
          submissionId: "SUB_HW1_S1",
          studentId: "STU_01",
          sessionId: `${CLASS_ID}_SESS_01`,
          score: 77,
          feedbackHtml: "<p>Legacy modal drifted version check 77đ.</p>",
          lmsSubmittedCount: 1,
          lmsSubmittedAt: "2026-12-08T08:00:00.000Z",
          lmsAttachmentsFingerprint: computeLmsAttachmentsFingerprint(["uploads/1001-main.py"])!,
          lmsSubmissionStatus: "SUBMITTED",
        });
        await pwPage.goto("https://lms.mindx.edu.vn/admin/classes");
        await pwPage.setContent(`
          <div aria-labelledby="class-detail" class="MuiDrawer-paperAnchorRight">
            <table><tbody><tr>
              <td>Nguyễn Minh Anh (STU_01)</td>
              <td id="legacy-cell-0">Submitted</td>
            </tr></tbody></table>
          </div>
          <div id="legacy-modal-root"></div>
          <script>
            window.__legacySaveClicks = 0;
            document.getElementById('legacy-cell-0').onclick = () => {
              document.getElementById('legacy-modal-root').innerHTML =
                '<div role="dialog" class="grade-modal">' +
                '<div>Học viên: Nguyễn Minh Anh (STU_01) - Mã bài nộp: SUB_HW1_S1</div>' +
                '<label><span>Chấm điểm</span><input type="radio" name="dec" checked /></label>' +
                '<input type="number" id="leg-score" value="77" />' +
                '<div class="ql-editor" contenteditable="true" id="leg-fb"></div>' +
                '<button type="button" id="leg-save-btn">Lưu</button>' +
                '</div>';
              document.getElementById('leg-save-btn').onclick = () => {
                window.__legacySaveClicks++;
              };
            };
          </script>
        `);
        const pwLegDriftRes = await HomeworkGradeWorker.saveApprovedGrades({
          classId: CLASS_ID,
          classCode: CLASS_ID,
          sessionId: `${CLASS_ID}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          submissionId: "SUB_HW1_S1",
          forcePlaywright: true,
          graphqlEndpoint: mockGraphqlUrl,
          authTokenOverride: MOCK_TOKEN,
        });
        assert.equal(pwLegDriftRes.failedCount, 1);
        assert.equal(pwLegDriftRes.verifiedCount, 0);
        assert.equal(
          await pwPage.evaluate(() => (window as any).__legacySaveClicks),
          0,
          "Legacy modal branch with drifted live LMS version MUST click Save 0 times!"
        );
        assert.ok(pwLegDriftRes.results[0].error?.includes("[LMS Version Changed]"));

        await pwCtx.close();
      } finally {
        (bm as any).getPage = savedGetPageSpy;
        authService.ensureAuthenticated = origAuthPw;
        LmsHelpers.openClassDrawer = origOpenDrawerPw;
        LmsHelpers.switchDrawerTab = origSwitchTabPw;
        await pwBrowser.close();
        seedBaseDb();
      }
    }
    console.log("  -> [GAPI-14] PASS");

    // -------------------------------------------------------------------------
    // [GAPI-15] P2-04 End-to-End: No-op space edit + Approve All keeps lock (0 duplicate writes);
    //           re-download with SUBMITTED -> MARKED keeps lock; AI batch skips PENDING_VERIFICATION;
    //           verifyOnly promotes S1 while leaving S2 untouched (total write mutations === 1);
    //           UI contract checks!
    // -------------------------------------------------------------------------
    console.log("\n[GAPI-15] Testing P2-04 full lifecycle (no-op edit, SUBMITTED->MARKED, AI batch skip, verifyOnly, UI)...");
    {
      resetMockServer();
      seedBaseDb();
      findSubCallsAfterMutation = 0;
      browserGetPageCalls = 0;
      const fpP24 = computeLmsAttachmentsFingerprint(["uploads/1001-p24.py"])!;
      const mS1P = mockSubmissions.find((s) => s.id === "SUB_HW1_S1")!;
      mS1P.status = "SUBMITTED";
      mS1P.submittedCount = 1;
      mS1P.submittedAt = "2026-12-08T08:00:00.000Z";
      mS1P.content = { attachments: ["uploads/1001-p24.py"] };

      // Verify hash & version token are decoupled from post-write lmsSubmissionStatus (SUBMITTED -> MARKED)
      const hashSubmitted = computeHomeworkContentHash({
        submissionId: "SUB_HW1_S1",
        studentId: "STU_01",
        classId: CLASS_ID,
        sessionId: `${CLASS_ID}_SESS_01`,
        fileHash: "fh_p24",
        decision: "GRADE",
        calculatedScore: 90,
        teacherOverrideScore: 90,
        criteriaGradesJson: "[]",
        feedbackHtml: "<p>Rất tốt!</p>",
        lmsSubmittedCount: 1,
        lmsSubmittedAt: "2026-12-08T08:00:00.000Z",
        lmsAttachmentsFingerprint: fpP24,
        lmsSubmissionStatus: "SUBMITTED",
      });
      const hashMarked = computeHomeworkContentHash({
        submissionId: "SUB_HW1_S1",
        studentId: "STU_01",
        classId: CLASS_ID,
        sessionId: `${CLASS_ID}_SESS_01`,
        fileHash: "fh_p24",
        decision: "GRADE",
        calculatedScore: 90,
        teacherOverrideScore: 90,
        criteriaGradesJson: "[]",
        feedbackHtml: "<p>Rất tốt!</p>",
        lmsSubmittedCount: 1,
        lmsSubmittedAt: "2026-12-08T08:00:00.000Z",
        lmsAttachmentsFingerprint: fpP24,
        lmsSubmissionStatus: "MARKED",
      });
      assert.equal(hashSubmitted, hashMarked, "computeHomeworkContentHash must NOT change on SUBMITTED -> MARKED");

      // Step 1: Download S1 file and put S1 into PENDING_VERIFICATION via Run 1 (1 write mutation!)
      const p24CodeBuf = Buffer.from("print('p24 test')\n", "utf8");
      const origDlP24 = (SubmissionDownloader as any).downloadViaPresignedUrl;
      (SubmissionDownloader as any).downloadViaPresignedUrl = async () => p24CodeBuf;
      try {
        const p24Matrix = {
          success: true,
          classId: CLASS_ID,
          classCode: CLASS_ID,
          lmsClassId: LMS_CLASS_ID,
          scrapedAt: "2026-12-08T08:05:00.000Z",
          columns: [
            {
              columnId: LESSON_HW1,
              lessonId: LESSON_HW1,
              title: "Homework 1 - Cơ bản",
              sessionNumber: 1,
              colIndex: 0,
              lessonType: "REVIEW_AND_PRACTICE",
            },
          ],
          rows: [
            {
              studentId: "STU_01",
              studentUid: "UID_01",
              fullName: "Nguyễn Minh Anh",
              isActive: true,
              cells: {
                [LESSON_HW1]: {
                  columnId: LESSON_HW1,
                  lessonId: LESSON_HW1,
                  sessionNumber: 1,
                  status: "SUBMITTED_UNGRADED" as const,
                  score: null,
                  maxScore: 100,
                  submissionId: "SUB_HW1_S1",
                  attachments: ["uploads/1001-p24.py"],
                  submittedAt: "2026-12-08T08:00:00.000Z",
                  submittedCount: 1,
                  rawLmsStatus: "SUBMITTED",
                  rawText: "Chưa chấm",
                  practiceTasks: [
                    {
                      submissionId: "SUB_HW1_S1",
                      category: "PRACTICE_TASK1",
                      taskIndex: 1,
                      status: "SUBMITTED_UNGRADED" as const,
                      score: null,
                      attachments: ["uploads/1001-p24.py"],
                      teacherNote: "",
                      submittedAt: "2026-12-08T08:00:00.000Z",
                      submittedCount: 1,
                      rawLmsStatus: "SUBMITTED",
                    },
                  ],
                },
              },
            },
          ],
        };
        scoreMatrixRepo.save(CLASS_ID, p24Matrix as any);
        await SubmissionDownloader.downloadLessonSubmissions({
          classId: CLASS_ID,
          classCode: CLASS_ID,
          sessionId: `${CLASS_ID}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          sessionNumber: 1,
          studentId: "STU_01",
          forceScrapeMatrix: false,
        });
        const dlS1 = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
        const s1Crit = [
          { criterionId: "C1", criterionName: "Logic", earnedPoints: 90, maxPoints: 100, evidenceSnippet: "print('p24 test')", deductionReason: "Tốt" },
        ];
        const s1Fb = "<p>Con làm tốt lắm 90đ!</p>";
        const s1AppRec: any = {
          ...dlS1,
          criteriaGradesJson: JSON.stringify(s1Crit),
          calculatedScore: 90,
          teacherOverrideScore: 90,
          decision: "GRADE",
          feedbackHtml: s1Fb,
          status: "APPROVED",
          verifiedAt: null,
          errorMessage: null,
        };
        s1AppRec.contentHash = computeHomeworkContentHash(s1AppRec);
        homeworkSubmissionRepo.upsert(s1AppRec);

        serverBehavior.failPrimaryQueryAfterMutation = true;
        serverBehavior.failLegacyWithNoteQuery = true;
        const r1 = await HomeworkGradeWorker.saveApprovedGrades({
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
        assert.equal(r1.savedCount, 1);
        assert.equal(r1.pendingVerificationCount, 1);
        assert.equal(r1.failedCount, 0);
        const pvBefore = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
        assert.equal(pvBefore.status, "PENDING_VERIFICATION");
        const pvHash = pvBefore.contentHash;
        const pvToken = computeSubmissionVersionToken(pvBefore);

        // Step 2: No-op edit (adding & deleting a space) via POST /submissions -> MUST preserve PENDING_VERIFICATION lock!
        const noopDraftRes = await postSubmissionDraftRoute(
          new Request("http://127.0.0.1:3000/api/homework-grader/submissions", {
            method: "POST",
            headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
            body: JSON.stringify({
              classId: CLASS_ID,
              sessionId: `${CLASS_ID}_SESS_01`,
              lessonId: LESSON_HW1,
              lessonKind: "HOMEWORK",
              studentId: "STU_01",
              submissionId: "SUB_HW1_S1",
              fileHash: pvBefore.fileHash,
              submissionVersionToken: pvToken,
              teacherOverrideScore: 90,
              decision: "GRADE",
              feedbackHtml: "<p>  Con làm tốt lắm 90đ!  </p>",
              criteriaGrades: s1Crit,
            }),
          })
        );
        assert.equal(noopDraftRes.status, 200);
        const afterNoop = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
        assert.equal(afterNoop.status, "PENDING_VERIFICATION", "No-op space edit must preserve PENDING_VERIFICATION");
        assert.equal(afterNoop.contentHash, pvHash, "No-op space edit must preserve contentHash");

        // Attempting to change content on intact PENDING_VERIFICATION via POST /submissions -> MUST return 409!
        const mutateDraftRes = await postSubmissionDraftRoute(
          new Request("http://127.0.0.1:3000/api/homework-grader/submissions", {
            method: "POST",
            headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
            body: JSON.stringify({
              classId: CLASS_ID,
              sessionId: `${CLASS_ID}_SESS_01`,
              lessonId: LESSON_HW1,
              lessonKind: "HOMEWORK",
              studentId: "STU_01",
              submissionId: "SUB_HW1_S1",
              fileHash: pvBefore.fileHash,
              submissionVersionToken: pvToken,
              teacherOverrideScore: 70,
              decision: "GRADE",
              feedbackHtml: "<p>Sửa nội dung khác lúc đang khóa.</p>",
              criteriaGrades: s1Crit,
            }),
          })
        );
        assert.equal(mutateDraftRes.status, 409, "Mutating locked PENDING_VERIFICATION via draft save MUST return 409");
        assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "PENDING_VERIFICATION");

        // Step 3: Re-download via SubmissionDownloader after LMS transitioned SUBMITTED -> MARKED -> MUST preserve PENDING_VERIFICATION!
        const markedMatrix = structuredClone(p24Matrix);
        markedMatrix.rows[0].cells[LESSON_HW1].status = "GRADED" as any;
        markedMatrix.rows[0].cells[LESSON_HW1].score = 90 as any;
        markedMatrix.rows[0].cells[LESSON_HW1].rawLmsStatus = "MARKED";
        markedMatrix.rows[0].cells[LESSON_HW1].practiceTasks[0].status = "GRADED" as any;
        markedMatrix.rows[0].cells[LESSON_HW1].practiceTasks[0].score = 90 as any;
        markedMatrix.rows[0].cells[LESSON_HW1].practiceTasks[0].rawLmsStatus = "MARKED";
        scoreMatrixRepo.save(CLASS_ID, markedMatrix as any);
        const reDlMarked = await SubmissionDownloader.downloadLessonSubmissions({
          classId: CLASS_ID,
          classCode: CLASS_ID,
          sessionId: `${CLASS_ID}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          sessionNumber: 1,
          studentId: "STU_01",
          forceScrapeMatrix: false,
        });
        assert.equal(reDlMarked.success, true);
        const afterReDlMarked = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
        assert.equal(
          afterReDlMarked.status,
          "PENDING_VERIFICATION",
          "Re-downloading after LMS SUBMITTED -> MARKED must preserve PENDING_VERIFICATION!"
        );
        assert.equal(afterReDlMarked.contentHash, pvHash, "contentHash must remain identical after SUBMITTED -> MARKED");
        assert.equal(verifyHomeworkContentIntegrity(afterReDlMarked), true);

        // Step 4: AI batch grading (`download-and-grade` skipDownload + `gradeSingleSubmission`) MUST skip PENDING_VERIFICATION!
        const p24Rubric = {
          rubricId: "GAPI_HW_01",
          courseCode: "GAPI",
          sessionNumber: 1,
          assignmentTitle: "HW1",
          assignmentPrompt: "Test",
          maxTotalScore: 100,
          criteria: [{ criterionId: "C1", name: "Logic", maxPoints: 100, description: "ok", expectedSnippetOrConcept: "print" }],
        };
        const aiSingleRes = await HomeworkAiGrader.gradeSingleSubmission(
          {
            classId: CLASS_ID,
            classCode: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            studentId: "STU_01",
            fullName: "Nguyễn Minh Anh",
            submissionId: "SUB_HW1_S1",
            originalFileName: afterReDlMarked.originalFileName,
            localFilePath: afterReDlMarked.localFilePath,
          },
          p24Rubric
        );
        assert.equal(aiSingleRes.staleIgnored, true, "gradeSingleSubmission must skip PENDING_VERIFICATION");
        assert.equal(aiSingleRes.status, "PENDING_VERIFICATION");

        // Clear leftover SESS_01 rows from earlier tests so batch download-and-grade sees ONLY S1 (PENDING_VERIFICATION)
        getDb()
          .prepare(`DELETE FROM homework_submissions WHERE classId = ? AND sessionId = ? AND submissionId != ?`)
          .run(CLASS_ID, `${CLASS_ID}_SESS_01`, "SUB_HW1_S1");

        const aiBatchRes = await downloadAndGradeRoute(
          new Request("http://127.0.0.1:3000/api/homework-grader/download-and-grade", {
            method: "POST",
            headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
            body: JSON.stringify({
              classId: CLASS_ID,
              classCode: CLASS_ID,
              sessionId: `${CLASS_ID}_SESS_01`,
              lessonId: LESSON_HW1,
              lessonKind: "HOMEWORK",
              skipDownload: true,
              rubric: p24Rubric,
            }),
          })
        );
        assert.equal(aiBatchRes.status, 200);
        const aiBatchJson = await aiBatchRes.json();
        assert.equal(aiBatchJson.data.gradeResults.length, 0, "Batch download-and-grade must skip PENDING_VERIFICATION");
        assert.equal(
          aiBatchJson.data.gradeResults.some((g: any) => g.submissionId === "SUB_HW1_S1"),
          false
        );
        assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "PENDING_VERIFICATION");

        // Step 5: Seed S2 as APPROVED alongside S1 (PENDING_VERIFICATION), run `verifyOnly: true` ->
        //         promotes ONLY S1 to VERIFIED with 0 new write mutations, leaves S2 untouched as APPROVED!
        seedBaseDb();
        seedApprovedSub({
          submissionId: "SUB_HW1_S2",
          studentId: "STU_02",
          sessionId: `${CLASS_ID}_SESS_01`,
          score: 85,
          feedbackHtml: "<p>S2 đang APPROVED chưa đẩy.</p>",
        });
        serverBehavior.failPrimaryQuery = false;
        serverBehavior.failPrimaryQueryAfterMutation = false;
        const verifyOnlyBatchRes = await HomeworkGradeWorker.saveApprovedGrades({
          classId: CLASS_ID,
          classCode: CLASS_ID,
          sessionId: `${CLASS_ID}_SESS_01`,
          lessonId: LESSON_HW1,
          lessonKind: "HOMEWORK",
          verifyOnly: true,
          preferApiWrite: true,
          graphqlEndpoint: mockGraphqlUrl,
          authTokenOverride: MOCK_TOKEN,
        });
        assert.equal(verifyOnlyBatchRes.verifiedCount, 1, "verifyOnly must promote S1 to VERIFIED");
        assert.equal(verifyOnlyBatchRes.savedCount, 0, "verifyOnly must send 0 write mutations");
        assert.equal(verifyOnlyBatchRes.pendingVerificationCount, 0);
        assert.equal(verifyOnlyBatchRes.failedCount, 0);
        assert.equal(
          capturedCalls.filter((c) => c.operationName === "MarkStudentSubmission").length,
          1,
          "Total MarkStudentSubmission count across entire P2-04 lifecycle MUST remain === 1!"
        );
        assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "VERIFIED");
        assert.equal(
          homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S2")?.status,
          "APPROVED",
          "verifyOnly MUST NOT push coexisting APPROVED student S2!"
        );

        // Step 5b (P2-04 PARSE_ERROR with file attachment):
        // Manually graded & approved PARSE_ERROR (corrupt .docx) -> pushed -> PENDING_VERIFICATION
        // -> re-download after LMS SUBMITTED -> MARKED MUST preserve PENDING_VERIFICATION & contentHash
        // -> verifyOnly: true MUST promote to VERIFIED with 0 extra mutations!
        // -> resubmission (submittedCount: 2 / RE_SUBMITTED) MUST reset to PENDING & clear contentHash!
        {
          const corruptBuf = Buffer.from("NOT_A_VALID_ZIP_DOCX_BYTES", "utf8");
          (SubmissionDownloader as any).downloadViaPresignedUrl = async () => corruptBuf;
          const mPe1 = mockSubmissions.find((s) => s.id === "SUB_HW1_S1")!;
          mPe1.status = "SUBMITTED";
          mPe1.score = null;
          mPe1.note = "";
          mPe1.submittedCount = 1;
          mPe1.submittedAt = "2026-12-08T08:10:00.000Z";
          mPe1.content = { attachments: ["uploads/1001-corrupt.docx"] };

          const peFileMatrix = structuredClone(p24Matrix);
          peFileMatrix.rows[0].cells[LESSON_HW1].status = "SUBMITTED_UNGRADED" as any;
          peFileMatrix.rows[0].cells[LESSON_HW1].score = null as any;
          peFileMatrix.rows[0].cells[LESSON_HW1].attachments = ["uploads/1001-corrupt.docx"];
          peFileMatrix.rows[0].cells[LESSON_HW1].submittedAt = "2026-12-08T08:10:00.000Z";
          peFileMatrix.rows[0].cells[LESSON_HW1].submittedCount = 1;
          peFileMatrix.rows[0].cells[LESSON_HW1].rawLmsStatus = "SUBMITTED";
          peFileMatrix.rows[0].cells[LESSON_HW1].practiceTasks[0].status = "SUBMITTED_UNGRADED" as any;
          peFileMatrix.rows[0].cells[LESSON_HW1].practiceTasks[0].score = null as any;
          peFileMatrix.rows[0].cells[LESSON_HW1].practiceTasks[0].attachments = ["uploads/1001-corrupt.docx"];
          peFileMatrix.rows[0].cells[LESSON_HW1].practiceTasks[0].submittedAt = "2026-12-08T08:10:00.000Z";
          peFileMatrix.rows[0].cells[LESSON_HW1].practiceTasks[0].submittedCount = 1;
          peFileMatrix.rows[0].cells[LESSON_HW1].practiceTasks[0].rawLmsStatus = "SUBMITTED";
          scoreMatrixRepo.save(CLASS_ID, peFileMatrix as any);

          getDb().prepare(`DELETE FROM homework_submissions WHERE submissionId = ?`).run("SUB_HW1_S1");
          await SubmissionDownloader.downloadLessonSubmissions({
            classId: CLASS_ID,
            classCode: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            sessionNumber: 1,
            studentId: "STU_01",
            forceScrapeMatrix: false,
          });
          const dlPe1 = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
          assert.equal(dlPe1.parseStatus, "PARSE_ERROR");
          const pe1ApproveRes = await approveSubmissionsRoute(
            new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
              method: "POST",
              headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
              body: JSON.stringify({
                classId: CLASS_ID,
                sessionId: `${CLASS_ID}_SESS_01`,
                lessonId: LESSON_HW1,
                lessonKind: "HOMEWORK",
                studentId: "STU_01",
                submissionId: "SUB_HW1_S1",
                fileHash: dlPe1.fileHash,
                submissionVersionToken: computeSubmissionVersionToken(dlPe1),
                manualTeacherGradeOnParseError: true,
                teacherOverrideScore: 84,
                feedbackHtml: "<p>Đã mở xem tệp gốc bị lỗi định dạng và chấm tay 84đ.</p>",
                decision: "GRADE",
              }),
            })
          );
          assert.equal(pe1ApproveRes.status, 200);
          const pe1BeforeMutCount = capturedCalls.filter(
            (c) => c.operationName === "MarkStudentSubmission"
          ).length;

          findSubCallsAfterMutation = 0;
          serverBehavior.failPrimaryQueryAfterMutation = true;
          serverBehavior.failLegacyWithNoteQuery = true;
          const pe1PushRes = await HomeworkGradeWorker.saveApprovedGrades({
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
          assert.equal(pe1PushRes.savedCount, 1);
          assert.equal(pe1PushRes.pendingVerificationCount, 1);
          assert.equal(pe1PushRes.failedCount, 0);
          const pe1Pv = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
          assert.equal(pe1Pv.status, "PENDING_VERIFICATION");
          const pe1PvHash = pe1Pv.contentHash;

          // Re-download same corrupt .docx after LMS transitioned SUBMITTED -> MARKED
          const peFileMarked = structuredClone(peFileMatrix);
          peFileMarked.rows[0].cells[LESSON_HW1].status = "GRADED" as any;
          peFileMarked.rows[0].cells[LESSON_HW1].score = 84 as any;
          peFileMarked.rows[0].cells[LESSON_HW1].rawLmsStatus = "MARKED";
          peFileMarked.rows[0].cells[LESSON_HW1].practiceTasks[0].status = "GRADED" as any;
          peFileMarked.rows[0].cells[LESSON_HW1].practiceTasks[0].score = 84 as any;
          peFileMarked.rows[0].cells[LESSON_HW1].practiceTasks[0].rawLmsStatus = "MARKED";
          scoreMatrixRepo.save(CLASS_ID, peFileMarked as any);

          await SubmissionDownloader.downloadLessonSubmissions({
            classId: CLASS_ID,
            classCode: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            sessionNumber: 1,
            studentId: "STU_01",
            forceScrapeMatrix: false,
          });
          const pe1AfterReDl = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
          assert.equal(
            pe1AfterReDl.status,
            "PENDING_VERIFICATION",
            "File-attached manual PARSE_ERROR PENDING_VERIFICATION MUST survive SUBMITTED -> MARKED re-download!"
          );
          assert.equal(pe1AfterReDl.contentHash, pe1PvHash);
          assert.equal(pe1AfterReDl.teacherOverrideScore, 84);
          assert.equal(pe1AfterReDl.lmsSubmissionStatus, "MARKED");
          assert.equal(verifyHomeworkContentIntegrity(pe1AfterReDl), true);

          // Read-only verifyOnly MUST promote manual PARSE_ERROR PENDING_VERIFICATION -> VERIFIED with 0 extra writes!
          serverBehavior.failPrimaryQuery = false;
          serverBehavior.failPrimaryQueryAfterMutation = false;
          const pe1VerifyRes = await HomeworkGradeWorker.saveApprovedGrades({
            classId: CLASS_ID,
            classCode: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            submissionId: "SUB_HW1_S1",
            verifyOnly: true,
            preferApiWrite: true,
            graphqlEndpoint: mockGraphqlUrl,
            authTokenOverride: MOCK_TOKEN,
          });
          assert.equal(pe1VerifyRes.verifiedCount, 1);
          assert.equal(pe1VerifyRes.savedCount, 0);
          assert.equal(pe1VerifyRes.failedCount, 0);
          assert.equal(
            capturedCalls.filter((c) => c.operationName === "MarkStudentSubmission").length,
            pe1BeforeMutCount + 1,
            "File-attached manual PARSE_ERROR re-verify MUST send 0 extra MarkStudentSubmission mutations"
          );
          assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "VERIFIED");

          // If student resubmits (submittedCount: 2, RE_SUBMITTED), re-download MUST reset to PENDING & clear hash!
          const peFileResub = structuredClone(peFileMatrix);
          peFileResub.rows[0].cells[LESSON_HW1].submittedCount = 2;
          peFileResub.rows[0].cells[LESSON_HW1].rawLmsStatus = "RE_SUBMITTED";
          peFileResub.rows[0].cells[LESSON_HW1].practiceTasks[0].submittedCount = 2;
          peFileResub.rows[0].cells[LESSON_HW1].practiceTasks[0].rawLmsStatus = "RE_SUBMITTED";
          scoreMatrixRepo.save(CLASS_ID, peFileResub as any);
          await SubmissionDownloader.downloadLessonSubmissions({
            classId: CLASS_ID,
            classCode: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            sessionNumber: 1,
            studentId: "STU_01",
            forceScrapeMatrix: false,
          });
          const pe1AfterResub = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
          assert.equal(pe1AfterResub.status, "PENDING", "Resubmitted PARSE_ERROR must reset to PENDING");
          assert.equal(pe1AfterResub.contentHash, "");
        }

        // Step 5c (P2-04 PARSE_ERROR with 0 attachments — [MISSING_CODE_FILE]):
        // Manually graded & approved empty-attachment PARSE_ERROR -> pushed -> PENDING_VERIFICATION
        // -> re-download after LMS SUBMITTED -> MARKED MUST preserve PENDING_VERIFICATION & contentHash
        // -> verifyOnly: true MUST promote to VERIFIED with 0 extra mutations!
        // -> resubmission (submittedCount: 2) MUST reset to PENDING & clear contentHash!
        {
          const mPeEmpty = mockSubmissions.find((s) => s.id === "SUB_HW1_S1")!;
          mPeEmpty.status = "SUBMITTED";
          mPeEmpty.score = null;
          mPeEmpty.note = "";
          mPeEmpty.submittedCount = 1;
          mPeEmpty.submittedAt = "2026-12-08T08:20:00.000Z";
          mPeEmpty.content = { attachments: [] };

          const peEmptyMatrix = structuredClone(p24Matrix);
          peEmptyMatrix.rows[0].cells[LESSON_HW1].status = "SUBMITTED_UNGRADED" as any;
          peEmptyMatrix.rows[0].cells[LESSON_HW1].score = null as any;
          peEmptyMatrix.rows[0].cells[LESSON_HW1].attachments = [];
          peEmptyMatrix.rows[0].cells[LESSON_HW1].submittedAt = "2026-12-08T08:20:00.000Z";
          peEmptyMatrix.rows[0].cells[LESSON_HW1].submittedCount = 1;
          peEmptyMatrix.rows[0].cells[LESSON_HW1].rawLmsStatus = "SUBMITTED";
          peEmptyMatrix.rows[0].cells[LESSON_HW1].practiceTasks[0].status = "SUBMITTED_UNGRADED" as any;
          peEmptyMatrix.rows[0].cells[LESSON_HW1].practiceTasks[0].score = null as any;
          peEmptyMatrix.rows[0].cells[LESSON_HW1].practiceTasks[0].attachments = [];
          peEmptyMatrix.rows[0].cells[LESSON_HW1].practiceTasks[0].submittedAt = "2026-12-08T08:20:00.000Z";
          peEmptyMatrix.rows[0].cells[LESSON_HW1].practiceTasks[0].submittedCount = 1;
          peEmptyMatrix.rows[0].cells[LESSON_HW1].practiceTasks[0].rawLmsStatus = "SUBMITTED";
          scoreMatrixRepo.save(CLASS_ID, peEmptyMatrix as any);

          getDb().prepare(`DELETE FROM homework_submissions WHERE submissionId = ?`).run("SUB_HW1_S1");
          await SubmissionDownloader.downloadLessonSubmissions({
            classId: CLASS_ID,
            classCode: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            sessionNumber: 1,
            studentId: "STU_01",
            forceScrapeMatrix: false,
          });
          const dlPeEmpty = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
          assert.equal(dlPeEmpty.parseStatus, "PARSE_ERROR");
          assert.equal(dlPeEmpty.fileHash, "");
          const peEmptyApproveRes = await approveSubmissionsRoute(
            new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
              method: "POST",
              headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
              body: JSON.stringify({
                classId: CLASS_ID,
                sessionId: `${CLASS_ID}_SESS_01`,
                lessonId: LESSON_HW1,
                lessonKind: "HOMEWORK",
                studentId: "STU_01",
                submissionId: "SUB_HW1_S1",
                fileHash: dlPeEmpty.fileHash,
                submissionVersionToken: computeSubmissionVersionToken(dlPeEmpty),
                manualTeacherGradeOnParseError: true,
                teacherOverrideScore: 76,
                feedbackHtml: "<p>Học viên nộp trực tiếp tại lớp, chấm tay 76đ.</p>",
                decision: "GRADE",
              }),
            })
          );
          assert.equal(peEmptyApproveRes.status, 200);
          const peEmptyBeforeMutCount = capturedCalls.filter(
            (c) => c.operationName === "MarkStudentSubmission"
          ).length;

          findSubCallsAfterMutation = 0;
          serverBehavior.failPrimaryQueryAfterMutation = true;
          serverBehavior.failLegacyWithNoteQuery = true;
          const peEmptyPushRes = await HomeworkGradeWorker.saveApprovedGrades({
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
          assert.equal(peEmptyPushRes.savedCount, 1);
          assert.equal(peEmptyPushRes.pendingVerificationCount, 1);
          assert.equal(peEmptyPushRes.failedCount, 0);
          const peEmptyPv = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
          assert.equal(peEmptyPv.status, "PENDING_VERIFICATION");
          const peEmptyPvHash = peEmptyPv.contentHash;

          // Re-download same 0-attachment submission after LMS transitioned SUBMITTED -> MARKED
          const peEmptyMarked = structuredClone(peEmptyMatrix);
          peEmptyMarked.rows[0].cells[LESSON_HW1].status = "GRADED" as any;
          peEmptyMarked.rows[0].cells[LESSON_HW1].score = 76 as any;
          peEmptyMarked.rows[0].cells[LESSON_HW1].rawLmsStatus = "MARKED";
          peEmptyMarked.rows[0].cells[LESSON_HW1].practiceTasks[0].status = "GRADED" as any;
          peEmptyMarked.rows[0].cells[LESSON_HW1].practiceTasks[0].score = 76 as any;
          peEmptyMarked.rows[0].cells[LESSON_HW1].practiceTasks[0].rawLmsStatus = "MARKED";
          scoreMatrixRepo.save(CLASS_ID, peEmptyMarked as any);

          await SubmissionDownloader.downloadLessonSubmissions({
            classId: CLASS_ID,
            classCode: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            sessionNumber: 1,
            studentId: "STU_01",
            forceScrapeMatrix: false,
          });
          const peEmptyAfterReDl = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
          assert.equal(
            peEmptyAfterReDl.status,
            "PENDING_VERIFICATION",
            "Zero-attachment manual PARSE_ERROR PENDING_VERIFICATION MUST survive SUBMITTED -> MARKED re-download!"
          );
          assert.equal(peEmptyAfterReDl.contentHash, peEmptyPvHash);
          assert.equal(peEmptyAfterReDl.teacherOverrideScore, 76);
          assert.equal(peEmptyAfterReDl.lmsSubmissionStatus, "MARKED");
          assert.equal(verifyHomeworkContentIntegrity(peEmptyAfterReDl), true);

          // Read-only verifyOnly MUST promote to VERIFIED with 0 extra writes!
          serverBehavior.failPrimaryQuery = false;
          serverBehavior.failPrimaryQueryAfterMutation = false;
          const peEmptyVerifyRes = await HomeworkGradeWorker.saveApprovedGrades({
            classId: CLASS_ID,
            classCode: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            submissionId: "SUB_HW1_S1",
            verifyOnly: true,
            preferApiWrite: true,
            graphqlEndpoint: mockGraphqlUrl,
            authTokenOverride: MOCK_TOKEN,
          });
          assert.equal(peEmptyVerifyRes.verifiedCount, 1);
          assert.equal(peEmptyVerifyRes.savedCount, 0);
          assert.equal(peEmptyVerifyRes.failedCount, 0);
          assert.equal(
            capturedCalls.filter((c) => c.operationName === "MarkStudentSubmission").length,
            peEmptyBeforeMutCount + 1,
            "Zero-attachment manual PARSE_ERROR re-verify MUST send 0 extra MarkStudentSubmission mutations"
          );
          assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")?.status, "VERIFIED");

          // Resubmission (submittedCount: 2) on 0-attachment PARSE_ERROR MUST reset to PENDING & clear hash!
          const peEmptyResub = structuredClone(peEmptyMatrix);
          peEmptyResub.rows[0].cells[LESSON_HW1].submittedCount = 2;
          peEmptyResub.rows[0].cells[LESSON_HW1].rawLmsStatus = "RE_SUBMITTED";
          peEmptyResub.rows[0].cells[LESSON_HW1].practiceTasks[0].submittedCount = 2;
          peEmptyResub.rows[0].cells[LESSON_HW1].practiceTasks[0].rawLmsStatus = "RE_SUBMITTED";
          scoreMatrixRepo.save(CLASS_ID, peEmptyResub as any);
          await SubmissionDownloader.downloadLessonSubmissions({
            classId: CLASS_ID,
            classCode: CLASS_ID,
            sessionId: `${CLASS_ID}_SESS_01`,
            lessonId: LESSON_HW1,
            lessonKind: "HOMEWORK",
            sessionNumber: 1,
            studentId: "STU_01",
            forceScrapeMatrix: false,
          });
          const peEmptyAfterResub = homeworkSubmissionRepo.findBySubmissionId("SUB_HW1_S1")!;
          assert.equal(peEmptyAfterResub.status, "PENDING", "Resubmitted 0-attachment PARSE_ERROR must reset to PENDING");
          assert.equal(peEmptyAfterResub.contentHash, "");
        }

        // Step 6: UI contract checks on checkpoint-grader-panel.tsx
        const panelSrc = fs.readFileSync(
          path.join(process.cwd(), "src", "components", "checkpoint-grader-panel.tsx"),
          "utf8"
        );
        assert.ok(panelSrc.includes('"PENDING_VERIFICATION"'), "SubmissionItemDto must include PENDING_VERIFICATION");
        assert.ok(panelSrc.includes("pendingVerificationCount"), "UI must track pendingVerificationCount separately");
        assert.ok(panelSrc.includes("⏳ Chờ đối chiếu LMS"), "UI must show amber pending-verification badge");
        assert.ok(panelSrc.includes("cp-reverify-lms-btn"), "UI must provide top-bar read-only re-verify button");
        assert.ok(panelSrc.includes("cp-reverify-single-lms-btn-"), "UI must provide per-row read-only re-verify button");
        assert.ok(panelSrc.includes("verifyOnly: true"), "Re-verify action must invoke verifyOnly: true");
        assert.ok(panelSrc.includes("submissionVersionToken"), "UI must send submissionVersionToken on writes");
        assert.ok(panelSrc.includes("disabled={anyBusy || isPendingVerification}"), "UI must lock draft inputs on PENDING_VERIFICATION");
      } finally {
        (SubmissionDownloader as any).downloadViaPresignedUrl = origDlP24;
        seedBaseDb();
      }
    }
    console.log("  -> [GAPI-15] PASS");

    console.log("\n✅ ALL v3.9.18 DIRECT LMS HOMEWORK GRADING API TESTS [GAPI-01..15] PASSED 100%!");
  } finally {
    (bm as any).getPage = origGetPage;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    fs.rmSync(path.join(process.cwd(), "temp_submissions", CLASS_ID), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  }
}

main().catch((err) => {
  console.error("❌ TEST FAILED:", err);
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {}
  process.exit(1);
});
