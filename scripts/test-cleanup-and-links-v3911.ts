/**
 * Isolated Regression & E2E Verification Suite for v3.9.11:
 * - Light UI Teaching quick links (/admin-center Tab 3 AI QC, Tab 5 Học bù) & tucked legacy BTVN image fallback (/session-comments)
 * - Retired dead APIs/files (auth/login, auth/status, session-comments/fetch-classes, homework-grader/export, export-cell-formatter, broadcast-generator, sanitizeReportCardTsvCell)
 * - Consolidated 3 duplicate helpers (decodeHtmlEntitiesSinglePass, isCourseExemptFromSpck, normalizeCheckpointAutoScaleTo5 vs normalizeScoreToScale5)
 * - .gitignore blocks /data/config/substitute_classes.json & data/config/grading_rubrics.json contains valid PTI_SESSION_05
 *
 * Groups:
 *  - [CL3911-01]: Static source, retired-file & security boundary contracts + .gitignore + grading_rubrics.json
 *  - [CL3911-02]: Unit & edge-case tests for the 3 consolidated helpers
 *  - [CL3911-03]: Live Next.js (:3095 --webpack, isolated os.tmpdir()) Chromium E2E across Light & Dark (1280x800 & 1440x900)
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chromium } from "playwright";

const root = process.cwd();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-cl3911-"));
const tmpDbPath = path.join(tmpRoot, "cl3911.db");
const tmpConfigDir = path.join(tmpRoot, "config");
const tmpRunningClassesPath = path.join(tmpRoot, "running_classes.json");
const tmpClassIdsPath = path.join(tmpRoot, "lms_class_ids.json");
fs.mkdirSync(tmpConfigDir, { recursive: true });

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

async function waitForReactHydrated(
  page: import("playwright").Page,
  timeoutMs = 20000
): Promise<void> {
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
  console.log("=== [v3.9.11] STARTING CLEANUP & TEACHING LINKS VERIFICATION SUITE ===");

  // ---------------------------------------------------------------------------
  // [CL3911-01] Static, Retired-File, Config & Security Contracts
  // ---------------------------------------------------------------------------
  console.log("\n[CL3911-01] Checking retired files, consolidated exports, .gitignore, grading_rubrics & security...");
  {
    const readRel = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

    const retiredFiles = [
      "src/app/api/auth/login/route.ts",
      "src/app/api/auth/status/route.ts",
      "src/app/api/session-comments/fetch-classes/route.ts",
      "src/app/api/homework-grader/export/route.ts",
      "src/lib/report-card/export-cell-formatter.ts",
      "src/lib/zalo/broadcast-generator.ts",
    ];
    for (const rel of retiredFiles) {
      assert.equal(
        fs.existsSync(path.join(root, rel)),
        false,
        `Retired dead file must not exist: ${rel}`
      );
    }

    // Active helper must remain intact
    assert.ok(
      fs.existsSync(path.join(root, "src/lib/report-card/homework-completion-helpers.ts")),
      "homework-completion-helpers.ts must remain intact (used by lms-btvn-lookup.ts)"
    );

    // Dead sanitizeReportCardTsvCell removed
    const rcViewSrc = readRel("src/components/teaching-report-card-view.tsx");
    assert.equal(
      rcViewSrc.includes("sanitizeReportCardTsvCell"),
      false,
      "Dead sanitizeReportCardTsvCell must be removed from teaching-report-card-view.tsx"
    );

    // Consolidated single-source re-exports
    const scraperSrc = readRel("src/lib/admin-center/admin-teaching-scraper.ts");
    assert.ok(
      scraperSrc.includes('from "../lms/html-text-normalizer"'),
      "admin-teaching-scraper.ts must import decodeHtmlEntitiesSinglePass from html-text-normalizer.ts"
    );
    assert.equal(
      scraperSrc.includes("export function decodeHtmlEntitiesSinglePass"),
      false,
      "admin-teaching-scraper.ts must not duplicate decodeHtmlEntitiesSinglePass body"
    );

    const driveSrc = readRel("src/lib/playwright/spck-drive-uploader.ts");
    assert.ok(
      driveSrc.includes("isCourseExemptFromSpck"),
      "spck-drive-uploader.ts must re-export isCourseExemptFromSpck"
    );
    assert.equal(
      driveSrc.includes("export function isCourseExemptFromSpck"),
      false,
      "spck-drive-uploader.ts must not duplicate isCourseExemptFromSpck body"
    );

    const cpSrc = readRel("src/lib/checkpoint/checkpoint-competency.ts");
    assert.ok(
      cpSrc.includes("export function normalizeCheckpointAutoScaleTo5"),
      "checkpoint-competency.ts must export normalizeCheckpointAutoScaleTo5"
    );
    assert.equal(
      cpSrc.includes("export function normalizeScoreToScale5"),
      false,
      "checkpoint-competency.ts must not collide with report-card-calculator normalizeScoreToScale5"
    );

    const calcSrc = readRel("src/lib/report-card/report-card-calculator.ts");
    assert.ok(
      calcSrc.includes("export function normalizeScoreToScale5"),
      "report-card-calculator.ts must keep normalizeScoreToScale5"
    );

    // AdminTabsContent must NOT import next/link (esbuild bundle compatibility)
    const adminTabsSrc = readRel("src/components/admin-center/AdminTabsContent.tsx");
    assert.equal(
      /from\s+["']next\/link["']/.test(adminTabsSrc),
      false,
      "AdminTabsContent.tsx must never import next/link"
    );
    for (const reqToken of [
      "admin-spck-open-check-ai-top-link",
      "admin-spck-check-ai-",
      "admin-open-hocbu-teaching-link",
      "/hocbu.php",
    ]) {
      assert.ok(
        adminTabsSrc.includes(reqToken),
        `AdminTabsContent.tsx must include ${reqToken}`
      );
    }

    // session-comments/page.tsx tucks upload-btvn-image-btn inside <details> while keeping fetch-btvn-lms-btn
    const scSrc = readRel("src/app/session-comments/page.tsx");
    assert.ok(
      scSrc.includes('data-testid="zalo-btvn-image-fallback-details"'),
      "session-comments/page.tsx must wrap legacy BTVN image upload in details"
    );
    assert.ok(
      scSrc.includes('data-testid="fetch-btvn-lms-btn"'),
      "session-comments/page.tsx must keep fetch-btvn-lms-btn"
    );
    assert.ok(
      scSrc.includes('data-testid="upload-btvn-image-btn"'),
      "session-comments/page.tsx must preserve upload-btvn-image-btn inside fallback details"
    );

    // .gitignore blocks /data/config/substitute_classes.json
    const gitignoreLines = readRel(".gitignore")
      .split(/\r?\n/)
      .map((l) => l.trim());
    assert.ok(
      gitignoreLines.includes("/data/config/substitute_classes.json"),
      ".gitignore must block /data/config/substitute_classes.json"
    );

    // data/config/grading_rubrics.json valid JSON with PTI_SESSION_05
    const rubrics = JSON.parse(readRel("data/config/grading_rubrics.json"));
    assert.ok(Array.isArray(rubrics), "grading_rubrics.json must be a JSON array");
    const ptiCp1 = rubrics.find((r: any) => r?.rubricId === "PTI_SESSION_05");
    assert.ok(ptiCp1, "grading_rubrics.json must contain PTI_SESSION_05");
    assert.equal(ptiCp1.courseCode, "PTI");
    assert.equal(ptiCp1.sessionNumber, 5);
    assert.equal(ptiCp1.maxTotalScore, 100);
    const critSum = (ptiCp1.criteria || []).reduce(
      (acc: number, c: any) => acc + Number(c?.maxPoints || 0),
      0
    );
    assert.equal(critSum, 100, "PTI_SESSION_05 criteria points must sum to 100");

    // Zero secrets in edited client files
    for (const clientFile of [
      "src/components/admin-center/AdminTabsContent.tsx",
      "src/components/teaching-report-card-view.tsx",
      "src/app/session-comments/page.tsx",
    ]) {
      const s = readRel(clientFile);
      for (const secret of ["TEACHING_PASSWORD", "LMS_PASSWORD", "GEMINI_API_KEY"]) {
        assert.equal(s.includes(secret), false, `${clientFile} must never mention ${secret}`);
      }
    }
  }
  console.log("  -> [CL3911-01] PASS");

  // ---------------------------------------------------------------------------
  // [CL3911-02] Unit Tests for the 3 Consolidated Utilities
  // ---------------------------------------------------------------------------
  console.log("\n[CL3911-02] Testing consolidated utilities (identity, edge cases & distinct scale helpers)...");
  {
    const normMod = await import("../src/lib/lms/html-text-normalizer");
    const scraperMod = await import("../src/lib/admin-center/admin-teaching-scraper");
    assert.equal(
      scraperMod.decodeHtmlEntitiesSinglePass,
      normMod.decodeHtmlEntitiesSinglePass,
      "admin-teaching-scraper must re-export exact same decodeHtmlEntitiesSinglePass function"
    );
    assert.equal(
      normMod.decodeHtmlEntitiesSinglePass("&amp;quot;safe&amp;quot; &#39;ok&#39; &#x27;x&#x27;"),
      "&quot;safe&quot; 'ok' 'x'"
    );
    // Invalid surrogate / out-of-range code points must never throw
    assert.equal(normMod.decodeHtmlEntitiesSinglePass("&#xD800;&#99999999;"), "&#xD800;&#99999999;");

    const scannerMod = await import("../src/lib/local-files/spck-scanner");
    const driveMod = await import("../src/lib/playwright/spck-drive-uploader");
    assert.equal(
      driveMod.isCourseExemptFromSpck,
      scannerMod.isCourseExemptFromSpck,
      "spck-drive-uploader must re-export exact same isCourseExemptFromSpck function"
    );
    assert.equal(scannerMod.isCourseExemptFromSpck("PTB"), true);
    assert.equal(scannerMod.isCourseExemptFromSpck("CSB"), true);
    assert.equal(scannerMod.isCourseExemptFromSpck("VT-C4K-PTB16"), true);
    assert.equal(scannerMod.isCourseExemptFromSpck("VT-CSB02"), true);
    assert.equal(scannerMod.isCourseExemptFromSpck("VT-C4K-PTA15"), false);
    assert.equal(scannerMod.isCourseExemptFromSpck("VT-JSB17"), false);
    assert.equal(scannerMod.isCourseExemptFromSpck(""), false);

    const cpMod = await import("../src/lib/checkpoint/checkpoint-competency");
    const calcMod = await import("../src/lib/report-card/report-card-calculator");
    assert.equal(cpMod.normalizeCheckpointAutoScaleTo5(4.5), 4.5);
    assert.equal(cpMod.normalizeCheckpointAutoScaleTo5("8,5"), 4.3);
    assert.equal(cpMod.normalizeCheckpointAutoScaleTo5(90), 4.5);
    assert.equal(cpMod.normalizeCheckpointAutoScaleTo5(null), null);
    assert.equal(calcMod.normalizeScoreToScale5(80.3, 100), 4.02);
    assert.equal(calcMod.normalizeScoreToScale5(10, 100), 0.5);
  }
  console.log("  -> [CL3911-02] PASS");

  // ---------------------------------------------------------------------------
  // [CL3911-03] Live Next.js Chromium E2E (Light & Dark, 1280x800 & 1440x900)
  // ---------------------------------------------------------------------------
  console.log("\n[CL3911-03] Seeding isolated DB and starting Next.js E2E on :3095 (--webpack)...");
  const {
    adminCenterRepo,
    classSessionRepo,
    closeDb,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const { saveRunningClasses } = await import("../src/lib/db/json-config");

  saveRunningClasses([
    {
      classCode: "VT-C4K-CL3911",
      courseName: "C4K PTA",
      status: "RUNNING",
      startDate: "2026-10-01",
      endDate: "2027-01-10",
    },
  ]);

  studentRepo.upsert({
    studentId: "CL3911_S1",
    classId: "VT-C4K-CL3911",
    fullName: "Nguyễn Minh An",
    isActive: 1,
  });
  studentRepo.upsert({
    studentId: "CL3911_S2",
    classId: "VT-C4K-CL3911",
    fullName: "Trần Bảo Bình",
    isActive: 1,
  });
  classSessionRepo.upsert({
    classId: "VT-C4K-CL3911",
    className: "VT-C4K-CL3911",
    sessionId: "VT-C4K-CL3911_SESS_06",
    sessionNumber: 6,
    topic: "Bài 6 Kiểm thử UI",
    date: "05/12/2026",
  });

  adminCenterRepo.upsertClass({
    classCode: "VT-C4K-CL3911",
    centerCode: "205ALHP",
    lmsClassId: "lms_cl3911",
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
    activeStudentCount: 2,
    teachingStudentCount: 2,
    lmsReportCardSnapshotJson: "{}",
    weeklyOpsJson: JSON.stringify({
      evaluatedSessionNumber: 12,
      evaluatedSessionDate: "05/12/2026",
      sessionDate: "05/12/2026",
      attendanceStatus: "COMPLETED",
      presentCount: 2,
      absentCount: 0,
      unmarkedCount: 0,
      hasSummaryAndHomework: true,
      commentedPresentCount: 2,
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
      totalTrackableCells: 10,
      gradedCellsCount: 10,
      ungradedCellsCount: 0,
      notSubmittedCellsCount: 0,
      submissionRate: 100,
      lowSubmissionWarning: false,
      teachingScoredCellsCount: 10,
      isOutOfSyncWithTeaching: false,
    }),
    spckAuditJson: JSON.stringify({
      applicable: true,
      slots: {
        "12": {
          sessionOccurred: true,
          requiredCount: 2,
          uploadedCount: 1,
          commentedCount: 1,
          missingUploadStudents: ["Trần Bảo Bình"],
          missingImageOrLinkStudents: [],
          missingTeacherCommentStudents: [],
        },
        "13": {
          sessionOccurred: false,
          requiredCount: 0,
          uploadedCount: 0,
          commentedCount: 0,
          missingUploadStudents: [],
          missingImageOrLinkStudents: [],
          missingTeacherCommentStudents: [],
        },
        "14": {
          sessionOccurred: false,
          requiredCount: 0,
          uploadedCount: 0,
          commentedCount: 0,
          missingUploadStudents: [],
          missingImageOrLinkStudents: [],
          missingTeacherCommentStudents: [],
        },
      },
      totalMissingUploads: 1,
      totalMissingMediaOrLinks: 0,
      totalMissingTeacherComments: 0,
      session14FinalEval: {
        applicable: false,
        requiredCount: 0,
        demoScoredCount: 0,
        competencyCompleteCount: 0,
        mindx3PartCommentCount: 0,
        missingEvalStudents: [],
      },
    }),
    spckTasksJson: JSON.stringify({
      eligibleGt9: true,
      hasProject: true,
      projectId: 101,
      projectName: "SPCK - VT-C4K-CL3911",
      startDate: "2026-10-01",
      endDate: "2027-01-10",
      taskCount: 5,
      totalWeightPercent: 100,
      assignedStudentCount: 2,
      averageProgressPercent: 60,
      targetProgressPercent: 60,
      taskStatus: "READY",
    }),
    earlyWarningsJson: JSON.stringify([
      {
        type: "MAKEUP_DEBT",
        severity: "HIGH",
        studentName: "Trần Bảo Bình",
        detail: "Còn nợ 1 buổi học bù (Buổi 10)",
      },
    ]),
    btvnSyncStatus: "VERIFIED",
    btvnSyncedAt: "2026-12-10T08:00:00.000Z",
    btvnLastError: null,
    spckTasksSyncStatus: "VERIFIED",
    spckTasksSyncedAt: "2026-12-10T08:00:00.000Z",
    spckTasksLastError: null,
    lastScannedAt: "2026-12-10T08:00:00.000Z",
    lastError: null,
  });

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

        // 1. /admin-center Tab 3 & Tab 5
        await page.goto(`${baseUrl}/admin-center`, { waitUntil: "load", timeout: 60000 });
        await waitForReactHydrated(page);
        await page.evaluate((t) => {
          localStorage.setItem("mindx_ui_theme", t);
          document.documentElement.setAttribute("data-theme", t);
        }, theme);
        await page.waitForTimeout(100);

        // Tab 3 (SPCK)
        await page.click('button:has-text("3. Giám sát SPCK")');
        await page.waitForSelector('[data-testid="admin-spck-open-check-ai-top-link"]', { timeout: 10000 });
        await page.waitForSelector('[data-testid="admin-spck-check-ai-VT-C4K-CL3911"]', { timeout: 10000 });

        const spckTopHref = await page
          .locator('[data-testid="admin-spck-open-check-ai-top-link"]')
          .getAttribute("href");
        const spckTopRel = await page
          .locator('[data-testid="admin-spck-open-check-ai-top-link"]')
          .getAttribute("rel");
        assert.equal(spckTopHref, "https://teachingmindx.top/check_nhanxet.php");
        assert.equal(spckTopRel, "noopener noreferrer");

        const spckRowHref = await page
          .locator('[data-testid="admin-spck-check-ai-VT-C4K-CL3911"]')
          .getAttribute("href");
        const spckRowRel = await page
          .locator('[data-testid="admin-spck-check-ai-VT-C4K-CL3911"]')
          .getAttribute("rel");
        assert.equal(spckRowHref, "https://teachingmindx.top/check_nhanxet.php?week=49&year=2026");
        assert.equal(spckRowRel, "noopener noreferrer");

        const tab3Overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth
        );
        assert.ok(tab3Overflow <= 1, `[${theme} ${vp.width}] /admin-center Tab 3 overflow ${tab3Overflow}px`);
        await assertWcagForSelectors(`[${theme} ${vp.width}] /admin-center Tab 3`, [
          '[data-testid="admin-spck-open-check-ai-top-link"]',
          '[data-testid="admin-spck-check-ai-VT-C4K-CL3911"]',
        ]);

        // Tab 5 (Instructors -> Học bù link)
        await page.click('button:has-text("5. Giảng viên")');
        await page.waitForSelector('[data-testid="admin-open-hocbu-teaching-link"]', { timeout: 10000 });
        const hocbuHref = await page
          .locator('[data-testid="admin-open-hocbu-teaching-link"]')
          .getAttribute("href");
        const hocbuRel = await page
          .locator('[data-testid="admin-open-hocbu-teaching-link"]')
          .getAttribute("rel");
        assert.equal(hocbuHref, "https://teachingmindx.top/hocbu.php");
        assert.equal(hocbuRel, "noopener noreferrer");

        await assertWcagForSelectors(`[${theme} ${vp.width}] /admin-center Tab 5`, [
          '[data-testid="admin-open-hocbu-teaching-link"]',
        ]);

        // 2. /session-comments (fallback details closed by default, fetch-btvn-lms-btn visible, expand reveals upload-btvn-image-btn)
        await page.goto(`${baseUrl}/session-comments?classId=VT-C4K-CL3911`, {
          waitUntil: "load",
          timeout: 60000,
        });
        await waitForReactHydrated(page);
        await page.waitForSelector('[data-testid="zalo-btvn-image-fallback-details"]', { timeout: 20000 });
        await page.waitForSelector('[data-testid="fetch-btvn-lms-btn"]', { timeout: 20000 });

        const scOverflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth
        );
        assert.ok(scOverflow <= 1, `[${theme} ${vp.width}] /session-comments overflow ${scOverflow}px`);

        const detailsLoc = page.locator('[data-testid="zalo-btvn-image-fallback-details"]');
        assert.equal(
          await detailsLoc.evaluate((el) => (el as HTMLDetailsElement).open),
          false,
          "zalo-btvn-image-fallback-details must be closed by default"
        );
        assert.equal(
          await page.locator('[data-testid="upload-btvn-image-btn"]').isVisible(),
          false,
          "upload-btvn-image-btn must be hidden while fallback details is closed"
        );
        assert.equal(
          await page.locator('[data-testid="fetch-btvn-lms-btn"]').isVisible(),
          true,
          "fetch-btvn-lms-btn must remain visible in primary Zalo toolbar"
        );

        await assertWcagForSelectors(`[${theme} ${vp.width}] /session-comments collapsed`, [
          '[data-testid="zalo-btvn-image-fallback-details"] summary',
        ]);

        await detailsLoc.locator("summary").click();
        assert.equal(
          await detailsLoc.evaluate((el) => (el as HTMLDetailsElement).open),
          true,
          "zalo-btvn-image-fallback-details must open on click"
        );
        assert.equal(
          await page.locator('[data-testid="upload-btvn-image-btn"]').isVisible(),
          true,
          "upload-btvn-image-btn must be visible once fallback details is opened"
        );
        await assertWcagForSelectors(`[${theme} ${vp.width}] /session-comments expanded`, [
          '[data-testid="upload-btvn-image-btn"]',
        ]);
      }
    }

    assert.deepEqual(consoleErrors, [], `Zero console errors expected, got: ${consoleErrors.join(" | ")}`);
    assert.deepEqual(pageErrors, [], `Zero page errors expected, got: ${pageErrors.join(" | ")}`);
    console.log("  -> [CL3911-03] PASS (Light & Dark 1280x800 & 1440x900)");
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

  console.log("\n✅ ALL v3.9.11 CLEANUP & TEACHING LINKS TESTS [CL3911-01..03] PASSED 100%!");
}

main().catch((err) => {
  console.error("❌ TEST FAILED:", err);
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {}
  process.exit(1);
});
