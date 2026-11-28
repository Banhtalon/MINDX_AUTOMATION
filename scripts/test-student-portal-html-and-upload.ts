/**
 * MINDX AUTOMATION BOT - REGRESSION SUITE: STUDENT PORTAL HTML, JS SYNTAX & BROWSER E2E
 *
 * Isolates all SQLite & file storage inside `os.tmpdir()` so real `data/` is 100% untouched.
 *
 * Covers:
 * - [SP-HTML-01] HTTP GET /s/<token>: SSR student roster, XSS/script-breakout escaping,
 *                inactive student exclusion, and strict `vm.Script` JS syntax verification (0 SyntaxError).
 * - [SP-HTML-02] Real Headless Chromium E2E: 0 pageerror / 0 console.error / 0 XSS dialogs,
 *                dropdown populated immediately (never stuck on "Đang tải danh sách..."),
 *                real file upload via UI -> file written on disk + `✅ (Đã nộp)` badge updated.
 * - [SP-HTML-03] Re-submission confirm dialog: verifies `\\n` newline renders properly in `window.confirm`
 *                and second upload succeeds cleanly.
 * - [SP-HTML-04] Resilience & security: `/status` failure shows retry button & recovers cleanly,
 *                HTTP 403 surfaces closed-portal warning, and Drive URL guard allows only
 *                `https://drive.google.com/` while neutralizing `javascript:` / lookalike hosts to `#`.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { chromium } from "playwright";

async function run() {
  console.log("=== STUDENT PORTAL HTML, JS SYNTAX & CHROMIUM E2E TEST ===");

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-portal-html-e2e-"));
  const tempDb = path.join(tempRoot, "test.db");
  const tempSpckRoot = path.join(tempRoot, "spck_classes");
  const tempUploadFixtures = path.join(tempRoot, "fixtures");
  fs.mkdirSync(tempSpckRoot, { recursive: true });
  fs.mkdirSync(tempUploadFixtures, { recursive: true });

  const prevDbPath = process.env.MINDX_DB_PATH;
  const prevAllowed = process.env.ALLOWED_LOCAL_DIRS;
  const prevDisableTunnel = process.env.MINDX_DISABLE_PORTAL_TUNNEL;

  process.env.MINDX_DB_PATH = tempDb;
  process.env.ALLOWED_LOCAL_DIRS = tempRoot;
  process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";

  const { closeDb, getDb } = await import("../src/lib/db/sqlite");
  const { studentPortalManager } = await import(
    "../src/lib/student-portal/student-portal-server"
  );

  const testClassId = "VT-C4K-GI34";
  const adversarialName = 'Nguyễn "Quang" </script><img src=x onerror=alert(1)>';
  const studentsSeed = [
    { id: "STU_GI34_01", name: "Lê Thế Khải", active: 1 },
    { id: "STU_GI34_02", name: "Bùi Đăng Khoa", active: 1 },
    { id: "STU_GI34_03", name: adversarialName, active: 1 },
    { id: "STU_GI34_INACTIVE", name: "Học Viên Đã Nghỉ", active: 0 },
  ];

  const sampleFile1 = path.join(tempUploadFixtures, "plants_demo.sb3");
  const sampleFile2 = path.join(tempUploadFixtures, "plants_demo_v2.sb3");
  fs.writeFileSync(sampleFile1, Buffer.from("SB3_DEMO_CONTENT_V1"));
  fs.writeFileSync(sampleFile2, Buffer.from("SB3_DEMO_CONTENT_V2_UPDATED"));

  const browser = await chromium.launch({ headless: true });

  try {
    const db = getDb();
    for (const s of studentsSeed) {
      db.prepare(
        `INSERT OR REPLACE INTO students (studentId, classId, fullName, isActive)
         VALUES (?, ?, ?, ?)`
      ).run(s.id, testClassId, s.name, s.active);
    }
    db.prepare(
      `INSERT OR REPLACE INTO classes_sessions (classId, sessionId, sessionNumber, className)
       VALUES (?, ?, 12, ?)`
    ).run(testClassId, "SESS_GI34_12", "VT-C4K-GI34");

    const portalStatus = await studentPortalManager.startPortal({
      classId: testClassId,
      folderPath: path.join(tempSpckRoot, "GI34"),
      autoUploadDrive: false,
      sessionNumber: 12,
    });

    assert.ok(portalStatus.isRunning, "Portal must be running");
    assert.ok(portalStatus.localUrl.startsWith("http://127.0.0.1:"), "localUrl must be valid");

    // -------------------------------------------------------------------------
    // [SP-HTML-01] HTTP HTML fetch, SSR roster, XSS escape, vm.Script compile
    // -------------------------------------------------------------------------
    const htmlRes = await fetch(portalStatus.localUrl, { cache: "no-store" });
    assert.equal(htmlRes.status, 200, "[SP-HTML-01] GET /s/<token> must return 200");
    assert.ok(
      (htmlRes.headers.get("content-type") || "").includes("text/html"),
      "[SP-HTML-01] Content-Type must be text/html"
    );
    const html = await htmlRes.text();

    assert.ok(
      html.includes("Lê Thế Khải") && html.includes("Bùi Đăng Khoa"),
      "[SP-HTML-01] SSR HTML must pre-render active student names"
    );
    assert.ok(
      !html.includes("Học Viên Đã Nghỉ"),
      "[SP-HTML-01] SSR HTML must exclude inactive students"
    );
    assert.ok(
      !html.includes("-- Đang tải danh sách học viên lớp"),
      "[SP-HTML-01] SSR HTML must NOT render stuck loading placeholder when students exist"
    );
    assert.ok(
      !html.includes("<img src=x onerror=alert(1)>"),
      "[SP-HTML-01] Adversarial student name must be HTML-escaped and JSON-escaped"
    );

    const scriptMatches = Array.from(html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi));
    assert.equal(
      scriptMatches.length,
      1,
      `[SP-HTML-01] Expected exactly 1 intact <script> block (got ${scriptMatches.length})`
    );
    const inlineScript = scriptMatches[0][1];
    assert.doesNotThrow(
      () => new vm.Script(inlineScript, { filename: "student-portal-inline.js" }),
      "[SP-HTML-01] Inline <script> must parse with 0 SyntaxError in vm.Script"
    );

    const statusRes = await fetch(`${portalStatus.localUrl}/status`, { cache: "no-store" });
    assert.equal(statusRes.status, 200, "[SP-HTML-01] GET /status must return 200");
    const statusJson = (await statusRes.json()) as {
      success: boolean;
      students: Array<{ studentId: string; fullName: string }>;
    };
    assert.equal(statusJson.success, true);
    assert.equal(statusJson.students.length, 3, "[SP-HTML-01] /status must return 3 active students");
    console.log("  [PASS] SP-HTML-01: SSR roster, XSS safety, and vm.Script JS syntax check (0 SyntaxError).");

    // -------------------------------------------------------------------------
    // [SP-HTML-02] & [SP-HTML-03] Real Chromium E2E load, submit, and re-submit
    // -------------------------------------------------------------------------
    {
      const context = await browser.newContext();
      const page = await context.newPage();
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      const dialogLog: Array<{ type: string; message: string }> = [];

      page.on("pageerror", (err) => pageErrors.push(err.message || String(err)));
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          consoleErrors.push(msg.text());
        }
      });
      page.on("dialog", async (dialog) => {
        dialogLog.push({ type: dialog.type(), message: dialog.message() });
        await dialog.accept();
      });

      await page.goto(portalStatus.localUrl, { waitUntil: "networkidle" });

      assert.equal(pageErrors.length, 0, `[SP-HTML-02] Zero pageerror expected, got: ${pageErrors.join("; ")}`);
      assert.equal(consoleErrors.length, 0, `[SP-HTML-02] Zero console.error expected, got: ${consoleErrors.join("; ")}`);
      assert.equal(dialogLog.length, 0, `[SP-HTML-02] Zero XSS dialogs expected, got: ${JSON.stringify(dialogLog)}`);

      const options = await page.locator("#studentSelect option").allTextContents();
      assert.equal(options.length, 4, `[SP-HTML-02] Expected 1 placeholder + 3 students, got: ${JSON.stringify(options)}`);
      assert.equal(options[0], "-- Chọn Họ và Tên của con --");
      assert.ok(options.includes("Lê Thế Khải"), "[SP-HTML-02] Dropdown must include Lê Thế Khải");
      assert.ok(options.includes("Bùi Đăng Khoa"), "[SP-HTML-02] Dropdown must include Bùi Đăng Khoa");
      assert.ok(options.includes(adversarialName), "[SP-HTML-02] Dropdown must safely display adversarial name as plain text");

      // Select Lê Thế Khải -> first-time student keeps projectTitle blank (no forced "SPCK <Name>") -> pick file -> submit
      await page.selectOption("#studentSelect", "STU_GI34_01");
      const autoTitle = await page.inputValue("#projectTitle");
      assert.equal(autoTitle, "", "[SP-HTML-02] First-time student title input must stay empty so students type their own game name");
      await page.fill("#projectTitle", "Plants vs Zombie Demo");

      await page.setInputFiles("#filesInput", sampleFile1);
      const isDisabledAfterFile = await page.isDisabled("#submitBtn");
      assert.equal(isDisabledAfterFile, false, "[SP-HTML-02] Submit button must be enabled after selecting student & file");

      await page.click("#submitBtn");
      await page.waitForSelector("#statusBox.status-box.success", { timeout: 10000 });
      const statusText1 = await page.locator("#statusBox").innerText();
      assert.ok(
        statusText1.includes("Lê Thế Khải") && statusText1.includes("thành công"),
        `[SP-HTML-02] Success banner expected, got: ${statusText1}`
      );

      // Dropdown option must now show ✅ (Đã nộp) and preserve selection
      const selectedValAfterUpload = await page.locator("#studentSelect").inputValue();
      assert.equal(selectedValAfterUpload, "STU_GI34_01");
      const updatedOptionText = await page
        .locator('#studentSelect option[value="STU_GI34_01"]')
        .textContent();
      assert.ok(
        String(updatedOptionText).includes("Đã nộp"),
        `[SP-HTML-02] Student option must show submitted badge, got: ${updatedOptionText}`
      );

      // Verify file written to isolated student folder on disk
      const expectedDiskFile = path.join(portalStatus.rootFolderPath, "Lê Thế Khải", "plants_demo.sb3");
      assert.ok(fs.existsSync(expectedDiskFile), `[SP-HTML-02] Uploaded file must exist at ${expectedDiskFile}`);
      console.log("  [PASS] SP-HTML-02: Real Chromium loaded roster with 0 errors and submitted file to disk.");

      // [SP-HTML-03] Re-submit triggers window.confirm with real newline and updates disk
      await page.setInputFiles("#filesInput", sampleFile2);
      const [upload2Resp] = await Promise.all([
        page.waitForResponse(
          (r) => r.url().endsWith("/upload") && r.request().method() === "POST",
          { timeout: 10000 }
        ),
        page.click("#submitBtn"),
      ]);
      assert.equal(upload2Resp.status(), 200, "[SP-HTML-03] Second upload POST must return HTTP 200");
      await page.waitForSelector("#statusBox.status-box.success", { timeout: 10000 });

      assert.equal(dialogLog.length, 1, "[SP-HTML-03] Re-submission must trigger exactly 1 confirm dialog");
      assert.equal(dialogLog[0].type, "confirm");
      assert.ok(
        dialogLog[0].message.includes("\n") && dialogLog[0].message.includes("Lê Thế Khải"),
        `[SP-HTML-03] Confirm dialog must contain newline and student name, got: ${JSON.stringify(dialogLog[0].message)}`
      );
      const expectedDiskFile2 = path.join(portalStatus.rootFolderPath, "Lê Thế Khải", "plants_demo_v2.sb3");
      assert.ok(fs.existsSync(expectedDiskFile2), `[SP-HTML-03] Re-uploaded file must exist at ${expectedDiskFile2}`);
      assert.equal(pageErrors.length, 0, "[SP-HTML-03] Still 0 pageerror after re-submission");
      console.log("  [PASS] SP-HTML-03: Re-submission confirm dialog and 2nd upload verified.");

      await context.close();
    }

    // -------------------------------------------------------------------------
    // [SP-HTML-04] Retry on failed /status, 403 closed portal, Drive URL XSS guard
    // -------------------------------------------------------------------------
    {
      const context = await browser.newContext();
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message || String(err)));

      // Simulate empty initial SSR + transient 500 on first /status -> retry button -> 200 recovery
      let statusHits = 0;
      await page.route("**/s/**", async (route) => {
        const reqUrl = route.request().url();
        if (reqUrl.endsWith("/status")) {
          statusHits++;
          if (statusHits === 1) {
            await route.fulfill({ status: 500, body: "Temporary Error" });
            return;
          }
          await route.continue();
          return;
        }
        // Strip pre-rendered students on this test route to exercise client fallback path
        const resp = await route.fetch();
        let body = await resp.text();
        body = body.replace(
          /let studentsData = \[[\s\S]*?\];/,
          "let studentsData = [];"
        );
        await route.fulfill({ response: resp, body });
      });

      await page.goto(portalStatus.localUrl, { waitUntil: "networkidle" });
      await page.waitForSelector("#retryLoadStudentsBtn", { timeout: 5000 });
      await page.click("#retryLoadStudentsBtn");
      await page.waitForFunction(
        () => document.querySelectorAll("#studentSelect option").length === 4,
        undefined,
        { timeout: 5000 }
      );
      const hintAfterRetry = await page.locator("#studentStatusHint").textContent();
      assert.equal(
        hintAfterRetry,
        "Hãy chọn đúng tên của con trong danh sách lớp.",
        `[SP-HTML-04] Hint must reset after retry succeeds, got: ${hintAfterRetry}`
      );
      await page.unroute("**/s/**");

      // Test 403 closed portal surface
      await page.route("**/status", async (route) => {
        await route.fulfill({ status: 403, contentType: "text/html", body: "Forbidden" });
      });
      await page.evaluate(() => (window as any).loadPortalStatus());
      await page.waitForSelector("#statusBox.status-box.error", { timeout: 5000 });
      const closedText = await page.locator("#statusBox").innerText();
      assert.ok(
        closedText.includes("Cổng nộp bài đã đóng"),
        `[SP-HTML-04] 403 status must show closed-portal message, got: ${closedText}`
      );
      await page.unroute("**/status");

      // Test Drive URL allowlist inside pollDriveStatusForStudent (safe Drive URL vs malicious URLs)
      for (const tc of [
        {
          url: "https://drive.google.com/drive/folders/abc123",
          expectedHref: "https://drive.google.com/drive/folders/abc123",
        },
        {
          url: "javascript:alert(1)",
          expectedHref: "#",
        },
        {
          url: "https://drive.google.com.evil.com/phish",
          expectedHref: "#",
        },
      ]) {
        await page.route("**/status", async (route) => {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              success: true,
              students: [
                {
                  studentId: "STU_GI34_01",
                  fullName: "Lê Thế Khải",
                  hasSubmitted: true,
                  projectTitle: "Demo",
                  filesCount: 2,
                  driveStatus: "UPLOADED",
                  driveFolderUrl: tc.url,
                  driveError: null,
                },
              ],
            }),
          });
        });

        // Speed up polling interval for this check by stubbing setInterval to 20ms temporarily
        await page.evaluate(() => {
          const orig = window.setInterval;
          (window as any).__origSetInterval = orig;
          (window as any).setInterval = (fn: TimerHandler) => orig(fn, 20);
          (window as any).pollDriveStatusForStudent("STU_GI34_01");
        });
        await page.waitForSelector("#statusBox a.drive-btn", { timeout: 5000 });
        const actualHref = await page.locator("#statusBox a.drive-btn").getAttribute("href");
        assert.equal(
          actualHref,
          tc.expectedHref,
          `[SP-HTML-04] Drive URL guard mismatch for '${tc.url}': expected '${tc.expectedHref}', got '${actualHref}'`
        );
        await page.evaluate(() => {
          if ((window as any).__origSetInterval) {
            window.setInterval = (window as any).__origSetInterval;
          }
          const box = document.getElementById("statusBox");
          if (box) box.innerHTML = "";
        });
        await page.unroute("**/status");
      }

      assert.equal(pageErrors.length, 0, `[SP-HTML-04] Zero pageerror expected, got: ${pageErrors.join("; ")}`);
      console.log("  [PASS] SP-HTML-04: Retry button, 403 closed warning, and Drive URL XSS guard verified.");
      await context.close();
    }

    await studentPortalManager.stopPortal();
    console.log("=== ALL STUDENT PORTAL HTML & CHROMIUM E2E TESTS PASSED (100%) ===");
  } finally {
    await browser.close().catch(() => {});
    await studentPortalManager.stopPortal().catch(() => {});
    closeDb();
    if (prevDbPath === undefined) delete process.env.MINDX_DB_PATH;
    else process.env.MINDX_DB_PATH = prevDbPath;
    if (prevAllowed === undefined) delete process.env.ALLOWED_LOCAL_DIRS;
    else process.env.ALLOWED_LOCAL_DIRS = prevAllowed;
    if (prevDisableTunnel === undefined) delete process.env.MINDX_DISABLE_PORTAL_TUNNEL;
    else process.env.MINDX_DISABLE_PORTAL_TUNNEL = prevDisableTunnel;
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  }
}

run().catch((err) => {
  console.error("Student Portal HTML/E2E test FAILED:", err);
  process.exit(1);
});
