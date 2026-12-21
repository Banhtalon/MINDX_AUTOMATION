/**
 * KIỂM THỬ TOÀN DIỆN v3.9.4 — SỬA LỖI TẢI BÀI BFCPLATFORM, FILE QUÊN ĐUÔI (.py),
 * FALLBACK #tabpanel-3, CHUẨN HÓA HTML GRADE-WORKER & CHẤM AI ĐẦY ĐỦ BTVN + CHECKPOINT
 *
 * Bao phủ:
 * - [HW394-01] Allowlist *.bfcplatform.vn (chặn HTTP/localhost/private IP/spoof), chẩn đoán lỗi tải & tải thật từ mock bfcplatform.vn
 * - [HW394-02] File mã nguồn không đuôi (`ktra`, `BTKT___nh_k__1`, `btvn4`, trong `.zip`, ghép với `.csv`, chặn nhị phân/rỗng về PARSE_ERROR) + chạy thật Sandbox Python 3.12
 * - [HW394-03] Tách bạch Buổi 5 (`Homework 5` vs `CP1`), Barem (`PTI_HW_05` vs `PTI_SESSION_05`, tương thích `PTA_SESSION_02`), bài tập 2 phần (`PRACTICE_TASK1` + `PRACTICE_TASK2`), BTVN cho phép `REDO` còn Checkpoint khóa `REDO`, và Playwright fallback `#tabpanel-3` tìm theo tên tiếng Việt
 * - [HW394-04] `HomeworkGradeWorker` chuẩn hóa HTML dùng chung (`&#x27;`, `&#34;`, `&#273;`, `&amp;lt;`, `<h3>`, `<strong>...</strong>:`, `<code>a < b</code>`) + `MarkStudentSubmission` (CP & 2-task BTVN) + `RequestRedoSubmission` (BTVN)
 * - [HW394-05] Live Next.js + Headless Chromium E2E trên :3095 (Sáng & Tối × 1280×800 / 1440×900): chuyển CP1/CP2/BTVN 1..8 (kể cả Homework 5), bật/sửa Barem BTVN, chọn GRADE/REDO trên BTVN vs khóa trên CP, 0 lỗi JS, 0 tràn ngang
 *
 * Chạy 100% cô lập trong `os.tmpdir()` — KHÔNG chạm `data/` hay tiến trình `:3000`.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import AdmZip from "adm-zip";
import * as esbuild from "esbuild";
import { chromium } from "playwright";

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHttpReady(url: string, timeoutMs = 60000): Promise<void> {
  const start = Date.now();
  let lastErr = "";
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      const body = await res.text().catch(() => "");
      lastErr = `HTTP ${res.status}: ${body.slice(0, 200)}`;
    } catch (err: any) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await sleep(400);
  }
  throw new Error(`Hết thời gian chờ server kiểm thử tại ${url}: ${lastErr}`);
}

function killProcessTree(proc: ChildProcess | null) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/F", "/T", "/PID", String(proc.pid)], { stdio: "ignore" });
    } else {
      proc.kill("SIGKILL");
    }
  } catch {}
}

function cleanupTempSubmissionsForPrefix(prefixes: string[]) {
  const baseDir = path.resolve(process.cwd(), "temp_submissions");
  if (!fs.existsSync(baseDir)) return;
  for (const p of prefixes) {
    const target = path.join(baseDir, p);
    if (fs.existsSync(target)) {
      try {
        fs.rmSync(target, { recursive: true, force: true });
      } catch {}
    }
  }
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-hw394-"));
  const tmpConfigDir = path.join(tmpRoot, "config");
  const tmpDbPath = path.join(tmpRoot, "test_hw394.db");
  const tmpRunningClassesPath = path.join(tmpRoot, "running_classes.json");
  fs.mkdirSync(tmpConfigDir, { recursive: true });

  const realConfigDir = path.join(process.cwd(), "data", "config");
  for (const f of ["courses_syllabus.json", "quick_tags.json", "grading_rubrics.json"]) {
    const src = path.join(realConfigDir, f);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(tmpConfigDir, f));
    }
  }

  process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
  process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
  process.env.MINDX_DB_PATH = tmpDbPath;
  process.env.MINDX_CONFIG_DIR = tmpConfigDir;
  process.env.MINDX_RUNNING_CLASSES_PATH = tmpRunningClassesPath;
  process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "TEST_HW394_DUMMY_KEY";
  process.env.MINDX_LMS_API_READ = "false";
  process.env.MINDX_LMS_TOKEN_DIR = path.join(tmpRoot, "lms-tokens");

  const {
    closeDb,
    computeHomeworkContentHash,
    computeLmsAttachmentsFingerprint,
    computeSubmissionVersionToken,
    homeworkSubmissionRepo,
    jobLogRepo,
    resolveRestoredLmsCheckpointScores2dp,
    scoreMatrixRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const { ScoreScraper } = await import("../src/lib/playwright/scrape-scores");
  const {
    isDedicatedCheckpointLessonPure,
    resolveCheckpointColumnStagePure,
  } = await import("../src/lib/checkpoint/checkpoint-competency");
  const { extractCheckpointSubmissionScoresForClass } = await import(
    "../src/lib/checkpoint/checkpoint-history-loader"
  );
  const { getGradingRubrics, saveRunningClasses } = await import("../src/lib/db/json-config");
  const {
    buildCanonicalRubricId,
    classifySubmissionAttachments,
    resolveRubricForTarget,
    resolveTargetMatrixColumn,
  } = await import("../src/lib/checkpoint/checkpoint-column-resolver");
  const { detectExtensionForExtensionlessBuffer } = await import("../src/lib/file-parsers/code-reader");
  const { parseSubmissionBuffer } = await import("../src/lib/file-parsers");
  const { runIsolatedPythonSubmissionVerification } = await import(
    "../src/lib/file-parsers/python-notebook-verifier"
  );
  const { SubmissionDownloader } = await import("../src/lib/playwright/download-submissions");
  const { HomeworkGradeWorker, stripAnsiCodes } = await import("../src/lib/playwright/grade-worker");
  const {
    setLmsBootstrapHandlerForTest,
    setLmsHttpTransportForTest,
  } = await import("../src/lib/lms/lms-http-client");
  const { BrowserManager } = await import("../src/lib/playwright/browser-manager");
  const { authService, resolveLmsCredentialsForRole } = await import("../src/lib/playwright/auth");
  const { LmsHelpers } = await import("../src/lib/playwright/lms-helpers");
  const submissionsRoute = await import("../src/app/api/homework-grader/submissions/route");
  const approveRoute = await import("../src/app/api/homework-grader/approve/route");
  const rubricRoute = await import("../src/app/api/homework-grader/rubric-ai/route");
  const { HomeworkAiGrader } = await import("../src/lib/gemini/homework-grader");
  const geminiClientMod = await import("../src/lib/gemini/client");

  const testPrefixes = [
    "TEST_HW394_PTI",
    "TEST_HW394_JSA",
    "TEST_HW394_FB",
    "TEST_HW394_GW",
    "TEST_HW394_ISO5",
    "TEST_HW394_MAN",
    "TEST_HW394_AI",
    "TEST_HW394_UI",
    "TEST_HW394_STEP6",
    "TEST_HW394_CP1",
    "TEST_HW394_W2",
  ];
  const nextEnvPath = path.join(process.cwd(), "next-env.d.ts");
  const origNextEnvBytes = fs.existsSync(nextEnvPath) ? fs.readFileSync(nextEnvPath) : null;
  const testPort = 3095;
  const e2eDistRel = `.next/e2e-test-${testPort}`;
  const e2eDistAbs = path.join(process.cwd(), e2eDistRel);
  const e2eTsconfigRel = `.next/e2e-tsconfig-${testPort}.json`;
  const e2eTsconfigAbs = path.join(process.cwd(), e2eTsconfigRel);
  let nextServer: ChildProcess | null = null;
  let browser: any = null;
  const serverLogs: string[] = [];

  try {
    console.log("=== BẮT ĐẦU KIỂM THỬ TOÀN DIỆN v3.9.4 (BTVN + CHECKPOINT AI) ===");

    // =========================================================================
    // [HW394-01] Host Allowlist *.bfcplatform.vn, Diagnostics & Download
    // =========================================================================
    console.log("\n[HW394-01] Kiểm tra allowlist *.bfcplatform.vn, chặn SSRF/spoof & tải file thật từ mock Bizfly Cloud...");
    const isAllowed = (u: string) => (SubmissionDownloader as any).isAllowedDownloadUrl(u);
    assert.equal(
      isAllowed(
        "https://mindx-learning-materials.hn.ss.bfcplatform.vn/uploads/1796389903752-checkpoint1.py?X-Amz-Signature=abc"
      ),
      true,
      "Phải cho phép mindx-learning-materials.hn.ss.bfcplatform.vn"
    );
    assert.equal(isAllowed("http://mindx-learning-materials.hn.ss.bfcplatform.vn/a.py"), false, "Phải chặn HTTP thường");
    assert.equal(isAllowed("https://bfcplatform.vn.evil.com/a.py"), false, "Phải chặn domain giả mạo hậu tố");
    assert.equal(isAllowed("https://127.0.0.1/uploads/a.py"), false, "Phải chặn localhost/IP nội bộ");
    assert.equal(isAllowed("https://10.0.0.5/uploads/a.py"), false, "Phải chặn private IP");
    assert.equal(
      isAllowed("https://evil.com@mindx-learning-materials.hn.ss.bfcplatform.vn/a.py"),
      false,
      "Phải chặn URL chứa userinfo @"
    );
    assert.equal(
      isAllowed("https://mindx-learning-materials.hn.ss.bfcplatform.vn:8443/a.py"),
      false,
      "Phải chặn cổng không chuẩn (:8443)"
    );
    assert.equal(
      isAllowed("https://mindx-learning-materials.hn.ss.bfcplatform.vn:22/a.py"),
      false,
      "Phải chặn cổng :22"
    );

    // Verify diagnostic reason when presigned URL returns blocked host
    const diagBlocked: { reason?: string } = {};
    setLmsHttpTransportForTest(async ({ url }) => {
      if (url.includes("get-presigned-url")) {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ success: true, url: "https://evil-storage.example.com/a.py" })),
        };
      }
      return { status: 404, headers: {}, body: Buffer.alloc(0) };
    });
    const blockedRes = await (SubmissionDownloader as any).downloadViaPresignedUrl(
      null,
      "uploads/1796389903752-a.py",
      diagBlocked
    );
    assert.equal(blockedRes, null);
    assert.ok(
      diagBlocked.reason && diagBlocked.reason.includes("evil-storage.example.com"),
      `Phải báo rõ tên miền bị chặn trong diagOut.reason, nhận được: '${diagBlocked.reason}'`
    );

    // Verify real download via mocked Bizfly Cloud presigned URL + extensionless Python file
    const ptiClass = "TEST_HW394_PTI";
    const ptiSess5 = `${ptiClass}_SESS_05`;
    studentRepo.upsert({ classId: ptiClass, studentId: "STU_PA", fullName: "Nguyễn Trần Phương Anh", isActive: 1 });
    studentRepo.upsert({ classId: ptiClass, studentId: "STU_HM", fullName: "Nguyễn Vũ Huyền My", isActive: 1 });
    studentRepo.upsert({ classId: ptiClass, studentId: "STU_GK", fullName: "Trịnh Gia khang", isActive: 1 });

    scoreMatrixRepo.save(ptiClass, {
      success: true,
      classId: ptiClass,
      classCode: ptiClass,
      scrapedAt: new Date().toISOString(),
      summary: { totalStudents: 3, totalColumns: 2, gradedCells: 0, submittedUngradedCells: 3, notSubmittedCells: 0, redoCells: 0, zeroScoreCells: 0 },
      columns: [
        { colIndex: 0, columnId: "COL_HW5", lessonId: "COL_HW5", title: "Homework 5", sessionNumber: 5, lessonType: "REVIEW_AND_PRACTICE" },
        { colIndex: 1, columnId: "COL_CP1", lessonId: "COL_CP1", title: "Bài kiểm tra định kỳ lần 1 - CP1", sessionNumber: 5, lessonType: "CHECKPOINT" },
      ],
      rows: [
        {
          studentId: "STU_PA",
          fullName: "Nguyễn Trần Phương Anh",
          isActive: true,
          averageScore: null,
          gradedCount: 0,
          submittedUngradedCount: 1,
          notSubmittedCount: 1,
          redoCount: 0,
          cells: {
            COL_HW5: { columnId: "COL_HW5", lessonId: "COL_HW5", sessionNumber: 5, status: "SUBMITTED_UNGRADED", score: null, maxScore: 100, submissionId: "SUB_HW5_PA", attachments: ["uploads/1796000000001-hw5.py"], rawText: "Chưa chấm (0/1)" },
            COL_CP1: { columnId: "COL_CP1", lessonId: "COL_CP1", sessionNumber: 5, status: "SUBMITTED_UNGRADED", score: null, quizScore: 90, maxScore: 100, submissionId: "SUB_CP1_PA", attachments: ["uploads/1796389476854-ktra"], rawText: "Chưa chấm (0/1)" },
          },
        },
        {
          studentId: "STU_HM",
          fullName: "Nguyễn Vũ Huyền My",
          isActive: true,
          averageScore: null,
          gradedCount: 0,
          submittedUngradedCount: 1,
          notSubmittedCount: 1,
          redoCount: 0,
          cells: {
            COL_HW5: { columnId: "COL_HW5", lessonId: "COL_HW5", sessionNumber: 5, status: "NOT_SUBMITTED", score: null, maxScore: 100, attachments: [], rawText: "Chưa nộp" },
            COL_CP1: { columnId: "COL_CP1", lessonId: "COL_CP1", sessionNumber: 5, status: "SUBMITTED_UNGRADED", score: null, quizScore: 90, maxScore: 100, submissionId: "SUB_CP1_HM", attachments: ["uploads/1796389619779-BTKT___nh_k__1"], rawText: "Chưa chấm (0/1)" },
          },
        },
        {
          studentId: "STU_GK",
          fullName: "Trịnh Gia khang",
          isActive: true,
          averageScore: null,
          gradedCount: 0,
          submittedUngradedCount: 1,
          notSubmittedCount: 1,
          redoCount: 0,
          cells: {
            COL_HW5: { columnId: "COL_HW5", lessonId: "COL_HW5", sessionNumber: 5, status: "NOT_SUBMITTED", score: null, maxScore: 100, attachments: [], rawText: "Chưa nộp" },
            COL_CP1: { columnId: "COL_CP1", lessonId: "COL_CP1", sessionNumber: 5, status: "SUBMITTED_UNGRADED", score: null, quizScore: 40, maxScore: 100, submissionId: "SUB_CP1_GK", attachments: [], rawText: "Chưa chấm (0/1)" },
          },
        },
      ],
    });

    const paPyCode = `class Homework:\n    def __init__(self, name, priority, completed=False):\n        self.name = name\n        self.priority = priority\n        self.completed = completed\n\nprint("all finished")\n`;
    const hmPyCode = `class Homework:\n    def __init__(self, name, priority, compeleted-Fales):\n        self.name = name\n`;

    setLmsHttpTransportForTest(async ({ url }) => {
      if (url.includes("get-presigned-url")) {
        const key = new URL(url).searchParams.get("key") || "";
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              success: true,
              url: `https://mindx-learning-materials.hn.ss.bfcplatform.vn/${key}?X-Amz-Signature=mock`,
            })
          ),
        };
      }
      if (url.includes("1796389476854-ktra")) {
        return { status: 200, headers: { "content-type": "application/octet-stream" }, body: Buffer.from(paPyCode, "utf8") };
      }
      if (url.includes("1796389619779-BTKT___nh_k__1")) {
        return { status: 200, headers: { "content-type": "application/octet-stream" }, body: Buffer.from(hmPyCode, "utf8") };
      }
      if (url.includes("1796000000001-hw5.py")) {
        return { status: 200, headers: { "content-type": "application/octet-stream" }, body: Buffer.from("print('hw5 ok')\n", "utf8") };
      }
      return { status: 404, headers: {}, body: Buffer.alloc(0) };
    });

    const dlCp1 = await SubmissionDownloader.downloadLessonSubmissions({
      classId: ptiClass,
      classCode: ptiClass,
      sessionId: ptiSess5,
      lessonId: "COL_CP1",
      lessonKind: "CHECKPOINT",
      sessionNumber: 5,
      forceScrapeMatrix: false,
    });
    assert.equal(dlCp1.success, true, `Tải CP1 từ bfcplatform.vn phải thành công: ${dlCp1.error}`);
    assert.equal(dlCp1.failedCount, 0);
    assert.equal(dlCp1.parsedCount, 2, "Cả 2 bài không đuôi .py (ktra, BTKT___nh_k__1) phải PARSED thành công");
    assert.equal(dlCp1.parseErrorCount, 1, "Bài Trịnh Gia khang không đính kèm tệp phải giữ PARSE_ERROR an toàn");

    const paItem = dlCp1.items.find((i) => i.submissionId === "SUB_CP1_PA")!;
    const hmItem = dlCp1.items.find((i) => i.submissionId === "SUB_CP1_HM")!;
    assert.equal(paItem.originalFileName, "ktra");
    assert.equal(paItem.parsedContent?.subjectType, "PYTHON");
    assert.equal(hmItem.originalFileName, "BTKT___nh_k__1");
    assert.equal(hmItem.parsedContent?.subjectType, "PYTHON");
    console.log("  -> [HW394-01] PASS");

    // =========================================================================
    // [HW394-02] Extensionless Parsers + ZIP + Python 3.12 Sandbox Verification
    // =========================================================================
    console.log("\n[HW394-02] Kiểm tra đọc file không đuôi (Python/HTML/Notebook/ZIP/CSV+code/chặn binary) & Sandbox Python...");
    const clsMix = classifySubmissionAttachments([
      "uploads/1796389476854-ktra",
      "uploads/1796389476855-car-sales-data.csv",
    ]);
    assert.equal(clsMix.isDatasetOnlyMistake, false, "Nộp file code không đuôi + CSV không được báo nhầm thiếu file code");
    assert.equal(clsMix.primaryFileName, "1796389476854-ktra");

    assert.equal(detectExtensionForExtensionlessBuffer(Buffer.from(paPyCode, "utf8")).inferredExt, ".py");
    assert.equal(detectExtensionForExtensionlessBuffer(Buffer.from("<!doctype html><html><body>Hi</body></html>", "utf8")).inferredExt, ".html");
    assert.equal(
      detectExtensionForExtensionlessBuffer(Buffer.from(JSON.stringify({ cells: [{ cell_type: "code", source: ["print(1)"] }] }))).inferredExt,
      ".ipynb"
    );
    assert.equal(
      parseSubmissionBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]), "secret_img").parseStatus,
      "PARSE_ERROR",
      "File nhị phân không đuôi phải bị từ chối về PARSE_ERROR"
    );
    assert.equal(
      parseSubmissionBuffer(Buffer.from("MZ" + "0".repeat(80), "ascii"), "malware_no_ext").parseStatus,
      "PARSE_ERROR",
      "File PE executable không đuôi phải bị từ chối về PARSE_ERROR"
    );
    assert.equal(
      parseSubmissionBuffer(Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x41, 0x42, 0x43, 0x44]), "macho64_no_ext").parseStatus,
      "PARSE_ERROR",
      "File Mach-O 64-bit LE không đuôi phải bị từ chối về PARSE_ERROR"
    );
    assert.equal(
      parseSubmissionBuffer(Buffer.from([0xce, 0xfa, 0xed, 0xfe, 0x41, 0x42, 0x43, 0x44]), "macho32_no_ext").parseStatus,
      "PARSE_ERROR",
      "File Mach-O 32-bit LE không đuôi phải bị từ chối về PARSE_ERROR"
    );
    assert.equal(
      parseSubmissionBuffer(Buffer.from("hello\x01\x02\x07world", "ascii"), "ctrl_no_ext").parseStatus,
      "PARSE_ERROR",
      "File không đuôi chứa ký tự điều khiển nhị phân (3 bytes) phải về PARSE_ERROR"
    );
    assert.equal(
      parseSubmissionBuffer(Buffer.from([0x68, 0x65, 0x6c, 0x6c, 0x6f, 0xff, 0xfe, 0xfd]), "bad_utf8_no_ext").parseStatus,
      "PARSE_ERROR",
      "File không đuôi chứa byte UTF-8 hỏng phải về PARSE_ERROR"
    );
    assert.equal(
      parseSubmissionBuffer(Buffer.from("legacy doc", "utf8"), "old.doc").parseStatus,
      "PARSE_ERROR",
      "Đuôi không hỗ trợ (.doc) vẫn giữ nguyên PARSE_ERROR"
    );

    const zipWithNoExt = new AdmZip();
    zipWithNoExt.addFile("ktra", Buffer.from(paPyCode, "utf8"));
    const zipParsed = parseSubmissionBuffer(zipWithNoExt.toBuffer(), "bundle.zip");
    assert.equal(zipParsed.parseStatus, "PARSED");
    assert.equal(zipParsed.subjectType, "PYTHON");

    // Live Python 3.12 Sandbox on downloaded extensionless files
    const pyPa = await runIsolatedPythonSubmissionVerification({
      localFilePath: paItem.localFilePath,
      submissionId: paItem.submissionId,
      rubricId: "PTI_SESSION_05",
    });
    assert.equal(pyPa.executed, true, "Sandbox phải chạy được file Python không đuôi (ktra)");
    assert.ok(pyPa.summaryText.includes("all finished"), `Stdout sandbox phải chứa 'all finished', thực tế: ${pyPa.summaryText}`);

    const pyHm = await runIsolatedPythonSubmissionVerification({
      localFilePath: hmItem.localFilePath,
      submissionId: hmItem.submissionId,
      rubricId: "PTI_SESSION_05",
    });
    assert.equal(pyHm.executed, true, "Sandbox phải chạy được file Python không đuôi (BTKT___nh_k__1)");
    assert.ok(/SyntaxError/i.test(pyHm.summaryText), `Sandbox phải bắt được SyntaxError trên bài Huyền My: ${pyHm.summaryText}`);
    console.log("  -> [HW394-02] PASS");

    // =========================================================================
    // [HW394-03] Session 5 Isolation (Homework 5 vs CP1), Rubric Separation,
    // Dual-Task BTVN & #tabpanel-3 Playwright Fallback
    // =========================================================================
    console.log("\n[HW394-03] Kiểm tra tách bạch Homework 5 vs CP1, Barem riêng, bài tập 2 phần (PRACTICE_TASK1/2) & fallback #tabpanel-3...");
    const rubrics = getGradingRubrics();
    assert.equal(buildCanonicalRubricId("PTI", 5, "CHECKPOINT"), "PTI_SESSION_05");
    assert.equal(buildCanonicalRubricId("PTI", 5, "HOMEWORK"), "PTI_HW_05");
    const cp1Rubric = resolveRubricForTarget(rubrics, { classCode: "VT-C4K-PTI12", sessionNumber: 5, lessonKind: "CHECKPOINT" });
    assert.equal(cp1Rubric?.rubricId, "PTI_SESSION_05");
    const hw5RubricBefore = resolveRubricForTarget(rubrics, { classCode: "VT-C4K-PTI12", sessionNumber: 5, lessonKind: "HOMEWORK" });
    assert.equal(hw5RubricBefore, null, "Homework 5 KHÔNG được nhận nhầm Barem CP1 (PTI_SESSION_05)");
    const legacyHw2 = resolveRubricForTarget(rubrics, { classCode: "VT-C4K-PTA12", sessionNumber: 2, lessonKind: "HOMEWORK" });
    assert.equal(legacyHw2?.rubricId, "PTA_SESSION_02", "BTVN buổi thường vẫn tương thích ngược Barem cũ PTA_SESSION_02");

    // Save a dedicated Homework 5 rubric via API and verify CP1 rubric is untouched!
    const saveHw5RubricRes = await rubricRoute.POST(
      new Request("http://127.0.0.1:3000/api/homework-grader/rubric-ai", {
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3000" },
        body: JSON.stringify({
          mode: "save",
          classCode: "VT-C4K-PTI12",
          sessionNumber: 5,
          lessonKind: "HOMEWORK",
          assignmentTitle: "BTVN Buổi 5 PTI",
          assignmentPrompt: "Làm bài tập về nhà buổi 5",
          criteria: [
            { criterionId: "CRIT_01", name: "Tiêu chí 1", maxPoints: 50, description: "OK", expectedSnippetOrConcept: "" },
            { criterionId: "CRIT_02", name: "Tiêu chí 2", maxPoints: 50, description: "OK", expectedSnippetOrConcept: "" },
          ],
        }),
      })
    );
    assert.equal(saveHw5RubricRes.status, 200);
    const savedHw5Json = await saveHw5RubricRes.json();
    assert.equal(savedHw5Json.data.rubric.rubricId, "PTI_HW_05");
    const rubricsAfter = getGradingRubrics();
    assert.ok(rubricsAfter.some((r) => r.rubricId === "PTI_SESSION_05"), "Lưu PTI_HW_05 tuyệt đối không được ghi đè PTI_SESSION_05");
    assert.ok(rubricsAfter.some((r) => r.rubricId === "PTI_HW_05"), "Phải lưu được PTI_HW_05");

    // Download Homework 5 separately from CP1
    const dlHw5 = await SubmissionDownloader.downloadLessonSubmissions({
      classId: ptiClass,
      classCode: ptiClass,
      sessionId: ptiSess5,
      lessonId: "COL_HW5",
      lessonKind: "HOMEWORK",
      sessionNumber: 5,
      forceScrapeMatrix: false,
    });
    assert.equal(dlHw5.success, true);
    assert.equal(dlHw5.items.length, 1);
    assert.equal(dlHw5.items[0].submissionId, "SUB_HW5_PA");

    // Verify GET /api/homework-grader/submissions isolates Homework 5 from CP1!
    const getHw5Res = await submissionsRoute.GET(
      new Request(
        `http://127.0.0.1:3000/api/homework-grader/submissions?classId=${ptiClass}&sessionId=${ptiSess5}&lessonId=COL_HW5&lessonKind=HOMEWORK`,
        { headers: { host: "127.0.0.1:3000" } }
      )
    );
    const getHw5Json = await getHw5Res.json();
    assert.equal(getHw5Json.success, true);
    assert.deepEqual(
      getHw5Json.data.submissions.map((s: any) => s.submissionId),
      ["SUB_HW5_PA"],
      "GET Homework 5 không được lẫn bất kỳ bài nộp nào của CP1"
    );
    assert.equal(getHw5Json.data.availableColumns.length, 2);

    const getCp1Res = await submissionsRoute.GET(
      new Request(
        `http://127.0.0.1:3000/api/homework-grader/submissions?classId=${ptiClass}&sessionId=${ptiSess5}&lessonId=COL_CP1&lessonKind=CHECKPOINT`,
        { headers: { host: "127.0.0.1:3000" } }
      )
    );
    const getCp1Json = await getCp1Res.json();
    assert.equal(getCp1Json.success, true);
    assert.equal(
      getCp1Json.data.submissions.some((s: any) => s.submissionId === "SUB_HW5_PA"),
      false,
      "GET CP1 không được lẫn bài nộp Homework 5"
    );

    // Verify REDO is ALLOWED on Homework 5 and BLOCKED on CP1!
    const hw5DownloadedRec = homeworkSubmissionRepo.findBySubmissionId("SUB_HW5_PA")!;
    const draftRedoHw5 = await submissionsRoute.POST(
      new Request("http://127.0.0.1:3000/api/homework-grader/submissions", {
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3000" },
        body: JSON.stringify({
          classId: ptiClass,
          sessionId: ptiSess5,
          lessonId: "COL_HW5",
          lessonKind: "HOMEWORK",
          studentId: "STU_PA",
          submissionId: "SUB_HW5_PA",
          fileHash: hw5DownloadedRec.fileHash,
          submissionVersionToken: computeSubmissionVersionToken(hw5DownloadedRec),
          decision: "REDO",
          feedbackHtml: "<p>Con nộp nhầm file, làm lại bài tập Buổi 5 nhé!</p>",
          criteriaGrades: [
            { criterionId: "CRIT_01", criterionName: "Tiêu chí 1", earnedPoints: 0, maxPoints: 50, evidenceSnippet: "Thiếu", deductionReason: "Làm lại" },
            { criterionId: "CRIT_02", criterionName: "Tiêu chí 2", earnedPoints: 0, maxPoints: 50, evidenceSnippet: "Thiếu", deductionReason: "Làm lại" },
          ],
          rubric: savedHw5Json.data.rubric,
        }),
      })
    );
    assert.equal(draftRedoHw5.status, 200, "Homework 5 (BTVN) phải cho phép lưu quyết định REDO");

    const draftRedoCp1 = await submissionsRoute.POST(
      new Request("http://127.0.0.1:3000/api/homework-grader/submissions", {
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3000" },
        body: JSON.stringify({
          classId: ptiClass,
          sessionId: ptiSess5,
          lessonId: "COL_CP1",
          lessonKind: "CHECKPOINT",
          studentId: "STU_PA",
          submissionId: "SUB_CP1_PA",
          decision: "REDO",
          feedbackHtml: "<p>Test REDO trên CP1</p>",
        }),
      })
    );
    assert.equal(draftRedoCp1.status, 400, "CP1 bắt buộc chặn REDO với HTTP 400");

    // Review P1 #3: Spoofing lessonKind='HOMEWORK' on COL_CP1 or PARSE_ERROR MUST be rejected (HTTP 400)
    const spoofDraftCp1 = await submissionsRoute.POST(
      new Request("http://127.0.0.1:3000/api/homework-grader/submissions", {
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3000" },
        body: JSON.stringify({
          classId: ptiClass,
          sessionId: ptiSess5,
          lessonId: "COL_CP1",
          lessonKind: "HOMEWORK",
          studentId: "STU_PA",
          submissionId: "SUB_CP1_PA",
          decision: "REDO",
          feedbackHtml: "<p>Spoof REDO</p>",
        }),
      })
    );
    assert.equal(spoofDraftCp1.status, 400, "Không được phép lách REDO trên COL_CP1 bằng lessonKind=HOMEWORK");

    const crossColDraftCp1 = await submissionsRoute.POST(
      new Request("http://127.0.0.1:3000/api/homework-grader/submissions", {
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3000" },
        body: JSON.stringify({
          classId: ptiClass,
          sessionId: ptiSess5,
          lessonId: "COL_HW5",
          lessonKind: "HOMEWORK",
          studentId: "STU_PA",
          submissionId: "SUB_CP1_PA",
          decision: "REDO",
          feedbackHtml: "<p>Cross-col REDO</p>",
        }),
      })
    );
    assert.equal(
      crossColDraftCp1.status,
      400,
      "Không được phép lách lưu nháp/REDO cho SUB_CP1_PA bằng cách truyền lessonId=COL_HW5 + lessonKind=HOMEWORK"
    );

    const spoofApproveCp1 = await approveRoute.POST(
      new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3000" },
        body: JSON.stringify({
          classId: ptiClass,
          sessionId: ptiSess5,
          lessonId: "COL_CP1",
          lessonKind: "HOMEWORK",
          studentId: "STU_PA",
          submissionId: "SUB_CP1_PA",
          decision: "REDO",
          feedbackHtml: "<p>Spoof approve REDO</p>",
        }),
      })
    );
    assert.equal(spoofApproveCp1.status, 400, "Approve Mode 2 phải chặn lessonKind=HOMEWORK trên COL_CP1");

    const crossColApproveMode2 = await approveRoute.POST(
      new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3000" },
        body: JSON.stringify({
          classId: ptiClass,
          sessionId: ptiSess5,
          lessonId: "COL_HW5",
          lessonKind: "HOMEWORK",
          studentId: "STU_PA",
          submissionId: "SUB_CP1_PA",
          decision: "GRADE",
          feedbackHtml: "<p>Cross col</p>",
        }),
      })
    );
    assert.equal(crossColApproveMode2.status, 400, "Approve Mode 2 phải chặn duyệt submissionId của CP1 trong cột COL_HW5");

    const redoParseErr = await submissionsRoute.POST(
      new Request("http://127.0.0.1:3000/api/homework-grader/submissions", {
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3000" },
        body: JSON.stringify({
          classId: ptiClass,
          sessionId: ptiSess5,
          lessonId: "COL_HW5",
          lessonKind: "HOMEWORK",
          studentId: "STU_GK",
          submissionId: "SUB_CP1_GK",
          decision: "REDO",
          feedbackHtml: "<p>REDO parse err</p>",
        }),
      })
    );
    assert.equal(redoParseErr.status, 400, "Cấm đặt REDO cho bài PARSE_ERROR");

    // Dual-task BTVN (PRACTICE_TASK1 + PRACTICE_TASK2 both named index.html)
    const jsaClass = "TEST_HW394_JSA";
    const jsaSess3 = `${jsaClass}_SESS_03`;
    studentRepo.upsert({ classId: jsaClass, studentId: "STU_JSA_1", fullName: "Nguyễn Hữu Phước", isActive: 1 });
    scoreMatrixRepo.save(jsaClass, {
      success: true,
      classId: jsaClass,
      classCode: jsaClass,
      scrapedAt: new Date().toISOString(),
      summary: { totalStudents: 1, totalColumns: 1, gradedCells: 0, submittedUngradedCells: 1, notSubmittedCells: 0, redoCells: 0, zeroScoreCells: 0 },
      columns: [{ colIndex: 0, columnId: "COL_JSA_HW3", lessonId: "COL_JSA_HW3", title: "Homework 3", sessionNumber: 3, lessonType: "REVIEW_AND_PRACTICE" }],
      rows: [
        {
          studentId: "STU_JSA_1",
          fullName: "Nguyễn Hữu Phước",
          isActive: true,
          averageScore: null,
          gradedCount: 0,
          submittedUngradedCount: 1,
          notSubmittedCount: 0,
          redoCount: 0,
          cells: {
            COL_JSA_HW3: {
              columnId: "COL_JSA_HW3",
              lessonId: "COL_JSA_HW3",
              sessionNumber: 3,
              status: "SUBMITTED_UNGRADED",
              score: null,
              maxScore: 100,
              submissionId: "SUB_JSA_T1",
              attachments: ["uploads/1795613534707-index.html", "uploads/1795613617041-index.html"],
              practiceTasks: [
                {
                  submissionId: "SUB_JSA_T1",
                  category: "PRACTICE_TASK1",
                  taskIndex: 1,
                  status: "SUBMITTED_UNGRADED",
                  score: null,
                  attachments: ["uploads/1795613534707-index.html"],
                  teacherNote: "",
                  submittedAt: "",
                },
                {
                  submissionId: "SUB_JSA_T2",
                  category: "PRACTICE_TASK2",
                  taskIndex: 2,
                  status: "SUBMITTED_UNGRADED",
                  score: null,
                  attachments: ["uploads/1795613617041-index.html"],
                  teacherNote: "",
                  submittedAt: "",
                },
              ],
              rawText: "Chưa chấm (0/2)",
            },
          },
        },
      ],
    });
    setLmsHttpTransportForTest(async ({ url }) => {
      if (url.includes("get-presigned-url")) {
        const key = new URL(url).searchParams.get("key") || "";
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ success: true, url: `https://mindx-learning-materials.hn.ss.bfcplatform.vn/${key}` })),
        };
      }
      if (url.includes("1795613534707-index.html")) {
        return { status: 200, headers: {}, body: Buffer.from("<!doctype html><html><body>Task 1</body></html>", "utf8") };
      }
      if (url.includes("1795613617041-index.html")) {
        return { status: 200, headers: {}, body: Buffer.from("<!doctype html><html><body>Task 2</body></html>", "utf8") };
      }
      return { status: 404, headers: {}, body: Buffer.alloc(0) };
    });

    const dlDual = await SubmissionDownloader.downloadLessonSubmissions({
      classId: jsaClass,
      classCode: jsaClass,
      sessionId: jsaSess3,
      lessonId: "COL_JSA_HW3",
      lessonKind: "HOMEWORK",
      sessionNumber: 3,
      forceScrapeMatrix: false,
    });
    assert.equal(dlDual.success, true);
    assert.equal(dlDual.items.length, 2, "Phải tách đủ cả 2 task PRACTICE_TASK1 và PRACTICE_TASK2");
    assert.ok(dlDual.items.find((i) => i.submissionId === "SUB_JSA_T1")?.parsedContent?.extractedText.includes("Task 1"));
    assert.ok(dlDual.items.find((i) => i.submissionId === "SUB_JSA_T2")?.parsedContent?.extractedText.includes("Task 2"));

    const getJsaRes = await submissionsRoute.GET(
      new Request(
        `http://127.0.0.1:3000/api/homework-grader/submissions?classId=${jsaClass}&sessionId=${jsaSess3}&lessonId=COL_JSA_HW3&lessonKind=HOMEWORK`,
        { headers: { host: "127.0.0.1:3000" } }
      )
    );
    const getJsaJson = await getJsaRes.json();
    assert.equal(getJsaJson.data.submissions.length, 2);
    assert.deepEqual(
      getJsaJson.data.submissions.map((s: any) => s.taskLabel).sort(),
      ["Bài TH 1", "Bài TH 2"]
    );
    console.log("  -> [HW394-03] PASS");

    // =========================================================================
    // [HW394-04] HomeworkGradeWorker HTML Normalizer (entities, <h3>, <strong>:, <code>)
    // + MarkStudentSubmission (Dual-task) + RequestRedoSubmission (BTVN) + Fallback Download
    // =========================================================================
    console.log("\n[HW394-04] Kiểm tra HomeworkGradeWorker (HTML entities, <h3>, REDO trên BTVN, 2-task modal) & Fallback #tabpanel-3...");
    setLmsHttpTransportForTest(null);
    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext();
    const page = await ctx.newPage();

    const interceptedMutations: any[] = [];
    await page.route("https://lms.mindx.edu.vn/**", async (route: any) => {
      await route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><html><body></body></html>" });
    });
    await page.route("https://lms-api.mindx.edu.vn/**", async (route: any) => {
      const body = route.request().postDataJSON?.() || {};
      interceptedMutations.push(body);
      const p = body.variables?.payload || {};
      if (body.operationName === "MarkStudentSubmission") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            data: {
              studentHomework: {
                markStudentSubmission: {
                  id: p.id,
                  score: Number(p.score),
                  note: p.note,
                  status: "MARKED",
                  classId: "lms-cls-gw",
                  lessonId: "COL_GW_HW3",
                  studentUid: "uid-gw-1",
                },
              },
            },
          }),
        });
        return;
      }
      if (body.operationName === "RequestRedoSubmission") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            data: {
              studentHomework: {
                requestRedoSubmission: {
                  id: p.id,
                  note: p.note,
                  status: "REDO",
                  classId: "lms-cls-gw",
                  lessonId: "COL_GW_HW3",
                  studentUid: "uid-gw-1",
                },
              },
            },
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    });

    const bm = BrowserManager.getInstance();
    const origGetPage = bm.getPage;
    const origAuth = authService.ensureAuthenticated;
    const origOpenDrawer = LmsHelpers.openClassDrawer;
    const origSwitchTab = LmsHelpers.switchDrawerTab;
    bm.getPage = async () => page;
    authService.ensureAuthenticated = async () => true as any;
    LmsHelpers.openClassDrawer = async () => ({} as any);
    LmsHelpers.switchDrawerTab = async () => {};

    try {
      const gwClass = "TEST_HW394_GW";
      const gwSess = `${gwClass}_SESS_03`;
      studentRepo.upsert({ classId: gwClass, studentId: "STU_GW_1", fullName: "Nguyễn Trần Phương Anh", isActive: 1 });
      scoreMatrixRepo.save(gwClass, {
        success: true,
        classId: gwClass,
        classCode: gwClass,
        lmsClassId: "lms-cls-gw",
        scrapedAt: new Date().toISOString(),
        summary: { totalStudents: 1, totalColumns: 1, gradedCells: 0, submittedUngradedCells: 1, notSubmittedCells: 0, redoCells: 0, zeroScoreCells: 0 },
        columns: [{ colIndex: 0, columnId: "COL_GW_HW3", lessonId: "COL_GW_HW3", title: "Homework 3", sessionNumber: 3, lessonType: "REVIEW_AND_PRACTICE" }],
        rows: [
          {
            studentId: "STU_GW_1",
            studentUid: "uid-gw-1",
            fullName: "Nguyễn Trần Phương Anh",
            isActive: true,
            averageScore: null,
            gradedCount: 0,
            submittedUngradedCount: 1,
            notSubmittedCount: 0,
            redoCount: 0,
            cells: {
              COL_GW_HW3: {
                columnId: "COL_GW_HW3",
                lessonId: "COL_GW_HW3",
                sessionNumber: 3,
                status: "SUBMITTED_UNGRADED",
                score: null,
                maxScore: 100,
                submissionId: "SUB_GW_T1",
                attachments: ["uploads/1795613534707-index.html", "uploads/1795613617041-index.html"],
                practiceTasks: [
                  { submissionId: "SUB_GW_T1", category: "PRACTICE_TASK1", taskIndex: 1, status: "SUBMITTED_UNGRADED", score: null, attachments: ["uploads/1795613534707-index.html"], teacherNote: "", submittedAt: "" },
                  { submissionId: "SUB_GW_T2", category: "PRACTICE_TASK2", taskIndex: 2, status: "SUBMITTED_UNGRADED", score: null, attachments: ["uploads/1795613617041-index.html"], teacherNote: "", submittedAt: "" },
                ],
                rawText: "Chưa chấm (0/2)",
              },
            },
          },
        ],
      });

      // Task 1: GRADE with tricky HTML entities (&#x27;, &#34;, &#273;, &amp;lt;, <h3>, <strong>...</strong>:, <code>a < b</code>)
      const trickyFeedback =
        "<h3>Nhận xét bài làm</h3><p><strong>Điểm tốt:</strong> Con xử lý đúng điều kiện <code>a &lt; b</code> và chuỗi &#x27;All finished&#x27; (&#34;&#273;úng&#34;, giữ nguyên &amp;lt;tag&amp;gt;).</p>";
      const recT1: any = {
        classId: gwClass,
        sessionId: gwSess,
        studentId: "STU_GW_1",
        submissionId: "SUB_GW_T1",
        originalFileName: "index.html",
        localFilePath: "",
        fileHash: "hash-t1",
        parseStatus: "PARSED",
        parseErrorReason: null,
        criteriaGradesJson: "[]",
        calculatedScore: 85,
        teacherOverrideScore: null,
        decision: "GRADE",
        feedbackHtml: trickyFeedback,
        contentHash: "",
        status: "APPROVED",
        verifiedAt: null,
        errorMessage: null,
        lmsSubmittedCount: 1,
        lmsAttachmentsFingerprint: computeLmsAttachmentsFingerprint([
          "uploads/1795613534707-index.html",
        ]),
        lmsSubmissionStatus: "SUBMITTED",
      };
      recT1.contentHash = computeHomeworkContentHash(recT1);
      homeworkSubmissionRepo.upsert(recT1);

      // Task 2: REDO on regular BTVN!
      const recT2: any = {
        classId: gwClass,
        sessionId: gwSess,
        studentId: "STU_GW_1",
        submissionId: "SUB_GW_T2",
        originalFileName: "index.html",
        localFilePath: "",
        fileHash: "hash-t2",
        parseStatus: "PARSED",
        parseErrorReason: null,
        criteriaGradesJson: "[]",
        calculatedScore: 0,
        teacherOverrideScore: null,
        decision: "REDO",
        feedbackHtml: "<p><strong>Cần làm lại:</strong> Con chưa hoàn thành yêu cầu Bài 2.</p>",
        contentHash: "",
        status: "APPROVED",
        verifiedAt: null,
        errorMessage: null,
        lmsSubmittedCount: 1,
        lmsAttachmentsFingerprint: computeLmsAttachmentsFingerprint([
          "uploads/1795613617041-index.html",
        ]),
        lmsSubmissionStatus: "SUBMITTED",
      };
      recT2.contentHash = computeHomeworkContentHash(recT2);
      homeworkSubmissionRepo.upsert(recT2);

      const gwTeacherCreds = resolveLmsCredentialsForRole("TEACHER");
      setLmsBootstrapHandlerForTest(async () => ({
        role: "TEACHER",
        username: gwTeacherCreds.username || "teacher@mindx.edu.vn",
        email: gwTeacherCreds.username || "teacher@mindx.edu.vn",
        userId: "teacher-uid-hw394-04",
        firebaseApiKey: "test-key",
        idToken: "mock-id-token-hw394-04",
        refreshToken: "mock-refresh-hw394-04",
        expiresAtMs: Date.now() + 3600 * 1000,
        updatedAt: new Date().toISOString(),
      }));
      setLmsHttpTransportForTest(async ({ body }) => {
        const parsed = body ? JSON.parse(String(body)) : {};
        if (parsed.operationName === "FindStudentSubmissionByClass") {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: Buffer.from(
              JSON.stringify({
                data: {
                  findStudentSubmissionByClass: {
                    lessons: [{ id: "COL_GW_HW3", name: "Homework 3", type: "REVIEW_AND_PRACTICE", isActive: true, displayOrder: 3 }],
                    students: [{ id: "STU_GW_1", studentUid: "uid-gw-1", displayName: "Nguyễn Trần Phương Anh" }],
                    submissions: [
                      {
                        id: "SUB_GW_T1",
                        classId: "lms-cls-gw",
                        lessonId: "COL_GW_HW3",
                        studentUid: "uid-gw-1",
                        status: "SUBMITTED",
                        score: null,
                        note: "",
                        submittedCount: 1,
                        content: { attachments: ["uploads/1795613534707-index.html"] },
                      },
                      {
                        id: "SUB_GW_T2",
                        classId: "lms-cls-gw",
                        lessonId: "COL_GW_HW3",
                        studentUid: "uid-gw-1",
                        status: "SUBMITTED",
                        score: null,
                        note: "",
                        submittedCount: 1,
                        content: { attachments: ["uploads/1795613617041-index.html"] },
                      },
                    ],
                  },
                },
              }),
              "utf8"
            ),
          };
        }
        return { status: 404, headers: {}, body: Buffer.alloc(0) };
      });

      await page.goto("https://lms.mindx.edu.vn/admin/classes");
      await page.setContent(`
        <div aria-labelledby="class-detail" class="MuiDrawer-paperAnchorRight">
          <div id="tabpanel-3">
            <div class="lms-grid-root">
              <div class="lms-student-row">
                <div class="startCell">
                  <div><div>Nguyễn Trần Phương Anh</div><svg data-testid="ExpandMoreIcon"></svg></div>
                </div>
                <div class="submissionCell" id="cell-hw3">Submitted(0/2)</div>
              </div>
            </div>
          </div>
        </div>
        <div id="mui-dialog-host"></div>
        <script>
          (() => {
            window.tasks = [
              { id: 'SUB_GW_T1', idx: 1, file: '1795613534707-index.html', status: 'SUBMITTED', score: 0, noteHtml: '' },
              { id: 'SUB_GW_T2', idx: 2, file: '1795613617041-index.html', status: 'SUBMITTED', score: 0, noteHtml: '' },
            ];
            window.expanded = false;
            function renderCell() {
              const c = document.getElementById('cell-hw3');
              if (!window.expanded) { c.textContent = 'Submitted(0/2)'; return; }
              c.innerHTML = window.tasks.map((t, i) => {
                const stText = t.status === 'MARKED' ? (t.score + '/100') : (t.status === 'REDO' ? 'Redo Requested' : '--/100');
                const btnLabel = t.status === 'SUBMITTED' ? 'Mark' : 'Update';
                return '<div class="taskCard"><h6>Practice task (No ' + t.idx + ')</h6><h5>' + stText + '</h5><button type="button" data-task-idx="' + i + '">' + btnLabel + '</button></div>';
              }).join('');
              c.querySelectorAll('button[data-task-idx]').forEach((b) => {
                b.onclick = (ev) => { ev.stopPropagation(); openModal(Number(b.getAttribute('data-task-idx'))); };
              });
            }
            function closeModal() { document.getElementById('mui-dialog-host').innerHTML = ''; }
            function openModal(idx) {
              const t = window.tasks[idx];
              const host = document.getElementById('mui-dialog-host');
              host.innerHTML =
                '<div role="dialog" aria-labelledby="alert-dialog-title" class="MuiDialog-paper">' +
                '  <div id="alert-dialog-title">${gwClass}-Lesson 3-Nguyễn Trần Phương Anh-Practice task ' + t.idx + '</div>' +
                '  <div>Submission</div>' +
                '  <div><a href="https://mindx-learning-materials.hn.ss.bfcplatform.vn/uploads/' + t.file + '">' + t.file + '</a></div>' +
                '  <label><input type="radio" name="act" value="MARK" ' + (t.status !== 'REDO' ? 'checked' : '') + ' /> Mark</label>' +
                '  <label><input type="radio" name="act" value="REDO" ' + (t.status === 'REDO' ? 'checked' : '') + ' /> Redo</label>' +
                '  <input type="text" placeholder="Input score" class="MuiOutlinedInput-input" id="sc-in" />' +
                '  <div class="ql-editor" contenteditable="true" id="q-in"></div>' +
                '  <button type="button" id="ex-btn">Exit</button>' +
                '  <button type="button" id="sv-btn">Save</button>' +
                '</div>';
              const sc = document.getElementById('sc-in');
              sc.value = String(t.score || 0);
              const q = document.getElementById('q-in');
              q.innerHTML = t.noteHtml || '';
              document.getElementById('ex-btn').onclick = closeModal;
              document.getElementById('sv-btn').onclick = async () => {
                const isRedo = document.querySelector('input[value="REDO"]').checked;
                const noteHtml = q.innerHTML;
                const op = isRedo ? 'RequestRedoSubmission' : 'MarkStudentSubmission';
                const res = await fetch('https://lms-api.mindx.edu.vn/', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    operationName: op,
                    query: isRedo
                      ? 'mutation RequestRedoSubmission($payload: RequestRedoCommand!) { studentHomework { requestRedoSubmission(payload: $payload) { id status note } } }'
                      : 'mutation MarkStudentSubmission($payload: MarkStudentSubmissionCommand!) { studentHomework { markStudentSubmission(payload: $payload) { id score status note } } }',
                    variables: { payload: isRedo ? { id: t.id, note: noteHtml } : { id: t.id, score: String(sc.value), note: noteHtml } },
                  }),
                });
                if (res.ok) {
                  t.status = isRedo ? 'REDO' : 'MARKED';
                  if (!isRedo) t.score = Number(sc.value);
                  t.noteHtml = noteHtml;
                  closeModal();
                  renderCell();
                }
              };
            }
            document.getElementById('cell-hw3').onclick = () => { window.expanded = true; renderCell(); };
            document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });
          })();
        </script>
      `);

      const gwRes = await HomeworkGradeWorker.saveApprovedGrades({
        classId: gwClass,
        classCode: gwClass,
        sessionId: gwSess,
        lessonId: "COL_GW_HW3",
        lessonKind: "HOMEWORK",
        lmsClassIdOverride: "lms-cls-gw",
        forcePlaywright: true,
      });
      assert.equal(gwRes.failedCount, 0, `Đẩy điểm & REDO phải 0 lỗi: ${JSON.stringify(gwRes.results)}`);
      assert.equal(gwRes.verifiedCount, 2, "Cả Task 1 (GRADE + tricky HTML) và Task 2 (REDO) phải VERIFIED");
      assert.equal(interceptedMutations.some((m) => m.operationName === "MarkStudentSubmission" && m.variables?.payload?.id === "SUB_GW_T1"), true);
      assert.equal(interceptedMutations.some((m) => m.operationName === "RequestRedoSubmission" && m.variables?.payload?.id === "SUB_GW_T2"), true);

      // Verify Playwright #tabpanel-3 fallback download finds student by Vietnamese name (NOT STU_...)
      const fbOutPath = path.join(tmpRoot, "fb_download.html");
      await page.route("https://mindx-learning-materials.hn.ss.bfcplatform.vn/**", async (route: any) => {
        await route.fulfill({ status: 200, contentType: "text/html", body: "<html><body>Fallback OK</body></html>" });
      });
      // Inject mocked request.get on page so requestCtxGetAllowedWithManualRedirects fetches via route/buffer
      (page as any).request = {
        get: async (url: string) => ({
          status: () => 200,
          ok: () => true,
          headers: () => ({}),
          body: async () => Buffer.from(`<html><body>Downloaded:${url}</body></html>`, "utf8"),
        }),
      };
      const fbOk = await (SubmissionDownloader as any).downloadSingleAttachmentFromLms(
        page,
        { dismissForbiddenToast: async () => {} },
        {
          classCode: gwClass,
          studentId: "STU_GW_1",
          fullName: "Nguyễn Trần Phương Anh",
          submissionId: "SUB_GW_T2",
          attachmentRef: "uploads/1795613617041-index.html",
          fileName: "1795613617041-index.html",
          taskIndex: 2,
        },
        0,
        fbOutPath
      );
      assert.equal(fbOk, true, "Playwright fallback #tabpanel-3 phải tìm đúng Task 2 trùng tên index.html theo timestamp/href");
      assert.ok(
        fs.readFileSync(fbOutPath, "utf8").includes("1795613617041-index.html"),
        "Fallback Task 2 phải tải đúng file 1795613617041-index.html chứ không tải nhầm Task 1"
      );

      // Review P0 #1: HomeworkGradeWorker MUST isolate Homework 5 vs CP1 when both share _SESS_05
      const isoClass = "TEST_HW394_ISO5";
      const isoSess5 = `${isoClass}_SESS_05`;
      studentRepo.upsert({ classId: isoClass, studentId: "STU_ISO_1", fullName: "Nguyễn Trần Phương Anh", isActive: 1 });
      scoreMatrixRepo.save(isoClass, {
        success: true,
        classId: isoClass,
        classCode: isoClass,
        scrapedAt: new Date().toISOString(),
        summary: { totalStudents: 1, totalColumns: 2, gradedCells: 0, submittedUngradedCells: 2, notSubmittedCells: 0, redoCells: 0, zeroScoreCells: 0 },
        columns: [
          { colIndex: 0, columnId: "COL_ISO_HW5", lessonId: "COL_ISO_HW5", title: "Homework 5", sessionNumber: 5, lessonType: "REVIEW_AND_PRACTICE" },
          { colIndex: 1, columnId: "COL_ISO_CP1", lessonId: "COL_ISO_CP1", title: "Bài kiểm tra định kỳ lần 1 - CP1", sessionNumber: 5, lessonType: "CHECKPOINT" },
        ],
        rows: [
          {
            studentId: "STU_ISO_1",
            fullName: "Nguyễn Trần Phương Anh",
            isActive: true,
            averageScore: null,
            gradedCount: 0,
            submittedUngradedCount: 2,
            notSubmittedCount: 0,
            redoCount: 0,
            cells: {
              COL_ISO_HW5: { columnId: "COL_ISO_HW5", lessonId: "COL_ISO_HW5", sessionNumber: 5, status: "SUBMITTED_UNGRADED", score: null, maxScore: 100, submissionId: "SUB_ISO_HW5", attachments: ["uploads/1796000000100-hw5.py"], rawText: "Chưa chấm" },
              COL_ISO_CP1: { columnId: "COL_ISO_CP1", lessonId: "COL_ISO_CP1", sessionNumber: 5, status: "SUBMITTED_UNGRADED", score: null, maxScore: 100, submissionId: "SUB_ISO_CP1", attachments: ["uploads/1796000000200-ktra"], rawText: "Chưa chấm" },
            },
          },
        ],
      });
      const isoNote = "<p>Bài làm tốt (a &lt; b).</p>";
      const isoCp1Hash = computeHomeworkContentHash({
        classId: isoClass,
        sessionId: isoSess5,
        studentId: "STU_ISO_1",
        submissionId: "SUB_ISO_CP1",
        fileHash: "h-cp1",
        calculatedScore: 90,
        teacherOverrideScore: null,
        decision: "GRADE",
        feedbackHtml: isoNote,
      });
      homeworkSubmissionRepo.upsert({
        classId: isoClass,
        sessionId: isoSess5,
        studentId: "STU_ISO_1",
        submissionId: "SUB_ISO_CP1",
        originalFileName: "ktra",
        localFilePath: "",
        fileHash: "h-cp1",
        parseStatus: "PARSED",
        parseErrorReason: null,
        criteriaGradesJson: "[]",
        calculatedScore: 90,
        teacherOverrideScore: null,
        decision: "GRADE",
        feedbackHtml: isoNote,
        contentHash: isoCp1Hash,
        status: "APPROVED",
        verifiedAt: null,
        errorMessage: null,
      });
      // Push COL_ISO_HW5 when ONLY SUB_ISO_CP1 is APPROVED -> must see 0 actionable and NOT touch SUB_ISO_CP1!
      const isoRes = await HomeworkGradeWorker.saveApprovedGrades({
        classId: isoClass,
        classCode: isoClass,
        sessionId: isoSess5,
        lessonId: "COL_ISO_HW5",
        lessonKind: "HOMEWORK",
      });
      assert.equal(isoRes.totalCandidates, 0, "Homework 5 không được kéo bài APPROVED của CP1 cùng _SESS_05");
      assert.equal(isoRes.failedCount, 0);
      assert.equal(
        homeworkSubmissionRepo.findBySubmissionId("SUB_ISO_CP1")?.status,
        "APPROVED",
        "Trạng thái APPROVED của SUB_ISO_CP1 phải được giữ nguyên 100%"
      );
      await assert.rejects(
        () =>
          HomeworkGradeWorker.saveApprovedGrades({
            classId: isoClass,
            classCode: isoClass,
            sessionId: isoSess5,
            lessonId: "COL_ISO_HW5",
            lessonKind: "HOMEWORK",
            submissionId: "SUB_ISO_CP1",
          }),
        /Integrity Violation/,
        "Truyền submissionId của CP1 vào COL_ISO_HW5 phải bị chặn [Integrity Violation]"
      );
      console.log("  -> [HW394-04] PASS");
    } finally {
      setLmsBootstrapHandlerForTest(null);
      setLmsHttpTransportForTest(null);
      bm.getPage = origGetPage;
      authService.ensureAuthenticated = origAuth;
      LmsHelpers.openClassDrawer = origOpenDrawer;
      LmsHelpers.switchDrawerTab = origSwitchTab;
      await ctx.close();
    }

    // =========================================================================
    // [HW394-05] Direct Manual Grading on PARSED Rows with Empty Criteria ([])
    // (Võ Trí Dũng case: Draft -> Mode 2 Approve -> Edit -> Re-Approve -> Mode 1 approveAll)
    // =========================================================================
    console.log("\n[HW394-05] Kiểm tra chấm tay trực tiếp trên bài PARSED chưa có tiêu chí AI (draft, duyệt đơn, sửa & duyệt lại, approveAll, chặn tiêu chí dở dang)...");
    const manClass = "TEST_HW394_MAN";
    const manSess5 = `${manClass}_SESS_05`;
    studentRepo.upsert({ classId: manClass, studentId: "STU_MAN_1", fullName: "Võ Trí Dũng", isActive: 1 });
    studentRepo.upsert({ classId: manClass, studentId: "STU_MAN_2", fullName: "Nguyễn Vũ Huyền My", isActive: 1 });
    studentRepo.upsert({ classId: manClass, studentId: "STU_MAN_3", fullName: "Nguyễn Phúc Kiên", isActive: 1 });
    scoreMatrixRepo.save(manClass, {
      success: true,
      classId: manClass,
      classCode: manClass,
      scrapedAt: new Date().toISOString(),
      summary: { totalStudents: 3, totalColumns: 2, gradedCells: 0, submittedUngradedCells: 3, notSubmittedCells: 0, redoCells: 0, zeroScoreCells: 0 },
      columns: [
        { colIndex: 0, columnId: "COL_MAN_HW5", lessonId: "COL_MAN_HW5", title: "Homework 5", sessionNumber: 5, lessonType: "REVIEW_AND_PRACTICE" },
        { colIndex: 1, columnId: "COL_MAN_CP1", lessonId: "COL_MAN_CP1", title: "Bài kiểm tra định kỳ lần 1 - CP1", sessionNumber: 5, lessonType: "CHECKPOINT" },
      ],
      rows: [
        {
          studentId: "STU_MAN_1",
          fullName: "Võ Trí Dũng",
          isActive: true,
          averageScore: null,
          gradedCount: 0,
          submittedUngradedCount: 1,
          notSubmittedCount: 1,
          redoCount: 0,
          cells: {
            COL_MAN_HW5: { columnId: "COL_MAN_HW5", lessonId: "COL_MAN_HW5", sessionNumber: 5, status: "NOT_SUBMITTED", score: null, maxScore: 100, attachments: [], rawText: "Chưa nộp" },
            COL_MAN_CP1: { columnId: "COL_MAN_CP1", lessonId: "COL_MAN_CP1", sessionNumber: 5, status: "SUBMITTED_UNGRADED", score: null, quizScore: 80, maxScore: 100, submissionId: "SUB_MAN_1", attachments: ["uploads/1-CP1.py"], rawText: "Chưa chấm" },
          },
        },
        {
          studentId: "STU_MAN_2",
          fullName: "Nguyễn Vũ Huyền My",
          isActive: true,
          averageScore: null,
          gradedCount: 0,
          submittedUngradedCount: 1,
          notSubmittedCount: 1,
          redoCount: 0,
          cells: {
            COL_MAN_HW5: { columnId: "COL_MAN_HW5", lessonId: "COL_MAN_HW5", sessionNumber: 5, status: "NOT_SUBMITTED", score: null, maxScore: 100, attachments: [], rawText: "Chưa nộp" },
            COL_MAN_CP1: { columnId: "COL_MAN_CP1", lessonId: "COL_MAN_CP1", sessionNumber: 5, status: "SUBMITTED_UNGRADED", score: null, quizScore: 90, maxScore: 100, submissionId: "SUB_MAN_2", attachments: ["uploads/2-BTKT"], rawText: "Chưa chấm" },
          },
        },
        {
          studentId: "STU_MAN_3",
          fullName: "Nguyễn Phúc Kiên",
          isActive: true,
          averageScore: null,
          gradedCount: 0,
          submittedUngradedCount: 1,
          notSubmittedCount: 1,
          redoCount: 0,
          cells: {
            COL_MAN_HW5: { columnId: "COL_MAN_HW5", lessonId: "COL_MAN_HW5", sessionNumber: 5, status: "NOT_SUBMITTED", score: null, maxScore: 100, attachments: [], rawText: "Chưa nộp" },
            COL_MAN_CP1: { columnId: "COL_MAN_CP1", lessonId: "COL_MAN_CP1", sessionNumber: 5, status: "SUBMITTED_UNGRADED", score: null, quizScore: 70, maxScore: 100, submissionId: "SUB_MAN_3", attachments: ["uploads/3-cp1.py"], rawText: "Chưa chấm" },
          },
        },
      ],
    });

    for (const [subId, stuId, fname, fhash] of [
      ["SUB_MAN_1", "STU_MAN_1", "CP1.py", "hash-man-1"],
      ["SUB_MAN_2", "STU_MAN_2", "BTKT___nh_k__1", "hash-man-2"],
      ["SUB_MAN_3", "STU_MAN_3", "checkpoint1.py", "hash-man-3"],
    ] as const) {
      homeworkSubmissionRepo.upsert({
        classId: manClass,
        sessionId: manSess5,
        studentId: stuId,
        submissionId: subId,
        originalFileName: fname,
        localFilePath: "",
        fileHash: fhash,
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
      });
    }

    // (a) Direct manual draft save on PARSED row with criteriaGradesJson: "[]" (both omitted and [] criteria)
    const manDraft1 = await submissionsRoute.POST(
      new Request("http://127.0.0.1:3000/api/homework-grader/submissions", {
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3000" },
        body: JSON.stringify({
          classId: manClass,
          sessionId: manSess5,
          lessonId: "COL_MAN_CP1",
          lessonKind: "CHECKPOINT",
          studentId: "STU_MAN_1",
          submissionId: "SUB_MAN_1",
          teacherOverrideScore: 60,
          decision: "GRADE",
          feedbackHtml: "<p>Con viết tốt lớp Homework và 3 đối tượng, cần hoàn thiện all_finished.</p>",
          rubric: cp1Rubric,
        }),
      })
    );
    assert.equal(manDraft1.status, 200, "Lưu nháp chấm tay trực tiếp (bỏ criteriaGrades) phải HTTP 200");
    const manDraft1Json = await manDraft1.json();
    assert.equal(manDraft1Json.data.status, "WAITING_APPROVAL");
    assert.equal(manDraft1Json.data.teacherOverrideScore, 60);

    // Partial non-empty criteria (2 of 4) MUST STILL fail closed with HTTP 400!
    const partialCriteriaDraft = await submissionsRoute.POST(
      new Request("http://127.0.0.1:3000/api/homework-grader/submissions", {
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3000" },
        body: JSON.stringify({
          classId: manClass,
          sessionId: manSess5,
          lessonId: "COL_MAN_CP1",
          lessonKind: "CHECKPOINT",
          studentId: "STU_MAN_1",
          submissionId: "SUB_MAN_1",
          criteriaGrades: [
            { criterionId: "CRIT_01", earnedPoints: 20, maxPoints: 20, evidenceSnippet: "class Homework", deductionReason: "OK" },
            { criterionId: "CRIT_02", earnedPoints: 20, maxPoints: 20, evidenceSnippet: "class HomeworkList", deductionReason: "OK" },
          ],
          rubric: cp1Rubric,
        }),
      })
    );
    assert.equal(partialCriteriaDraft.status, 400, "Tiêu chí dở dang (2/4) vẫn phải bị ScoreAuditor chặn HTTP 400");

    const partialCriteriaApprove = await approveRoute.POST(
      new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3000" },
        body: JSON.stringify({
          classId: manClass,
          sessionId: manSess5,
          lessonId: "COL_MAN_CP1",
          lessonKind: "CHECKPOINT",
          studentId: "STU_MAN_1",
          submissionId: "SUB_MAN_1",
          fileHash: "hash-man-1",
          feedbackHtml: manDraft1Json.data.feedbackHtml,
          decision: "GRADE",
          teacherOverrideScore: 60,
          criteriaGrades: [
            { criterionId: "CRIT_01", earnedPoints: 20, maxPoints: 20, evidenceSnippet: "class Homework", deductionReason: "OK" },
            { criterionId: "CRIT_02", earnedPoints: 20, maxPoints: 20, evidenceSnippet: "class HomeworkList", deductionReason: "OK" },
          ],
          rubric: cp1Rubric,
        }),
      })
    );
    assert.equal(partialCriteriaApprove.status, 400, "Duyệt với tiêu chí dở dang (2/4) vẫn phải bị chặn HTTP 400");

    // (b) Mode 2 direct manual approve on PARSED row with criteriaGrades: []
    const manApprove1 = await approveRoute.POST(
      new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3000" },
        body: JSON.stringify({
          classId: manClass,
          sessionId: manSess5,
          lessonId: "COL_MAN_CP1",
          lessonKind: "CHECKPOINT",
          studentId: "STU_MAN_1",
          submissionId: "SUB_MAN_1",
          fileHash: "hash-man-1",
          feedbackHtml: manDraft1Json.data.feedbackHtml,
          decision: "GRADE",
          teacherOverrideScore: 60,
          criteriaGrades: [],
          rubric: cp1Rubric,
        }),
      })
    );
    assert.equal(manApprove1.status, 200, "Duyệt đơn chấm tay trực tiếp (Mode 2) trên bài PARSED phải HTTP 200");
    const manApprove1Json = await manApprove1.json();
    assert.equal(manApprove1Json.data.status, "APPROVED");
    assert.equal(manApprove1Json.data.calculatedScore, 60);
    assert.equal(manApprove1Json.data.teacherOverrideScore, 60);
    assert.ok(manApprove1Json.data.contentHash && manApprove1Json.data.contentHash.length >= 32);
    const manApprove1Crit = JSON.parse(manApprove1Json.data.criteriaGradesJson || "[]");
    assert.equal(manApprove1Crit.length, 1);
    assert.equal(manApprove1Crit[0].criterionId, "MANUAL_TEACHER_GRADE");
    assert.equal(manApprove1Crit[0].earnedPoints, 60);

    // (c) Edit manual score (60 -> 75) & feedback -> demotes cleanly -> Re-approve Mode 2
    const manEdit = await submissionsRoute.POST(
      new Request("http://127.0.0.1:3000/api/homework-grader/submissions", {
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3000" },
        body: JSON.stringify({
          classId: manClass,
          sessionId: manSess5,
          lessonId: "COL_MAN_CP1",
          lessonKind: "CHECKPOINT",
          studentId: "STU_MAN_1",
          submissionId: "SUB_MAN_1",
          teacherOverrideScore: 75,
          decision: "GRADE",
          feedbackHtml: "<p>Đã chấm lại: Con trình bày mạch lạc hơn, nâng lên 75 điểm.</p>",
          criteriaGrades: manApprove1Crit,
          rubric: cp1Rubric,
        }),
      })
    );
    assert.equal(manEdit.status, 200, "Sửa điểm/nhận xét sau khi đã duyệt chấm tay phải HTTP 200");
    const manEditJson = await manEdit.json();
    assert.equal(manEditJson.data.status, "WAITING_APPROVAL", "Sửa sau duyệt phải hạ về WAITING_APPROVAL");
    assert.equal(manEditJson.data.contentHash, "", "Sửa sau duyệt phải xóa contentHash cũ");
    assert.equal(manEditJson.data.calculatedScore, 75);

    const manReApprove = await approveRoute.POST(
      new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3000" },
        body: JSON.stringify({
          classId: manClass,
          sessionId: manSess5,
          lessonId: "COL_MAN_CP1",
          lessonKind: "CHECKPOINT",
          studentId: "STU_MAN_1",
          submissionId: "SUB_MAN_1",
          fileHash: "hash-man-1",
          feedbackHtml: manEditJson.data.feedbackHtml,
          decision: "GRADE",
          teacherOverrideScore: 75,
          criteriaGrades: JSON.parse(manEditJson.data.criteriaGradesJson || "[]"),
          rubric: cp1Rubric,
        }),
      })
    );
    assert.equal(manReApprove.status, 200, "Duyệt lại bài chấm tay sau khi chỉnh sửa phải HTTP 200");
    const manReApproveJson = await manReApprove.json();
    assert.equal(manReApproveJson.data.status, "APPROVED");
    assert.equal(manReApproveJson.data.calculatedScore, 75);

    // (d) Mode 1 approveAll: approves manually-scored SUB_MAN_2, SKIPS ungraded SUB_MAN_3!
    const manDraft2 = await submissionsRoute.POST(
      new Request("http://127.0.0.1:3000/api/homework-grader/submissions", {
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3000" },
        body: JSON.stringify({
          classId: manClass,
          sessionId: manSess5,
          lessonId: "COL_MAN_CP1",
          lessonKind: "CHECKPOINT",
          studentId: "STU_MAN_2",
          submissionId: "SUB_MAN_2",
          teacherOverrideScore: 65,
          decision: "GRADE",
          feedbackHtml: "<p>Con làm được cả 2 lớp, cần sửa lỗi gõ compeleted-Fales.</p>",
          criteriaGrades: [],
          rubric: cp1Rubric,
        }),
      })
    );
    assert.equal(manDraft2.status, 200);
    const manDraft2Json = await manDraft2.json();

    const manApproveAll = await approveRoute.POST(
      new Request("http://127.0.0.1:3000/api/homework-grader/approve", {
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3000" },
        body: JSON.stringify({
          classId: manClass,
          sessionId: manSess5,
          lessonId: "COL_MAN_CP1",
          lessonKind: "CHECKPOINT",
          approveAll: true,
          rubric: cp1Rubric,
          reviewedSubmissions: [
            {
              submissionId: "SUB_MAN_2",
              fileHash: "hash-man-2",
              feedbackHtml: manDraft2Json.data.feedbackHtml,
              decision: "GRADE",
              teacherOverrideScore: 65,
              criteriaGrades: [],
            },
            {
              submissionId: "SUB_MAN_3",
              fileHash: "hash-man-3",
              feedbackHtml: "",
              decision: "GRADE",
              teacherOverrideScore: null,
              criteriaGrades: [],
            },
          ],
        }),
      })
    );
    assert.equal(manApproveAll.status, 200);
    const manApproveAllJson = await manApproveAll.json();
    assert.ok(
      manApproveAllJson.data.approvedIds.includes("SUB_MAN_2"),
      "approveAll phải duyệt bài PARSED đã nhập điểm tay + nhận xét (SUB_MAN_2)"
    );
    assert.equal(
      manApproveAllJson.data.approvedIds.includes("SUB_MAN_3"),
      false,
      "approveAll KHÔNG được duyệt bài chưa chấm (teacherOverrideScore === null && criteriaGrades === [])"
    );
    assert.ok(
      manApproveAllJson.data.skippedIds.some((x: any) => x.submissionId === "SUB_MAN_3"),
      "SUB_MAN_3 chưa chấm phải nằm trong skippedIds"
    );
    assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_MAN_2")?.status, "APPROVED");
    assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_MAN_3")?.status, "PENDING");
    console.log("  -> [HW394-05] PASS");

    // =========================================================================
    // [HW394-06] HomeworkAiGrader: responseSchema, 1-Time Retry on Missing earnedPoints,
    // ENCOURAGING vs STRICT Prompt Assertions & Failure Safety
    // =========================================================================
    console.log("\n[HW394-06] Kiểm tra HomeworkAiGrader (responseSchema, tự thử lại 1 lần khi thiếu earnedPoints, ENCOURAGING vs STRICT, không xóa bài đã duyệt)...");
    assert.ok(cp1Rubric, "Phải có barem PTI_SESSION_05");
    const aiClass = "TEST_HW394_AI";
    const aiSess5 = `${aiClass}_SESS_05`;
    studentRepo.upsert({ classId: aiClass, studentId: "STU_AI_VTD", fullName: "Võ Trí Dũng", isActive: 1 });
    studentRepo.upsert({ classId: aiClass, studentId: "STU_AI_LOCKED", fullName: "Nguyễn Trần Phương Anh", isActive: 1 });

    const aiCodePath = path.join(tmpRoot, "ai_vtd_cp1.py");
    fs.writeFileSync(
      aiCodePath,
      `class Homework:\n    def __init__(self, name, priority, completed=False):\n        self.name = name\n        self.priority = priority\n        self.completed = completed\n\nclass HomeworkList:\n    def __init__(self):\n        self.items = []\n    def add_item(self, item):\n        self.items.append(item)\n    def all_finished(self):\n        if `,
      "utf8"
    );
    homeworkSubmissionRepo.upsert({
      classId: aiClass,
      sessionId: aiSess5,
      studentId: "STU_AI_VTD",
      submissionId: "SUB_AI_VTD",
      originalFileName: "CP1.py",
      localFilePath: aiCodePath,
      fileHash: "pre-hash-vtd",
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
    });

    const geminiClient = geminiClientMod.getGeminiClient();
    const origGetGenerativeModel = geminiClient.getGenerativeModel.bind(geminiClient);
    let capturedSchemas: any[] = [];
    let capturedPrompts: string[] = [];
    let mockMode: "RETRY_ONCE" | "ALWAYS_FAIL" | "STRICT_OK" = "RETRY_ONCE";
    let callCount = 0;

    (geminiClient as any).getGenerativeModel = (params: any) => {
      capturedSchemas.push(params?.generationConfig?.responseSchema);
      return {
        generateContent: async (parts: any[]) => {
          callCount += 1;
          const promptText = Array.isArray(parts) ? String(parts[0] || "") : String(parts || "");
          capturedPrompts.push(promptText);
          if (mockMode === "RETRY_ONCE" && callCount === 1) {
            // Simulate the exact Võ Trí Dũng bug: valid JSON missing earnedPoints on every criterion!
            return {
              response: {
                text: () =>
                  JSON.stringify({
                    anonymousId: "STUDENT_01",
                    suggestedDecision: "GRADE",
                    feedbackHtml: "<p>STUDENT_01 viết tốt phần lớp Homework.</p>",
                    criteriaGrades: [
                      { criterionId: "CRIT_01", criterionName: "Homework", maxPoints: 20, evidenceSnippet: "class Homework", deductionReason: "Tốt" },
                      { criterionId: "CRIT_02", criterionName: "HomeworkList", maxPoints: 20, evidenceSnippet: "class HomeworkList", deductionReason: "Tốt" },
                      { criterionId: "CRIT_03", criterionName: "Danh sách", maxPoints: 30, evidenceSnippet: "Chưa tạo đủ", deductionReason: "Thiếu 3 đối tượng" },
                      { criterionId: "CRIT_04", criterionName: "all_finished", maxPoints: 30, evidenceSnippet: "if ", deductionReason: "Viết dở" },
                    ],
                  }),
              },
            };
          }
          if (mockMode === "ALWAYS_FAIL") {
            return {
              response: {
                text: () =>
                  JSON.stringify({
                    anonymousId: "STUDENT_01",
                    suggestedDecision: "GRADE",
                    feedbackHtml: "<p>Thiếu điểm</p>",
                    criteriaGrades: [
                      { criterionId: "CRIT_01", maxPoints: 20, evidenceSnippet: "class Homework", deductionReason: "Missing earnedPoints" },
                    ],
                  }),
              },
            };
          }
          return {
            response: {
              text: () =>
                JSON.stringify({
                  anonymousId: "STUDENT_01",
                  suggestedDecision: "GRADE",
                  feedbackHtml: "<p>STUDENT_01 đã hoàn thành tốt lớp Homework và HomeworkList.</p>",
                  criteriaGrades: [
                    { criterionId: "CRIT_01", criterionName: "Homework", earnedPoints: 20, maxPoints: 20, evidenceSnippet: "class Homework", deductionReason: "Đúng cấu trúc" },
                    { criterionId: "CRIT_02", criterionName: "HomeworkList", earnedPoints: 18, maxPoints: 20, evidenceSnippet: "class HomeworkList", deductionReason: "Đúng add_item" },
                    { criterionId: "CRIT_03", criterionName: "Danh sách", earnedPoints: 15, maxPoints: 30, evidenceSnippet: "Chưa tạo đủ 3 bài", deductionReason: "Cần thêm đối tượng" },
                    { criterionId: "CRIT_04", criterionName: "all_finished", earnedPoints: 6, maxPoints: 30, evidenceSnippet: "if ", deductionReason: "Viết dở dòng cuối" },
                  ],
                }),
            },
          };
        },
      };
    };

    try {
      // (a) Retry once on missing earnedPoints in ENCOURAGING mode
      mockMode = "RETRY_ONCE";
      callCount = 0;
      capturedSchemas = [];
      capturedPrompts = [];
      const retryRes = await HomeworkAiGrader.gradeSingleSubmission(
        {
          classId: aiClass,
          classCode: aiClass,
          sessionId: aiSess5,
          studentId: "STU_AI_VTD",
          fullName: "Võ Trí Dũng",
          submissionId: "SUB_AI_VTD",
          originalFileName: "CP1.py",
          localFilePath: aiCodePath,
        },
        cp1Rubric,
        { anonymousId: "STUDENT_01", isCheckpoint: true, gradingMode: "ENCOURAGING" }
      );
      assert.equal(callCount, 2, "HomeworkAiGrader phải tự gọi thử lại đúng 1 lần khi lần 1 thiếu earnedPoints");
      assert.equal(retryRes.status, "WAITING_APPROVAL");
      assert.equal(retryRes.calculatedScore, 59, "Tổng điểm phải được TypeScript tự cộng = 20+18+15+6 = 59");
      assert.equal(retryRes.criteriaGrades.length, 4);
      const reqFields: string[] = capturedSchemas[0]?.properties?.criteriaGrades?.items?.required || [];
      assert.ok(reqFields.includes("earnedPoints"), "responseSchema bắt buộc yêu cầu trường earnedPoints");
      assert.ok(
        capturedPrompts[0].includes("KHUYẾN KHÍCH TỪNG PHẦN"),
        "Prompt chế độ ENCOURAGING phải chứa hướng dẫn chấm khuyến khích từng phần"
      );
      assert.ok(
        capturedPrompts[1].includes("NHẮC LẠI BẮT BUỘC") && !capturedPrompts[1].includes("Võ Trí Dũng"),
        "Prompt thử lại lần 2 phải kèm thông báo lỗi kiểm toán và ẩn danh sạch PII"
      );

      // (b) STRICT mode prompt assertion
      mockMode = "STRICT_OK";
      callCount = 0;
      capturedPrompts = [];
      const strictRes = await HomeworkAiGrader.gradeSingleSubmission(
        {
          classId: aiClass,
          classCode: aiClass,
          sessionId: aiSess5,
          studentId: "STU_AI_VTD",
          fullName: "Võ Trí Dũng",
          submissionId: "SUB_AI_VTD",
          originalFileName: "CP1.py",
          localFilePath: aiCodePath,
        },
        cp1Rubric,
        { anonymousId: "STUDENT_01", isCheckpoint: true, gradingMode: "STRICT" }
      );
      assert.equal(callCount, 1);
      assert.equal(strictRes.status, "WAITING_APPROVAL");
      assert.ok(
        capturedPrompts[0].includes("CHẶT THEO BAREM (STRICT)"),
        "Prompt chế độ STRICT phải chứa hướng dẫn chấm chặt barem"
      );
      assert.equal(
        capturedPrompts[0].includes("KHUYẾN KHÍCH TỪNG PHẦN"),
        false,
        "Prompt chế độ STRICT không được chứa hướng dẫn ENCOURAGING"
      );

      // (c) Failing after retry persists errorMessage on untouched PENDING row, and NEVER wipes APPROVED row!
      homeworkSubmissionRepo.upsert({
        classId: aiClass,
        sessionId: aiSess5,
        studentId: "STU_AI_VTD",
        submissionId: "SUB_AI_FAIL_ROW",
        originalFileName: "CP1.py",
        localFilePath: aiCodePath,
        fileHash: "pre-hash-fail",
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
      });
      const lockedRec: any = {
        classId: aiClass,
        sessionId: aiSess5,
        studentId: "STU_AI_LOCKED",
        submissionId: "SUB_AI_LOCKED",
        originalFileName: "CP1.py",
        localFilePath: aiCodePath,
        fileHash: "pre-hash-locked",
        parseStatus: "PARSED",
        parseErrorReason: null,
        criteriaGradesJson: JSON.stringify([{ criterionId: "MANUAL_TEACHER_GRADE", earnedPoints: 88, maxPoints: 100 }]),
        calculatedScore: 88,
        teacherOverrideScore: 88,
        decision: "GRADE",
        feedbackHtml: "<p>Đã duyệt chấm tay 88 điểm.</p>",
        contentHash: "",
        status: "APPROVED",
        verifiedAt: null,
        errorMessage: null,
      };
      lockedRec.contentHash = computeHomeworkContentHash(lockedRec);
      homeworkSubmissionRepo.upsert(lockedRec);

      mockMode = "ALWAYS_FAIL";
      callCount = 0;
      const failRes = await HomeworkAiGrader.gradeSingleSubmission(
        {
          classId: aiClass,
          classCode: aiClass,
          sessionId: aiSess5,
          studentId: "STU_AI_VTD",
          fullName: "Võ Trí Dũng",
          submissionId: "SUB_AI_FAIL_ROW",
          originalFileName: "CP1.py",
          localFilePath: aiCodePath,
        },
        cp1Rubric,
        { anonymousId: "STUDENT_01", isCheckpoint: true, gradingMode: "ENCOURAGING" }
      );
      assert.equal(failRes.status, "FAILED");
      const dbFailRow = homeworkSubmissionRepo.findBySubmissionId("SUB_AI_FAIL_ROW");
      assert.equal(dbFailRow?.status, "FAILED", "Dòng PENDING khi AI lỗi sau thử lại phải lưu status=FAILED");
      assert.ok(dbFailRow?.errorMessage && dbFailRow.errorMessage.length > 0, "Phải lưu errorMessage để UI hiển thị lý do lỗi AI");

      const lockedRes = await HomeworkAiGrader.gradeSingleSubmission(
        {
          classId: aiClass,
          classCode: aiClass,
          sessionId: aiSess5,
          studentId: "STU_AI_LOCKED",
          fullName: "Nguyễn Trần Phương Anh",
          submissionId: "SUB_AI_LOCKED",
          originalFileName: "CP1.py",
          localFilePath: aiCodePath,
        },
        cp1Rubric,
        { anonymousId: "STUDENT_02", isCheckpoint: true, gradingMode: "ENCOURAGING" }
      );
      assert.equal(lockedRes.status, "APPROVED", "Bài đã APPROVED tuyệt đối không được bị AI lỗi ghi đè");
      const dbLockedAfter = homeworkSubmissionRepo.findBySubmissionId("SUB_AI_LOCKED");
      assert.equal(dbLockedAfter?.status, "APPROVED");
      assert.equal(dbLockedAfter?.teacherOverrideScore, 88);
      assert.equal(dbLockedAfter?.contentHash, lockedRec.contentHash);
    } finally {
      (geminiClient as any).getGenerativeModel = origGetGenerativeModel;
    }
    console.log("  -> [HW394-06] PASS");

    // =========================================================================
    // [HW394-07] Live Next.js + Headless Chromium E2E (:3095 Light/Dark)
    // =========================================================================
    console.log("\n[HW394-07] Kiểm thử Live Next.js + Chromium (:3095 Light/Dark 1280×800 & 1440×900: hw-grading-mode-select + chấm tay trực tiếp bài PENDING/PARSED)...");
    const uiClass = "TEST_HW394_UI";
    const uiSess5 = `${uiClass}_SESS_05`;
    saveRunningClasses([
      { classCode: uiClass, courseName: "PTI12 UI", status: "Running", startDate: "2026-10-01", endDate: "2027-01-15" },
    ]);
    studentRepo.upsert({ classId: uiClass, studentId: "STU_UI_PA", fullName: "Nguyễn Trần Phương Anh", isActive: 1 });
    studentRepo.upsert({ classId: uiClass, studentId: "STU_UI_VTD", fullName: "Võ Trí Dũng", isActive: 1 });
    scoreMatrixRepo.save(uiClass, {
      success: true,
      classId: uiClass,
      classCode: uiClass,
      scrapedAt: new Date().toISOString(),
      summary: { totalStudents: 2, totalColumns: 3, gradedCells: 0, submittedUngradedCells: 3, notSubmittedCells: 1, redoCells: 0, zeroScoreCells: 0 },
      columns: [
        { colIndex: 0, columnId: "COL_UI_HW1", lessonId: "COL_UI_HW1", title: "Homework 1", sessionNumber: 1, lessonType: "REVIEW_AND_PRACTICE" },
        { colIndex: 1, columnId: "COL_UI_HW5", lessonId: "COL_UI_HW5", title: "Homework 5", sessionNumber: 5, lessonType: "REVIEW_AND_PRACTICE" },
        { colIndex: 2, columnId: "COL_UI_CP1", lessonId: "COL_UI_CP1", title: "Bài kiểm tra định kỳ lần 1 - CP1", sessionNumber: 5, lessonType: "CHECKPOINT" },
      ],
      rows: [
        {
          studentId: "STU_UI_PA",
          fullName: "Nguyễn Trần Phương Anh",
          isActive: true,
          averageScore: null,
          gradedCount: 0,
          submittedUngradedCount: 2,
          notSubmittedCount: 1,
          redoCount: 0,
          cells: {
            COL_UI_HW1: { columnId: "COL_UI_HW1", lessonId: "COL_UI_HW1", sessionNumber: 1, status: "SUBMITTED_UNGRADED", score: null, quizScore: 80, maxScore: 100, submissionId: "SUB_UI_HW1", attachments: ["uploads/1796000001-btvn1.py"], rawText: "Chưa chấm (0/1)" },
            COL_UI_HW5: { columnId: "COL_UI_HW5", lessonId: "COL_UI_HW5", sessionNumber: 5, status: "SUBMITTED_UNGRADED", score: null, quizScore: 90, maxScore: 100, submissionId: "SUB_UI_HW5", attachments: ["uploads/1796000002-btvn5.py"], rawText: "Chưa chấm (0/1)" },
            COL_UI_CP1: { columnId: "COL_UI_CP1", lessonId: "COL_UI_CP1", sessionNumber: 5, status: "SUBMITTED_UNGRADED", score: null, quizScore: 90, maxScore: 100, submissionId: "SUB_UI_CP1", attachments: ["uploads/1796000003-ktra"], rawText: "Chưa chấm (0/1)" },
          },
        },
        {
          studentId: "STU_UI_VTD",
          fullName: "Võ Trí Dũng",
          isActive: true,
          averageScore: null,
          gradedCount: 0,
          submittedUngradedCount: 1,
          notSubmittedCount: 2,
          redoCount: 0,
          cells: {
            COL_UI_HW1: { columnId: "COL_UI_HW1", lessonId: "COL_UI_HW1", sessionNumber: 1, status: "NOT_SUBMITTED", score: null, maxScore: 100, attachments: [], rawText: "Chưa nộp" },
            COL_UI_HW5: { columnId: "COL_UI_HW5", lessonId: "COL_UI_HW5", sessionNumber: 5, status: "NOT_SUBMITTED", score: null, maxScore: 100, attachments: [], rawText: "Chưa nộp" },
            COL_UI_CP1: { columnId: "COL_UI_CP1", lessonId: "COL_UI_CP1", sessionNumber: 5, status: "SUBMITTED_UNGRADED", score: null, quizScore: 80, maxScore: 100, submissionId: "SUB_UI_CP1_VTD", attachments: ["uploads/1796000004-CP1.py"], rawText: "Chưa chấm (0/1)" },
          },
        },
      ],
    });
    // Pre-populate PARSED drafts for HW5 & CP1 + an ungraded PENDING/PARSED row with empty criteria (Võ Trí Dũng case)
    homeworkSubmissionRepo.upsert({
      classId: uiClass,
      sessionId: uiSess5,
      studentId: "STU_UI_PA",
      submissionId: "SUB_UI_HW5",
      originalFileName: "btvn5.py",
      localFilePath: "",
      fileHash: "ui-hash-hw5",
      parseStatus: "PARSED",
      parseErrorReason: null,
      criteriaGradesJson: "[]",
      calculatedScore: 80,
      teacherOverrideScore: null,
      decision: "GRADE",
      feedbackHtml: "<p>Bài làm BTVN 5 tốt.</p>",
      contentHash: "",
      status: "WAITING_APPROVAL",
      verifiedAt: null,
      errorMessage: null,
    });
    homeworkSubmissionRepo.upsert({
      classId: uiClass,
      sessionId: uiSess5,
      studentId: "STU_UI_PA",
      submissionId: "SUB_UI_CP1",
      originalFileName: "ktra",
      localFilePath: "",
      fileHash: "ui-hash-cp1",
      parseStatus: "PARSED",
      parseErrorReason: null,
      criteriaGradesJson: "[]",
      calculatedScore: 70,
      teacherOverrideScore: null,
      decision: "GRADE",
      feedbackHtml: "<p>Bài làm CP1 tốt.</p>",
      contentHash: "",
      status: "WAITING_APPROVAL",
      verifiedAt: null,
      errorMessage: null,
    });
    const seedPendingVtdRow = () => {
      homeworkSubmissionRepo.upsert({
        classId: uiClass,
        sessionId: uiSess5,
        studentId: "STU_UI_VTD",
        submissionId: "SUB_UI_CP1_VTD",
        originalFileName: "CP1.py",
        localFilePath: "",
        fileHash: "ui-hash-cp1-vtd",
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
        errorMessage: "[ScoreAuditor] Mô phỏng lỗi AI — giáo viên có thể chấm tay trực tiếp.",
      });
    };
    seedPendingVtdRow();

    const baseTsconfig = JSON.parse(fs.readFileSync(path.join(process.cwd(), "tsconfig.json"), "utf8"));
    baseTsconfig.compilerOptions = {
      ...(baseTsconfig.compilerOptions || {}),
      paths: { "@/*": ["../src/*"] },
    };
    fs.mkdirSync(path.dirname(e2eTsconfigAbs), { recursive: true });
    fs.writeFileSync(e2eTsconfigAbs, JSON.stringify(baseTsconfig, null, 2), "utf8");

    const nextBin = path.resolve(process.cwd(), "node_modules", "next", "dist", "bin", "next");
    nextServer = spawn(process.execPath, [nextBin, "dev", "-H", "127.0.0.1", "-p", String(testPort)], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        MINDX_DB_PATH: tmpDbPath,
        MINDX_CONFIG_DIR: tmpConfigDir,
        MINDX_RUNNING_CLASSES_PATH: tmpRunningClassesPath,
        ALLOWED_LOCAL_DIRS: tmpRoot,
        MINDX_ALLOWED_EXTRA_PATHS: tmpRoot,
        MINDX_NEXT_DIST_DIR: e2eDistRel,
        MINDX_NEXT_TSCONFIG_PATH: e2eTsconfigRel,
        NEXT_TELEMETRY_DISABLED: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    nextServer.stdout?.on("data", (d) => serverLogs.push(String(d)));
    nextServer.stderr?.on("data", (d) => serverLogs.push(String(d)));

    await waitForHttpReady(`http://127.0.0.1:${testPort}/api/homework-grader/scores?classId=${uiClass}`, 90000);
    const screenshotDir = String(process.env.MINDX_HW394_SCREENSHOT_DIR || "").trim();

    for (const theme of ["light", "dark"] as const) {
      for (const vp of [{ width: 1280, height: 800 }, { width: 1440, height: 900 }]) {
        if (vp.width === 1280 && theme === "light") {
          seedPendingVtdRow();
        }
        const uiCtx = await browser.newContext({ viewport: vp });
        const uiPage = await uiCtx.newPage();
        const pageErrors: string[] = [];
        const consoleErrors: string[] = [];
        uiPage.on("pageerror", (e: any) => pageErrors.push(String(e)));
        uiPage.on("console", (msg: any) => {
          if (msg.type() === "error") {
            consoleErrors.push(msg.text());
          }
        });
        await uiPage.addInitScript((t: string) => {
          window.localStorage.setItem("mindx_ui_theme", t);
          window.localStorage.setItem("mindx_last_class_code", "TEST_HW394_UI");
          window.localStorage.removeItem("mindx_hw_grading_mode_v1");
        }, theme);

        await uiPage.goto(`http://127.0.0.1:${testPort}/homework-grader?classId=${uiClass}`, {
          waitUntil: "networkidle",
        });
        await uiPage.evaluate((t: string) => {
          document.documentElement.setAttribute("data-theme", t);
        }, theme);
        await uiPage.click('[data-testid="toggle-checkpoint-grader-btn"]');
        await uiPage.waitForSelector('[data-testid="hw-column-select"]', { timeout: 15000 });
        await uiPage.waitForSelector('[data-testid="hw-grading-mode-select"]', { timeout: 10000 });

        // Verify AI Grading Mode selector switches ENCOURAGING <-> STRICT cleanly & persists
        assert.equal(
          await uiPage.locator('[data-testid="hw-grading-mode-select"]').inputValue(),
          "ENCOURAGING",
          "Mặc định chế độ chấm AI phải là ENCOURAGING"
        );
        await uiPage.selectOption('[data-testid="hw-grading-mode-select"]', "STRICT");
        assert.equal(
          await uiPage.evaluate(() => window.localStorage.getItem("mindx_hw_grading_mode_v1")),
          "STRICT",
          "Đổi sang STRICT phải lưu vào localStorage"
        );
        await uiPage.selectOption('[data-testid="hw-grading-mode-select"]', "ENCOURAGING");
        assert.equal(
          await uiPage.evaluate(() => window.localStorage.getItem("mindx_hw_grading_mode_v1")),
          "ENCOURAGING"
        );

        // On CP1: decision select MUST NOT exist
        await uiPage.waitForSelector('text=SUB_UI_CP1', { timeout: 10000 });
        await uiPage.waitForSelector('text=SUB_UI_CP1_VTD', { timeout: 10000 });
        assert.equal(
          await uiPage.locator('[data-testid="hw-decision-select-SUB_UI_CP1"]').count(),
          0,
          "CP1 không được hiện ô chọn REDO"
        );

        // On Light 1280x800: capture screenshot showing grading mode selector + manual row, then test direct manual approve!
        if (vp.width === 1280) {
          if (theme === "light") {
            await uiPage.locator('[data-testid="cp-row-error-note-SUB_UI_CP1_VTD"]').waitFor({ timeout: 5000 });
            await uiPage.locator('[data-testid="hw-grading-mode-select"]').scrollIntoViewIfNeeded();
            await sleep(250);
            if (screenshotDir) {
              fs.mkdirSync(screenshotDir, { recursive: true });
              await uiPage.screenshot({
                path: path.join(screenshotDir, "hw-grader-v395-light-1280x800.png"),
                fullPage: false,
              });
            }
            // Verify Wave 2 (v3.9.60) 2-step UI: NO standalone approve-all / save-lms / approve-single buttons!
            assert.equal(
              await uiPage.locator('[data-testid="cp-approve-all-btn"]').count(),
              0,
              "Không được còn nút standalone cp-approve-all-btn (2. Duyệt tất cả hợp lệ)"
            );
            assert.equal(
              await uiPage.locator('[data-testid="cp-save-lms-btn"]').count(),
              0,
              "Không được còn nút standalone cp-save-lms-btn (3. Đẩy điểm lên LMS)"
            );
            assert.equal(
              await uiPage.locator('[data-testid="cp-approve-single-btn-SUB_UI_CP1_VTD"]').count(),
              0,
              "Không được còn nút standalone cp-approve-single-btn-*"
            );
            await uiPage.locator('[data-testid="cp-approve-and-save-lms-btn"]').waitFor({ timeout: 5000 });
            await uiPage.locator('[data-testid="cp-approve-save-single-btn-STU_UI_VTD"]').waitFor({ timeout: 5000 });

            // Direct manual score + comment + click 1-click "Duyệt & Lưu LMS" on PENDING/PARSED row with empty criteria!
            // Intercept /save-lms (no live LMS in isolated E2E) and verify /approve runs BEFORE /save-lms!
            const singleCallOrder: string[] = [];
            const singleSaveLmsBodies: any[] = [];
            let dbApprovedBeforeSaveLms = false;
            const approveRouteHandler = async (route: any) => {
              singleCallOrder.push("approve");
              await route.continue();
            };
            const saveLmsRouteHandler = async (route: any) => {
              singleCallOrder.push("save-lms");
              const reqBody = route.request().postDataJSON?.() || {};
              singleSaveLmsBodies.push(reqBody);
              const preSaveRow = homeworkSubmissionRepo.findBySubmissionId("SUB_UI_CP1_VTD");
              dbApprovedBeforeSaveLms =
                preSaveRow?.status === "APPROVED" &&
                preSaveRow?.calculatedScore === 60 &&
                preSaveRow?.teacherOverrideScore === 60 &&
                String(preSaveRow?.criteriaGradesJson || "").includes("MANUAL_TEACHER_GRADE");
              await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                  success: true,
                  data: {
                    verifiedCount: 1,
                    totalCandidates: 1,
                    pendingVerificationCount: 0,
                    skippedRedoLockedCount: 0,
                    results: [
                      {
                        submissionId: "SUB_UI_CP1_VTD",
                        success: true,
                        verified: true,
                      },
                    ],
                  },
                }),
              });
            };
            await uiPage.route("**/api/homework-grader/approve", approveRouteHandler);
            await uiPage.route("**/api/homework-grader/save-lms", saveLmsRouteHandler);
            try {
              await uiPage.fill('[data-testid="cp-score-input-SUB_UI_CP1_VTD"]', "60");
              await uiPage.fill(
                '[data-testid="cp-feedback-input-SUB_UI_CP1_VTD"]',
                "Con xây dựng tốt lớp Homework và 3 đối tượng, cần hoàn thiện thêm hàm all_finished."
              );
              await uiPage.click('[data-testid="cp-approve-save-single-btn-STU_UI_VTD"]');
              await uiPage.waitForSelector(
                'text=Đã đẩy và xác thực Read-after-Write thành công 1 bài Checkpoint lên MindX LMS!',
                { timeout: 15000 }
              );
              await uiPage.waitForSelector('text=Chấm tay', { timeout: 10000 });
            } finally {
              await uiPage.unroute("**/api/homework-grader/approve", approveRouteHandler);
              await uiPage.unroute("**/api/homework-grader/save-lms", saveLmsRouteHandler);
            }
            assert.deepEqual(
              singleCallOrder,
              ["approve", "save-lms"],
              `Single 1-click phải gọi /approve TRƯỚC /save-lms, thực tế: ${JSON.stringify(singleCallOrder)}`
            );
            assert.equal(singleSaveLmsBodies.length, 1);
            assert.equal(singleSaveLmsBodies[0]?.submissionId, "SUB_UI_CP1_VTD");
            assert.equal(
              dbApprovedBeforeSaveLms,
              true,
              "SQLite PHẢI đã chuyển APPROVED (60đ, MANUAL_TEACHER_GRADE) TRƯỚC KHI gọi /save-lms!"
            );
            const approvedVtd = homeworkSubmissionRepo.findBySubmissionId("SUB_UI_CP1_VTD");
            assert.equal(approvedVtd?.status, "APPROVED", "Bài Võ Trí Dũng sau khi bấm 1 chạm phải ở trạng thái APPROVED trong DB test");
            assert.equal(approvedVtd?.calculatedScore, 60);
            assert.equal(approvedVtd?.teacherOverrideScore, 60);
            assert.ok(String(approvedVtd?.criteriaGradesJson || "").includes("MANUAL_TEACHER_GRADE"));
          } else if (theme === "dark" && screenshotDir) {
            await uiPage.locator('[data-testid="hw-grading-mode-select"]').scrollIntoViewIfNeeded();
            await sleep(250);
            fs.mkdirSync(screenshotDir, { recursive: true });
            await uiPage.screenshot({
              path: path.join(screenshotDir, "hw-grader-v395-dark-1280x800.png"),
              fullPage: false,
            });
          }
        }

        // Switch to Homework 5 via dropdown
        await uiPage.selectOption('[data-testid="hw-column-select"]', "5::COL_UI_HW5");
        await uiPage.waitForSelector('text=SUB_UI_HW5', { timeout: 10000 });
        assert.equal(await uiPage.locator('text=SUB_UI_CP1').count(), 0, "Homework 5 không được hiện bài của CP1");
        assert.equal(
          await uiPage.locator('[data-testid="hw-decision-select-SUB_UI_HW5"]').count(),
          1,
          "BTVN (Homework 5) phải hiện ô chọn Chấm điểm / Làm lại"
        );

        const hasOverflow = await uiPage.evaluate(
          () => document.documentElement.scrollWidth > window.innerWidth + 2
        );
        assert.equal(hasOverflow, false, `Không được tràn ngang ở ${theme} ${vp.width}x${vp.height}`);
        assert.equal(pageErrors.length, 0, `Không được có lỗi JS runtime: ${pageErrors.join("; ")}`);
        assert.equal(
          consoleErrors.length,
          0,
          `Không được có lỗi console/hydration ở ${theme} ${vp.width}x${vp.height}: ${consoleErrors.join("; ")}`
        );
        await uiCtx.close();
      }
    }
    console.log("  -> [HW394-07] PASS");

    // =========================================================================
    // [HW394-08] HomeworkGradeWorker Step 6 Modal-Reopen Resilience,
    // Strict Fail-Closed GraphQL Read-after-Write Fallback & ANSI Code Stripping
    // =========================================================================
    console.log("\n[HW394-08] Kiểm tra Step 6 modal-reopen retry (bottom row + toast + collapse), GraphQL Read-after-Write fallback fail-closed & lọc mã màu ANSI...");

    // Unit check for stripAnsiCodes
    const rawAnsiSample =
      "locator.waitFor: Timeout 6000ms exceeded.\nCall log:\n\x1b[2m  - waiting for locator('.MuiDialog-paper').last() to be visible\x1b[22m\n\x1b[31mError\x1b[0m";
    const strippedSample = stripAnsiCodes(rawAnsiSample);
    assert.equal(/\x1b/.test(strippedSample), false, "stripAnsiCodes phải loại sạch mọi ký tự ESC (\\x1b)");
    assert.equal(strippedSample.includes("[2m") || strippedSample.includes("[22m"), false, "Không còn mã [2m/[22m");
    assert.ok(strippedSample.includes("waiting for locator('.MuiDialog-paper').last() to be visible"));

    const s6Class = "TEST_HW394_STEP6";
    const s6Sess5 = `${s6Class}_SESS_05`;
    const s6LmsClassId = "lms-cls-s6-vtd";
    const s6LessonId = "COL_S6_CP1";
    const s6StudentUid = "uid-vtd-s6";
    const s6FeedbackHtml =
      "<p><strong>Điểm mạnh:</strong> Con xây dựng tốt lớp Homework và xử lý đầu vào rõ ràng.</p><p><strong>Cần cải thiện:</strong> Hoàn thiện hàm all_finished và kiểm tra biến lặp.</p>";

    studentRepo.upsert({ classId: s6Class, studentId: "STU_S6_VTD", fullName: "Võ Trí Dũng", isActive: 1 });
    scoreMatrixRepo.save(s6Class, {
      success: true,
      classId: s6Class,
      classCode: s6Class,
      lmsClassId: s6LmsClassId,
      scrapedAt: new Date().toISOString(),
      summary: { totalStudents: 1, totalColumns: 1, gradedCells: 0, submittedUngradedCells: 1, notSubmittedCells: 0, redoCells: 0, zeroScoreCells: 0 },
      columns: [
        { colIndex: 0, columnId: s6LessonId, lessonId: s6LessonId, title: "Bài kiểm tra định kỳ lần 1 - CP1", sessionNumber: 5, lessonType: "CHECKPOINT" },
      ],
      rows: [
        {
          studentId: "STU_S6_VTD",
          studentUid: s6StudentUid,
          fullName: "Võ Trí Dũng",
          isActive: true,
          averageScore: null,
          gradedCount: 0,
          submittedUngradedCount: 1,
          notSubmittedCount: 0,
          redoCount: 0,
          cells: {
            [s6LessonId]: {
              columnId: s6LessonId,
              lessonId: s6LessonId,
              sessionNumber: 5,
              status: "SUBMITTED_UNGRADED",
              score: null,
              quizScore: 80,
              maxScore: 100,
              submissionId: "SUB_S6_1",
              attachments: ["uploads/1796389903752-CP1.py"],
              rawText: "Chưa chấm (0/1)",
            },
          },
        },
      ],
    });

    const seedS6Submission = (subId: string, score = 63, noteHtml = s6FeedbackHtml) => {
      const rec: any = {
        classId: s6Class,
        sessionId: s6Sess5,
        studentId: "STU_S6_VTD",
        submissionId: subId,
        originalFileName: "CP1.py",
        localFilePath: "",
        fileHash: `hash-${subId}`,
        parseStatus: "PARSED",
        parseErrorReason: null,
        criteriaGradesJson: JSON.stringify([
          { criterionId: "MANUAL_TEACHER_GRADE", criterionName: "Chấm tay", earnedPoints: score, maxPoints: 100 },
        ]),
        calculatedScore: score,
        teacherOverrideScore: score,
        decision: "GRADE",
        feedbackHtml: noteHtml,
        contentHash: "",
        status: "APPROVED",
        verifiedAt: null,
        errorMessage: null,
        lmsSubmittedCount: 1,
        lmsAttachmentsFingerprint: computeLmsAttachmentsFingerprint([
          "uploads/1796389903752-CP1.py",
        ]),
        lmsSubmissionStatus: "SUBMITTED",
      };
      rec.contentHash = computeHomeworkContentHash(rec);
      homeworkSubmissionRepo.upsert(rec);
      return rec;
    };

    const s6Ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const s6Page = await s6Ctx.newPage();
    let s6CurrentSubId = "SUB_S6_1";
    let s6MutationSent = false;
    await s6Page.route("https://lms.mindx.edu.vn/**", async (route: any) => {
      await route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><html><body></body></html>" });
    });
    await s6Page.route("https://lms-api.mindx.edu.vn/**", async (route: any) => {
      const body = route.request().postDataJSON?.() || {};
      const p = body.variables?.payload || {};
      if (body.operationName === "MarkStudentSubmission") {
        s6MutationSent = true;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            data: {
              studentHomework: {
                markStudentSubmission: {
                  id: p.id,
                  score: Number(p.score),
                  note: p.note,
                  status: "MARKED",
                  classId: s6LmsClassId,
                  lessonId: s6LessonId,
                  studentUid: s6StudentUid,
                },
              },
            },
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    });

    const renderS6Board = async (cfg: {
      subId: string;
      failReopenAttempts: number; // 1 = fail attempt 1 then open on attempt 2; 99 = always fail reopen
      collapseAfterSave?: boolean;
      skipCellScoreUpdate?: boolean;
      showSnackbar?: boolean;
    }) => {
      await s6Page.goto("https://lms.mindx.edu.vn/admin/classes");
      const fillerRows = Array.from({ length: 7 }, (_, i) => {
        const idx = i + 1;
        return `<div class="lms-student-row" style="height:140px;display:flex;border-bottom:1px solid #ddd;">
          <div class="startCell"><div><div>Học Viên Khác ${idx}</div><svg data-testid="ExpandMoreIcon"></svg></div></div>
          <div class="submissionCell">Not submitted</div>
        </div>`;
      }).join("");
      await s6Page.setContent(`
        <div aria-labelledby="class-detail" class="MuiDrawer-paperAnchorRight" style="height:600px;overflow-y:auto;">
          <div id="tabpanel-3" style="height:560px;overflow-y:auto;">
            <div class="lms-grid-root">
              ${fillerRows}
              <div class="lms-student-row" style="height:140px;display:flex;">
                <div class="startCell">
                  <div><div>Võ Trí Dũng</div><svg data-testid="ExpandMoreIcon"></svg></div>
                </div>
                <div class="submissionCell" id="cell-s6-cp1">Submitted(0/1)</div>
              </div>
            </div>
          </div>
        </div>
        ${
          cfg.showSnackbar
            ? `<div class="MuiSnackbar-root" style="position:fixed;bottom:16px;right:16px;z-index:9999;background:#222;color:#fff;padding:12px;">
                 <span>Lưu thành công</span>
                 <button type="button" aria-label="Close"><svg data-testid="CloseIcon"></svg></button>
               </div>`
            : ""
        }
        <div id="mui-dialog-host"></div>
        <script>
          (() => {
            window.__scrollCenterCalls = 0;
            const origScrollIntoView = Element.prototype.scrollIntoView;
            Element.prototype.scrollIntoView = function(arg) {
              if (arg && typeof arg === 'object' && arg.block === 'center') {
                window.__scrollCenterCalls += 1;
              }
              return origScrollIntoView.apply(this, arguments);
            };
            document.querySelectorAll('.MuiSnackbar-root button[aria-label="Close"]').forEach((b) => {
              b.onclick = () => b.closest('.MuiSnackbar-root')?.remove();
            });
            window.__reopenClicks = 0;
            window.__savedOnce = false;
            window.__expanded = false;
            window.__task = { id: '${cfg.subId}', file: '1796389903752-CP1.py', status: 'SUBMITTED', score: 0, noteHtml: '' };
            function renderCell() {
              const c = document.getElementById('cell-s6-cp1');
              if (!window.__expanded) {
                c.textContent = window.__task.status === 'MARKED' && !${Boolean(cfg.skipCellScoreUpdate)}
                  ? (window.__task.score + '/100')
                  : 'Submitted(0/1)';
                return;
              }
              const stText = window.__task.status === 'MARKED' && !${Boolean(cfg.skipCellScoreUpdate)}
                ? (window.__task.score + '/100')
                : '--/100';
              const btnLabel = window.__task.status === 'SUBMITTED' ? 'Mark' : 'Update';
              c.innerHTML = '<div class="taskCard"><h6>Checkpoint 1</h6><h5>' + stText + '</h5><button type="button" id="act-btn-s6">' + btnLabel + '</button></div>';
              const btn = document.getElementById('act-btn-s6');
              btn.onclick = (ev) => {
                ev.stopPropagation();
                if (window.__savedOnce) {
                  window.__reopenClicks += 1;
                  if (window.__reopenClicks <= ${cfg.failReopenAttempts}) {
                    return; // Simulate modal-reopen click flake / unresponsive LMS React UI
                  }
                }
                openModal();
              };
            }
            function closeModal() { document.getElementById('mui-dialog-host').innerHTML = ''; }
            function openModal() {
              const t = window.__task;
              const host = document.getElementById('mui-dialog-host');
              host.innerHTML =
                '<div role="dialog" aria-labelledby="alert-dialog-title" class="MuiDialog-paper">' +
                '  <div id="alert-dialog-title">${s6Class}-Lesson 5-Võ Trí Dũng-CP1</div>' +
                '  <div>Submission</div>' +
                '  <div><a href="https://mindx-learning-materials.hn.ss.bfcplatform.vn/uploads/' + t.file + '">' + t.file + '</a></div>' +
                '  <label><input type="radio" name="act" value="MARK" checked /> Mark</label>' +
                '  <input type="text" placeholder="Input score" class="MuiOutlinedInput-input" id="sc-in" />' +
                '  <div class="ql-editor" contenteditable="true" id="q-in"></div>' +
                '  <button type="button" id="ex-btn">Exit</button>' +
                '  <button type="button" id="sv-btn">Save</button>' +
                '</div>';
              document.getElementById('sc-in').value = String(t.score || 0);
              document.getElementById('q-in').innerHTML = t.noteHtml || '';
              document.getElementById('ex-btn').onclick = closeModal;
              document.getElementById('sv-btn').onclick = async () => {
                const scVal = document.getElementById('sc-in').value;
                const noteHtml = document.getElementById('q-in').innerHTML;
                const res = await fetch('https://lms-api.mindx.edu.vn/', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    operationName: 'MarkStudentSubmission',
                    query: 'mutation MarkStudentSubmission($payload: MarkStudentSubmissionCommand!) { studentHomework { markStudentSubmission(payload: $payload) { id score status note classId lessonId studentUid } } }',
                    variables: { payload: { id: t.id, score: String(scVal), note: noteHtml } },
                  }),
                });
                if (res.ok) {
                  t.status = 'MARKED';
                  t.score = Number(scVal);
                  t.noteHtml = noteHtml;
                  window.__savedOnce = true;
                  closeModal();
                  if (${Boolean(cfg.collapseAfterSave)}) {
                    window.__expanded = false;
                  }
                  renderCell();
                }
              };
            }
            document.getElementById('cell-s6-cp1').onclick = () => { window.__expanded = true; renderCell(); };
            document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });
          })();
        </script>
      `);
    };

    const origBmGetPageS6 = bm.getPage;
    const origAuthS6 = authService.ensureAuthenticated;
    const origOpenDrawerS6 = LmsHelpers.openClassDrawer;
    const origSwitchTabS6 = LmsHelpers.switchDrawerTab;
    const prevApiReadEnv = process.env.MINDX_LMS_API_READ;
    bm.getPage = async () => s6Page;
    authService.ensureAuthenticated = async () => true as any;
    LmsHelpers.openClassDrawer = async () => ({} as any);
    LmsHelpers.switchDrawerTab = async () => {};

    try {
      // Configure isolated GraphQL test transport for S6 Playwright pre-Save live version check & post-Save GraphQL fallback
      const teacherCreds = resolveLmsCredentialsForRole("TEACHER");
      setLmsBootstrapHandlerForTest(async () => ({
        role: "TEACHER",
        username: teacherCreds.username || "teacher@mindx.edu.vn",
        email: teacherCreds.username || "teacher@mindx.edu.vn",
        userId: "teacher-uid-test",
        firebaseApiKey: "test-api-key",
        idToken: "mock-teacher-id-token",
        refreshToken: "mock-teacher-refresh-token",
        expiresAtMs: Date.now() + 3600 * 1000,
        updatedAt: new Date().toISOString(),
      }));

      let gqlCallCount = 0;
      let gqlSubPayload: Record<string, any> = {};
      setLmsHttpTransportForTest(async ({ body }) => {
        const parsed = body ? JSON.parse(String(body)) : {};
        if (parsed.operationName === "FindStudentSubmissionByClass") {
          const subForResponse = !s6MutationSent
            ? {
                id: s6CurrentSubId,
                classId: s6LmsClassId,
                lessonId: s6LessonId,
                studentUid: s6StudentUid,
                status: "SUBMITTED",
                score: null,
                note: "",
                submittedCount: 1,
                content: { attachments: ["uploads/1796389903752-CP1.py"] },
              }
            : {
                submittedCount: 1,
                content: { attachments: ["uploads/1796389903752-CP1.py"] },
                ...gqlSubPayload,
              };
          if (s6MutationSent) {
            gqlCallCount += 1;
          }
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: Buffer.from(
              JSON.stringify({
                data: {
                  findStudentSubmissionByClass: {
                    lessons: [{ id: s6LessonId, name: "CP1", type: "CHECKPOINT", isActive: true, displayOrder: 5 }],
                    students: [{ id: "STU_S6_VTD", studentUid: s6StudentUid, displayName: "Võ Trí Dũng", lessonIds: [s6LessonId] }],
                    submissions: [subForResponse],
                  },
                },
              }),
              "utf8"
            ),
          };
        }
        return { status: 404, headers: {}, body: Buffer.alloc(0) };
      });

      // --- Regression Test 1: Step 6 modal-reopen flake on attempt 1 + bottom-row scroll + toast + post-Save collapse -> retry attempt 2 VERIFIED ---
      s6CurrentSubId = "SUB_S6_1";
      s6MutationSent = false;
      seedS6Submission("SUB_S6_1", 63, s6FeedbackHtml);
      await renderS6Board({
        subId: "SUB_S6_1",
        failReopenAttempts: 1,
        collapseAfterSave: true,
        showSnackbar: true,
      });
      const resFlake = await HomeworkGradeWorker.saveApprovedGrades({
        classId: s6Class,
        classCode: s6Class,
        sessionId: s6Sess5,
        lessonId: s6LessonId,
        lessonKind: "CHECKPOINT",
        submissionId: "SUB_S6_1",
        forcePlaywright: true,
      });
      assert.equal(resFlake.failedCount, 0, `Test 1 (flake attempt 1 -> retry 2) phải 0 lỗi: ${JSON.stringify(resFlake.results)}`);
      assert.equal(resFlake.verifiedCount, 1, "Test 1 phải VERIFIED sau khi retry mở lại modal");
      assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_S6_1")?.status, "VERIFIED");
      const t1Metrics = await s6Page.evaluate(() => ({
        reopenClicks: (window as any).__reopenClicks,
        scrollCenterCalls: (window as any).__scrollCenterCalls,
        snackbarsLeft: document.querySelectorAll(".MuiSnackbar-root").length,
      }));
      assert.equal(t1Metrics.reopenClicks, 2, "Phải thực hiện click lần 1 (flake) và mở thành công ở lần 2");
      assert.ok(t1Metrics.scrollCenterCalls > 0, "Phải gọi scrollIntoView({ block: 'center' }) cho hàng cuối bảng");
      assert.equal(t1Metrics.snackbarsLeft, 0, "Phải đóng sạch MUI Snackbar toast trước khi click nút");

      process.env.MINDX_LMS_API_READ = "true";

      // --- Regression Test 2a: All 3 modal-reopen attempts fail, live GraphQL matches (score 63, MARKED, note) -> VERIFIED ---
      s6CurrentSubId = "SUB_S6_2A";
      s6MutationSent = false;
      seedS6Submission("SUB_S6_2A", 63, s6FeedbackHtml);
      gqlCallCount = 0;
      gqlSubPayload = {
        id: "SUB_S6_2A",
        classId: s6LmsClassId,
        lessonId: s6LessonId,
        studentUid: s6StudentUid,
        status: "MARKED",
        score: 63,
        note: s6FeedbackHtml,
      };
      await renderS6Board({ subId: "SUB_S6_2A", failReopenAttempts: 99 });
      const resGqlOk = await HomeworkGradeWorker.saveApprovedGrades({
        classId: s6Class,
        classCode: s6Class,
        sessionId: s6Sess5,
        lessonId: s6LessonId,
        lessonKind: "CHECKPOINT",
        submissionId: "SUB_S6_2A",
        forcePlaywright: true,
      });
      assert.equal(resGqlOk.failedCount, 0, `Test 2a (GraphQL fallback matching) phải 0 lỗi: ${JSON.stringify(resGqlOk.results)}`);
      assert.equal(resGqlOk.verifiedCount, 1, "Test 2a phải VERIFIED khi GraphQL khớp đủ score/status/note/id");
      assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_S6_2A")?.status, "VERIFIED");
      assert.equal(gqlCallCount, 1, "GraphQL FindStudentSubmissionByClass phải được gọi đúng 1 lần");
      assert.equal(
        await s6Page.evaluate(() => (window as any).__reopenClicks),
        3,
        "Phải thử đủ cả 3 lần mở lại modal trước khi lùi về GraphQL fallback"
      );
      const recentInfoLogs = jobLogRepo.getRecentLogs(20);
      assert.ok(
        recentInfoLogs.some(
          (l) =>
            l.submissionId === "SUB_S6_2A" &&
            l.level === "INFO" &&
            l.message.includes("FindStudentSubmissionByClass")
        ),
        "Phải ghi nhật ký INFO xác nhận đã dùng GraphQL fallback"
      );

      // --- Regression Test 2b: All 3 modal-reopen attempts fail, GraphQL returns mismatched score (50 !== 63) -> FAIL CLOSED ---
      s6CurrentSubId = "SUB_S6_2B";
      s6MutationSent = false;
      seedS6Submission("SUB_S6_2B", 63, s6FeedbackHtml);
      gqlCallCount = 0;
      gqlSubPayload = {
        id: "SUB_S6_2B",
        classId: s6LmsClassId,
        lessonId: s6LessonId,
        studentUid: s6StudentUid,
        status: "MARKED",
        score: 50,
        note: s6FeedbackHtml,
      };
      await renderS6Board({ subId: "SUB_S6_2B", failReopenAttempts: 99 });
      const resGqlBadScore = await HomeworkGradeWorker.saveApprovedGrades({
        classId: s6Class,
        classCode: s6Class,
        sessionId: s6Sess5,
        lessonId: s6LessonId,
        lessonKind: "CHECKPOINT",
        submissionId: "SUB_S6_2B",
        forcePlaywright: true,
      });
      assert.equal(resGqlBadScore.verifiedCount, 0, "Test 2b: score 50 !== 63 tuyệt đối KHÔNG được VERIFIED");
      assert.equal(resGqlBadScore.failedCount, 1, "Test 2b phải fail-closed (failedCount=1)");
      assert.equal(resGqlBadScore.results[0]?.verified, false);
      assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_S6_2B")?.status, "FAILED");
      assert.ok(
        String(resGqlBadScore.results[0]?.error || "").includes("50") &&
          String(resGqlBadScore.results[0]?.error || "").includes("63"),
        `Lỗi Test 2b phải báo rõ lệch điểm 50 vs 63, nhận được: ${resGqlBadScore.results[0]?.error}`
      );

      // --- Regression Test 2c: All 3 modal-reopen attempts fail, GraphQL returns mismatched note -> FAIL CLOSED ---
      s6CurrentSubId = "SUB_S6_2C";
      s6MutationSent = false;
      seedS6Submission("SUB_S6_2C", 63, s6FeedbackHtml);
      gqlCallCount = 0;
      gqlSubPayload = {
        id: "SUB_S6_2C",
        classId: s6LmsClassId,
        lessonId: s6LessonId,
        studentUid: s6StudentUid,
        status: "MARKED",
        score: 63,
        note: "<p>Nhận xét bị sai lệch hoàn toàn trên máy chủ LMS.</p>",
      };
      await renderS6Board({ subId: "SUB_S6_2C", failReopenAttempts: 99 });
      const resGqlBadNote = await HomeworkGradeWorker.saveApprovedGrades({
        classId: s6Class,
        classCode: s6Class,
        sessionId: s6Sess5,
        lessonId: s6LessonId,
        lessonKind: "CHECKPOINT",
        submissionId: "SUB_S6_2C",
        forcePlaywright: true,
      });
      assert.equal(resGqlBadNote.verifiedCount, 0, "Test 2c: lệch nhận xét tuyệt đối KHÔNG được VERIFIED");
      assert.equal(resGqlBadNote.failedCount, 1);
      assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_S6_2C")?.status, "FAILED");

      // --- Regression Test 2d: All 3 modal-reopen attempts fail, GraphQL returns wrong lessonId -> FAIL CLOSED ---
      s6CurrentSubId = "SUB_S6_2D";
      s6MutationSent = false;
      seedS6Submission("SUB_S6_2D", 63, s6FeedbackHtml);
      gqlCallCount = 0;
      gqlSubPayload = {
        id: "SUB_S6_2D",
        classId: s6LmsClassId,
        lessonId: "COL_WRONG_LESSON",
        studentUid: s6StudentUid,
        status: "MARKED",
        score: 63,
        note: s6FeedbackHtml,
      };
      await renderS6Board({ subId: "SUB_S6_2D", failReopenAttempts: 99 });
      const resGqlBadLesson = await HomeworkGradeWorker.saveApprovedGrades({
        classId: s6Class,
        classCode: s6Class,
        sessionId: s6Sess5,
        lessonId: s6LessonId,
        lessonKind: "CHECKPOINT",
        submissionId: "SUB_S6_2D",
        forcePlaywright: true,
      });
      assert.equal(resGqlBadLesson.verifiedCount, 0, "Test 2d: lệch lessonId tuyệt đối KHÔNG được VERIFIED");
      assert.equal(resGqlBadLesson.failedCount, 1);
      assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_S6_2D")?.status, "FAILED");

      // --- Regression Test 2e: #tabpanel-3 cell text did NOT update (--/100) -> MUST FAIL BEFORE GraphQL fallback ---
      s6CurrentSubId = "SUB_S6_2E";
      s6MutationSent = false;
      seedS6Submission("SUB_S6_2E", 63, s6FeedbackHtml);
      gqlCallCount = 0;
      gqlSubPayload = {
        id: "SUB_S6_2E",
        classId: s6LmsClassId,
        lessonId: s6LessonId,
        studentUid: s6StudentUid,
        status: "MARKED",
        score: 63,
        note: s6FeedbackHtml,
      };
      await renderS6Board({ subId: "SUB_S6_2E", failReopenAttempts: 99, skipCellScoreUpdate: true });
      const resCellMismatch = await HomeworkGradeWorker.saveApprovedGrades({
        classId: s6Class,
        classCode: s6Class,
        sessionId: s6Sess5,
        lessonId: s6LessonId,
        lessonKind: "CHECKPOINT",
        submissionId: "SUB_S6_2E",
        forcePlaywright: true,
      });
      assert.equal(resCellMismatch.verifiedCount, 0, "Test 2e: ô #tabpanel-3 chưa khớp 63/100 tuyệt đối không được VERIFIED");
      assert.equal(resCellMismatch.failedCount, 1);
      assert.equal(gqlCallCount, 0, "Test 2e: không được gọi GraphQL fallback khi ô #tabpanel-3 chưa khớp điểm");
      assert.equal(homeworkSubmissionRepo.findBySubmissionId("SUB_S6_2E")?.status, "FAILED");

      // --- Regression Test 3: ANSI escape codes (\x1b[2m...\x1b[22m) stripped cleanly from result.error, SQLite errorMessage & job_logs ---
      process.env.MINDX_LMS_API_READ = "false";
      s6CurrentSubId = "SUB_S6_3A";
      s6MutationSent = false;
      seedS6Submission("SUB_S6_3A", 63, s6FeedbackHtml);
      await renderS6Board({ subId: "SUB_S6_3A", failReopenAttempts: 99 });
      const resRealTimeoutAnsi = await HomeworkGradeWorker.saveApprovedGrades({
        classId: s6Class,
        classCode: s6Class,
        sessionId: s6Sess5,
        lessonId: s6LessonId,
        lessonKind: "CHECKPOINT",
        submissionId: "SUB_S6_3A",
        forcePlaywright: true,
      });
      assert.equal(resRealTimeoutAnsi.failedCount, 1);
      const realTimeoutErr = String(resRealTimeoutAnsi.results[0]?.error || "");
      const realTimeoutDbErr = String(homeworkSubmissionRepo.findBySubmissionId("SUB_S6_3A")?.errorMessage || "");
      assert.ok(realTimeoutErr.length > 0 && realTimeoutDbErr.length > 0);
      assert.equal(/\x1b/.test(realTimeoutErr), false, `Test 3a: result.error không được chứa ANSI ESC: ${JSON.stringify(realTimeoutErr)}`);
      assert.equal(/\x1b/.test(realTimeoutDbErr), false, `Test 3a: SQLite errorMessage không được chứa ANSI ESC: ${JSON.stringify(realTimeoutDbErr)}`);
      assert.equal(realTimeoutErr.includes("[2m") || realTimeoutErr.includes("[22m"), false);

      // Also inject an explicit Playwright error containing \x1b[2m...\x1b[22m to guarantee stripping even when TTY color is off
      s6CurrentSubId = "SUB_S6_3B";
      s6MutationSent = false;
      seedS6Submission("SUB_S6_3B", 63, s6FeedbackHtml);
      const origEnsureClean = LmsHelpers.ensureCleanDialogAndToast;
      LmsHelpers.ensureCleanDialogAndToast = async () => {
        throw new Error(
          "locator.waitFor: Timeout 6000ms exceeded.\nCall log:\n\x1b[2m  - waiting for locator('.MuiDialog-paper[role=\"dialog\"]').last() to be visible\x1b[22m\n"
        );
      };
      try {
        const resInjectedAnsi = await HomeworkGradeWorker.saveApprovedGrades({
          classId: s6Class,
          classCode: s6Class,
          sessionId: s6Sess5,
          lessonId: s6LessonId,
          lessonKind: "CHECKPOINT",
          submissionId: "SUB_S6_3B",
          forcePlaywright: true,
        });
        assert.equal(resInjectedAnsi.failedCount, 1);
        const injErr = String(resInjectedAnsi.results[0]?.error || "");
        const injDbErr = String(homeworkSubmissionRepo.findBySubmissionId("SUB_S6_3B")?.errorMessage || "");
        assert.equal(/\x1b/.test(injErr), false, `Test 3b: result.error còn sót ANSI: ${JSON.stringify(injErr)}`);
        assert.equal(/\x1b/.test(injDbErr), false, `Test 3b: SQLite errorMessage còn sót ANSI: ${JSON.stringify(injDbErr)}`);
        assert.equal(injErr.includes("[2m") || injErr.includes("[22m"), false);
        assert.equal(injDbErr.includes("[2m") || injDbErr.includes("[22m"), false);
        assert.ok(injErr.includes("Timeout 6000ms exceeded") && injDbErr.includes("waiting for locator"));
        const errLogs = jobLogRepo.getRecentLogs(10).filter((l) => l.submissionId === "SUB_S6_3B" && l.level === "ERROR");
        assert.ok(errLogs.length > 0 && !/\x1b/.test(errLogs[0].message), "Test 3b: job_logs ERROR cũng phải sạch ANSI");
      } finally {
        LmsHelpers.ensureCleanDialogAndToast = origEnsureClean;
      }
    } finally {
      if (prevApiReadEnv === undefined) {
        delete process.env.MINDX_LMS_API_READ;
      } else {
        process.env.MINDX_LMS_API_READ = prevApiReadEnv;
      }
      setLmsBootstrapHandlerForTest(null);
      setLmsHttpTransportForTest(null);
      bm.getPage = origBmGetPageS6;
      authService.ensureAuthenticated = origAuthS6;
      LmsHelpers.openClassDrawer = origOpenDrawerS6;
      LmsHelpers.switchDrawerTab = origSwitchTabS6;
      await s6Ctx.close();
    }
    console.log("  -> [HW394-08] PASS");

    // =========================================================================
    // [HW394-09] VT-JSA15 Regression: Homework 5/9 containing "Checkpoint 1/2"
    // NEVER steals CP1/CP2 from dedicated CHECKPOINT lessons across:
    //   1. ScoreScraper.extractReportCardSnapshotFromGql (Phiếu điểm tổng kết)
    //   2. ScoreScraper.processAndPersistScrapedGqlData (score_matrix_cache)
    //   3. resolveCheckpointColumnStagePure & extractCheckpointSubmissionScoresForClass
    //   4. resolveRestoredLmsCheckpointScores2dp (↺ LMS 2dp restore)
    //   5. Explicit CHECKPOINT priority & legacy titles without lessonType
    // =========================================================================
    console.log(
      "\n[HW394-09] Kiểm tra hồi quy VT-JSA15 (Homework 5/9 chứa 'Checkpoint 1/2' không cướp CP1/CP2)..."
    );

    // 1. Unit checks on isDedicatedCheckpointLessonPure & resolveCheckpointColumnStagePure
    assert.equal(
      isDedicatedCheckpointLessonPure({
        title: "Homework 5 - Hàm & Checkpoint 1",
        lessonType: "REVIEW_AND_PRACTICE",
      }),
      false,
      "Homework 5 - Hàm & Checkpoint 1 (REVIEW_AND_PRACTICE) tuyệt đối không được nhận là Checkpoint"
    );
    assert.equal(
      resolveCheckpointColumnStagePure({
        id: "66c83e8dc1f13261f7e09999",
        title: "Homework 5 - Hàm & Checkpoint 1",
        lessonType: "REVIEW_AND_PRACTICE",
      }),
      null
    );
    assert.equal(
      resolveCheckpointColumnStagePure({
        id: "66c83e8dc1f13261f7e0999a",
        title: "Homework 9 - Ôn tập & Checkpoint 2",
        lessonType: "REVIEW_AND_PRACTICE",
      }),
      null
    );
    assert.equal(
      resolveCheckpointColumnStagePure({
        id: "hw_nfd_5",
        title: "Bài tập 5 - Checkpoint 1".normalize("NFD"),
        lessonType: "REVIEW_AND_PRACTICE",
      }),
      null,
      "Tiêu đề NFD bắt đầu bằng Bài tập tuyệt đối không được nhận là Checkpoint"
    );
    assert.equal(
      resolveCheckpointColumnStagePure({
        id: "hw_btvn_5",
        title: "BTVN 5 - Ôn tập Checkpoint 1",
        lessonType: "",
      }),
      null
    );
    assert.equal(
      resolveCheckpointColumnStagePure({
        id: "hw_short_5",
        title: "HW5 - Checkpoint 1",
        lessonType: "",
      }),
      null
    );
    // Dedicated explicit & legacy titles without lessonType MUST still resolve cleanly
    assert.equal(
      resolveCheckpointColumnStagePure({
        id: "6abb518aa481fe8e33a9434a",
        title: "Bài kiểm tra định kỳ lần 1 - CP1",
        lessonType: "CHECKPOINT",
      }),
      1
    );
    assert.equal(
      resolveCheckpointColumnStagePure({
        id: "6abb8127a481fe8e33aa6c19",
        title: "Bài kiểm tra định kỳ lần 2 - CP2",
        lessonType: "CHECKPOINT",
      }),
      2
    );
    assert.equal(
      resolveCheckpointColumnStagePure({ id: "leg1", title: "Bài kiểm tra định kỳ lần 1" }),
      1
    );
    assert.equal(
      resolveCheckpointColumnStagePure({ id: "leg2", title: "Checkpoint 1" }),
      1
    );
    assert.equal(
      resolveCheckpointColumnStagePure({ id: "leg3", title: "Check-point 1" }),
      1
    );
    assert.equal(
      resolveCheckpointColumnStagePure({ id: "leg4", title: "CP2" }),
      2
    );
    assert.equal(
      resolveCheckpointColumnStagePure({ id: "leg5", title: "Buổi 5 - Checkpoint 1" }),
      1
    );

    // 2. Full VT-JSA15 lesson ordering (Homework 5 & Homework 9 BEFORE dedicated CP1 & CP2)
    const cp1Class = "TEST_HW394_CP1";
    const cp1Students = [
      { id: "CRM_VVA", uid: "UID_VVA", name: "Vũ Việt Anh", cp1Quiz: 0, cp1Prac: 60, cp2Quiz: 70, cp2Prac: 65 },
      { id: "CRM_BAK", uid: "UID_BAK", name: "Bùi Anh Kiệt", cp1Quiz: 70, cp1Prac: 60, cp2Quiz: 80, cp2Prac: 75 },
      { id: "CRM_LHK", uid: "UID_LHK", name: "Lê Hoàng Khánh", cp1Quiz: 80, cp1Prac: 80, cp2Quiz: 90, cp2Prac: 75 },
    ];
    for (const st of cp1Students) {
      studentRepo.upsert({
        classId: cp1Class,
        studentId: st.id,
        fullName: st.name,
        isActive: 1,
      });
    }

    const jsaLessons = [
      { id: "L_HW1", displayOrder: 1, type: "REVIEW_AND_PRACTICE", name: "Homework 1 - Hệ thống lưới" },
      { id: "L_HW2", displayOrder: 2, type: "REVIEW_AND_PRACTICE", name: "Homework 2 - JavaScript" },
      { id: "L_HW3", displayOrder: 3, type: "REVIEW_AND_PRACTICE", name: "Homework 3 - Toán tử & vòng lặp" },
      { id: "L_HW4", displayOrder: 4, type: "REVIEW_AND_PRACTICE", name: "Homework 4 - Array, Object & DOM" },
      { id: "L_HW5", displayOrder: 5, type: "REVIEW_AND_PRACTICE", name: "Homework 5 - Hàm & Checkpoint 1" },
      { id: "L_HW6", displayOrder: 6, type: "REVIEW_AND_PRACTICE", name: "Homework 6 - MindX Cinema (phần 1)" },
      { id: "L_HW7", displayOrder: 7, type: "REVIEW_AND_PRACTICE", name: "Homework 7 - MindX Cinema (phần 2)" },
      { id: "L_HW8", displayOrder: 8, type: "REVIEW_AND_PRACTICE", name: "Homework 8 - MindX Cinema (phần 3)" },
      { id: "L_HW9", displayOrder: 9, type: "REVIEW_AND_PRACTICE", name: "Homework 9 - Ôn tập & Checkpoint 2" },
      { id: "L_CP1", displayOrder: 10, type: "CHECKPOINT", name: "Bài kiểm tra định kỳ lần 1 - CP1" },
      { id: "L_CP2", displayOrder: 11, type: "CHECKPOINT", name: "Bài kiểm tra định kỳ lần 2 - CP2" },
    ];

    const jsaSubmissions: any[] = [];
    for (const st of cp1Students) {
      // Unsubmitted / IN_PROGRESS entries on Homework 5 & Homework 9 (exact real VT-JSA15 shape)
      jsaSubmissions.push(
        {
          id: `SUB_HW5_Q_${st.uid}`,
          lessonId: "L_HW5",
          studentUid: st.uid,
          category: "QUIZ",
          status: "IN_PROGRESS",
          score: null,
          submittedCount: 0,
        },
        {
          id: `SUB_HW5_P_${st.uid}`,
          lessonId: "L_HW5",
          studentUid: st.uid,
          category: "PRACTICE_TASK1",
          status: "IN_PROGRESS",
          score: null,
          submittedCount: 0,
          content: { attachments: [] },
        },
        {
          id: `SUB_HW9_Q_${st.uid}`,
          lessonId: "L_HW9",
          studentUid: st.uid,
          category: "QUIZ",
          status: "IN_PROGRESS",
          score: null,
          submittedCount: 0,
        }
      );
      // Real graded CP1 & CP2 submissions
      jsaSubmissions.push(
        {
          id: `SUB_CP1_Q_${st.uid}`,
          lessonId: "L_CP1",
          studentUid: st.uid,
          category: "QUIZ",
          status: "MARKED",
          score: st.cp1Quiz,
          submittedCount: 1,
        },
        {
          id: `SUB_CP1_P_${st.uid}`,
          lessonId: "L_CP1",
          studentUid: st.uid,
          category: "PRACTICE_TASK1",
          status: "MARKED",
          score: st.cp1Prac,
          submittedCount: 1,
          content: { attachments: [`uploads/cp1_${st.uid}.zip`] },
        },
        {
          id: `SUB_CP2_Q_${st.uid}`,
          lessonId: "L_CP2",
          studentUid: st.uid,
          category: "QUIZ",
          status: "MARKED",
          score: st.cp2Quiz,
          submittedCount: 1,
        },
        {
          id: `SUB_CP2_P_${st.uid}`,
          lessonId: "L_CP2",
          studentUid: st.uid,
          category: "PRACTICE_TASK1",
          status: "MARKED",
          score: st.cp2Prac,
          submittedCount: 1,
          content: { attachments: [`uploads/cp2_${st.uid}.zip`] },
        }
      );
    }

    const jsaSubmissionGql = {
      lessons: jsaLessons,
      students: cp1Students.map((st) => ({
        id: st.id,
        studentUid: st.uid,
        displayName: st.name,
      })),
      submissions: jsaSubmissions,
    };
    const jsaClassByIdGql = {
      id: "666666666666666666666666",
      name: cp1Class,
      course: { name: "Javascript Advanced (JSA)" },
      students: cp1Students.map((st) => ({
        id: st.id,
        fullName: st.name,
        status: "ACTIVE",
      })),
      slots: [],
    };

    // 2a. ScoreScraper.extractReportCardSnapshotFromGql (default S2-09: excludes S5 & S9 BTVN)
    const snapDefault = ScoreScraper.extractReportCardSnapshotFromGql({
      classId: cp1Class,
      classCode: cp1Class,
      lmsClassId: jsaClassByIdGql.id,
      classByIdGqlData: jsaClassByIdGql,
      submissionGqlData: jsaSubmissionGql,
      existingStudents: studentRepo.findByClass(cp1Class),
      includeCheckpointSessionBtvn: false,
    });
    assert.deepEqual(
      snapDefault.btvnSessions.map((s) => s.sessionNumber),
      [1, 2, 3, 4, 6, 7, 8],
      "btvnSessions mặc định phải loại Buổi 5 & Buổi 9 (S2-09) và giữ sạch [1,2,3,4,6,7,8]"
    );
    const snapVva = snapDefault.students.find((s) => s.studentId === "CRM_VVA")!;
    const snapBak = snapDefault.students.find((s) => s.studentId === "CRM_BAK")!;
    const snapLhk = snapDefault.students.find((s) => s.studentId === "CRM_LHK")!;
    assert.equal(snapVva.stageScores.cp1Theory, 0, "Vũ Việt Anh CP1 LT phải là 0.0 (không bị null)");
    assert.equal(snapVva.stageScores.cp1Practice, 3, "Vũ Việt Anh CP1 TH phải là 3.0");
    assert.equal(snapBak.stageScores.cp1Theory, 3.5, "Bùi Anh Kiệt CP1 LT phải là 3.5");
    assert.equal(snapBak.stageScores.cp1Practice, 3, "Bùi Anh Kiệt CP1 TH phải là 3.0");
    assert.equal(snapLhk.stageScores.cp1Theory, 4, "Lê Hoàng Khánh CP1 LT phải là 4.0");
    assert.equal(snapLhk.stageScores.cp1Practice, 4, "Lê Hoàng Khánh CP1 TH phải là 4.0");
    assert.equal(snapLhk.stageScores.cp2Theory, 4.5, "Lê Hoàng Khánh CP2 LT phải là 4.5 (không bị Homework 9 cướp)");
    assert.equal(snapLhk.stageScores.cp2Practice, 3.75, "Lê Hoàng Khánh CP2 TH phải là 3.75");

    // 2b. With includeCheckpointSessionBtvn: true, Homework 5 & 9 appear in btvnSessions while CP1/CP2 still extract cleanly!
    const snapWithCpBtvn = ScoreScraper.extractReportCardSnapshotFromGql({
      classId: cp1Class,
      classCode: cp1Class,
      lmsClassId: jsaClassByIdGql.id,
      classByIdGqlData: jsaClassByIdGql,
      submissionGqlData: jsaSubmissionGql,
      existingStudents: studentRepo.findByClass(cp1Class),
      includeCheckpointSessionBtvn: true,
    });
    assert.deepEqual(
      snapWithCpBtvn.btvnSessions.map((s) => s.sessionNumber),
      [1, 2, 3, 4, 5, 6, 7, 8, 9],
      "Khi includeCheckpointSessionBtvn=true, Homework 5 & 9 phải hiện trong btvnSessions mà không lẫn cột CHECKPOINT"
    );
    assert.equal(
      snapWithCpBtvn.students.find((s) => s.studentId === "CRM_LHK")?.stageScores.cp1Theory,
      4
    );
    assert.equal(
      snapWithCpBtvn.students.find((s) => s.studentId === "CRM_LHK")?.stageScores.cp2Practice,
      3.75
    );

    // 2c. Explicit CHECKPOINT overrides a prior non-explicit title match ("Buổi 5 - Ôn tập Checkpoint 1")
    const snapExplicitOverride = ScoreScraper.extractReportCardSnapshotFromGql({
      classId: cp1Class,
      classCode: cp1Class,
      lmsClassId: jsaClassByIdGql.id,
      classByIdGqlData: jsaClassByIdGql,
      submissionGqlData: {
        ...jsaSubmissionGql,
        lessons: [
          { id: "L_NON_EXPLICIT_CP1", displayOrder: 0, type: "REVIEW_AND_PRACTICE", name: "Buổi 5 - Ôn tập Checkpoint 1" },
          ...jsaLessons,
        ],
      },
      existingStudents: studentRepo.findByClass(cp1Class),
      includeCheckpointSessionBtvn: false,
    });
    assert.equal(
      snapExplicitOverride.students.find((s) => s.studentId === "CRM_LHK")?.stageScores.cp1Theory,
      4,
      "Cột lessonType === CHECKPOINT phải ghi đè được cột khớp tiêu đề không tường minh đứng trước"
    );

    // 3. ScoreScraper.processAndPersistScrapedGqlData -> score_matrix_cache -> extractCheckpointSubmissionScoresForClass & resolveRestoredLmsCheckpointScores2dp
    const persistedCp1 = await (ScoreScraper as any).processAndPersistScrapedGqlData({
      jobId: "JOB_HW394_09",
      classId: cp1Class,
      classCode: cp1Class,
      lmsClassId: jsaClassByIdGql.id,
      isRobotics: false,
      classByIdGqlData: jsaClassByIdGql,
      submissionGqlData: jsaSubmissionGql,
      page: null,
      skipPersistence: false,
    });
    assert.equal(persistedCp1.success, true, `processAndPersistScrapedGqlData lỗi: ${persistedCp1.error}`);
    const persistedHw5 = persistedCp1.columns.find((c: any) => c.columnId === "L_HW5");
    const persistedHw9 = persistedCp1.columns.find((c: any) => c.columnId === "L_HW9");
    const persistedCp1Col = persistedCp1.columns.find((c: any) => c.columnId === "L_CP1");
    const persistedCp2Col = persistedCp1.columns.find((c: any) => c.columnId === "L_CP2");
    assert.equal(persistedHw5?.lessonType, "REVIEW_AND_PRACTICE");
    assert.equal(persistedHw5?.sessionNumber, 5);
    assert.equal(persistedHw9?.lessonType, "REVIEW_AND_PRACTICE");
    assert.equal(persistedHw9?.sessionNumber, 9);
    assert.equal(persistedCp1Col?.lessonType, "CHECKPOINT");
    assert.equal(persistedCp1Col?.sessionNumber, 5);
    assert.equal(persistedCp2Col?.lessonType, "CHECKPOINT");
    assert.equal(persistedCp2Col?.sessionNumber, 9);

    // 3a. extractCheckpointSubmissionScoresForClass (CP1 & CP2)
    const cp1SubScores = extractCheckpointSubmissionScoresForClass(cp1Class, 1, false);
    assert.equal(cp1SubScores.get("CRM_VVA")?.subTheory, 0);
    assert.equal(cp1SubScores.get("CRM_VVA")?.subPractice, 3);
    assert.equal(cp1SubScores.get("CRM_BAK")?.subTheory, 3.5);
    assert.equal(cp1SubScores.get("CRM_BAK")?.subPractice, 3);
    assert.equal(cp1SubScores.get("CRM_LHK")?.subTheory, 4);
    assert.equal(cp1SubScores.get("CRM_LHK")?.subPractice, 4);

    const cp2SubScores = extractCheckpointSubmissionScoresForClass(cp1Class, 2, false);
    assert.equal(cp2SubScores.get("CRM_LHK")?.subTheory, 4.5);
    assert.equal(cp2SubScores.get("CRM_LHK")?.subPractice, 3.8); // 75/100 -> 3.75 rounded 1dp by scaleSubmissionScoreTo5

    // 3b. resolveRestoredLmsCheckpointScores2dp (↺ LMS 2dp restore — P1 #28)
    const restoredCp1Vva = resolveRestoredLmsCheckpointScores2dp({
      classId: cp1Class,
      cpStage: 1,
      isRobotics: false,
      studentId: "CRM_VVA",
      slotTheoryScore: null,
      slotPracticeScore: null,
    });
    assert.deepEqual(restoredCp1Vva, { theoryScore: 0, practiceScore: 3 });

    const restoredCp1Lhk = resolveRestoredLmsCheckpointScores2dp({
      classId: cp1Class,
      cpStage: 1,
      isRobotics: false,
      studentId: "CRM_LHK",
      slotTheoryScore: null,
      slotPracticeScore: null,
    });
    assert.deepEqual(restoredCp1Lhk, { theoryScore: 4, practiceScore: 4 });

    const restoredCp2Lhk = resolveRestoredLmsCheckpointScores2dp({
      classId: cp1Class,
      cpStage: 2,
      isRobotics: false,
      studentId: "CRM_LHK",
      slotTheoryScore: null,
      slotPracticeScore: null,
    });
    assert.deepEqual(restoredCp2Lhk, { theoryScore: 4.5, practiceScore: 3.75 });

    // 3c. fallbackMatrix branch of extractReportCardSnapshotFromGql keeps btvnSessions clean
    const snapFallback = ScoreScraper.extractReportCardSnapshotFromGql({
      classId: cp1Class,
      classCode: cp1Class,
      lmsClassId: jsaClassByIdGql.id,
      classByIdGqlData: jsaClassByIdGql,
      submissionGqlData: null,
      fallbackMatrix: {
        columns: persistedCp1.columns,
        rows: persistedCp1.rows,
      },
      existingStudents: studentRepo.findByClass(cp1Class),
      includeCheckpointSessionBtvn: false,
    });
    assert.deepEqual(
      snapFallback.btvnSessions.map((s) => s.sessionNumber),
      [1, 2, 3, 4, 6, 7, 8],
      "fallbackMatrix branch phải giữ btvnSessions sạch [1,2,3,4,6,7,8]"
    );

    // 3d. Explicit CHECKPOINT priority in score_matrix_cache when a non-explicit title precedes it
    const savedMatrix = scoreMatrixRepo.findByClass(cp1Class)!.matrix;
    scoreMatrixRepo.save(cp1Class, {
      ...savedMatrix,
      columns: [
        {
          colIndex: 0,
          columnId: "COL_FAKE_REV_CP1",
          lessonId: "COL_FAKE_REV_CP1",
          title: "Buổi 5 - Ôn tập Checkpoint 1",
          sessionNumber: 5,
          lessonType: "REVIEW_AND_PRACTICE",
        },
        ...savedMatrix.columns,
      ],
      rows: savedMatrix.rows.map((r: any) => ({
        ...r,
        cells: {
          ...r.cells,
          COL_FAKE_REV_CP1: {
            columnId: "COL_FAKE_REV_CP1",
            lessonId: "COL_FAKE_REV_CP1",
            sessionNumber: 5,
            status: "NOT_SUBMITTED",
            score: null,
            maxScore: 100,
            rawText: "Chưa nộp",
          },
        },
      })),
    });
    const cp1AfterPrepend = extractCheckpointSubmissionScoresForClass(cp1Class, 1, false);
    assert.equal(cp1AfterPrepend.get("CRM_LHK")?.subTheory, 4);
    assert.equal(cp1AfterPrepend.get("CRM_LHK")?.subPractice, 4);
    const restoredAfterPrepend = resolveRestoredLmsCheckpointScores2dp({
      classId: cp1Class,
      cpStage: 1,
      isRobotics: false,
      studentId: "CRM_LHK",
      slotTheoryScore: null,
      slotPracticeScore: null,
    });
    assert.deepEqual(restoredAfterPrepend, { theoryScore: 4, practiceScore: 4 });

    console.log("  -> [HW394-09] PASS");

    // =========================================================================
    // [HW394-10] Wave 2 (v3.9.60) 1-Click `2. ✅ Duyệt & Đẩy LMS (N)` Adversarial Suite
    // Covers:
    //   10A (Live Chromium E2E): 8 eligible (6 WAITING_APPROVAL + 1 APPROVED + 1 fresh REDO)
    //       + 1 PARSE_ERROR + 1 PENDING_VERIFICATION + 1 VERIFIED + 1 REDO_REQUESTED+GRADE
    //       -> button says `(8)` and sends EXACT 8 `submissionIds` (excluding the 4 locked/ineligible rows)
    //   10B (VM Harness): Pre-approve invalid score (101 / decimal CP) & 409 draft flush -> 0 /approve, 0 /save-lms
    //   10C (VM Harness): HTTP 200 /approve returning a target ID in skippedIds (or missing from approvedIds)
    //       -> 1 /approve, 0 /save-lms
    //   10D (VM Harness): REDO_REQUESTED+GRADE excluded while fresh decision==="REDO" included;
    //       clean retryable FAILED with contentHash skips /approve cleanly on single-row click
    //   10E (VM Harness): Double-click lock (batch & single) & mid-flight scope switch -> 0 duplicate /save-lms writes
    // =========================================================================
    console.log(
      "\n[HW394-10] Kiểm tra đối kháng Wave 2 (v3.9.60) 1-click Duyệt & Đẩy LMS (N) (E2E + VM Harness)..."
    );

    // --- 10A: Live Chromium E2E on isolated :3095 server ---
    {
      const w2Class = "TEST_HW394_W2";
      const w2Sess1 = `${w2Class}_SESS_01`;
      const w2LessonId = "COL_W2_HW1";
      const w2Students = [
        { sid: "STU_W2_01", subId: "SUB_W2_ELIG_01", name: "Nguyễn An 01", kind: "WAIT" },
        { sid: "STU_W2_02", subId: "SUB_W2_ELIG_02", name: "Nguyễn An 02", kind: "WAIT" },
        { sid: "STU_W2_03", subId: "SUB_W2_ELIG_03", name: "Nguyễn An 03", kind: "WAIT" },
        { sid: "STU_W2_04", subId: "SUB_W2_ELIG_04", name: "Nguyễn An 04", kind: "WAIT" },
        { sid: "STU_W2_05", subId: "SUB_W2_ELIG_05", name: "Nguyễn An 05", kind: "WAIT" },
        { sid: "STU_W2_06", subId: "SUB_W2_ELIG_06", name: "Nguyễn An 06", kind: "WAIT" },
        { sid: "STU_W2_07", subId: "SUB_W2_APPR_07", name: "Trần Bình 07", kind: "APPROVED" },
        { sid: "STU_W2_08", subId: "SUB_W2_REDO_08", name: "Lê Chi 08", kind: "FRESH_REDO" },
        { sid: "STU_W2_09", subId: "SUB_W2_PERR_09", name: "Phạm Dũng 09", kind: "PARSE_ERROR" },
        { sid: "STU_W2_10", subId: "SUB_W2_PVER_10", name: "Hoàng Em 10", kind: "PENDING_VERIFICATION" },
        { sid: "STU_W2_11", subId: "SUB_W2_VERF_11", name: "Vũ Giang 11", kind: "VERIFIED" },
        { sid: "STU_W2_12", subId: "SUB_W2_RLCK_12", name: "Đỗ Huy 12", kind: "REDO_LOCKED_GRADE" },
      ] as const;

      const w2Crit = [
        {
          criterionId: "C1",
          criterionName: "Logic",
          maxPoints: 100,
          earnedPoints: 85,
          evidenceSnippet: "print('ok')",
          deductionReason: "Tốt",
        },
      ];
      const w2MatrixRows: any[] = [];
      for (const st of w2Students) {
        studentRepo.upsert({ classId: w2Class, studentId: st.sid, fullName: st.name, isActive: 1 });
        const cellStatus =
          st.kind === "REDO_LOCKED_GRADE"
            ? "REDO_REQUESTED"
            : st.kind === "VERIFIED"
            ? "GRADED"
            : "SUBMITTED_UNGRADED";
        const attPath = `uploads/${st.subId}.py`;
        w2MatrixRows.push({
          studentId: st.sid,
          fullName: st.name,
          isActive: true,
          averageScore: null,
          gradedCount: st.kind === "VERIFIED" ? 1 : 0,
          submittedUngradedCount: st.kind === "VERIFIED" ? 0 : 1,
          notSubmittedCount: 0,
          redoCount: st.kind === "REDO_LOCKED_GRADE" ? 1 : 0,
          cells: {
            [w2LessonId]: {
              columnId: w2LessonId,
              lessonId: w2LessonId,
              sessionNumber: 1,
              status: cellStatus,
              score: st.kind === "VERIFIED" ? 90 : null,
              maxScore: 100,
              submissionId: st.subId,
              attachments: st.kind === "PARSE_ERROR" ? [] : [attPath],
              submittedCount: 1,
              rawLmsStatus: st.kind === "REDO_LOCKED_GRADE" ? "REDO" : "SUBMITTED",
              rawText: cellStatus,
            },
          },
        });

        const baseRec: any = {
          classId: w2Class,
          sessionId: w2Sess1,
          studentId: st.sid,
          submissionId: st.subId,
          originalFileName: st.kind === "PARSE_ERROR" ? "empty.docx" : `${st.subId}.py`,
          localFilePath: "",
          fileHash: st.kind === "PARSE_ERROR" ? "" : `fh-${st.subId}`,
          parseStatus: st.kind === "PARSE_ERROR" ? "PARSE_ERROR" : "PARSED",
          parseErrorReason: st.kind === "PARSE_ERROR" ? "File hỏng không đọc được" : null,
          criteriaGradesJson: st.kind === "PARSE_ERROR" ? "[]" : JSON.stringify(w2Crit),
          calculatedScore: st.kind === "PARSE_ERROR" ? 0 : 85,
          teacherOverrideScore: null,
          decision: st.kind === "FRESH_REDO" ? "REDO" : "GRADE",
          feedbackHtml:
            st.kind === "PARSE_ERROR"
              ? ""
              : st.kind === "FRESH_REDO"
              ? "<p>Con cần hoàn thiện thêm phần xử lý dữ liệu và nộp lại nhé.</p>"
              : "<p>Bài làm tốt, đúng yêu cầu đề bài.</p>",
          contentHash: "",
          status:
            st.kind === "APPROVED"
              ? "APPROVED"
              : st.kind === "PENDING_VERIFICATION"
              ? "PENDING_VERIFICATION"
              : st.kind === "VERIFIED"
              ? "VERIFIED"
              : st.kind === "PARSE_ERROR"
              ? "PENDING"
              : "WAITING_APPROVAL",
          verifiedAt: st.kind === "VERIFIED" ? new Date().toISOString() : null,
          errorMessage: null,
          lmsSubmittedCount: 1,
          lmsAttachmentsFingerprint:
            st.kind === "PARSE_ERROR"
              ? computeLmsAttachmentsFingerprint([])
              : computeLmsAttachmentsFingerprint([attPath]),
          lmsSubmissionStatus: st.kind === "REDO_LOCKED_GRADE" ? "REDO" : "SUBMITTED",
        };
        if (
          baseRec.status === "APPROVED" ||
          baseRec.status === "PENDING_VERIFICATION" ||
          baseRec.status === "VERIFIED"
        ) {
          baseRec.contentHash = computeHomeworkContentHash(baseRec);
        }
        homeworkSubmissionRepo.upsert(baseRec);
      }

      scoreMatrixRepo.save(w2Class, {
        success: true,
        classId: w2Class,
        classCode: w2Class,
        scrapedAt: new Date().toISOString(),
        summary: {
          totalStudents: w2Students.length,
          totalColumns: 1,
          gradedCells: 1,
          submittedUngradedCells: 10,
          notSubmittedCells: 0,
          redoCells: 1,
          zeroScoreCells: 0,
        },
        columns: [
          {
            colIndex: 0,
            columnId: w2LessonId,
            lessonId: w2LessonId,
            title: "Homework 1 - Wave 2 Test",
            sessionNumber: 1,
            lessonType: "REVIEW_AND_PRACTICE",
          },
        ],
        rows: w2MatrixRows,
      });

      const w2Ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const w2Page = await w2Ctx.newPage();
      const w2PageErrors: string[] = [];
      const w2ConsoleErrors: string[] = [];
      w2Page.on("pageerror", (e: any) => w2PageErrors.push(String(e)));
      w2Page.on("console", (msg: any) => {
        if (msg.type() === "error") w2ConsoleErrors.push(msg.text());
      });
      await w2Page.addInitScript(() => {
        window.localStorage.setItem("mindx_ui_theme", "light");
        window.localStorage.setItem("mindx_last_class_code", "TEST_HW394_W2");
      });

      const w2CallOrder: string[] = [];
      const w2SaveLmsBodies: any[] = [];
      await w2Page.route("**/api/homework-grader/approve", async (route: any) => {
        w2CallOrder.push("approve");
        await route.continue();
      });
      await w2Page.route("**/api/homework-grader/save-lms", async (route: any) => {
        w2CallOrder.push("save-lms");
        const body = route.request().postDataJSON?.() || {};
        w2SaveLmsBodies.push(body);
        const ids: string[] = Array.isArray(body.submissionIds) ? body.submissionIds : [];
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            success: true,
            data: {
              verifiedCount: ids.length,
              totalCandidates: ids.length,
              pendingVerificationCount: 0,
              skippedRedoLockedCount: 0,
              results: ids.map((id) => ({ submissionId: id, success: true, verified: true })),
            },
          }),
        });
      });

      try {
        await w2Page.goto(`http://127.0.0.1:${testPort}/homework-grader?classId=${w2Class}`, {
          waitUntil: "networkidle",
        });
        await w2Page.click('[data-testid="toggle-checkpoint-grader-btn"]');
        await w2Page.waitForSelector('[data-testid="hw-column-select"]', { timeout: 15000 });
        await w2Page.selectOption('[data-testid="hw-column-select"]', `1::${w2LessonId}`);
        await w2Page.waitForSelector('text=SUB_W2_ELIG_01', { timeout: 15000 });

        assert.equal(await w2Page.locator('[data-testid="cp-approve-all-btn"]').count(), 0);
        assert.equal(await w2Page.locator('[data-testid="cp-save-lms-btn"]').count(), 0);
        await w2Page.locator('[data-testid="cp-reverify-lms-btn"]').waitFor({ timeout: 5000 });

        const primaryBtn = w2Page.locator('[data-testid="cp-approve-and-save-lms-btn"]');
        const primaryText = (await primaryBtn.innerText()).trim();
        assert.ok(
          primaryText.includes("2. ✅ Duyệt & Đẩy LMS (8)"),
          `[10A] Nút 1-click phải hiện đúng '(8)' (6 chờ duyệt + 1 đã duyệt + 1 REDO mới, loại PARSE_ERROR/PENDING_VERIFICATION/VERIFIED/REDO_LOCKED), thực tế: ${primaryText}`
        );

        // Verify per-row contextual labels on the 12 rows:
        assert.equal(
          (await w2Page.locator('[data-testid="cp-approve-save-single-btn-STU_W2_01"]').innerText()).trim(),
          "Duyệt & Lưu LMS"
        );
        assert.equal(
          (await w2Page.locator('[data-testid="cp-approve-save-single-btn-STU_W2_07"]').innerText()).trim(),
          "Lưu LMS"
        );
        assert.equal(
          await w2Page.locator('[data-testid="cp-approve-save-single-btn-STU_W2_09"]').count(),
          0,
          "[10A] PARSE_ERROR chưa chấm tay không được hiện nút Duyệt & Lưu LMS"
        );
        assert.equal(
          await w2Page.locator('[data-testid="cp-approve-save-single-btn-STU_W2_10"]').count(),
          0,
          "[10A] PENDING_VERIFICATION không được hiện nút Duyệt & Lưu LMS"
        );
        assert.equal(
          await w2Page.locator('[data-testid="cp-approve-save-single-btn-STU_W2_11"]').count(),
          0,
          "[10A] VERIFIED không được hiện nút Duyệt & Lưu LMS"
        );
        assert.equal(
          await w2Page.locator('[data-testid="cp-approve-save-single-btn-STU_W2_12"]').count(),
          0,
          "[10A] REDO_REQUESTED+GRADE không được hiện nút Duyệt & Lưu LMS"
        );

        await primaryBtn.click();
        await w2Page.waitForSelector(
          'text=Đã đẩy và xác thực Read-after-Write thành công 8 bài BTVN (Buổi 1) lên MindX LMS!',
          { timeout: 15000 }
        );

        assert.deepEqual(
          w2CallOrder,
          ["approve", "save-lms"],
          `[10A] Batch 1-click phải chạy /approve trước /save-lms, thực tế: ${JSON.stringify(w2CallOrder)}`
        );
        assert.equal(w2SaveLmsBodies.length, 1);
        const sentIds: string[] = w2SaveLmsBodies[0]?.submissionIds || [];
        assert.equal(sentIds.length, 8, `[10A] Phải gửi đúng 8 submissionIds, thực tế: ${JSON.stringify(sentIds)}`);
        const expectedExact8 = [
          "SUB_W2_ELIG_01",
          "SUB_W2_ELIG_02",
          "SUB_W2_ELIG_03",
          "SUB_W2_ELIG_04",
          "SUB_W2_ELIG_05",
          "SUB_W2_ELIG_06",
          "SUB_W2_REDO_08",
          "SUB_W2_APPR_07",
        ].sort();
        assert.deepEqual([...sentIds].sort(), expectedExact8, "[10A] Tập 8 submissionIds phải khớp tuyệt đối!");
        for (const forbidden of ["SUB_W2_PERR_09", "SUB_W2_PVER_10", "SUB_W2_VERF_11", "SUB_W2_RLCK_12"]) {
          assert.equal(
            sentIds.includes(forbidden),
            false,
            `[10A] Không được đưa '${forbidden}' vào submissionIds!`
          );
        }

        const w2Overflow = await w2Page.evaluate(
          () => document.documentElement.scrollWidth > window.innerWidth + 2
        );
        assert.equal(w2Overflow, false, "[10A] Không được tràn ngang ở 1280x800");
        assert.deepEqual(w2PageErrors, [], `[10A] 0 lỗi pageerror: ${w2PageErrors.join("; ")}`);
        assert.deepEqual(w2ConsoleErrors, [], `[10A] 0 lỗi console: ${w2ConsoleErrors.join("; ")}`);
      } finally {
        await w2Ctx.close();
      }
      console.log("  -> [HW394-10A] PASS (Live Chromium E2E: exact (8) count & exact 8 submissionIds)");
    }

    // --- 10B..10E: Real Component VM Harness Adversarial Safety Invariants ---
    {
      const panelSrc = fs.readFileSync(
        path.join(process.cwd(), "src", "components", "checkpoint-grader-panel.tsx"),
        "utf8"
      );
      const panelCutMatch = /\r?\n  return \(\r?\n/.exec(panelSrc);
      assert.ok(panelCutMatch && panelCutMatch.index > 0, "[10B] Phải tìm thấy return JSX");

      const stripForVm = (src: string) =>
        src
          .replace(/^\s*["']use client["'];?\s*$/gm, "")
          .replace(/^\s*import\s+type\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
          .replace(/^\s*import[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
          .replace(/^\s*export\s*\{[\s\S]*?\};?\s*$/gm, "")
          .replace(/\bexport\s+default\s+/g, "")
          .replace(
            /\bexport\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b|interface\b|type\b)/g,
            ""
          );

      const panelBodyTs =
        stripForVm(panelSrc.slice(0, panelCutMatch.index)) +
        `\n  return {\n` +
        `    loadPanelData,\n` +
        `    handleApproveAndSaveAllLms,\n` +
        `    handleApproveAndSaveSingleLms,\n` +
        `    handleSaveToLms,\n` +
        `    batchApproveAndSavePlan,\n` +
        `    actionableApproveAndSaveCount,\n` +
        `    submissions,\n` +
        `    overrideEdits,\n` +
        `    setOverrideEdits,\n` +
        `    noteEdits,\n` +
        `    setNoteEdits,\n` +
        `    decisionEdits,\n` +
        `    setDecisionEdits,\n` +
        `    dirtySubIds,\n` +
        `    setDirtySubIds,\n` +
        `    banner,\n` +
        `    setLessonKind,\n` +
        `    setStage,\n` +
        `    setHomeworkSessionNumber,\n` +
        `    setHomeworkLessonId,\n` +
        `  };\n` +
        `}\n` +
        `globalThis.__renderPanel = (props) => CheckpointGraderPanel(props);\n`;

      const panelJs = esbuild.transformSync(panelBodyTs, { loader: "tsx", target: "es2022" }).code;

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
          return [
            hookSlots[idx],
            (next: T | ((prev: T) => T)) => {
              hookSlots[idx] =
                typeof next === "function" ? (next as (prev: T) => T)(hookSlots[idx]) : next;
            },
          ];
        },
        useRef<T>(initial: T): { current: T } {
          const idx = cursor++;
          if (!(idx in hookSlots)) hookSlots[idx] = { current: initial };
          return hookSlots[idx];
        },
        useCallback<T extends Function>(fn: T): T {
          cursor++;
          return fn;
        },
        useMemo<T>(fn: () => T): T {
          cursor++;
          return fn();
        },
        useEffect() {},
      };

      let vmRows: any[] = [];
      let draftPostCalls: any[] = [];
      let approveCalls: any[] = [];
      let saveLmsCalls: any[] = [];
      let mockDraftHandler: ((body: any) => Promise<Response>) | null = null;
      let mockApproveHandler: ((body: any) => Promise<Response>) | null = null;

      const resetCallCounters = () => {
        draftPostCalls = [];
        approveCalls = [];
        saveLmsCalls = [];
      };

      const vmFetch = async (url: string, init?: any) => {
        const u = String(url);
        if (u.includes("/api/homework-grader/rubric-ai")) {
          return Response.json({ success: true, data: { rubric: null, datasetFiles: [] } });
        }
        if (u.includes("/api/homework-grader/submissions") && (!init?.method || init.method === "GET")) {
          return Response.json({
            success: true,
            data: {
              submissions: vmRows,
              absentOrUnsubmittedStudents: [],
              columnInfo: { columnId: "L_VM", lessonId: "L_VM", title: "HW1", isCheckpoint: false },
              availableColumns: [],
            },
          });
        }
        if (u.includes("/api/homework-grader/submissions") && init?.method === "POST") {
          const body = JSON.parse(init?.body || "{}");
          draftPostCalls.push(body);
          if (mockDraftHandler) return await mockDraftHandler(body);
          const row = vmRows.find((r) => r.submissionId === body.submissionId) || vmRows[0];
          return Response.json({
            success: true,
            data: {
              ...row,
              teacherOverrideScore: body.teacherOverrideScore,
              decision: body.decision || row.decision || "GRADE",
              feedbackHtml: body.feedbackHtml || row.feedbackHtml,
              status: "WAITING_APPROVAL",
              contentHash: "",
              draftVersion: (row.draftVersion || 1) + 1,
              criteriaGradesJson: JSON.stringify(row.criteriaGrades || []),
            },
          });
        }
        if (u.includes("/api/homework-grader/approve")) {
          const body = JSON.parse(init?.body || "{}");
          approveCalls.push(body);
          if (mockApproveHandler) return await mockApproveHandler(body);
          if (body.approveAll) {
            const ids = (body.reviewedSubmissions || []).map((r: any) => r.submissionId);
            return Response.json({
              success: true,
              data: { approvedCount: ids.length, approvedIds: ids, skippedIds: [] },
            });
          }
          const row = vmRows.find((r) => r.submissionId === body.submissionId) || vmRows[0];
          return Response.json({
            success: true,
            data: {
              ...row,
              teacherOverrideScore: body.teacherOverrideScore,
              decision: body.decision || row.decision || "GRADE",
              feedbackHtml: body.feedbackHtml || row.feedbackHtml,
              status: "APPROVED",
              contentHash: `hash_${body.submissionId}`,
              draftVersion: (body.expectedDraftVersion || 1) + 1,
              criteriaGradesJson: JSON.stringify(row.criteriaGrades || []),
            },
          });
        }
        if (u.includes("/api/homework-grader/save-lms")) {
          const body = JSON.parse(init?.body || "{}");
          saveLmsCalls.push(body);
          const count = Array.isArray(body.submissionIds) ? body.submissionIds.length : 1;
          return Response.json({
            success: true,
            data: { verifiedCount: count, totalCandidates: count, results: [{ success: true }] },
          });
        }
        return Response.json({ success: true, data: {} });
      };

      const { isRoboticsClassCodePure } = await import("../src/lib/checkpoint/checkpoint-competency");
      const vmCtx = vm.createContext({
        console,
        fetch: vmFetch,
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
          confirm: () => true,
        },
        React: {},
        useState: hooks.useState,
        useEffect: hooks.useEffect,
        useRef: hooks.useRef,
        useCallback: hooks.useCallback,
        useMemo: hooks.useMemo,
        isRoboticsClassCodePure,
      });
      vm.runInContext(panelJs, vmCtx);
      const renderVm = () => {
        hooks.resetCursor();
        return (vmCtx as any).__renderPanel({ classId: "VT-C4K-W2VM", classCode: "VT-C4K-W2VM" });
      };

      const makeVmRow = (id: string, overrides: Record<string, any> = {}) => ({
        classId: "VT-C4K-W2VM",
        sessionId: "VT-C4K-W2VM_SESS_01",
        studentId: `STU_${id}`,
        submissionId: id,
        fullName: `Học viên ${id}`,
        isActive: true,
        originalFileName: `${id}.py`,
        localFilePath: "",
        fileHash: `fh_${id}`,
        submissionVersionToken: `tok_${id}`,
        parseStatus: "PARSED",
        parseErrorReason: null,
        criteriaGrades: [
          { criterionId: "C1", earnedPoints: 80, maxPoints: 100, evidenceSnippet: "ok", deductionReason: "" },
        ],
        calculatedScore: 80,
        teacherOverrideScore: null,
        decision: "GRADE",
        feedbackHtml: `<p>Nhận xét ${id}.</p>`,
        contentHash: "",
        status: "WAITING_APPROVAL",
        errorMessage: null,
        quizScore: null,
        lmsCellStatus: "SUBMITTED_UNGRADED",
        draftVersion: 2,
        draftSeq: 1,
        ...overrides,
      });

      let p = renderVm();
      p.setLessonKind("HOMEWORK");
      p.setHomeworkSessionNumber(1);
      p.setHomeworkLessonId("L_VM");
      p = renderVm();

      // --- 10B: Invalid score & 409 draft flush -> 0 /approve, 0 /save-lms ---
      vmRows = [makeVmRow("SUB_B1"), makeVmRow("SUB_B2")];
      await p.loadPanelData("VT-C4K-W2VM", "HOMEWORK", 1, 1, "L_VM", { preserveUnsavedEdits: false });
      p = renderVm();

      // 10B-1: Invalid score 101 on SUB_B1 -> 0 draft POST, 0 /approve, 0 /save-lms
      resetCallCounters();
      p.setOverrideEdits((prev: any) => ({ ...prev, SUB_B1: "101" }));
      p.setDirtySubIds({ SUB_B1: true });
      p = renderVm();
      await p.handleApproveAndSaveAllLms();
      p = renderVm();
      assert.equal(draftPostCalls.length, 0, "[10B-1] Điểm lỗi 101 -> 0 lệnh draft POST");
      assert.equal(approveCalls.length, 0, "[10B-1] Điểm lỗi 101 -> 0 lệnh /approve");
      assert.equal(saveLmsCalls.length, 0, "[10B-1] Điểm lỗi 101 -> 0 lệnh /save-lms");
      assert.equal(p.banner?.type, "error");

      // 10B-2: Valid edit 75 on SUB_B1 whose draft flush returns HTTP 409 -> 0 /approve, 0 /save-lms
      resetCallCounters();
      p.setOverrideEdits((prev: any) => ({ ...prev, SUB_B1: "75" }));
      p.setDirtySubIds({ SUB_B1: true });
      p = renderVm();
      mockDraftHandler = async () =>
        Response.json(
          { success: false, conflict: true, error: "[Stale Conflict] Tab khác đã sửa bản nháp." },
          { status: 409 }
        );
      await p.handleApproveAndSaveAllLms();
      p = renderVm();
      assert.equal(draftPostCalls.length, 1, "[10B-2] Phải thử lưu nháp SUB_B1");
      assert.equal(approveCalls.length, 0, "[10B-2] Flush 409 -> TUYỆT ĐỐI 0 lệnh /approve!");
      assert.equal(saveLmsCalls.length, 0, "[10B-2] Flush 409 -> TUYỆT ĐỐI 0 lệnh /save-lms!");
      assert.equal(p.banner?.type, "error");
      assert.equal(p.overrideEdits.SUB_B1, "75", "[10B-2] Phải giữ nguyên điểm 75 chưa lưu sau 409!");

      // 10B-3: Single-row 1-click on 409 draft flush -> 0 /approve, 0 /save-lms
      resetCallCounters();
      await p.handleApproveAndSaveSingleLms(p.submissions[0]);
      p = renderVm();
      assert.equal(approveCalls.length, 0, "[10B-3] Single 1-click flush 409 -> 0 /approve");
      assert.equal(saveLmsCalls.length, 0, "[10B-3] Single 1-click flush 409 -> 0 /save-lms");

      // 10B-4: Single-row 1-click when /approve returns 409 -> 1 /approve, 0 /save-lms
      mockDraftHandler = null;
      mockApproveHandler = async () =>
        Response.json(
          { success: false, error: "[Stale Conflict] Phiên bản duyệt xung đột." },
          { status: 409 }
        );
      resetCallCounters();
      await p.handleApproveAndSaveSingleLms(p.submissions[0]);
      p = renderVm();
      assert.equal(approveCalls.length, 1, "[10B-4] Single 1-click gọi /approve 1 lần");
      assert.equal(saveLmsCalls.length, 0, "[10B-4] Single /approve 409 -> TUYỆT ĐỐI 0 /save-lms!");
      assert.equal(p.banner?.type, "error");
      mockApproveHandler = null;
      console.log("  -> [HW394-10B] PASS (Invalid score & 409 draft/approve abort cleanly)");

      // --- 10C: HTTP 200 /approve returning a target ID in skippedIds -> 1 /approve, 0 /save-lms ---
      vmRows = Array.from({ length: 8 }, (_, idx) => makeVmRow(`SUB_C${idx + 1}`));
      await p.loadPanelData("VT-C4K-W2VM", "HOMEWORK", 1, 1, "L_VM", { preserveUnsavedEdits: false });
      p = renderVm();
      assert.equal(p.actionableApproveAndSaveCount, 8);

      resetCallCounters();
      mockApproveHandler = async () =>
        Response.json({
          success: true,
          data: {
            approvedCount: 7,
            approvedIds: ["SUB_C1", "SUB_C2", "SUB_C3", "SUB_C4", "SUB_C5", "SUB_C6", "SUB_C7"],
            skippedIds: [
              {
                submissionId: "SUB_C8",
                reason: "[Stale Conflict] Phiên bản file bài nộp (fileHash) đã thay đổi.",
              },
            ],
          },
        });
      await p.handleApproveAndSaveAllLms();
      p = renderVm();
      assert.equal(approveCalls.length, 1, "[10C-1] Phải gọi /approve 1 lần");
      assert.equal(
        saveLmsCalls.length,
        0,
        "[10C-1] HTTP 200 /approve trả target SUB_C8 trong skippedIds -> TUYỆT ĐỐI 0 /save-lms!"
      );
      assert.equal(p.banner?.type, "error");
      assert.match(String(p.banner?.text || ""), /0 lệnh ghi LMS/i);
      assert.match(String(p.banner?.text || ""), /SUB_C8/i);

      // 10C-2: HTTP 200 /approve omits SUB_C8 from approvedIds even with skippedIds: [] -> 0 /save-lms!
      resetCallCounters();
      mockApproveHandler = async () =>
        Response.json({
          success: true,
          data: {
            approvedCount: 7,
            approvedIds: ["SUB_C1", "SUB_C2", "SUB_C3", "SUB_C4", "SUB_C5", "SUB_C6", "SUB_C7"],
            skippedIds: [],
          },
        });
      await p.handleApproveAndSaveAllLms();
      p = renderVm();
      assert.equal(approveCalls.length, 1);
      assert.equal(
        saveLmsCalls.length,
        0,
        "[10C-2] Target SUB_C8 vắng mặt trong approvedIds -> TUYỆT ĐỐI 0 /save-lms!"
      );
      mockApproveHandler = null;
      console.log("  -> [HW394-10C] PASS (HTTP 200 /approve skippedIds/missing target -> 0 /save-lms)");

      // --- 10D: REDO_REQUESTED+GRADE excluded, fresh decision==="REDO" included, retryable FAILED skips /approve ---
      vmRows = [
        makeVmRow("SUB_D_RLOCK", { lmsCellStatus: "REDO_REQUESTED", decision: "GRADE" }),
        makeVmRow("SUB_D_REDO_ON_LOCKED", { lmsCellStatus: "REDO_REQUESTED", decision: "GRADE" }),
        makeVmRow("SUB_D_FRESH_REDO", { lmsCellStatus: "SUBMITTED_UNGRADED", decision: "GRADE" }),
        makeVmRow("SUB_D_RETRY_FAIL", {
          status: "FAILED",
          contentHash: "valid_hash_retry",
          errorMessage: "Timeout trước đó",
        }),
      ];
      await p.loadPanelData("VT-C4K-W2VM", "HOMEWORK", 1, 1, "L_VM", { preserveUnsavedEdits: false });
      p = renderVm();
      // Initially SUB_D_RLOCK & SUB_D_REDO_ON_LOCKED are both REDO_REQUESTED+GRADE -> excluded; 2 actionable
      assert.equal(p.actionableApproveAndSaveCount, 2);

      // Teacher switches SUB_D_REDO_ON_LOCKED & SUB_D_FRESH_REDO to REDO!
      p.setDecisionEdits((prev: any) => ({
        ...prev,
        SUB_D_REDO_ON_LOCKED: "REDO",
        SUB_D_FRESH_REDO: "REDO",
      }));
      p.setDirtySubIds({ SUB_D_REDO_ON_LOCKED: true, SUB_D_FRESH_REDO: true });
      p = renderVm();
      assert.equal(
        p.actionableApproveAndSaveCount,
        3,
        "[10D] Đổi SUB_D_REDO_ON_LOCKED sang REDO phải tăng actionableCount lên 3 (loại SUB_D_RLOCK)"
      );
      assert.equal(p.batchApproveAndSavePlan.redoCount, 2);
      assert.equal(p.batchApproveAndSavePlan.excludedRedoLockedCount, 1);

      // Single-row click on clean retryable FAILED row -> 0 /approve, 1 /save-lms!
      resetCallCounters();
      await p.handleApproveAndSaveSingleLms(p.submissions[3]);
      p = renderVm();
      assert.equal(approveCalls.length, 0, "[10D] Thử lại LMS trên bài FAILED sạch có contentHash không gọi lại /approve");
      assert.equal(saveLmsCalls.length, 1);
      assert.equal(saveLmsCalls[0]?.submissionId, "SUB_D_RETRY_FAIL");

      // Batch 1-click -> flushes & approves the 2 REDO rows, pushes exact 3 (excluding SUB_D_RLOCK)!
      resetCallCounters();
      await p.handleApproveAndSaveAllLms();
      p = renderVm();
      assert.equal(approveCalls.length, 1);
      assert.equal(saveLmsCalls.length, 1);
      assert.deepEqual(
        [...(saveLmsCalls[0]?.submissionIds || [])].sort(),
        ["SUB_D_FRESH_REDO", "SUB_D_REDO_ON_LOCKED", "SUB_D_RETRY_FAIL"],
        "[10D] submissionIds phải chứa đúng 2 bài REDO + 1 retryable FAILED và loại tuyệt đối SUB_D_RLOCK!"
      );
      console.log("  -> [HW394-10D] PASS (REDO_REQUESTED+GRADE excluded, fresh REDO included, retryable FAILED ok)");

      // --- 10E: Double-click lock & Mid-flight scope switch abort -> 0 duplicate /save-lms writes ---
      vmRows = [makeVmRow("SUB_E1"), makeVmRow("SUB_E2")];
      await p.loadPanelData("VT-C4K-W2VM", "HOMEWORK", 1, 1, "L_VM", { preserveUnsavedEdits: false });
      p = renderVm();

      // 10E-1: Batch double-click while /approve is deferred -> 1 /approve, 1 /save-lms!
      resetCallCounters();
      let releaseApprove!: (res: Response) => void;
      let markApproveEntered!: () => void;
      const enteredBatchApprove = new Promise<void>((r) => (markApproveEntered = r));
      mockApproveHandler = async () => {
        markApproveEntered();
        return await new Promise<Response>((resolve) => {
          releaseApprove = resolve;
        });
      };
      const firstBatchP = p.handleApproveAndSaveAllLms();
      await enteredBatchApprove;
      const secondBatchP = p.handleApproveAndSaveAllLms(); // synchronous double-click!
      releaseApprove(
        Response.json({
          success: true,
          data: { approvedCount: 2, approvedIds: ["SUB_E1", "SUB_E2"], skippedIds: [] },
        })
      );
      await Promise.all([firstBatchP, secondBatchP]);
      p = renderVm();
      assert.equal(approveCalls.length, 1, "[10E-1] Double-click batch -> đúng 1 lần /approve");
      assert.equal(saveLmsCalls.length, 1, "[10E-1] Double-click batch -> đúng 1 lần /save-lms (0 ghi trùng!)");

      // 10E-2: Single-row double-click while /approve is deferred -> 1 /approve, 1 /save-lms!
      await p.loadPanelData("VT-C4K-W2VM", "HOMEWORK", 1, 1, "L_VM", { preserveUnsavedEdits: false });
      p = renderVm();
      resetCallCounters();
      let releaseSingleApprove!: (res: Response) => void;
      let markSingleEntered!: () => void;
      const enteredSingleApprove = new Promise<void>((r) => (markSingleEntered = r));
      mockApproveHandler = async () => {
        markSingleEntered();
        return await new Promise<Response>((resolve) => {
          releaseSingleApprove = resolve;
        });
      };
      const firstSingleP = p.handleApproveAndSaveSingleLms(p.submissions[0]);
      await enteredSingleApprove;
      const secondSingleP = p.handleApproveAndSaveSingleLms(p.submissions[0]);
      releaseSingleApprove(
        Response.json({
          success: true,
          data: {
            ...vmRows[0],
            status: "APPROVED",
            contentHash: "hash_e1",
            draftVersion: 3,
            criteriaGradesJson: JSON.stringify(vmRows[0].criteriaGrades),
          },
        })
      );
      await Promise.all([firstSingleP, secondSingleP]);
      p = renderVm();
      assert.equal(approveCalls.length, 1, "[10E-2] Double-click single -> đúng 1 lần /approve");
      assert.equal(saveLmsCalls.length, 1, "[10E-2] Double-click single -> đúng 1 lần /save-lms (0 ghi trùng!)");

      // 10E-3: Scope switch mid-flight while /approve is pending -> 0 /save-lms!
      await p.loadPanelData("VT-C4K-W2VM", "HOMEWORK", 1, 1, "L_VM", { preserveUnsavedEdits: false });
      p = renderVm();
      resetCallCounters();
      let releaseScopeApprove!: (res: Response) => void;
      let markScopeEntered!: () => void;
      const enteredScopeApprove = new Promise<void>((r) => (markScopeEntered = r));
      mockApproveHandler = async () => {
        markScopeEntered();
        return await new Promise<Response>((resolve) => {
          releaseScopeApprove = resolve;
        });
      };
      const scopeBatchP = p.handleApproveAndSaveAllLms();
      await enteredScopeApprove;
      // Teacher switches to Homework 2 mid-flight!
      p.setHomeworkSessionNumber(2);
      p.setHomeworkLessonId("L_VM_S2");
      p = renderVm();
      releaseScopeApprove(
        Response.json({
          success: true,
          data: { approvedCount: 2, approvedIds: ["SUB_E1", "SUB_E2"], skippedIds: [] },
        })
      );
      await scopeBatchP;
      mockApproveHandler = null;
      assert.equal(approveCalls.length, 1);
      assert.equal(
        saveLmsCalls.length,
        0,
        "[10E-3] Đổi buổi/bài giữa chừng khi /approve chưa xong -> TUYỆT ĐỐI 0 /save-lms!"
      );
      console.log("  -> [HW394-10E] PASS (Double-click lock & scope-switch abort = 0 duplicate writes)");
    }

    console.log("  -> [HW394-10] PASS");

    console.log("\n✅ TOÀN BỘ 10/10 NHÓM KIỂM THỬ v3.9.4+ / Wave 2 PASS!");
  } catch (err) {
    console.error("❌ KIỂM THỬ THẤT BẠI:", err);
    if (serverLogs.length > 0) {
      console.error("--- Server logs (tail) ---\n", serverLogs.slice(-25).join(""));
    }
    process.exitCode = 1;
  } finally {
    setLmsBootstrapHandlerForTest(null);
    setLmsHttpTransportForTest(null);
    if (browser) await browser.close().catch(() => {});
    killProcessTree(nextServer);
    try {
      closeDb();
    } catch {}
    cleanupTempSubmissionsForPrefix(testPrefixes);
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
    try {
      fs.rmSync(e2eDistAbs, { recursive: true, force: true });
    } catch {}
    try {
      fs.rmSync(e2eTsconfigAbs, { recursive: true, force: true });
    } catch {}
    if (origNextEnvBytes !== null) {
      try {
        fs.writeFileSync(nextEnvPath, origNextEnvBytes);
      } catch {}
    }
  }
}

main();
