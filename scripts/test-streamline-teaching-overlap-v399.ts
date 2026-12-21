/**
 * Isolated Regression & E2E Verification Suite for v3.9.9:
 * Streamline UI Overlaps with Teaching Bootstrap 5.3.3
 *
 * Groups:
 *  - [SL399-01]: Source & navigation contract + client-boundary security + preserved backend helpers
 *  - [SL399-02]: Pure helper unit & adversarial tests (`buildTeachingCheckNhanXetUrl`, `resolveSafeTeachingOrigin`, `splitAdminEarlyWarnings`)
 *  - [SL399-03]: Live Next.js (:3095 --webpack, isolated os.tmpdir()) Chromium E2E across Light & Dark (1280x800 & 1440x900)
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chromium } from "playwright";

const root = process.cwd();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-sl399-"));
const tmpDbPath = path.join(tmpRoot, "sl399.db");
const tmpConfigDir = path.join(tmpRoot, "config");
const tmpRunningClassesPath = path.join(tmpRoot, "running_classes.json");
const tmpClassIdsPath = path.join(tmpRoot, "lms_class_ids.json");
const tmpSpckDir = path.join(tmpRoot, "spck", "VT-C4K-MAIN399");
fs.mkdirSync(tmpConfigDir, { recursive: true });
fs.mkdirSync(tmpSpckDir, { recursive: true });

for (const cfgFile of ["courses_syllabus.json", "quick_tags.json", "zalo_templates.json"]) {
  const srcPath = path.join(root, "data", "config", cfgFile);
  if (fs.existsSync(srcPath)) {
    fs.copyFileSync(srcPath, path.join(tmpConfigDir, cfgFile));
  }
}

process.env.MINDX_DB_PATH = tmpDbPath;
process.env.MINDX_CONFIG_DIR = tmpConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = tmpRunningClassesPath;
process.env.MINDX_LMS_CLASS_IDS_PATH = tmpClassIdsPath;
process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";
(process.env as Record<string, string>).NODE_ENV = "test";

function killTree(proc: ChildProcess | null) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/F", "/T", "/PID", String(proc.pid)], { stdio: "ignore" });
    } else {
      proc.kill("SIGKILL");
    }
  } catch {}
}

async function waitForServerReady(url: string, timeoutMs = 90000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out waiting for test server at ${url}`);
}

async function waitForReactHydrated(page: import("playwright").Page, timeoutMs = 20000): Promise<void> {
  await page.waitForFunction(
    () => {
      const candidates = Array.from(document.querySelectorAll("button, a, select, input"));
      return candidates.some((el) =>
        Object.keys(el).some((k) => k.startsWith("__reactProps$") || k.startsWith("__reactFiber$"))
      );
    },
    undefined,
    { timeout: timeoutMs }
  );
}

async function main() {
  console.log("=== [v3.9.9] STARTING STREAMLINE TEACHING OVERLAP TEST SUITE ===");

  // ---------------------------------------------------------------------------
  // [SL399-01] Source & Navigation Contract + Security Boundary
  // ---------------------------------------------------------------------------
  console.log("\n[SL399-01] Checking source contracts, removed UI, links & security boundary...");
  {
    const readRel = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

    const navbarSrc = readRel("src/components/top-navbar.tsx");
    const navItemsMatch = navbarSrc.match(/const NAV_ITEMS\s*=\s*\[([\s\S]*?)\];/);
    assert.ok(navItemsMatch, "NAV_ITEMS must exist in top-navbar.tsx");
    const navHrefs = Array.from(navItemsMatch[1].matchAll(/href:\s*"([^"]+)"/g)).map((m) => m[1]);
    assert.equal(navHrefs.length, 7, `TopNavbar must have exactly 7 nav items, got ${navHrefs.length}`);
    assert.equal(navHrefs.includes("/teaching-projects"), false, "/teaching-projects must be removed from TopNavbar");

    assert.ok(
      readRel("src/components/final-project/Step1Header.tsx").includes("spck-open-teaching-projects-link"),
      "Step1Header must expose spck-open-teaching-projects-link"
    );
    assert.ok(
      readRel("src/components/final-project/SubmitBar.tsx").includes("/teaching-projects?classId="),
      "SubmitBar must link to /teaching-projects"
    );
    assert.ok(
      readRel("src/lib/dashboard/today-tasks.ts").includes("/teaching-projects?classId="),
      "today-tasks.ts must link to /teaching-projects"
    );
    assert.ok(
      readRel("src/components/admin-center/AdminTabsContent.tsx").includes("admin-open-bot-project-"),
      "AdminTabsContent Tab 4 must link to /teaching-projects"
    );

    // RandomStudentModal completely removed from /classroom-manager
    assert.equal(
      fs.existsSync(path.join(root, "src/components/classroom-manager/RandomStudentModal.tsx")),
      false,
      "RandomStudentModal.tsx must be deleted"
    );
    for (const cmFile of [
      "src/components/classroom-manager/index.ts",
      "src/components/classroom-manager/ClassroomToolbar.tsx",
      "src/components/classroom-manager/ClassroomProjectorBoard.tsx",
      "src/app/classroom-manager/page.tsx",
    ]) {
      const s = readRel(cmFile);
      for (const forbidden of ["RandomStudentModal", "onOpenRandomPicker", "cm-random-picker-btn", "Quay gọi tên"]) {
        assert.equal(s.includes(forbidden), false, `${cmFile} must not reference ${forbidden}`);
      }
    }

    // Homework grader & report card view cleaned of Teaching overlaps while preserving core
    const hwSrc = readRel("src/app/homework-grader/page.tsx");
    const rcSrc = readRel("src/components/teaching-report-card-view.tsx");
    for (const forbidden of [
      "hw-top-capture-btvn-btn",
      "handleCopyHomeworkImage",
      "showSubmissionDetails",
      "handleExportFile",
      "handleCopyForGoogleSheets",
      "Chi tiết bài nộp BTVN trên LMS",
    ]) {
      assert.equal(hwSrc.includes(forbidden), false, `homework-grader/page.tsx must not contain ${forbidden}`);
    }
    for (const required of [
      "<CheckpointGraderPanel",
      "<TeachingReportCardView",
      "<ReportCardBatchSyncPanel",
      "batch-sync-running-classes-btn",
    ]) {
      assert.ok(hwSrc.includes(required), `homework-grader/page.tsx must keep ${required}`);
    }
    for (const forbidden of [
      "activeChartModal",
      "handleCopyBlockImageToZalo",
      "handleCopyTsvToSheets",
      "handleCopyChartImage",
      "Copy Sheets",
      "Ảnh Tổng kết",
    ]) {
      assert.equal(rcSrc.includes(forbidden), false, `teaching-report-card-view.tsx must not contain ${forbidden}`);
    }
    assert.equal(rcSrc.includes("export function sanitizeReportCardTsvCell"), false, "Dead sanitizeReportCardTsvCell must be retired in v3.9.11");
    assert.ok(rcSrc.includes("teachingmindx.top/diem-tong-ket.php"), "Mở Teaching link must remain");
    assert.equal(fs.existsSync(path.join(root, "src/app/api/homework-grader/export/route.ts")), false, "Dead backend export route must be retired in v3.9.11");
    assert.equal(fs.existsSync(path.join(root, "src/lib/report-card/export-cell-formatter.ts")), false, "Dead export-cell-formatter must be retired in v3.9.11");
    assert.ok(fs.existsSync(path.join(root, "src/lib/report-card/homework-completion-helpers.ts")), "homework-completion-helpers must remain intact");

    // Security boundary check: zero secrets in edited client files
    for (const clientFile of [
      "src/components/top-navbar.tsx",
      "src/components/final-project/Step1Header.tsx",
      "src/components/teaching-report-card-view.tsx",
      "src/app/homework-grader/page.tsx",
      "src/components/admin-center/AdminTabsContent.tsx",
      "src/components/admin-center/AdminCenterWorkspace.tsx",
      "src/components/admin-center/admin-ui-helpers.ts",
    ]) {
      const s = readRel(clientFile);
      for (const secret of ["TEACHING_PASSWORD", "LMS_PASSWORD", "GEMINI_API_KEY"]) {
        assert.equal(s.includes(secret), false, `${clientFile} must never mention ${secret}`);
      }
    }
  }
  console.log("  -> [SL399-01] PASS");

  // ---------------------------------------------------------------------------
  // [SL399-02] Pure Helper Unit & Adversarial Tests
  // ---------------------------------------------------------------------------
  console.log("\n[SL399-02] Testing buildTeachingCheckNhanXetUrl, resolveSafeTeachingOrigin & splitAdminEarlyWarnings...");
  {
    const {
      resolveSafeTeachingOrigin,
      buildTeachingCheckNhanXetUrl,
      splitAdminEarlyWarnings,
    } = await import("../src/components/admin-center/admin-ui-helpers");

    // Origin sanitization & XSS blocking
    assert.equal(resolveSafeTeachingOrigin(undefined), "https://teachingmindx.top");
    assert.equal(resolveSafeTeachingOrigin(""), "https://teachingmindx.top");
    assert.equal(resolveSafeTeachingOrigin("https://teachingmindx.top///"), "https://teachingmindx.top");
    assert.equal(resolveSafeTeachingOrigin("http://127.0.0.1:8080/hocsinh.php"), "http://127.0.0.1:8080");
    assert.equal(resolveSafeTeachingOrigin("javascript:alert(1)"), "https://teachingmindx.top");
    assert.equal(resolveSafeTeachingOrigin("data:text/html,<script>alert(1)</script>"), "https://teachingmindx.top");
    assert.equal(resolveSafeTeachingOrigin("not-a-valid-url"), "https://teachingmindx.top");

    // ISO-8601 week calculation including New Year boundaries & invalid calendar dates
    assert.equal(
      buildTeachingCheckNhanXetUrl("https://teachingmindx.top", "05/12/2026"),
      "https://teachingmindx.top/check_nhanxet.php?week=49&year=2026"
    );
    assert.equal(
      buildTeachingCheckNhanXetUrl("https://teachingmindx.top", "2026-12-08"),
      "https://teachingmindx.top/check_nhanxet.php?week=50&year=2026"
    );
    assert.equal(
      buildTeachingCheckNhanXetUrl("https://teachingmindx.top", "01/01/2026"),
      "https://teachingmindx.top/check_nhanxet.php?week=1&year=2026"
    );
    assert.equal(
      buildTeachingCheckNhanXetUrl("https://teachingmindx.top", "29/12/2025"),
      "https://teachingmindx.top/check_nhanxet.php?week=1&year=2026"
    );
    assert.equal(
      buildTeachingCheckNhanXetUrl("https://teachingmindx.top", "31/12/2026"),
      "https://teachingmindx.top/check_nhanxet.php?week=53&year=2026"
    );
    assert.equal(
      buildTeachingCheckNhanXetUrl("https://teachingmindx.top", "01/01/2027"),
      "https://teachingmindx.top/check_nhanxet.php?week=53&year=2026"
    );
    // Invalid dates & XSS origin fallback safely
    assert.equal(
      buildTeachingCheckNhanXetUrl("https://teachingmindx.top", "31/02/2026"),
      "https://teachingmindx.top/check_nhanxet.php"
    );
    assert.equal(
      buildTeachingCheckNhanXetUrl("https://teachingmindx.top", "99/99/2026"),
      "https://teachingmindx.top/check_nhanxet.php"
    );
    assert.equal(
      buildTeachingCheckNhanXetUrl("javascript:alert(1)", "05/12/2026"),
      "https://teachingmindx.top/check_nhanxet.php?week=49&year=2026"
    );
    assert.equal(
      buildTeachingCheckNhanXetUrl("https://teachingmindx.top", ""),
      "https://teachingmindx.top/check_nhanxet.php"
    );

    // splitAdminEarlyWarnings
    const split = splitAdminEarlyWarnings([
      {
        classCode: "VT-C4K-MAIN399",
        mainTeacher: "GV A",
        type: "CONSECUTIVE_ABSENCE",
        severity: "HIGH",
        studentName: "HV 1",
        detail: "Vắng 2 buổi liên tiếp",
      },
      {
        classCode: "VT-C4K-MAIN399",
        mainTeacher: "GV A",
        type: "ROSTER_MISMATCH",
        severity: "MEDIUM",
        detail: "LMS 6 HV / Teaching 5 HV",
      },
      {
        classCode: "VT-C4K-MAIN399",
        mainTeacher: "GV A",
        type: "MAKEUP_DEBT",
        severity: "MEDIUM",
        studentName: "HV 2",
        detail: "Còn 1 buổi học bù chưa xếp",
      },
    ]);
    assert.equal(split.studentWarnings.length, 2);
    assert.equal(split.rosterMismatchWarnings.length, 1);
    assert.equal(split.rosterMismatchWarnings[0].type, "ROSTER_MISMATCH");
    assert.equal(split.studentWarnings.some((w) => w.type === "ROSTER_MISMATCH"), false);
  }
  console.log("  -> [SL399-02] PASS");

  // ---------------------------------------------------------------------------
  // [SL399-03] Live Next.js (:3095 --webpack) Chromium E2E (Light & Dark)
  // ---------------------------------------------------------------------------
  console.log("\n[SL399-03] Starting isolated Next.js (:3095 --webpack) & Chromium E2E (Light & Dark)...");
  const { saveRunningClasses } = await import("../src/lib/db/json-config");
  const {
    studentRepo,
    classSessionRepo,
    adminCenterRepo,
    reportCardRepo,
    closeDb,
  } = await import("../src/lib/db/sqlite");
  const { setManualClassRole } = await import("../src/lib/classes/substitute-classes");

  saveRunningClasses([
    {
      classCode: "VT-C4K-MAIN399",
      courseName: "C4K PTA",
      status: "RUNNING",
      startDate: "2026-10-01",
      endDate: "2027-01-10",
    },
    {
      classCode: "VT-C4K-SUB399",
      courseName: "C4K PTI",
      status: "RUNNING",
      startDate: "2026-10-01",
      endDate: "2027-01-10",
    },
  ]);

  setManualClassRole({
    classCode: "VT-C4K-SUB399",
    role: "SUBSTITUTE",
    mainTeacherName: "Giáo Viên Chính",
    substituteSessions: [12],
  });

  studentRepo.upsert({
    studentId: "MAIN399_S1",
    classId: "VT-C4K-MAIN399",
    fullName: "Nguyễn Minh An",
    isActive: 1,
  });
  studentRepo.upsert({
    studentId: "MAIN399_S2",
    classId: "VT-C4K-MAIN399",
    fullName: "Trần Bảo Bình",
    isActive: 1,
  });
  studentRepo.upsert({
    studentId: "SUB399_S1",
    classId: "VT-C4K-SUB399",
    fullName: "Lê Quốc Cường",
    isActive: 1,
  });
  classSessionRepo.upsert({
    classId: "VT-C4K-MAIN399",
    className: "VT-C4K-MAIN399",
    sessionId: "VT-C4K-MAIN399_SESS_06",
    sessionNumber: 6,
    topic: "Bài 6 Kiểm thử",
    date: "2026-12-05",
  });
  classSessionRepo.upsert({
    classId: "VT-C4K-SUB399",
    className: "VT-C4K-SUB399",
    sessionId: "VT-C4K-SUB399_SESS_12",
    sessionNumber: 12,
    topic: "SPCK Buổi 12",
    date: "2026-12-12",
  });

  reportCardRepo.saveLmsSnapshot("VT-C4K-MAIN399", {
    classId: "VT-C4K-MAIN399",
    classCode: "VT-C4K-MAIN399",
    isRobotics: false,
    scrapedAt: "2026-12-08T10:00:00.000Z",
    btvnSessions: [
      {
        sessionNumber: 1,
        title: "B1",
        hasTheory: true,
        hasPractice: true,
        practiceTaskCount: 1,
        maxTheoryScore: 100,
        maxPracticeScore: 100,
      },
    ],
    students: [
      {
        studentId: "MAIN399_S1",
        fullName: "Nguyễn Minh An",
        isActive: true,
        btvnScores: {
          1: {
            sessionNumber: 1,
            theoryRaw: 80,
            theoryMax: 100,
            practiceRaw: 90,
            practiceMax: 100,
          },
        },
        stageScores: {
          cp1Theory: 4,
          cp1Practice: 4.5,
          cp1Competency: 4.2,
          cp2Theory: null,
          cp2Practice: null,
          cp2Competency: null,
          finalProduct: null,
          finalCompetency: null,
        },
      },
    ],
  });

  adminCenterRepo.upsertClass({
    classCode: "VT-C4K-MAIN399",
    centerCode: "205ALHP",
    lmsClassId: "lms_main399",
    courseName: "C4K PTA",
    blockType: "CODING",
    isMakeupClass: 0,
    status: "RUNNING",
    startDate: "2026-10-01",
    endDate: "2027-01-10",
    currentSessionNumber: 12,
    currentSessionDate: "05/12/2026",
    timeSlot: "T7 18:00-20:00",
    mainTeacher: "Giáo Viên A",
    assistantTeacher: "",
    specialEvent: "",
    activeStudentCount: 6,
    teachingStudentCount: 5,
    lmsReportCardSnapshotJson: "{}",
    weeklyOpsJson: JSON.stringify({
      evaluatedSessionNumber: 12,
      evaluatedSessionDate: "05/12/2026",
      attendanceStatus: "COMPLETED",
      presentCount: 6,
      absentCount: 0,
      unmarkedCount: 0,
      hasSummaryAndHomework: true,
      commentedPresentCount: 6,
      missingCommentStudentNames: [],
      zaloStatus: "Đã duyệt",
      zaloDeadline: "07/12 20:00",
      lmsCheckStatus: "Đã duyệt",
      lmsDeadline: "07/12 20:00",
      isZaloLateOrMissing: false,
      isLmsLateOrMissing: false,
      checkIssueNote: "",
      checkpointAlert: null,
    }),
    btvnSummaryJson: JSON.stringify({
      applicable: true,
      totalTrackableCells: 12,
      gradedCellsCount: 10,
      ungradedCellsCount: 2,
      notSubmittedCellsCount: 0,
      submissionRate: 100,
      lowSubmissionWarning: false,
      teachingScoredCellsCount: 8,
      isOutOfSyncWithTeaching: true,
    }),
    spckAuditJson: JSON.stringify({
      applicable: true,
      sessions: [],
      totalMissingUploads: 0,
      totalMissingMediaOrLinks: 0,
      totalMissingTeacherComments: 0,
      session14FinalEval: { applicable: false, missingEvalStudents: [] },
    }),
    spckTasksJson: JSON.stringify({
      eligibleGt9: true,
      hasProject: false,
      projectId: null,
      projectName: "",
      startDate: "2026-10-01",
      endDate: "2027-01-10",
      taskCount: 0,
      totalWeightPercent: 0,
      assignedStudentCount: 0,
      averageProgressPercent: 0,
      targetProgressPercent: 60,
      taskStatus: "MISSING_PROJECT",
    }),
    earlyWarningsJson: JSON.stringify([
      {
        type: "CONSECUTIVE_ABSENCE",
        severity: "HIGH",
        studentName: "Nguyễn Minh An",
        detail: "Nghỉ 2 buổi liên tiếp",
      },
      {
        type: "ROSTER_MISMATCH",
        severity: "MEDIUM",
        detail: "Lệch sĩ số: LMS 6 HV / Teaching 5 HV",
      },
    ]),
    btvnSyncStatus: "OUT_OF_SYNC",
    btvnSyncedAt: null,
    btvnLastError: null,
    spckTasksSyncStatus: "IDLE",
    spckTasksSyncedAt: null,
    spckTasksLastError: null,
    lastScannedAt: "2026-12-08T10:00:00.000Z",
    lastError: null,
  });

  // Close local DB handle before spawning Next.js dev server so both share cleanly
  closeDb();

  const port = 3095;
  const baseUrl = `http://127.0.0.1:${port}`;
  const e2eDistRel = `.next/e2e-test-${port}`;
  const e2eDistAbs = path.join(root, e2eDistRel);
  const e2eTsconfigRel = `.next/e2e-tsconfig-${port}.json`;
  const e2eTsconfigAbs = path.join(root, e2eTsconfigRel);
  const nextEnvPath = path.join(root, "next-env.d.ts");
  const origNextEnvDts = fs.existsSync(nextEnvPath) ? fs.readFileSync(nextEnvPath) : null;

  fs.rmSync(e2eDistAbs, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  fs.mkdirSync(e2eDistAbs, { recursive: true });
  const rootTsconfig = JSON.parse(fs.readFileSync(path.join(root, "tsconfig.json"), "utf8"));
  rootTsconfig.compilerOptions = {
    ...(rootTsconfig.compilerOptions || {}),
    paths: { "@/*": ["../src/*"] },
  };
  fs.writeFileSync(e2eTsconfigAbs, JSON.stringify(rootTsconfig, null, 2), "utf8");

  const serverProc = spawn(
    process.execPath,
    ["./node_modules/next/dist/bin/next", "dev", "-H", "127.0.0.1", "-p", String(port), "--webpack"],
    {
      cwd: root,
      env: {
        ...process.env,
        MINDX_NEXT_DIST_DIR: e2eDistRel,
        MINDX_NEXT_TSCONFIG_PATH: e2eTsconfigRel,
        NEXT_TELEMETRY_DISABLED: "1",
        MINDX_DB_PATH: tmpDbPath,
        MINDX_CONFIG_DIR: tmpConfigDir,
        MINDX_RUNNING_CLASSES_PATH: tmpRunningClassesPath,
        MINDX_LMS_CLASS_IDS_PATH: tmpClassIdsPath,
        ALLOWED_LOCAL_DIRS: tmpRoot,
        MINDX_ALLOWED_EXTRA_PATHS: tmpRoot,
        MINDX_DISABLE_PORTAL_TUNNEL: "1",
      },
      stdio: "pipe",
    }
  );

  const browser = await chromium.launch({ headless: true });
  try {
    await waitForServerReady(`${baseUrl}/`, 100000);
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    const assertPageUiClean = async (label: string) => {
      const res = await page.evaluate(() => {
        const overflow = document.documentElement.scrollWidth - window.innerWidth;
        const navLinks = Array.from(document.querySelectorAll("header.mindx-navbar nav a"));
        const navHrefs = navLinks.map((a) => a.getAttribute("href") || "");
        const maxNavHeight = Math.max(0, ...navLinks.map((a) => Math.round(a.getBoundingClientRect().height)));
        return { overflow, navCount: navLinks.length, navHrefs, maxNavHeight };
      });
      assert.ok(res.overflow <= 1, `${label}: horizontal overflow ${res.overflow}px`);
      assert.equal(res.navCount, 7, `${label}: TopNavbar must have 7 links, got ${res.navCount}`);
      assert.equal(res.navHrefs.includes("/teaching-projects"), false, `${label}: /teaching-projects must not be in nav`);
      assert.ok(res.maxNavHeight <= 60, `${label}: TopNavbar link wrapped (${res.maxNavHeight}px)`);
    };

    const parseRgbaNode = (s: string) => {
      const m = s.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (!m) return null;
      return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
    };
    const lumNode = (c: { r: number; g: number; b: number }) => {
      const toLin = (v: number) => {
        const x = v / 255;
        return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * toLin(c.r) + 0.7152 * toLin(c.g) + 0.0722 * toLin(c.b);
    };
    const assertWcagForSelectors = async (label: string, selectors: string[]) => {
      const samples = await page.evaluate((sels) => {
        const out: Array<{ sel: string; fg: string; bgChain: string[] }> = [];
        for (const sel of sels) {
          const el = document.querySelector(sel) as HTMLElement | null;
          if (!el) continue;
          const fg = getComputedStyle(el).color;
          const bgChain: string[] = [];
          let cur: Element | null = el;
          while (cur) {
            bgChain.push(getComputedStyle(cur).backgroundColor);
            cur = cur.parentElement;
          }
          out.push({ sel, fg, bgChain });
        }
        return out;
      }, selectors);
      const failures: string[] = [];
      for (const sample of samples) {
        const fg = parseRgbaNode(sample.fg);
        let bg = { r: 255, g: 255, b: 255, a: 1 };
        for (const rawBg of sample.bgChain) {
          const parsed = parseRgbaNode(rawBg);
          if (parsed && parsed.a > 0.85) {
            bg = parsed;
            break;
          }
        }
        if (fg) {
          const l1 = lumNode(fg);
          const l2 = lumNode(bg);
          const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
          if (ratio < 4.5) failures.push(`${sample.sel}: ${ratio.toFixed(2)}`);
        }
      }
      assert.deepEqual(failures, [], `${label}: WCAG AA contrast failures: ${failures.join(", ")}`);
    };

    for (const theme of ["light", "dark"] as const) {
      for (const vp of [
        { width: 1280, height: 800 },
        { width: 1440, height: 900 },
      ]) {
        await page.setViewportSize(vp);

        // 1. Dashboard /
        await page.goto(`${baseUrl}/`, { waitUntil: "load", timeout: 60000 });
        await waitForReactHydrated(page);
        await page.evaluate((t) => {
          localStorage.setItem("mindx_ui_theme", t);
          document.documentElement.setAttribute("data-theme", t);
        }, theme);
        await page.waitForTimeout(100);
        await assertPageUiClean(`[${theme} ${vp.width}] /`);

        // 2. /classroom-manager
        await page.goto(`${baseUrl}/classroom-manager?classId=VT-C4K-MAIN399&sessionNumber=6`, {
          waitUntil: "load",
          timeout: 60000,
        });
        await waitForReactHydrated(page);
        await assertPageUiClean(`[${theme} ${vp.width}] /classroom-manager`);
        assert.equal(await page.locator('[data-testid="cm-random-picker-btn"]').count(), 0);
        assert.equal(await page.locator('button:has-text("Gọi tên")').count(), 0);

        // 3. /homework-grader
        await page.goto(`${baseUrl}/homework-grader?classId=VT-C4K-MAIN399`, {
          waitUntil: "load",
          timeout: 60000,
        });
        await waitForReactHydrated(page);
        await page.waitForSelector('[data-testid="batch-sync-running-classes-btn"]', { timeout: 20000 });
        await assertPageUiClean(`[${theme} ${vp.width}] /homework-grader`);
        assert.equal(await page.locator('[data-testid="hw-top-capture-btvn-btn"]').count(), 0);
        assert.equal(await page.locator('button:has-text("Chi tiết bài nộp BTVN trên LMS")').count(), 0);
        assert.equal(await page.locator('button:has-text("📊 CP1")').count(), 0);
        assert.equal(await page.locator('button:has-text("📸 Ảnh Tổng kết")').count(), 0);
        assert.equal(await page.locator('button:has-text("📋 Copy Sheets")').count(), 0);
        assert.ok((await page.locator('a[href*="diem-tong-ket.php"]').count()) >= 1);

        // 4. /final-project (MAIN shows spck-open-teaching-projects-link; SUBSTITUTE hides it)
        await page.goto(`${baseUrl}/final-project?classId=VT-C4K-MAIN399&sessionNumber=12`, {
          waitUntil: "load",
          timeout: 60000,
        });
        await waitForReactHydrated(page);
        await page.waitForSelector(
          'a[data-testid="spck-open-teaching-projects-link"][href="/teaching-projects?classId=VT-C4K-MAIN399"]',
          { timeout: 20000 }
        );
        const mainTpHref = await page
          .locator('[data-testid="spck-open-teaching-projects-link"]')
          .getAttribute("href");
        assert.equal(mainTpHref, "/teaching-projects?classId=VT-C4K-MAIN399");
        await assertPageUiClean(`[${theme} ${vp.width}] /final-project MAIN`);

        if (vp.width === 1280) {
          await page.goto(`${baseUrl}/final-project?classId=VT-C4K-SUB399&sessionNumber=12`, {
            waitUntil: "load",
            timeout: 60000,
          });
          await waitForReactHydrated(page);
          await page.waitForSelector('[data-testid="spck-substitute-banner"]', { timeout: 20000 });
          assert.equal(
            await page.locator('[data-testid="spck-open-teaching-projects-link"]').count(),
            0,
            "SUBSTITUTE class must hide spck-open-teaching-projects-link"
          );
        }

        // 5. /teaching-projects directly reachable
        await page.goto(`${baseUrl}/teaching-projects?classId=VT-C4K-MAIN399`, {
          waitUntil: "load",
          timeout: 60000,
        });
        await waitForReactHydrated(page);
        await assertPageUiClean(`[${theme} ${vp.width}] /teaching-projects`);

        // 6. /admin-center (Tab 1 Check 48h, Tab 4 Dự án Bot, Tab 5 collapsed ROSTER_MISMATCH)
        await page.goto(`${baseUrl}/admin-center`, { waitUntil: "load", timeout: 60000 });
        await waitForReactHydrated(page);
        await page.waitForSelector('[data-testid="admin-open-check-48h-top-link"]', { timeout: 20000 });
        await assertPageUiClean(`[${theme} ${vp.width}] /admin-center Tab 1`);

        const topCheckHref = await page
          .locator('[data-testid="admin-open-check-48h-top-link"]')
          .getAttribute("href");
        assert.equal(topCheckHref, "https://teachingmindx.top/check_nhanxet.php");

        const rowCheckHref = await page
          .locator('[data-testid="admin-row-check-48h-VT-C4K-MAIN399"]')
          .getAttribute("href");
        assert.equal(
          rowCheckHref,
          "https://teachingmindx.top/check_nhanxet.php?week=49&year=2026",
          "Tab 1 row Check 48h ↗ must resolve exact ISO week 49/2026 for 05/12/2026"
        );
        await assertWcagForSelectors(`[${theme} ${vp.width}] /admin-center Tab 1`, [
          '[data-testid="admin-open-check-48h-top-link"]',
          '[data-testid="admin-open-hocsinh-top-link"]',
          '[data-testid="admin-row-check-48h-VT-C4K-MAIN399"]',
        ]);

        // Tab 4 -> Dự án Bot link
        await page.click('button:has-text("4. Lớp > B9")');
        await page.waitForSelector('[data-testid="admin-open-bot-project-VT-C4K-MAIN399"]', {
          timeout: 10000,
        });
        const botProjHref = await page
          .locator('[data-testid="admin-open-bot-project-VT-C4K-MAIN399"]')
          .getAttribute("href");
        assert.equal(botProjHref, "/teaching-projects?classId=VT-C4K-MAIN399");

        // Tab 5 -> Student warnings separated from collapsed ROSTER_MISMATCH details
        await page.click('button:has-text("5. Giảng viên")');
        await page.waitForSelector('[data-testid="admin-student-warnings-card"]', { timeout: 10000 });
        const studentWarnText = await page.locator('[data-testid="admin-student-warnings-card"]').innerText();
        assert.ok(studentWarnText.includes("CONSECUTIVE_ABSENCE"), "Main card must show CONSECUTIVE_ABSENCE");
        assert.equal(
          studentWarnText.includes("ROSTER_MISMATCH"),
          false,
          "Main warning card must NOT show ROSTER_MISMATCH"
        );

        const detailsLoc = page.locator('[data-testid="admin-roster-mismatch-details"]');
        assert.equal(await detailsLoc.count(), 1, "Collapsed ROSTER_MISMATCH details bar must render");
        const isOpenInitially = await detailsLoc.evaluate((el) => (el as HTMLDetailsElement).open);
        assert.equal(isOpenInitially, false, "ROSTER_MISMATCH details must be CLOSED by default");

        await assertWcagForSelectors(`[${theme} ${vp.width}] /admin-center Tab 5`, [
          '[data-testid="admin-roster-mismatch-details"] summary',
          '[data-testid="admin-roster-mismatch-teaching-link"]',
        ]);

        const mismatchLinkHref = await page
          .locator('[data-testid="admin-roster-mismatch-teaching-link"]')
          .getAttribute("href");
        assert.equal(mismatchLinkHref, "https://teachingmindx.top/hocsinh.php");

        // Expand details by clicking the summary label span & confirm ROSTER_MISMATCH card appears
        await detailsLoc.locator("summary > span").click();
        const isOpenAfter = await detailsLoc.evaluate((el) => (el as HTMLDetailsElement).open);
        assert.equal(isOpenAfter, true, "ROSTER_MISMATCH details must open on click");
        assert.ok(
          (await detailsLoc.innerText()).includes("ROSTER_MISMATCH"),
          "Expanded details must show ROSTER_MISMATCH item"
        );
      }
    }

    assert.deepEqual(consoleErrors, [], `Zero console errors expected, got: ${consoleErrors.join(" | ")}`);
    assert.deepEqual(pageErrors, [], `Zero page errors expected, got: ${pageErrors.join(" | ")}`);
    console.log("  -> [SL399-03] PASS (Light & Dark 1280x800 & 1440x900)");
  } finally {
    await browser.close();
    killTree(serverProc);
    if (origNextEnvDts !== null) {
      const currentNextEnv = fs.existsSync(nextEnvPath) ? fs.readFileSync(nextEnvPath) : null;
      if (!currentNextEnv || !currentNextEnv.equals(origNextEnvDts)) {
        fs.writeFileSync(nextEnvPath, origNextEnvDts);
      }
    }
    try {
      fs.rmSync(e2eDistAbs, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {}
    try {
      fs.rmSync(e2eTsconfigAbs, { force: true, maxRetries: 5, retryDelay: 200 });
    } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  console.log("\n✅ ALL v3.9.9 STREAMLINE TEACHING OVERLAP TESTS [SL399-01..03] PASSED 100%!");
}

main().catch((err) => {
  console.error("❌ TEST FAILED:", err);
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {}
  process.exit(1);
});
