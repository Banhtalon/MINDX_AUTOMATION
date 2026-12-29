/**
 * MINDX AUTOMATION BOT — AUDIT WAVE 1 TEST SUITE (#01, #02, #07, #11)
 *
 * Strictly isolated in `os.tmpdir()` via `MINDX_DATA_DIR` (with `MINDX_CONFIG_DIR` UNSET)
 * and `MINDX_DISABLE_SCHEDULER=1`. Verifies 100% SHA-256 preservation of real `data/` files.
 *
 * Covers:
 * - [W1-01] Rubric scope enforcement (`resolveRubricForTarget`, `download-and-grade/route.ts`,
 *           and `checkpoint-grader-panel.tsx` scope reset/check):
 *           blocks HOMEWORK graded with CHECKPOINT rubric, wrong course, wrong session,
 *           spoofed `lessonKind`, `rubricId`/`rubric` mismatch, bad 100-pt scale;
 *           allows matching custom-edited draft rubric and matching stored rubrics.
 * - [W1-02] Corrupt JSON config protection (`json-config.ts`, `rubric-ai/route.ts`, `config/route.ts`):
 *           ENOENT still initializes with fallback `[]`; corrupt JSON syntax, wrong root type
 *           (object/string instead of array), and IO error (`EISDIR`) throw explicit error
 *           with Vietnamese recovery guidance, preserve corrupt bytes byte-for-byte, and
 *           cause 0 disk writes (including 0 `pendingDatasetWrite` on `rubric-ai`).
 * - [W1-07] Unified dataset path via `resolveConfigDir()` (`rubric-ai/route.ts` &
 *           `python-notebook-verifier.ts`): respects `MINDX_DATA_DIR` when `MINDX_CONFIG_DIR`
 *           is unset, respects `MINDX_CONFIG_DIR` override when set, keeps strict path traversal guards.
 * - [W1-11] `/api/config` (`section === "rubrics"`) preserves optional `lessonKind`
 *           (`"CHECKPOINT" | "HOMEWORK"`) on save/reload (e.g. custom `PTI_LAB_05`),
 *           omits empty/unspecified `lessonKind`, and rejects invalid values with HTTP 400.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function makeLocalGet(url: string): Request {
  return new Request(url, {
    method: "GET",
    headers: { host: "127.0.0.1:3000" },
  });
}

function makeLocalPost(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      host: "127.0.0.1:3000",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function main() {
  const repoRoot = process.cwd();
  const protectedFiles = [
    "data/mindx_bot.db",
    "data/mindx_bot.db-wal",
    "data/mindx_bot.db-shm",
    "data/running_classes.json",
    "data/config/lms_class_ids.json",
    "data/config/courses_syllabus.json",
    "data/config/grading_rubrics.json",
    "data/config/quick_tags.json",
    "data/config/zalo_templates.json",
  ];
  const baselineHashes = protectedFiles
    .map((rel) => path.resolve(repoRoot, rel))
    .filter((abs) => fs.existsSync(abs))
    .map((abs) => ({ abs, sha: sha256File(abs) }));

  // Isolate strictly in os.tmpdir() using MINDX_DATA_DIR ONLY (MINDX_CONFIG_DIR unset for #07!)
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-wave1-rubrics-"));
  const tmpDataDir = path.join(tmpRoot, "data");
  const tmpConfigDir = path.join(tmpDataDir, "config");
  const tmpDbPath = path.join(tmpDataDir, "wave1_test.db");
  const tmpRunningPath = path.join(tmpDataDir, "running_classes.json");
  fs.mkdirSync(tmpConfigDir, { recursive: true });

  const origGeminiApiKey = process.env.GEMINI_API_KEY;
  const origFetch = globalThis.fetch;

  delete process.env.MINDX_CONFIG_DIR;
  delete process.env.GEMINI_API_KEY;
  process.env.MINDX_DATA_DIR = tmpDataDir;
  process.env.MINDX_DB_PATH = tmpDbPath;
  process.env.MINDX_RUNNING_CLASSES_PATH = tmpRunningPath;
  process.env.MINDX_DISABLE_SCHEDULER = "1";
  process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
  process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
  process.env.MINDX_ALLOW_TEST_HOSTS = "1";

  // Hermetic network guard: never allow real Gemini API calls during isolated tests
  globalThis.fetch = (async (input: any, init?: any) => {
    const urlStr = typeof input === "string" ? input : String(input?.url || "");
    if (/generativelanguage\.googleapis\.com/i.test(urlStr)) {
      throw new Error(`[Hermetic Test Guard] Unexpected live Gemini HTTP call blocked: ${urlStr}`);
    }
    return origFetch(input, init);
  }) as typeof globalThis.fetch;

  // Use `@/...` path aliases (same canonical specifiers as Next.js routes) so Windows
  // lowercase drive invocations (`d:\...`) never create duplicate module instances!
  const sqliteMod = await import("@/lib/db/sqlite");
  const jsonConfigMod = await import("@/lib/db/json-config");
  const resolverMod = await import("@/lib/checkpoint/checkpoint-column-resolver");
  const verifierMod = await import("@/lib/file-parsers/python-notebook-verifier");
  const hwGraderMod = await import("@/lib/gemini/homework-grader");
  const downloadAndGradeRoute = await import(
    "@/app/api/homework-grader/download-and-grade/route"
  );
  const rubricAiRoute = await import("@/app/api/homework-grader/rubric-ai/route");
  const configRoute = await import("@/app/api/config/route");
  const sessionCommentsListRoute = await import("@/app/api/session-comments/list/route");

  // Ensure GEMINI_API_KEY stays unset even if dotenv ran during module import
  delete process.env.GEMINI_API_KEY;

  const {
    closeDb,
    computeHomeworkContentHash,
    homeworkSubmissionRepo,
    scoreMatrixRepo,
    studentRepo,
  } = sqliteMod;
  const {
    getCoursesSyllabus,
    getGradingRubrics,
    getQuickTags,
    getZaloTemplates,
    resolveConfigDir,
    saveGradingRubrics,
  } = jsonConfigMod;
  const { resolveRubricForTarget } = resolverMod;
  const { resolveRubricDatasetFiles } = verifierMod;
  const { HomeworkAiGrader } = hwGraderMod;

  const sampleCriteria100 = [
    {
      criterionId: "CRIT_01",
      name: "Tiêu chí 1",
      maxPoints: 50,
      description: "Đạt yêu cầu 1",
      expectedSnippetOrConcept: "class Homework",
    },
    {
      criterionId: "CRIT_02",
      name: "Tiêu chí 2",
      maxPoints: 50,
      description: "Đạt yêu cầu 2",
      expectedSnippetOrConcept: "all_finished",
    },
  ];

  const seedRubrics = [
    {
      rubricId: "PTI_SESSION_05",
      courseCode: "PTI",
      sessionNumber: 5,
      assignmentTitle: "Checkpoint 1 PTI",
      assignmentPrompt: "OOP HomeworkList",
      maxTotalScore: 100,
      criteria: sampleCriteria100,
    },
    {
      rubricId: "PTI_HW_05",
      courseCode: "PTI",
      sessionNumber: 5,
      lessonKind: "HOMEWORK" as const,
      assignmentTitle: "BTVN Buổi 5 PTI",
      assignmentPrompt: "Luyện tập OOP buổi 5",
      maxTotalScore: 100,
      criteria: sampleCriteria100,
    },
    {
      rubricId: "PTI_LAB_05",
      courseCode: "PTI",
      sessionNumber: 5,
      lessonKind: "HOMEWORK" as const,
      assignmentTitle: "BTVN Lab Buổi 5 PTI (custom ID)",
      assignmentPrompt: "Custom lab BTVN buổi 5",
      maxTotalScore: 100,
      criteria: sampleCriteria100,
    },
    {
      rubricId: "CSA_SESSION_05",
      courseCode: "CSA",
      sessionNumber: 5,
      lessonKind: "CHECKPOINT" as const,
      assignmentTitle: "Checkpoint 1 CSA",
      assignmentPrompt: "Pandas car-sales-data.csv",
      maxTotalScore: 100,
      criteria: sampleCriteria100,
    },
    {
      rubricId: "PTA_SESSION_02",
      courseCode: "PTA",
      sessionNumber: 2,
      assignmentTitle: "BTVN Buổi 2 PTA (legacy)",
      assignmentPrompt: "Tính diện tích hình tròn",
      maxTotalScore: 100,
      criteria: sampleCriteria100,
    },
  ];

  try {
    console.log("=== BẮT ĐẦU KIỂM THỬ AUDIT WAVE 1 (#01, #02, #07, #11) ===");

    // =========================================================================
    // [W1-01] Prevent grading HOMEWORK with CHECKPOINT rubric or wrong scope
    // =========================================================================
    console.log("\n[W1-01] Kiểm thử chặn chấm sai Barem (resolveRubricForTarget & download-and-grade)...");
    {
      // 1A. Unit tests on resolveRubricForTarget when explicit rubricId is supplied
      assert.equal(
        resolveRubricForTarget(seedRubrics, {
          classCode: "VT-C4K-PTI12",
          sessionNumber: 5,
          lessonKind: "HOMEWORK",
          rubricId: "PTI_SESSION_05",
        }),
        null,
        "[W1-01] rubricId CHECKPOINT (PTI_SESSION_05) MUST fail-closed (null) for HOMEWORK session 5"
      );

      assert.equal(
        resolveRubricForTarget(seedRubrics, {
          classCode: "VT-C4K-PTI12",
          sessionNumber: 5,
          lessonKind: "CHECKPOINT",
          rubricId: "PTI_HW_05",
        }),
        null,
        "[W1-01] rubricId HOMEWORK (PTI_HW_05) MUST fail-closed (null) for CHECKPOINT session 5"
      );

      assert.equal(
        resolveRubricForTarget(seedRubrics, {
          classCode: "VT-C4K-PTI12",
          sessionNumber: 5,
          lessonKind: "CHECKPOINT",
          rubricId: "PTI_LAB_05",
        }),
        null,
        "[W1-01] Custom HOMEWORK rubricId (PTI_LAB_05) MUST fail-closed (null) for CHECKPOINT session 5"
      );

      assert.equal(
        resolveRubricForTarget(seedRubrics, {
          classCode: "VT-C4K-PTI12",
          sessionNumber: 5,
          lessonKind: "CHECKPOINT",
          rubricId: "CSA_SESSION_05",
        }),
        null,
        "[W1-01] Wrong-course rubricId (CSA_SESSION_05) MUST fail-closed (null) for VT-C4K-PTI12"
      );

      assert.equal(
        resolveRubricForTarget(seedRubrics, {
          classCode: "VT-C4K-PTI12",
          sessionNumber: 9,
          lessonKind: "CHECKPOINT",
          rubricId: "PTI_SESSION_05",
        }),
        null,
        "[W1-01] Wrong-session rubricId (session 5) MUST fail-closed (null) for session 9"
      );

      assert.equal(
        resolveRubricForTarget(seedRubrics, {
          classCode: "VT-C4K-PTA12",
          sessionNumber: 2,
          lessonKind: "CHECKPOINT",
          rubricId: "PTA_SESSION_02",
        }),
        null,
        "[W1-01] Legacy HW session 2 rubric (PTA_SESSION_02) MUST NOT match CHECKPOINT"
      );

      assert.equal(
        resolveRubricForTarget(seedRubrics, {
          classCode: "VT-C4K-PTI12",
          sessionNumber: 5,
          lessonKind: "HOMEWORK",
          rubricId: "DOES_NOT_EXIST",
        }),
        null,
        "[W1-01] Explicit nonexistent rubricId MUST fail-closed (null), not silently fall back"
      );

      // Valid controls on resolveRubricForTarget
      assert.equal(
        resolveRubricForTarget(seedRubrics, {
          classCode: "VT-C4K-PTI12",
          sessionNumber: 5,
          lessonKind: "CHECKPOINT",
          rubricId: "PTI_SESSION_05",
        })?.rubricId,
        "PTI_SESSION_05"
      );
      assert.equal(
        resolveRubricForTarget(seedRubrics, {
          classCode: "VT-C4K-PTI12",
          sessionNumber: 5,
          lessonKind: "HOMEWORK",
          rubricId: "PTI_HW_05",
        })?.rubricId,
        "PTI_HW_05"
      );
      assert.equal(
        resolveRubricForTarget(seedRubrics, {
          classCode: "VT-C4K-PTI12",
          sessionNumber: 5,
          lessonKind: "HOMEWORK",
          rubricId: "PTI_LAB_05",
        })?.rubricId,
        "PTI_LAB_05"
      );
      assert.equal(
        resolveRubricForTarget(seedRubrics, {
          classCode: "VT-C4K-PTA12",
          sessionNumber: 2,
          lessonKind: "HOMEWORK",
          rubricId: "PTA_SESSION_02",
        })?.rubricId,
        "PTA_SESSION_02"
      );

      // 1B. Route-level tests on POST /api/homework-grader/download-and-grade
      saveGradingRubrics(seedRubrics);

      const classId = "VT-C4K-PTI12";
      const sessionId = `${classId}_SESS_05`;
      studentRepo.upsert({
        classId,
        studentId: "STU_W1_01",
        fullName: "Nguyễn Minh Khoa",
        isActive: 1,
      });
      studentRepo.upsert({
        classId,
        studentId: "STU_W1_02",
        fullName: "Trần Bảo Ngọc",
        isActive: 1,
      });

      const localSubDir = path.join(tmpRoot, "subs");
      fs.mkdirSync(localSubDir, { recursive: true });
      const hw5File = path.join(localSubDir, "hw5.py");
      const cp1File = path.join(localSubDir, "cp1.py");
      fs.writeFileSync(hw5File, "print('hw5 solution')\n", "utf8");
      fs.writeFileSync(cp1File, "print('cp1 solution')\n", "utf8");

      scoreMatrixRepo.save(classId, {
        success: true,
        classId,
        classCode: classId,
        scrapedAt: new Date().toISOString(),
        summary: {
          totalStudents: 2,
          totalColumns: 2,
          gradedCells: 0,
          submittedUngradedCells: 2,
          notSubmittedCells: 0,
          redoCells: 0,
          zeroScoreCells: 0,
        },
        columns: [
          {
            colIndex: 0,
            columnId: "COL_HW5",
            lessonId: "COL_HW5",
            title: "Homework 5",
            sessionNumber: 5,
            lessonType: "REVIEW_AND_PRACTICE",
          },
          {
            colIndex: 1,
            columnId: "COL_CP1",
            lessonId: "COL_CP1",
            title: "Bài kiểm tra định kỳ lần 1 - CP1",
            sessionNumber: 5,
            lessonType: "CHECKPOINT",
          },
        ],
        rows: [
          {
            studentId: "STU_W1_01",
            fullName: "Nguyễn Minh Khoa",
            isActive: true,
            averageScore: null,
            gradedCount: 0,
            submittedUngradedCount: 2,
            notSubmittedCount: 0,
            redoCount: 0,
            cells: {
              COL_HW5: {
                columnId: "COL_HW5",
                lessonId: "COL_HW5",
                sessionNumber: 5,
                status: "SUBMITTED_UNGRADED",
                score: null,
                maxScore: 100,
                submissionId: "SUB_W1_HW5",
                attachments: ["uploads/hw5.py"],
                rawText: "Submitted",
              },
              COL_CP1: {
                columnId: "COL_CP1",
                lessonId: "COL_CP1",
                sessionNumber: 5,
                status: "SUBMITTED_UNGRADED",
                score: null,
                maxScore: 100,
                submissionId: "SUB_W1_CP1",
                attachments: ["uploads/cp1.py"],
                rawText: "Submitted",
              },
            },
          },
        ],
      });

      const hw5Rec = {
        classId,
        sessionId,
        studentId: "STU_W1_01",
        submissionId: "SUB_W1_HW5",
        originalFileName: "hw5.py",
        localFilePath: hw5File,
        fileHash: "hash_w1_hw5",
        parseStatus: "PARSED" as const,
        parseErrorReason: null,
        criteriaGradesJson: "[]",
        calculatedScore: 80,
        teacherOverrideScore: null,
        decision: "GRADE" as const,
        feedbackHtml: "<p>Existing HW5 draft</p>",
        contentHash: "",
        status: "WAITING_APPROVAL" as const,
        verifiedAt: null,
        errorMessage: null,
      };
      homeworkSubmissionRepo.upsert(hw5Rec);

      const approvedCpRec: any = {
        classId,
        sessionId,
        studentId: "STU_W1_02",
        submissionId: "SUB_W1_APPROVED_KEEP",
        originalFileName: "cp1.py",
        localFilePath: cp1File,
        fileHash: "hash_w1_approved",
        parseStatus: "PARSED" as const,
        parseErrorReason: null,
        criteriaGradesJson: "[]",
        calculatedScore: 95,
        teacherOverrideScore: null,
        decision: "GRADE" as const,
        feedbackHtml: "<p>Approved grade</p>",
        contentHash: "",
        status: "APPROVED" as const,
        verifiedAt: null,
        errorMessage: null,
      };
      approvedCpRec.contentHash = computeHomeworkContentHash(approvedCpRec);
      homeworkSubmissionRepo.upsert(approvedCpRec);

      const cp1Rec = {
        classId,
        sessionId,
        studentId: "STU_W1_01",
        submissionId: "SUB_W1_CP1",
        originalFileName: "cp1.py",
        localFilePath: cp1File,
        fileHash: "hash_w1_cp1",
        parseStatus: "PARSED" as const,
        parseErrorReason: null,
        criteriaGradesJson: "[]",
        calculatedScore: 0,
        teacherOverrideScore: null,
        decision: "GRADE" as const,
        feedbackHtml: "",
        contentHash: "",
        status: "PENDING" as const,
        verifiedAt: null,
        errorMessage: null,
      };
      homeworkSubmissionRepo.upsert(cp1Rec);

      const origGradeBatch = HomeworkAiGrader.gradeBatchSubmissions.bind(HomeworkAiGrader);
      const gradedInvocations: Array<{ rubricId: string; title: string; count: number }> = [];
      (HomeworkAiGrader as any).gradeBatchSubmissions = async (
        candidates: any[],
        rubric: any
      ) => {
        gradedInvocations.push({
          rubricId: rubric.rubricId,
          title: rubric.assignmentTitle,
          count: candidates.length,
        });
        return candidates.map((c) => ({
          submissionId: c.submissionId,
          studentId: c.studentId,
          parseStatus: "PARSED",
          status: "WAITING_APPROVAL",
          calculatedScore: 90,
        }));
      };

      try {
        // 1B-1: Mismatch via rubricId (HOMEWORK target with CHECKPOINT rubricId PTI_SESSION_05)
        const r1 = await downloadAndGradeRoute.POST(
          makeLocalPost("http://127.0.0.1:3000/api/homework-grader/download-and-grade", {
            classId,
            classCode: classId,
            sessionId,
            lessonId: "COL_HW5",
            lessonKind: "HOMEWORK",
            rubricId: "PTI_SESSION_05",
            skipDownload: true,
          })
        );
        assert.equal(r1.status, 400, "HOMEWORK + rubricId=PTI_SESSION_05 MUST return HTTP 400");
        assert.equal(gradedInvocations.length, 0, "MUST NOT invoke gradeBatchSubmissions on mismatch");

        // 1B-2: Mismatch via body.rubric (CHECKPOINT rubric passed directly for HOMEWORK target)
        const r2 = await downloadAndGradeRoute.POST(
          makeLocalPost("http://127.0.0.1:3000/api/homework-grader/download-and-grade", {
            classId,
            classCode: classId,
            sessionId,
            lessonId: "COL_HW5",
            lessonKind: "HOMEWORK",
            rubric: seedRubrics[0], // PTI_SESSION_05 (CHECKPOINT)
            skipDownload: true,
          })
        );
        assert.equal(r2.status, 400, "HOMEWORK + CHECKPOINT body.rubric MUST return HTTP 400");
        assert.equal(gradedInvocations.length, 0);

        // 1B-3: Mismatch via body.rubric (HOMEWORK rubric passed directly for CHECKPOINT target)
        const r3 = await downloadAndGradeRoute.POST(
          makeLocalPost("http://127.0.0.1:3000/api/homework-grader/download-and-grade", {
            classId,
            classCode: classId,
            sessionId,
            lessonId: "COL_CP1",
            lessonKind: "CHECKPOINT",
            rubric: seedRubrics[1], // PTI_HW_05 (HOMEWORK)
            skipDownload: true,
          })
        );
        assert.equal(r3.status, 400, "CHECKPOINT + HOMEWORK body.rubric MUST return HTTP 400");
        assert.equal(gradedInvocations.length, 0);

        // 1B-4: Mismatch via body.rubric wrong course (CSA rubric for PTI class)
        const r4 = await downloadAndGradeRoute.POST(
          makeLocalPost("http://127.0.0.1:3000/api/homework-grader/download-and-grade", {
            classId,
            classCode: classId,
            sessionId,
            lessonId: "COL_CP1",
            lessonKind: "CHECKPOINT",
            rubric: seedRubrics[3], // CSA_SESSION_05
            skipDownload: true,
          })
        );
        assert.equal(r4.status, 400, "Wrong-course body.rubric MUST return HTTP 400");
        assert.equal(gradedInvocations.length, 0);

        // 1B-5: Mismatch via body.rubric wrong sessionNumber (session 2 for session 5)
        const r5 = await downloadAndGradeRoute.POST(
          makeLocalPost("http://127.0.0.1:3000/api/homework-grader/download-and-grade", {
            classId,
            classCode: classId,
            sessionId,
            lessonId: "COL_HW5",
            lessonKind: "HOMEWORK",
            rubric: {
              ...seedRubrics[1],
              rubricId: "PTI_HW_02",
              sessionNumber: 2,
            },
            skipDownload: true,
          })
        );
        assert.equal(r5.status, 400, "Wrong-session body.rubric MUST return HTTP 400");
        assert.equal(gradedInvocations.length, 0);

        // 1B-6: Spoofed body.rubric keeping stored CHECKPOINT rubricId PTI_SESSION_05 with forged lessonKind="HOMEWORK"
        const r6 = await downloadAndGradeRoute.POST(
          makeLocalPost("http://127.0.0.1:3000/api/homework-grader/download-and-grade", {
            classId,
            classCode: classId,
            sessionId,
            lessonId: "COL_HW5",
            lessonKind: "HOMEWORK",
            rubric: {
              ...seedRubrics[0],
              lessonKind: "HOMEWORK",
            },
            skipDownload: true,
          })
        );
        assert.equal(
          r6.status,
          400,
          "Forging lessonKind='HOMEWORK' on stored CHECKPOINT rubricId PTI_SESSION_05 MUST return HTTP 400"
        );
        assert.equal(gradedInvocations.length, 0);

        // 1B-7: Spoofed lessonKind="HOMEWORK" against dedicated CHECKPOINT matrix column COL_CP1
        const r7 = await downloadAndGradeRoute.POST(
          makeLocalPost("http://127.0.0.1:3000/api/homework-grader/download-and-grade", {
            classId,
            classCode: classId,
            sessionId,
            lessonId: "COL_CP1",
            lessonKind: "HOMEWORK",
            rubric: seedRubrics[1],
            skipDownload: true,
          })
        );
        assert.equal(
          r7.status,
          400,
          "Spoofing lessonKind='HOMEWORK' on CHECKPOINT column COL_CP1 MUST return HTTP 400"
        );
        assert.equal(gradedInvocations.length, 0);

        // 1B-8: Conflicting body.rubricId vs body.rubric.rubricId
        const r8 = await downloadAndGradeRoute.POST(
          makeLocalPost("http://127.0.0.1:3000/api/homework-grader/download-and-grade", {
            classId,
            classCode: classId,
            sessionId,
            lessonId: "COL_HW5",
            lessonKind: "HOMEWORK",
            rubricId: "PTI_SESSION_05",
            rubric: seedRubrics[1],
            skipDownload: true,
          })
        );
        assert.equal(r8.status, 400, "Conflicting rubricId vs body.rubric.rubricId MUST return HTTP 400");
        assert.equal(gradedInvocations.length, 0);

        // 1B-8b: Matching scope but invalid 100-point scale (sum 80 != 100) MUST return HTTP 400
        const r8b = await downloadAndGradeRoute.POST(
          makeLocalPost("http://127.0.0.1:3000/api/homework-grader/download-and-grade", {
            classId,
            classCode: classId,
            sessionId,
            lessonId: "COL_HW5",
            lessonKind: "HOMEWORK",
            rubric: {
              ...seedRubrics[1],
              criteria: [
                {
                  criterionId: "C1",
                  name: "Bad scale",
                  maxPoints: 80,
                  description: "d1",
                  expectedSnippetOrConcept: "",
                },
              ],
            },
            skipDownload: true,
          })
        );
        assert.equal(r8b.status, 400, "Matching scope with total 80 != 100 MUST return HTTP 400");
        assert.equal(gradedInvocations.length, 0);

        // Existing submissions & approvals MUST remain completely intact
        assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_W1_HW5")?.calculatedScore, 80);
        assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_W1_APPROVED_KEEP")?.status, "APPROVED");
        assert.equal(
          homeworkSubmissionRepo.findBySubmissionId("SUB_W1_APPROVED_KEEP")?.contentHash,
          approvedCpRec.contentHash
        );

        // 1B-9: Valid control — custom-edited unsaved draft body.rubric passing strict scope + 100pt validation
        const customDraftHw5 = {
          rubricId: "PTI_HW_05",
          courseCode: "PTI",
          sessionNumber: 5,
          lessonKind: "HOMEWORK" as const,
          assignmentTitle: "Custom Draft BTVN Buổi 5",
          assignmentPrompt: "Edited in-memory draft",
          maxTotalScore: 100,
          criteria: [
            {
              criterionId: "C1",
              name: "Custom C1",
              maxPoints: 60,
              description: "d1",
              expectedSnippetOrConcept: "",
            },
            {
              criterionId: "C2",
              name: "Custom C2",
              maxPoints: 40,
              description: "d2",
              expectedSnippetOrConcept: "",
            },
          ],
        };
        const rOkCustom = await downloadAndGradeRoute.POST(
          makeLocalPost("http://127.0.0.1:3000/api/homework-grader/download-and-grade", {
            classId,
            classCode: classId,
            sessionId,
            lessonId: "COL_HW5",
            lessonKind: "HOMEWORK",
            rubricId: "PTI_HW_05",
            rubric: customDraftHw5,
            skipDownload: true,
          })
        );
        assert.equal(rOkCustom.status, 200, "Matching custom-edited draft rubric MUST succeed (HTTP 200)");
        assert.equal(gradedInvocations.length, 1);
        assert.equal(gradedInvocations[0].rubricId, "PTI_HW_05");
        assert.equal(gradedInvocations[0].title, "Custom Draft BTVN Buổi 5");

        // 1B-10: Valid control — stored CHECKPOINT rubric resolved cleanly for COL_CP1
        const rOkCp = await downloadAndGradeRoute.POST(
          makeLocalPost("http://127.0.0.1:3000/api/homework-grader/download-and-grade", {
            classId,
            classCode: classId,
            sessionId,
            lessonId: "COL_CP1",
            lessonKind: "CHECKPOINT",
            rubricId: "PTI_SESSION_05",
            skipDownload: true,
          })
        );
        assert.equal(rOkCp.status, 200, "Matching CHECKPOINT rubricId MUST succeed (HTTP 200)");
        assert.equal(gradedInvocations.length, 2);
        assert.equal(gradedInvocations[1].rubricId, "PTI_SESSION_05");

        // 1B-11 (P3-5): Stale score_matrix_cache lacking a newly added lessonId MUST NOT fail with 400
        // as long as rubric scope matches (while mismatched rubric for that same unknown lessonId still fails 400!)
        const rStaleMissingColOk = await downloadAndGradeRoute.POST(
          makeLocalPost("http://127.0.0.1:3000/api/homework-grader/download-and-grade", {
            classId,
            classCode: classId,
            sessionId,
            lessonId: "COL_HW5_NEW_NOT_IN_STALE_CACHE",
            lessonKind: "HOMEWORK",
            rubricId: "PTI_HW_05",
            skipDownload: true,
          })
        );
        assert.equal(
          rStaleMissingColOk.status,
          200,
          "Stale cache lacking newly added lessonId MUST NOT block grading with 400 when rubric matches scope"
        );
        assert.equal(gradedInvocations.length, 3);

        const rStaleMissingColBadRubric = await downloadAndGradeRoute.POST(
          makeLocalPost("http://127.0.0.1:3000/api/homework-grader/download-and-grade", {
            classId,
            classCode: classId,
            sessionId,
            lessonId: "COL_HW5_NEW_NOT_IN_STALE_CACHE",
            lessonKind: "HOMEWORK",
            rubricId: "PTI_SESSION_05",
            skipDownload: true,
          })
        );
        assert.equal(
          rStaleMissingColBadRubric.status,
          400,
          "Even when lessonId is absent from stale cache, mismatched CHECKPOINT rubric for HOMEWORK MUST still return 400"
        );
        assert.equal(gradedInvocations.length, 3);
      } finally {
        (HomeworkAiGrader as any).gradeBatchSubmissions = origGradeBatch;
      }

      console.log("  -> PASS [W1-01].");
    }

    // =========================================================================
    // [W1-02] Prevent silent wipe of corrupt JSON config files
    // =========================================================================
    console.log("\n[W1-02] Kiểm thử chặn ghi đè tệp JSON cấu hình hỏng & 0 disk write dataset...");
    {
      // 2A. Missing file (ENOENT) still initializes cleanly with fallback []
      const zaloFilePath = path.join(tmpConfigDir, "zalo_templates.json");
      if (fs.existsSync(zaloFilePath)) fs.rmSync(zaloFilePath, { recursive: true, force: true });
      const initZalo = getZaloTemplates();
      assert.deepEqual(initZalo, [], "Missing config file (ENOENT) must initialize to []");
      assert.equal(fs.existsSync(zaloFilePath), true);

      // 2B. Corrupt JSON syntax in grading_rubrics.json
      const rubricsFilePath = path.join(tmpConfigDir, "grading_rubrics.json");
      const corruptRubricsRaw = '{"corrupt": [1, 2, INVALID_JSON';
      fs.writeFileSync(rubricsFilePath, corruptRubricsRaw, "utf8");
      const corruptRubricsBuf = fs.readFileSync(rubricsFilePath);

      assert.throws(
        () => getGradingRubrics(),
        (err: any) =>
          err instanceof Error &&
          err.name === "ConfigFileCorruptError" &&
          /grading_rubrics\.json/i.test(err.message) &&
          /không ghi đè|bảo toàn|khôi phục/i.test(err.message),
        "Corrupt grading_rubrics.json MUST throw ConfigFileCorruptError with Vietnamese recovery guidance"
      );
      assert.deepEqual(
        fs.readFileSync(rubricsFilePath),
        corruptRubricsBuf,
        "Corrupt grading_rubrics.json MUST remain byte-for-byte identical after failed read"
      );

      // GET /api/config MUST fail (500), never silently return []
      const cfgGetErr = await configRoute.GET(makeLocalGet("http://127.0.0.1:3000/api/config"));
      assert.equal(cfgGetErr.status, 500, "GET /api/config on corrupt JSON MUST return 500");
      assert.deepEqual(fs.readFileSync(rubricsFilePath), corruptRubricsBuf);

      // POST /api/config (section=rubrics) MUST fail cleanly without overwriting corrupt file
      const cfgPostErr = await configRoute.POST(
        makeLocalPost("http://127.0.0.1:3000/api/config", {
          section: "rubrics",
          rubrics: seedRubrics,
        })
      );
      assert.equal(cfgPostErr.status, 500, "POST /api/config on corrupt rubrics JSON MUST return 500");
      assert.deepEqual(
        fs.readFileSync(rubricsFilePath),
        corruptRubricsBuf,
        "POST /api/config MUST NOT overwrite corrupt grading_rubrics.json"
      );

      // POST /api/homework-grader/rubric-ai with pendingDatasetWrite MUST cause 0 disk writes!
      const corruptDatasetRubricId = "PTI_CORRUPT_NO_WRITE_05";
      const expectedDatasetDir = path.join(
        tmpConfigDir,
        "checkpoint-datasets",
        corruptDatasetRubricId
      );
      const rubricAiErr = await rubricAiRoute.POST(
        makeLocalPost("http://127.0.0.1:3000/api/homework-grader/rubric-ai", {
          mode: "save",
          classCode: "VT-C4K-PTI12",
          sessionNumber: 5,
          lessonKind: "HOMEWORK",
          rubricId: corruptDatasetRubricId,
          assignmentTitle: "Should Fail Before Writing Dataset",
          assignmentPrompt: "Test",
          criteria: sampleCriteria100,
          datasetFile: {
            fileName: "must_not_exist.csv",
            base64Data: Buffer.from("a,b\n1,2\n", "utf8").toString("base64"),
          },
        })
      );
      assert.ok(
        rubricAiErr.status === 500 || rubricAiErr.status === 409,
        `rubric-ai POST on corrupt grading_rubrics.json MUST return 500/409, got ${rubricAiErr.status}`
      );
      assert.equal(
        fs.existsSync(expectedDatasetDir),
        false,
        "rubric-ai MUST NOT create dataset directory or write dataset file when grading_rubrics.json is corrupt!"
      );
      assert.deepEqual(
        fs.readFileSync(rubricsFilePath),
        corruptRubricsBuf,
        "rubric-ai MUST leave corrupt grading_rubrics.json untouched byte-for-byte!"
      );

      // 2C. Wrong root JSON type (object instead of array in courses_syllabus.json; string in quick_tags.json)
      const coursesPath = path.join(tmpConfigDir, "courses_syllabus.json");
      const quickTagsPath = path.join(tmpConfigDir, "quick_tags.json");
      const wrongObjRaw = '{"notAnArray": true}';
      const wrongStrRaw = '"plain-string-not-array"';
      fs.writeFileSync(coursesPath, wrongObjRaw, "utf8");
      fs.writeFileSync(quickTagsPath, wrongStrRaw, "utf8");

      assert.throws(
        () => getCoursesSyllabus(),
        (err: any) => err instanceof Error && err.name === "ConfigFileCorruptError",
        "Object root in courses_syllabus.json MUST throw ConfigFileCorruptError"
      );
      assert.equal(fs.readFileSync(coursesPath, "utf8"), wrongObjRaw);

      assert.throws(
        () => getQuickTags(),
        (err: any) => err instanceof Error && err.name === "ConfigFileCorruptError",
        "String root in quick_tags.json MUST throw ConfigFileCorruptError"
      );
      assert.equal(fs.readFileSync(quickTagsPath, "utf8"), wrongStrRaw);

      // 2D. IO error (directory at file path -> EISDIR) MUST throw ConfigFileCorruptError, NOT overwrite
      fs.rmSync(zaloFilePath, { force: true });
      fs.mkdirSync(zaloFilePath, { recursive: true });
      assert.throws(
        () => getZaloTemplates(),
        (err: any) => err instanceof Error && err.name === "ConfigFileCorruptError",
        "IO error (EISDIR) on zalo_templates.json MUST throw ConfigFileCorruptError"
      );
      assert.equal(fs.statSync(zaloFilePath).isDirectory(), true);

      // Restore clean valid JSON files for subsequent tests
      fs.rmSync(zaloFilePath, { recursive: true, force: true });
      fs.writeFileSync(coursesPath, "[]", "utf8");
      fs.writeFileSync(quickTagsPath, "[]", "utf8");
      fs.writeFileSync(rubricsFilePath, JSON.stringify(seedRubrics, null, 2), "utf8");

      // 2E (P3-6): Failed dataset write (target dataset path occupied by a directory -> EISDIR)
      // MUST abort BEFORE saveGradingRubrics() so rubric is NOT saved without its dataset!
      const dsFailRubricId = "PTI_DS_FAIL_06";
      const dsFailDir = path.join(tmpConfigDir, "checkpoint-datasets", dsFailRubricId);
      const blockingTargetDir = path.join(dsFailDir, "blocked.csv");
      fs.mkdirSync(blockingTargetDir, { recursive: true });
      const rubricsSnapshotBeforeDsFail = fs.readFileSync(rubricsFilePath, "utf8");
      const dsFailRes = await rubricAiRoute.POST(
        makeLocalPost("http://127.0.0.1:3000/api/homework-grader/rubric-ai", {
          mode: "save",
          classCode: "VT-C4K-PTI12",
          sessionNumber: 6,
          lessonKind: "HOMEWORK",
          rubricId: dsFailRubricId,
          assignmentTitle: "Must Not Commit Without Dataset",
          assignmentPrompt: "Test P3-6 atomicity",
          criteria: sampleCriteria100,
          datasetFile: {
            fileName: "blocked.csv",
            base64Data: Buffer.from("a,b\n1,2\n", "utf8").toString("base64"),
          },
        })
      );
      assert.equal(
        dsFailRes.status,
        500,
        "Dataset write failure (EISDIR) MUST return HTTP 500"
      );
      assert.equal(
        fs.readFileSync(rubricsFilePath, "utf8"),
        rubricsSnapshotBeforeDsFail,
        "P3-6: Failed dataset write MUST NOT commit rubric to grading_rubrics.json"
      );
      fs.rmSync(dsFailDir, { recursive: true, force: true });

      console.log("  -> PASS [W1-02].");
    }

    // =========================================================================
    // [W1-07] Unify dataset path resolution to resolveConfigDir()
    // =========================================================================
    console.log("\n[W1-07] Kiểm thử đồng nhất đường dẫn checkpoint-datasets theo resolveConfigDir()...");
    {
      // Confirm MINDX_CONFIG_DIR is unset and MINDX_DATA_DIR is active
      assert.equal(process.env.MINDX_CONFIG_DIR, undefined);
      assert.equal(resolveConfigDir(), tmpConfigDir);

      const dsRubricId = "PTI_HW_05";
      const csvContent = "col1,col2\nalpha,10\nbeta,20\n";
      const realWorkspaceDatasetDir = path.resolve(
        repoRoot,
        "data",
        "config",
        "checkpoint-datasets",
        dsRubricId
      );
      const realExistedBefore = fs.existsSync(realWorkspaceDatasetDir);

      const saveDsRes = await rubricAiRoute.POST(
        makeLocalPost("http://127.0.0.1:3000/api/homework-grader/rubric-ai", {
          mode: "save",
          classCode: "VT-C4K-PTI12",
          sessionNumber: 5,
          lessonKind: "HOMEWORK",
          rubricId: dsRubricId,
          assignmentTitle: "BTVN Buổi 5 PTI (with dataset)",
          assignmentPrompt: "Đọc wave1_data.csv",
          criteria: sampleCriteria100,
          datasetFile: {
            fileName: "wave1_data.csv",
            base64Data: Buffer.from(csvContent, "utf8").toString("base64"),
          },
        })
      );
      assert.equal(saveDsRes.status, 200, "Saving rubric with dataset under MINDX_DATA_DIR MUST succeed");
      const saveDsJson = await saveDsRes.json();
      assert.deepEqual(saveDsJson.data.datasetFiles, ["wave1_data.csv"]);

      // Dataset file MUST exist inside MINDX_DATA_DIR/config/checkpoint-datasets/PTI_HW_05/
      const expectedTmpCsv = path.join(
        tmpConfigDir,
        "checkpoint-datasets",
        dsRubricId,
        "wave1_data.csv"
      );
      assert.equal(
        fs.existsSync(expectedTmpCsv),
        true,
        `Dataset MUST be written under MINDX_DATA_DIR/config (${expectedTmpCsv})`
      );
      assert.equal(fs.readFileSync(expectedTmpCsv, "utf8"), csvContent);

      // Must NOT have leaked into real workspace data/config/checkpoint-datasets!
      assert.equal(
        fs.existsSync(realWorkspaceDatasetDir),
        realExistedBefore,
        "Dataset write MUST NOT leak into real workspace data/config/checkpoint-datasets!"
      );

      // resolveRubricDatasetFiles MUST read from MINDX_DATA_DIR/config/checkpoint-datasets/
      const loadedDatasets = resolveRubricDatasetFiles(dsRubricId);
      assert.equal(loadedDatasets.length, 1);
      assert.equal(loadedDatasets[0].fileName, "wave1_data.csv");
      assert.equal(loadedDatasets[0].buffer.toString("utf8"), csvContent);

      // GET /api/homework-grader/rubric-ai MUST list the dataset file from MINDX_DATA_DIR
      const getDsRes = await rubricAiRoute.GET(
        makeLocalGet(
          "http://127.0.0.1:3000/api/homework-grader/rubric-ai?classCode=VT-C4K-PTI12&sessionNumber=5&lessonKind=HOMEWORK"
        )
      );
      assert.equal(getDsRes.status, 200);
      const getDsJson = await getDsRes.json();
      assert.deepEqual(getDsJson.data.datasetFiles, ["wave1_data.csv"]);

      // Path traversal guards MUST still reject malicious rubricIds
      assert.deepEqual(resolveRubricDatasetFiles(".."), []);
      assert.deepEqual(resolveRubricDatasetFiles("../config"), []);
      assert.deepEqual(resolveRubricDatasetFiles("PTI_HW_05/../../etc"), []);
      const traversalPost = await rubricAiRoute.POST(
        makeLocalPost("http://127.0.0.1:3000/api/homework-grader/rubric-ai", {
          mode: "save",
          classCode: "VT-C4K-PTI12",
          sessionNumber: 5,
          lessonKind: "HOMEWORK",
          rubricId: "../evil",
          criteria: sampleCriteria100,
        })
      );
      assert.equal(traversalPost.status, 400);

      // Verify MINDX_CONFIG_DIR override takes precedence over MINDX_DATA_DIR cleanly
      const altConfigDir = path.join(tmpRoot, "alt-config-dir");
      fs.mkdirSync(altConfigDir, { recursive: true });
      process.env.MINDX_CONFIG_DIR = altConfigDir;
      try {
        assert.equal(resolveConfigDir(), altConfigDir);
        assert.deepEqual(
          resolveRubricDatasetFiles(dsRubricId),
          [],
          "When MINDX_CONFIG_DIR switches to empty alt dir, old MINDX_DATA_DIR datasets must not leak"
        );
        const altSaveRes = await rubricAiRoute.POST(
          makeLocalPost("http://127.0.0.1:3000/api/homework-grader/rubric-ai", {
            mode: "save",
            classCode: "VT-C4K-PTI12",
            sessionNumber: 5,
            lessonKind: "HOMEWORK",
            rubricId: dsRubricId,
            assignmentTitle: "Alt Config Dir Test",
            assignmentPrompt: "Alt dir",
            criteria: sampleCriteria100,
            datasetFile: {
              fileName: "alt_override.csv",
              base64Data: Buffer.from("x\n99\n", "utf8").toString("base64"),
            },
          })
        );
        assert.equal(altSaveRes.status, 200);
        const altLoaded = resolveRubricDatasetFiles(dsRubricId);
        assert.equal(altLoaded.length, 1);
        assert.equal(altLoaded[0].fileName, "alt_override.csv");
        assert.equal(
          fs.existsSync(path.join(altConfigDir, "checkpoint-datasets", dsRubricId, "alt_override.csv")),
          true
        );
      } finally {
        delete process.env.MINDX_CONFIG_DIR;
      }

      console.log("  -> PASS [W1-07].");
    }

    // =========================================================================
    // [W1-11] Preserve lessonKind in /api/config rubrics save
    // =========================================================================
    console.log("\n[W1-11] Kiểm thử bảo toàn & xác thực lessonKind trên POST /api/config (section=rubrics)...");
    {
      const getCfgBefore = await configRoute.GET(makeLocalGet("http://127.0.0.1:3000/api/config"));
      assert.equal(getCfgBefore.status, 200);
      const cfgBeforeJson = await getCfgBefore.json();

      const rubricsToSave = [
        {
          rubricId: "PTI_LAB_05",
          courseCode: "PTI",
          sessionNumber: 5,
          lessonKind: "homework", // lowercase -> normalized to HOMEWORK
          assignmentTitle: "Lab thực hành buổi 5",
          assignmentPrompt: "Custom rubricId for Homework 5",
          maxTotalScore: 100,
          criteria: sampleCriteria100,
        },
        {
          rubricId: "PTI_CP_CUSTOM_05",
          courseCode: "PTI",
          sessionNumber: 5,
          lessonKind: "CHECKPOINT",
          assignmentTitle: "Checkpoint 1 PTI Custom",
          assignmentPrompt: "Custom Checkpoint 1",
          maxTotalScore: 100,
          criteria: sampleCriteria100,
        },
        {
          rubricId: "PTA_SESSION_02",
          courseCode: "PTA",
          sessionNumber: 2,
          assignmentTitle: "BTVN Buổi 2 PTA",
          assignmentPrompt: "Legacy no-lessonKind rubric",
          maxTotalScore: 100,
          criteria: sampleCriteria100,
        },
      ];

      const saveRes = await configRoute.POST(
        makeLocalPost("http://127.0.0.1:3000/api/config", {
          section: "rubrics",
          expectedRevision: cfgBeforeJson.revisions.rubrics,
          rubrics: rubricsToSave,
        })
      );
      assert.equal(saveRes.status, 200, "Valid rubrics with lessonKind MUST save cleanly (HTTP 200)");
      const saveJson = await saveRes.json();
      const savedLab = saveJson.rubrics.find((r: any) => r.rubricId === "PTI_LAB_05");
      const savedCp = saveJson.rubrics.find((r: any) => r.rubricId === "PTI_CP_CUSTOM_05");
      const savedLegacy = saveJson.rubrics.find((r: any) => r.rubricId === "PTA_SESSION_02");
      assert.equal(savedLab?.lessonKind, "HOMEWORK", "PTI_LAB_05 MUST preserve lessonKind='HOMEWORK'");
      assert.equal(savedCp?.lessonKind, "CHECKPOINT", "PTI_CP_CUSTOM_05 MUST preserve lessonKind='CHECKPOINT'");
      assert.equal(
        Object.prototype.hasOwnProperty.call(savedLegacy, "lessonKind"),
        false,
        "Legacy rubric without lessonKind MUST omit lessonKind key"
      );

      // Reload from disk via GET /api/config & resolveRubricForTarget
      const reloadRes = await configRoute.GET(makeLocalGet("http://127.0.0.1:3000/api/config"));
      assert.equal(reloadRes.status, 200);
      const reloadJson = await reloadRes.json();
      const reloadedLab = reloadJson.rubrics.find((r: any) => r.rubricId === "PTI_LAB_05");
      assert.equal(reloadedLab?.lessonKind, "HOMEWORK", "Reloaded PTI_LAB_05 MUST still have lessonKind='HOMEWORK'");

      const resolvedHw5 = resolveRubricForTarget(reloadJson.rubrics, {
        classCode: "VT-C4K-PTI12",
        sessionNumber: 5,
        lessonKind: "HOMEWORK",
      });
      assert.equal(
        resolvedHw5?.rubricId,
        "PTI_LAB_05",
        "After /api/config round-trip, custom PTI_LAB_05 MUST still resolve for HOMEWORK session 5!"
      );
      const resolvedCp1 = resolveRubricForTarget(reloadJson.rubrics, {
        classCode: "VT-C4K-PTI12",
        sessionNumber: 5,
        lessonKind: "CHECKPOINT",
      });
      assert.equal(resolvedCp1?.rubricId, "PTI_CP_CUSTOM_05");

      // Invalid non-empty lessonKind values MUST be rejected with HTTP 400 and 0 disk writes
      const rubricsDiskBeforeInvalid = fs.readFileSync(
        path.join(tmpConfigDir, "grading_rubrics.json"),
        "utf8"
      );
      for (const badKind of ["QUIZ", "FINAL_EXAM", 123, true, { kind: "HOMEWORK" }]) {
        const badRes = await configRoute.POST(
          makeLocalPost("http://127.0.0.1:3000/api/config", {
            section: "rubrics",
            expectedRevision: reloadJson.revisions.rubrics,
            rubrics: [
              {
                ...rubricsToSave[0],
                lessonKind: badKind,
              },
            ],
          })
        );
        assert.equal(
          badRes.status,
          400,
          `Invalid lessonKind=${JSON.stringify(badKind)} MUST return HTTP 400`
        );
      }

      // Contradictory *_HW_XX with lessonKind="CHECKPOINT" MUST be rejected with HTTP 400
      const contradictoryRes = await configRoute.POST(
        makeLocalPost("http://127.0.0.1:3000/api/config", {
          section: "rubrics",
          expectedRevision: reloadJson.revisions.rubrics,
          rubrics: [
            {
              ...rubricsToSave[0],
              rubricId: "PTI_HW_05",
              lessonKind: "CHECKPOINT",
            },
          ],
        })
      );
      assert.equal(
        contradictoryRes.status,
        400,
        "Contradictory rubricId='PTI_HW_05' with lessonKind='CHECKPOINT' MUST return HTTP 400"
      );

      assert.equal(
        fs.readFileSync(path.join(tmpConfigDir, "grading_rubrics.json"), "utf8"),
        rubricsDiskBeforeInvalid,
        "Rejected /api/config rubric saves MUST cause 0 disk mutations"
      );

      console.log("  -> PASS [W1-11].");
    }

    // =========================================================================
    // [W1-N3] Unused zalo_templates.json / grading_rubrics.json corruption
    //         must NOT crash /session-comments/list or /syllabus-config
    // =========================================================================
    console.log("\n[W1-N3] Kiểm thử cô lập lỗi tệp JSON không dùng (zalo_templates / grading_rubrics)...");
    {
      const zaloFilePath = path.join(tmpConfigDir, "zalo_templates.json");
      const rubricsFilePath = path.join(tmpConfigDir, "grading_rubrics.json");
      const coursesPath = path.join(tmpConfigDir, "courses_syllabus.json");
      const quickTagsPath = path.join(tmpConfigDir, "quick_tags.json");

      const validCoursesRaw = JSON.stringify([], null, 2);
      const validQuickTagsRaw = JSON.stringify([], null, 2);
      const validRubricsRaw = fs.readFileSync(rubricsFilePath, "utf8");
      fs.writeFileSync(coursesPath, validCoursesRaw, "utf8");
      fs.writeFileSync(quickTagsPath, validQuickTagsRaw, "utf8");

      // Corrupt zalo_templates.json with truncated JSON "["
      const corruptZaloRaw = "[";
      fs.writeFileSync(zaloFilePath, corruptZaloRaw, "utf8");
      const corruptZaloBuf = fs.readFileSync(zaloFilePath);

      // 1) GET /api/session-comments/list MUST return 200 and preserve corrupt zalo_templates.json byte-for-byte
      const scListRes = await sessionCommentsListRoute.GET(
        makeLocalGet("http://127.0.0.1:3000/api/session-comments/list")
      );
      assert.equal(
        scListRes.status,
        200,
        "GET /api/session-comments/list MUST return 200 even when zalo_templates.json is corrupt"
      );
      const scListJson = await scListRes.json();
      assert.equal(scListJson.success, true);
      assert.deepEqual(
        scListJson.data.zaloTemplates,
        [],
        "GET /api/session-comments/list must keep backward-compatible empty zaloTemplates array"
      );
      assert.deepEqual(
        fs.readFileSync(zaloFilePath),
        corruptZaloBuf,
        "Corrupt zalo_templates.json MUST stay byte-for-byte untouched after /api/session-comments/list"
      );

      // 2) GET /api/config?sections=courses,quickTags MUST return 200 with only requested sections
      const scopedCfgRes = await configRoute.GET(
        makeLocalGet("http://127.0.0.1:3000/api/config?sections=courses,quickTags")
      );
      assert.equal(
        scopedCfgRes.status,
        200,
        "GET /api/config?sections=courses,quickTags MUST return 200 when zalo_templates.json is corrupt"
      );
      const scopedCfgJson = await scopedCfgRes.json();
      assert.equal(scopedCfgJson.success, true);
      assert.ok(Array.isArray(scopedCfgJson.courses));
      assert.ok(Array.isArray(scopedCfgJson.quickTags));
      assert.equal(Object.prototype.hasOwnProperty.call(scopedCfgJson, "rubrics"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(scopedCfgJson, "zaloTemplates"), false);
      assert.equal(typeof scopedCfgJson.revisions?.courses, "string");
      assert.equal(typeof scopedCfgJson.revisions?.quickTags, "string");
      assert.equal(Object.prototype.hasOwnProperty.call(scopedCfgJson.revisions, "rubrics"), false);
      assert.equal(
        Object.prototype.hasOwnProperty.call(scopedCfgJson.revisions, "zaloTemplates"),
        false
      );
      assert.equal(typeof scopedCfgJson.updatedAtBySection?.courses, "string");
      assert.equal(typeof scopedCfgJson.updatedAtBySection?.quickTags, "string");
      assert.equal(
        Object.prototype.hasOwnProperty.call(scopedCfgJson.updatedAtBySection, "rubrics"),
        false
      );
      assert.equal(
        Object.prototype.hasOwnProperty.call(scopedCfgJson.updatedAtBySection, "zaloTemplates"),
        false
      );
      assert.deepEqual(
        fs.readFileSync(zaloFilePath),
        corruptZaloBuf,
        "Corrupt zalo_templates.json MUST stay byte-for-byte untouched after scoped GET /api/config"
      );

      // 3) Full GET /api/config (omitting ?sections) MUST still return 500 CONFIG_FILE_CORRUPT naming zalo_templates.json
      const fullCfgCorruptZaloRes = await configRoute.GET(
        makeLocalGet("http://127.0.0.1:3000/api/config")
      );
      assert.equal(fullCfgCorruptZaloRes.status, 500);
      const fullCfgCorruptZaloJson = await fullCfgCorruptZaloRes.json();
      assert.equal(fullCfgCorruptZaloJson.code, "CONFIG_FILE_CORRUPT");
      assert.equal(fullCfgCorruptZaloJson.fileName, "zalo_templates.json");
      assert.deepEqual(fs.readFileSync(zaloFilePath), corruptZaloBuf);

      // 4) Unknown or empty ?sections tokens MUST be rejected with HTTP 400
      for (const badQuery of [
        "sections=unknown",
        "sections=courses,unknown",
        "sections=",
        "sections=courses,",
        "sections=COURSES",
      ]) {
        const badSecRes = await configRoute.GET(
          makeLocalGet(`http://127.0.0.1:3000/api/config?${badQuery}`)
        );
        assert.equal(
          badSecRes.status,
          400,
          `GET /api/config?${badQuery} MUST be rejected with HTTP 400`
        );
      }

      // 5) Corrupt grading_rubrics.json as well -> GET /api/config?sections=courses,quickTags STILL returns 200
      const corruptRubricsBuf = Buffer.from("{bad_rubrics", "utf8");
      fs.writeFileSync(rubricsFilePath, corruptRubricsBuf);
      const scopedWithCorruptRubricsRes = await configRoute.GET(
        makeLocalGet("http://127.0.0.1:3000/api/config?sections=courses,quickTags")
      );
      assert.equal(
        scopedWithCorruptRubricsRes.status,
        200,
        "GET /api/config?sections=courses,quickTags MUST return 200 even when both zalo_templates.json & grading_rubrics.json are corrupt"
      );
      assert.deepEqual(fs.readFileSync(rubricsFilePath), corruptRubricsBuf);
      assert.deepEqual(fs.readFileSync(zaloFilePath), corruptZaloBuf);

      const scopedRubricsErrRes = await configRoute.GET(
        makeLocalGet("http://127.0.0.1:3000/api/config?sections=rubrics")
      );
      assert.equal(scopedRubricsErrRes.status, 500);
      const scopedRubricsErrJson = await scopedRubricsErrRes.json();
      assert.equal(scopedRubricsErrJson.code, "CONFIG_FILE_CORRUPT");
      assert.equal(scopedRubricsErrJson.fileName, "grading_rubrics.json");

      // 6) Corrupt courses_syllabus.json or quick_tags.json -> ?sections=courses,quickTags MUST return 500 naming the exact corrupt file
      const corruptCoursesBuf = Buffer.from("{bad_courses", "utf8");
      fs.writeFileSync(coursesPath, corruptCoursesBuf);
      const corruptCoursesRes = await configRoute.GET(
        makeLocalGet("http://127.0.0.1:3000/api/config?sections=courses,quickTags")
      );
      assert.equal(corruptCoursesRes.status, 500);
      const corruptCoursesJson = await corruptCoursesRes.json();
      assert.equal(corruptCoursesJson.code, "CONFIG_FILE_CORRUPT");
      assert.equal(corruptCoursesJson.fileName, "courses_syllabus.json");
      assert.deepEqual(fs.readFileSync(coursesPath), corruptCoursesBuf);

      fs.writeFileSync(coursesPath, validCoursesRaw, "utf8");
      const corruptQuickTagsBuf = Buffer.from("[bad_tags", "utf8");
      fs.writeFileSync(quickTagsPath, corruptQuickTagsBuf);
      const corruptQuickTagsRes = await configRoute.GET(
        makeLocalGet("http://127.0.0.1:3000/api/config?sections=courses,quickTags")
      );
      assert.equal(corruptQuickTagsRes.status, 500);
      const corruptQuickTagsJson = await corruptQuickTagsRes.json();
      assert.equal(corruptQuickTagsJson.code, "CONFIG_FILE_CORRUPT");
      assert.equal(corruptQuickTagsJson.fileName, "quick_tags.json");
      assert.deepEqual(fs.readFileSync(quickTagsPath), corruptQuickTagsBuf);

      // 7) Verify /syllabus-config fetches scoped /api/config?sections=courses,quickTags
      const syllabusPageSrc = fs.readFileSync(
        path.join(repoRoot, "src", "app", "syllabus-config", "page.tsx"),
        "utf8"
      );
      assert.equal(
        syllabusPageSrc.includes('fetch("/api/config?sections=courses,quickTags")'),
        true,
        "src/app/syllabus-config/page.tsx MUST request /api/config?sections=courses,quickTags"
      );

      // Restore valid JSON files
      fs.writeFileSync(quickTagsPath, validQuickTagsRaw, "utf8");
      fs.writeFileSync(zaloFilePath, "[]", "utf8");
      fs.writeFileSync(rubricsFilePath, validRubricsRaw, "utf8");

      console.log("  -> PASS [W1-N3].");
    }

    // =========================================================================
    // [W1-02-ATOMIC-CSV] Atomic temp-file write + rename & atomic rollback for CSV dataset
    // =========================================================================
    console.log("\n[W1-02-ATOMIC-CSV] Kiểm thử ghi nguyên tử temp-file + rename & rollback CSV dataset...");
    {
      const rubricsFilePath = path.join(tmpConfigDir, "grading_rubrics.json");
      const dsRubricId = "PTI_HW_05";
      const dsDir = path.join(tmpConfigDir, "checkpoint-datasets", dsRubricId);
      const targetCsvFile = path.join(dsDir, "atomic_dataset.csv");
      const oldCsvBuf = Buffer.from("colA,colB\n1,ORIGINAL_SAFE_CSV\n", "utf8");
      const newCsvBuf = Buffer.from("colA,colB\n2,UPDATED_NEW_CSV\n", "utf8");

      fs.mkdirSync(dsDir, { recursive: true });
      fs.writeFileSync(targetCsvFile, oldCsvBuf);
      const rubricsBeforeBuf = fs.readFileSync(rubricsFilePath);

      const origWriteFileSync = fs.writeFileSync;

      // 2F: Mid-write failure (ENOSPC after partial bytes) on sibling .tmp file
      let sawTempWrite = false;
      let sawDirectCsvWrite = false;
      try {
        (fs as any).writeFileSync = function patchedWriteFileSync(
          filePath: any,
          data: any,
          options?: any
        ) {
          const p = typeof filePath === "string" ? path.resolve(filePath) : "";
          const normP = process.platform === "win32" ? p.toLowerCase() : p;
          const normTarget =
            process.platform === "win32"
              ? path.resolve(targetCsvFile).toLowerCase()
              : path.resolve(targetCsvFile);
          const normDsDir =
            process.platform === "win32"
              ? path.resolve(dsDir).toLowerCase()
              : path.resolve(dsDir);

          if (normP === normTarget) {
            sawDirectCsvWrite = true;
          }
          if (normP.startsWith(normDsDir + path.sep) && normP.endsWith(".tmp")) {
            sawTempWrite = true;
            // Simulate partial bytes written to .tmp before disk-full error
            origWriteFileSync.call(fs, filePath, Buffer.from("colA,PARTIAL_CORRUPT"), options);
            const err: any = new Error("ENOSPC: no space left on device (simulated mid-write)");
            err.code = "ENOSPC";
            throw err;
          }
          return origWriteFileSync.call(fs, filePath, data, options);
        };

        const midWriteFailRes = await rubricAiRoute.POST(
          makeLocalPost("http://127.0.0.1:3000/api/homework-grader/rubric-ai", {
            mode: "save",
            classCode: "VT-C4K-PTI12",
            sessionNumber: 5,
            lessonKind: "HOMEWORK",
            rubricId: dsRubricId,
            assignmentTitle: "Should Fail Mid-Write Without Corrupting CSV",
            assignmentPrompt: "Atomic CSV mid-write test",
            criteria: sampleCriteria100,
            datasetFile: {
              fileName: "atomic_dataset.csv",
              base64Data: newCsvBuf.toString("base64"),
            },
          })
        );
        assert.equal(
          midWriteFailRes.status,
          500,
          "Mid-write ENOSPC on sibling .tmp dataset file MUST return HTTP 500"
        );
      } finally {
        (fs as any).writeFileSync = origWriteFileSync;
      }

      assert.equal(
        sawTempWrite,
        true,
        "Dataset write MUST write to a sibling .tmp file before renaming"
      );
      assert.equal(
        sawDirectCsvWrite,
        false,
        "Dataset write MUST NOT write directly to target CSV file"
      );
      assert.deepEqual(
        fs.readFileSync(targetCsvFile),
        oldCsvBuf,
        "Pre-existing CSV bytes MUST remain 100% byte-for-byte intact after mid-write failure"
      );
      assert.deepEqual(
        fs.readFileSync(rubricsFilePath),
        rubricsBeforeBuf,
        "grading_rubrics.json MUST remain 100% byte-for-byte intact after mid-write failure"
      );
      assert.deepEqual(
        fs.readdirSync(dsDir).filter((name) => name.endsWith(".tmp")),
        [],
        "Zero leftover .tmp files may remain in dataset dir after mid-write failure"
      );

      // 2G: Mid-write failure for a brand-new dataset dir cleans up both .tmp and empty new dir
      const newAtomicRubricId = "PTI_HW_ATOMIC_NEW_07";
      const newAtomicDsDir = path.join(tmpConfigDir, "checkpoint-datasets", newAtomicRubricId);
      if (fs.existsSync(newAtomicDsDir)) {
        fs.rmSync(newAtomicDsDir, { recursive: true, force: true });
      }
      try {
        (fs as any).writeFileSync = function patchedNewDirWrite(
          filePath: any,
          data: any,
          options?: any
        ) {
          const p = typeof filePath === "string" ? path.resolve(filePath) : "";
          const normP = process.platform === "win32" ? p.toLowerCase() : p;
          const normNewDir =
            process.platform === "win32"
              ? path.resolve(newAtomicDsDir).toLowerCase()
              : path.resolve(newAtomicDsDir);
          if (normP.startsWith(normNewDir + path.sep) && normP.endsWith(".tmp")) {
            origWriteFileSync.call(fs, filePath, Buffer.from("PARTIAL"), options);
            throw Object.assign(new Error("ENOSPC: simulated new-dir mid-write"), { code: "ENOSPC" });
          }
          return origWriteFileSync.call(fs, filePath, data, options);
        };
        const newDirFailRes = await rubricAiRoute.POST(
          makeLocalPost("http://127.0.0.1:3000/api/homework-grader/rubric-ai", {
            mode: "save",
            classCode: "VT-C4K-PTI12",
            sessionNumber: 7,
            lessonKind: "HOMEWORK",
            rubricId: newAtomicRubricId,
            assignmentTitle: "New Dir Atomic Fail",
            assignmentPrompt: "Cleanup empty dir",
            criteria: sampleCriteria100,
            datasetFile: {
              fileName: "fresh.csv",
              base64Data: newCsvBuf.toString("base64"),
            },
          })
        );
        assert.equal(newDirFailRes.status, 500);
      } finally {
        (fs as any).writeFileSync = origWriteFileSync;
      }
      assert.equal(
        fs.existsSync(newAtomicDsDir),
        false,
        "Newly created empty dataset dir MUST be cleaned up when temp write fails"
      );
      assert.deepEqual(fs.readFileSync(rubricsFilePath), rubricsBeforeBuf);

      // 2H: saveGradingRubrics() fails AFTER CSV swap -> atomic sibling .tmp + rename rollback restores old CSV
      let sawRollbackTempWrite = false;
      let sawDirectCsvRollbackWrite = false;
      try {
        (fs as any).writeFileSync = function patchedRubricsSaveFail(
          filePath: any,
          data: any,
          options?: any
        ) {
          const p = typeof filePath === "string" ? path.resolve(filePath) : "";
          const normP = process.platform === "win32" ? p.toLowerCase() : p;
          const normTarget =
            process.platform === "win32"
              ? path.resolve(targetCsvFile).toLowerCase()
              : path.resolve(targetCsvFile);
          const normDsDir =
            process.platform === "win32"
              ? path.resolve(dsDir).toLowerCase()
              : path.resolve(dsDir);
          const baseName = path.basename(p).toLowerCase();

          if (baseName.startsWith("grading_rubrics.json.") && baseName.endsWith(".tmp")) {
            throw Object.assign(new Error("ENOSPC: simulated grading_rubrics save failure"), {
              code: "ENOSPC",
            });
          }
          if (normP === normTarget) {
            sawDirectCsvRollbackWrite = true;
          }
          if (
            normP.startsWith(normDsDir + path.sep) &&
            baseName.includes("rollback") &&
            baseName.endsWith(".tmp")
          ) {
            sawRollbackTempWrite = true;
          }
          return origWriteFileSync.call(fs, filePath, data, options);
        };

        const rbRes = await rubricAiRoute.POST(
          makeLocalPost("http://127.0.0.1:3000/api/homework-grader/rubric-ai", {
            mode: "save",
            classCode: "VT-C4K-PTI12",
            sessionNumber: 5,
            lessonKind: "HOMEWORK",
            rubricId: dsRubricId,
            assignmentTitle: "Should Rollback CSV When Rubrics Save Throws",
            assignmentPrompt: "Atomic rollback test",
            criteria: sampleCriteria100,
            datasetFile: {
              fileName: "atomic_dataset.csv",
              base64Data: newCsvBuf.toString("base64"),
            },
          })
        );
        assert.equal(rbRes.status, 500);
      } finally {
        (fs as any).writeFileSync = origWriteFileSync;
      }

      assert.equal(
        sawRollbackTempWrite,
        true,
        "Rollback of pre-existing CSV MUST write via atomic sibling .tmp file"
      );
      assert.equal(
        sawDirectCsvRollbackWrite,
        false,
        "Rollback MUST NOT write directly to target CSV file"
      );
      assert.deepEqual(
        fs.readFileSync(targetCsvFile),
        oldCsvBuf,
        "Atomic rollback MUST restore exact pre-existing CSV bytes"
      );
      assert.deepEqual(
        fs.readFileSync(rubricsFilePath),
        rubricsBeforeBuf,
        "grading_rubrics.json MUST remain untouched after failed save"
      );
      assert.deepEqual(
        fs.readdirSync(dsDir).filter((name) => name.endsWith(".tmp")),
        [],
        "Zero leftover .tmp files after atomic rollback"
      );

      // 2I: If rollback ITSELF fails after saveGradingRubrics throws, surface rollback error clearly & clean up .tmp
      try {
        (fs as any).writeFileSync = function patchedDoubleFail(
          filePath: any,
          data: any,
          options?: any
        ) {
          const p = typeof filePath === "string" ? path.resolve(filePath) : "";
          const baseName = path.basename(p).toLowerCase();
          if (baseName.startsWith("grading_rubrics.json.") && baseName.endsWith(".tmp")) {
            throw Object.assign(new Error("ENOSPC: save rubrics failed"), { code: "ENOSPC" });
          }
          if (baseName.includes("rollback") && baseName.endsWith(".tmp")) {
            origWriteFileSync.call(fs, filePath, Buffer.from("PARTIAL_RB"), options);
            throw Object.assign(new Error("EIO: rollback disk write failed"), { code: "EIO" });
          }
          return origWriteFileSync.call(fs, filePath, data, options);
        };

        const doubleFailRes = await rubricAiRoute.POST(
          makeLocalPost("http://127.0.0.1:3000/api/homework-grader/rubric-ai", {
            mode: "save",
            classCode: "VT-C4K-PTI12",
            sessionNumber: 5,
            lessonKind: "HOMEWORK",
            rubricId: dsRubricId,
            assignmentTitle: "Double Fail Surfaces Rollback Error",
            assignmentPrompt: "Surface rollback error",
            criteria: sampleCriteria100,
            datasetFile: {
              fileName: "atomic_dataset.csv",
              base64Data: newCsvBuf.toString("base64"),
            },
          })
        );
        assert.equal(doubleFailRes.status, 500);
        const doubleFailJson = await doubleFailRes.json();
        assert.match(
          String(doubleFailJson.error || ""),
          /hoàn tác|rollback/i,
          "When rollback itself fails, response error MUST surface the rollback error clearly"
        );
      } finally {
        (fs as any).writeFileSync = origWriteFileSync;
      }
      assert.deepEqual(
        fs.readdirSync(dsDir).filter((name) => name.endsWith(".tmp")),
        [],
        "Zero leftover .tmp files even when rollback write fails"
      );

      console.log("  -> PASS [W1-02-ATOMIC-CSV].");
    }

    console.log("\n✅ TẤT CẢ KIỂM THỬ AUDIT WAVE 1 (#01, #02, #07, #11) ĐẠT 100%!");
  } finally {
    globalThis.fetch = origFetch;
    if (origGeminiApiKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = origGeminiApiKey;
    }
    try {
      closeDb();
    } catch {}
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}

    // Verify 100% SHA-256 identity of all real production files
    for (const item of baselineHashes) {
      assert.equal(
        sha256File(item.abs),
        item.sha,
        `CRITICAL: Real protected file '${item.abs}' was mutated!`
      );
    }
  }
}

main().catch((err) => {
  console.error("❌ AUDIT WAVE 1 RUBRICS/CONFIG TEST FAILED:", err);
  process.exit(1);
});
