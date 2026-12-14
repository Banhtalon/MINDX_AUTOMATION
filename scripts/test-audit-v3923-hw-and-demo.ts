/**
 * MINDX AUTOMATION BOT — ISOLATED AUDIT VERIFICATION SUITE v3.9.23 (G1, G3, G5)
 * 100% hermetically isolated in `os.tmpdir()` — zero mutation of real `data/`, `temp_submissions/`, or `next-env.d.ts`.
 *
 * Covers:
 *  - [G1] Concurrent submission download vs newer teacher draft/approval in `src/lib/playwright/download-submissions.ts`:
 *         * G1-A: Teacher edits 77 APPROVED -> 90 WAITING_APPROVAL DURING async attachment download -> SQLite keeps 90 WAITING_APPROVAL (0 rollback!).
 *         * G1-B: Teacher edits & approves 80 WAITING_APPROVAL -> 92 APPROVED DURING async download -> SQLite keeps 92 APPROVED.
 *         * G1-C: Unaltered APPROVED row stays APPROVED on same-version re-download.
 *         * G1-D: Student resubmission (`submittedCount` 1 -> 2) resets cleanly to PENDING.
 *         * G1-E: Empty-attachment branch atomically preserves authorized manual PARSE_ERROR grade on same version.
 *  - [G3] Save-to-LMS guard in `src/components/checkpoint-grader-panel.tsx`:
 *         * G3-A: Pure `validateBeforeSaveToLms` unit coverage (in-flight save, dirty/unsaved score/note/decision, invalid score 101/-1/NaN/decimal CP, clean APPROVED pass).
 *         * G3-B: Real `CheckpointGraderPanel` VM harness calling `handleSaveToLms` for (a) score 90 in-flight,
 *                 (b) score 90 unsaved/dirty, (c) invalid score 101 -> 0 `save-lms` fetches; (d) clean APPROVED -> 1 `save-lms` fetch.
 *  - [G5] Contested confirmed DB folder isolation in `src/lib/gemini/spck-demo-sheet-scorer.ts`:
 *         * G5-A: Students A & B both have `isConfirmedByTeacher=1` on `SharedDir` (`old_contested.py` + images + links),
 *                 and Pass 2 finds exact personal folder `Nguyen Van A` (`clean_a.py`) -> Student A receives ONLY `clean_a.py`
 *                 (0 contested files/images/links/title), Student B gets `NO_PROJECT_EVIDENCE` (0 AI calls).
 *         * G5-B: Defense-in-depth — links-only student (`localFolderPath=""`) referencing stale attachment/screenshot/thumbnail
 *                 inside contested `SharedDir` receives 0 files/images from `SharedDir`.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import * as esbuild from "esbuild";

const ROOT = process.cwd();

function sha256FileIfExists(p: string): string | null {
  return fs.existsSync(p)
    ? crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex")
    : null;
}

const PROTECTED_REAL_FILES = [
  path.join(ROOT, "data", "mindx_bot.db"),
  path.join(ROOT, "data", "running_classes.json"),
  path.join(ROOT, "data", "config", "lms_class_ids.json"),
  path.join(ROOT, "next-env.d.ts"),
];
const PROTECTED_SHA_BEFORE = new Map<string, string | null>(
  PROTECTED_REAL_FILES.map((p) => [p, sha256FileIfExists(p)])
);

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3923-hw-demo-"));
const tempConfigDir = path.join(tempRoot, "config");
const tempSpckRoot = path.join(tempRoot, "spck_root");
const tempSubsRoot = path.join(tempRoot, "temp_submissions");
const tempRoleDir = path.join(tempRoot, "role-state");
const tempShotDir = path.join(tempRoot, "shots");

fs.mkdirSync(path.join(tempConfigDir, "demo-sheet-templates"), { recursive: true });
fs.mkdirSync(tempSpckRoot, { recursive: true });
fs.mkdirSync(tempSubsRoot, { recursive: true });
fs.mkdirSync(tempRoleDir, { recursive: true });
fs.mkdirSync(tempShotDir, { recursive: true });

const MINIMAL_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64"
);
// >= 128 bytes so `buildMultimodalImageParts` genuinely ingests it unless blocked by ownership guards
const VALID_TEST_PNG = Buffer.concat([MINIMAL_1X1_PNG, Buffer.alloc(256, 0)]);

// Copy read-only config templates into temp config dir
const liveConfigDir = path.join(ROOT, "data", "config");
for (const file of [
  "courses_syllabus.json",
  "quick_tags.json",
  "zalo_templates.json",
  "default-spck-thumbnail.png",
  "default-demo-sheet-template.xlsx",
]) {
  const src = path.join(liveConfigDir, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(tempConfigDir, file));
  }
}
if (!fs.existsSync(path.join(tempConfigDir, "default-spck-thumbnail.png"))) {
  fs.writeFileSync(path.join(tempConfigDir, "default-spck-thumbnail.png"), MINIMAL_1X1_PNG);
}
const liveTplDir = path.join(liveConfigDir, "demo-sheet-templates");
if (fs.existsSync(liveTplDir)) {
  for (const tpl of ["GI.xlsx", "GA.xlsx", "GB.xlsx", "CSI.xlsx", "PTA.xlsx"]) {
    const src = path.join(liveTplDir, tpl);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(tempConfigDir, "demo-sheet-templates", tpl));
    }
  }
}
fs.writeFileSync(path.join(tempRoot, "running_classes.json"), "[]\n", "utf8");
fs.writeFileSync(path.join(tempConfigDir, "lms_class_ids.json"), "{}\n", "utf8");

// MUST be set BEFORE importing any ../src/** module!
process.env.MINDX_DB_PATH = path.join(tempRoot, "audit_v3923.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = tempRoleDir;
process.env.MINDX_DEBUG_SCREENSHOT_DIR = tempShotDir;
process.env.MINDX_TEMP_SUBMISSIONS_DIR = tempSubsRoot;
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = tempRoot;
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";
process.env.MINDX_DEMO_LAUNCH_DRY_RUN = "1";
process.env.GEMINI_API_KEY = "AIzaDummyTestKeyV3923_NeverLive";

function localReq(url: string, body?: unknown, method = "POST"): Request {
  return new Request(url, {
    method,
    headers: {
      Host: "127.0.0.1:3000",
      Origin: "http://127.0.0.1:3000",
      "Content-Type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function stripImportsAndExportsForVm(src: string): string {
  return src
    .replace(/^\s*["']use client["'];?\s*$/gm, "")
    .replace(/^\s*import\s+type\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^\s*import[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^\s*export\s*\{[\s\S]*?\};?\s*$/gm, "")
    .replace(/\bexport\s+default\s+/g, "")
    .replace(
      /\bexport\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b|interface\b|type\b)/g,
      ""
    );
}

function createMiniReactHooksRuntime() {
  const hookSlots: any[] = [];
  let cursor = 0;

  return {
    resetCursor() {
      cursor = 0;
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = cursor++;
      if (!(idx in hookSlots)) {
        hookSlots[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setter = (next: T | ((prev: T) => T)) => {
        hookSlots[idx] =
          typeof next === "function" ? (next as (prev: T) => T)(hookSlots[idx]) : next;
      };
      return [hookSlots[idx], setter];
    },
    useRef<T>(initial: T): { current: T } {
      const idx = cursor++;
      if (!(idx in hookSlots)) {
        hookSlots[idx] = { current: initial };
      }
      return hookSlots[idx];
    },
    useCallback<T extends Function>(fn: T): T {
      const idx = cursor++;
      hookSlots[idx] = fn;
      return fn;
    },
    useMemo<T>(fn: () => T): T {
      const idx = cursor++;
      const val = fn();
      hookSlots[idx] = val;
      return val;
    },
    useEffect() {
      // Deterministic handler harness: no-op
    },
  };
}

async function main() {
  const unhandledRejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandledRejections.push(reason);
  process.on("unhandledRejection", onUnhandled);

  const {
    calculateSha256,
    closeDb,
    computeHomeworkContentHash,
    computeLmsAttachmentsFingerprint,
    homeworkSubmissionRepo,
    scoreMatrixRepo,
    spckSessionRepo,
    spckUploadRepo,
    studentRepo,
    verifyHomeworkContentIntegrity,
  } = await import("../src/lib/db/sqlite");
  const { SubmissionDownloader } = await import("../src/lib/playwright/download-submissions");
  const { POST: hwSubmissionsPost, GET: hwSubmissionsGet } = await import(
    "../src/app/api/homework-grader/submissions/route"
  );
  const { POST: hwApprovePost } = await import("../src/app/api/homework-grader/approve/route");
  const { isRoboticsClassCodePure } = await import("../src/lib/checkpoint/checkpoint-competency");
  const {
    buildClassDemoStudentFolderMap,
    collectContestedConfirmedDbFolderKeys,
    DemoSheetOwnershipDriftError,
    DemoSheetOwnershipReadError,
    generateDemoSheetAiPreScoresForClass,
    isDemoSheetOwnershipDriftError,
    isDemoSheetOwnershipReadError,
    resolveTrustedDemoStudentDbContext,
  } = await import("../src/lib/gemini/spck-demo-sheet-scorer");
  const {
    buildStudentTabsForClassWithRetry,
    createAndUploadClassDemoSheetToDrive,
    getSavedCourseTemplatePath,
  } = await import("../src/lib/playwright/spck-demo-sheet");

  const origDownloadViaPresignedUrl = (SubmissionDownloader as any).downloadViaPresignedUrl;

  try {
    console.log("🚀 BẮT ĐẦU KIỂM THỬ CÔ LẬP v3.9.23 (G1, G3, G5)");
    console.log("   Thư mục cô lập:", tempRoot);

    // =========================================================================
    // [G1] Concurrent Submission Download vs Newer Teacher Draft / Approval
    // =========================================================================
    console.log("\n[G1] Kiểm tra chống ghi đè bản nháp mới khi tải bài nộp đồng thời...");
    {
      const cid = "VT-C4K-G1RACE";
      const sessId = `${cid}_SESS_01`;
      const lessonId = "LESSON_G1_HW1";
      const stuRace = "STU_G1_RACE";
      const stuAppRace = "STU_G1_APPROVE";
      const stuUnchanged = "STU_G1_UNCHANGED";
      const stuEmpty = "STU_G1_EMPTY";
      const subRace = "SUB_G1_RACE_01";
      const subAppRace = "SUB_G1_APPROVE_02";
      const subUnchanged = "SUB_G1_UNCHANGED_03";
      const subEmpty = "SUB_G1_EMPTY_04";

      for (const s of [
        { id: stuRace, name: "Nguyễn Bảo An" },
        { id: stuAppRace, name: "Trần Quốc Bảo" },
        { id: stuUnchanged, name: "Lê Minh Châu" },
        { id: stuEmpty, name: "Phạm Gia Huy" },
      ]) {
        studentRepo.upsert({ classId: cid, studentId: s.id, fullName: s.name, isActive: 1 });
      }

      const codeBufRace = Buffer.from("def solve():\n    return 42\nprint(solve())\n", "utf8");
      const hashRace = calculateSha256(codeBufRace);
      const fpRace = computeLmsAttachmentsFingerprint(["uploads/1700000000_race.py"])!;
      const submittedAt = "2026-12-12T10:00:00.000Z";

      const codeBufApp = Buffer.from("x = 10\nprint(x * 2)\n", "utf8");
      const hashApp = calculateSha256(codeBufApp);
      const fpApp = computeLmsAttachmentsFingerprint(["uploads/1700000001_app.py"])!;

      const codeBufUnch = Buffer.from("for i in range(5):\n    print(i)\n", "utf8");
      const hashUnch = calculateSha256(codeBufUnch);
      const fpUnch = computeLmsAttachmentsFingerprint(["uploads/1700000002_unch.py"])!;

      const crit77 = [
        {
          criterionId: "C1",
          criterionName: "Logic",
          maxPoints: 100,
          earnedPoints: 77,
          evidenceSnippet: "return 42",
          deductionReason: "Khá tốt",
        },
      ];
      const crit90 = [
        {
          criterionId: "C1",
          criterionName: "Logic",
          maxPoints: 100,
          earnedPoints: 90,
          evidenceSnippet: "return 42",
          deductionReason: "Giáo viên chấm lại 90đ",
        },
      ];
      const crit84 = [
        {
          criterionId: "C1",
          criterionName: "Logic",
          maxPoints: 100,
          earnedPoints: 84,
          evidenceSnippet: "range(5)",
          deductionReason: "Ổn định",
        },
      ];
      const critManual88 = [
        {
          criterionId: "MANUAL_PARSE_ERROR_GRADE",
          criterionName: "Chấm tay",
          maxPoints: 100,
          earnedPoints: 88,
          evidenceSnippet: "Kiểm tra trực tiếp",
          deductionReason: "",
        },
      ];

      const saveMatrix = (opts?: {
        unchSubmittedCount?: number;
        emptyRawStatus?: string;
        emptySubmittedCount?: number;
      }) => {
        scoreMatrixRepo.save(cid, {
          success: true,
          classId: cid,
          classCode: cid,
          scrapedAt: new Date().toISOString(),
          columns: [
            {
              colIndex: 0,
              columnId: lessonId,
              lessonId,
              title: "Homework 1",
              sessionNumber: 1,
              lessonType: "REVIEW_AND_PRACTICE",
            },
          ],
          rows: [
            {
              studentId: stuRace,
              fullName: "Nguyễn Bảo An",
              isActive: true,
              cells: {
                [lessonId]: {
                  columnId: lessonId,
                  lessonId,
                  sessionNumber: 1,
                  status: "SUBMITTED_UNGRADED",
                  score: null,
                  maxScore: 100,
                  submissionId: subRace,
                  attachments: ["uploads/1700000000_race.py"],
                  submittedAt,
                  submittedCount: 1,
                  rawLmsStatus: "SUBMITTED",
                  rawText: "Submitted",
                },
              },
            },
            {
              studentId: stuAppRace,
              fullName: "Trần Quốc Bảo",
              isActive: true,
              cells: {
                [lessonId]: {
                  columnId: lessonId,
                  lessonId,
                  sessionNumber: 1,
                  status: "SUBMITTED_UNGRADED",
                  score: null,
                  maxScore: 100,
                  submissionId: subAppRace,
                  attachments: ["uploads/1700000001_app.py"],
                  submittedAt,
                  submittedCount: 1,
                  rawLmsStatus: "SUBMITTED",
                  rawText: "Submitted",
                },
              },
            },
            {
              studentId: stuUnchanged,
              fullName: "Lê Minh Châu",
              isActive: true,
              cells: {
                [lessonId]: {
                  columnId: lessonId,
                  lessonId,
                  sessionNumber: 1,
                  status: "SUBMITTED_UNGRADED",
                  score: null,
                  maxScore: 100,
                  submissionId: subUnchanged,
                  attachments: ["uploads/1700000002_unch.py"],
                  submittedAt,
                  submittedCount: opts?.unchSubmittedCount ?? 1,
                  rawLmsStatus: "SUBMITTED",
                  rawText: "Submitted",
                },
              },
            },
            {
              studentId: stuEmpty,
              fullName: "Phạm Gia Huy",
              isActive: true,
              cells: {
                [lessonId]: {
                  columnId: lessonId,
                  lessonId,
                  sessionNumber: 1,
                  status: "SUBMITTED_UNGRADED",
                  score: null,
                  maxScore: 100,
                  submissionId: subEmpty,
                  attachments: [],
                  submittedAt,
                  submittedCount: opts?.emptySubmittedCount ?? 1,
                  rawLmsStatus: opts?.emptyRawStatus ?? "SUBMITTED",
                  rawText: "Submitted",
                },
              },
            },
          ],
        } as any);
      };

      saveMatrix();

      // Seed SUB_G1_RACE as 77 APPROVED before download
      const raceApprovedRec = {
        submissionId: subRace,
        classId: cid,
        sessionId: sessId,
        studentId: stuRace,
        originalFileName: "race.py",
        localFilePath: "",
        fileHash: hashRace,
        parseStatus: "PARSED" as const,
        decision: "GRADE" as const,
        calculatedScore: 77,
        teacherOverrideScore: 77,
        criteriaGradesJson: JSON.stringify(crit77),
        feedbackHtml: "<p>Đã duyệt điểm cũ 77đ.</p>",
        status: "APPROVED" as const,
        lmsSubmittedCount: 1,
        lmsSubmittedAt: submittedAt,
        lmsAttachmentsFingerprint: fpRace,
        lmsSubmissionStatus: "SUBMITTED",
      };
      homeworkSubmissionRepo.upsert({
        ...raceApprovedRec,
        contentHash: computeHomeworkContentHash(raceApprovedRec),
      });

      // Seed SUB_G1_APPROVE as 80 WAITING_APPROVAL before download
      homeworkSubmissionRepo.upsert({
        submissionId: subAppRace,
        classId: cid,
        sessionId: sessId,
        studentId: stuAppRace,
        originalFileName: "app.py",
        localFilePath: "",
        fileHash: hashApp,
        parseStatus: "PARSED",
        decision: "GRADE",
        calculatedScore: 80,
        teacherOverrideScore: 80,
        criteriaGradesJson: JSON.stringify(crit77),
        feedbackHtml: "<p>Nháp 80đ trước khi duyệt.</p>",
        contentHash: "",
        status: "WAITING_APPROVAL",
        lmsSubmittedCount: 1,
        lmsSubmittedAt: submittedAt,
        lmsAttachmentsFingerprint: fpApp,
        lmsSubmissionStatus: "SUBMITTED",
      });

      // Seed SUB_G1_UNCHANGED as 84 APPROVED before download
      const unchApprovedRec = {
        submissionId: subUnchanged,
        classId: cid,
        sessionId: sessId,
        studentId: stuUnchanged,
        originalFileName: "unch.py",
        localFilePath: "",
        fileHash: hashUnch,
        parseStatus: "PARSED" as const,
        decision: "GRADE" as const,
        calculatedScore: 84,
        teacherOverrideScore: 84,
        criteriaGradesJson: JSON.stringify(crit84),
        feedbackHtml: "<p>Đã duyệt 84đ giữ nguyên.</p>",
        status: "APPROVED" as const,
        lmsSubmittedCount: 1,
        lmsSubmittedAt: submittedAt,
        lmsAttachmentsFingerprint: fpUnch,
        lmsSubmissionStatus: "SUBMITTED",
      };
      homeworkSubmissionRepo.upsert({
        ...unchApprovedRec,
        contentHash: computeHomeworkContentHash(unchApprovedRec),
      });

      // Seed SUB_G1_EMPTY as authorized manual PARSE_ERROR APPROVED (88)
      const emptyManualRec = {
        submissionId: subEmpty,
        classId: cid,
        sessionId: sessId,
        studentId: stuEmpty,
        originalFileName: "",
        localFilePath: "",
        fileHash: "",
        parseStatus: "PARSE_ERROR" as const,
        parseErrorReason: "[MISSING_CODE_FILE] Không có tệp đính kèm.",
        decision: "GRADE" as const,
        calculatedScore: 88,
        teacherOverrideScore: 88,
        criteriaGradesJson: JSON.stringify(critManual88),
        feedbackHtml: "<p>Giáo viên kiểm tra trực tiếp đạt 88đ đầy đủ yêu cầu.</p>",
        status: "APPROVED" as const,
        lmsSubmittedCount: 1,
        lmsSubmittedAt: submittedAt,
        lmsAttachmentsFingerprint: computeLmsAttachmentsFingerprint([]),
        lmsSubmissionStatus: "SUBMITTED",
      };
      homeworkSubmissionRepo.upsert({
        ...emptyManualRec,
        contentHash: computeHomeworkContentHash(emptyManualRec),
      });

      // Fetch current draftVersions + tokens via real GET API for teacher edits during download
      const initGetRes = await hwSubmissionsGet(
        localReq(
          `http://127.0.0.1:3000/api/homework-grader/submissions?classId=${cid}&sessionId=${sessId}&lessonId=${lessonId}&lessonKind=HOMEWORK`,
          undefined,
          "GET"
        )
      );
      assert.equal(initGetRes.status, 200);
      const initGetJson = await initGetRes.json();
      const raceDto = initGetJson.data.submissions.find((x: any) => x.submissionId === subRace);
      const appDto = initGetJson.data.submissions.find((x: any) => x.submissionId === subAppRace);
      assert.ok(raceDto && appDto);

      // G1-A: Mock slow download — DURING the download callback, teacher edits 77 APPROVED -> 90 WAITING_APPROVAL!
      let teacherEditedDuringDownload = false;
      (SubmissionDownloader as any).downloadViaPresignedUrl = async (_page: any, attRef: string) => {
        if (attRef.includes("race.py")) {
          // Simulate slow network + concurrent teacher edit saved to SQLite mid-download
          await new Promise((r) => setTimeout(r, 25));
          const editRes = await hwSubmissionsPost(
            localReq("http://127.0.0.1:3000/api/homework-grader/submissions", {
              classId: cid,
              sessionId: sessId,
              lessonId,
              lessonKind: "HOMEWORK",
              studentId: stuRace,
              submissionId: subRace,
              fileHash: hashRace,
              submissionVersionToken: raceDto.submissionVersionToken,
              clientSessionId: "TEACHER_TAB_CONCURRENT",
              expectedDraftVersion: raceDto.draftVersion,
              draftSeq: 1,
              teacherOverrideScore: 90,
              decision: "GRADE",
              feedbackHtml: "<p>Giáo viên sửa lên 90đ trong lúc đang tải bài.</p>",
              criteriaGrades: crit90,
            })
          );
          assert.equal(editRes.status, 200, "[G1-A] Lưu nháp 90đ giữa lúc tải phải HTTP 200");
          teacherEditedDuringDownload = true;
          return codeBufRace;
        }
        if (attRef.includes("app.py")) {
          // G1-B: During download, teacher edits to 92 AND clicks Approve -> APPROVED 92!
          await new Promise((r) => setTimeout(r, 20));
          const editRes2 = await hwSubmissionsPost(
            localReq("http://127.0.0.1:3000/api/homework-grader/submissions", {
              classId: cid,
              sessionId: sessId,
              lessonId,
              lessonKind: "HOMEWORK",
              studentId: stuAppRace,
              submissionId: subAppRace,
              fileHash: hashApp,
              submissionVersionToken: appDto.submissionVersionToken,
              clientSessionId: "TEACHER_TAB_CONCURRENT",
              expectedDraftVersion: appDto.draftVersion,
              draftSeq: 1,
              teacherOverrideScore: 92,
              decision: "GRADE",
              feedbackHtml: "<p>Giáo viên duyệt 92đ giữa lúc đang tải.</p>",
              criteriaGrades: crit90,
            })
          );
          assert.equal(editRes2.status, 200);
          const edit2Json = await editRes2.json();
          const approveRes2 = await hwApprovePost(
            localReq("http://127.0.0.1:3000/api/homework-grader/approve", {
              classId: cid,
              sessionId: sessId,
              lessonId,
              lessonKind: "HOMEWORK",
              studentId: stuAppRace,
              submissionId: subAppRace,
              fileHash: hashApp,
              submissionVersionToken: appDto.submissionVersionToken,
              expectedDraftVersion: edit2Json.data.draftVersion,
              teacherOverrideScore: 92,
              decision: "GRADE",
              feedbackHtml: "<p>Giáo viên duyệt 92đ giữa lúc đang tải.</p>",
              criteriaGrades: crit90,
            })
          );
          assert.equal(approveRes2.status, 200, "[G1-B] Duyệt 92đ giữa lúc tải phải HTTP 200");
          return codeBufApp;
        }
        if (attRef.includes("unch.py")) {
          return codeBufUnch;
        }
        throw new Error(`Unexpected attRef: ${attRef}`);
      };

      const dlRaceRes = await SubmissionDownloader.downloadLessonSubmissions({
        classId: cid,
        classCode: cid,
        sessionId: sessId,
        lessonId,
        lessonKind: "HOMEWORK",
        sessionNumber: 1,
        submissionId: subRace,
        forceScrapeMatrix: false,
      });
      assert.equal(dlRaceRes.success, true);
      assert.equal(teacherEditedDuringDownload, true);
      const afterRace = homeworkSubmissionRepo.findBySubmissionId(subRace)!;
      assert.equal(
        afterRace.teacherOverrideScore,
        90,
        `[G1-A] SQLite PHẢI giữ điểm mới 90đ (không rollback về 77đ!), thực tế: ${afterRace.teacherOverrideScore}`
      );
      assert.equal(
        afterRace.status,
        "WAITING_APPROVAL",
        `[G1-A] SQLite PHẢI giữ WAITING_APPROVAL (không rollback về APPROVED!), thực tế: ${afterRace.status}`
      );
      assert.equal(
        afterRace.feedbackHtml,
        "<p>Giáo viên sửa lên 90đ trong lúc đang tải bài.</p>",
        "[G1-A] Nhận xét mới của giáo viên phải được bảo toàn 100%!"
      );
      assert.equal(afterRace.contentHash, "", "[G1-A] contentHash phải rỗng vì đang ở WAITING_APPROVAL");

      // G1-B check: concurrent approval during download
      const dlAppRes = await SubmissionDownloader.downloadLessonSubmissions({
        classId: cid,
        classCode: cid,
        sessionId: sessId,
        lessonId,
        lessonKind: "HOMEWORK",
        sessionNumber: 1,
        submissionId: subAppRace,
        forceScrapeMatrix: false,
      });
      assert.equal(dlAppRes.success, true);
      const afterAppRace = homeworkSubmissionRepo.findBySubmissionId(subAppRace)!;
      assert.equal(afterAppRace.status, "APPROVED", "[G1-B] Trạng thái APPROVED mới tạo giữa lúc tải phải được bảo toàn!");
      assert.equal(afterAppRace.teacherOverrideScore, 92);
      assert.equal(verifyHomeworkContentIntegrity(afterAppRace), true);

      // G1-C check: unaltered APPROVED stays APPROVED
      const dlUnchRes = await SubmissionDownloader.downloadLessonSubmissions({
        classId: cid,
        classCode: cid,
        sessionId: sessId,
        lessonId,
        lessonKind: "HOMEWORK",
        sessionNumber: 1,
        submissionId: subUnchanged,
        forceScrapeMatrix: false,
      });
      assert.equal(dlUnchRes.success, true);
      const afterUnch = homeworkSubmissionRepo.findBySubmissionId(subUnchanged)!;
      assert.equal(afterUnch.status, "APPROVED", "[G1-C] Dòng APPROVED không sửa phải giữ nguyên APPROVED!");
      assert.equal(afterUnch.teacherOverrideScore, 84);
      assert.equal(verifyHomeworkContentIntegrity(afterUnch), true);

      // G1-D check: resubmission (`submittedCount` 1 -> 2) resets cleanly
      saveMatrix({ unchSubmittedCount: 2, emptyRawStatus: "MARKED" });
      const dlResubRes = await SubmissionDownloader.downloadLessonSubmissions({
        classId: cid,
        classCode: cid,
        sessionId: sessId,
        lessonId,
        lessonKind: "HOMEWORK",
        sessionNumber: 1,
        submissionId: subUnchanged,
        forceScrapeMatrix: false,
      });
      assert.equal(dlResubRes.success, true);
      const afterResub = homeworkSubmissionRepo.findBySubmissionId(subUnchanged)!;
      assert.equal(afterResub.status, "PENDING", "[G1-D] Học viên nộp lại (submittedCount 1->2) phải reset về PENDING!");
      assert.equal(afterResub.teacherOverrideScore, null);
      assert.equal(afterResub.calculatedScore, 0);
      assert.equal(afterResub.feedbackHtml, "");
      assert.equal(afterResub.contentHash, "");
      assert.equal(afterResub.lmsSubmittedCount, 2);

      // G1-E check: empty-attachment branch preserves authorized manual PARSE_ERROR APPROVED on SUBMITTED -> MARKED
      const dlEmptyRes = await SubmissionDownloader.downloadLessonSubmissions({
        classId: cid,
        classCode: cid,
        sessionId: sessId,
        lessonId,
        lessonKind: "HOMEWORK",
        sessionNumber: 1,
        submissionId: subEmpty,
        forceScrapeMatrix: false,
      });
      assert.equal(dlEmptyRes.success, true);
      const afterEmpty = homeworkSubmissionRepo.findBySubmissionId(subEmpty)!;
      assert.equal(afterEmpty.status, "APPROVED", "[G1-E] Bài chấm tay PARSE_ERROR không tệp phải giữ nguyên APPROVED!");
      assert.equal(afterEmpty.teacherOverrideScore, 88);
      assert.equal(afterEmpty.lmsSubmissionStatus, "MARKED");
      assert.equal(verifyHomeworkContentIntegrity(afterEmpty), true);

      // G1-F (Round 1 P2-B): 0-attachment PARSE_ERROR saved WAITING_APPROVAL manual draft MUST be preserved
      // on same unchanged LMS version (and MUST reset to PENDING if student resubmits)!
      homeworkSubmissionRepo.upsert({
        submissionId: subEmpty,
        classId: cid,
        sessionId: sessId,
        studentId: stuEmpty,
        originalFileName: "",
        localFilePath: "",
        fileHash: "",
        parseStatus: "PARSE_ERROR",
        parseErrorReason: "[MISSING_CODE_FILE] Không có tệp đính kèm.",
        decision: "GRADE",
        calculatedScore: 85,
        teacherOverrideScore: 85,
        criteriaGradesJson: JSON.stringify([
          {
            criterionId: "MANUAL_PARSE_ERROR_GRADE",
            criterionName: "Chấm tay",
            maxPoints: 100,
            earnedPoints: 85,
            evidenceSnippet: "Nháp giáo viên 85đ",
            deductionReason: "",
          },
        ]),
        feedbackHtml: "<p>Nháp chấm tay 85đ cho bài không có tệp đính kèm.</p>",
        contentHash: "",
        status: "WAITING_APPROVAL",
        lmsSubmittedCount: 1,
        lmsSubmittedAt: submittedAt,
        lmsAttachmentsFingerprint: computeLmsAttachmentsFingerprint([]),
        lmsSubmissionStatus: "SUBMITTED",
      });
      saveMatrix({ unchSubmittedCount: 2, emptyRawStatus: "SUBMITTED", emptySubmittedCount: 1 });
      const dlEmptyDraftRes = await SubmissionDownloader.downloadLessonSubmissions({
        classId: cid,
        classCode: cid,
        sessionId: sessId,
        lessonId,
        lessonKind: "HOMEWORK",
        sessionNumber: 1,
        submissionId: subEmpty,
        forceScrapeMatrix: false,
      });
      assert.equal(dlEmptyDraftRes.success, true);
      const afterEmptyDraft = homeworkSubmissionRepo.findBySubmissionId(subEmpty)!;
      assert.equal(
        afterEmptyDraft.status,
        "WAITING_APPROVAL",
        `[G1-F P2-B] Bản nháp WAITING_APPROVAL không tệp phải được giữ nguyên, thực tế: ${afterEmptyDraft.status}`
      );
      assert.equal(afterEmptyDraft.teacherOverrideScore, 85);
      assert.equal(
        afterEmptyDraft.feedbackHtml,
        "<p>Nháp chấm tay 85đ cho bài không có tệp đính kèm.</p>"
      );
      assert.equal(afterEmptyDraft.calculatedScore, 85);
      assert.equal(afterEmptyDraft.contentHash, "");

      // Resubmission on 0-attachment row (`submittedCount` 1 -> 2) MUST still reset cleanly!
      saveMatrix({ unchSubmittedCount: 2, emptyRawStatus: "RE_SUBMITTED", emptySubmittedCount: 2 });
      const dlEmptyResubRes = await SubmissionDownloader.downloadLessonSubmissions({
        classId: cid,
        classCode: cid,
        sessionId: sessId,
        lessonId,
        lessonKind: "HOMEWORK",
        sessionNumber: 1,
        submissionId: subEmpty,
        forceScrapeMatrix: false,
      });
      assert.equal(dlEmptyResubRes.success, true);
      const afterEmptyResub = homeworkSubmissionRepo.findBySubmissionId(subEmpty)!;
      assert.equal(afterEmptyResub.status, "PENDING", "[G1-F] Nộp lại (submittedCount 1->2) trên bài không tệp phải reset về PENDING!");
      assert.equal(afterEmptyResub.teacherOverrideScore, null);
      assert.equal(afterEmptyResub.feedbackHtml, "");
      assert.equal(afterEmptyResub.lmsSubmittedCount, 2);

      // G1-G: File-attached PARSE_ERROR (corrupt .docx) WAITING_APPROVAL manual draft saved DURING download
      // MUST ALSO survive concurrent re-download of the exact same corrupt file!
      const stuCorrupt = "STU_G1_CORRUPT";
      const subCorrupt = "SUB_G1_CORRUPT_05";
      studentRepo.upsert({ classId: cid, studentId: stuCorrupt, fullName: "Đỗ Hải Đăng", isActive: 1 });
      const corruptBuf = Buffer.from("CORRUPT_DOCX_BYTES_NOT_A_ZIP", "utf8");
      const hashCorrupt = calculateSha256(corruptBuf);
      const fpCorrupt = computeLmsAttachmentsFingerprint(["uploads/1700000005_corrupt.docx"])!;
      scoreMatrixRepo.save(cid, {
        success: true,
        classId: cid,
        classCode: cid,
        scrapedAt: new Date().toISOString(),
        columns: [
          {
            colIndex: 0,
            columnId: lessonId,
            lessonId,
            title: "Homework 1",
            sessionNumber: 1,
            lessonType: "REVIEW_AND_PRACTICE",
          },
        ],
        rows: [
          {
            studentId: stuCorrupt,
            fullName: "Đỗ Hải Đăng",
            isActive: true,
            cells: {
              [lessonId]: {
                columnId: lessonId,
                lessonId,
                sessionNumber: 1,
                status: "SUBMITTED_UNGRADED",
                score: null,
                maxScore: 100,
                submissionId: subCorrupt,
                attachments: ["uploads/1700000005_corrupt.docx"],
                submittedAt,
                submittedCount: 1,
                rawLmsStatus: "SUBMITTED",
                rawText: "Submitted",
              },
            },
          },
        ],
      } as any);
      homeworkSubmissionRepo.upsert({
        submissionId: subCorrupt,
        classId: cid,
        sessionId: sessId,
        studentId: stuCorrupt,
        originalFileName: "corrupt.docx",
        localFilePath: "",
        fileHash: hashCorrupt,
        parseStatus: "PARSE_ERROR",
        parseErrorReason: "Corrupt docx",
        decision: "GRADE",
        calculatedScore: 0,
        teacherOverrideScore: null,
        criteriaGradesJson: "[]",
        feedbackHtml: "",
        contentHash: "",
        status: "PENDING",
        lmsSubmittedCount: 1,
        lmsSubmittedAt: submittedAt,
        lmsAttachmentsFingerprint: fpCorrupt,
        lmsSubmissionStatus: "SUBMITTED",
      });
      (SubmissionDownloader as any).downloadViaPresignedUrl = async (_p: any, attRef: string) => {
        if (attRef.includes("corrupt.docx")) {
          homeworkSubmissionRepo.upsert({
            submissionId: subCorrupt,
            classId: cid,
            sessionId: sessId,
            studentId: stuCorrupt,
            originalFileName: "corrupt.docx",
            localFilePath: "",
            fileHash: hashCorrupt,
            parseStatus: "PARSE_ERROR",
            parseErrorReason: "Corrupt docx",
            decision: "GRADE",
            calculatedScore: 86,
            teacherOverrideScore: 86,
            criteriaGradesJson: JSON.stringify([
              {
                criterionId: "MANUAL_PARSE_ERROR_GRADE",
                criterionName: "Chấm tay",
                maxPoints: 100,
                earnedPoints: 86,
                evidenceSnippet: "Nháp file lỗi 86đ",
                deductionReason: "",
              },
            ]),
            feedbackHtml: "<p>Nháp chấm tay 86đ cho tệp lỗi định dạng.</p>",
            contentHash: "",
            status: "WAITING_APPROVAL",
            lmsSubmittedCount: 1,
            lmsSubmittedAt: submittedAt,
            lmsAttachmentsFingerprint: fpCorrupt,
            lmsSubmissionStatus: "SUBMITTED",
          });
          return corruptBuf;
        }
        throw new Error(`Unexpected attRef: ${attRef}`);
      };
      const dlCorruptRes = await SubmissionDownloader.downloadLessonSubmissions({
        classId: cid,
        classCode: cid,
        sessionId: sessId,
        lessonId,
        lessonKind: "HOMEWORK",
        sessionNumber: 1,
        submissionId: subCorrupt,
        forceScrapeMatrix: false,
      });
      assert.equal(dlCorruptRes.success, true);
      const afterCorrupt = homeworkSubmissionRepo.findBySubmissionId(subCorrupt)!;
      assert.equal(afterCorrupt.status, "WAITING_APPROVAL", "[G1-G] Nháp WAITING_APPROVAL trên tệp PARSE_ERROR phải được bảo toàn!");
      assert.equal(afterCorrupt.teacherOverrideScore, 86);
      assert.equal(afterCorrupt.feedbackHtml, "<p>Nháp chấm tay 86đ cho tệp lỗi định dạng.</p>");
    }
    console.log("  -> PASS [G1] (G1-A..G).");

    // =========================================================================
    // [G3] Save-to-LMS Guard in `checkpoint-grader-panel.tsx`
    // =========================================================================
    console.log("\n[G3] Kiểm tra chốt chặn đẩy LMS khi đang lưu nháp / có sửa chưa lưu / điểm lỗi 101...");
    {
      const panelSrc = fs.readFileSync(
        path.join(ROOT, "src", "components", "checkpoint-grader-panel.tsx"),
        "utf8"
      );
      const panelCutMatch = /\r?\n  return \(\r?\n/.exec(panelSrc);
      assert.ok(panelCutMatch && panelCutMatch.index > 0, "[G3] Phải tìm thấy return JSX của CheckpointGraderPanel");

      const panelBodyTs =
        stripImportsAndExportsForVm(panelSrc.slice(0, panelCutMatch.index)) +
        `\n  return {\n` +
        `    loadPanelData,\n` +
        `    handleRefreshPanelData,\n` +
        `    saveDraftForSubmission,\n` +
        `    handleSaveToLms,\n` +
        `    handleReverifyLms,\n` +
        `    handleApproveAllEligible,\n` +
        `    handleDownloadAndGradeAi,\n` +
        `    promptImages,\n` +
        `    setPromptImages,\n` +
        `    pendingDatasetFile,\n` +
        `    setPendingDatasetFile,\n` +
        `    rubric,\n` +
        `    setRubric,\n` +
        `    rubricTitle,\n` +
        `    setRubricTitle,\n` +
        `    rubricPrompt,\n` +
        `    setRubricPrompt,\n` +
        `    rubricCriteria,\n` +
        `    setRubricCriteria,\n` +
        `    showRubricEditor,\n` +
        `    setShowRubricEditor,\n` +
        `    hasAnyUnsavedWork,\n` +
        `    submissions,\n` +
        `    overrideEdits,\n` +
        `    setOverrideEdits,\n` +
        `    noteEdits,\n` +
        `    setNoteEdits,\n` +
        `    decisionEdits,\n` +
        `    setDecisionEdits,\n` +
        `    dirtySubIds,\n` +
        `    setDirtySubIds,\n` +
        `    orphanedUnsavedDrafts,\n` +
        `    orphanedDraftList,\n` +
        `    handleCopyOrphanedDraft,\n` +
        `    handleDiscardOrphanedDraft,\n` +
        `    banner,\n` +
        `    isOpen,\n` +
        `    setIsOpen,\n` +
        `    setLessonKind,\n` +
        `    setStage,\n` +
        `    setHomeworkSessionNumber,\n` +
        `    setHomeworkLessonId,\n` +
        `    batchSaveToLmsGuard,\n` +
        `  };\n` +
        `}\n` +
        `globalThis.__validateBeforeSaveToLms = validateBeforeSaveToLms;\n` +
        `globalThis.__hasUnsavedRubricEdits = hasUnsavedRubricEdits;\n` +
        `globalThis.__renderPanel = (props) => CheckpointGraderPanel(props);\n`;

      const panelJs = esbuild.transformSync(panelBodyTs, { loader: "tsx", target: "es2022" }).code;

      const panelHooks = createMiniReactHooksRuntime();
      const saveLmsCalls: any[] = [];
      let deferDraftResolve: ((res: Response) => void) | null = null;
      let markDraftEntered: (() => void) | null = null;
      let draftMode: "defer" | "ok" = "ok";
      let mockApproveAllResponse: Record<string, unknown> = {
        success: true,
        data: { approvedCount: 1, approvedIds: ["SUB_G3_02"], skippedIds: [{ submissionId: "SUB_G3_01", reason: "Skipped" }] },
      };
      let mockDownloadAndGradeMode: "error" | "partial" = "error";
      let mockServerRubric: any = null;
      let mockRubricFetchError = false;
      let mockSubmissionsGetError = false;
      let mockDraft409ForSub2 = false;
      let mockConfirmResult = false;
      let confirmCallCount = 0;

      const subId1 = "SUB_G3_01";
      const subId2 = "SUB_G3_02";
      const approvedRows = [
        {
          submissionId: subId1,
          studentId: "STU_G3_01",
          fullName: "Nguyễn Minh Khôi",
          isActive: true,
          originalFileName: "khoi.py",
          localFilePath: "",
          fileHash: "hash_g3_01",
          submissionVersionToken: "tok_g3_01",
          parseStatus: "PARSED",
          parseErrorReason: null,
          decision: "GRADE",
          calculatedScore: 77,
          teacherOverrideScore: 77,
          criteriaGrades: [
            {
              criterionId: "C1",
              earnedPoints: 77,
              maxPoints: 100,
              evidenceSnippet: "ok",
              deductionReason: "",
            },
          ],
          feedbackHtml: "<p>Đã duyệt điểm 77đ.</p>",
          contentHash: "valid_hash_77",
          status: "APPROVED",
          errorMessage: null,
          quizScore: null,
          lmsCellStatus: null,
          draftVersion: 3,
          draftSeq: 1,
        },
        {
          submissionId: subId2,
          studentId: "STU_G3_02",
          fullName: "Trần Ngọc Ánh",
          isActive: true,
          originalFileName: "anh.py",
          localFilePath: "",
          fileHash: "hash_g3_02",
          submissionVersionToken: "tok_g3_02",
          parseStatus: "PARSED",
          parseErrorReason: null,
          decision: "GRADE",
          calculatedScore: 88,
          teacherOverrideScore: 88,
          criteriaGrades: [
            {
              criterionId: "C1",
              earnedPoints: 88,
              maxPoints: 100,
              evidenceSnippet: "ok",
              deductionReason: "",
            },
          ],
          feedbackHtml: "<p>Đã duyệt điểm 88đ.</p>",
          contentHash: "valid_hash_88",
          status: "APPROVED",
          errorMessage: null,
          quizScore: null,
          lmsCellStatus: null,
          draftVersion: 2,
          draftSeq: 1,
        },
      ];

      const panelFetch = async (url: string, init?: any) => {
        const u = String(url);
        if (u.includes("/api/homework-grader/rubric-ai")) {
          if (mockRubricFetchError) {
            return Response.json(
              { success: false, error: "Mô phỏng lỗi tải Barem từ máy chủ" },
              { status: 500 }
            );
          }
          return Response.json({
            success: true,
            data: { rubric: mockServerRubric, datasetFiles: [] },
          });
        }
        if (u.includes("/api/homework-grader/submissions") && (!init?.method || init.method === "GET")) {
          if (mockSubmissionsGetError) {
            return Response.json(
              { success: false, error: "Mô phỏng lỗi tải danh sách bài nộp từ máy chủ" },
              { status: 500 }
            );
          }
          return Response.json({
            success: true,
            data: {
              submissions: approvedRows,
              absentOrUnsubmittedStudents: [],
              columnInfo: { columnId: "L_G3", lessonId: "L_G3", title: "HW1", isCheckpoint: false },
              availableColumns: [],
            },
          });
        }
        if (u.includes("/api/homework-grader/submissions") && init?.method === "POST") {
          const reqBody = JSON.parse(init?.body || "{}");
          if (mockDraft409ForSub2 && reqBody.submissionId === subId2) {
            return Response.json(
              { success: false, staleIgnored: true, error: "Simulated save conflict" },
              { status: 409 }
            );
          }
          if (draftMode === "defer") {
            markDraftEntered?.();
            return await new Promise<Response>((resolve) => {
              deferDraftResolve = resolve;
            });
          }
          return Response.json({
            success: true,
            data: {
              ...approvedRows[0],
              teacherOverrideScore: reqBody.teacherOverrideScore,
              status: "WAITING_APPROVAL",
              contentHash: "",
              draftVersion: 4,
              criteriaGradesJson: JSON.stringify(approvedRows[0].criteriaGrades),
            },
          });
        }
        if (u.includes("/api/homework-grader/approve")) {
          return Response.json(mockApproveAllResponse);
        }
        if (u.includes("/api/homework-grader/download-and-grade")) {
          if (mockDownloadAndGradeMode === "error") {
            return Response.json(
              { success: false, error: "Mô phỏng lỗi tải bài giữa chừng" },
              { status: 502 }
            );
          }
          return Response.json({
            success: true,
            data: {
              gradeResults: [
                {
                  submissionId: subId2,
                  studentId: "STU_G3_02",
                  parseStatus: "PARSED",
                  status: "WAITING_APPROVAL",
                  calculatedScore: 88,
                },
              ],
            },
          });
        }
        if (u.includes("/api/homework-grader/save-lms")) {
          saveLmsCalls.push(JSON.parse(init?.body || "{}"));
          return Response.json({
            success: true,
            data: { verifiedCount: 1, totalCandidates: 1, results: [{ success: true }] },
          });
        }
        return Response.json({ success: true, data: {} });
      };

      const panelCtx = vm.createContext({
        console,
        fetch: panelFetch,
        Response,
        Request,
        URL,
        URLSearchParams,
        CustomEvent: class CustomEvent {
          type: string;
          detail: any;
          constructor(type: string, opts?: any) {
            this.type = type;
            this.detail = opts?.detail;
          }
        },
        setTimeout,
        clearTimeout,
        window: {
          localStorage: { getItem: () => null, setItem: () => {} },
          dispatchEvent: () => true,
          confirm: () => {
            confirmCallCount += 1;
            return mockConfirmResult;
          },
        },
        React: {},
        useState: panelHooks.useState,
        useEffect: panelHooks.useEffect,
        useRef: panelHooks.useRef,
        useCallback: panelHooks.useCallback,
        useMemo: panelHooks.useMemo,
        isRoboticsClassCodePure,
      });
      vm.runInContext(panelJs, panelCtx);

      // G3-A: Direct unit tests on exported pure helper `validateBeforeSaveToLms`
      const validateBeforeSaveToLms = (panelCtx as any).__validateBeforeSaveToLms as Function;
      assert.equal(typeof validateBeforeSaveToLms, "function", "[G3-A] validateBeforeSaveToLms phải được xuất");

      const baseSub = {
        submissionId: subId1,
        fullName: "Nguyễn Minh Khôi",
        parseStatus: "PARSED",
        status: "APPROVED",
        teacherOverrideScore: 77,
        feedbackHtml: "<p>Đã duyệt điểm 77đ.</p>",
        decision: "GRADE",
      };

      // (a) In-flight draft save
      const gInFlight = validateBeforeSaveToLms({
        submissions: [baseSub],
        singleSubmissionId: subId1,
        isCheckpointTarget: false,
        overrideEdits: { [subId1]: "90" },
        noteEdits: { [subId1]: "Đã duyệt điểm 77đ." },
        decisionEdits: { [subId1]: "GRADE" },
        dirtySubIds: { [subId1]: true },
        pendingDraftSubIds: { [subId1]: Promise.resolve(null) },
      });
      assert.equal(gInFlight.ok, false);
      assert.equal(gInFlight.reason, "DRAFT_SAVE_IN_FLIGHT");

      // (b) Dirty / unsaved score 90
      const gDirty = validateBeforeSaveToLms({
        submissions: [baseSub],
        singleSubmissionId: subId1,
        isCheckpointTarget: false,
        overrideEdits: { [subId1]: "90" },
        noteEdits: { [subId1]: "Đã duyệt điểm 77đ." },
        decisionEdits: { [subId1]: "GRADE" },
        dirtySubIds: {},
        pendingDraftSubIds: {},
      });
      assert.equal(gDirty.ok, false);
      assert.equal(gDirty.reason, "UNSAVED_LOCAL_EDITS");

      // (c) Unsaved note & decision edits
      const gNoteDiff = validateBeforeSaveToLms({
        submissions: [baseSub],
        singleSubmissionId: subId1,
        isCheckpointTarget: false,
        overrideEdits: { [subId1]: "77" },
        noteEdits: { [subId1]: "Nhận xét mới chưa lưu" },
        decisionEdits: { [subId1]: "GRADE" },
        dirtySubIds: {},
        pendingDraftSubIds: {},
      });
      assert.equal(gNoteDiff.ok, false);
      assert.equal(gNoteDiff.reason, "UNSAVED_LOCAL_EDITS");

      const gDecDiff = validateBeforeSaveToLms({
        submissions: [baseSub],
        singleSubmissionId: subId1,
        isCheckpointTarget: false,
        overrideEdits: { [subId1]: "77" },
        noteEdits: { [subId1]: "Đã duyệt điểm 77đ." },
        decisionEdits: { [subId1]: "REDO" },
        dirtySubIds: {},
        pendingDraftSubIds: {},
      });
      assert.equal(gDecDiff.ok, false);
      assert.equal(gDecDiff.reason, "UNSAVED_LOCAL_EDITS");

      // (d) Invalid scores: 101, -1, NaN, and decimal 85.5 in Checkpoint mode
      for (const bad of ["101", "-1", "NaN", "abc"]) {
        const resBad = validateBeforeSaveToLms({
          submissions: [baseSub],
          singleSubmissionId: subId1,
          isCheckpointTarget: false,
          overrideEdits: { [subId1]: bad },
          noteEdits: { [subId1]: "Đã duyệt điểm 77đ." },
          decisionEdits: { [subId1]: "GRADE" },
          dirtySubIds: {},
          pendingDraftSubIds: {},
        });
        assert.equal(resBad.ok, false, `[G3-A] Điểm '${bad}' phải bị chặn!`);
        assert.equal(resBad.reason, "INVALID_SCORE");
      }
      const resDecimalCp = validateBeforeSaveToLms({
        submissions: [baseSub],
        singleSubmissionId: subId1,
        isCheckpointTarget: true,
        overrideEdits: { [subId1]: "85.5" },
        noteEdits: { [subId1]: "Đã duyệt điểm 77đ." },
        decisionEdits: { [subId1]: "GRADE" },
        dirtySubIds: {},
        pendingDraftSubIds: {},
      });
      assert.equal(resDecimalCp.ok, false, "[G3-A] Điểm thập phân 85.5 ở Checkpoint phải bị chặn!");
      assert.equal(resDecimalCp.reason, "INVALID_SCORE");

      // (e) Clean APPROVED passes
      const gClean = validateBeforeSaveToLms({
        submissions: [baseSub],
        singleSubmissionId: subId1,
        isCheckpointTarget: false,
        overrideEdits: { [subId1]: "77" },
        noteEdits: { [subId1]: "Đã duyệt điểm 77đ." },
        decisionEdits: { [subId1]: "GRADE" },
        dirtySubIds: {},
        pendingDraftSubIds: {},
      });
      assert.equal(gClean.ok, true);

      // G3-B: Real component VM harness testing handleSaveToLms directly!
      const renderPanel = () => {
        panelHooks.resetCursor();
        return (panelCtx as any).__renderPanel({ classId: "VT-C4K-G3", classCode: "VT-C4K-G3" });
      };

      let pApi = renderPanel();
      pApi.setLessonKind("HOMEWORK");
      pApi.setHomeworkSessionNumber(1);
      pApi.setHomeworkLessonId("L_G3");
      pApi = renderPanel();
      await pApi.loadPanelData("VT-C4K-G3", "HOMEWORK", 1, 1, "L_G3");
      pApi = renderPanel();
      assert.equal(pApi.submissions.length, 2);
      assert.equal(pApi.batchSaveToLmsGuard.ok, true);

      // Case 1: Score 90 saving in-flight -> handleSaveToLms (single & batch) MUST make 0 save-lms fetches!
      draftMode = "defer";
      const enteredP = new Promise<void>((r) => (markDraftEntered = r));
      pApi.setOverrideEdits((prev: any) => ({ ...prev, [subId1]: "90" }));
      pApi.setDirtySubIds((prev: any) => ({ ...prev, [subId1]: true }));
      pApi = renderPanel();
      const inFlightDraftPromise = pApi.saveDraftForSubmission(pApi.submissions[0], "90");
      await enteredP;
      pApi = renderPanel();
      assert.equal(pApi.batchSaveToLmsGuard.ok, false);
      assert.equal(pApi.batchSaveToLmsGuard.reason, "DRAFT_SAVE_IN_FLIGHT");

      await pApi.handleSaveToLms(subId1);
      await pApi.handleSaveToLms();
      pApi = renderPanel();
      assert.equal(saveLmsCalls.length, 0, "[G3-B Case 1] Đang lưu nháp 90đ -> TUYỆT ĐỐI 0 lệnh POST /save-lms!");
      assert.equal(pApi.banner?.type, "error");
      assert.match(String(pApi.banner?.text || ""), /Đang lưu bản chỉnh sửa/i);

      // Finish the in-flight promise cleanly
      deferDraftResolve!(
        Response.json({
          success: true,
          data: {
            ...approvedRows[0],
            teacherOverrideScore: 90,
            status: "WAITING_APPROVAL",
            contentHash: "",
            draftVersion: 4,
            criteriaGradesJson: JSON.stringify(approvedRows[0].criteriaGrades),
          },
        })
      );
      await inFlightDraftPromise;
      draftMode = "ok";

      // Reload clean APPROVED state (explicit reset for next test case)
      await pApi.loadPanelData("VT-C4K-G3", "HOMEWORK", 1, 1, "L_G3", {
        preserveUnsavedEdits: false,
      });
      pApi = renderPanel();

      // Case 2: Score 90 dirty/unsaved local edit (no blur yet) -> 0 save-lms fetches!
      pApi.setOverrideEdits((prev: any) => ({ ...prev, [subId1]: "90" }));
      pApi.setDirtySubIds((prev: any) => ({ ...prev, [subId1]: true }));
      pApi = renderPanel();
      assert.equal(pApi.batchSaveToLmsGuard.ok, false);
      assert.equal(pApi.batchSaveToLmsGuard.reason, "UNSAVED_LOCAL_EDITS");

      await pApi.handleSaveToLms(subId1);
      await pApi.handleSaveToLms();
      pApi = renderPanel();
      assert.equal(saveLmsCalls.length, 0, "[G3-B Case 2] Chỉnh sửa chưa lưu 90đ -> TUYỆT ĐỐI 0 lệnh POST /save-lms!");
      assert.equal(pApi.banner?.type, "error");
      assert.match(String(pApi.banner?.text || ""), /chỉnh sửa chưa lưu/i);

      // Case 3: Invalid score `101` -> 0 save-lms fetches (even after saveDraftForSubmission rejects 101)!
      pApi.setOverrideEdits((prev: any) => ({ ...prev, [subId1]: "101" }));
      pApi = renderPanel();
      const rejected101 = await pApi.saveDraftForSubmission(pApi.submissions[0], "101");
      assert.equal(rejected101, null, "[G3-B Case 3] saveDraftForSubmission phải từ chối điểm 101");
      pApi = renderPanel();
      assert.equal(pApi.batchSaveToLmsGuard.ok, false);
      assert.equal(pApi.batchSaveToLmsGuard.reason, "INVALID_SCORE");

      await pApi.handleSaveToLms(subId1);
      await pApi.handleSaveToLms();
      pApi = renderPanel();
      assert.equal(saveLmsCalls.length, 0, "[G3-B Case 3] Điểm lỗi 101 -> TUYỆT ĐỐI 0 lệnh POST /save-lms!");
      assert.equal(pApi.banner?.type, "error");
      assert.match(String(pApi.banner?.text || ""), /0 đến 100/i);

      // Case 4 (updated for A5): Single push of clean row 2 succeeds while PRESERVING row 1's unsaved invalid edit ("101"),
      // keeping batch push BLOCKED until clean state is explicitly reloaded!
      await pApi.handleSaveToLms(subId2);
      assert.equal(saveLmsCalls.length, 1, "[G3-B Case 4a] Đẩy riêng dòng 2 sạch (APPROVED) phải gọi /save-lms 1 lần!");
      assert.equal(saveLmsCalls[0].submissionId, subId2);

      pApi = renderPanel();
      assert.equal(
        pApi.overrideEdits[subId1],
        "101",
        "[G3-B Case 4b / A5] Đẩy riêng dòng 2 không được làm mất giá trị đang sửa trên dòng 1!"
      );
      assert.equal(
        pApi.batchSaveToLmsGuard.ok,
        false,
        "[G3-B Case 4b / A5] Nút đẩy cả bảng phải vẫn bị khóa sau khi đẩy riêng dòng 2!"
      );
      await pApi.handleSaveToLms();
      assert.equal(
        saveLmsCalls.length,
        1,
        "[G3-B Case 4b / A5] Đẩy hàng loạt khi dòng 1 vẫn còn điểm lỗi 101 -> 0 lệnh POST /save-lms mới!"
      );

      // Explicit clean reload restores clean APPROVED state -> batch push proceeds cleanly!
      await pApi.loadPanelData("VT-C4K-G3", "HOMEWORK", 1, 1, "L_G3", {
        preserveUnsavedEdits: false,
      });
      pApi = renderPanel();
      assert.equal(pApi.batchSaveToLmsGuard.ok, true);
      await pApi.handleSaveToLms();
      assert.equal(saveLmsCalls.length, 2, "[G3-B Case 4c] Khi toàn bảng sạch APPROVED, đẩy hàng loạt phải gọi /save-lms!");
      assert.equal(saveLmsCalls[1].submissionId, undefined);

      // [A5] Exact repro: Row 1 is PARSE_ERROR (APPROVED 77) with unsaved manual edits ("75" + new note, even with dirtySubIds={}).
      // Pushing clean Row 2 (`handleSaveToLms(subId2)`) OR reverifying Row 2 (`handleReverifyLms(subId2)`)
      // MUST preserve Row 1's "75" + new note AND keep batchSaveToLmsGuard.ok === false!
      const origParseStatus0 = approvedRows[0].parseStatus;
      approvedRows[0].parseStatus = "PARSE_ERROR";
      try {
        await pApi.loadPanelData("VT-C4K-G3", "HOMEWORK", 1, 1, "L_G3", {
          preserveUnsavedEdits: false,
        });
        pApi = renderPanel();
        pApi.setOverrideEdits((prev: any) => ({ ...prev, [subId1]: "75" }));
        pApi.setNoteEdits((prev: any) => ({
          ...prev,
          [subId1]: "Bài chấm tay vừa sửa, chưa duyệt.",
        }));
        pApi.setDirtySubIds({});
        pApi = renderPanel();
        assert.equal(pApi.overrideEdits[subId1], "75");
        assert.equal(pApi.noteEdits[subId1], "Bài chấm tay vừa sửa, chưa duyệt.");
        assert.equal(pApi.batchSaveToLmsGuard.ok, false, "[A5] Trước khi đẩy dòng 2, nút đẩy cả bảng phải bị khóa!");

        const callsBeforeA5 = saveLmsCalls.length;
        await pApi.handleSaveToLms(subId2);
        assert.equal(saveLmsCalls.length, callsBeforeA5 + 1);
        assert.equal(saveLmsCalls[callsBeforeA5].submissionId, subId2);

        pApi = renderPanel();
        assert.equal(
          pApi.overrideEdits[subId1],
          "75",
          "[A5] Sau khi đẩy riêng dòng 2, điểm chấm tay '75' chưa lưu của dòng 1 PHẢI được giữ nguyên!"
        );
        assert.equal(
          pApi.noteEdits[subId1],
          "Bài chấm tay vừa sửa, chưa duyệt.",
          "[A5] Sau khi đẩy riêng dòng 2, nhận xét chấm tay mới của dòng 1 PHẢI được giữ nguyên!"
        );
        assert.equal(
          Boolean(pApi.dirtySubIds[subId1]),
          true,
          "[A5] Sau khi làm mới cùng phạm vi, dòng 1 phải giữ cờ dirtySubIds!"
        );
        assert.equal(
          pApi.batchSaveToLmsGuard.ok,
          false,
          "[A5] Sau khi đẩy riêng dòng 2, nút đẩy cả bảng PHẢI vẫn bị khóa tới khi dòng 1 lưu và duyệt lại!"
        );

        // Batch push MUST remain blocked (0 extra save-lms calls)
        await pApi.handleSaveToLms();
        assert.equal(
          saveLmsCalls.length,
          callsBeforeA5 + 1,
          "[A5] Đẩy cả bảng khi dòng 1 chưa duyệt lại bản chấm tay 75đ PHẢI bị chặn (0 lệnh gọi mới)!"
        );

        // Single-row read-only reverify on Row 2 MUST ALSO preserve Row 1's unsaved edits!
        await pApi.handleReverifyLms(subId2);
        pApi = renderPanel();
        assert.equal(pApi.overrideEdits[subId1], "75", "[A5] handleReverifyLms(subId2) không được xóa điểm '75' của dòng 1!");
        assert.equal(
          pApi.noteEdits[subId1],
          "Bài chấm tay vừa sửa, chưa duyệt.",
          "[A5] handleReverifyLms(subId2) không được xóa nhận xét mới của dòng 1!"
        );
        assert.equal(pApi.batchSaveToLmsGuard.ok, false);

        // [P2-F5b] handleDownloadAndGradeAi (both error path & partial-grade success path)
        // MUST preserve Row 1's unsaved manual PARSE_ERROR edits ("75" + new note)!
        pApi.setRubric({
          rubricId: "RUB_A5",
          courseCode: "G3",
          sessionNumber: 1,
          assignmentTitle: "HW1",
          assignmentPrompt: "Prompt",
          maxTotalScore: 100,
          criteria: [
            {
              criterionId: "C1",
              name: "Logic",
              maxPoints: 100,
              description: "Logic",
              expectedSnippetOrConcept: "",
            },
          ],
        });
        pApi = renderPanel();

        mockDownloadAndGradeMode = "error";
        await pApi.handleDownloadAndGradeAi();
        pApi = renderPanel();
        assert.equal(
          pApi.overrideEdits[subId1],
          "75",
          "[P2-F5b] handleDownloadAndGradeAi lỗi (HTTP 502) KHÔNG được xóa điểm chấm tay '75' của dòng 1!"
        );
        assert.equal(
          pApi.noteEdits[subId1],
          "Bài chấm tay vừa sửa, chưa duyệt.",
          "[P2-F5b] handleDownloadAndGradeAi lỗi (HTTP 502) KHÔNG được xóa nhận xét mới của dòng 1!"
        );

        mockDownloadAndGradeMode = "partial";
        await pApi.handleDownloadAndGradeAi();
        pApi = renderPanel();
        assert.equal(
          pApi.overrideEdits[subId1],
          "75",
          "[P2-F5b] handleDownloadAndGradeAi chấm 1 phần (chỉ dòng 2) KHÔNG được xóa điểm chấm tay '75' của dòng 1!"
        );
        assert.equal(
          pApi.noteEdits[subId1],
          "Bài chấm tay vừa sửa, chưa duyệt.",
          "[P2-F5b] handleDownloadAndGradeAi chấm 1 phần KHÔNG được xóa nhận xét mới của dòng 1!"
        );
      } finally {
        approvedRows[0].parseStatus = origParseStatus0;
      }

      // [P2-F5a] handleApproveAllEligible: if Row 1 is PARSED & skipped by server (not in approvedIds / in skippedIds),
      // Row 1's unsaved local edit ("88") MUST be preserved (ONLY approvedIds are reset)!
      {
        const origStatus0 = approvedRows[0].status;
        approvedRows[0].status = "PENDING_VERIFICATION";
        try {
          await pApi.loadPanelData("VT-C4K-G3", "HOMEWORK", 1, 1, "L_G3", {
            preserveUnsavedEdits: false,
          });
          pApi = renderPanel();
          pApi.setOverrideEdits((prev: any) => ({ ...prev, [subId1]: "88" }));
          pApi.setDirtySubIds((prev: any) => ({ ...prev, [subId1]: true }));
          pApi = renderPanel();
          mockApproveAllResponse = {
            success: true,
            data: {
              approvedCount: 1,
              approvedIds: [subId2],
              skippedIds: [{ submissionId: subId1, reason: "PENDING_VERIFICATION skipped" }],
            },
          };
          await pApi.handleApproveAllEligible();
          pApi = renderPanel();
          assert.equal(
            pApi.overrideEdits[subId1],
            "88",
            "[P2-F5a] handleApproveAllEligible KHÔNG được xóa chỉnh sửa '88' của dòng bị bỏ qua (skippedIds)!"
          );
          assert.equal(pApi.batchSaveToLmsGuard.ok, false);
        } finally {
          approvedRows[0].status = origStatus0;
        }
      }

      // Verify JSX manual PARSE_ERROR inputs mark dirtySubIds on onChange
      const manualScoreBlock = panelSrc.slice(
        panelSrc.indexOf('data-testid={`cp-manual-score-input-${sub.studentId}`}'),
        panelSrc.indexOf('data-testid={`cp-approve-manual-parse-err-btn-${sub.studentId}`}')
      );
      assert.ok(
        (manualScoreBlock.match(/setDirtySubIds\(/g) || []).length >= 2,
        "[A5] Cả 2 ô nhập điểm & nhận xét chấm tay PARSE_ERROR phải đánh dấu setDirtySubIds khi thay đổi!"
      );

      // [P1.4] ALL 6 same-scope reload actions (`saveB`, `verifyB`, `approveBatch`, `downloadPartial`,
      // `downloadError`, AND `refreshButton` / default `loadPanelData`) MUST preserve BOTH:
      //   (1) unsaved student draft edits (`91`, "New A typed by teacher", batchGuard=false) AND
      //   (2) unsaved rubric editor edits ("Unsaved title", "Unsaved prompt", "Unsaved criterion", showRubricEditor=true)!
      // Plus explicit discard requires `window.confirm(...)` confirmation!
      const hasUnsavedRubricEdits = (panelCtx as any).__hasUnsavedRubricEdits as Function;
      assert.equal(typeof hasUnsavedRubricEdits, "function", "[P1.4] hasUnsavedRubricEdits phải được xuất");

      const savedServerRubric = {
        rubricId: "RUB_P14",
        courseCode: "G3",
        sessionNumber: 1,
        assignmentTitle: "Saved rubric",
        assignmentPrompt: "Saved prompt",
        maxTotalScore: 100,
        criteria: [
          {
            criterionId: "C1",
            name: "Saved criterion",
            maxPoints: 100,
            description: "Saved desc",
            expectedSnippetOrConcept: "",
          },
        ],
      };
      assert.equal(
        hasUnsavedRubricEdits({
          savedRubric: savedServerRubric,
          rubricTitle: "Saved rubric",
          rubricPrompt: "Saved prompt",
          rubricCriteria: savedServerRubric.criteria,
          showRubricEditor: false,
        }),
        false,
        "[P1.4] Rubric chưa sửa phải trả hasUnsavedRubricEdits === false"
      );
      assert.equal(
        hasUnsavedRubricEdits({
          savedRubric: savedServerRubric,
          rubricTitle: "Unsaved title",
          rubricPrompt: "Saved prompt",
          rubricCriteria: savedServerRubric.criteria,
          showRubricEditor: true,
        }),
        true,
        "[P1.4] Rubric đã sửa tiêu đề phải trả hasUnsavedRubricEdits === true"
      );

      const origParseStatusP14 = approvedRows[0].parseStatus;
      const origScoreP14 = approvedRows[0].teacherOverrideScore;
      const origFbP14 = approvedRows[0].feedbackHtml;
      mockServerRubric = savedServerRubric;
      approvedRows[0].parseStatus = "PARSE_ERROR";
      approvedRows[0].teacherOverrideScore = 75;
      approvedRows[0].feedbackHtml = "<p>Old A</p>";
      try {
        // [B5] Failed 409 draft save on a PARSED row followed by handleDownloadAndGradeAi returning
        // grades for that SAME row MUST preserve unsaved manual edits ("91", "Review pending", dirty, guard=false)!
        {
          const origRow2 = { ...approvedRows[1] };
          Object.assign(approvedRows[1], {
            status: "WAITING_APPROVAL",
            contentHash: "",
            parseStatus: "PARSED",
            teacherOverrideScore: null,
            feedbackHtml: "<p>AI original</p>",
          });
          try {
            await pApi.loadPanelData("VT-C4K-G3", "HOMEWORK", 1, 1, "L_G3", {
              preserveUnsavedEdits: false,
            });
            pApi = renderPanel();
            pApi.setOverrideEdits((prev: any) => ({ ...prev, [subId2]: "91" }));
            pApi.setNoteEdits((prev: any) => ({ ...prev, [subId2]: "Review pending" }));
            pApi.setDirtySubIds({ [subId2]: true });
            pApi = renderPanel();
            assert.equal(pApi.overrideEdits[subId2], "91");
            assert.equal(pApi.noteEdits[subId2], "Review pending");
            assert.equal(Boolean(pApi.dirtySubIds[subId2]), true);
            assert.equal(pApi.batchSaveToLmsGuard.ok, false);

            const confirmBeforeB5 = confirmCallCount;
            mockDraft409ForSub2 = true;
            const failedSaveRes = await pApi.saveDraftForSubmission(pApi.submissions[1]);
            mockDraft409ForSub2 = false;
            pApi = renderPanel();
            assert.equal(failedSaveRes, null, "[B5] Lưu nháp bị HTTP 409 phải trả về null!");
            assert.equal(pApi.overrideEdits[subId2], "91");
            assert.equal(pApi.noteEdits[subId2], "Review pending");
            assert.equal(Boolean(pApi.dirtySubIds[subId2]), true);
            assert.equal(pApi.batchSaveToLmsGuard.ok, false);

            mockDownloadAndGradeMode = "partial";
            await pApi.handleDownloadAndGradeAi();
            pApi = renderPanel();
            assert.equal(
              pApi.overrideEdits[subId2],
              "91",
              "[B5] handleDownloadAndGradeAi TUYỆT ĐỐI không được xóa điểm tay '91' sau lỗi lưu 409!"
            );
            assert.equal(
              pApi.noteEdits[subId2],
              "Review pending",
              "[B5] handleDownloadAndGradeAi TUYỆT ĐỐI không được xóa nhận xét 'Review pending' sau lỗi lưu 409!"
            );
            assert.equal(
              Boolean(pApi.dirtySubIds[subId2]),
              true,
              "[B5] dirtySubIds[subId2] PHẢI giữ nguyên true sau handleDownloadAndGradeAi!"
            );
            assert.equal(
              pApi.batchSaveToLmsGuard.ok,
              false,
              "[B5] batchSaveToLmsGuard.ok PHẢI giữ nguyên false!"
            );
            assert.equal(confirmCallCount, confirmBeforeB5);
            assert.match(
              String(pApi.banner?.text || ""),
              /giữ nguyên bản nháp tay chưa lưu/i,
              "[B5] Banner phải thông báo rõ đã giữ nguyên bản nháp tay chưa lưu!"
            );
          } finally {
            mockDraft409ForSub2 = false;
            Object.assign(approvedRows[1], origRow2);
          }
        }

        // [R6] Orphaned unsaved manual draft when row disappears from reload response:
        // Preserves score ("91"), note ("Review pending"), dirty flag & recovery metadata keyed by (scope, submissionId),
        // NEVER auto-attaches to a different submissionId, updates banner honestly from post-reload state,
        // supports explicit discard, and never leaks across scope switches!
        {
          const origRow2R6 = { ...approvedRows[1] };
          Object.assign(approvedRows[1], {
            status: "WAITING_APPROVAL",
            contentHash: "",
            parseStatus: "PARSED",
            teacherOverrideScore: null,
            feedbackHtml: "<p>AI original</p>",
          });
          try {
            await pApi.loadPanelData("VT-C4K-G3", "HOMEWORK", 1, 1, "L_G3", {
              preserveUnsavedEdits: false,
            });
            pApi = renderPanel();
            pApi.setOverrideEdits((prev: any) => ({ ...prev, [subId2]: "91" }));
            pApi.setNoteEdits((prev: any) => ({ ...prev, [subId2]: "Review pending" }));
            pApi.setDirtySubIds({ [subId2]: true });
            pApi = renderPanel();

            mockDraft409ForSub2 = true;
            const r6FailSave = await pApi.saveDraftForSubmission(pApi.submissions[1]);
            mockDraft409ForSub2 = false;
            pApi = renderPanel();
            assert.equal(r6FailSave, null, "[R6] Lưu nháp bị 409 phải trả null");

            // 1. Disappear subId2 from reloaded submissions during handleDownloadAndGradeAi()
            const removedRow2 = approvedRows.splice(1, 1)[0];
            assert.equal(removedRow2.submissionId, subId2);
            try {
              mockDownloadAndGradeMode = "partial";
              await pApi.handleDownloadAndGradeAi();
              pApi = renderPanel();

              assert.equal(pApi.overrideEdits[subId2], "91", "[R6] Điểm '91' của dòng biến mất PHẢI được giữ nguyên!");
              assert.equal(pApi.noteEdits[subId2], "Review pending", "[R6] Nhận xét 'Review pending' PHẢI được giữ nguyên!");
              assert.equal(Boolean(pApi.dirtySubIds[subId2]), true, "[R6] dirtySubIds[subId2] PHẢI giữ nguyên true!");
              assert.equal(pApi.orphanedDraftList.length, 1, "[R6] Phải có đúng 1 bản nháp trong mục Khôi phục riêng!");
              assert.equal(pApi.orphanedUnsavedDrafts[subId2]?.score, "91");
              assert.equal(pApi.orphanedUnsavedDrafts[subId2]?.note, "Review pending");
              assert.equal(pApi.orphanedUnsavedDrafts[subId2]?.fullName, "Trần Ngọc Ánh");
              assert.equal(pApi.hasAnyUnsavedWork, true);
              assert.equal(
                pApi.batchSaveToLmsGuard.ok,
                false,
                "[R6] Đẩy hàng loạt lên LMS phải bị chặn khi còn bản nháp mồ côi chưa xử lý!"
              );
              assert.match(
                String(pApi.banner?.text || ""),
                /Khôi phục riêng/i,
                "[R6] Banner sau tải lại phải phản ánh trung thực bản nháp đang giữ ở mục Khôi phục riêng!"
              );

              // Single-row push guard for subId1 MUST NOT be blocked by subId2's orphan
              const singleGuardSub1 = validateBeforeSaveToLms({
                submissions: pApi.submissions,
                singleSubmissionId: subId1,
                isCheckpointTarget: false,
                overrideEdits: pApi.overrideEdits,
                noteEdits: pApi.noteEdits,
                decisionEdits: pApi.decisionEdits,
                dirtySubIds: pApi.dirtySubIds,
                pendingDraftSubIds: {},
                orphanedDrafts: pApi.orphanedUnsavedDrafts,
              });
              assert.equal(singleGuardSub1.ok, true, "[R6] Đẩy lẻ học viên sạch subId1 không được bị chặn bởi orphan của subId2!");

              // 2. If a DIFFERENT submissionId for the SAME student appears, NEVER auto-attach subId2's draft to it!
              const newSubIdForSameStudent = "SUB_G3_NEW_03";
              approvedRows.push({
                ...removedRow2,
                submissionId: newSubIdForSameStudent,
                teacherOverrideScore: null as any,
                feedbackHtml: "<p>Brand new submission</p>",
              });
              await pApi.handleRefreshPanelData(false);
              pApi = renderPanel();
              assert.equal(
                pApi.overrideEdits[newSubIdForSameStudent],
                "",
                "[R6] TUYỆT ĐỐI không tự gắn điểm '91' của subId2 sang submissionId mới!"
              );
              assert.equal(
                pApi.noteEdits[newSubIdForSameStudent],
                "Brand new submission",
                "[R6] TUYỆT ĐỐI không tự gắn nhận xét của subId2 sang submissionId mới!"
              );
              assert.equal(pApi.overrideEdits[subId2], "91", "[R6] Orphan subId2 vẫn được giữ nguyên qua lần tải lại tiếp theo!");
              assert.equal(pApi.orphanedDraftList.length, 1);
              approvedRows.pop();

              // 3. Explicit discard of orphaned draft: cancel keeps, confirm clears cleanly!
              mockConfirmResult = false;
              pApi.handleDiscardOrphanedDraft(subId2);
              pApi = renderPanel();
              assert.equal(pApi.orphanedDraftList.length, 1, "[R6] Hủy confirm bỏ orphan -> phải giữ nguyên!");
              assert.equal(pApi.overrideEdits[subId2], "91");

              mockConfirmResult = true;
              pApi.handleDiscardOrphanedDraft(subId2);
              pApi = renderPanel();
              assert.equal(pApi.orphanedDraftList.length, 0, "[R6] Xác nhận bỏ orphan -> phải xóa sạch!");
              assert.equal(pApi.overrideEdits[subId2], undefined);
              assert.equal(Boolean(pApi.dirtySubIds[subId2]), false);
              assert.equal(pApi.batchSaveToLmsGuard.ok, true);

              // 4. Re-create orphan, verify exact subId2 re-attaches cleanly if exact subId2 reappears,
              //    and verify scope switch NEVER leaks orphan into another session!
              approvedRows.splice(1, 0, removedRow2);
              await pApi.loadPanelData("VT-C4K-G3", "HOMEWORK", 1, 1, "L_G3", { preserveUnsavedEdits: false });
              pApi = renderPanel();
              pApi.setOverrideEdits((prev: any) => ({ ...prev, [subId2]: "91" }));
              pApi.setNoteEdits((prev: any) => ({ ...prev, [subId2]: "Review pending" }));
              pApi.setDirtySubIds({ [subId2]: true });
              pApi = renderPanel();
              approvedRows.splice(1, 1);
              await pApi.handleRefreshPanelData(false);
              pApi = renderPanel();
              assert.equal(pApi.orphanedDraftList.length, 1);

              // Exact subId2 reappears in same scope -> seamlessly re-attaches back into table!
              approvedRows.splice(1, 0, removedRow2);
              await pApi.handleRefreshPanelData(false);
              pApi = renderPanel();
              assert.equal(pApi.orphanedDraftList.length, 0, "[R6] Khi đúng subId2 quay lại, bỏ khỏi mục orphan và gắn lại vào bảng!");
              assert.equal(pApi.overrideEdits[subId2], "91");
              assert.equal(pApi.noteEdits[subId2], "Review pending");
              assert.equal(Boolean(pApi.dirtySubIds[subId2]), true);

              // Disappear again, then switch scope (Session 2) -> orphan MUST NOT leak to Session 2!
              approvedRows.splice(1, 1);
              await pApi.handleRefreshPanelData(false);
              pApi = renderPanel();
              assert.equal(pApi.orphanedDraftList.length, 1);
              pApi.setHomeworkSessionNumber(2);
              pApi.setHomeworkLessonId("L_G3_S2");
              pApi = renderPanel();
              await pApi.loadPanelData("VT-C4K-G3", "HOMEWORK", 1, 2, "L_G3_S2");
              pApi = renderPanel();
              assert.equal(pApi.orphanedDraftList.length, 0, "[R6] Đổi buổi/bài TUYỆT ĐỐI không rò rỉ orphan từ buổi trước!");
              assert.equal(pApi.overrideEdits[subId2], undefined);

              // Switch back to Session 1 and test [F11] honest reload-error banner when submissions GET returns HTTP 500 or network error
              approvedRows.splice(1, 0, removedRow2);
              pApi.setHomeworkSessionNumber(1);
              pApi.setHomeworkLessonId("L_G3");
              pApi = renderPanel();
              await pApi.loadPanelData("VT-C4K-G3", "HOMEWORK", 1, 1, "L_G3", { preserveUnsavedEdits: false });
              pApi = renderPanel();
              pApi.setOverrideEdits((prev: any) => ({ ...prev, [subId2]: "91" }));
              pApi.setNoteEdits((prev: any) => ({ ...prev, [subId2]: "Review pending" }));
              pApi.setDirtySubIds({ [subId2]: true });
              pApi = renderPanel();
              mockSubmissionsGetError = true;
              mockDownloadAndGradeMode = "partial";
              await pApi.handleDownloadAndGradeAi();
              mockSubmissionsGetError = false;
              pApi = renderPanel();
              assert.equal(
                pApi.banner?.type,
                "error",
                "[F11] Khi tải lại danh sách bài nộp bị HTTP 500 sau chấm AI, banner PHẢI là 'error' (không bị ghi đè thành 'success')!"
              );
              assert.match(
                String(pApi.banner?.text || ""),
                /tải lại danh sách bài nộp bị lỗi/i,
                "[F11] Banner phải nêu rõ tải lại danh sách bài nộp bị lỗi!"
              );
              assert.match(
                String(pApi.banner?.text || ""),
                /Mô phỏng lỗi tải danh sách bài nộp/i,
                "[F11] Banner phải giữ nguyên chi tiết lỗi tải lại từ máy chủ!"
              );
              assert.equal(
                /bấm Duyệt/i.test(String(pApi.banner?.text || "")),
                false,
                "[F11] Khi danh sách chưa tải lại được, TUYỆT ĐỐI không khuyên giáo viên bấm Duyệt!"
              );
              assert.equal(
                /giữ nguyên bản nháp tay/i.test(String(pApi.banner?.text || "")),
                false,
                "[R6] Khi tải lại danh sách bài nộp thất bại (HTTP 500), banner không được tuyên bố sai đã kiểm chứng giữ nháp sau tải lại!"
              );
              assert.equal(pApi.overrideEdits[subId2], "91", "[F11] Điểm '91' trên màn hình vẫn phải được giữ nguyên!");
              assert.equal(pApi.noteEdits[subId2], "Review pending", "[F11] Nhận xét 'Review pending' vẫn phải được giữ nguyên!");
              assert.equal(Boolean(pApi.dirtySubIds[subId2]), true);
            } finally {
              mockSubmissionsGetError = false;
              if (!approvedRows.some((r) => r.submissionId === subId2)) {
                approvedRows.splice(1, 0, removedRow2);
              }
            }
          } finally {
            mockSubmissionsGetError = false;
            mockDraft409ForSub2 = false;
            Object.assign(approvedRows[1], origRow2R6);
          }
        }

        // [F09] Real dependency-tracked useEffect test: collapsing (isOpen=false) and reopening (isOpen=true)
        // on the SAME class/session/lesson MUST preserve unsaved edits ("91", "Review pending"), orphaned recovery panel,
        // rubric edits, and batch LMS guard — while actually changing scope resets cleanly!
        {
          const effectSlots: Array<{ deps?: unknown[]; cleanup?: () => void }> = [];
          let pendingEffects: Array<{ slotIdx: number; fn: () => void | (() => void); deps?: unknown[] }> = [];
          const effHookSlots: any[] = [];
          let effCursor = 0;
          const effRuntime = {
            resetCursor() {
              effCursor = 0;
              pendingEffects = [];
            },
            useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
              const idx = effCursor++;
              if (!(idx in effHookSlots)) {
                effHookSlots[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
              }
              return [
                effHookSlots[idx],
                (next: T | ((prev: T) => T)) => {
                  effHookSlots[idx] =
                    typeof next === "function" ? (next as (prev: T) => T)(effHookSlots[idx]) : next;
                },
              ];
            },
            useRef<T>(initial: T): { current: T } {
              const idx = effCursor++;
              if (!(idx in effHookSlots)) {
                effHookSlots[idx] = { current: initial };
              }
              return effHookSlots[idx];
            },
            useCallback<T extends Function>(fn: T): T {
              effCursor++;
              return fn;
            },
            useMemo<T>(factory: () => T): T {
              effCursor++;
              return factory();
            },
            useEffect(fn: () => void | (() => void), deps?: unknown[]) {
              const slotIdx = effCursor++;
              const prev = effectSlots[slotIdx];
              const changed =
                !prev ||
                !deps ||
                !prev.deps ||
                deps.length !== prev.deps.length ||
                deps.some((d, i) => !Object.is(d, prev.deps![i]));
              if (changed) {
                pendingEffects.push({ slotIdx, fn, deps });
              }
            },
            async flushEffects() {
              const queue = pendingEffects.splice(0, pendingEffects.length);
              for (const item of queue) {
                effectSlots[item.slotIdx]?.cleanup?.();
                const cleanup = item.fn();
                effectSlots[item.slotIdx] = {
                  deps: item.deps ? [...item.deps] : undefined,
                  cleanup: typeof cleanup === "function" ? cleanup : undefined,
                };
              }
              await new Promise((r) => setTimeout(r, 10));
            },
          };

          let effSubGetCalls = 0;
          let effConfirmCalls = 0;
          const effRows = [
            { ...approvedRows[0] },
            {
              ...approvedRows[1],
              status: "WAITING_APPROVAL",
              contentHash: "",
              parseStatus: "PARSED",
              teacherOverrideScore: null,
              feedbackHtml: "<p>AI original</p>",
            },
          ];
          const effFetch = async (url: string, init?: any) => {
            const u = String(url);
            if (u.includes("/api/homework-grader/rubric-ai")) {
              return Response.json({
                success: true,
                data: { rubric: savedServerRubric, datasetFiles: [] },
              });
            }
            if (u.includes("/api/homework-grader/submissions") && (!init?.method || init.method === "GET")) {
              effSubGetCalls++;
              return Response.json({
                success: true,
                data: {
                  submissions: effRows,
                  absentOrUnsubmittedStudents: [],
                  columnInfo: { columnId: "L_G3", lessonId: "L_G3", title: "HW1", isCheckpoint: false },
                  availableColumns: [],
                },
              });
            }
            return Response.json({ success: true, data: {} });
          };
          const effCtx = vm.createContext({
            console,
            fetch: effFetch,
            Response,
            Request,
            URL,
            URLSearchParams,
            setTimeout,
            clearTimeout,
            window: {
              localStorage: { getItem: () => null, setItem: () => {} },
              confirm: () => {
                effConfirmCalls++;
                return false;
              },
              dispatchEvent: () => true,
            },
            CustomEvent: class CustomEvent {
              type: string;
              detail: any;
              constructor(type: string, opts?: any) {
                this.type = type;
                this.detail = opts?.detail;
              }
            },
            React: {},
            useState: effRuntime.useState,
            useEffect: effRuntime.useEffect,
            useRef: effRuntime.useRef,
            useCallback: effRuntime.useCallback,
            useMemo: effRuntime.useMemo,
            isRoboticsClassCodePure,
          });
          vm.runInContext(panelJs, effCtx);
          const renderEffPanel = async () => {
            effRuntime.resetCursor();
            const api = (effCtx as any).__renderPanel({ classId: "VT-C4K-G3", classCode: "VT-C4K-G3" });
            await effRuntime.flushEffects();
            effRuntime.resetCursor();
            return (effCtx as any).__renderPanel({ classId: "VT-C4K-G3", classCode: "VT-C4K-G3" });
          };

          // 1. Mount open on HOMEWORK session 1 L_G3 -> loads initial rows cleanly
          let eApi = await renderEffPanel();
          eApi.setIsOpen(true);
          eApi.setLessonKind("HOMEWORK");
          eApi.setHomeworkSessionNumber(1);
          eApi.setHomeworkLessonId("L_G3");
          eApi = await renderEffPanel();
          assert.equal(eApi.isOpen, true);
          assert.equal(eApi.submissions.length, 2, "[F09] Mở khung lần đầu phải tải đủ 2 học viên!");
          const getsAfterMount = effSubGetCalls;

          // 2. Type unsaved edit on subId1 (in-table) AND create an orphaned draft on subId2
          eApi.setOverrideEdits((prev: any) => ({ ...prev, [subId1]: "89", [subId2]: "91" }));
          eApi.setNoteEdits((prev: any) => ({ ...prev, [subId1]: "In-table edit", [subId2]: "Review pending" }));
          eApi.setDirtySubIds({ [subId1]: true, [subId2]: true });
          eApi = await renderEffPanel();
          const hiddenEffRow2 = effRows.splice(1, 1)[0];
          await eApi.handleRefreshPanelData(false);
          eApi = await renderEffPanel();
          assert.equal(eApi.orphanedDraftList.length, 1, "[F09] Tạo 1 bản nháp mồ côi trước khi thu gọn");
          const getsBeforeCollapse = effSubGetCalls;

          // 3. Collapse (isOpen=false) on SAME scope -> MUST NOT wipe edits or orphan!
          eApi.setIsOpen(false);
          eApi = await renderEffPanel();
          assert.equal(eApi.isOpen, false);
          assert.equal(eApi.overrideEdits[subId1], "89", "[F09] Thu gọn không được xóa điểm đang sửa trong bảng!");
          assert.equal(eApi.overrideEdits[subId2], "91", "[F09] Thu gọn không được xóa điểm '91' của bản nháp mồ côi!");
          assert.equal(eApi.noteEdits[subId2], "Review pending", "[F09] Thu gọn không được xóa nhận xét 'Review pending'!");
          assert.equal(eApi.orphanedDraftList.length, 1, "[F09] Thu gọn không được xóa mục Khôi phục bản nháp!");
          assert.equal(eApi.batchSaveToLmsGuard.ok, false);
          assert.equal(effSubGetCalls, getsBeforeCollapse, "[F09] Thu gọn không gọi tải lại thừa!");

          // 4. Reopen (isOpen=true) on SAME scope -> MUST preserve 100% edits, orphan panel, and batch guard!
          eApi.setIsOpen(true);
          eApi = await renderEffPanel();
          assert.equal(eApi.isOpen, true);
          assert.equal(eApi.overrideEdits[subId1], "89", "[F09] Mở lại cùng buổi phải giữ nguyên điểm '89' trong bảng!");
          assert.equal(eApi.noteEdits[subId1], "In-table edit");
          assert.equal(eApi.overrideEdits[subId2], "91", "[F09] Mở lại cùng buổi phải giữ nguyên điểm '91' của orphan!");
          assert.equal(eApi.noteEdits[subId2], "Review pending", "[F09] Mở lại cùng buổi phải giữ nguyên 'Review pending'!");
          assert.equal(Boolean(eApi.dirtySubIds[subId2]), true);
          assert.equal(eApi.orphanedDraftList.length, 1, "[F09] Mở lại cùng buổi phải giữ nguyên mục Khôi phục!");
          assert.equal(eApi.batchSaveToLmsGuard.ok, false, "[F09] Mở lại cùng buổi vẫn phải chặn đẩy hàng loạt!");
          assert.equal(effSubGetCalls, getsBeforeCollapse, "[F09] Mở lại cùng buổi đã tải không được reset/tải đè!");
          assert.equal(effConfirmCalls, 0);

          // 5. Actually change scope (Session 2) while open -> cleanly resets old drafts/orphan and loads Session 2!
          effRows.splice(1, 0, hiddenEffRow2);
          eApi.setHomeworkSessionNumber(2);
          eApi.setHomeworkLessonId("L_G3_S2");
          eApi = await renderEffPanel();
          assert.equal(eApi.orphanedDraftList.length, 0, "[F09] Đổi buổi mới phải dọn sạch orphan buổi cũ!");
          assert.equal(eApi.overrideEdits[subId2], "", "[F09] Đổi buổi mới phải nạp dữ liệu sạch của buổi mới!");
          assert.equal(effSubGetCalls, getsBeforeCollapse + 1, "[F09] Đổi buổi mới khi đang mở phải tải dữ liệu mới!");

          // 6. Collapse, change scope to Session 3 while collapsed -> 0 fetch while collapsed, then reopen loads Session 3!
          const getsBeforeCollapsedSwitch = effSubGetCalls;
          eApi.setIsOpen(false);
          eApi = await renderEffPanel();
          eApi.setHomeworkSessionNumber(3);
          eApi.setHomeworkLessonId("L_G3_S3");
          eApi = await renderEffPanel();
          assert.equal(effSubGetCalls, getsBeforeCollapsedSwitch, "[F09] Đổi buổi lúc đang thu gọn không được gọi tải ngay!");
          eApi.setIsOpen(true);
          eApi = await renderEffPanel();
          assert.equal(effSubGetCalls, getsBeforeCollapsedSwitch + 1, "[F09] Mở khung sau khi đổi buổi lúc thu gọn phải tải buổi mới!");
          assert.ok(getsAfterMount >= 1);
        }

        for (const action of [
          "saveB",
          "verifyB",
          "approveBatch",
          "downloadPartial",
          "downloadError",
          "refreshButton",
          "defaultLoadSameScope",
        ] as const) {
          await pApi.loadPanelData("VT-C4K-G3", "HOMEWORK", 1, 1, "L_G3", {
            preserveUnsavedEdits: false,
          });
          pApi = renderPanel();
          assert.equal(pApi.rubricTitle, "Saved rubric");
          assert.equal(pApi.showRubricEditor, false);

          // Apply unsaved student edit on Row 1 + unsaved rubric edits with editor open
          pApi.setOverrideEdits((prev: any) => ({ ...prev, [subId1]: "91" }));
          pApi.setNoteEdits((prev: any) => ({ ...prev, [subId1]: "New A typed by teacher" }));
          pApi.setDirtySubIds({ [subId1]: true });
          pApi.setShowRubricEditor(true);
          pApi.setRubricTitle("Unsaved title");
          pApi.setRubricPrompt("Unsaved prompt");
          pApi.setRubricCriteria([
            {
              criterionId: "C1",
              name: "Unsaved criterion",
              maxPoints: 100,
              description: "Unsaved desc",
              expectedSnippetOrConcept: "",
            },
          ]);
          pApi = renderPanel();
          assert.equal(pApi.hasAnyUnsavedWork, true);

          if (action === "saveB") {
            await pApi.handleSaveToLms(subId2);
          } else if (action === "verifyB") {
            await pApi.handleReverifyLms(subId2);
          } else if (action === "approveBatch") {
            mockApproveAllResponse = {
              success: true,
              data: {
                approvedCount: 1,
                approvedIds: [subId2],
                skippedIds: [{ submissionId: subId1, reason: "PARSE_ERROR skipped" }],
              },
            };
            await pApi.handleApproveAllEligible();
          } else if (action === "downloadPartial") {
            mockDownloadAndGradeMode = "partial";
            await pApi.handleDownloadAndGradeAi();
          } else if (action === "downloadError") {
            mockDownloadAndGradeMode = "error";
            await pApi.handleDownloadAndGradeAi();
          } else if (action === "refreshButton") {
            await pApi.handleRefreshPanelData(false);
          } else {
            // Default loadPanelData in the SAME scope MUST preserve unsaved edits too!
            await pApi.loadPanelData("VT-C4K-G3", "HOMEWORK", 1, 1, "L_G3");
          }

          pApi = renderPanel();
          assert.equal(
            pApi.overrideEdits[subId1],
            "91",
            `[P1.4:${action}] Điểm '91' của học viên A phải được giữ nguyên!`
          );
          assert.equal(
            pApi.noteEdits[subId1],
            "New A typed by teacher",
            `[P1.4:${action}] Nhận xét 'New A typed by teacher' của học viên A phải được giữ nguyên!`
          );
          assert.equal(
            pApi.batchSaveToLmsGuard.ok,
            false,
            `[P1.4:${action}] batchSaveToLmsGuard.ok PHẢI giữ nguyên false!`
          );
          assert.equal(
            pApi.rubricTitle,
            "Unsaved title",
            `[P1.4:${action}] Tiêu đề Barem chưa lưu phải được giữ nguyên!`
          );
          assert.equal(
            pApi.rubricPrompt,
            "Unsaved prompt",
            `[P1.4:${action}] Đề bài Barem chưa lưu phải được giữ nguyên!`
          );
          assert.equal(
            pApi.rubricCriteria[0]?.name,
            "Unsaved criterion",
            `[P1.4:${action}] Tiêu chí Barem chưa lưu phải được giữ nguyên!`
          );
          assert.equal(
            pApi.showRubricEditor,
            true,
            `[P1.4:${action}] Khung soạn Barem đang mở TUYỆT ĐỐI không được bị tự đóng!`
          );
        }

        // Explicit discard with confirm() === false -> keeps EVERYTHING (including promptImages & pendingDatasetFile) untouched!
        pApi.setPromptImages([{ name: "test.png", dataUrl: "data:image/png;base64,AA==" }]);
        pApi.setPendingDatasetFile({ fileName: "draft.csv", base64Data: "eA==" });
        pApi = renderPanel();
        assert.equal(pApi.promptImages.length, 1);
        assert.equal(pApi.pendingDatasetFile?.fileName, "draft.csv");

        confirmCallCount = 0;
        mockConfirmResult = false;
        await pApi.handleRefreshPanelData(true);
        pApi = renderPanel();
        assert.equal(confirmCallCount, 1, "[P1.4] Hủy nháp & tải lại phải hỏi window.confirm!");
        assert.equal(pApi.overrideEdits[subId1], "91", "[P1.4] Bấm Hủy confirm -> giữ nguyên '91'!");
        assert.equal(pApi.rubricTitle, "Unsaved title", "[P1.4] Bấm Hủy confirm -> giữ nguyên Barem!");
        assert.equal(pApi.showRubricEditor, true);
        assert.equal(pApi.promptImages.length, 1, "[B8] Hủy confirm -> phải giữ nguyên promptImages!");
        assert.equal(
          pApi.pendingDatasetFile?.fileName,
          "draft.csv",
          "[B8] Hủy confirm -> phải giữ nguyên pendingDatasetFile!"
        );
        assert.equal(pApi.hasAnyUnsavedWork, true);

        // [B8] Confirmed discard when rubric reload FAILS (HTTP 500) -> MUST NOT clear promptImages/pendingDatasetFile/rubric!
        mockConfirmResult = true;
        mockRubricFetchError = true;
        await pApi.handleRefreshPanelData(true);
        mockRubricFetchError = false;
        pApi = renderPanel();
        assert.equal(confirmCallCount, 2);
        assert.equal(
          pApi.promptImages.length,
          1,
          "[B8] Nếu tải lại Barem thất bại, TUYỆT ĐỐI không được xóa promptImages!"
        );
        assert.equal(
          pApi.pendingDatasetFile?.fileName,
          "draft.csv",
          "[B8] Nếu tải lại Barem thất bại, TUYỆT ĐỐI không được xóa pendingDatasetFile!"
        );
        assert.equal(
          pApi.rubricTitle,
          "Unsaved title",
          "[B8] Nếu tải lại Barem thất bại, giữ nguyên tiêu đề Barem chưa lưu!"
        );
        assert.equal(pApi.hasAnyUnsavedWork, true);

        // Re-apply student edit on Row 1 before testing full confirmed discard success
        pApi.setOverrideEdits((prev: any) => ({ ...prev, [subId1]: "91" }));
        pApi.setNoteEdits((prev: any) => ({ ...prev, [subId1]: "New A typed by teacher" }));
        pApi.setDirtySubIds({ [subId1]: true });
        pApi = renderPanel();

        // Explicit discard with confirm() === true AND server reload success -> cleanly resets student edits, rubric editor, promptImages, and pendingDatasetFile!
        mockConfirmResult = true;
        await pApi.handleRefreshPanelData(true);
        pApi = renderPanel();
        assert.equal(confirmCallCount, 3);
        assert.equal(pApi.overrideEdits[subId1], "75", "[P1.4] Xác nhận hủy -> khôi phục điểm '75' từ máy chủ!");
        assert.equal(pApi.noteEdits[subId1], "Old A");
        assert.equal(pApi.rubricTitle, "Saved rubric");
        assert.equal(pApi.rubricPrompt, "Saved prompt");
        assert.equal(pApi.rubricCriteria[0]?.name, "Saved criterion");
        assert.equal(pApi.showRubricEditor, false);
        assert.equal(pApi.promptImages.length, 0, "[B8] Xác nhận hủy & tải lại thành công -> phải xóa sạch promptImages!");
        assert.equal(pApi.pendingDatasetFile, null, "[B8] Xác nhận hủy & tải lại thành công -> phải xóa sạch pendingDatasetFile!");
        assert.equal(pApi.hasAnyUnsavedWork, false, "[B8] Sau hủy nháp thành công, hasAnyUnsavedWork phải về false!");
        assert.equal(pApi.batchSaveToLmsGuard.ok, true);
      } finally {
        mockRubricFetchError = false;
        mockDraft409ForSub2 = false;
        mockServerRubric = null;
        approvedRows[0].parseStatus = origParseStatusP14;
        approvedRows[0].teacherOverrideScore = origScoreP14;
        approvedRows[0].feedbackHtml = origFbP14;
      }
    }
    console.log("  -> PASS [G3 + A5 + P1.4 + B5 + B8 + R6 + F09 + F11] (all 7 reload paths, failed-409 AI guard, orphaned draft, collapse/reopen, HTTP 500 banner, confirm discard).");

    // =========================================================================
    // [G5] Contested Confirmed DB Folder Leak Isolation in Demo Sheet AI Scorer
    // =========================================================================
    console.log("\n[G5] Kiểm tra chặn rò rỉ tệp từ thư mục DB bị tranh chấp khi Pass 2 tìm thấy thư mục riêng...");
    {
      const cidG5 = "VT-C4K-CSI95";
      const csiTplPath = getSavedCourseTemplatePath(cidG5)!;
      assert.ok(csiTplPath && fs.existsSync(csiTplPath), "[G5] Template CSI.xlsx phải tồn tại trong tempConfigDir");
      const csiTplBuf = fs.readFileSync(csiTplPath);

      const classDirG5 = path.join(tempSpckRoot, "CSI95_CONTESTED");
      const sharedDir = path.join(classDirG5, "SharedDir");
      const personalDirA = path.join(classDirG5, "Nguyen Van A");
      fs.mkdirSync(sharedDir, { recursive: true });
      fs.mkdirSync(personalDirA, { recursive: true });

      const contestedFile = path.join(sharedDir, "old_contested.py");
      const contestedShot = path.join(sharedDir, "contested_shot.png");
      const contestedThumb = path.join(sharedDir, "contested_thumb.png");
      const cleanFileA = path.join(personalDirA, "clean_a.py");

      fs.writeFileSync(
        contestedFile,
        "# MARKER_CONTESTED_OLD_FILE\ndef leaked_shared_fn():\n    return 'LEAK_FROM_SHARED_DIR'\n",
        "utf8"
      );
      fs.writeFileSync(contestedShot, VALID_TEST_PNG);
      fs.writeFileSync(contestedThumb, VALID_TEST_PNG);
      fs.writeFileSync(
        cleanFileA,
        "# MARKER_CLEAN_PERSONAL_A\ndef personal_student_a_fn():\n    return 'CLEAN_A_ONLY'\n",
        "utf8"
      );

      const stuA = { studentId: "STU_G5_A", fullName: "Nguyễn Văn A", tabName: "Nguyễn Văn A" };
      const stuB = { studentId: "STU_G5_B", fullName: "Trần Thị B", tabName: "Trần Thị B" };
      const stuC = { studentId: "STU_G5_C", fullName: "Lê Văn C", tabName: "Lê Văn C" };

      for (const s of [stuA, stuB, stuC]) {
        studentRepo.upsert({ classId: cidG5, studentId: s.studentId, fullName: s.fullName, isActive: 1 });
      }

      // BOTH Student A and Student B have `isConfirmedByTeacher = 1` pointing to `SharedDir`
      spckUploadRepo.upsert({
        classId: cidG5,
        studentId: stuA.studentId,
        isConfirmedByTeacher: 1,
        projectTitle: "OLD_CONTESTED_TITLE_LEAK",
        localFolderPath: sharedDir,
        attachmentsJson: JSON.stringify([contestedFile]),
        screenshotsJson: JSON.stringify([contestedShot]),
        thumbnailPath: contestedThumb,
        youtubeUrlsJson: JSON.stringify(["https://youtu.be/contestedLeakA"]),
        relatedLinksJson: JSON.stringify([
          { name: "Contested Link A", url: "https://contested.example.com/leak-a" },
        ]),
        status: "VERIFIED",
      });
      spckUploadRepo.upsert({
        classId: cidG5,
        studentId: stuB.studentId,
        isConfirmedByTeacher: 1,
        projectTitle: "OLD_CONTESTED_TITLE_B",
        localFolderPath: sharedDir,
        attachmentsJson: JSON.stringify([contestedFile]),
        screenshotsJson: JSON.stringify([contestedShot]),
        thumbnailPath: contestedThumb,
        youtubeUrlsJson: JSON.stringify(["https://youtu.be/contestedLeakB"]),
        relatedLinksJson: JSON.stringify([
          { name: "Contested Link B", url: "https://contested.example.com/leak-b" },
        ]),
        status: "VERIFIED",
      });

      // G5-B defense-in-depth: Student C has empty localFolderPath (links-only) but stale file paths inside SharedDir
      spckUploadRepo.upsert({
        classId: cidG5,
        studentId: stuC.studentId,
        isConfirmedByTeacher: 0,
        projectTitle: "Personal Web App C",
        localFolderPath: "",
        attachmentsJson: JSON.stringify([contestedFile]),
        screenshotsJson: JSON.stringify([contestedShot]),
        thumbnailPath: contestedThumb,
        youtubeUrlsJson: "[]",
        relatedLinksJson: JSON.stringify([
          { name: "Live Demo App", url: "https://weather-tracker-demo.vercel.app/" },
        ]),
        status: "WAITING_APPROVAL",
      });

      // Direct unit assertions on exported helpers
      const dbRowsG5 = spckUploadRepo.findByClass(cidG5);
      const contestedKeys = collectContestedConfirmedDbFolderKeys(dbRowsG5);
      assert.equal(contestedKeys.size, 1, "[G5] Phải phát hiện đúng 1 thư mục bị tranh chấp (SharedDir)");

      const ctxA = resolveTrustedDemoStudentDbContext({
        dbRec: dbRowsG5.find((r) => r.studentId === stuA.studentId),
        assignedFolderPath: personalDirA,
        contestedFolderKeys: contestedKeys,
      });
      assert.equal(ctxA.trustedDbRec, undefined, "[G5] DB record của A trên SharedDir phải bị loại dù Pass 2 gán Nguyen Van A!");
      assert.equal(ctxA.isContestedDbFolder, true);
      assert.equal(ctxA.isMismatchedDbFolder, true);

      const ctxB = resolveTrustedDemoStudentDbContext({
        dbRec: dbRowsG5.find((r) => r.studentId === stuB.studentId),
        assignedFolderPath: null,
        contestedFolderKeys: contestedKeys,
      });
      assert.equal(ctxB.trustedDbRec, undefined, "[G5] DB record của B trên SharedDir phải bị loại!");
      assert.equal(ctxB.isContestedDbFolder, true);

      // End-to-end check on generateDemoSheetAiPreScoresForClass
      const capturedG5: Array<{ token: string; promptText: string; imagePartsCount: number }> = [];
      const resG5 = await generateDemoSheetAiPreScoresForClass({
        classId: cidG5,
        studentTabs: [stuA, stuB, stuC],
        templateBuffer: csiTplBuf,
        localClassFolderPath: classDirG5,
        _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
        _testAiScorerOverride: async ({
          anonymousToken,
          promptText,
          imagePartsCount,
          scorableCriteria,
        }) => {
          capturedG5.push({ token: anonymousToken, promptText, imagePartsCount });
          return {
            criteria: scorableCriteria.map((c) => ({
              rowNumber: c.rowNumber,
              rating: "Tốt" as const,
              evidenceNote: "Đã đối chiếu mã nguồn hợp lệ.",
            })),
            bgkQuestions: ["Hỏi: Giải thích hàm chính? -> Đáp án: Trình bày luồng xử lý."],
          };
        },
      });

      // Student A (STUDENT_01) MUST be scored ONLY from personalDirA/clean_a.py
      const capA = capturedG5.find((c) => c.token === "STUDENT_01");
      assert.ok(capA, "[G5-A] Student A phải được chấm từ thư mục cá nhân Nguyen Van A!");
      assert.ok(
        capA.promptText.includes("clean_a.py") && capA.promptText.includes("MARKER_CLEAN_PERSONAL_A"),
        `[G5-A] Prompt của A phải chứa clean_a.py & MARKER_CLEAN_PERSONAL_A!`
      );
      for (const forbidden of [
        "old_contested.py",
        "MARKER_CONTESTED_OLD_FILE",
        "LEAK_FROM_SHARED_DIR",
        "OLD_CONTESTED_TITLE_LEAK",
        "contested.example.com",
        "contestedLeakA",
      ]) {
        assert.equal(
          capA.promptText.includes(forbidden),
          false,
          `[G5-A] TUYỆT ĐỐI không được rò rỉ '${forbidden}' từ SharedDir vào prompt của Student A!`
        );
      }
      assert.equal(
        capA.imagePartsCount,
        0,
        `[G5-A] TUYỆT ĐỐI không được rò rỉ ảnh/thumbnail từ SharedDir vào Student A (thực tế: ${capA.imagePartsCount})!`
      );

      // Student B (STUDENT_02) MUST have 0 AI calls & NO_PROJECT_EVIDENCE
      assert.equal(
        capturedG5.find((c) => c.token === "STUDENT_02"),
        undefined,
        "[G5-A] Student B tuyệt đối không được gọi AI từ SharedDir!"
      );
      const skipB = resG5.skippedStudents.find((s) => s.studentId === stuB.studentId);
      assert.equal(skipB?.reason, "NO_PROJECT_EVIDENCE", "[G5-A] Student B phải bị bỏ qua với NO_PROJECT_EVIDENCE!");

      // Student C (STUDENT_03): links-only defense-in-depth strips contested SharedDir files & images
      const capC = capturedG5.find((c) => c.token === "STUDENT_03");
      assert.ok(capC, "[G5-B] Student C có link hợp lệ vẫn được chấm bình thường");
      assert.ok(capC.promptText.includes("weather-tracker-demo.vercel.app"));
      assert.equal(
        capC.promptText.includes("old_contested.py"),
        false,
        "[G5-B] Defense-in-depth phải lọc sạch old_contested.py trong SharedDir khỏi Student C!"
      );
      assert.equal(
        capC.promptText.includes("MARKER_CONTESTED_OLD_FILE"),
        false,
        "[G5-B] Defense-in-depth phải lọc sạch nội dung từ SharedDir khỏi Student C!"
      );
      assert.equal(
        capC.imagePartsCount,
        0,
        "[G5-B] Defense-in-depth phải lọc sạch ảnh/thumbnail trong SharedDir khỏi Student C!"
      );

      // [A7] Exact repro: Student A moves from contested `SharedDir` -> `personalDirA` via `POST /api/spck/save-draft`
      // (omitting attachments/screenshots/thumbnail/relatedLinks/youtubeUrls).
      // MUST clear stale SharedDir files & links on Student A's DB row, AND Demo AI MUST give:
      //   - Student A (`STUDENT_01`): newFile=true, oldFile=false, oldLink=false, images=0
      //   - Student C (`STUDENT_03`, links-only with stale SharedDir paths, even though contested===0 now!): oldFile=false, images=0
      const { POST: saveSpckDraftPost } = await import("../src/app/api/spck/save-draft/route");
      const moveResp = await saveSpckDraftPost(
        localReq("http://127.0.0.1:3000/api/spck/save-draft", {
          classId: cidG5,
          studentId: stuA.studentId,
          sessionNumber: 14,
          localFolderPath: personalDirA,
          isConfirmedByTeacher: true,
          projectTitle: "Project A",
        })
      );
      assert.equal(moveResp.status, 200, "[A7] Đổi thư mục sang personalDirA qua save-draft phải HTTP 200!");
      const moveJson = await moveResp.json();
      assert.equal(moveJson.success, true);

      const stuAAfterMove = spckUploadRepo.findOne(cidG5, stuA.studentId)!;
      assert.equal(stuAAfterMove.localFolderPath, personalDirA, "[A7] Student A phải trỏ sang personalDirA!");
      assert.equal(
        String(stuAAfterMove.attachmentsJson || "").includes("old_contested.py"),
        false,
        "[A7] save-draft đổi thư mục KHÔNG được giữ lại old_contested.py từ SharedDir!"
      );
      assert.equal(
        String(stuAAfterMove.relatedLinksJson || "").includes("contested.example.com"),
        false,
        "[A7] save-draft đổi thư mục KHÔNG được giữ lại relatedLinks từ SharedDir!"
      );
      assert.equal(
        String(stuAAfterMove.youtubeUrlsJson || "").includes("contestedLeakA"),
        false,
        "[A7] save-draft đổi thư mục KHÔNG được giữ lại youtubeUrls từ SharedDir!"
      );
      assert.equal(
        String(stuAAfterMove.screenshotsJson || "").includes("contested_shot.png"),
        false,
        "[A7] save-draft đổi thư mục KHÔNG được giữ lại screenshots từ SharedDir!"
      );
      assert.equal(
        String(stuAAfterMove.thumbnailPath || "").includes("contested_thumb.png"),
        false,
        "[A7] save-draft đổi thư mục KHÔNG được giữ lại thumbnail từ SharedDir!"
      );
      assert.equal(
        collectContestedConfirmedDbFolderKeys(spckUploadRepo.findByClass(cidG5)).size,
        0,
        "[A7] Sau khi A đổi sang personalDirA, không còn thư mục nào bị tranh chấp (contested === 0)"
      );

      capturedG5.length = 0;
      await generateDemoSheetAiPreScoresForClass({
        classId: cidG5,
        studentTabs: [stuA, stuB, stuC],
        templateBuffer: csiTplBuf,
        localClassFolderPath: classDirG5,
        _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
        _testAiScorerOverride: async ({
          anonymousToken,
          promptText,
          imagePartsCount,
          scorableCriteria,
        }) => {
          capturedG5.push({ token: anonymousToken, promptText, imagePartsCount });
          return {
            criteria: scorableCriteria.map((c) => ({
              rowNumber: c.rowNumber,
              rating: "Tốt" as const,
              evidenceNote: "Đã đối chiếu mã nguồn hợp lệ sau khi đổi thư mục.",
            })),
            bgkQuestions: ["Hỏi: Giải thích hàm chính? -> Đáp án: Trình bày luồng xử lý."],
          };
        },
      });

      const capAAfterMove = capturedG5.find((c) => c.token === "STUDENT_01")!;
      assert.ok(capAAfterMove, "[A7] Student A phải được AI chấm từ personalDirA!");
      assert.equal(capAAfterMove.promptText.includes("MARKER_CLEAN_PERSONAL_A"), true, "[A7] Student A phải có newFile!");
      assert.equal(capAAfterMove.promptText.includes("MARKER_CONTESTED_OLD_FILE"), false, "[A7] Student A KHÔNG được có oldFile!");
      assert.equal(capAAfterMove.promptText.includes("contested.example.com"), false, "[A7] Student A KHÔNG được có oldLink!");
      assert.equal(capAAfterMove.promptText.includes("contestedLeakA"), false, "[A7] Student A KHÔNG được có old YouTube link!");
      assert.equal(capAAfterMove.imagePartsCount, 0, "[A7] Student A KHÔNG được dính ảnh từ SharedDir!");

      const capCAfterMove = capturedG5.find((c) => c.token === "STUDENT_03")!;
      assert.ok(capCAfterMove, "[A7] Student C (links-only) vẫn được AI chấm từ link riêng!");
      assert.equal(capCAfterMove.promptText.includes("weather-tracker-demo.vercel.app"), true);
      assert.equal(
        capCAfterMove.promptText.includes("MARKER_CONTESTED_OLD_FILE"),
        false,
        "[A7] Ngay cả khi contested===0 (B giữ SharedDir), Student C TUYỆT ĐỐI không được nhận tệp của SharedDir!"
      );
      assert.equal(
        capCAfterMove.promptText.includes("old_contested.py"),
        false,
        "[A7] Student C TUYỆT ĐỐI không được nhận old_contested.py từ SharedDir!"
      );
      assert.equal(capCAfterMove.imagePartsCount, 0, "[A7] Student C TUYỆT ĐỐI không được dính ảnh từ SharedDir!");

      // [A7-B] Defense-in-depth in BOTH save-draft (stale client payload passing old SharedDir files)
      // AND spck-demo-sheet-scorer (even if SQLite somehow still carried stale SharedDir paths on A)
      spckUploadRepo.upsert({
        classId: cidG5,
        studentId: stuA.studentId,
        isConfirmedByTeacher: 1,
        projectTitle: "Project A",
        localFolderPath: personalDirA,
        attachmentsJson: JSON.stringify([contestedFile]),
        screenshotsJson: JSON.stringify([contestedShot]),
        thumbnailPath: contestedThumb,
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
        status: "WAITING_APPROVAL",
      });
      capturedG5.length = 0;
      await generateDemoSheetAiPreScoresForClass({
        classId: cidG5,
        studentTabs: [stuA, stuB, stuC],
        templateBuffer: csiTplBuf,
        localClassFolderPath: classDirG5,
        _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
        _testAiScorerOverride: async ({
          anonymousToken,
          promptText,
          imagePartsCount,
          scorableCriteria,
        }) => {
          capturedG5.push({ token: anonymousToken, promptText, imagePartsCount });
          return {
            criteria: scorableCriteria.map((c) => ({
              rowNumber: c.rowNumber,
              rating: "Tốt" as const,
              evidenceNote: "Đã đối chiếu defense-in-depth.",
            })),
            bgkQuestions: ["Hỏi: Giải thích hàm chính? -> Đáp án: Trình bày luồng xử lý."],
          };
        },
      });
      const capADefense = capturedG5.find((c) => c.token === "STUDENT_01")!;
      assert.ok(capADefense);
      assert.equal(capADefense.promptText.includes("MARKER_CLEAN_PERSONAL_A"), true);
      assert.equal(
        capADefense.promptText.includes("MARKER_CONTESTED_OLD_FILE"),
        false,
        "[A7-B] Scorer defense-in-depth phải lọc sạch tệp ngoài personalDirA dù SQLite bị bẩn!"
      );
      assert.equal(
        capADefense.imagePartsCount,
        0,
        "[A7-B] Scorer defense-in-depth phải lọc sạch ảnh/thumbnail ngoài personalDirA dù SQLite bị bẩn!"
      );

      // [A7-C] Even if a stale client body explicitly sends old SharedDir files while switching folders
      // (SharedDir -> personalDirA), save-draft MUST strip files residing inside the old folder!
      const personalDirA2 = path.join(classDirG5, "Nguyen Van A V2");
      fs.mkdirSync(personalDirA2, { recursive: true });
      const moveWithStaleBodyResp = await saveSpckDraftPost(
        localReq("http://127.0.0.1:3000/api/spck/save-draft", {
          classId: cidG5,
          studentId: stuA.studentId,
          sessionNumber: 14,
          localFolderPath: personalDirA2,
          isConfirmedByTeacher: true,
          projectTitle: "Project A V2",
          attachments: [cleanFileA], // belongs to old personalDirA -> must be stripped on folder change!
          thumbnailPath: contestedThumb,
        })
      );
      assert.equal(moveWithStaleBodyResp.status, 200);
      const stuAAfterMove2 = spckUploadRepo.findOne(cidG5, stuA.studentId)!;
      assert.equal(
        String(stuAAfterMove2.attachmentsJson || "").includes("clean_a.py"),
        false,
        "[A7-C] Khi đổi thư mục personalDirA -> personalDirA2, tệp thuộc thư mục cũ trong body phải bị lọc bỏ!"
      );

      // [P1-F4] Reassigning a folder (`reassignFolder: true`) away from Student X to Student Y MUST scrub
      // ALL 5 stale fields (thumbnailPath, screenshotsJson, attachmentsJson, youtubeUrlsJson, relatedLinksJson)
      // on BOTH `spck_uploads` AND `spck_session_submissions` for the detached Student X,
      // while preserving Student X's verified submission history (`lastVerifiedAt`)!
      const takeoverDir = path.join(classDirG5, "TakeoverDir");
      fs.mkdirSync(takeoverDir, { recursive: true });
      const takeoverCode = path.join(takeoverDir, "takeover_game.py");
      const takeoverShot = path.join(takeoverDir, "takeover_shot.png");
      fs.writeFileSync(takeoverCode, "print('TAKEOVER_MARKER')\n", "utf8");
      fs.writeFileSync(takeoverShot, MINIMAL_1X1_PNG);

      const stuX = "STU_G5_DETACH_X";
      const stuY = "STU_G5_CLAIM_Y";
      studentRepo.upsert({ classId: cidG5, studentId: stuX, fullName: "Phạm Văn X", isActive: 1 });
      studentRepo.upsert({ classId: cidG5, studentId: stuY, fullName: "Hoàng Thị Y", isActive: 1 });
      spckUploadRepo.upsert({
        classId: cidG5,
        studentId: stuX,
        isConfirmedByTeacher: 1,
        projectTitle: "Dự án X trước khi tách",
        localFolderPath: takeoverDir,
        thumbnailPath: takeoverShot,
        screenshotsJson: JSON.stringify([takeoverShot]),
        attachmentsJson: JSON.stringify([takeoverCode]),
        youtubeUrlsJson: JSON.stringify(["https://youtu.be/takeoverOldX"]),
        relatedLinksJson: JSON.stringify([{ name: "Old Link X", url: "https://takeover-old.example.com" }]),
        status: "VERIFIED",
        verifiedAt: "2026-12-10 10:00:00",
      });
      spckSessionRepo.saveSessionDraft({
        classId: cidG5,
        studentId: stuX,
        sessionNumber: 14,
        localFolderPath: takeoverDir,
        isConfirmedByTeacher: 1,
        projectTitle: "Dự án X (Buổi 14)",
        thumbnailPath: takeoverShot,
        screenshotsJson: JSON.stringify([takeoverShot]),
        attachmentsJson: JSON.stringify([takeoverCode]),
        youtubeUrlsJson: JSON.stringify(["https://youtu.be/takeoverOldX"]),
        relatedLinksJson: JSON.stringify([{ name: "Old Link X", url: "https://takeover-old.example.com" }]),
        teacherComment: "Nhận xét X",
        updateSharedPool: false,
      });
      // Seed verified history timestamp on Session 14 for Student X (T16 invariant)
      const { getDb } = await import("../src/lib/db/sqlite");
      getDb()
        .prepare(
          `UPDATE spck_session_submissions SET lastVerifiedAt = '2026-12-10 10:00:00', lastVerifiedLmsWorkId = 'work_x_hist' WHERE classId = ? AND studentId = ? AND sessionNumber = 14`
        )
        .run(cidG5, stuX);

      const stuXExpectedVer = spckSessionRepo.findOne(cidG5, stuX, 14)!.draftVersion;
      const reassignResp = await saveSpckDraftPost(
        localReq("http://127.0.0.1:3000/api/spck/save-draft", {
          classId: cidG5,
          studentId: stuY,
          sessionNumber: 14,
          localFolderPath: takeoverDir,
          isConfirmedByTeacher: true,
          reassignFromStudentId: stuX,
          reassignFolder: true,
          reassignFromExpectedVersion: stuXExpectedVer,
          projectTitle: "Dự án Y tiếp quản",
          attachments: [takeoverCode],
        })
      );
      assert.equal(reassignResp.status, 200, "[P1-F4] Reassign thư mục sang Y phải thành công HTTP 200!");

      const detachedUpload = spckUploadRepo.findOne(cidG5, stuX)!;
      assert.equal(detachedUpload.localFolderPath, "", "[P1-F4] spck_uploads.localFolderPath của X phải rỗng!");
      assert.equal(detachedUpload.thumbnailPath || "", "", "[P1-F4] spck_uploads.thumbnailPath của X phải rỗng!");
      assert.equal(detachedUpload.screenshotsJson, "[]", "[P1-F4] spck_uploads.screenshotsJson của X phải rỗng!");
      assert.equal(detachedUpload.attachmentsJson, "[]", "[P1-F4] spck_uploads.attachmentsJson của X phải rỗng!");
      assert.equal(detachedUpload.youtubeUrlsJson, "[]", "[P1-F4] spck_uploads.youtubeUrlsJson của X phải rỗng!");
      assert.equal(detachedUpload.relatedLinksJson, "[]", "[P1-F4] spck_uploads.relatedLinksJson của X phải rỗng!");

      const detachedSess = spckSessionRepo.findOne(cidG5, stuX, 14)!;
      assert.equal(detachedSess.localFolderPath, "", "[P1-F4] spck_session_submissions.localFolderPath của X phải rỗng!");
      assert.equal(detachedSess.thumbnailPath || "", "", "[P1-F4] spck_session_submissions.thumbnailPath của X phải rỗng!");
      assert.equal(detachedSess.screenshotsJson, "[]", "[P1-F4] spck_session_submissions.screenshotsJson của X phải rỗng!");
      assert.equal(detachedSess.attachmentsJson, "[]", "[P1-F4] spck_session_submissions.attachmentsJson của X phải rỗng!");
      assert.equal(detachedSess.youtubeUrlsJson, "[]", "[P1-F4] spck_session_submissions.youtubeUrlsJson của X phải rỗng!");
      assert.equal(detachedSess.relatedLinksJson, "[]", "[P1-F4] spck_session_submissions.relatedLinksJson của X phải rỗng!");
      assert.equal(
        detachedSess.lastVerifiedAt,
        "2026-12-10 10:00:00",
        "[P1-F4 / T16] Lịch sử lastVerifiedAt của X phải được bảo toàn!"
      );

      // [P1.3] Nested student folders isolation (`outer/` owned by P, `outer/inner/` owned by Q,
      // `outer/inner/deep/` owned by R) — symmetrical in ALL tab orders (`[P, Q, R]`, `[Q, P, R]`, `[R, Q, P]`,
      // and single-student `[P]` / `[Q]`):
      //   - P (`outer/`) receives ONLY `parent.py` + `parent_shot.png` (ZERO `child.py`/`child_shot.png`/`grandchild.py`
      //     from EITHER `dbAttachments` OR recursive `walkStudentFilesSafe`!)
      //   - Q (`outer/inner/`) receives ONLY `child.py` + `child_shot.png` (ancestor `outer/` MUST NOT block Q's own files!)
      //   - R (`outer/inner/deep/`) receives ONLY `grandchild.py` (ZERO `parent.py` or `child.py`!)
      const cidNested = "VT-C4K-CSI96";
      const nestedRoot = path.join(tempSpckRoot, "CSI96_NESTED");
      const outerDir = path.join(nestedRoot, "outer");
      const innerDir = path.join(outerDir, "inner");
      const deepDir = path.join(innerDir, "deep");
      fs.mkdirSync(deepDir, { recursive: true });

      const parentPy = path.join(outerDir, "parent.py");
      const parentShot = path.join(outerDir, "parent_shot.png");
      const childPy = path.join(innerDir, "child.py");
      const childShot = path.join(innerDir, "child_shot.png");
      const grandPy = path.join(deepDir, "grandchild.py");

      fs.writeFileSync(parentPy, "# MARKER_NESTED_PARENT_P\ndef p_fn(): return 'P'\n", "utf8");
      fs.writeFileSync(parentShot, VALID_TEST_PNG);
      fs.writeFileSync(childPy, "# MARKER_NESTED_CHILD_Q\ndef q_fn(): return 'Q'\n", "utf8");
      fs.writeFileSync(childShot, VALID_TEST_PNG);
      fs.writeFileSync(grandPy, "# MARKER_NESTED_GRANDCHILD_R\ndef r_fn(): return 'R'\n", "utf8");

      const stuP = { studentId: "STU_P13_P", fullName: "Nguyễn Hữu Phong", tabName: "Nguyễn Hữu Phong" };
      const stuQ = { studentId: "STU_P13_Q", fullName: "Trần Quang Quý", tabName: "Trần Quang Quý" };
      const stuR = { studentId: "STU_P13_R", fullName: "Lê Minh Rạng", tabName: "Lê Minh Rạng" };
      for (const s of [stuP, stuQ, stuR]) {
        studentRepo.upsert({ classId: cidNested, studentId: s.studentId, fullName: s.fullName, isActive: 1 });
      }

      spckUploadRepo.upsert({
        classId: cidNested,
        studentId: stuP.studentId,
        isConfirmedByTeacher: 1,
        projectTitle: "Dự án P (outer)",
        localFolderPath: outerDir,
        attachmentsJson: JSON.stringify([parentPy, childPy, grandPy]), // deliberately tainted with Q & R files!
        screenshotsJson: JSON.stringify([parentShot, childShot]),
        thumbnailPath: childShot, // deliberately tainted with Q's image!
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
        status: "VERIFIED",
      });
      spckUploadRepo.upsert({
        classId: cidNested,
        studentId: stuQ.studentId,
        isConfirmedByTeacher: 1,
        projectTitle: "Dự án Q (inner)",
        localFolderPath: innerDir,
        attachmentsJson: JSON.stringify([parentPy, childPy, grandPy]), // deliberately tainted with P & R files!
        screenshotsJson: JSON.stringify([parentShot, childShot]),
        thumbnailPath: childShot,
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
        status: "VERIFIED",
      });
      spckUploadRepo.upsert({
        classId: cidNested,
        studentId: stuR.studentId,
        isConfirmedByTeacher: 1,
        projectTitle: "Dự án R (deep)",
        localFolderPath: deepDir,
        attachmentsJson: JSON.stringify([parentPy, childPy, grandPy]),
        screenshotsJson: JSON.stringify([parentShot, childShot]),
        thumbnailPath: "",
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
        status: "VERIFIED",
      });

      const runNestedOrderCheck = async (
        label: string,
        tabsOrder: Array<{ studentId: string; fullName: string; tabName: string }>
      ) => {
        const capByStudent = new Map<string, { promptText: string; imagePartsCount: number }>();
        const tokenToStudent = new Map<string, string>(
          tabsOrder.map((t, idx) => [`STUDENT_${String(idx + 1).padStart(2, "0")}`, t.studentId])
        );
        await generateDemoSheetAiPreScoresForClass({
          classId: cidNested,
          studentTabs: tabsOrder,
          templateBuffer: csiTplBuf,
          localClassFolderPath: nestedRoot,
          _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
          _testAiScorerOverride: async ({
            anonymousToken,
            promptText,
            imagePartsCount,
            scorableCriteria,
          }) => {
            const sid = tokenToStudent.get(anonymousToken)!;
            capByStudent.set(sid, { promptText, imagePartsCount });
            return {
              criteria: scorableCriteria.map((c) => ({
                rowNumber: c.rowNumber,
                rating: "Tốt" as const,
                evidenceNote: "Đã kiểm tra cách ly thư mục lồng nhau.",
              })),
              bgkQuestions: ["Hỏi: Giải thích luồng chính? -> Đáp án: Trình bày đúng mã nguồn."],
            };
          },
        });

        if (tabsOrder.some((t) => t.studentId === stuP.studentId)) {
          const capP = capByStudent.get(stuP.studentId)!;
          assert.ok(capP, `[P1.3:${label}] Student P phải được chấm!`);
          assert.equal(capP.promptText.includes("MARKER_NESTED_PARENT_P"), true, `[P1.3:${label}] P phải có parent.py`);
          assert.equal(capP.promptText.includes("MARKER_NESTED_CHILD_Q"), false, `[P1.3:${label}] P TUYỆT ĐỐI không được nhận child.py của Q!`);
          assert.equal(capP.promptText.includes("child.py"), false, `[P1.3:${label}] P TUYỆT ĐỐI không được nhắc tới child.py!`);
          assert.equal(capP.promptText.includes("MARKER_NESTED_GRANDCHILD_R"), false, `[P1.3:${label}] P TUYỆT ĐỐI không được nhận grandchild.py của R!`);
          assert.equal(capP.imagePartsCount, 1, `[P1.3:${label}] P chỉ được nhận đúng 1 ảnh (parent_shot.png), không nhận child_shot.png!`);
        }

        if (tabsOrder.some((t) => t.studentId === stuQ.studentId)) {
          const capQ = capByStudent.get(stuQ.studentId)!;
          assert.ok(capQ, `[P1.3:${label}] Student Q phải được chấm (thư mục cha của P không được chặn Q)!`);
          assert.equal(capQ.promptText.includes("MARKER_NESTED_CHILD_Q"), true, `[P1.3:${label}] Q phải có child.py của chính Q!`);
          assert.equal(capQ.promptText.includes("MARKER_NESTED_PARENT_P"), false, `[P1.3:${label}] Q TUYỆT ĐỐI không được nhận parent.py của P!`);
          assert.equal(capQ.promptText.includes("MARKER_NESTED_GRANDCHILD_R"), false, `[P1.3:${label}] Q TUYỆT ĐỐI không được nhận grandchild.py của R!`);
          assert.equal(capQ.imagePartsCount, 1, `[P1.3:${label}] Q chỉ được nhận đúng 1 ảnh (child_shot.png), không nhận parent_shot.png!`);
        }

        if (tabsOrder.some((t) => t.studentId === stuR.studentId)) {
          const capR = capByStudent.get(stuR.studentId)!;
          assert.ok(capR, `[P1.3:${label}] Student R phải được chấm!`);
          assert.equal(capR.promptText.includes("MARKER_NESTED_GRANDCHILD_R"), true, `[P1.3:${label}] R phải có grandchild.py!`);
          assert.equal(capR.promptText.includes("MARKER_NESTED_PARENT_P"), false, `[P1.3:${label}] R TUYỆT ĐỐI không được nhận parent.py!`);
          assert.equal(capR.promptText.includes("MARKER_NESTED_CHILD_Q"), false, `[P1.3:${label}] R TUYỆT ĐỐI không được nhận child.py!`);
          assert.equal(capR.imagePartsCount, 0, `[P1.3:${label}] R có 0 ảnh riêng (không rò rỉ ảnh từ P/Q)!`);
        }
      };

      await runNestedOrderCheck("order_P_Q_R", [stuP, stuQ, stuR]);
      await runNestedOrderCheck("order_Q_P_R", [stuQ, stuP, stuR]);
      await runNestedOrderCheck("order_R_Q_P", [stuR, stuQ, stuP]);
      await runNestedOrderCheck("single_P_only", [stuP]);
      await runNestedOrderCheck("single_Q_only", [stuQ]);

      // [B3] Session-aware Demo Sheet folder isolation:
      // Clear P's DB file lists so P relies purely on walking `outerDir`, then save Q's Session 14
      // at `innerDir` and Q's Session 12 at `Q_S12` (so `spck_uploads.localFolderPath` for Q moves
      // to `Q_S12` while `spck_session_submissions` S14 STILL points to `outer/inner/`!).
      // P MUST remain 100% isolated from Q's `outer/inner/` (both code & images) BEFORE and AFTER switch!
      const cleanParentBeforeB3 = spckUploadRepo.findOne(cidNested, stuP.studentId)!;
      spckUploadRepo.upsert({
        ...cleanParentBeforeB3,
        attachmentsJson: "[]",
        screenshotsJson: "[]",
        thumbnailPath: "",
      });
      await runNestedOrderCheck("B3_beforeSwitch_P", [stuP]);

      const alternateQS12 = path.join(nestedRoot, "Q_S12");
      fs.mkdirSync(alternateQS12, { recursive: true });
      const qS12Py = path.join(alternateQS12, "q_s12.py");
      fs.writeFileSync(qS12Py, "# MARKER_Q_S12_FILE\nprint('Q session 12')\n", "utf8");

      const saveQSession = (sn: number, folder: string) =>
        saveSpckDraftPost(
          localReq("http://127.0.0.1:3000/api/spck/save-draft", {
            classId: cidNested,
            studentId: stuQ.studentId,
            sessionNumber: sn,
            localFolderPath: folder,
            isConfirmedByTeacher: true,
            projectTitle: `Dự án Q buổi ${sn}`,
          })
        );
      const qAt14 = await saveQSession(14, innerDir);
      assert.equal(qAt14.status, 200, "[B3] Lưu Q buổi 14 tại innerDir phải thành công (200)!");
      const qAt12 = await saveQSession(12, alternateQS12);
      assert.equal(qAt12.status, 200, "[B3] Lưu Q buổi 12 tại Q_S12 phải thành công (200)!");

      const qS14Db = spckSessionRepo.findOne(cidNested, stuQ.studentId, 14);
      assert.equal(qS14Db?.localFolderPath, innerDir, "[B3] Buổi 14 của Q vẫn trỏ vào innerDir");
      assert.equal(
        spckUploadRepo.findOne(cidNested, stuQ.studentId)?.localFolderPath,
        alternateQS12,
        "[B3] spck_uploads của Q đã đổi sang Q_S12"
      );

      // Verify single-student multi-session (Q holding innerDir in S14 & Q_S12 in S12) is NOT contested,
      // while cross-student session overlap (Z1 in S12 + Z2 in spck_uploads on same folder) IS contested!
      const singleStuContested = collectContestedConfirmedDbFolderKeys(
        spckUploadRepo.findByClass(cidNested),
        [
          { studentId: stuQ.studentId, sessionNumber: 14, localFolderPath: innerDir, isConfirmedByTeacher: 1 },
          { studentId: stuQ.studentId, sessionNumber: 12, localFolderPath: alternateQS12, isConfirmedByTeacher: 1 },
        ]
      );
      assert.equal(singleStuContested.size, 0, "[B3] 1 học viên giữ 2 thư mục ở 2 buổi KHÔNG được đánh dấu contested!");

      const crossStuContested = collectContestedConfirmedDbFolderKeys(
        [{ studentId: "STU_Z2", localFolderPath: alternateQS12, isConfirmedByTeacher: 1 }],
        [{ studentId: "STU_Z1", sessionNumber: 12, localFolderPath: alternateQS12, isConfirmedByTeacher: 1 }]
      );
      assert.equal(
        crossStuContested.size,
        1,
        "[B3] 2 học viên khác nhau cùng xác nhận 1 thư mục qua spck_uploads + spck_session_submissions PHẢI bị đánh dấu contested!"
      );

      // After switch: P MUST still see ONLY MARKER_NESTED_PARENT_P & 1 image (0 files/images from Q or R)!
      await runNestedOrderCheck("B3_afterSwitch_P_only", [stuP]);

      // Full class check after switch: P gets ONLY parent.py+parent_shot.png, Q gets Q_S12, R gets grandchild.py!
      {
        const capAfterSwitch = new Map<string, { promptText: string; imagePartsCount: number }>();
        const tabsAll = [stuP, stuQ, stuR];
        const tokMap = new Map(
          tabsAll.map((t, idx) => [`STUDENT_${String(idx + 1).padStart(2, "0")}`, t.studentId])
        );
        await generateDemoSheetAiPreScoresForClass({
          classId: cidNested,
          studentTabs: tabsAll,
          templateBuffer: csiTplBuf,
          localClassFolderPath: nestedRoot,
          _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
          _testAiScorerOverride: async ({
            anonymousToken,
            promptText,
            imagePartsCount,
            scorableCriteria,
          }) => {
            capAfterSwitch.set(tokMap.get(anonymousToken)!, { promptText, imagePartsCount });
            return {
              criteria: scorableCriteria.map((c) => ({
                rowNumber: c.rowNumber,
                rating: "Tốt" as const,
                evidenceNote: "Đã kiểm tra B3.",
              })),
              bgkQuestions: ["Hỏi: Luồng chính? -> Đáp án: OK."],
            };
          },
        });
        const capP = capAfterSwitch.get(stuP.studentId)!;
        assert.equal(capP.promptText.includes("MARKER_NESTED_PARENT_P"), true, "[B3:all] P phải có parent.py");
        assert.equal(capP.promptText.includes("MARKER_NESTED_CHILD_Q"), false, "[B3:all] P TUYỆT ĐỐI không được rò rỉ child.py của Q!");
        assert.equal(capP.promptText.includes("MARKER_NESTED_GRANDCHILD_R"), false, "[B3:all] P TUYỆT ĐỐI không được rò rỉ grandchild.py của R!");
        assert.equal(capP.imagePartsCount, 1, "[B3:all] P chỉ có 1 ảnh parent_shot.png (không rò rỉ child_shot.png)!");

        const capQ = capAfterSwitch.get(stuQ.studentId)!;
        assert.equal(capQ.promptText.includes("MARKER_Q_S12_FILE"), true, "[B3:all] Q đọc đúng thư mục Q_S12 mới");
        assert.equal(capQ.promptText.includes("MARKER_NESTED_PARENT_P"), false, "[B3:all] Q không nhận parent.py của P");
        assert.equal(capQ.promptText.includes("MARKER_NESTED_GRANDCHILD_R"), false, "[B3:all] Q không nhận grandchild.py của R");

        const capR = capAfterSwitch.get(stuR.studentId)!;
        assert.equal(capR.promptText.includes("MARKER_NESTED_GRANDCHILD_R"), true, "[B3:all] R vẫn đọc đúng grandchild.py!");
        assert.equal(capR.promptText.includes("MARKER_NESTED_PARENT_P"), false, "[B3:all] R không nhận parent.py của P");
        assert.equal(capR.promptText.includes("MARKER_NESTED_CHILD_Q"), false, "[B3:all] R không nhận child.py của Q");
        assert.equal(capR.imagePartsCount, 0, "[B3:all] R không nhận ảnh từ P/Q");
      }

      // [R5] Fail-closed on SQLite `spck_session_submissions` ownership read failure + bounded retry recovery!
      {
        const dbAny: any = getDb();
        const origPrepare = dbAny.prepare;
        const ownershipSqlRe =
          /select\s+studentId,\s*sessionNumber,\s*localFolderPath,\s*isConfirmedByTeacher\s+from\s+spck_session_submissions/i;

        // (1) Persistent SQLITE_BUSY -> retries 3 times then fails closed with 0 AI calls!
        let busyHits = 0;
        let aiCallsOnPersistentBusy = 0;
        let caughtBusyMsg = "";
        dbAny.prepare = function (sql: string, ...args: any[]) {
          if (ownershipSqlRe.test(sql)) {
            busyHits++;
            throw new Error("SQLITE_BUSY: simulated persistent ownership read failure");
          }
          return origPrepare.call(this, sql, ...args);
        };
        try {
          await generateDemoSheetAiPreScoresForClass({
            classId: cidNested,
            studentTabs: [stuP],
            templateBuffer: csiTplBuf,
            localClassFolderPath: nestedRoot,
            _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
            _testAiScorerOverride: async ({ scorableCriteria }) => {
              aiCallsOnPersistentBusy++;
              return {
                criteria: scorableCriteria.map((c) => ({
                  rowNumber: c.rowNumber,
                  rating: "Tốt" as const,
                  evidenceNote: "Should never run",
                })),
                bgkQuestions: [],
              };
            },
          });
          assert.fail("[R5] Phải ném lỗi fail-closed khi SQLITE_BUSY kéo dài!");
        } catch (err: any) {
          caughtBusyMsg = String(err?.message || "");
        } finally {
          dbAny.prepare = origPrepare;
        }
        assert.equal(busyHits, 3, "[R5] SQLITE_BUSY tạm thời phải thử lại giới hạn đúng 3 lần rồi dừng!");
        assert.equal(aiCallsOnPersistentBusy, 0, "[R5] Khi đọc phân thư mục thất bại, TUYỆT ĐỐI không gọi AI (0 lần)!");
        assert.match(caughtBusyMsg, /Ownership Read Error|SQLITE_BUSY/i);
        assert.match(caughtBusyMsg, /thư mục/i);

        // (2) Non-transient SQLite error -> fails closed immediately on attempt 1 (0 AI calls)!
        let corruptHits = 0;
        let aiCallsOnCorrupt = 0;
        dbAny.prepare = function (sql: string, ...args: any[]) {
          if (ownershipSqlRe.test(sql)) {
            corruptHits++;
            throw new Error("SQLITE_CORRUPT: database disk image is malformed");
          }
          return origPrepare.call(this, sql, ...args);
        };
        try {
          await generateDemoSheetAiPreScoresForClass({
            classId: cidNested,
            studentTabs: [stuP],
            templateBuffer: csiTplBuf,
            localClassFolderPath: nestedRoot,
            _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
            _testAiScorerOverride: async ({ scorableCriteria }) => {
              aiCallsOnCorrupt++;
              return {
                criteria: scorableCriteria.map((c) => ({
                  rowNumber: c.rowNumber,
                  rating: "Tốt" as const,
                  evidenceNote: "Should never run",
                })),
                bgkQuestions: [],
              };
            },
          });
          assert.fail("[R5] Lỗi SQLite không tạm thời phải fail-closed ngay!");
        } catch (err: any) {
          assert.match(String(err?.message || ""), /SQLITE_CORRUPT|Ownership Read Error/i);
        } finally {
          dbAny.prepare = origPrepare;
        }
        assert.equal(corruptHits, 1, "[R5] Lỗi SQLITE_CORRUPT không tạm thời phải fail-closed ngay lần thử 1!");
        assert.equal(aiCallsOnCorrupt, 0);

        // (3) Transient SQLITE_BUSY fails once, succeeds on attempt #2 -> cleanly isolates P from Q!
        let transientHits = 0;
        let transientCapP: { promptText: string; imagePartsCount: number } | null = null;
        dbAny.prepare = function (sql: string, ...args: any[]) {
          if (ownershipSqlRe.test(sql)) {
            transientHits++;
            if (transientHits === 1) {
              throw new Error("SQLITE_BUSY: brief lock on attempt 1");
            }
          }
          return origPrepare.call(this, sql, ...args);
        };
        try {
          await generateDemoSheetAiPreScoresForClass({
            classId: cidNested,
            studentTabs: [stuP],
            templateBuffer: csiTplBuf,
            localClassFolderPath: nestedRoot,
            _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
            _testAiScorerOverride: async ({ promptText, imagePartsCount, scorableCriteria }) => {
              transientCapP = { promptText, imagePartsCount };
              return {
                criteria: scorableCriteria.map((c) => ({
                  rowNumber: c.rowNumber,
                  rating: "Tốt" as const,
                  evidenceNote: "Recovered after retry #2",
                })),
                bgkQuestions: ["Hỏi: Luồng chính? -> Đáp án: OK."],
              };
            },
          });
        } finally {
          dbAny.prepare = origPrepare;
        }
        assert.ok(transientHits >= 2, "[R5] SQLITE_BUSY tạm thời lần 1 phải phục hồi sạch ở lần thử 2!");
        assert.ok(transientCapP, "[R5] Sau khi phục hồi ở lần thử 2, P phải được chấm bình thường!");
        assert.equal(
          (transientCapP as any).promptText.includes("MARKER_NESTED_PARENT_P"),
          true,
          "[R5] Sau phục hồi retry #2, P vẫn nhận đúng parent.py"
        );
        assert.equal(
          (transientCapP as any).promptText.includes("MARKER_NESTED_CHILD_Q"),
          false,
          "[R5] Sau phục hồi retry #2, P TUYỆT ĐỐI không rò rỉ child.py của Q!"
        );
        assert.equal(
          (transientCapP as any).imagePartsCount,
          1,
          "[R5] Sau phục hồi retry #2, P chỉ có đúng 1 ảnh của P!"
        );

        // [F10] End-to-end `createAndUploadClassDemoSheetToDrive`:
        // Persistent SQLITE_BUSY on `spck_session_submissions` MUST abort BEFORE any Drive folder/file creation
        // on BOTH saved-template and custom-template paths, log ERROR (0 SUCCESS), and surface DemoSheetOwnershipReadError —
        // while an ordinary non-ownership error still preserves the default "Tốt" fallback!
        const countDemoSheetLogsByLevel = (level: "SUCCESS" | "ERROR") => {
          const row = getDb()
            .prepare(
              `SELECT COUNT(*) AS cnt FROM job_logs WHERE jobType = 'SPCK_DEMO_SHEET' AND classId = ? AND level = ?`
            )
            .get(cidNested, level) as { cnt: number };
          return Number(row?.cnt || 0);
        };

        const savedSuccessBefore = countDemoSheetLogsByLevel("SUCCESS");
        const savedErrorBefore = countDemoSheetLogsByLevel("ERROR");
        let savedPathDriveTouches = 0;
        let savedPathAiCalls = 0;
        const mockDriveAbortPage: any = {
          goto: async () => {
            savedPathDriveTouches++;
            throw new Error("DRIVE_SHOULD_NOT_BE_TOUCHED");
          },
          title: async () => "",
          context: () => ({
            request: {
              get: async () => ({
                ok: () => true,
                status: () => 200,
                body: async () => csiTplBuf,
              }),
            },
          }),
        };

        dbAny.prepare = function (sql: string, ...args: any[]) {
          if (ownershipSqlRe.test(sql)) {
            throw new Error("SQLITE_BUSY: F10 saved-template ownership read failure");
          }
          return origPrepare.call(this, sql, ...args);
        };
        let caughtF10Saved: unknown = null;
        try {
          await createAndUploadClassDemoSheetToDrive({
            classId: cidNested,
            driveFolderUrl: "https://drive.google.com/drive/folders/TEST_CLASS_FOLDER_1234567890",
            localClassFolderPath: nestedRoot,
            enableAiPreScore: true,
            _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
            _testAiScorerOverride: async ({ scorableCriteria }) => {
              savedPathAiCalls++;
              return {
                criteria: scorableCriteria.map((c) => ({
                  rowNumber: c.rowNumber,
                  rating: "Tốt" as const,
                  evidenceNote: "Should never execute",
                })),
                bgkQuestions: [],
              };
            },
            _testHarness: {
              page: mockDriveAbortPage,
              driveBaseUrl: "http://127.0.0.1:1",
              sheetsBaseUrl: "http://127.0.0.1:1",
            },
          });
          assert.fail("[F10:saved] Phải dừng ngay trước khi tạo Google Sheet trên Drive khi SQLITE_BUSY!");
        } catch (err) {
          caughtF10Saved = err;
        } finally {
          dbAny.prepare = origPrepare;
        }
        assert.equal(
          isDemoSheetOwnershipReadError(caughtF10Saved),
          true,
          "[F10:saved] Lỗi ném ra phải là DemoSheetOwnershipReadError!"
        );
        assert.ok(caughtF10Saved instanceof DemoSheetOwnershipReadError);
        assert.equal(savedPathAiCalls, 0, "[F10:saved] 0 lần gọi AI!");
        assert.equal(savedPathDriveTouches, 0, "[F10:saved] TUYỆT ĐỐI 0 lần chạm Drive để tạo bảng mặc định!");
        assert.equal(
          countDemoSheetLogsByLevel("SUCCESS"),
          savedSuccessBefore,
          "[F10:saved] TUYỆT ĐỐI không ghi log SUCCESS!"
        );
        assert.ok(
          countDemoSheetLogsByLevel("ERROR") > savedErrorBefore,
          "[F10:saved] Phải ghi log ERROR chứa thông báo lỗi đọc phân thư mục!"
        );

        // Custom templateSheetUrl path inside taskQueue.enqueue:
        const customSuccessBefore = countDemoSheetLogsByLevel("SUCCESS");
        const customErrorBefore = countDemoSheetLogsByLevel("ERROR");
        let customPathDriveTouches = 0;
        const mockCustomTplPage: any = {
          goto: async () => {
            customPathDriveTouches++;
            throw new Error("DRIVE_SHOULD_NOT_BE_TOUCHED_CUSTOM");
          },
          title: async () => "",
          context: () => ({
            request: {
              get: async () => ({
                ok: () => true,
                status: () => 200,
                body: async () => csiTplBuf,
              }),
            },
          }),
        };
        dbAny.prepare = function (sql: string, ...args: any[]) {
          if (ownershipSqlRe.test(sql)) {
            throw new Error("SQLITE_BUSY: F10 custom-template ownership read failure");
          }
          return origPrepare.call(this, sql, ...args);
        };
        let caughtF10Custom: unknown = null;
        try {
          await createAndUploadClassDemoSheetToDrive({
            classId: cidNested,
            templateSheetUrl: "https://docs.google.com/spreadsheets/d/TEST_CUSTOM_TPL_12345678901234/edit",
            driveFolderUrl: "https://drive.google.com/drive/folders/TEST_CLASS_FOLDER_1234567890",
            localClassFolderPath: nestedRoot,
            enableAiPreScore: true,
            _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
            _testAiScorerOverride: async ({ scorableCriteria }) => ({
              criteria: scorableCriteria.map((c) => ({
                rowNumber: c.rowNumber,
                rating: "Tốt" as const,
                evidenceNote: "Should never execute",
              })),
              bgkQuestions: [],
            }),
            _testHarness: {
              page: mockCustomTplPage,
              driveBaseUrl: "http://127.0.0.1:1",
              sheetsBaseUrl: "http://127.0.0.1:1",
            },
          });
          assert.fail("[F10:custom] Đường dẫn mẫu riêng cũng phải dừng trước khi tạo bảng trên Drive!");
        } catch (err) {
          caughtF10Custom = err;
        } finally {
          dbAny.prepare = origPrepare;
        }
        assert.equal(isDemoSheetOwnershipReadError(caughtF10Custom), true);
        assert.equal(customPathDriveTouches, 0, "[F10:custom] 0 lần chạm Drive!");
        assert.equal(countDemoSheetLogsByLevel("SUCCESS"), customSuccessBefore);
        assert.ok(countDemoSheetLogsByLevel("ERROR") > customErrorBefore);

        // Control check: ordinary non-ownership error (not DemoSheetOwnershipReadError) still keeps normal fallback!
        assert.equal(isDemoSheetOwnershipReadError(new Error("HTTP 503 Gemini overloaded")), false);

        // [V3929: Demo-shared-saved & Demo-shared-custom & Demo-students-busy]
        // Fault-inject SQLITE_BUSY on `spck_uploads` (read #2, inside generateDemoSheetAiPreScoresForClass)
        // AND `students` (read #2): MUST retry 3 times, throw DemoSheetOwnershipReadError, make 0 AI calls,
        // 0 Drive create clicks, 0 XLSX uploads, and log ERROR (0 SUCCESS)!
        const sharedUploadsSqlRe = /SELECT \* FROM spck_uploads WHERE classId = \? ORDER BY studentId ASC/i;
        const studentsListSqlRe = /SELECT \* FROM students WHERE classId = \?/i;
        for (const source of ["shared", "students"] as const) {
          for (const kind of ["saved", "custom"] as const) {
            const successBefore = countDemoSheetLogsByLevel("SUCCESS");
            const errorBefore = countDemoSheetLogsByLevel("ERROR");
            let reads = 0;
            let attempts = 0;
            let aiCalls = 0;
            let driveTouches = 0;
            let createClicked = false;
            let uploadAttempted = false;
            const mockDemoPage: any = {
              goto: async () => {
                driveTouches++;
                throw new Error("DRIVE_MUST_NOT_BE_TOUCHED");
              },
              title: async () => cidNested,
              url: () => "",
              evaluate: async () => [],
              context: () => ({
                on() {},
                off() {},
                request: {
                  get: async () => ({
                    ok: () => true,
                    status: () => 200,
                    body: async () => csiTplBuf,
                  }),
                },
              }),
              locator: (selector: string) => ({
                first() {
                  return this;
                },
                isVisible: async () => true,
                click: async () => {
                  if (selector.includes("Google Sheets")) createClicked = true;
                  throw new Error("DRIVE_CREATE_MUST_NOT_RUN");
                },
              }),
              waitForEvent: async () => ({
                setFiles: async () => {
                  uploadAttempted = true;
                  throw new Error("DRIVE_UPLOAD_MUST_NOT_RUN");
                },
              }),
            };
            dbAny.prepare = function (sql: string, ...args: any[]) {
              const matched =
                source === "shared" ? sharedUploadsSqlRe.test(sql) : studentsListSqlRe.test(sql);
              if (matched && ++reads >= 2) {
                attempts++;
                throw Object.assign(
                  new Error(`SQLITE_BUSY: injected read lock on ${source}`),
                  { code: "SQLITE_BUSY" }
                );
              }
              return origPrepare.call(this, sql, ...args);
            };
            let caughtErr: unknown = null;
            try {
              await createAndUploadClassDemoSheetToDrive({
                classId: cidNested,
                ...(kind === "custom"
                  ? {
                      templateSheetUrl:
                        "https://docs.google.com/spreadsheets/d/TEST_CUSTOM_TPL_12345678901234/edit",
                    }
                  : {}),
                driveFolderUrl: "https://drive.google.com/drive/folders/TEST_CLASS_FOLDER_1234567890",
                localClassFolderPath: nestedRoot,
                enableAiPreScore: true,
                _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
                _testAiScorerOverride: async ({ scorableCriteria }) => {
                  aiCalls++;
                  return {
                    criteria: scorableCriteria.map((c) => ({
                      rowNumber: c.rowNumber,
                      rating: "Tốt" as const,
                      evidenceNote: "Should never execute",
                    })),
                    bgkQuestions: [],
                  };
                },
                _testHarness: {
                  page: mockDemoPage,
                  driveBaseUrl: "http://127.0.0.1:1",
                  sheetsBaseUrl: "http://127.0.0.1:1",
                },
              });
              assert.fail(`[Demo-${source}-${kind}] Phải dừng fail-closed khi ${source} gặp SQLITE_BUSY!`);
            } catch (e) {
              caughtErr = e;
            } finally {
              dbAny.prepare = origPrepare;
            }
            assert.equal(
              isDemoSheetOwnershipReadError(caughtErr),
              true,
              `[Demo-${source}-${kind}] Lỗi phải là DemoSheetOwnershipReadError!`
            );
            assert.equal(attempts, 3, `[Demo-${source}-${kind}] Phải thử lại đúng 3 lần trước khi fail-closed!`);
            assert.equal(aiCalls, 0, `[Demo-${source}-${kind}] 0 lần gọi AI!`);
            assert.equal(driveTouches, 0, `[Demo-${source}-${kind}] 0 lần chạm Drive!`);
            assert.equal(createClicked, false, `[Demo-${source}-${kind}] 0 lần tạo Google Sheet!`);
            assert.equal(uploadAttempted, false, `[Demo-${source}-${kind}] 0 lần tải XLSX!`);
            assert.equal(countDemoSheetLogsByLevel("SUCCESS"), successBefore);
            assert.ok(countDemoSheetLogsByLevel("ERROR") > errorBefore);
          }
        }

        // Transient SQLITE_BUSY on spck_uploads attempt #1 -> recovers cleanly on attempt #2!
        let sharedTransientHits = 0;
        let sharedRecoveredP = false;
        dbAny.prepare = function (sql: string, ...args: any[]) {
          if (sharedUploadsSqlRe.test(sql)) {
            sharedTransientHits++;
            if (sharedTransientHits === 1) {
              throw Object.assign(new Error("SQLITE_BUSY: brief shared lock #1"), {
                code: "SQLITE_BUSY",
              });
            }
          }
          return origPrepare.call(this, sql, ...args);
        };
        try {
          await generateDemoSheetAiPreScoresForClass({
            classId: cidNested,
            studentTabs: [stuP],
            templateBuffer: csiTplBuf,
            localClassFolderPath: nestedRoot,
            _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
            _testAiScorerOverride: async ({ promptText, scorableCriteria }) => {
              sharedRecoveredP =
                promptText.includes("MARKER_NESTED_PARENT_P") &&
                !promptText.includes("MARKER_NESTED_CHILD_Q");
              return {
                criteria: scorableCriteria.map((c) => ({
                  rowNumber: c.rowNumber,
                  rating: "Tốt" as const,
                  evidenceNote: "Recovered spck_uploads retry #2",
                })),
                bgkQuestions: [],
              };
            },
          });
        } finally {
          dbAny.prepare = origPrepare;
        }
        assert.ok(sharedTransientHits >= 2, "[V3929] spck_uploads SQLITE_BUSY lần 1 phải phục hồi ở lần 2!");
        assert.equal(sharedRecoveredP, true, "[V3929] Sau phục hồi spck_uploads, P vẫn cô lập tuyệt đối khỏi Q!");

        // [V3929: S13-shared defense-in-depth in buildClassDemoStudentFolderMap]
        const stageRoot = path.join(tempSpckRoot, "S13_DEFENSE");
        const stage12Dir = path.join(stageRoot, "Stage12");
        const stage14Dir = path.join(stageRoot, "Stage14");
        fs.mkdirSync(stage12Dir, { recursive: true });
        fs.mkdirSync(stage14Dir, { recursive: true });

        // Case A: coherent spck_uploads = Stage14 + sessions S12/S13/S14 -> resolves Stage14
        const mapCoherent = buildClassDemoStudentFolderMap({
          studentTabs: [{ studentId: "STU_E", fullName: "Vũ Thị Em" }],
          allClassStudents: [{ studentId: "STU_E", fullName: "Vũ Thị Em", isActive: 1 }],
          dbRecords: [{ studentId: "STU_E", localFolderPath: stage14Dir, isConfirmedByTeacher: 1 }],
          sessionFolderBindings: [
            { studentId: "STU_E", sessionNumber: 12, localFolderPath: stage12Dir, isConfirmedByTeacher: 1 },
            { studentId: "STU_E", sessionNumber: 13, localFolderPath: stage12Dir, isConfirmedByTeacher: 1 },
            { studentId: "STU_E", sessionNumber: 14, localFolderPath: stage14Dir, isConfirmedByTeacher: 1 },
          ],
          localClassFolderPath: stageRoot,
        });
        assert.equal(mapCoherent.get("STU_E"), stage14Dir, "[V3929:S13] spck_uploads chuẩn phải trả Stage14!");

        // Case B: spck_uploads empty/unconfirmed while S14 confirmed & uncontested -> defense-in-depth returns Stage14
        const mapFallbackS14 = buildClassDemoStudentFolderMap({
          studentTabs: [{ studentId: "STU_E", fullName: "Vũ Thị Em" }],
          allClassStudents: [{ studentId: "STU_E", fullName: "Vũ Thị Em", isActive: 1 }],
          dbRecords: [{ studentId: "STU_E", localFolderPath: "", isConfirmedByTeacher: 0 }],
          sessionFolderBindings: [
            { studentId: "STU_E", sessionNumber: 12, localFolderPath: stage12Dir, isConfirmedByTeacher: 1 },
            { studentId: "STU_E", sessionNumber: 14, localFolderPath: stage14Dir, isConfirmedByTeacher: 1 },
          ],
          localClassFolderPath: stageRoot,
        });
        assert.equal(
          mapFallbackS14.get("STU_E"),
          stage14Dir,
          "[V3929:S13] Khi spck_uploads rỗng nhưng B14 đã xác nhận độc quyền -> trả Stage14!"
        );

        // Case C: S14 folder contested by 2 distinct students -> STILL fails closed (null)!
        const mapContestedS14 = buildClassDemoStudentFolderMap({
          studentTabs: [
            { studentId: "STU_E", fullName: "Vũ Thị Em" },
            { studentId: "STU_F", fullName: "Phạm Thị F" },
          ],
          allClassStudents: [
            { studentId: "STU_E", fullName: "Vũ Thị Em", isActive: 1 },
            { studentId: "STU_F", fullName: "Phạm Thị F", isActive: 1 },
          ],
          dbRecords: [],
          sessionFolderBindings: [
            { studentId: "STU_E", sessionNumber: 14, localFolderPath: stage14Dir, isConfirmedByTeacher: 1 },
            { studentId: "STU_F", sessionNumber: 14, localFolderPath: stage14Dir, isConfirmedByTeacher: 1 },
          ],
          localClassFolderPath: stageRoot,
        });
        assert.equal(mapContestedS14.get("STU_E"), null, "[V3929:S13] Thư mục B14 bị tranh chấp vẫn phải fail-closed!");
        assert.equal(mapContestedS14.get("STU_F"), null);

        // =========================================================================
        // [V3930: P1-4A, P1-4B (Mid-Run Ownership Drift) & P2-3 (Tab-Build Retry)]
        // =========================================================================
        const cidP14 = "VT-C4K-CSI97";
        const p14Root = path.join(tempSpckRoot, "CSI96_P14_DRIFT");
        const dirB = path.join(p14Root, "FolderB");
        const dirA = path.join(p14Root, "FolderA");
        fs.mkdirSync(dirB, { recursive: true });
        fs.mkdirSync(dirA, { recursive: true });
        const fileB = path.join(dirB, "code_b.py");
        const fileA = path.join(dirA, "code_a.py");
        const stuB = { studentId: "STU_P14_B", fullName: "Trần Quốc Bảo", tabName: "Trần Quốc Bảo" };
        const stuA = { studentId: "STU_P14_A", fullName: "Nguyễn Hải Anh", tabName: "Nguyễn Hải Anh" };
        const stuC = { studentId: "STU_P14_C", fullName: "Lê Minh Châu", tabName: "Lê Minh Châu" };
        for (const s of [stuB, stuA, stuC]) {
          studentRepo.upsert({ classId: cidP14, studentId: s.studentId, fullName: s.fullName, isActive: 1 });
        }
        const resetP14Fixture = async () => {
          fs.writeFileSync(fileB, "# MARKER_P14_B_CODE\ndef run_b():\n    return 'B_OK'\n", "utf8");
          fs.writeFileSync(fileA, "# MARKER_P14_A_CODE\ndef run_a():\n    return 'A_OK'\n", "utf8");
          getDb().prepare("DELETE FROM spck_session_submissions WHERE classId = ?").run(cidP14);
          getDb().prepare("DELETE FROM spck_uploads WHERE classId = ?").run(cidP14);
          const saveB = await saveSpckDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidP14,
              studentId: stuB.studentId,
              sessionNumber: 14,
              localFolderPath: dirB,
              attachments: [fileB],
              isConfirmedByTeacher: true,
              projectTitle: "Dự án B",
            })
          );
          assert.equal(saveB.status, 200);
          const saveA = await saveSpckDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidP14,
              studentId: stuA.studentId,
              sessionNumber: 14,
              localFolderPath: dirA,
              attachments: [fileA],
              isConfirmedByTeacher: true,
              projectTitle: "Dự án A",
            })
          );
          assert.equal(saveA.status, 200);
        };
        const reassignAToCAndSwapCode = async () => {
          const curA = spckSessionRepo.findOne(cidP14, stuA.studentId, 14)!;
          const resReassign = await saveSpckDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidP14,
              studentId: stuC.studentId,
              sessionNumber: 14,
              localFolderPath: dirA,
              attachments: [fileA],
              isConfirmedByTeacher: true,
              reassignFolder: true,
              reassignFromStudentId: stuA.studentId,
              reassignFromExpectedVersion: curA.draftVersion,
              projectTitle: "Dự án C",
            })
          );
          assert.equal(resReassign.status, 200, "[P1-4] Chuyển giao FolderA từ A sang C phải thành công (200)!");
          fs.writeFileSync(fileA, "# MARKER_P14_SECRET_C_CODE\ndef run_c():\n    return 'C_SECRET'\n", "utf8");
        };

        // [P1-4A] Reassign A -> C while B is being graded by AI -> C's code NEVER reaches AI for A,
        // A is skipped as OWNERSHIP_DRIFT, and createAndUploadClassDemoSheetToDrive aborts BEFORE Drive!
        await resetP14Fixture();
        const p14APrompts: Array<{ token: string; promptText: string }> = [];
        const p14ARes = await generateDemoSheetAiPreScoresForClass({
          classId: cidP14,
          studentTabs: [stuB, stuA],
          templateBuffer: csiTplBuf,
          localClassFolderPath: p14Root,
          _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
          _testAiScorerOverride: async ({ anonymousToken, promptText, scorableCriteria }) => {
            p14APrompts.push({ token: anonymousToken, promptText });
            if (anonymousToken === "STUDENT_01") {
              await reassignAToCAndSwapCode();
            }
            return {
              criteria: scorableCriteria.map((c) => ({
                rowNumber: c.rowNumber,
                rating: "Tốt" as const,
                evidenceNote: "Mock P1-4A",
              })),
              bgkQuestions: ["Hỏi: Luồng chạy? -> Đáp án: OK."],
            };
          },
        });
        assert.equal(p14APrompts.length, 1, "[P1-4A] Chỉ B được gọi AI; A bị chặn TRƯỚC khi đọc ổ đĩa & gọi AI!");
        assert.equal(
          p14APrompts.some((p) => p.promptText.includes("MARKER_P14_SECRET_C_CODE")),
          false,
          "[P1-4A] TUYỆT ĐỐI không gửi mã nguồn của C vào AI dưới tên học viên A!"
        );
        assert.equal(p14ARes.preScoredCount, 1);
        assert.equal(p14ARes.skippedCount, 1);
        assert.equal(p14ARes.skipReasons.ownershipDriftCount, 1);
        assert.deepEqual(p14ARes.ownershipDriftStudentIds, [stuA.studentId]);
        assert.equal(p14ARes.byTabName[stuA.tabName]?.skippedReason, "OWNERSHIP_DRIFT");

        // End-to-end export abort on P1-4A (0 Drive creates / 0 XLSX uploads / DemoSheetOwnershipDriftError)
        await resetP14Fixture();
        let p14ExportDriveTouches = 0;
        let p14ExportCreateClicked = false;
        let p14ExportUploadAttempted = false;
        const p14ExportPrompts: string[] = [];
        const p14ExportSuccessBefore = Number(
          (
            getDb()
              .prepare(
                `SELECT COUNT(*) AS cnt FROM job_logs WHERE jobType = 'SPCK_DEMO_SHEET' AND classId = ? AND level = 'SUCCESS'`
              )
              .get(cidP14) as { cnt: number }
          )?.cnt || 0
        );
        const p14ExportErrorBefore = Number(
          (
            getDb()
              .prepare(
                `SELECT COUNT(*) AS cnt FROM job_logs WHERE jobType = 'SPCK_DEMO_SHEET' AND classId = ? AND level = 'ERROR'`
              )
              .get(cidP14) as { cnt: number }
          )?.cnt || 0
        );
        let p14ExportErr: unknown = null;
        try {
          await createAndUploadClassDemoSheetToDrive({
            classId: cidP14,
            driveFolderUrl: "https://drive.google.com/drive/folders/TEST_CLASS_FOLDER_1234567890",
            localClassFolderPath: p14Root,
            enableAiPreScore: true,
            _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
            _testAiScorerOverride: async ({ promptText, scorableCriteria }) => {
              p14ExportPrompts.push(promptText);
              if (promptText.includes("MARKER_P14_B_CODE")) {
                await reassignAToCAndSwapCode();
              }
              return {
                criteria: scorableCriteria.map((c) => ({
                  rowNumber: c.rowNumber,
                  rating: "Tốt" as const,
                  evidenceNote: "Mock P1-4A export",
                })),
                bgkQuestions: [],
              };
            },
            _testHarness: {
              page: {
                goto: async () => {
                  p14ExportDriveTouches++;
                  throw new Error("DRIVE_MUST_NOT_RUN_ON_DRIFT");
                },
                title: async () => cidP14,
                url: () => "",
                evaluate: async () => [],
                context: () => ({
                  on() {},
                  off() {},
                  request: { get: async () => ({ ok: () => true, status: () => 200, body: async () => csiTplBuf }) },
                }),
                locator: (selector: string) => ({
                  first() {
                    return this;
                  },
                  isVisible: async () => true,
                  click: async () => {
                    if (selector.includes("Google Sheets")) p14ExportCreateClicked = true;
                    throw new Error("CREATE_MUST_NOT_RUN_ON_DRIFT");
                  },
                }),
                waitForEvent: async () => ({
                  setFiles: async () => {
                    p14ExportUploadAttempted = true;
                    throw new Error("UPLOAD_MUST_NOT_RUN_ON_DRIFT");
                  },
                }),
              } as any,
              driveBaseUrl: "http://127.0.0.1:1",
              sheetsBaseUrl: "http://127.0.0.1:1",
            },
          });
          assert.fail("[P1-4A:export] Phải dừng xuất Google Sheet khi phát hiện Ownership Drift!");
        } catch (e) {
          p14ExportErr = e;
        }
        assert.equal(isDemoSheetOwnershipDriftError(p14ExportErr), true, "[P1-4A:export] Phải ném DemoSheetOwnershipDriftError!");
        assert.ok(p14ExportErr instanceof DemoSheetOwnershipDriftError);
        assert.equal(
          p14ExportPrompts.some((p) => p.includes("MARKER_P14_SECRET_C_CODE")),
          false,
          "[P1-4A:export] 0 dòng mã của C xuất hiện trong mọi lời gọi AI!"
        );
        assert.equal(p14ExportDriveTouches, 0, "[P1-4A:export] 0 lần chạm Drive!");
        assert.equal(p14ExportCreateClicked, false);
        assert.equal(p14ExportUploadAttempted, false);
        assert.equal(
          Number(
            (
              getDb()
                .prepare(
                  `SELECT COUNT(*) AS cnt FROM job_logs WHERE jobType = 'SPCK_DEMO_SHEET' AND classId = ? AND level = 'SUCCESS'`
                )
                .get(cidP14) as { cnt: number }
            )?.cnt || 0
          ),
          p14ExportSuccessBefore
        );
        assert.ok(
          Number(
            (
              getDb()
                .prepare(
                  `SELECT COUNT(*) AS cnt FROM job_logs WHERE jobType = 'SPCK_DEMO_SHEET' AND classId = ? AND level = 'ERROR'`
                )
                .get(cidP14) as { cnt: number }
            )?.cnt || 0
          ) > p14ExportErrorBefore
        );

        // [P1-4B] Drift occurs WHILE A's OWN AI call is in flight (Pass 1 AND Pass 2 recovery):
        // (1) Pass 1 in-flight drift -> AI result MUST be discarded (preScoredCount === 0, OWNERSHIP_DRIFT)!
        await resetP14Fixture();
        const p14BPass1 = await generateDemoSheetAiPreScoresForClass({
          classId: cidP14,
          studentTabs: [stuA],
          templateBuffer: csiTplBuf,
          localClassFolderPath: p14Root,
          _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
          _testAiScorerOverride: async ({ scorableCriteria }) => {
            await reassignAToCAndSwapCode();
            return {
              criteria: scorableCriteria.map((c) => ({
                rowNumber: c.rowNumber,
                rating: "Chưa đạt" as const,
                evidenceNote: "Stale Pass 1 result that MUST be discarded",
              })),
              bgkQuestions: ["Stale Q"],
            };
          },
        });
        assert.equal(p14BPass1.preScoredCount, 0, "[P1-4B:Pass1] Kết quả AI cũ khi drift giữa chừng PHẢI bị hủy!");
        assert.equal(p14BPass1.skippedCount, 1);
        assert.deepEqual(p14BPass1.ownershipDriftStudentIds, [stuA.studentId]);
        assert.equal(p14BPass1.byTabName[stuA.tabName]?.skippedReason, "OWNERSHIP_DRIFT");
        assert.equal(
          Object.values(p14BPass1.byTabName[stuA.tabName]?.criteriaByRow || {}).some((c) => c.isAiScored),
          false,
          "[P1-4B:Pass1] Không được ghi bất kỳ tiêu chí AI cũ nào vào byTabName[A]!"
        );

        // (2) Pass 2 recovery in-flight drift -> Pass 1 hits 503 (queued for Pass 2), drift happens DURING Pass 2 AI call
        //     -> Pass 2 result MUST be discarded (preScoredCount === 0, recoveredInSecondPassCount === 0, OWNERSHIP_DRIFT)!
        await resetP14Fixture();
        let p14Pass2Calls = 0;
        const p14BPass2 = await generateDemoSheetAiPreScoresForClass({
          classId: cidP14,
          studentTabs: [stuA],
          templateBuffer: csiTplBuf,
          localClassFolderPath: p14Root,
          _testRetryOptions: {
            maxRetries: 0,
            recoveryMaxRetries: 0,
            interStudentDelayMs: 0,
            recoveryCooldownMs: 0,
            enableRecoveryPass: true,
          },
          _testAiScorerOverride: async ({ scorableCriteria }) => {
            p14Pass2Calls++;
            if (p14Pass2Calls === 1) {
              throw new Error("[503 ] experiencing high demand");
            }
            await reassignAToCAndSwapCode();
            return {
              criteria: scorableCriteria.map((c) => ({
                rowNumber: c.rowNumber,
                rating: "Chưa đạt" as const,
                evidenceNote: "Stale Pass 2 result that MUST be discarded",
              })),
              bgkQuestions: ["Stale Pass 2 Q"],
            };
          },
        });
        assert.equal(p14Pass2Calls, 2);
        assert.equal(p14BPass2.preScoredCount, 0, "[P1-4B:Pass2] Kết quả Pass 2 cũ khi drift giữa chừng PHẢI bị hủy!");
        assert.equal(p14BPass2.recoveredInSecondPassCount, 0);
        assert.equal(p14BPass2.skippedCount, 1);
        assert.deepEqual(p14BPass2.ownershipDriftStudentIds, [stuA.studentId]);
        assert.equal(p14BPass2.byTabName[stuA.tabName]?.skippedReason, "OWNERSHIP_DRIFT");

        // (3) Pass 2 pre-invoke drift -> Pass 1 hits 503 for A, B's Pass 1 triggers A -> C reassignment,
        //     Pass 2 MUST skip A with 0 Pass-2 AI calls and record OWNERSHIP_DRIFT!
        await resetP14Fixture();
        let p14Pass2PreInvokeCallsForA = 0;
        const p14BPass2Pre = await generateDemoSheetAiPreScoresForClass({
          classId: cidP14,
          studentTabs: [stuA, stuB],
          templateBuffer: csiTplBuf,
          localClassFolderPath: p14Root,
          _testRetryOptions: {
            maxRetries: 0,
            recoveryMaxRetries: 0,
            interStudentDelayMs: 0,
            recoveryCooldownMs: 0,
            enableRecoveryPass: true,
          },
          _testAiScorerOverride: async ({ anonymousToken, scorableCriteria }) => {
            if (anonymousToken === "STUDENT_01") {
              p14Pass2PreInvokeCallsForA++;
              throw new Error("[503 ] experiencing high demand");
            }
            await reassignAToCAndSwapCode();
            return {
              criteria: scorableCriteria.map((c) => ({
                rowNumber: c.rowNumber,
                rating: "Tốt" as const,
                evidenceNote: "B ok",
              })),
              bgkQuestions: [],
            };
          },
        });
        assert.equal(p14Pass2PreInvokeCallsForA, 1, "[P1-4B:Pass2Pre] Pass 2 không được gọi lại AI cho A sau khi drift!");
        assert.equal(p14BPass2Pre.preScoredCount, 1);
        assert.equal(p14BPass2Pre.recoveredInSecondPassCount, 0);
        assert.deepEqual(p14BPass2Pre.ownershipDriftStudentIds, [stuA.studentId]);

        // [P2-3] `buildStudentTabsForClassWithRetry` retries transient SQLITE_BUSY (succeeds on #2)
        // and fails closed after 3 consecutive SQLITE_BUSY with DemoSheetOwnershipReadError (0 Drive/AI)!
        await resetP14Fixture();
        let tabStudentHits = 0;
        dbAny.prepare = function (sql: string, ...args: any[]) {
          if (studentsListSqlRe.test(sql)) {
            tabStudentHits++;
            if (tabStudentHits === 1) {
              throw Object.assign(new Error("SQLITE_BUSY: transient tab build lock #1"), {
                code: "SQLITE_BUSY",
              });
            }
          }
          return origPrepare.call(this, sql, ...args);
        };
        let recoveredTabs: Array<{ studentId: string; fullName: string; tabName: string }> = [];
        try {
          recoveredTabs = await buildStudentTabsForClassWithRetry(cidP14, {
            retryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
          });
        } finally {
          dbAny.prepare = origPrepare;
        }
        assert.equal(tabStudentHits, 2, "[P2-3] SQLITE_BUSY lần 1 khi dựng tab học viên phải tự phục hồi ở lần 2!");
        assert.equal(recoveredTabs.length, 3, "[P2-3] Phải trả đủ 3 tab học viên sau khi phục hồi!");

        // 3 consecutive SQLITE_BUSY during createAndUploadClassDemoSheetToDrive tab build -> fails closed!
        let tabBusy3Hits = 0;
        let tabBusy3AiCalls = 0;
        let tabBusy3DriveTouches = 0;
        let tabBusy3Err: unknown = null;
        dbAny.prepare = function (sql: string, ...args: any[]) {
          if (studentsListSqlRe.test(sql)) {
            tabBusy3Hits++;
            throw Object.assign(new Error("SQLITE_BUSY: persistent tab build lock"), {
              code: "SQLITE_BUSY",
            });
          }
          return origPrepare.call(this, sql, ...args);
        };
        try {
          await createAndUploadClassDemoSheetToDrive({
            classId: cidP14,
            driveFolderUrl: "https://drive.google.com/drive/folders/TEST_CLASS_FOLDER_1234567890",
            localClassFolderPath: p14Root,
            enableAiPreScore: true,
            _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
            _testAiScorerOverride: async ({ scorableCriteria }) => {
              tabBusy3AiCalls++;
              return {
                criteria: scorableCriteria.map((c) => ({
                  rowNumber: c.rowNumber,
                  rating: "Tốt" as const,
                  evidenceNote: "Never",
                })),
                bgkQuestions: [],
              };
            },
            _testHarness: {
              page: {
                goto: async () => {
                  tabBusy3DriveTouches++;
                  throw new Error("DRIVE_MUST_NOT_RUN");
                },
                context: () => ({ on() {}, off() {}, request: { get: async () => ({ ok: () => true, body: async () => csiTplBuf }) } }),
              } as any,
              driveBaseUrl: "http://127.0.0.1:1",
              sheetsBaseUrl: "http://127.0.0.1:1",
            },
          });
          assert.fail("[P2-3:3x] 3 lần SQLITE_BUSY liên tiếp khi dựng tab phải fail-closed!");
        } catch (e) {
          tabBusy3Err = e;
        } finally {
          dbAny.prepare = origPrepare;
        }
        assert.equal(tabBusy3Hits, 3, "[P2-3:3x] Phải thử lại giới hạn đúng 3 lần khi dựng tab!");
        assert.equal(isDemoSheetOwnershipReadError(tabBusy3Err), true, "[P2-3:3x] Phải ném DemoSheetOwnershipReadError!");
        assert.equal(tabBusy3AiCalls, 0);
        assert.equal(tabBusy3DriveTouches, 0);

        // [F03-V3931] Ownership drift occurring AFTER AI pre-scoring completes — while navigating/opening
        // Google Drive (`page.goto`) for BOTH saved and custom templates — MUST abort BEFORE calling
        // `createNativeGoogleSheetViaDriveAndImport` (`createRequests === 0`) AND BEFORE falling back
        // to `createNativeGoogleSheetViaSaveAsFallback` (`uploadRequests === 0`), throwing
        // `DemoSheetOwnershipDriftError` and logging 0 `SUCCESS` entries!
        for (const useCustom of [false, true]) {
          await resetP14Fixture();
          let mockPageUrl = "";
          let changed = false;
          let aiCalls = 0;
          let createRequests = 0;
          let uploadRequests = 0;
          let observedError: unknown = null;
          const f03SuccessBefore = Number(
            (
              getDb()
                .prepare(
                  `SELECT COUNT(*) AS cnt FROM job_logs WHERE jobType = 'SPCK_DEMO_SHEET' AND classId = ? AND level = 'SUCCESS'`
                )
                .get(cidP14) as { cnt: number }
            )?.cnt || 0
          );
          const f03MockPage = {
            goto: async (nextUrl: string) => {
              mockPageUrl = nextUrl;
              if (!changed) {
                changed = true;
                await reassignAToCAndSwapCode();
              }
            },
            title: async () => cidP14,
            url: () => mockPageUrl,
            evaluate: async () => [],
            waitForTimeout: async () => {},
            keyboard: { press: async () => {} },
            context: () => ({
              on() {},
              off() {},
              request: {
                get: async () => ({
                  ok: () => true,
                  status: () => 200,
                  body: async () => csiTplBuf,
                }),
              },
            }),
            locator: (selector: string) => ({
              first() {
                return this;
              },
              filter() {
                return this;
              },
              isVisible: async () => true,
              click: async () => {
                if (selector.includes("Google Sheets")) {
                  createRequests++;
                  throw new Error("Simulated create intercepted");
                }
              },
            }),
            waitForEvent: async () => ({
              setFiles: async () => {
                uploadRequests++;
                throw new Error("Simulated upload intercepted");
              },
            }),
          };
          try {
            await createAndUploadClassDemoSheetToDrive({
              classId: cidP14,
              driveFolderUrl: "https://drive.google.com/drive/folders/TEST_CLASS_FOLDER_1234567890",
              ...(useCustom
                ? {
                    templateSheetUrl:
                      "https://docs.google.com/spreadsheets/d/TEST_CUSTOM_TPL_12345678901234/edit",
                  }
                : {}),
              localClassFolderPath: p14Root,
              enableAiPreScore: true,
              _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
              _testAiScorerOverride: async ({ scorableCriteria }) => {
                aiCalls++;
                return {
                  criteria: scorableCriteria.map((c) => ({
                    rowNumber: c.rowNumber,
                    rating: "Tốt" as const,
                    evidenceNote: "Synthetic F03 test",
                  })),
                  bgkQuestions: [],
                };
              },
              _testHarness: {
                page: f03MockPage as any,
                driveBaseUrl: "http://127.0.0.1:1",
                sheetsBaseUrl: "http://127.0.0.1:1",
              },
            });
            assert.fail(`[F03:${useCustom ? "custom" : "saved"}] Phải dừng xuất khi drift xảy ra trong lúc mở Drive!`);
          } catch (err) {
            observedError = err;
          }
          assert.equal(changed, true, `[F03:${useCustom ? "custom" : "saved"}] Drift phải xảy ra trong page.goto!`);
          assert.equal(
            spckSessionRepo.findOne(cidP14, stuC.studentId, 14)?.localFolderPath,
            dirA,
            `[F03:${useCustom ? "custom" : "saved"}] C phải trở thành chủ sở hữu dirA!`
          );
          assert.ok(aiCalls >= 2, `[F03:${useCustom ? "custom" : "saved"}] AI phải chạy xong trước khi mở Drive (aiCalls=${aiCalls})`);
          assert.equal(createRequests, 0, `[F03:${useCustom ? "custom" : "saved"}] 0 lần click tạo Google Sheets sau khi drift!`);
          assert.equal(uploadRequests, 0, `[F03:${useCustom ? "custom" : "saved"}] 0 lần upload XLSX dự phòng sau khi drift!`);
          assert.equal(
            isDemoSheetOwnershipDriftError(observedError),
            true,
            `[F03:${useCustom ? "custom" : "saved"}] Phải ném DemoSheetOwnershipDriftError!`
          );
          assert.equal(
            Number(
              (
                getDb()
                  .prepare(
                    `SELECT COUNT(*) AS cnt FROM job_logs WHERE jobType = 'SPCK_DEMO_SHEET' AND classId = ? AND level = 'SUCCESS'`
                  )
                  .get(cidP14) as { cnt: number }
              )?.cnt || 0
            ),
            f03SuccessBefore,
            `[F03:${useCustom ? "custom" : "saved"}] 0 bản ghi SUCCESS mới khi abort vì drift!`
          );
        }

        // [F03-PRIMARY-FALLBACK] Drift occurs AFTER primary `createNativeGoogleSheetViaDriveAndImport`
        // throws a normal UI error (before fallback `SaveAsFallback` runs) -> MUST abort with
        // DemoSheetOwnershipDriftError and 0 XLSX uploads!
        {
          await resetP14Fixture();
          let mockPageUrl = "";
          let driftedDuringPrimaryFail = false;
          let fallbackUploadRequests = 0;
          let fallbackDriftErr: unknown = null;
          const f03FallbackPage = {
            goto: async (nextUrl: string) => {
              mockPageUrl = nextUrl;
            },
            title: async () => cidP14,
            url: () => mockPageUrl,
            evaluate: async () => [],
            waitForTimeout: async () => {},
            keyboard: { press: async () => {} },
            context: () => ({
              on() {},
              off() {},
              request: {
                get: async () => ({
                  ok: () => true,
                  status: () => 200,
                  body: async () => csiTplBuf,
                }),
              },
            }),
            locator: (selector: string) => ({
              first() {
                return this;
              },
              filter() {
                return this;
              },
              isVisible: async () => true,
              click: async () => {
                if (selector.includes("Google Sheets")) {
                  if (!driftedDuringPrimaryFail) {
                    driftedDuringPrimaryFail = true;
                    await reassignAToCAndSwapCode();
                  }
                  throw new Error("Simulated primary UI failure");
                }
              },
            }),
            waitForEvent: async () => ({
              setFiles: async () => {
                fallbackUploadRequests++;
                throw new Error("UPLOAD_FALLBACK_MUST_NOT_RUN");
              },
            }),
          };
          try {
            await createAndUploadClassDemoSheetToDrive({
              classId: cidP14,
              driveFolderUrl: "https://drive.google.com/drive/folders/TEST_CLASS_FOLDER_1234567890",
              localClassFolderPath: p14Root,
              enableAiPreScore: true,
              _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
              _testAiScorerOverride: async ({ scorableCriteria }) => ({
                criteria: scorableCriteria.map((c) => ({
                  rowNumber: c.rowNumber,
                  rating: "Tốt" as const,
                  evidenceNote: "Synthetic F03 fallback test",
                })),
                bgkQuestions: [],
              }),
              _testHarness: {
                page: f03FallbackPage as any,
                driveBaseUrl: "http://127.0.0.1:1",
                sheetsBaseUrl: "http://127.0.0.1:1",
              },
            });
            assert.fail("[F03:fallback] Phải chặn SaveAsFallback khi drift xảy ra trong luồng chính!");
          } catch (err) {
            fallbackDriftErr = err;
          }
          assert.equal(driftedDuringPrimaryFail, true);
          assert.equal(fallbackUploadRequests, 0, "[F03:fallback] 0 lần upload XLSX ở nhánh dự phòng khi đã drift!");
          assert.equal(
            isDemoSheetOwnershipDriftError(fallbackDriftErr),
            true,
            "[F03:fallback] Phải ném trực tiếp DemoSheetOwnershipDriftError!"
          );
        }

        // [A06-V3932] Drift right before Google Picker file assignment (`picker`), during post-verify
        // Drive listing before cleanup (`cleanup`), during Read-after-Write verify (`verify`), AND
        // mid-cleanup before trashing a second pre-existing old sheet (`perTrash`), vs clean `control`:
        {
          const { getDemoSheetTitleForClass } = await import("../src/lib/playwright/spck-demo-sheet");
          const { default: AdmZip } = await import("adm-zip");
          const a06Title = getDemoSheetTitleForClass(cidP14);
          const oldId1 = "old_sheet_123456789012345";
          const oldId2 = "old_sheet_223456789012345";
          const newId = "new_sheet_123456789012345";

          for (const mode of ["picker", "cleanup", "verify", "perTrash", "control"] as const) {
            await resetP14Fixture();
            let currentUrl = "";
            let opened: ((p: any) => void) | null = null;
            let sheetTitleVal = "";
            let tabs: string[] = [];
            let aiCalls = 0;
            let drifted = false;
            let loaded = false;
            let listAfterReload = 0;
            let clickedId = "";
            const trashedIds: string[] = [];
            let staleUploads = 0;
            let imported = false;

            const triggerDrift = async () => {
              if (!drifted) {
                await reassignAToCAndSwapCode();
                drifted = true;
              }
            };

            const loc = (sel: string): any => ({
              first() {
                return this;
              },
              last() {
                return this;
              },
              filter() {
                return this;
              },
              waitFor: async () => {},
              count: async () => 1,
              evaluate: async () => "",
              isVisible: async () => true,
              locator: (s: string) => loc(s),
              fill: async (s: string) => {
                sheetTitleVal = s;
              },
              inputValue: async () => sheetTitleVal,
              press: async () => {},
              selectOption: async () => {},
              click: async () => {
                if (sel.includes("Google Sheets") && opened) opened(mockSheetPage);
                if (sel.includes('role="tab"') && mode === "picker") await triggerDrift();
                if (sel.includes("import-data")) imported = true;
                if (sel.includes("data-target")) {
                  if (sel.includes(oldId2)) clickedId = oldId2;
                  else if (sel.includes(oldId1)) clickedId = oldId1;
                  else clickedId = newId;
                }
                if (sel.startsWith('[role="menuitem"]') && sel.includes("Move to trash")) {
                  trashedIds.push(clickedId);
                  if (mode === "perTrash" && clickedId === oldId1) {
                    await triggerDrift();
                  }
                }
              },
              setInputFiles: async ([payload]: any[]) => {
                if (drifted) staleUploads++;
                const xml = new AdmZip(payload.buffer)
                  .getEntry("xl/workbook.xml")!
                  .getData()
                  .toString("utf8");
                tabs = Array.from(xml.matchAll(/<sheet\b[^>]*?\bname="([^"]+)"/gi)).map((m) =>
                  m[1].trim()
                );
              },
            });

            const mockSheetPage = {
              locator: loc,
              url: () => `http://127.0.0.1:1/spreadsheets/d/${newId}/edit`,
              frames: () => [],
              close: async () => {},
              waitForTimeout: async () => {},
              waitForLoadState: async () => {},
              evaluate: async (fn: any) =>
                String(fn).includes("hasXlsxBadge") ? { tabs, hasXlsxBadge: false } : "settled",
            };

            const mockDrivePage = {
              goto: async (u: string) => {
                currentUrl = u;
              },
              title: async () => cidP14,
              url: () => currentUrl,
              locator: loc,
              context: () => ({
                on: (_evt: string, fn: any) => {
                  opened = fn;
                },
                off: () => {},
              }),
              waitForTimeout: async () => {},
              reload: async () => {
                loaded = true;
              },
              evaluate: async (fn: any) => {
                if (typeof fn === "string") return;
                if (loaded) {
                  listAfterReload++;
                  if (
                    (mode === "cleanup" && listAfterReload === 2) ||
                    (mode === "verify" && listAfterReload === 1)
                  ) {
                    await triggerDrift();
                  }
                }
                const baseIds =
                  mode === "perTrash"
                    ? [oldId1, oldId2, ...(loaded ? [newId] : [])]
                    : [oldId1, ...(loaded ? [newId] : [])];
                return baseIds
                  .filter((id) => !trashedIds.includes(id))
                  .map((id) => ({
                    id,
                    name: a06Title,
                    isGoogleSheet: true,
                    isFolder: false,
                    isExcelFile: false,
                  }));
              },
            };

            const countSuccessLogs = () =>
              Number(
                (
                  getDb()
                    .prepare(
                      `SELECT COUNT(*) AS cnt FROM job_logs WHERE jobType = 'SPCK_DEMO_SHEET' AND classId = ? AND level = 'SUCCESS'`
                    )
                    .get(cidP14) as { cnt: number }
                )?.cnt || 0
              );
            const successBefore = countSuccessLogs();
            let errCaught: unknown = null;
            let resultObj: any = null;
            try {
              resultObj = await createAndUploadClassDemoSheetToDrive({
                classId: cidP14,
                driveFolderUrl: "https://drive.google.com/drive/folders/TEST_CLASS_FOLDER_1234567890",
                localClassFolderPath: p14Root,
                enableAiPreScore: true,
                _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
                _testAiScorerOverride: async ({ scorableCriteria }) => {
                  aiCalls++;
                  return {
                    criteria: scorableCriteria.map((c) => ({
                      rowNumber: c.rowNumber,
                      rating: "Tốt" as const,
                      evidenceNote: "A06 synthetic",
                    })),
                    bgkQuestions: [],
                  };
                },
                _testHarness: {
                  page: mockDrivePage as any,
                  driveBaseUrl: "http://127.0.0.1:1",
                  sheetsBaseUrl: "http://127.0.0.1:1",
                },
              });
            } catch (err) {
              errCaught = err;
            }
            const addedSuccess = countSuccessLogs() - successBefore;
            assert.ok(aiCalls >= 2, `[A06:${mode}] AI phải chạy đủ trước Drive`);
            if (mode === "control") {
              assert.equal(errCaught, null, "[A06:control] Không drift phải thành công!");
              assert.equal(resultObj?.aiPreScoredCount, 2);
              assert.equal(imported, true);
              assert.equal(addedSuccess, 1);
              assert.ok(trashedIds.includes(oldId1), "[A06:control] Phải dọn bảng cũ sau xác minh!");
              assert.equal(trashedIds.includes(newId), false, "[A06:control] Không được xóa bảng mới!");
            } else if (mode === "picker") {
              assert.equal(isDemoSheetOwnershipDriftError(errCaught), true, "[A06:picker] Phải ném DemoSheetOwnershipDriftError!");
              assert.equal(staleUploads, 0, "[A06:picker] 0 lần gán tệp Excel cũ vào Google Picker sau drift!");
              assert.equal(imported, false, "[A06:picker] Không được xác nhận Import!");
              assert.equal(addedSuccess, 0, "[A06:picker] 0 log SUCCESS!");
              assert.equal(trashedIds.includes(oldId1), false, "[A06:picker] Không được xóa bảng cũ!");
              assert.ok(trashedIds.includes(newId), "[A06:picker] Phải dọn bảng tạm mới vừa tạo!");
            } else if (mode === "cleanup" || mode === "verify") {
              assert.equal(isDemoSheetOwnershipDriftError(errCaught), true, `[A06:${mode}] Phải ném DemoSheetOwnershipDriftError!`);
              assert.equal(addedSuccess, 0, `[A06:${mode}] 0 log SUCCESS!`);
              assert.equal(trashedIds.includes(oldId1), false, `[A06:${mode}] 0 lệnh xóa bảng cũ old_sheet_*!`);
              assert.ok(trashedIds.includes(newId), `[A06:${mode}] Phải dọn bảng mới chứa dữ liệu cũ!`);
            } else if (mode === "perTrash") {
              assert.equal(isDemoSheetOwnershipDriftError(errCaught), true, "[A06:perTrash] Phải ném DemoSheetOwnershipDriftError!");
              assert.equal(addedSuccess, 0, "[A06:perTrash] 0 log SUCCESS!");
              assert.equal(trashedIds.includes(oldId2), false, "[A06:perTrash] Phải chặn trước lệnh xóa bảng cũ thứ 2!");
              assert.ok(trashedIds.includes(newId), "[A06:perTrash] Phải dọn bảng mới tạo khi hủy!");
            }
          }
        }
        await resetP14Fixture();
      }
    }
    console.log("  -> PASS [G5 + A7 + P1.3 + B3 + R5 + F10 + V3929 + V3930 + F03 + A06] (P1-4 + F03 + A06 picker/cleanup/verify/perTrash + P2-3).");

    assert.equal(
      unhandledRejections.length,
      0,
      `Phát hiện ${unhandledRejections.length} unhandledRejection!`
    );
    console.log("\n✅ PASS TOÀN BỘ BỘ KIỂM THỬ v3.9.32 (G1, G3, G5, A5, A7, P1.3, P1.4, B3, B5, B8, R5, R6, F09-F11, Demo-shared, P1-4, P2-3, F03, A06)!");
  } finally {
    (SubmissionDownloader as any).downloadViaPresignedUrl = origDownloadViaPresignedUrl;
    process.off("unhandledRejection", onUnhandled);
    try {
      closeDb();
    } catch {}
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
    for (const p of PROTECTED_REAL_FILES) {
      const before = PROTECTED_SHA_BEFORE.get(p) ?? null;
      const after = sha256FileIfExists(p);
      assert.equal(
        after,
        before,
        `CRITICAL: Real protected file modified during isolated test: ${p}`
      );
    }
  }
}

main().catch((err) => {
  console.error("❌ TEST v3.9.23 (G1, G3, G5) FAILED:", err);
  process.exit(1);
});
