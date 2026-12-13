/**
 * MINDX AUTOMATION BOT — COMPREHENSIVE ISOLATED AUDIT VERIFICATION SUITE v3.9.21
 * Covers ALL 8 audit findings + ALL 4 mandatory extra requirements:
 *  - [A3921-P1-01]: Homework Grader `draftVersion` CAS, F5 reload, two-tab interleaved 409 (MANDATORY #1),
 *                   and `checkpoint-grader-panel.tsx` stale-error handling (never approves stale score 95).
 *  - [A3921-P1-02]: Strict 1-to-1 Demo Sheet folder resolution, 0 cross-student leak, fuzzy 91% rejection
 *                   (MANDATORY #2), and DB teacher-confirmed exclusivity.
 *  - [A3921-P1-03]: Backward-compatible v3.9.18 homework `contentHash` preservation across `APPROVED`,
 *                   `VERIFIED`, `PENDING_VERIFICATION` + legitimate `SUBMITTED -> MARKED` + mutation demotion.
 *  - [A3921-P1-04]: Stop -> Resume emergency stop gate DURING `resolveStudentDemoLaunchTargets`
 *                   in `QUICK_REFRESH_STUDENT` (HTTP 409, 0 GX deploy calls) + `expectedStopEpoch` defense.
 *  - [A3921-P1-07]: Real `page.tsx` & `useSpckWorkflow.ts` VM harness + real API routes + TEMP SQLite:
 *                   never advance `draftVersion`/`_knownVerMap` on conflict or untouched students, lock auto-save,
 *                   preserve Tab B edits on manual save 409 (both SPCK comments and Session 14 Eval).
 *  - [A3921-P1-08]: Strict per-student `allowOverwriteVerified` with ZERO batch-level fallback (MANDATORY #3),
 *                   mid-batch concurrent approval of S2 while Gemini runs S1 (0 Gemini calls for S2, 1 conflict,
 *                   tested on BOTH SPCK comment & Session 14 3-part letter), `draftVersion + 1` on approve/verify,
 *                   and direct atomic SQLite CAS (`expectedStatus` / `expectedApprovedHash` / `expectedContentHash`).
 *  - [A3921-P2-01]: GX.games strict published version verification: `publish_version_mismatch` (`1.0.0.0` vs `1.0.6.0`)
 *                   and `publish_version_unverified` when both `/publish` & `GET` omit version on previously-published
 *                   game (MANDATORY #4), 0 digest persistence, next retry never fast-skipped.
 *  - [A3921-P2-02]: `POST /api/homework-grader/save-lms` with `verifyOnly: true` verifies `PENDING_VERIFICATION`
 *                   cleanly while `ScoreScraper` API throws -> 0 duplicate write mutations & 0 `getPage()` calls.
 *
 * 100% hermetically isolated in `os.tmpdir()` — zero mutation of real `data/` or `next-env.d.ts`.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import AdmZip from "adm-zip";
import * as esbuild from "esbuild";

const ROOT = process.cwd();

function sha256FileIfExists(p: string): string | null {
  return fs.existsSync(p) ? crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex") : null;
}

const PROTECTED_REAL_FILES = [
  path.join(ROOT, "data", "running_classes.json"),
  path.join(ROOT, "data", "config", "lms_class_ids.json"),
  path.join(ROOT, "next-env.d.ts"),
];
const PROTECTED_SHA_BEFORE = new Map<string, string | null>(
  PROTECTED_REAL_FILES.map((p) => [p, sha256FileIfExists(p)])
);

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3921-"));
const tempConfigDir = path.join(tempRoot, "config");
const tempSpckRoot = path.join(tempRoot, "spck_root");
const tempHwDir = path.join(tempRoot, "hw_files");
const tempRoleDir = path.join(tempRoot, "role-state");
const tempShotDir = path.join(tempRoot, "shots");

fs.mkdirSync(path.join(tempConfigDir, "demo-sheet-templates"), { recursive: true });
fs.mkdirSync(tempSpckRoot, { recursive: true });
fs.mkdirSync(tempHwDir, { recursive: true });
fs.mkdirSync(tempRoleDir, { recursive: true });
fs.mkdirSync(tempShotDir, { recursive: true });

const MINIMAL_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64"
);

// Copy read-only config assets into temp config dir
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

// MUST be configured BEFORE dynamically importing any ../src/** module!
process.env.MINDX_DB_PATH = path.join(tempRoot, "audit_v3921.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = tempRoleDir;
process.env.MINDX_DEBUG_SCREENSHOT_DIR = tempShotDir;
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = tempRoot;
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";
process.env.MINDX_DEMO_LAUNCH_DRY_RUN = "1";
process.env.GEMINI_API_KEY = "AIzaDummyTestKeyV3921_NeverLive";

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

function makeYyzWithMarker(marker: string, projectName = "StudentGame"): Buffer {
  const z = new AdmZip();
  z.addFile(
    `${projectName}.yyp`,
    Buffer.from(
      JSON.stringify({
        name: projectName,
        resources: [
          { id: { name: "Obj_player", path: "objects/Obj_player/Obj_player.yy" } },
          { id: { name: "rm_main", path: "rooms/rm_main/rm_main.yy" } },
        ],
      }),
      "utf8"
    )
  );
  z.addFile(
    "objects/Obj_player/Step_0.gml",
    Buffer.from(
      `// ${marker}\nvar spd = 5;\nx += (keyboard_check(vk_right) - keyboard_check(vk_left)) * spd;\n`,
      "utf8"
    )
  );
  return z.toBuffer();
}

function makeFakeOperaGxBundleZip(tag: string): Buffer {
  const z = new AdmZip();
  z.addFile("index.html", Buffer.from(`<html><body>GX ${tag}</body></html>`, "utf8"));
  z.addFile("runner.wasm", Buffer.from(`WASM_${tag}`, "utf8"));
  z.addFile("game.unx", Buffer.from(`UNX_${tag}`, "utf8"));
  return z.toBuffer();
}

function stripImportsAndExportsForVm(src: string): string {
  return src
    .replace(/^\s*["']use client["'];?\s*$/gm, "")
    .replace(/^\s*import\s+type\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^\s*import[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^\s*export\s*\{[\s\S]*?\};?\s*$/gm, "")
    .replace(/\bexport\s+default\s+/g, "")
    .replace(/\bexport\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b|interface\b|type\b)/g, "");
}

function createMiniReactHooksRuntime() {
  const hookSlots: any[] = [];
  let cursor = 0;

  const hooks = {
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
      // No-op in deterministic handler harness
    },
  };

  return hooks;
}

async function main() {
  const unhandledRejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandledRejections.push(reason);
  process.on("unhandledRejection", onUnhandled);

  const {
    closeDb,
    computeHomeworkContentHash,
    computeLegacyV3918HomeworkContentHash,
    computeLmsAttachmentsFingerprint,
    computeSubmissionVersionToken,
    demoDayRepo,
    getDb,
    homeworkSubmissionRepo,
    scoreMatrixRepo,
    session14EvalRepo,
    spckSessionRepo,
    spckUploadRepo,
    studentRepo,
    verifyHomeworkContentIntegrity,
  } = await import("../src/lib/db/sqlite");
  const { saveRunningClasses, saveLmsClassIdMapping } = await import("../src/lib/db/json-config");
  const {
    GET: hwSubmissionsGet,
    POST: hwSubmissionsPost,
  } = await import("../src/app/api/homework-grader/submissions/route");
  const { POST: hwApprovePost } = await import("../src/app/api/homework-grader/approve/route");
  const { POST: hwSaveLmsPost } = await import("../src/app/api/homework-grader/save-lms/route");
  const { POST: spckGenerateAiPost } = await import("../src/app/api/spck/generate-ai/route");
  const { POST: spckSaveDraftPost } = await import("../src/app/api/spck/save-draft/route");
  const { POST: s14EvalGenerateAiPost } = await import(
    "../src/app/api/spck/session14-eval/generate-ai/route"
  );
  const { POST: s14EvalPost } = await import("../src/app/api/spck/session14-eval/route");
  const { POST: demoPreflightPost } = await import("../src/app/api/demo-day/preflight/route");
  const { SpckCommentGenerator } = await import("../src/lib/gemini/spck-comment");
  const { Session14CourseSummaryGenerator } = await import(
    "../src/lib/gemini/session14-course-summary"
  );
  const demoSheetScorerMod = await import("../src/lib/gemini/spck-demo-sheet-scorer");
  const { generateDemoSheetAiPreScoresForClass } = demoSheetScorerMod;
  const { getSavedCourseTemplatePath } = await import("../src/lib/playwright/spck-demo-sheet");
  const { calculateNameSimilarity, matchFoldersToStudents } = await import(
    "../src/lib/utils/vietnamese-match"
  );
  const { taskQueue } = await import("../src/lib/queue/task-queue");
  const { SpckGxGamesDeployer } = await import("../src/lib/gxgames/spck-gxgames-deployer");
  const { evaluateGxPublishState, GxGamesApiClient, GxGamesApiError } = await import(
    "../src/lib/gxgames/gxgames-client"
  );
  const { writeStoredGxGamesAuth } = await import("../src/lib/gxgames/gxgames-auth");
  const { ScoreScraper } = await import("../src/lib/playwright/scrape-scores");
  const { BrowserManager } = await import("../src/lib/playwright/browser-manager");
  const { lmsHttpClient } = await import("../src/lib/lms/lms-http-client");
  const { isRoboticsClassCodePure } = await import("../src/lib/checkpoint/checkpoint-competency");
  const spckUiHelpers = await import("../src/lib/spck/spck-ui-helpers");
  const spckTypes = await import("../src/components/final-project/types");
  const { GoogleGenerativeAI } = await import("@google/generative-ai");

  const origGetGenerativeModel = GoogleGenerativeAI.prototype.getGenerativeModel;
  const origDeployGx = SpckGxGamesDeployer.deployClassGameMakerToGxGames;
  const origDemoDayFindByClass = demoDayRepo.findByClass.bind(demoDayRepo);
  const origGetPage = BrowserManager.getInstance().getPage.bind(BrowserManager.getInstance());
  const origFetchScorePayloadsViaApi = (ScoreScraper as any).fetchScorePayloadsViaApi;
  const origLmsGetValidTokenRecord = lmsHttpClient.getValidTokenRecord.bind(lmsHttpClient);
  const origLmsGql = lmsHttpClient.gql.bind(lmsHttpClient);
  const origGxApiBaseUrl = process.env.MINDX_GXGAMES_API_BASE_URL;
  const origGxOAuthBaseUrl = process.env.MINDX_GXGAMES_OAUTH_BASE_URL;

  let gxMockServer: http.Server | null = null;

  try {
    console.log("🚀 BẮT ĐẦU BỘ KIỂM THỬ TOÀN DIỆN v3.9.21 (8/8 PHÁT HIỆN + 4 YÊU CẦU BẮT BUỘC)");
    console.log("   Thư mục cô lập:", tempRoot);

    // =========================================================================
    // [A3921-P1-01] Homework Grader draftVersion CAS + F5 Reload + Two-Tab 409 + Panel UI
    // =========================================================================
    console.log("\n[A3921-P1-01] Kiểm tra draftVersion CAS, F5 reload, 2 tab đan xen (409) & checkpoint-grader-panel.tsx...");
    {
      const cid = "VT-C4K-P101";
      const sessId = `${cid}_SESS_01`;
      const lessonId = "LESSON_P101_HW1";
      const stu1 = "STU_P101_01";
      const stu2 = "STU_P101_02";
      const sub1 = "SUB_P101_F5";
      const sub2 = "SUB_P101_2TAB";

      studentRepo.upsert({ classId: cid, studentId: stu1, fullName: "Nguyễn Gia Hân", isActive: 1 });
      studentRepo.upsert({ classId: cid, studentId: stu2, fullName: "Trần Minh Khoa", isActive: 1 });

      const hwFile1 = path.join(tempHwDir, "p101_s1.py");
      const hwFile2 = path.join(tempHwDir, "p101_s2.py");
      fs.writeFileSync(hwFile1, "print('s1')\n", "utf8");
      fs.writeFileSync(hwFile2, "print('s2')\n", "utf8");
      const fh1 = crypto.createHash("sha256").update("s1-file").digest("hex");
      const fh2 = crypto.createHash("sha256").update("s2-file").digest("hex");
      const fp1 = computeLmsAttachmentsFingerprint(["uploads/p101_s1.py"])!;
      const fp2 = computeLmsAttachmentsFingerprint(["uploads/p101_s2.py"])!;
      const crit95 = [
        {
          criterionId: "C1",
          criterionName: "Logic",
          maxPoints: 100,
          earnedPoints: 95,
          evidenceSnippet: "print('s1')",
          deductionReason: "Tốt",
        },
      ];
      const crit75 = [
        {
          criterionId: "C1",
          criterionName: "Logic",
          maxPoints: 100,
          earnedPoints: 75,
          evidenceSnippet: "print('s1')",
          deductionReason: "Thiếu 1 nhánh",
        },
      ];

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
            studentId: stu1,
            fullName: "Nguyễn Gia Hân",
            isActive: true,
            cells: {
              [lessonId]: {
                columnId: lessonId,
                lessonId,
                sessionNumber: 1,
                status: "SUBMITTED_UNGRADED",
                score: null,
                maxScore: 100,
                submissionId: sub1,
                attachments: ["uploads/p101_s1.py"],
                submittedAt: "2026-12-10T08:00:00.000Z",
                submittedCount: 1,
                rawLmsStatus: "SUBMITTED",
                rawText: "Submitted",
              },
            },
          },
          {
            studentId: stu2,
            fullName: "Trần Minh Khoa",
            isActive: true,
            cells: {
              [lessonId]: {
                columnId: lessonId,
                lessonId,
                sessionNumber: 1,
                status: "SUBMITTED_UNGRADED",
                score: null,
                maxScore: 100,
                submissionId: sub2,
                attachments: ["uploads/p101_s2.py"],
                submittedAt: "2026-12-10T08:05:00.000Z",
                submittedCount: 1,
                rawLmsStatus: "SUBMITTED",
                rawText: "Submitted",
              },
            },
          },
        ],
      } as any);

      homeworkSubmissionRepo.upsert({
        submissionId: sub1,
        classId: cid,
        sessionId: sessId,
        studentId: stu1,
        originalFileName: "p101_s1.py",
        localFilePath: hwFile1,
        fileHash: fh1,
        parseStatus: "PARSED",
        decision: "GRADE",
        calculatedScore: 95,
        teacherOverrideScore: 95,
        criteriaGradesJson: JSON.stringify(crit95),
        feedbackHtml: "<p>Nhận xét ban đầu 95đ.</p>",
        status: "WAITING_APPROVAL",
        lmsSubmittedCount: 1,
        lmsSubmittedAt: "2026-12-10T08:00:00.000Z",
        lmsAttachmentsFingerprint: fp1,
        lmsSubmissionStatus: "SUBMITTED",
      });

      homeworkSubmissionRepo.upsert({
        submissionId: sub2,
        classId: cid,
        sessionId: sessId,
        studentId: stu2,
        originalFileName: "p101_s2.py",
        localFilePath: hwFile2,
        fileHash: fh2,
        parseStatus: "PARSED",
        decision: "GRADE",
        calculatedScore: 90,
        teacherOverrideScore: 90,
        criteriaGradesJson: JSON.stringify(crit95),
        feedbackHtml: "<p>Nhận xét ban đầu S2.</p>",
        status: "WAITING_APPROVAL",
        lmsSubmittedCount: 1,
        lmsSubmittedAt: "2026-12-10T08:05:00.000Z",
        lmsAttachmentsFingerprint: fp2,
        lmsSubmissionStatus: "SUBMITTED",
      });

      // (a) Save draft twice -> F5 reload (new clientSessionId + fresh draftVersion from GET) -> edit 95->75 -> approve 75
      const get0 = await hwSubmissionsGet(
        localReq(
          `http://127.0.0.1:3000/api/homework-grader/submissions?classId=${cid}&sessionId=${sessId}&lessonId=${lessonId}&lessonKind=HOMEWORK`,
          undefined,
          "GET"
        )
      );
      assert.equal(get0.status, 200);
      const get0Json = await get0.json();
      const s1Init = get0Json.data.submissions.find((x: any) => x.submissionId === sub1);
      assert.ok(s1Init && typeof s1Init.draftVersion === "number" && s1Init.draftVersion >= 1);
      const v0 = s1Init.draftVersion;
      const verTok1 = s1Init.submissionVersionToken;

      const save1 = await hwSubmissionsPost(
        localReq("http://127.0.0.1:3000/api/homework-grader/submissions", {
          classId: cid,
          sessionId: sessId,
          lessonId,
          lessonKind: "HOMEWORK",
          studentId: stu1,
          submissionId: sub1,
          fileHash: fh1,
          submissionVersionToken: verTok1,
          clientSessionId: "TAB_BEFORE_F5",
          expectedDraftVersion: v0,
          draftSeq: 1,
          teacherOverrideScore: 95,
          decision: "GRADE",
          feedbackHtml: "<p>Nháp lần 1 trước F5.</p>",
          criteriaGrades: crit95,
        })
      );
      assert.equal(save1.status, 200);
      const save1Json = await save1.json();
      const v1 = save1Json.data.draftVersion;
      assert.equal(v1, v0 + 1, "[P1-01a] Save 1 phải tăng draftVersion +1");

      const save2 = await hwSubmissionsPost(
        localReq("http://127.0.0.1:3000/api/homework-grader/submissions", {
          classId: cid,
          sessionId: sessId,
          lessonId,
          lessonKind: "HOMEWORK",
          studentId: stu1,
          submissionId: sub1,
          fileHash: fh1,
          submissionVersionToken: verTok1,
          clientSessionId: "TAB_BEFORE_F5",
          expectedDraftVersion: v1,
          draftSeq: 2,
          teacherOverrideScore: 95,
          decision: "GRADE",
          feedbackHtml: "<p>Nháp lần 2 trước F5.</p>",
          criteriaGrades: crit95,
        })
      );
      assert.equal(save2.status, 200);
      const save2Json = await save2.json();
      const v2 = save2Json.data.draftVersion;
      assert.equal(v2, v1 + 1, "[P1-01a] Save 2 phải tăng draftVersion +1");

      // Simulate F5 reload: fresh GET returns latest draftVersion = v2
      const getAfterF5 = await hwSubmissionsGet(
        localReq(
          `http://127.0.0.1:3000/api/homework-grader/submissions?classId=${cid}&sessionId=${sessId}&lessonId=${lessonId}&lessonKind=HOMEWORK`,
          undefined,
          "GET"
        )
      );
      assert.equal(getAfterF5.status, 200);
      const s1AfterF5 = (await getAfterF5.json()).data.submissions.find(
        (x: any) => x.submissionId === sub1
      );
      assert.equal(s1AfterF5.draftVersion, v2, "[P1-01a] GET sau F5 phải trả đúng draftVersion mới nhất");

      // Reloaded tab has new clientSessionId + smaller draftSeq=1 (<= old 2), WITH fresh expectedDraftVersion=v2 -> MUST save 75 HTTP 200!
      const saveAfterF5 = await hwSubmissionsPost(
        localReq("http://127.0.0.1:3000/api/homework-grader/submissions", {
          classId: cid,
          sessionId: sessId,
          lessonId,
          lessonKind: "HOMEWORK",
          studentId: stu1,
          submissionId: sub1,
          fileHash: fh1,
          submissionVersionToken: verTok1,
          clientSessionId: "TAB_AFTER_F5",
          expectedDraftVersion: v2,
          draftSeq: 1,
          teacherOverrideScore: 75,
          decision: "GRADE",
          feedbackHtml: "<p>Chốt lại sau F5 còn 75đ.</p>",
          criteriaGrades: crit75,
        })
      );
      assert.equal(saveAfterF5.status, 200, "[P1-01a] Lưu sau F5 với fresh expectedDraftVersion phải đạt HTTP 200");
      const saveAfterF5Json = await saveAfterF5.json();
      const v3 = saveAfterF5Json.data.draftVersion;
      assert.equal(v3, v2 + 1);
      assert.equal(homeworkSubmissionRepo.findBySubmissionId(sub1)?.teacherOverrideScore, 75);

      const approveAfterF5 = await hwApprovePost(
        localReq("http://127.0.0.1:3000/api/homework-grader/approve", {
          classId: cid,
          sessionId: sessId,
          lessonId,
          lessonKind: "HOMEWORK",
          studentId: stu1,
          submissionId: sub1,
          fileHash: fh1,
          submissionVersionToken: verTok1,
          expectedDraftVersion: v3,
          teacherOverrideScore: 75,
          decision: "GRADE",
          feedbackHtml: "<p>Chốt lại sau F5 còn 75đ.</p>",
          criteriaGrades: crit75,
        })
      );
      assert.equal(approveAfterF5.status, 200, "[P1-01a] Duyệt sau F5 ở 75đ phải thành công HTTP 200");
      const app1Db = homeworkSubmissionRepo.findBySubmissionId(sub1)!;
      assert.equal(app1Db.status, "APPROVED");
      assert.equal(app1Db.teacherOverrideScore, 75);
      assert.equal(verifyHomeworkContentIntegrity(app1Db), true);

      // (b) MANDATORY #1 — Two tabs interleaved saves: Tab A & Tab B read same draftVersion.
      //     Tab A saves 75 (200, draftVersion+1). Tab B (different clientSessionId, stale expectedDraftVersion) tries saving 95 -> MUST HTTP 409!
      const get2Tab = await hwSubmissionsGet(
        localReq(
          `http://127.0.0.1:3000/api/homework-grader/submissions?classId=${cid}&sessionId=${sessId}&lessonId=${lessonId}&lessonKind=HOMEWORK`,
          undefined,
          "GET"
        )
      );
      const s2Shared = (await get2Tab.json()).data.submissions.find(
        (x: any) => x.submissionId === sub2
      );
      const sharedDraftVer = s2Shared.draftVersion;
      const verTok2 = s2Shared.submissionVersionToken;

      const tabASave = await hwSubmissionsPost(
        localReq("http://127.0.0.1:3000/api/homework-grader/submissions", {
          classId: cid,
          sessionId: sessId,
          lessonId,
          lessonKind: "HOMEWORK",
          studentId: stu2,
          submissionId: sub2,
          fileHash: fh2,
          submissionVersionToken: verTok2,
          clientSessionId: "TAB_A",
          expectedDraftVersion: sharedDraftVer,
          draftSeq: 1,
          teacherOverrideScore: 75,
          decision: "GRADE",
          feedbackHtml: "<p>Tab A hạ xuống 75đ.</p>",
          criteriaGrades: crit75,
        })
      );
      assert.equal(tabASave.status, 200);
      const vAfterTabA = (await tabASave.json()).data.draftVersion;
      assert.equal(vAfterTabA, sharedDraftVer + 1);
      assert.equal(homeworkSubmissionRepo.findBySubmissionId(sub2)?.teacherOverrideScore, 75);

      // Tab B with stale expectedDraftVersion -> MUST return 409 [Stale Conflict] & DB keeps 75!
      const tabBStaleSave = await hwSubmissionsPost(
        localReq("http://127.0.0.1:3000/api/homework-grader/submissions", {
          classId: cid,
          sessionId: sessId,
          lessonId,
          lessonKind: "HOMEWORK",
          studentId: stu2,
          submissionId: sub2,
          fileHash: fh2,
          submissionVersionToken: verTok2,
          clientSessionId: "TAB_B",
          expectedDraftVersion: sharedDraftVer,
          draftSeq: 50, // even a higher draftSeq MUST NOT bypass stale expectedDraftVersion!
          teacherOverrideScore: 95,
          decision: "GRADE",
          feedbackHtml: "<p>Tab B cũ cố ghi đè 95đ.</p>",
          criteriaGrades: crit95,
        })
      );
      assert.equal(tabBStaleSave.status, 409, "[P1-01b MANDATORY #1] Tab B phiên bản cũ PHẢI bị chặn HTTP 409!");
      const tabBStaleJson = await tabBStaleSave.json();
      assert.match(String(tabBStaleJson.error || ""), /Stale Conflict/i);
      assert.equal(tabBStaleJson.currentDraftVersion, vAfterTabA);
      assert.equal(
        homeworkSubmissionRepo.findBySubmissionId(sub2)?.teacherOverrideScore,
        75,
        "[P1-01b] DB bắt buộc phải giữ điểm 75 của Tab A!"
      );

      // Tab B omitting expectedDraftVersion while clientSessionId changed (TAB_A -> TAB_B) -> MUST ALSO return 409 (NEVER reset counter!)
      const tabBNoVerSave = await hwSubmissionsPost(
        localReq("http://127.0.0.1:3000/api/homework-grader/submissions", {
          classId: cid,
          sessionId: sessId,
          lessonId,
          lessonKind: "HOMEWORK",
          studentId: stu2,
          submissionId: sub2,
          fileHash: fh2,
          submissionVersionToken: verTok2,
          clientSessionId: "TAB_B",
          draftSeq: 99,
          teacherOverrideScore: 95,
          decision: "GRADE",
          feedbackHtml: "<p>Tab B bỏ expectedDraftVersion để lách counter.</p>",
          criteriaGrades: crit95,
        })
      );
      assert.equal(
        tabBNoVerSave.status,
        409,
        "[P1-01b MANDATORY #1] Đổi clientSessionId mà thiếu expectedDraftVersion PHẢI trả HTTP 409, cấm reset counter!"
      );
      assert.equal(homeworkSubmissionRepo.findBySubmissionId(sub2)?.teacherOverrideScore, 75);

      // Tab B trying to approve with stale expectedDraftVersion -> MUST return 409!
      const tabBStaleApprove = await hwApprovePost(
        localReq("http://127.0.0.1:3000/api/homework-grader/approve", {
          classId: cid,
          sessionId: sessId,
          lessonId,
          lessonKind: "HOMEWORK",
          studentId: stu2,
          submissionId: sub2,
          fileHash: fh2,
          submissionVersionToken: verTok2,
          expectedDraftVersion: sharedDraftVer,
          teacherOverrideScore: 95,
          decision: "GRADE",
          feedbackHtml: "<p>Tab B duyệt nhầm 95đ.</p>",
          criteriaGrades: crit95,
        })
      );
      assert.equal(tabBStaleApprove.status, 409, "[P1-01b] Duyệt với expectedDraftVersion cũ PHẢI trả HTTP 409!");
      const s2AfterBlockedApp = homeworkSubmissionRepo.findBySubmissionId(sub2)!;
      assert.equal(s2AfterBlockedApp.status, "WAITING_APPROVAL");
      assert.equal(s2AfterBlockedApp.teacherOverrideScore, 75);

      // (c) Real VM harness on `src/components/checkpoint-grader-panel.tsx`:
      //     409 / staleIgnored on latest request MUST return null and NEVER call `/api/homework-grader/approve` with 95!
      const panelSrc = fs.readFileSync(
        path.join(ROOT, "src", "components", "checkpoint-grader-panel.tsx"),
        "utf8"
      );
      assert.equal(
        /if\s*\(\s*json\?\.staleIgnored\s*\)\s*\{\s*return\s+sub\s*;\s*\}/.test(panelSrc),
        false,
        "[P1-01c] Không được còn nhánh silent `if (json?.staleIgnored) return sub;` trong checkpoint-grader-panel.tsx!"
      );
      assert.ok(panelSrc.includes("expectedDraftVersion"), "[P1-01c] Panel phải gửi expectedDraftVersion");
      assert.ok(panelSrc.includes("clientSessionId"), "[P1-01c] Panel phải gửi clientSessionId");

      const panelCutMatch = /\r?\n  return \(\r?\n/.exec(panelSrc);
      assert.ok(panelCutMatch && panelCutMatch.index > 0, "[P1-01c] Phải tìm thấy điểm return JSX trong checkpoint-grader-panel.tsx");
      const panelBodyTs =
        stripImportsAndExportsForVm(panelSrc.slice(0, panelCutMatch.index)) +
        `\n  return {\n` +
        `    loadPanelData,\n` +
        `    saveDraftForSubmission,\n` +
        `    handleApproveSingle,\n` +
        `    submissions,\n` +
        `    overrideEdits,\n` +
        `    setOverrideEdits,\n` +
        `    dirtySubIds,\n` +
        `    setDirtySubIds,\n` +
        `    banner,\n` +
        `    setLessonKind,\n` +
        `    setHomeworkSessionNumber,\n` +
        `    setHomeworkLessonId,\n` +
        `  };\n` +
        `}\n` +
        `globalThis.__renderPanel = (props) => CheckpointGraderPanel(props);\n`;
      const panelJs = esbuild.transformSync(panelBodyTs, { loader: "tsx", target: "es2022" }).code;

      const panelHooks = createMiniReactHooksRuntime();
      const panelApproveCalls: any[] = [];
      let mockDraftStatus = 409;
      let mockDraftPayload: Record<string, unknown> = {
        success: false,
        staleIgnored: true,
        currentDraftVersion: 9,
        error: "[Stale Conflict] Bản nháp đã cũ trên máy chủ.",
      };
      let customDraftFetchHandler: ((body: any) => Promise<Response>) | null = null;
      const panelFetch = async (url: string, init?: any) => {
        const u = String(url);
        if (u.includes("/api/homework-grader/rubric-ai")) {
          return Response.json({ success: true, data: { rubric: null, datasetFiles: [] } });
        }
        if (u.includes("/api/homework-grader/submissions") && (!init?.method || init.method === "GET")) {
          return Response.json({
            success: true,
            data: {
              submissions: [
                {
                  submissionId: sub2,
                  studentId: stu2,
                  fullName: "Trần Minh Khoa",
                  originalFileName: "p101_s2.py",
                  fileHash: fh2,
                  submissionVersionToken: verTok2,
                  parseStatus: "PARSED",
                  decision: "GRADE",
                  calculatedScore: 95,
                  teacherOverrideScore: 95,
                  criteriaGrades: crit95,
                  feedbackHtml: "<p>Điểm cũ 95đ</p>",
                  status: "WAITING_APPROVAL",
                  draftVersion: 4,
                  draftSeq: 2,
                },
              ],
              absentStudents: [],
              columnInfo: { columnId: lessonId, lessonId, title: "HW1", isCheckpoint: false },
              availableColumns: [],
            },
          });
        }
        if (u.includes("/api/homework-grader/submissions") && init?.method === "POST") {
          if (customDraftFetchHandler) {
            return await customDraftFetchHandler(JSON.parse(init?.body || "{}"));
          }
          return Response.json(mockDraftPayload, { status: mockDraftStatus });
        }
        if (u.includes("/api/homework-grader/approve")) {
          panelApproveCalls.push(JSON.parse(init?.body || "{}"));
          return Response.json({ success: true, data: {} });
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
        setTimeout,
        clearTimeout,
        window: { localStorage: { getItem: () => null, setItem: () => {} } },
        React: {},
        useState: panelHooks.useState,
        useEffect: panelHooks.useEffect,
        useRef: panelHooks.useRef,
        useCallback: panelHooks.useCallback,
        useMemo: panelHooks.useMemo,
        isRoboticsClassCodePure,
      });
      vm.runInContext(panelJs, panelCtx);
      const renderPanel = () => {
        panelHooks.resetCursor();
        return (panelCtx as any).__renderPanel({ classId: cid, classCode: cid });
      };

      let pApi = renderPanel();
      pApi.setLessonKind("HOMEWORK");
      pApi.setHomeworkSessionNumber(1);
      pApi.setHomeworkLessonId(lessonId);
      pApi = renderPanel();
      await pApi.loadPanelData(cid, "HOMEWORK", 1, 1, lessonId);
      pApi = renderPanel();
      assert.equal(pApi.submissions.length, 1);

      // Edit score 95 -> 75
      pApi.setOverrideEdits({ [sub2]: "75" });
      pApi.setDirtySubIds({ [sub2]: true });
      pApi = renderPanel();

      // Case 1: latest request gets 409 staleIgnored: true -> saveDraftForSubmission MUST return null!
      const staleSaveReturn = await pApi.saveDraftForSubmission(pApi.submissions[0]);
      assert.equal(
        staleSaveReturn,
        null,
        "[P1-01c] 409 staleIgnored trên yêu cầu mới nhất PHẢI trả về null (không trả sub cũ)!"
      );
      pApi = renderPanel();
      assert.equal(pApi.banner?.type, "error", "[P1-01c] Phải hiển thị banner lỗi khi lưu nháp bị 409/staleIgnored!");

      // Case 2: handleApproveSingle MUST abort and make 0 calls to /api/homework-grader/approve (NEVER approve 95)!
      await pApi.handleApproveSingle(pApi.submissions[0]);
      assert.equal(
        panelApproveCalls.length,
        0,
        "[P1-01c] Khi lưu điểm 75 bị 409/staleIgnored, handleApproveSingle TUYỆT ĐỐI không được gọi /approve với 95đ!"
      );

      // Case 3: explicit 409 conflict: true -> also 0 calls to /approve!
      mockDraftPayload = {
        success: false,
        conflict: true,
        currentDraftVersion: 9,
        error: "[Stale Conflict] Tab khác đã sửa điểm.",
      };
      await pApi.handleApproveSingle(pApi.submissions[0]);
      assert.equal(
        panelApproveCalls.length,
        0,
        "[P1-01c] Khi lưu nháp bị 409 conflict, handleApproveSingle TUYỆT ĐỐI không được gọi /approve!"
      );

      // Case 4 (Round 1 P1 circular Promise deadlock regression):
      // Queue p2 behind in-flight p1; when p1's fetch returns 409 { staleIgnored: true },
      // p1 MUST return null immediately without awaiting p2 (0 deadlock), unblocking p2 to save score 75!
      let deadlockFetchCount = 0;
      let releaseP1Fetch!: (res: Response) => void;
      let markP1Entered!: () => void;
      const p1EnteredPromise = new Promise<void>((r) => (markP1Entered = r));
      customDraftFetchHandler = async (reqBody: any) => {
        deadlockFetchCount++;
        if (deadlockFetchCount === 1) {
          markP1Entered();
          return await new Promise<Response>((resolve) => {
            releaseP1Fetch = resolve;
          });
        }
        return Response.json({
          success: true,
          data: {
            ...pApi.submissions[0],
            teacherOverrideScore: reqBody.teacherOverrideScore,
            draftVersion: 5,
            criteriaGradesJson: JSON.stringify(crit75),
          },
        });
      };
      try {
        const p1 = pApi.saveDraftForSubmission(pApi.submissions[0], "80");
        await p1EnteredPromise;
        const p2 = pApi.saveDraftForSubmission(pApi.submissions[0], "75");
        releaseP1Fetch(
          Response.json(
            {
              success: false,
              staleIgnored: true,
              currentDraftVersion: 4,
              error: "[Stale Conflict] Superseded by newer save.",
            },
            { status: 409 }
          )
        );
        const settled = await Promise.race([
          Promise.all([p1, p2]).then(([r1, r2]) => ({ deadlocked: false, r1, r2 })),
          new Promise<{ deadlocked: true; r1: null; r2: null }>((resolve) =>
            setTimeout(() => resolve({ deadlocked: true, r1: null, r2: null }), 1500)
          ),
        ]);
        assert.equal(
          settled.deadlocked,
          false,
          "[P1-01c Round 1 P1] Hàng đợi p2 phía sau p1 nhận 409 staleIgnored tuyệt đối không được deadlock vòng tròn!"
        );
        assert.equal(deadlockFetchCount, 2, "[P1-01c Round 1 P1] Cả p1 và p2 đều phải chạy fetch (fetchCount === 2)!");
        assert.equal(settled.r1, null, "[P1-01c Round 1 P1] p1 bị vượt mặt phải trả về null ngay lập tức!");
        assert.equal(settled.r2?.teacherOverrideScore, 75, "[P1-01c Round 1 P1] p2 phải lưu thành công điểm 75!");
        assert.equal(settled.r2?.draftVersion, 5);
      } finally {
        customDraftFetchHandler = null;
      }
    }
    console.log("  -> PASS [A3921-P1-01].");

    // =========================================================================
    // [A3921-P1-02] Strict 1-to-1 Folder Resolution (ZERO Fuzzy 91% Auto-Match)
    // =========================================================================
    console.log("\n[A3921-P1-02] Kiểm tra gán thư mục 1-1 tuyệt đối & chặn fuzzy 91% (Nguyễn Văn Minh Anh vs Nguyễn Minh Anh)...");
    {
      const giTplPath = getSavedCourseTemplatePath("VT-C4K-GI91")!;
      assert.ok(giTplPath && fs.existsSync(giTplPath), "Template GI.xlsx phải tồn tại trong tempConfigDir");
      const giTplBuf = fs.readFileSync(giTplPath);

      const makeMockDemoScorer = (captured: Array<{ token: string; prompt: string }>) => {
        return async ({
          anonymousToken,
          promptText,
          scorableCriteria,
        }: {
          anonymousToken: string;
          promptText: string;
          scorableCriteria: Array<{ rowNumber: number }>;
        }) => {
          captured.push({ token: anonymousToken, prompt: promptText });
          return {
            criteria: scorableCriteria.map((r) => ({
              rowNumber: r.rowNumber,
              rating: "Tốt" as const,
              evidenceNote: "Kiểm thử hợp lệ.",
            })),
            bgkQuestions: ["Câu hỏi kiểm thử 1?", "Câu hỏi kiểm thử 2?"],
          };
        };
      };

      // (a) 3 similar-named students + 1 folder matching ONLY Nguyễn Hoàng Minh Anh
      const cidA = "VT-C4K-GI91";
      const classDirA = path.join(tempSpckRoot, "GI91_SIMILAR");
      const anhFolder = path.join(classDirA, "Nguyễn Hoàng Minh Anh");
      fs.mkdirSync(anhFolder, { recursive: true });
      fs.writeFileSync(
        path.join(anhFolder, "anh_game.yyz"),
        makeYyzWithMarker("SECRET_MARKER_ONLY_FOR_ANH", "AnhGame")
      );

      const tabsA = [
        { studentId: "STU_P102_ANH", fullName: "Nguyễn Hoàng Minh Anh", tabName: "Nguyễn Hoàng Minh Anh" },
        { studentId: "STU_P102_AN", fullName: "Nguyễn Hoàng Minh An", tabName: "Nguyễn Hoàng Minh An" },
        { studentId: "STU_P102_MINH", fullName: "Nguyễn Hoàng Minh", tabName: "Nguyễn Hoàng Minh" },
      ];
      for (const s of tabsA) {
        studentRepo.upsert({ classId: cidA, studentId: s.studentId, fullName: s.fullName, isActive: 1 });
      }

      const capturedA: Array<{ token: string; prompt: string }> = [];
      const resA = await generateDemoSheetAiPreScoresForClass({
        classId: cidA,
        studentTabs: tabsA,
        templateBuffer: giTplBuf,
        localClassFolderPath: classDirA,
        _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
        _testAiScorerOverride: makeMockDemoScorer(capturedA),
      });

      assert.equal(capturedA.length, 1, "[P1-02a] Chỉ ĐÚNG 1 học viên khớp chính xác được gửi lên Gemini!");
      assert.equal(capturedA[0].token, "STUDENT_01");
      assert.ok(
        capturedA[0].prompt.includes("SECRET_MARKER_ONLY_FOR_ANH") ||
          capturedA[0].prompt.includes("SECRET_MARKER_ONLY_FOR_"),
        `[P1-02a] Prompt của Minh Anh phải chứa mã nguồn của chính bạn ấy (snippet: ${capturedA[0].prompt.slice(0, 600)})`
      );
      assert.equal(
        capturedA.filter(
          (c) =>
            c.token !== "STUDENT_01" &&
            (c.prompt.includes("SECRET_MARKER_ONLY_FOR_ANH") ||
              c.prompt.includes("SECRET_MARKER_ONLY_FOR_"))
        ).length,
        0,
        "[P1-02a] Tuyệt đối 0 rò rỉ marker sang 2 bạn còn lại!"
      );
      const skipAn = resA.skippedStudents.find((s) => s.studentId === "STU_P102_AN");
      const skipMinh = resA.skippedStudents.find((s) => s.studentId === "STU_P102_MINH");
      assert.equal(skipAn?.reason, "NO_PROJECT_EVIDENCE");
      assert.equal(skipMinh?.reason, "NO_PROJECT_EVIDENCE");

      // (b) MANDATORY #2 — Fuzzy 91% rejection: `Nguyễn Minh Anh` vs folder `Nguyễn Văn Minh Anh`
      const sim91 = calculateNameSimilarity("Nguyễn Văn Minh Anh", "Nguyễn Minh Anh");
      assert.equal(sim91, 0.91, `[P1-02b] Kỳ vọng calculateNameSimilarity === 0.91, thực tế: ${sim91}`);
      const vmMatchCheck = matchFoldersToStudents(
        [{ folderName: "Nguyễn Văn Minh Anh", folderPath: path.join(tempSpckRoot, "probe91") }],
        [{ studentId: "STU_P102_FUZZY", fullName: "Nguyễn Minh Anh", isActive: 1 }]
      );
      assert.equal(vmMatchCheck[0].requiresManualConfirmation, true);
      assert.equal(vmMatchCheck[0].autoConfirmed, false);

      const cidB = "VT-C4K-GI92";
      const classDirB = path.join(tempSpckRoot, "GI92_FUZZY91");
      const fuzzyFolder = path.join(classDirB, "Nguyễn Văn Minh Anh");
      fs.mkdirSync(fuzzyFolder, { recursive: true });
      fs.writeFileSync(
        path.join(fuzzyFolder, "van_minh_anh.yyz"),
        makeYyzWithMarker("SECRET_MARKER_FUZZY_91", "VanMinhAnhGame")
      );
      const tabsB = [
        { studentId: "STU_P102_FUZZY", fullName: "Nguyễn Minh Anh", tabName: "Nguyễn Minh Anh" },
      ];
      studentRepo.upsert({
        classId: cidB,
        studentId: "STU_P102_FUZZY",
        fullName: "Nguyễn Minh Anh",
        isActive: 1,
      });

      const capturedB: Array<{ token: string; prompt: string }> = [];
      const resB = await generateDemoSheetAiPreScoresForClass({
        classId: cidB,
        studentTabs: tabsB,
        templateBuffer: giTplBuf,
        localClassFolderPath: classDirB,
        _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
        _testAiScorerOverride: makeMockDemoScorer(capturedB),
      });
      assert.equal(
        capturedB.length,
        0,
        "[P1-02b MANDATORY #2] Khớp mờ 91% (requiresManualConfirmation=true) TUYỆT ĐỐI không được tự gán hay gọi Gemini!"
      );
      assert.equal(resB.preScoredCount, 0);
      assert.equal(
        resB.skippedStudents.find((s) => s.studentId === "STU_P102_FUZZY")?.reason,
        "NO_PROJECT_EVIDENCE"
      );

      // Direct typed assertion on exported buildClassDemoStudentFolderMap
      const mapB = demoSheetScorerMod.buildClassDemoStudentFolderMap({
        localClassFolderPath: classDirB,
        studentTabs: tabsB,
        allClassStudents: [{ studentId: "STU_P102_FUZZY", fullName: "Nguyễn Minh Anh", isActive: 1 }],
        dbByStudentId: new Map(),
      });
      assert.equal(
        mapB.get("STU_P102_FUZZY") ?? null,
        null,
        "[P1-02b] buildClassDemoStudentFolderMap phải trả null cho khớp mờ 91%!"
      );

      // Anomalous duplicate DB confirmed claim -> fail-closed (neither student shares the folder)
      const mapDupDb = demoSheetScorerMod.buildClassDemoStudentFolderMap({
        localClassFolderPath: classDirB,
        studentTabs: [
          { studentId: "DUP_1", fullName: "Nguyễn Văn Minh Anh" },
          { studentId: "DUP_2", fullName: "Nguyễn Minh Anh" },
        ],
        allClassStudents: [
          { studentId: "DUP_1", fullName: "Nguyễn Văn Minh Anh", isActive: 1 },
          { studentId: "DUP_2", fullName: "Nguyễn Minh Anh", isActive: 1 },
        ],
        dbRecords: [
          { studentId: "DUP_1", localFolderPath: fuzzyFolder, isConfirmedByTeacher: 1 },
          { studentId: "DUP_2", localFolderPath: fuzzyFolder, isConfirmedByTeacher: 1 },
        ],
      });
      assert.equal(mapDupDb.get("DUP_1"), null, "[P1-02c] 2 dòng DB cùng nhận 1 thư mục phải fail-closed!");
      assert.equal(mapDupDb.get("DUP_2"), null, "[P1-02c] 2 dòng DB cùng nhận 1 thư mục phải fail-closed!");

      // (c) DB teacher-confirmed (`isConfirmedByTeacher: 1`) works cleanly AND blocks other student from sharing it!
      const cidC = "VT-C4K-GI93";
      const classDirC = path.join(tempSpckRoot, "GI93_CONFIRMED");
      const sharedFolder = path.join(classDirC, "Nguyễn Văn Minh Anh");
      fs.mkdirSync(sharedFolder, { recursive: true });
      fs.writeFileSync(
        path.join(sharedFolder, "confirmed_game.yyz"),
        makeYyzWithMarker("SECRET_MARKER_CONFIRMED_ONLY", "ConfirmedGame")
      );
      const tabsC = [
        { studentId: "STU_P102_CONF", fullName: "Nguyễn Minh Anh", tabName: "Nguyễn Minh Anh" },
        { studentId: "STU_P102_UNCONF", fullName: "Nguyễn Văn Minh Anh", tabName: "Nguyễn Văn Minh Anh" },
      ];
      for (const s of tabsC) {
        studentRepo.upsert({ classId: cidC, studentId: s.studentId, fullName: s.fullName, isActive: 1 });
      }
      spckUploadRepo.upsert({
        classId: cidC,
        studentId: "STU_P102_CONF",
        localFolderPath: sharedFolder,
        isConfirmedByTeacher: 1,
        matchScore: 0.91,
        projectTitle: "Game đã giáo viên xác nhận",
        attachmentsJson: JSON.stringify([path.join(sharedFolder, "confirmed_game.yyz")]),
        screenshotsJson: "[]",
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
        status: "WAITING_APPROVAL",
      });

      const capturedC: Array<{ token: string; prompt: string }> = [];
      const resC = await generateDemoSheetAiPreScoresForClass({
        classId: cidC,
        studentTabs: tabsC,
        templateBuffer: giTplBuf,
        localClassFolderPath: classDirC,
        _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
        _testAiScorerOverride: makeMockDemoScorer(capturedC),
      });
      assert.equal(capturedC.length, 1, "[P1-02c] Chỉ học viên đã được GV xác nhận (isConfirmedByTeacher=1) nhận thư mục!");
      assert.equal(capturedC[0].token, "STUDENT_01");
      assert.ok(capturedC[0].prompt.includes("SECRET_MARKER_CONFIRMED_ONLY"));
      assert.equal(
        resC.skippedStudents.find((s) => s.studentId === "STU_P102_UNCONF")?.reason,
        "NO_PROJECT_EVIDENCE",
        "[P1-02c] Học viên thứ 2 tuyệt đối không được dùng chung thư mục đã được GV gán cho bạn 1!"
      );
    }
    console.log("  -> PASS [A3921-P1-02].");

    // =========================================================================
    // [A3921-P1-03] Backward-compatible v3.9.18 homework contentHash
    // =========================================================================
    console.log("\n[A3921-P1-03] Kiểm tra tương thích ngược contentHash v3.9.18 (APPROVED/VERIFIED/PENDING_VERIFICATION)...");
    {
      const cid = "VT-C4K-P103";
      const sessId = `${cid}_SESS_02`;
      const fp = computeLmsAttachmentsFingerprint(["uploads/hw2.py"])!;
      const fh = crypto.createHash("sha256").update("hw2-v3918").digest("hex");
      const critJson = JSON.stringify([
        {
          criterionId: "C1",
          criterionName: "Logic",
          maxPoints: 100,
          earnedPoints: 88,
          evidenceSnippet: "def solve(): pass",
          deductionReason: "Khá tốt",
        },
      ]);

      const cases: Array<{
        subId: string;
        stuId: string;
        status: "APPROVED" | "VERIFIED" | "PENDING_VERIFICATION";
        lmsStatus: string;
      }> = [
        { subId: "SUB_P103_APP", stuId: "STU_P103_1", status: "APPROVED", lmsStatus: "SUBMITTED" },
        { subId: "SUB_P103_VER", stuId: "STU_P103_2", status: "VERIFIED", lmsStatus: "MARKED" },
        {
          subId: "SUB_P103_PV",
          stuId: "STU_P103_3",
          status: "PENDING_VERIFICATION",
          lmsStatus: "SUBMITTED",
        },
      ];

      for (const c of cases) {
        studentRepo.upsert({
          classId: cid,
          studentId: c.stuId,
          fullName: `Học viên ${c.stuId}`,
          isActive: 1,
        });
        const baseRec = {
          submissionId: c.subId,
          classId: cid,
          sessionId: sessId,
          studentId: c.stuId,
          originalFileName: "hw2.py",
          localFilePath: path.join(tempHwDir, `${c.subId}.py`),
          fileHash: fh,
          parseStatus: "PARSED" as const,
          decision: "GRADE" as const,
          calculatedScore: 88,
          teacherOverrideScore: 88,
          criteriaGradesJson: critJson,
          feedbackHtml: "<p>Nhận xét ổn định từ v3.9.18.</p>",
          lmsSubmittedCount: 1,
          lmsSubmittedAt: "2026-12-09T10:00:00.000Z",
          lmsAttachmentsFingerprint: fp,
          lmsSubmissionStatus: c.lmsStatus,
        };

        // Compute independent v3.9.18 hash (with lmsSubmissionStatus included) and verify it matches exported helper
        const independentLegacyHash = crypto
          .createHash("sha256")
          .update(
            JSON.stringify({
              submissionId: baseRec.submissionId,
              studentId: baseRec.studentId,
              classId: baseRec.classId,
              sessionId: baseRec.sessionId,
              fileHash: baseRec.fileHash,
              decision: baseRec.decision,
              effectiveScore: 88,
              criteriaGradesJson: baseRec.criteriaGradesJson,
              feedbackHtml: baseRec.feedbackHtml,
              lmsSubmittedCount: 1,
              lmsSubmittedAt: baseRec.lmsSubmittedAt,
              lmsAttachmentsFingerprint: fp,
              lmsSubmissionStatus: c.lmsStatus,
            })
          )
          .digest("hex");
        const helperLegacyHash = computeLegacyV3918HomeworkContentHash(baseRec);
        assert.equal(helperLegacyHash, independentLegacyHash, "[P1-03] computeLegacyV3918HomeworkContentHash phải khớp công thức v3.9.18");
        assert.notEqual(
          helperLegacyHash,
          computeHomeworkContentHash(baseRec),
          "[P1-03] Hash v3.9.18 và v3.9.21 phải thực sự khác nhau để kiểm chứng tương thích ngược"
        );

        // Seed directly into DB as legacy v3.9.18 row
        homeworkSubmissionRepo.upsert({
          ...baseRec,
          status: "WAITING_APPROVAL",
        });
        getDb()
          .prepare(
            `UPDATE homework_submissions
             SET status = ?, contentHash = ?, verifiedAt = ?
             WHERE submissionId = ?`
          )
          .run(
            c.status,
            helperLegacyHash,
            c.status === "VERIFIED" ? "2026-12-09T11:00:00.000Z" : null,
            c.subId
          );

        const loadedBefore = homeworkSubmissionRepo.findBySubmissionId(c.subId)!;
        assert.equal(
          verifyHomeworkContentIntegrity(loadedBefore),
          true,
          `[P1-03] Bản ghi legacy ${c.status} phải pass verifyHomeworkContentIntegrity!`
        );

        // Upsert unchanged in v3.9.21 -> MUST retain exact status and pass integrity!
        homeworkSubmissionRepo.upsert({
          ...baseRec,
          status: c.status,
          contentHash: helperLegacyHash,
        });
        const afterUnchanged = homeworkSubmissionRepo.findBySubmissionId(c.subId)!;
        assert.equal(
          afterUnchanged.status,
          c.status,
          `[P1-03] Upsert không đổi trên dòng legacy ${c.status} không được hạ trạng thái!`
        );
        assert.equal(verifyHomeworkContentIntegrity(afterUnchanged), true);
      }

      // Legitimate post-write LMS status transition (SUBMITTED -> MARKED) on legacy PENDING_VERIFICATION row -> preserves status & upgrades hash!
      const pvBeforeMarked = homeworkSubmissionRepo.findBySubmissionId("SUB_P103_PV")!;
      homeworkSubmissionRepo.upsert({
        ...pvBeforeMarked,
        lmsSubmissionStatus: "MARKED",
      });
      const pvAfterMarked = homeworkSubmissionRepo.findBySubmissionId("SUB_P103_PV")!;
      assert.equal(
        pvAfterMarked.status,
        "PENDING_VERIFICATION",
        "[P1-03] Chuyển SUBMITTED -> MARKED trên dòng legacy PENDING_VERIFICATION phải giữ nguyên trạng thái!"
      );
      assert.equal(verifyHomeworkContentIntegrity(pvAfterMarked), true);

      // Mutating score / feedback / lmsSubmittedCount MUST still demote per Rule 4!
      const appRow = homeworkSubmissionRepo.findBySubmissionId("SUB_P103_APP")!;
      homeworkSubmissionRepo.upsert({ ...appRow, teacherOverrideScore: 70 });
      const appDemoted = homeworkSubmissionRepo.findBySubmissionId("SUB_P103_APP")!;
      assert.equal(appDemoted.status, "WAITING_APPROVAL", "[P1-03] Sửa điểm phải hạ về WAITING_APPROVAL");
      assert.equal(appDemoted.contentHash, "");

      const verRow = homeworkSubmissionRepo.findBySubmissionId("SUB_P103_VER")!;
      homeworkSubmissionRepo.upsert({ ...verRow, feedbackHtml: "<p>Đã sửa nhận xét mới.</p>" });
      const verDemoted = homeworkSubmissionRepo.findBySubmissionId("SUB_P103_VER")!;
      assert.equal(verDemoted.status, "WAITING_APPROVAL", "[P1-03] Sửa nhận xét phải hạ về WAITING_APPROVAL");
      assert.equal(verDemoted.contentHash, "");

      const pvRow = homeworkSubmissionRepo.findBySubmissionId("SUB_P103_PV")!;
      homeworkSubmissionRepo.upsert({ ...pvRow, lmsSubmittedCount: 2 });
      const pvDemoted = homeworkSubmissionRepo.findBySubmissionId("SUB_P103_PV")!;
      assert.equal(pvDemoted.status, "WAITING_APPROVAL", "[P1-03] Thay đổi lmsSubmittedCount phải hạ về WAITING_APPROVAL");
      assert.equal(pvDemoted.contentHash, "");
    }
    console.log("  -> PASS [A3921-P1-03].");

    // =========================================================================
    // [A3921-P1-04] Stop -> Resume Emergency Stop Gate DURING resolveStudentDemoLaunchTargets
    // =========================================================================
    console.log("\n[A3921-P1-04] Kiểm tra Stop -> Resume giữa lúc resolveStudentDemoLaunchTargets chặn 100% GX deploy (HTTP 409)...");
    {
      const cid = "VT-C4K-GI94";
      const stuId = "STU_P104_01";
      const stuDir = path.join(tempSpckRoot, "GI94", "Phạm Gia Bảo");
      fs.mkdirSync(stuDir, { recursive: true });
      fs.writeFileSync(path.join(stuDir, "bao_game.yyz"), makeYyzWithMarker("P104_STOP_EPOCH", "BaoGame"));

      saveRunningClasses([
        { classCode: cid, courseName: "GI - Game Creator Intensive", status: "Running" },
      ]);
      studentRepo.upsert({ classId: cid, studentId: stuId, fullName: "Phạm Gia Bảo", isActive: 1 });
      spckUploadRepo.upsert({
        classId: cid,
        studentId: stuId,
        localFolderPath: stuDir,
        isConfirmedByTeacher: 1,
        matchScore: 1,
        projectTitle: "Game Chiến Binh Vũ Trụ",
        baseProjectTitle: "Game Chiến Binh Vũ Trụ",
        attachmentsJson: JSON.stringify([path.join(stuDir, "bao_game.yyz")]),
        screenshotsJson: "[]",
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
        status: "WAITING_APPROVAL",
      });
      writeStoredGxGamesAuth({
        accessToken: "mock_p104_access",
        refreshToken: "mock_p104_refresh",
        expiresAt: Date.now() + 3_600_000,
        selectedStudioId: "studio-mindx-1",
        selectedStudioName: "MindX Studio",
        updatedAt: new Date().toISOString(),
      });

      taskQueue.resumeQueue();
      let deployCallCount = 0;
      SpckGxGamesDeployer.deployClassGameMakerToGxGames = async () => {
        deployCallCount++;
        throw new Error("MUST NEVER CALL deployClassGameMakerToGxGames AFTER STOP->RESUME!");
      };

      let firedStopResume = false;
      demoDayRepo.findByClass = ((targetCid: string) => {
        if (!firedStopResume && targetCid.toUpperCase() === cid) {
          firedStopResume = true;
          taskQueue.stopQueue();
          taskQueue.resumeQueue();
        }
        return origDemoDayFindByClass(targetCid);
      }) as typeof demoDayRepo.findByClass;

      try {
        const res = await demoPreflightPost(
          localReq("http://127.0.0.1:3000/api/demo-day/preflight", {
            action: "QUICK_REFRESH_STUDENT",
            classId: cid,
            studentId: stuId,
            syncGxGames: true,
          })
        );
        assert.equal(firedStopResume, true, "[P1-04] Hook Stop->Resume trong resolveStudentDemoLaunchTargets phải đã chạy");
        assert.equal(taskQueue.getStatus().isStopped, false, "[P1-04] Queue đã resume lại trước khi resolveStudentDemoLaunchTargets trả về");
        assert.equal(res.status, 409, "[P1-04] QUICK_REFRESH_STUDENT phải trả HTTP 409 khi stopEpoch đổi giữa lúc resolve!");
        assert.equal(deployCallCount, 0, "[P1-04] Phải có ĐÚNG 0 lời gọi SpckGxGamesDeployer.deployClassGameMakerToGxGames!");
      } finally {
        demoDayRepo.findByClass = origDemoDayFindByClass;
        SpckGxGamesDeployer.deployClassGameMakerToGxGames = origDeployGx;
      }

      // Direct defense-in-depth check on `expectedStopEpoch` inside SpckGxGamesDeployer
      const staleEpoch = taskQueue.getStopEpoch();
      taskQueue.stopQueue();
      taskQueue.resumeQueue();
      let packagerCalls = 0;
      await assert.rejects(
        () =>
          SpckGxGamesDeployer.deployClassGameMakerToGxGames({
            classId: cid,
            studioId: "studio-mindx-1",
            studentIds: [stuId],
            expectedStopEpoch: staleEpoch,
            packagerFn: async () => {
              packagerCalls++;
              throw new Error("Packager must never run when expectedStopEpoch is stale!");
            },
          }),
        /Dừng khẩn cấp|Stop Bot/i,
        "[P1-04] expectedStopEpoch cũ phải dừng khẩn cấp ngay lập tức!"
      );
      assert.equal(packagerCalls, 0, "[P1-04] expectedStopEpoch cũ phải chặn ngay từ bước đóng gói (0 packager calls)");
    }
    console.log("  -> PASS [A3921-P1-04].");

    // =========================================================================
    // [A3921-P1-07] Never Advance draftVersion / _knownVerMap Without Matching Content
    // =========================================================================
    console.log("\n[A3921-P1-07] Kiểm tra page.tsx + useSpckWorkflow.ts thật + API thật (SPCK & Session 14 Eval conflict)...");
    {
      const cid = "VT-C4K-GI95";
      const s1 = "STU_P107_S1";
      const s2 = "STU_P107_S2";
      const dir1 = path.join(tempSpckRoot, "GI95", "Lê Hoàng Minh");
      const dir2 = path.join(tempSpckRoot, "GI95", "Vũ Thảo Nhi");
      fs.mkdirSync(dir1, { recursive: true });
      fs.mkdirSync(dir2, { recursive: true });
      fs.writeFileSync(path.join(dir1, "minh.yyz"), makeYyzWithMarker("P107_S1", "MinhGame"));
      fs.writeFileSync(path.join(dir2, "nhi.yyz"), makeYyzWithMarker("P107_S2", "NhiGame"));

      getDb()
        .prepare(
          `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, 14, '2026-12-13')`
        )
        .run(`${cid}_SESS_14`, cid, cid);
      studentRepo.upsert({ classId: cid, studentId: s1, fullName: "Lê Hoàng Minh", isActive: 1 });
      studentRepo.upsert({ classId: cid, studentId: s2, fullName: "Vũ Thảo Nhi", isActive: 1 });

      for (const [sid, sdir, title] of [
        [s1, dir1, "Phiêu Lưu Không Gian"],
        [s2, dir2, "Nông Trại Vui Vẻ"],
      ] as const) {
        spckUploadRepo.upsert({
          classId: cid,
          studentId: sid,
          localFolderPath: sdir,
          isConfirmedByTeacher: 1,
          matchScore: 1,
          projectTitle: title,
          baseProjectTitle: title,
          attachmentsJson: JSON.stringify([path.join(sdir, sid === s1 ? "minh.yyz" : "nhi.yyz")]),
          screenshotsJson: "[]",
          youtubeUrlsJson: "[]",
          relatedLinksJson: "[]",
          status: "WAITING_APPROVAL",
        });
        // Bump SPCK draftVersion to 4
        for (let step = 1; step <= 3; step++) {
          spckSessionRepo.saveSessionDraft({
            classId: cid,
            studentId: sid,
            sessionNumber: 14,
            projectTitle: title,
            teacherComment: `TAB_A_OLD_COMMENT_${sid}_v${step + 1}`,
            teacherNote: `Ghi chú cũ ${sid}`,
            quickTagsJson: JSON.stringify(["🗣️ Trình bày tự tin, to rõ, mạch lạc"]),
            draftStatus: "WAITING_APPROVAL",
          });
        }
        assert.equal(spckSessionRepo.findOne(cid, sid, 14)!.draftVersion, 4);

        // Bump Session 14 Eval draftVersion to 4
        for (let step = 1; step <= 3; step++) {
          session14EvalRepo.saveDraft({
            classId: cid,
            studentId: sid,
            demoRawTotalScore: 4.25,
            demoScores: {
              algorithm: 1.375,
              creativity: 0.875,
              communication: 0.5,
              problemSolving: 0.75,
              computerSkills: 0.75,
            },
            learnedFromMindx: `TAB_A_OLD_S14_${sid}_v${step + 1}`,
            suggestionsFromMindx: `Gợi ý cũ ${sid}`,
            futureDirection: `Định hướng cũ ${sid}`,
            teacherNote: `Note S14 cũ ${sid}`,
          });
        }
        assert.equal(session14EvalRepo.findOne(cid, sid)!.draftVersion, 4);
      }

      // Reset global cross-render maps before running Tab A VM harness
      delete (globalThis as any).__spckLatestKnownDraftVersionByRow;
      delete (globalThis as any).__spckInFlightRowSavePromises;
      delete (globalThis as any).__s14EvalRuntime;
      delete (globalThis as any).__s14LatestRenderedClassId;

      const pageSrc = fs.readFileSync(path.join(ROOT, "src", "app", "final-project", "page.tsx"), "utf8");
      const wfSrc = fs.readFileSync(
        path.join(ROOT, "src", "components", "final-project", "useSpckWorkflow.ts"),
        "utf8"
      );
      const pageCut = /\r?\n  return \(\r?\n/.exec(pageSrc);
      assert.ok(pageCut && pageCut.index > 0, "[P1-07] Không tìm thấy điểm return JSX trong page.tsx");

      const wfJs = esbuild.transformSync(stripImportsAndExportsForVm(wfSrc), {
        loader: "ts",
        target: "es2022",
      }).code;

      const pageTs =
        stripImportsAndExportsForVm(pageSrc.slice(0, pageCut.index)) +
        `\n  return {\n` +
        `    selectedClassId, setSelectedClassId,\n` +
        `    selectedSessionNumber, setSelectedSessionNumber,\n` +
        `    rows, setRows,\n` +
        `    session14Evals, setSession14Evals,\n` +
        `    bannerMessage,\n` +
        `    persistRowDraft,\n` +
        `    handleGenerateAiComments,\n` +
        `    workflow,\n` +
        `    latestKnownDraftVersionByRow,\n` +
        `  };\n` +
        `}\n` +
        `globalThis.__renderSpckPage = () => FinalProjectPage();\n`;
      const pageJs = esbuild.transformSync(pageTs, { loader: "tsx", target: "es2022" }).code;

      const pageHooks = createMiniReactHooksRuntime();
      const networkLog: Array<{ path: string; status: number; body: any }> = [];
      const tabAFetch = async (input: string, init?: any) => {
        const u = new URL(String(input), "http://127.0.0.1:3000");
        const method = String(init?.method || "GET").toUpperCase();
        const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
        let res: Response;
        if (u.pathname === "/api/spck/generate-ai") {
          res = await spckGenerateAiPost(localReq(u.toString(), parsedBody, method));
        } else if (u.pathname === "/api/spck/save-draft") {
          res = await spckSaveDraftPost(localReq(u.toString(), parsedBody, method));
        } else if (u.pathname === "/api/spck/session14-eval/generate-ai") {
          res = await s14EvalGenerateAiPost(localReq(u.toString(), parsedBody, method));
        } else if (u.pathname === "/api/spck/session14-eval") {
          res = await s14EvalPost(localReq(u.toString(), parsedBody, method));
        } else {
          res = Response.json({ success: true });
        }
        const json = await res.json();
        networkLog.push({ path: u.pathname, status: res.status, body: parsedBody });
        return Response.json(json, { status: res.status });
      };

      const vmGlobal: Record<string, any> = {
        console,
        fetch: tabAFetch,
        Response,
        Request,
        URL,
        URLSearchParams,
        setTimeout,
        clearTimeout,
        window: {
          confirm: () => false,
          localStorage: { getItem: () => null, setItem: () => {} },
        },
        navigator: { clipboard: { writeText: async () => {} } },
        React: {},
        useState: pageHooks.useState,
        useEffect: pageHooks.useEffect,
        useRef: pageHooks.useRef,
        useCallback: pageHooks.useCallback,
        useMemo: pageHooks.useMemo,
        spckUiHelpersModule: spckUiHelpers,
        ...spckUiHelpers,
        ...spckTypes,
      };
      const spckVmCtx = vm.createContext(vmGlobal);
      vm.runInContext(wfJs, spckVmCtx);
      vm.runInContext(pageJs, spckVmCtx);

      const renderSpck = () => {
        pageHooks.resetCursor();
        return (spckVmCtx as any).__renderSpckPage();
      };

      const makeUiRow = (sid: string, sdir: string, title: string) => ({
        folderName: path.basename(sdir),
        folderPath: sdir,
        assignedStudentId: sid,
        matchScore: 1,
        requiresManualConfirmation: false,
        isConfirmedByTeacher: true,
        warningReasons: [],
        projectTitle: title,
        baseProjectTitle: title,
        thumbnailPath: "",
        screenshots: [],
        attachments: [path.join(sdir, sid === s1 ? "minh.yyz" : "nhi.yyz")],
        youtubeUrlsText: "",
        relatedLinksText: "",
        quickTags: ["🗣️ Trình bày tự tin, to rõ, mạch lạc"],
        teacherNote: `Ghi chú cũ ${sid}`,
        includePresentation: true,
        teacherComment: `TAB_A_OLD_COMMENT_${sid}_v4`,
        contentHash: "",
        status: "WAITING_APPROVAL",
        draftVersion: 4,
        isDirty: false,
      });

      const makeUiS14Eval = (sid: string, fullName: string) => ({
        classId: cid,
        studentId: sid,
        fullName,
        competencyScores: {
          knowledgeSelfStudy: 4,
          knowledgeInClass: 4,
          skillCommunication: 4,
          skillComputerUse: 4,
          skillProblemSolving: 4,
          skillCreativity: 4,
          skillComputational: 4,
          attitudeHomework: 4,
          attitudeInClass: 4,
        },
        competencyTotalScore: 4,
        demoScores: {
          algorithm: 1.375,
          creativity: 0.875,
          communication: 0.5,
          problemSolving: 0.75,
          computerSkills: 0.75,
        },
        demoTotalScore: 4.25,
        demoRawTotalScore: 4.25,
        learnedFromMindx: `TAB_A_OLD_S14_${sid}_v4`,
        suggestionsFromMindx: `Gợi ý cũ ${sid}`,
        futureDirection: `Định hướng cũ ${sid}`,
        awardRanking: "",
        quickTags: ["🗣️ Trình bày tự tin, to rõ, mạch lạc"],
        teacherNote: `Note S14 cũ ${sid}`,
        status: "WAITING_APPROVAL",
        contentHash: "",
        draftVersion: 4,
      });

      let p = renderSpck();
      p.setSelectedClassId(cid);
      p.setSelectedSessionNumber(14);
      p.setRows([
        makeUiRow(s1, dir1, "Phiêu Lưu Không Gian"),
        makeUiRow(s2, dir2, "Nông Trại Vui Vẻ"),
      ]);
      p.setSession14Evals([
        makeUiS14Eval(s1, "Lê Hoàng Minh"),
        makeUiS14Eval(s2, "Vũ Thảo Nhi"),
      ]);
      p = renderSpck();

      // Tab B saves v5 for BOTH S1 and S2 on SPCK + Session 14 Eval directly against real API!
      for (const [sid, sdir, title] of [
        [s1, dir1, "Phiêu Lưu Không Gian"],
        [s2, dir2, "Nông Trại Vui Vẻ"],
      ] as const) {
        const tbSpck = await spckSaveDraftPost(
          localReq("http://127.0.0.1:3000/api/spck/save-draft", {
            classId: cid,
            studentId: sid,
            sessionNumber: 14,
            expectedVersion: 4,
            localFolderPath: sdir,
            isConfirmedByTeacher: true,
            projectTitle: title,
            teacherComment: `TAB_B_NEW_COMMENT_${sid}_v5`,
            teacherNote: `Ghi chú Tab B ${sid}`,
            quickTags: ["🗣️ Trình bày tự tin, to rõ, mạch lạc"],
            draftSeq: 1,
            clientSessionId: "TAB_B_SPCK",
          })
        );
        assert.equal(tbSpck.status, 200);
        assert.equal(spckSessionRepo.findOne(cid, sid, 14)!.draftVersion, 5);

        const tbS14 = await s14EvalPost(
          localReq("http://127.0.0.1:3000/api/spck/session14-eval", {
            action: "save_draft",
            classId: cid,
            studentId: sid,
            expectedVersion: 4,
            learnedFromMindx: `TAB_B_NEW_S14_${sid}_v5`,
            suggestionsFromMindx: `Gợi ý Tab B ${sid}`,
            futureDirection: `Định hướng Tab B ${sid}`,
          })
        );
        assert.equal(tbS14.status, 200);
        assert.equal(session14EvalRepo.findOne(cid, sid)!.draftVersion, 5);
      }

      // (a) Tab A calls SPCK AI for S1 ONLY (targetFolderPaths=[dir1], expectedVersion=4) -> conflict!
      networkLog.length = 0;
      await p.handleGenerateAiComments([dir1], { allowOverwriteVerified: false, skipConfirm: true });
      p = renderSpck();
      assert.ok(
        networkLog.some((n) => n.path === "/api/spck/generate-ai"),
        "[P1-07a] handleGenerateAiComments phải thực sự gọi /api/spck/generate-ai cho S1!"
      );

      const s1RowAfterAi = p.rows.find((r: any) => r.assignedStudentId === s1);
      const s2RowAfterAi = p.rows.find((r: any) => r.assignedStudentId === s2);
      assert.equal(
        s1RowAfterAi.draftVersion,
        4,
        "[P1-07a] Khi AI bị xung đột, Tab A PHẢI giữ nguyên S1 draftVersion === 4 (không tự nâng lên 5)!"
      );
      assert.equal(
        s1RowAfterAi.hasVersionConflict,
        true,
        "[P1-07a] Khi AI bị xung đột, S1 phải bật cờ hasVersionConflict === true!"
      );
      const s1Key = `${cid}::S14::${dir1}`;
      const s2Key = `${cid}::S14::${dir2}`;
      assert.notEqual(
        p.latestKnownDraftVersionByRow.get(s1Key),
        5,
        "[P1-07a] _knownVerMap cho S1 không được nhảy lên 5 sau xung đột AI!"
      );

      // Auto-save on conflicted S1 MUST be blocked (0 network calls to save-draft)!
      const saveDraftCallsBeforeAuto = networkLog.filter((n) => n.path === "/api/spck/save-draft").length;
      const autoRes = await p.persistRowDraft(
        s1RowAfterAi,
        { teacherNote: "Note tự lưu khi đang xung đột" },
        14,
        { isAutoSave: true }
      );
      assert.equal(autoRes, false, "[P1-07a] Auto-save trên dòng đang hasVersionConflict phải bị chặn (trả false)!");
      assert.equal(
        networkLog.filter((n) => n.path === "/api/spck/save-draft").length,
        saveDraftCallsBeforeAuto,
        "[P1-07a] Auto-save trên dòng xung đột không được bắn request /api/spck/save-draft!"
      );

      // Manual save of note-only on S1 sends old comment with expectedVersion=4 -> HTTP 409, Tab B's comment preserved 100%!
      const manualS1Ok = await p.persistRowDraft(
        s1RowAfterAi,
        { teacherNote: "Lưu tay chỉ sửa ghi chú S1" },
        14
      );
      assert.equal(manualS1Ok, false, "[P1-07a] Lưu tay với expectedVersion=4 phải thất bại HTTP 409!");
      const lastS1SaveCall = networkLog.filter((n) => n.path === "/api/spck/save-draft").pop()!;
      assert.equal(lastS1SaveCall.status, 409);
      assert.equal(lastS1SaveCall.body.expectedVersion, 4);
      assert.equal(
        spckSessionRepo.findOne(cid, s1, 14)!.teacherComment,
        `TAB_B_NEW_COMMENT_${s1}_v5`,
        "[P1-07a] Nhận xét v5 của Tab B cho S1 phải được bảo toàn 100%!"
      );
      p = renderSpck();
      assert.equal(
        p.rows.find((r: any) => r.assignedStudentId === s1).draftVersion,
        4,
        "[P1-07a] Sau HTTP 409 trên dòng bẩn/xung đột, S1 vẫn giữ draftVersion === 4!"
      );

      // (b) Student 2 (NOT in Tab A's AI batch, edited by Tab B to v5) -> Tab A MUST NOT silently bump S2's version!
      assert.equal(
        s2RowAfterAi.draftVersion,
        4,
        "[P1-07b] Học viên S2 không nằm trong lô AI của Tab A tuyệt đối không được âm thầm nâng draftVersion lên 5!"
      );
      assert.notEqual(
        p.latestKnownDraftVersionByRow.get(s2Key),
        5,
        "[P1-07b] _knownVerMap cho S2 không được âm thầm nhảy lên 5!"
      );
      const manualS2Ok = await p.persistRowDraft(
        s2RowAfterAi,
        { teacherNote: "Tab A sửa ghi chú S2" },
        14
      );
      assert.equal(manualS2Ok, false, "[P1-07b] Lưu tay S2 từ Tab A phải bị HTTP 409!");
      const lastS2SaveCall = networkLog.filter((n) => n.path === "/api/spck/save-draft").pop()!;
      assert.equal(lastS2SaveCall.status, 409);
      assert.equal(lastS2SaveCall.body.expectedVersion, 4);
      assert.equal(
        spckSessionRepo.findOne(cid, s2, 14)!.teacherComment,
        `TAB_B_NEW_COMMENT_${s2}_v5`,
        "[P1-07b] Nhận xét v5 của Tab B cho S2 phải được bảo toàn 100%!"
      );

      // (c) Same invariant check for Session 14 Eval conflict (real useSpckWorkflow.ts + real /api/spck/session14-eval*)
      networkLog.length = 0;
      await p.workflow.handleGenerateSession14EvalAi([s1], {
        allowOverwriteVerified: false,
        skipConfirm: true,
      });
      p = renderSpck();

      const s1EvalAfter = p.session14Evals.find((e: any) => e.studentId === s1);
      const s2EvalAfter = p.session14Evals.find((e: any) => e.studentId === s2);
      assert.equal(
        s1EvalAfter.draftVersion,
        4,
        "[P1-07c] Session 14 Eval S1 khi CONFLICT phải giữ nguyên draftVersion === 4!"
      );
      assert.equal(
        s1EvalAfter.hasVersionConflict,
        true,
        "[P1-07c] Session 14 Eval S1 khi CONFLICT phải bật hasVersionConflict === true!"
      );
      assert.equal(
        s2EvalAfter.draftVersion,
        4,
        "[P1-07c] Session 14 Eval S2 ngoài lô AI không được âm thầm nâng draftVersion lên 5!"
      );

      // Auto-save on conflicted Session 14 Eval S1 MUST be blocked (0 network calls)!
      const s14SaveCallsBeforeAuto = networkLog.filter((n) => n.path === "/api/spck/session14-eval").length;
      const s1EvalAutoSave = await p.workflow.handleSaveSession14EvalDraft(
        s1,
        { teacherNote: "Auto-save S14 bị khóa khi xung đột" },
        { isAutoSave: true }
      );
      assert.equal(s1EvalAutoSave.success, false);
      assert.equal(s1EvalAutoSave.conflict, true);
      assert.equal(
        networkLog.filter((n) => n.path === "/api/spck/session14-eval").length,
        s14SaveCallsBeforeAuto,
        "[P1-07c] Auto-save trên Session 14 Eval xung đột không được gọi /api/spck/session14-eval!"
      );

      // Manual save on S1 and S2 from Tab A -> BOTH must hit HTTP 409 and preserve Tab B's v5 letters 100%!
      const s1EvalSave = await p.workflow.handleSaveSession14EvalDraft(s1, {
        teacherNote: "Tab A sửa note S14 S1",
      });
      assert.equal(s1EvalSave.success, false);
      assert.equal(s1EvalSave.conflict, true);
      assert.equal(
        session14EvalRepo.findOne(cid, s1)!.learnedFromMindx,
        `TAB_B_NEW_S14_${s1}_v5`,
        "[P1-07c] Thư S14 v5 của Tab B cho S1 phải được bảo toàn 100%!"
      );

      const s2EvalSave = await p.workflow.handleSaveSession14EvalDraft(s2, {
        teacherNote: "Tab A sửa note S14 S2",
      });
      assert.equal(s2EvalSave.success, false);
      assert.equal(s2EvalSave.conflict, true);
      assert.equal(
        session14EvalRepo.findOne(cid, s2)!.learnedFromMindx,
        `TAB_B_NEW_S14_${s2}_v5`,
        "[P1-07c] Thư S14 v5 của Tab B cho S2 phải được bảo toàn 100%!"
      );
    }
    console.log("  -> PASS [A3921-P1-07].");

    // =========================================================================
    // [A3921-P1-08] Strict Per-Student allowOverwriteVerified (NO Batch Fallback!) + Mid-Batch Race + Atomic SQLite CAS
    // =========================================================================
    console.log("\n[A3921-P1-08] Kiểm tra KHÔNG fallback batch allowOverwriteVerified, duyệt S2 giữa lô & SQLite CAS...");
    {
      const cid = "VT-C4K-GI96";
      const s1 = "STU_P108_S1";
      const s2 = "STU_P108_S2";
      const dir1 = path.join(tempSpckRoot, "GI96", "Ngô Minh Khang");
      const dir2 = path.join(tempSpckRoot, "GI96", "Đỗ Bảo Ngọc");
      fs.mkdirSync(dir1, { recursive: true });
      fs.mkdirSync(dir2, { recursive: true });
      fs.writeFileSync(path.join(dir1, "s1.yyz"), makeYyzWithMarker("P108_S1", "KhangGame"));
      fs.writeFileSync(path.join(dir2, "s2.yyz"), makeYyzWithMarker("P108_S2", "NgocGame"));

      getDb()
        .prepare(
          `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, 14, '2026-12-13')`
        )
        .run(`${cid}_SESS_14`, cid, cid);
      studentRepo.upsert({ classId: cid, studentId: s1, fullName: "Ngô Minh Khang", isActive: 1 });
      studentRepo.upsert({ classId: cid, studentId: s2, fullName: "Đỗ Bảo Ngọc", isActive: 1 });

      const p108Thumb = path.join(tempConfigDir, "default-spck-thumbnail.png");
      for (const [sid, sdir, title] of [
        [s1, dir1, "Hành Trình Sao Hỏa"],
        [s2, dir2, "Lâu Đài Pha Lê"],
      ] as const) {
        spckUploadRepo.upsert({
          classId: cid,
          studentId: sid,
          localFolderPath: sdir,
          isConfirmedByTeacher: 1,
          matchScore: 1,
          projectTitle: title,
          baseProjectTitle: title,
          thumbnailPath: p108Thumb,
          attachmentsJson: JSON.stringify([path.join(sdir, sid === s1 ? "s1.yyz" : "s2.yyz")]),
          screenshotsJson: JSON.stringify([p108Thumb]),
          youtubeUrlsJson: "[]",
          relatedLinksJson: "[]",
          status: "WAITING_APPROVAL",
        });
        spckSessionRepo.saveSessionDraft({
          classId: cid,
          studentId: sid,
          sessionNumber: 14,
          localFolderPath: sdir,
          isConfirmedByTeacher: 1,
          projectTitle: title,
          thumbnailPath: p108Thumb,
          screenshotsJson: JSON.stringify([p108Thumb]),
          teacherComment: `ORIGINAL_SPCK_${sid}`,
          teacherNote: `Note ${sid}`,
          quickTagsJson: JSON.stringify(["🗣️ Trình bày tự tin, to rõ, mạch lạc"]),
          draftStatus: "WAITING_APPROVAL",
        });
        session14EvalRepo.saveDraft({
          classId: cid,
          studentId: sid,
          competencyScores: {
            knowledgeSelfStudy: 5,
            knowledgeInClass: 4,
            skillCommunication: 5,
            skillComputerUse: 4,
            skillProblemSolving: 4,
            skillCreativity: 5,
            skillComputational: 4,
            attitudeHomework: 4,
            attitudeInClass: 5,
          },
          demoRawTotalScore: 4.13,
          demoScores: {
            algorithm: 1.5,
            creativity: 0.75,
            communication: 0.5,
            problemSolving: 0.63,
            computerSkills: 0.75,
          },
          learnedFromMindx: `Về kiến thức chuyên môn:\nORIGINAL_S14_LEARNED_${sid} nắm vững kiến thức GameMaker.\nKết quả đánh giá:\n- Điểm Demo: 4.13/5.0\n- Điểm Năng lực: 4.44/5.0\nVề kỹ năng mềm:\nTự tin thuyết trình.\nNhận xét cá nhân:\nRất tốt.`,
          suggestionsFromMindx: `ORIGINAL_S14_SUGG_${sid} tiếp tục phát huy tinh thần chủ động.`,
          futureDirection: `ORIGINAL_S14_FUTURE_${sid} sẵn sàng lên cấp độ tiếp theo.`,
          teacherNote: `Note S14 ${sid}`,
        });
      }

      // (c) Verify draftVersion + 1 on approve/verify + direct atomic SQLite CAS!
      const spckS1BeforeApp = spckSessionRepo.findOne(cid, s1, 14)!;
      const appSpckS1 = spckSessionRepo.approveSessionDraft(cid, s1, 14);
      assert.equal(appSpckS1.success, true);
      assert.equal(
        appSpckS1.record.draftVersion,
        spckS1BeforeApp.draftVersion + 1,
        "[P1-08c] spckSessionRepo.approveSessionDraft phải tăng draftVersion +1!"
      );
      spckUploadRepo.markVerified(cid, s1, appSpckS1.record.approvedContentHash, 14, "LMS_P108_S1");
      const spckS1Ver = spckSessionRepo.findOne(cid, s1, 14)!;
      assert.equal(spckS1Ver.draftStatus, "VERIFIED");
      assert.equal(
        spckS1Ver.draftVersion,
        appSpckS1.record.draftVersion + 1,
        "[P1-08c] recordSessionVerifiedFromUpload / markVerified phải tăng draftVersion +1!"
      );

      const s14S1BeforeApp = session14EvalRepo.findOne(cid, s1)!;
      const appS14S1 = session14EvalRepo.approveDraft(cid, s1);
      assert.equal(appS14S1.success, true);
      assert.equal(
        appS14S1.record.draftVersion,
        s14S1BeforeApp.draftVersion + 1,
        "[P1-08c] session14EvalRepo.approveDraft phải tăng draftVersion +1!"
      );
      session14EvalRepo.markVerified(cid, s1, appS14S1.record.contentHash);
      const s14S1Ver = session14EvalRepo.findOne(cid, s1)!;
      assert.equal(s14S1Ver.status, "VERIFIED");
      assert.equal(
        s14S1Ver.draftVersion,
        appS14S1.record.draftVersion + 1,
        "[P1-08c] session14EvalRepo.markVerified phải tăng draftVersion +1!"
      );

      // Direct atomic SQLite CAS checks on spckSessionRepo.saveSessionDraft & session14EvalRepo.saveDraft
      const casSpckBadStatus = spckSessionRepo.saveSessionDraft({
        classId: cid,
        studentId: s1,
        sessionNumber: 14,
        expectedVersion: spckS1Ver.draftVersion,
        expectedStatus: "WAITING_APPROVAL", // mismatch vs VERIFIED!
        teacherComment: "SHOULD_NOT_OVERWRITE_BAD_STATUS",
      });
      assert.equal(casSpckBadStatus.conflict, true, "[P1-08c MANDATORY #3] expectedStatus lệch phải trả conflict: true!");
      assert.equal(spckSessionRepo.findOne(cid, s1, 14)!.teacherComment, `ORIGINAL_SPCK_${s1}`);

      const casSpckBadHash = spckSessionRepo.saveSessionDraft({
        classId: cid,
        studentId: s1,
        sessionNumber: 14,
        expectedVersion: spckS1Ver.draftVersion,
        expectedStatus: "VERIFIED",
        expectedApprovedHash: "WRONG_HASH_123", // mismatch!
        teacherComment: "SHOULD_NOT_OVERWRITE_BAD_HASH",
      });
      assert.equal(casSpckBadHash.conflict, true, "[P1-08c MANDATORY #3] expectedApprovedHash lệch phải trả conflict: true!");
      assert.equal(spckSessionRepo.findOne(cid, s1, 14)!.teacherComment, `ORIGINAL_SPCK_${s1}`);

      const casSpckNoOptIn = spckSessionRepo.saveSessionDraft({
        classId: cid,
        studentId: s1,
        sessionNumber: 14,
        expectedVersion: spckS1Ver.draftVersion,
        expectedStatus: "VERIFIED",
        expectedApprovedHash: spckS1Ver.approvedContentHash,
        requireExplicitOverwriteForLocked: true,
        allowOverwriteVerified: false,
        teacherComment: "SHOULD_NOT_OVERWRITE_LOCKED",
      });
      assert.equal(casSpckNoOptIn.conflict, true, "[P1-08c] requireExplicitOverwriteForLocked + allowOverwriteVerified=false phải trả conflict!");
      assert.equal(spckSessionRepo.findOne(cid, s1, 14)!.teacherComment, `ORIGINAL_SPCK_${s1}`);

      const casS14BadStatus = session14EvalRepo.saveDraft({
        classId: cid,
        studentId: s1,
        expectedVersion: s14S1Ver.draftVersion,
        expectedStatus: "WAITING_APPROVAL", // mismatch vs VERIFIED!
        forceDemote: true,
        learnedFromMindx: "SHOULD_NOT_OVERWRITE_S14_STATUS",
      });
      assert.equal(casS14BadStatus.conflict, true, "[P1-08c MANDATORY #3] session14EvalRepo expectedStatus lệch phải trả conflict: true!");
      assert.ok(session14EvalRepo.findOne(cid, s1)!.learnedFromMindx.includes(`ORIGINAL_S14_LEARNED_${s1}`));

      const casS14BadHash = session14EvalRepo.saveDraft({
        classId: cid,
        studentId: s1,
        expectedVersion: s14S1Ver.draftVersion,
        expectedStatus: "VERIFIED",
        expectedContentHash: "WRONG_S14_HASH", // mismatch!
        forceDemote: true,
        learnedFromMindx: "SHOULD_NOT_OVERWRITE_S14_HASH",
      });
      assert.equal(casS14BadHash.conflict, true, "[P1-08c MANDATORY #3] session14EvalRepo expectedContentHash lệch phải trả conflict: true!");
      assert.ok(session14EvalRepo.findOne(cid, s1)!.learnedFromMindx.includes(`ORIGINAL_S14_LEARNED_${s1}`));

      // (a) MANDATORY #3 — NO batch-level fallback: top-level allowOverwriteVerified: true while student item omits it -> 0 Gemini calls!
      let geminiCalls = 0;
      GoogleGenerativeAI.prototype.getGenerativeModel = function () {
        return {
          generateContent: async () => {
            geminiCalls++;
            return {
              response: {
                text: () =>
                  JSON.stringify({
                    attitudeSummary: "SHOULD_NEVER_BE_CALLED",
                    productAndDesignEvaluation: "+ SHOULD_NEVER_BE_CALLED",
                    technicalApplicationEvaluation: "+ SHOULD_NEVER_BE_CALLED",
                    presentationEvaluation: "+ SHOULD_NEVER_BE_CALLED",
                  }),
              },
            };
          },
        } as any;
      };

      const noFallbackSpckRes = await spckGenerateAiPost(
        localReq("http://127.0.0.1:3000/api/spck/generate-ai", {
          classId: cid,
          sessionNumber: 14,
          allowOverwriteVerified: true, // top-level batch flag ONLY — student omits it!
          students: [
            {
              studentId: s1,
              expectedVersion: spckS1Ver.draftVersion,
              quickTags: ["🗣️ Trình bày tự tin, to rõ, mạch lạc"],
              teacherNote: "Cố tình không truyền cờ allowOverwriteVerified ở mức học viên.",
              includePresentation: true,
            },
          ],
        })
      );
      const noFallbackSpckJson = await noFallbackSpckRes.json();
      assert.equal(noFallbackSpckJson.success, true);
      assert.equal(
        geminiCalls,
        0,
        "[P1-08a MANDATORY #3] Cấm fallback top-level allowOverwriteVerified cho SPCK: phải có 0 lần gọi Gemini!"
      );
      assert.equal(noFallbackSpckJson.results[0].staleIgnored, true);
      assert.equal(spckSessionRepo.findOne(cid, s1, 14)!.draftStatus, "VERIFIED");
      assert.equal(spckSessionRepo.findOne(cid, s1, 14)!.teacherComment, `ORIGINAL_SPCK_${s1}`);

      const noFallbackS14Res = await s14EvalGenerateAiPost(
        localReq("http://127.0.0.1:3000/api/spck/session14-eval/generate-ai", {
          classId: cid,
          allowOverwriteVerified: true, // top-level batch flag ONLY — student omits it!
          students: [
            {
              studentId: s1,
              expectedVersion: s14S1Ver.draftVersion,
              teacherNote: "Cố tình không truyền cờ allowOverwriteVerified ở mức học viên S14.",
            },
          ],
        })
      );
      const noFallbackS14Json = await noFallbackS14Res.json();
      assert.equal(noFallbackS14Json.success, true);
      assert.equal(
        geminiCalls,
        0,
        "[P1-08a MANDATORY #3] Cấm fallback top-level allowOverwriteVerified cho Session 14 Eval: phải có 0 lần gọi Gemini!"
      );
      assert.equal(noFallbackS14Json.results[0].status, "CONFLICT");
      assert.equal(noFallbackS14Json.results[0].preservedExisting, true);
      assert.equal(session14EvalRepo.findOne(cid, s1)!.status, "VERIFIED");
      assert.ok(session14EvalRepo.findOne(cid, s1)!.learnedFromMindx.includes(`ORIGINAL_S14_LEARNED_${s1}`));

      // Also verify direct generator methods do NOT fallback to batch-level flag!
      const directNoFallbackSpck = await SpckCommentGenerator.generateBatchSpckComments(
        { classId: cid, sessionNumber: 14, allowOverwriteVerified: true },
        [
          {
            studentId: s1,
            fullName: "Ngô Minh Khang",
            quickTags: ["🗣️ Trình bày tự tin, to rõ, mạch lạc"],
            teacherNote: "Direct batch flag only",
            includePresentation: true,
          },
        ]
      );
      assert.equal(geminiCalls, 0);
      assert.equal(directNoFallbackSpck[0].staleIgnored, true);

      const directNoFallbackS14 = await Session14CourseSummaryGenerator.generateBatch(
        cid,
        [{ studentId: s1, fullName: "Ngô Minh Khang", teacherNote: "Direct batch flag only" }],
        { allowOverwriteVerified: true }
      );
      assert.equal(geminiCalls, 0);
      assert.equal(directNoFallbackS14[0].status, "CONFLICT");

      // (b) Two students (S1 VERIFIED with allowOverwriteVerified: true; S2 WAITING_APPROVAL with allowOverwriteVerified: false).
      //     While mock Gemini runs S1, another tab approves S2 (draftVersion increments!).
      //     When loop reaches S2 -> 0 Gemini calls for S2, S2 stays APPROVED with newly approved text, result reports 1 conflict!
      // --- Part B1: SPCK comment ---
      geminiCalls = 0;
      const spckS2BeforeRace = spckSessionRepo.findOne(cid, s2, 14)!;
      assert.equal(spckS2BeforeRace.draftStatus, "WAITING_APPROVAL");
      let approvedS2DuringS1 = false;
      GoogleGenerativeAI.prototype.getGenerativeModel = function () {
        return {
          generateContent: async () => {
            geminiCalls++;
            if (!approvedS2DuringS1) {
              approvedS2DuringS1 = true;
              spckSessionRepo.saveSessionDraft({
                classId: cid,
                studentId: s2,
                sessionNumber: 14,
                teacherComment: "S2_NEWLY_APPROVED_BY_OTHER_TAB",
                draftStatus: "WAITING_APPROVAL",
              });
              const appS2 = spckSessionRepo.approveSessionDraft(cid, s2, 14);
              assert.equal(appS2.success, true);
            }
            return {
              response: {
                text: () =>
                  JSON.stringify({
                    attitudeSummary: "S1 đã hoàn thiện dự án trọn vẹn và ổn định.",
                    productAndDesignEvaluation: "+ S1 thiết kế màn chơi và nhân vật rất sinh động.",
                    technicalApplicationEvaluation: "+ S1 có thể bổ sung thêm chế độ nhiều người chơi.",
                    presentationEvaluation: "+ S1 trình bày tự tin và giải đáp câu hỏi tốt.",
                  }),
              },
            };
          },
        } as any;
      };

      const raceSpckRes = await spckGenerateAiPost(
        localReq("http://127.0.0.1:3000/api/spck/generate-ai", {
          classId: cid,
          sessionNumber: 14,
          allowOverwriteVerified: true,
          students: [
            {
              studentId: s1,
              expectedVersion: spckS1Ver.draftVersion,
              expectedStatus: "VERIFIED",
              expectedApprovedHash: spckS1Ver.approvedContentHash,
              allowOverwriteVerified: true,
              quickTags: ["🗣️ Trình bày tự tin, to rõ, mạch lạc"],
              teacherNote: "GV xác nhận soạn lại S1 đã VERIFIED.",
              includePresentation: true,
            },
            {
              studentId: s2,
              expectedVersion: spckS2BeforeRace.draftVersion,
              expectedStatus: "WAITING_APPROVAL",
              allowOverwriteVerified: false,
              quickTags: ["🗣️ Trình bày tự tin, to rõ, mạch lạc"],
              teacherNote: "S2 lúc bấm nút đang WAITING_APPROVAL.",
              includePresentation: true,
            },
          ],
        })
      );
      const raceSpckJson = await raceSpckRes.json();
      assert.equal(raceSpckJson.success, true);
      assert.equal(
        geminiCalls,
        1,
        "[P1-08b SPCK] Chỉ gọi Gemini ĐÚNG 1 lần cho S1 (0 lần gọi Gemini cho S2 vừa được duyệt ở tab khác)!"
      );
      const spckOutS1 = raceSpckJson.results.find((r: any) => r.studentId === s1);
      const spckOutS2 = raceSpckJson.results.find((r: any) => r.studentId === s2);
      assert.equal(Boolean(spckOutS1.staleIgnored), false);
      assert.equal(spckOutS1.status, "WAITING_APPROVAL");
      assert.equal(spckOutS2.staleIgnored, true, "[P1-08b SPCK] S2 phải bị chặn staleIgnored=true!");
      assert.equal(
        Boolean(spckOutS2.skippedBecauseVerified),
        false,
        "[P1-08b SPCK] S2 phải được báo là xung đột (skippedBecauseVerified=false, 1 conflict)!"
      );
      const spckS2Final = spckSessionRepo.findOne(cid, s2, 14)!;
      assert.equal(spckS2Final.draftStatus, "APPROVED");
      assert.equal(spckS2Final.teacherComment, "S2_NEWLY_APPROVED_BY_OTHER_TAB");

      // --- Part B2: Session 14 3-part letter ---
      geminiCalls = 0;
      const s14S2BeforeRace = session14EvalRepo.findOne(cid, s2)!;
      assert.equal(s14S2BeforeRace.status, "WAITING_APPROVAL");
      let approvedS14S2DuringS1 = false;
      GoogleGenerativeAI.prototype.getGenerativeModel = function () {
        return {
          generateContent: async () => {
            geminiCalls++;
            if (!approvedS14S2DuringS1) {
              approvedS14S2DuringS1 = true;
              const curS2Eval = session14EvalRepo.findOne(cid, s2)!;
              session14EvalRepo.saveDraft({
                classId: cid,
                studentId: s2,
                learnedFromMindx:
                  `Về kiến thức chuyên môn:\nS2_NEWLY_APPROVED_LETTER_BY_OTHER_TAB hoàn thành tốt.\nKết quả đánh giá:\n- Điểm Demo: ${curS2Eval.demoTotalScore.toFixed(2)}/5.0\n- Điểm Năng lực: ${curS2Eval.competencyTotalScore.toFixed(2)}/5.0\nVề kỹ năng mềm:\nChủ động.\nNhận xét cá nhân:\nTiến bộ rõ rệt.`,
                suggestionsFromMindx: "S2_SUGG_APPROVED tiếp tục rèn luyện.",
                futureDirection: "S2_FUTURE_APPROVED sẵn sàng lên khóa kế tiếp.",
              });
              const appS14S2 = session14EvalRepo.approveDraft(cid, s2);
              assert.equal(appS14S2.success, true, `appS14S2 failed: ${appS14S2.error}`);
            }
            return {
              response: {
                text: () =>
                  JSON.stringify({
                    knowledgeParagraph1: "Trong khóa học, giáo viên ghi nhận STUDENT_SHORT_01 tiếp thu tốt kiến thức GameMaker.",
                    knowledgeParagraph2: "STUDENT_SHORT_01 cần tiếp tục rèn luyện kiểm thử các nhánh xử lý va chạm.",
                    knowledgeParagraph3: "Đối với dự án cuối khóa, STUDENT_SHORT_01 hoàn thiện đầy đủ màn chơi chính.",
                    softSkillsParagraph1: "STUDENT_SHORT_01 hợp tác tích cực cùng giáo viên trong quá trình làm dự án.",
                    softSkillsParagraph2: "Khi thuyết trình, STUDENT_SHORT_01 trình bày tự tin và mạch lạc.",
                    personalParagraph1: "Giáo viên đánh giá cao nỗ lực hoàn thiện sản phẩm của STUDENT_SHORT_01.",
                    personalParagraph2: "Giáo viên khuyến khích STUDENT_SHORT_01 duy trì tinh thần học tập tích cực.",
                    suggestionsFromMindx: "Giáo viên khuyến khích STUDENT_SHORT_01 tiếp tục luyện tập tư duy lập trình.",
                    futureDirection: "STUDENT_SHORT_01 sẵn sàng bước sang cấp độ tiếp theo trong lộ trình Game Creator.",
                  }),
              },
            };
          },
        } as any;
      };

      const raceS14Res = await s14EvalGenerateAiPost(
        localReq("http://127.0.0.1:3000/api/spck/session14-eval/generate-ai", {
          classId: cid,
          allowOverwriteVerified: true,
          students: [
            {
              studentId: s1,
              expectedVersion: s14S1Ver.draftVersion,
              expectedStatus: "VERIFIED",
              expectedContentHash: s14S1Ver.contentHash,
              allowOverwriteVerified: true,
              teacherNote: "GV xác nhận soạn lại Thư 3 phần cho S1.",
            },
            {
              studentId: s2,
              expectedVersion: s14S2BeforeRace.draftVersion,
              expectedStatus: "WAITING_APPROVAL",
              allowOverwriteVerified: false,
              teacherNote: "S2 lúc bấm nút đang WAITING_APPROVAL.",
            },
          ],
        })
      );
      const raceS14Json = await raceS14Res.json();
      assert.equal(raceS14Json.success, true);
      assert.equal(
        geminiCalls,
        1,
        "[P1-08b S14] Chỉ gọi Gemini ĐÚNG 1 lần cho S1 (0 lần gọi Gemini cho S2 vừa được duyệt ở tab khác)!"
      );
      const s14OutS1 = raceS14Json.results.find((r: any) => r.studentId === s1);
      const s14OutS2 = raceS14Json.results.find((r: any) => r.studentId === s2);
      assert.equal(
        s14OutS1.status,
        "SUCCESS",
        `[P1-08b S14] S1 phải SUCCESS, thực tế=${s14OutS1.status}, err=${s14OutS1.errorMessage}`
      );
      assert.equal(s14OutS2.status, "CONFLICT");
      assert.equal(s14OutS2.preservedExisting, true);
      assert.equal(
        Boolean(s14OutS2.skippedBecauseVerified),
        false,
        "[P1-08b S14] S2 phải báo xung đột (skippedBecauseVerified=false, 1 conflict)!"
      );
      const s14S2Final = session14EvalRepo.findOne(cid, s2)!;
      assert.equal(s14S2Final.status, "APPROVED");
      assert.ok(s14S2Final.learnedFromMindx.includes("S2_NEWLY_APPROVED_LETTER_BY_OTHER_TAB"));
    }
    console.log("  -> PASS [A3921-P1-08].");

    // =========================================================================
    // [A3921-P2-01] GX.games Published Version Verification (Mismatch & Missing Version)
    // =========================================================================
    console.log("\n[A3921-P2-01] Kiểm tra xác minh phiên bản GX.games (publish_version_mismatch & publish_version_unverified)...");
    {
      // Direct unit assertions on evaluateGxPublishState
      const evalMismatch = evaluateGxPublishState(
        { published: true, version: "1.0.0.0" },
        "1.0.6.0"
      );
      assert.equal(evalMismatch.confirmedPublished, false);
      assert.equal(evalMismatch.versionMismatch, true);
      assert.equal(evalMismatch.versionConfirmed, false);
      assert.equal(evalMismatch.reportedVersion, "1.0.0.0");

      const evalMatch = evaluateGxPublishState(
        { published: true, publishedVersion: "1.0.6.0" },
        "1.0.6.0"
      );
      assert.equal(evalMatch.confirmedPublished, true);
      assert.equal(evalMatch.versionMismatch, false);
      assert.equal(evalMatch.versionConfirmed, true);

      const evalMissing = evaluateGxPublishState({ published: true }, "1.0.6.0");
      assert.equal(evalMissing.versionConfirmed, false);
      assert.equal(evalMissing.versionMismatch, false);

      // Start local mock GX.games HTTP server
      type GxPublishMockMode =
        | "normal"
        | "mismatch_1000_vs_1060"
        | "confirm_1060"
        | "missing_version_both";
      let gxMode: GxPublishMockMode = "normal";
      let forceVersionTooLowUpTo1050 = false;
      let gxGameSeq = 0;
      const gxGames = new Map<
        string,
        {
          gameId: string;
          studioId: string;
          title: string;
          version?: string;
          publishedVersion?: string;
          published: boolean;
        }
      >();

      gxMockServer = http.createServer(async (req, res) => {
        const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
        const method = req.method || "GET";
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const bodyText = Buffer.concat(chunks).toString("utf8");
        const sendJson = (status: number, payload: unknown) => {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(payload));
        };

        if (method === "GET" && reqUrl.pathname === "/gamedev/games") {
          const studioId = reqUrl.searchParams.get("studioId");
          const list = Array.from(gxGames.values())
            .filter((g) => !studioId || g.studioId === studioId)
            .map((g) => ({
              gameId: g.gameId,
              title: g.title,
              studioId: g.studioId,
              version: forceVersionTooLowUpTo1050 ? "1.0.5.0" : g.version,
            }));
          return sendJson(200, { data: { games: list } });
        }

        if (method === "POST" && reqUrl.pathname === "/gamedev/games") {
          const p = JSON.parse(bodyText || "{}");
          gxGameSeq++;
          const gameId = `gxm-p201-${gxGameSeq}`;
          gxGames.set(gameId, {
            gameId,
            studioId: p.studioId || "studio-mindx-1",
            title: p.name || "Game",
            published: false,
          });
          return sendJson(201, { data: { gameId } });
        }

        const detailMatch = /^\/gamedev\/games\/([^/]+)$/.exec(reqUrl.pathname);
        if (detailMatch) {
          const gid = decodeURIComponent(detailMatch[1]);
          const g = gxGames.get(gid);
          if (!g) return sendJson(404, { errors: [{ code: "game_not_found" }] });
          if (method === "GET") {
            if (gxMode === "mismatch_1000_vs_1060") {
              return sendJson(200, {
                data: {
                  gameId: g.gameId,
                  studioId: g.studioId,
                  title: g.title,
                  published: true,
                  version: "1.0.0.0",
                },
              });
            }
            if (gxMode === "missing_version_both") {
              return sendJson(200, {
                data: {
                  gameId: g.gameId,
                  studioId: g.studioId,
                  title: g.title,
                  published: true,
                },
              });
            }
            return sendJson(200, {
              data: {
                gameId: g.gameId,
                studioId: g.studioId,
                title: g.title,
                published: g.published,
                version: g.publishedVersion || g.version,
              },
            });
          }
          if (method === "PATCH") {
            const patch = JSON.parse(bodyText || "{}");
            if (patch.title) g.title = patch.title;
            return sendJson(200, { data: g });
          }
        }

        const bundleMatch = /^\/gamedev\/games\/([^/]+)\/bundles$/.exec(reqUrl.pathname);
        if (method === "POST" && bundleMatch) {
          const gid = decodeURIComponent(bundleMatch[1]);
          const g = gxGames.get(gid);
          if (!g) return sendJson(404, { errors: [{ code: "game_not_found" }] });
          const ver = reqUrl.searchParams.get("version") || "1.0.0.0";
          if (forceVersionTooLowUpTo1050 && ver !== "1.0.6.0") {
            return sendJson(400, { errors: [{ code: "version_number_too_low" }] });
          }
          g.version = ver;
          return sendJson(200, { data: { version: ver } });
        }

        if (method === "POST" && /^\/gamedev\/games\/[^/]+\/(covers|graphics)$/.test(reqUrl.pathname)) {
          return sendJson(200, { data: { ok: true } });
        }

        const pubMatch = /^\/gamedev\/games\/([^/]+)\/publish$/.exec(reqUrl.pathname);
        if (method === "POST" && pubMatch) {
          const gid = decodeURIComponent(pubMatch[1]);
          const g = gxGames.get(gid);
          if (!g) return sendJson(404, { errors: [{ code: "game_not_found" }] });
          g.published = true;
          if (gxMode === "mismatch_1000_vs_1060") {
            // /publish returns { published: true } without version, while GET still reports 1.0.0.0!
            return sendJson(200, { data: { published: true } });
          }
          if (gxMode === "missing_version_both") {
            // MANDATORY #4: BOTH /publish AND GET return { published: true } WITHOUT any version field!
            return sendJson(200, { data: { published: true } });
          }
          if (gxMode === "confirm_1060") {
            g.publishedVersion = "1.0.6.0";
            return sendJson(200, { data: { published: true } });
          }
          g.publishedVersion = g.version;
          return sendJson(200, { data: { published: true, version: g.version } });
        }

        return sendJson(404, { errors: [{ code: "not_found" }] });
      });

      await new Promise<void>((resolve) => gxMockServer!.listen(0, "127.0.0.1", () => resolve()));
      const gxPort = (gxMockServer.address() as any).port;
      process.env.MINDX_GXGAMES_API_BASE_URL = `http://127.0.0.1:${gxPort}`;
      process.env.MINDX_GXGAMES_OAUTH_BASE_URL = `http://127.0.0.1:${gxPort}`;
      writeStoredGxGamesAuth({
        accessToken: "mock_p201_access",
        refreshToken: "mock_p201_refresh",
        expiresAt: Date.now() + 3_600_000,
        selectedStudioId: "studio-mindx-1",
        selectedStudioName: "MindX Studio",
        updatedAt: new Date().toISOString(),
      });

      const cid = "VT-C4K-GI97";
      const stuId = "STU_P201_01";
      const stuDir = path.join(tempSpckRoot, "GI97", "Trần Gia Huy");
      fs.mkdirSync(stuDir, { recursive: true });
      const yyzPath = path.join(stuDir, "huy_game.yyz");
      fs.writeFileSync(yyzPath, makeYyzWithMarker("V1_INITIAL_1000", "HuyGame"));

      studentRepo.upsert({ classId: cid, studentId: stuId, fullName: "Trần Gia Huy", isActive: 1 });
      spckUploadRepo.upsert({
        classId: cid,
        studentId: stuId,
        localFolderPath: stuDir,
        isConfirmedByTeacher: 1,
        matchScore: 1,
        projectTitle: "Chiến Binh Ánh Sáng",
        baseProjectTitle: "Chiến Binh Ánh Sáng",
        attachmentsJson: JSON.stringify([yyzPath]),
        screenshotsJson: "[]",
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
        status: "WAITING_APPROVAL",
      });

      const fakeBundle = makeFakeOperaGxBundleZip("P201");
      const mockPackager = async () => ({
        zipBuffer: fakeBundle,
        zipFileName: "huy_game.zip",
        zipSizeBytes: fakeBundle.length,
        sourceRelPath: "huy_game.yyz",
        patchedSoundsCount: 0,
        patchedSoundNames: [],
        compileMs: 8,
      });

      // Initial deploy: 1.0.0.0 succeeds cleanly
      const run1 = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
        classId: cid,
        studioId: "studio-mindx-1",
        studentIds: [stuId],
        packagerFn: mockPackager,
        apiClient: new GxGamesApiClient(),
      });
      assert.equal(run1.deployedStudentsCount, 1);
      assert.equal(run1.results[0].version, "1.0.0.0");
      const dbAfterV1 = spckUploadRepo.findOne(cid, stuId)!;
      const digestV1 = dbAfterV1.lastGxGamesDeployedDigest;
      assert.ok(digestV1);
      assert.equal(dbAfterV1.gxGamesLastVersion, "1.0.0.0");

      // (a) Modify game -> push 1.0.6.0 -> /publish returns { published: true } & GET still returns 1.0.0.0 -> MUST fail publish_version_mismatch!
      fs.writeFileSync(yyzPath, makeYyzWithMarker("V2_PUSH_1060", "HuyGame"));
      gxMode = "mismatch_1000_vs_1060";
      forceVersionTooLowUpTo1050 = true;

      const mismatchRun = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
        classId: cid,
        studioId: "studio-mindx-1",
        studentIds: [stuId],
        packagerFn: mockPackager,
        apiClient: new GxGamesApiClient(),
      });
      assert.equal(mismatchRun.failedStudentsCount, 1, "[P2-01a] Phiên bản GET=1.0.0.0 != 1.0.6.0 phải thất bại!");
      assert.equal(mismatchRun.deployedStudentsCount, 0);
      assert.match(
        String(mismatchRun.results[0]?.errorMessage || ""),
        /publish_version_mismatch/i,
        `[P2-01a] Phải báo lỗi publish_version_mismatch, nhận: ${mismatchRun.results[0]?.errorMessage}`
      );
      const dbAfterMismatch = spckUploadRepo.findOne(cid, stuId)!;
      assert.equal(
        dbAfterMismatch.lastGxGamesDeployedDigest,
        digestV1,
        "[P2-01a] Lỗi publish_version_mismatch tuyệt đối không được lưu digest mới!"
      );
      assert.equal(
        dbAfterMismatch.gxGamesLastVersion,
        "1.0.0.0",
        "[P2-01a] Lỗi publish_version_mismatch tuyệt đối không được nâng gxGamesLastVersion lên 1.0.6.0!"
      );

      // Next retry when server confirms 1.0.6.0 -> MUST NOT fast-skip and MUST succeed!
      gxMode = "confirm_1060";
      const retryOkRun = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
        classId: cid,
        studioId: "studio-mindx-1",
        studentIds: [stuId],
        packagerFn: mockPackager,
        apiClient: new GxGamesApiClient(),
      });
      assert.equal(retryOkRun.skippedUnchangedCount, 0, "[P2-01a] Lần thử lại sau lỗi không được fast-skip!");
      assert.equal(retryOkRun.deployedStudentsCount, 1);
      assert.equal(retryOkRun.results[0].status, "SUCCESS");
      assert.equal(retryOkRun.results[0].version, "1.0.6.0");
      const dbAfterV2 = spckUploadRepo.findOne(cid, stuId)!;
      const digestV2 = dbAfterV2.lastGxGamesDeployedDigest;
      assert.notEqual(digestV2, digestV1);
      assert.equal(dbAfterV2.gxGamesLastVersion, "1.0.6.0");

      // (b) MANDATORY #4 — Both /publish AND GET /gamedev/games/:id return { published: true } WITHOUT any version field on previously-published game!
      fs.writeFileSync(yyzPath, makeYyzWithMarker("V3_MISSING_VERSION", "HuyGame"));
      forceVersionTooLowUpTo1050 = false;
      gxMode = "missing_version_both";

      const unverifiedRun = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
        classId: cid,
        studioId: "studio-mindx-1",
        studentIds: [stuId],
        packagerFn: mockPackager,
        apiClient: new GxGamesApiClient(),
      });
      assert.equal(
        unverifiedRun.failedStudentsCount,
        1,
        "[P2-01b MANDATORY #4] Game đã xuất bản trước mà cả /publish & GET đều thiếu version PHẢI thất bại!"
      );
      assert.equal(unverifiedRun.deployedStudentsCount, 0);
      assert.match(
        String(unverifiedRun.results[0]?.errorMessage || ""),
        /publish_version_unverified/i,
        `[P2-01b MANDATORY #4] Phải báo publish_version_unverified, nhận: ${unverifiedRun.results[0]?.errorMessage}`
      );
      const dbAfterUnverified = spckUploadRepo.findOne(cid, stuId)!;
      assert.equal(
        dbAfterUnverified.lastGxGamesDeployedDigest,
        digestV2,
        "[P2-01b MANDATORY #4] Phải giữ nguyên digestV2, không lưu digestV3!"
      );
      assert.equal(dbAfterUnverified.gxGamesLastVersion, "1.0.6.0");

      // Next retry once server reports matching version -> MUST NOT fast-skip and MUST succeed!
      gxMode = "normal";
      const retryV3Run = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
        classId: cid,
        studioId: "studio-mindx-1",
        studentIds: [stuId],
        packagerFn: mockPackager,
        apiClient: new GxGamesApiClient(),
      });
      assert.equal(retryV3Run.skippedUnchangedCount, 0, "[P2-01b] Lần thử lại sau publish_version_unverified không được fast-skip!");
      assert.equal(retryV3Run.deployedStudentsCount, 1);
      assert.equal(retryV3Run.results[0].status, "SUCCESS");
      assert.notEqual(spckUploadRepo.findOne(cid, stuId)!.lastGxGamesDeployedDigest, digestV2);
    }
    console.log("  -> PASS [A3921-P2-01].");

    // =========================================================================
    // [A3921-P2-02] POST /api/homework-grader/save-lms (verifyOnly: true) — 0 writes & 0 getPage()
    // =========================================================================
    console.log("\n[A3921-P2-02] Kiểm tra save-lms verifyOnly=true khi ScoreScraper API lỗi -> 0 write mutation & 0 getPage()...");
    {
      const cid = "VT-C4K-P202";
      const lmsClassId = "67a1b2c3d4e5f60718293a99";
      const sessId = `${cid}_SESS_01`;
      const lessonId = "LESSON_P202_HW1";
      const stuId = "STU_P202_01";
      const subId = "SUB_P202_PV";
      const fh = crypto.createHash("sha256").update("p202-code").digest("hex");
      const fp = computeLmsAttachmentsFingerprint(["uploads/p202.py"])!;

      saveLmsClassIdMapping(cid, lmsClassId);
      studentRepo.upsert({ classId: cid, studentId: stuId, fullName: "Đặng Quốc Bảo", isActive: 1 });

      const crit = [
        {
          criterionId: "C1",
          criterionName: "Logic",
          maxPoints: 100,
          earnedPoints: 90,
          evidenceSnippet: "print('ok')",
          deductionReason: "Tốt",
        },
      ];
      const baseRec = {
        submissionId: subId,
        classId: cid,
        sessionId: sessId,
        studentId: stuId,
        originalFileName: "p202.py",
        localFilePath: path.join(tempHwDir, "p202.py"),
        fileHash: fh,
        parseStatus: "PARSED" as const,
        decision: "GRADE" as const,
        calculatedScore: 90,
        teacherOverrideScore: 90,
        criteriaGradesJson: JSON.stringify(crit),
        feedbackHtml: "<p>Bài làm xuất sắc 90đ.</p>",
        lmsSubmittedCount: 1,
        lmsSubmittedAt: "2026-12-10T09:30:00.000Z",
        lmsAttachmentsFingerprint: fp,
        lmsSubmissionStatus: "SUBMITTED",
      };
      const expectedHash = computeHomeworkContentHash(baseRec);
      homeworkSubmissionRepo.upsert({ ...baseRec, status: "WAITING_APPROVAL" });
      getDb()
        .prepare(
          `UPDATE homework_submissions SET status = 'PENDING_VERIFICATION', contentHash = ? WHERE submissionId = ?`
        )
        .run(expectedHash, subId);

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
            studentId: stuId,
            fullName: "Đặng Quốc Bảo",
            isActive: true,
            cells: {
              [lessonId]: {
                columnId: lessonId,
                lessonId,
                sessionNumber: 1,
                status: "SUBMITTED_UNGRADED",
                score: null,
                maxScore: 100,
                submissionId: subId,
                attachments: ["uploads/p202.py"],
                submittedAt: "2026-12-10T09:30:00.000Z",
                submittedCount: 1,
                rawLmsStatus: "SUBMITTED",
                rawText: "Submitted",
              },
            },
          },
        ],
      } as any);

      let getPageCalls = 0;
      let mutationCalls = 0;
      let scoreScraperApiErrorCount = 0;

      (BrowserManager.getInstance() as any).getPage = async () => {
        getPageCalls++;
        throw new Error("MUST NEVER CALL BrowserManager.getInstance().getPage() ON verifyOnly!");
      };
      (ScoreScraper as any).fetchScorePayloadsViaApi = async () => {
        scoreScraperApiErrorCount++;
        throw new Error("Simulated ScoreScraper API failure during verifyOnly refresh");
      };
      (lmsHttpClient as any).getValidTokenRecord = async () => ({
        role: "TEACHER",
        username: "mock_teacher",
        email: "mock_teacher@mindx.edu.vn",
        userId: "65f0112233445566778899aa",
        firebaseApiKey: "AIzaMock",
        idToken: "mock_lms_id_token",
        refreshToken: "mock_lms_refresh",
        expiresAtMs: Date.now() + 3_600_000,
        updatedAt: new Date().toISOString(),
      });
      (lmsHttpClient as any).gql = async (params: { operationName?: string; query?: string }) => {
        const op = String(params.operationName || "");
        if (/MarkStudentSubmission|RequestRedoSubmission/i.test(op) || /\bmutation\b/i.test(String(params.query || ""))) {
          mutationCalls++;
          throw new Error(`Unexpected write mutation on verifyOnly: ${op}`);
        }
        if (op === "FindStudentSubmissionByClass") {
          return {
            status: 200,
            data: {
              findStudentSubmissionByClass: {
                lessons: [
                  {
                    id: lessonId,
                    name: "Homework 1",
                    type: "REVIEW_AND_PRACTICE",
                    isActive: true,
                    displayOrder: 1,
                  },
                ],
                students: [{ id: stuId, studentUid: "UID_P202_01", displayName: "Đặng Quốc Bảo" }],
                submissions: [
                  {
                    id: subId,
                    studentUid: "UID_P202_01",
                    classId: lmsClassId,
                    lessonId,
                    status: "MARKED",
                    type: "UPLOAD_FILE",
                    category: "PRACTICE_TASK1",
                    score: 90,
                    note: "<p>Bài làm xuất sắc 90đ.</p>",
                    submittedCount: 1,
                    submittedAt: "2026-12-10T09:30:00.000Z",
                    content: { attachments: ["uploads/p202.py"] },
                  },
                ],
              },
            },
          };
        }
        return { status: 200, data: {} };
      };

      const origLmsApiRead = process.env.MINDX_LMS_API_READ;
      process.env.MINDX_LMS_API_READ = "true";
      try {
        const saveRes = await hwSaveLmsPost(
          localReq("http://127.0.0.1:3000/api/homework-grader/save-lms", {
            classId: cid,
            classCode: cid,
            sessionId: sessId,
            lessonId,
            lessonKind: "HOMEWORK",
            verifyOnly: true,
          })
        );
        assert.equal(saveRes.status, 200);
        const saveJson = await saveRes.json();
        assert.equal(saveJson.success, true);
        assert.equal(saveJson.data.verifiedCount, 1, "[P2-02] Phải đối chiếu VERIFIED thành công 1 bài!");
        assert.equal(saveJson.data.savedCount, 0, "[P2-02] verifyOnly phải có savedCount === 0!");
        assert.equal(mutationCalls, 0, "[P2-02] Tuyệt đối 0 write mutation trùng lặp!");
        assert.ok(scoreScraperApiErrorCount >= 1, "[P2-02] ScoreScraper API phải đã được gọi và ném lỗi để kiểm chứng không bật trình duyệt");
        assert.equal(
          getPageCalls,
          0,
          "[P2-02] Tuyệt đối 0 lời gọi BrowserManager.getInstance().getPage() khi ScoreScraper API lỗi trong verifyOnly!"
        );
        assert.equal(homeworkSubmissionRepo.findBySubmissionId(subId)?.status, "VERIFIED");

        // Also test ScoreScraper.scrapeClassScores(cid, { apiOnly: true }) when MINDX_LMS_API_READ=false -> STILL 0 getPage() calls!
        process.env.MINDX_LMS_API_READ = "false";
        const apiOffRes = await ScoreScraper.scrapeClassScores(cid, { apiOnly: true });
        assert.equal(apiOffRes.success, false);
        assert.equal(getPageCalls, 0, "[P2-02] Ngay cả khi MINDX_LMS_API_READ=false, apiOnly=true tuyệt đối không được gọi getPage()!");
      } finally {
        if (origLmsApiRead === undefined) delete process.env.MINDX_LMS_API_READ;
        else process.env.MINDX_LMS_API_READ = origLmsApiRead;
        (BrowserManager.getInstance() as any).getPage = origGetPage;
        (ScoreScraper as any).fetchScorePayloadsViaApi = origFetchScorePayloadsViaApi;
        (lmsHttpClient as any).getValidTokenRecord = origLmsGetValidTokenRecord;
        (lmsHttpClient as any).gql = origLmsGql;
      }
    }
    console.log("  -> PASS [A3921-P2-02].");

    // Verify 0 unhandled rejections & 100% SHA-256 integrity on real repo files
    assert.equal(
      unhandledRejections.length,
      0,
      `Phát hiện ${unhandledRejections.length} unhandledRejection: ${String(unhandledRejections[0])}`
    );
    for (const p of PROTECTED_REAL_FILES) {
      assert.equal(
        sha256FileIfExists(p),
        PROTECTED_SHA_BEFORE.get(p),
        `[ISOLATION BREACH] Tệp thật bị thay đổi ngoài ý muốn: ${p}`
      );
    }

    console.log(
      "\n✅ TẤT CẢ 8/8 PHÁT HIỆN AUDIT v3.9.21 + 4/4 YÊU CẦU BẮT BUỘC ĐỀU PASS 100% (0 LỖI, 0 RÒ RỈ DỮ LIỆU THẬT)!"
    );
  } finally {
    process.off("unhandledRejection", onUnhandled);
    GoogleGenerativeAI.prototype.getGenerativeModel = origGetGenerativeModel;
    SpckGxGamesDeployer.deployClassGameMakerToGxGames = origDeployGx;
    demoDayRepo.findByClass = origDemoDayFindByClass;
    (BrowserManager.getInstance() as any).getPage = origGetPage;
    (ScoreScraper as any).fetchScorePayloadsViaApi = origFetchScorePayloadsViaApi;
    (lmsHttpClient as any).getValidTokenRecord = origLmsGetValidTokenRecord;
    (lmsHttpClient as any).gql = origLmsGql;
    if (origGxApiBaseUrl === undefined) delete process.env.MINDX_GXGAMES_API_BASE_URL;
    else process.env.MINDX_GXGAMES_API_BASE_URL = origGxApiBaseUrl;
    if (origGxOAuthBaseUrl === undefined) delete process.env.MINDX_GXGAMES_OAUTH_BASE_URL;
    else process.env.MINDX_GXGAMES_OAUTH_BASE_URL = origGxOAuthBaseUrl;
    if (gxMockServer) {
      await new Promise<void>((resolve) => gxMockServer!.close(() => resolve()));
    }
    try {
      closeDb();
    } catch {}
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    } catch {}
  }
}

main().catch((err) => {
  console.error("❌ TEST FAILED:", err);
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  } catch {}
  process.exit(1);
});
