/**
 * MINDX AUTOMATION BOT - REGRESSION SUITE (v3.9.18):
 * SESSION 14 HONOR SUMMARY QUALITY, CROSS-STUDENT PORTAL TITLE BLEED GUARD,
 * JUNK FILENAME FILTER (`6767`), & VIETNAMESE TYPO SANITIZER
 *
 * Strictly isolated inside `os.tmpdir()` (0 writes to real `data/` or live LMS).
 *
 * Covers:
 * - [S14S-01] Junk title filter & summary display formatter (`spck-scanner.ts`):
 *             blocks `cuối khóa thuận GML 6767`, `THUYET TRINH CUOI KHOA HUY THUAN yyz`,
 *             `SPCK 2026`, preserves `Game 2048`/`Game 1945`/`MidNight Terminal`/`Game Khám Phá Mê Cung 2D`,
 *             polishes `plants vs zombie demo` -> `Plants vs Zombie`, `Platformer run` -> `Platformer Run`,
 *             strips own name without duplicating, and blocks foreign classmate full names.
 * - [S14S-02] Session 14 Class Summary (`buildClassSession14SummaryDraft`, `compileSession14SummaryHtml`,
 *             `buildDefaultSession14ClassSummaryText`, `plainTextSummaryToHtml`):
 *             hides ALL numeric scores, uses official course label without nested `((...))`,
 *             lists completed students as clean `- ` bullets, and blocks legacy contaminated titles.
 * - [S14S-03] Student Portal E2E (Real Chromium) + Backend Upload Guard + Scan API Self-Healing:
 *             switching students immediately clears/replaces `#projectTitle`, `#youtubeUrl`, `#presentationUrl`;
 *             direct POST with peer's name is rejected/logged; `/api/spck/scan` heals contaminated `links.txt`.
 * - [S14S-04] Personal letter Vietnamese typo sanitizer (`normalizeSession14VietnameseTypos` & `assembleLearnedFromMindxLetter`):
 *             fixes `"Đối đối với"`, `"Đối Đối với"`, and NFD `"Đối dự án cuối khoá"`.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import AdmZip from "adm-zip";
import { chromium } from "playwright";

async function run() {
  console.log("=== [v3.9.18] SESSION 14 SUMMARY & PORTAL TITLE BLEED REGRESSION SUITE ===");

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-s14-summary-v3918-"));
  const tempDb = path.join(tempRoot, "test.db");
  const tempSpckRoot = path.join(tempRoot, "spck_classes");
  const tempFixtures = path.join(tempRoot, "fixtures");
  fs.mkdirSync(tempSpckRoot, { recursive: true });
  fs.mkdirSync(tempFixtures, { recursive: true });

  const prevDbPath = process.env.MINDX_DB_PATH;
  const prevAllowed = process.env.ALLOWED_LOCAL_DIRS;
  const prevDisableTunnel = process.env.MINDX_DISABLE_PORTAL_TUNNEL;

  process.env.MINDX_DB_PATH = tempDb;
  process.env.ALLOWED_LOCAL_DIRS = tempRoot;
  process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";

  const {
    closeDb,
    getDb,
    session14EvalRepo,
    spckSessionRepo,
    spckUploadRepo,
  } = await import("../src/lib/db/sqlite");
  const {
    detectForeignClassmateNameInSpckTitle,
    formatSpckTopicForSummaryDisplay,
    isWeakOrJunkSpckTopic,
    stripOwnStudentNameFromSpckTitle,
  } = await import("../src/lib/local-files/spck-scanner");
  const {
    buildClassSession14SummaryDraft,
    compileSession14SummaryHtml,
    resolveSession14SummaryCourseLabel,
  } = await import("../src/lib/local-files/spck-demo-score-reader");
  const {
    buildDefaultSession14ClassSummaryText,
    plainTextSummaryToHtml,
  } = await import("../src/lib/spck/spck-ui-helpers");
  const {
    assembleLearnedFromMindxLetter,
    normalizeSession14VietnameseTypos,
  } = await import("../src/lib/gemini/session14-course-summary");
  const { studentPortalManager } = await import(
    "../src/lib/student-portal/student-portal-server"
  );
  const { POST: scanPost } = await import("../src/app/api/spck/scan/route");

  const browser = await chromium.launch({ headless: true });

  try {
    // =========================================================================
    // [S14S-01] Junk Filter & Summary Topic Formatter
    // =========================================================================
    const gi34Peers = [
      "Phạm Phú Quang",
      "Lê Thế Khải",
      "Nguyễn Hoàng Nhật Vũ",
      "Võ Hải Nhật Khang",
      "Hoàng Huy Thuận",
      "Bùi Đăng Khoa",
      "Đỗ Tấn Phát",
    ];

    assert.equal(
      isWeakOrJunkSpckTopic("cuối khóa thuận GML 6767 - Hoàng Huy Thuận", "Hoàng Huy Thuận", "VT-C4K-GI34"),
      true,
      "[S14S-01] 'cuối khóa thuận GML 6767' must be classified as junk"
    );
    assert.equal(
      isWeakOrJunkSpckTopic("THUYET TRINH CUOI KHOA HUY THUAN yyz", "Hoàng Huy Thuận", "VT-C4K-GI34"),
      true,
      "[S14S-01] 'THUYET TRINH CUOI KHOA HUY THUAN yyz' must be classified as junk"
    );
    assert.equal(
      isWeakOrJunkSpckTopic("SPCK 2026 - Hoàng Huy Thuận", "Hoàng Huy Thuận", "VT-C4K-GI34"),
      true,
      "[S14S-01] 'SPCK 2026' must be classified as junk"
    );
    assert.equal(
      isWeakOrJunkSpckTopic("Thuận 6767", "Hoàng Huy Thuận", "VT-C4K-GI34"),
      true,
      "[S14S-01] 'Thuận 6767' must be classified as junk"
    );
    assert.equal(
      isWeakOrJunkSpckTopic("Game 2048 - Bùi Đăng Khoa", "Bùi Đăng Khoa", "VT-C4K-GI34"),
      false,
      "[S14S-01] Iconic 'Game 2048' must remain valid"
    );
    assert.equal(
      isWeakOrJunkSpckTopic("Game 1945 - Lê Thế Khải", "Lê Thế Khải", "VT-C4K-GI34"),
      false,
      "[S14S-01] Iconic 'Game 1945' must remain valid"
    );
    assert.equal(
      isWeakOrJunkSpckTopic("Trò chơi 2048", "Bùi Đăng Khoa", "VT-C4K-GI34"),
      false,
      "[S14S-01] Iconic 'Trò chơi 2048' must remain valid"
    );

    // Foreign classmate detection
    assert.equal(
      detectForeignClassmateNameInSpckTitle(
        "plants vs zombie demo - Lê Thế Khải - Nguyễn Hoàng Nhật Vũ",
        "Nguyễn Hoàng Nhật Vũ",
        gi34Peers
      ),
      "Lê Thế Khải",
      "[S14S-01] Must detect Lê Thế Khải inside Nhật Vũ's title"
    );
    assert.equal(
      detectForeignClassmateNameInSpckTitle(
        "plants vs zombie demo - Le The Khai",
        "Đỗ Tấn Phát",
        gi34Peers
      ),
      "Lê Thế Khải",
      "[S14S-01] Accent-insensitive peer name detection must catch Le The Khai"
    );
    assert.equal(
      detectForeignClassmateNameInSpckTitle(
        "plants vs zombie demo - Lê Thế Khải",
        "Lê Thế Khải",
        gi34Peers
      ),
      null,
      "[S14S-01] Student's own name must never trigger foreign peer guard"
    );
    assert.equal(
      detectForeignClassmateNameInSpckTitle(
        "Game Phiêu Lưu - Lê Minh Anh",
        "Lê Minh Anh",
        ["Lê Minh Anh", "Minh Anh"]
      ),
      null,
      "[S14S-01] Subset of student's own name must never false-flag"
    );

    // Clean display formatting
    assert.equal(
      stripOwnStudentNameFromSpckTitle("MidNight Terminal - Phạm Phú Quang — Buổi 14", "Phạm Phú Quang"),
      "MidNight Terminal"
    );
    assert.equal(
      formatSpckTopicForSummaryDisplay("MidNight Terminal - Phạm Phú Quang", "Phạm Phú Quang", "VT-C4K-GI34", gi34Peers),
      "MidNight Terminal"
    );
    assert.equal(
      formatSpckTopicForSummaryDisplay("plants vs zombie demo - Lê Thế Khải", "Lê Thế Khải", "VT-C4K-GI34", gi34Peers),
      "Plants vs Zombie"
    );
    assert.equal(
      formatSpckTopicForSummaryDisplay(
        "plants vs zombie demo - Lê Thế Khải - Nguyễn Hoàng Nhật Vũ",
        "Nguyễn Hoàng Nhật Vũ",
        "VT-C4K-GI34",
        gi34Peers
      ),
      "",
      "[S14S-01] Foreign-contaminated title must return empty string for Summary"
    );
    assert.equal(
      formatSpckTopicForSummaryDisplay("Game Lost Realm - Võ Hải Nhật Khang", "Võ Hải Nhật Khang", "VT-C4K-GI34", gi34Peers),
      "Game Lost Realm"
    );
    assert.equal(
      formatSpckTopicForSummaryDisplay("cuối khóa thuận GML 6767 - Hoàng Huy Thuận", "Hoàng Huy Thuận", "VT-C4K-GI34", gi34Peers),
      "",
      "[S14S-01] Junk title must return empty string for Summary"
    );
    assert.equal(
      formatSpckTopicForSummaryDisplay("Game Khám Phá Mê Cung 2D - Bùi Đăng Khoa", "Bùi Đăng Khoa", "VT-C4K-GI34", gi34Peers),
      "Game Khám Phá Mê Cung 2D"
    );
    assert.equal(
      formatSpckTopicForSummaryDisplay("Platformer run - Đỗ Tấn Phát", "Đỗ Tấn Phát", "VT-C4K-GI34", gi34Peers),
      "Platformer Run"
    );
    assert.equal(
      formatSpckTopicForSummaryDisplay("Cuộc phiêu lưu của chú mèo - Trần Minh Anh", "Trần Minh Anh", "VT-C4K-SB10", ["Trần Minh Anh"]),
      "Cuộc phiêu lưu của chú mèo"
    );
    console.log("  [PASS] S14S-01: Junk filter, foreign classmate guard, and clean display formatter verified.");

    // =========================================================================
    // [S14S-02] Session 14 Honor Summary (Score-Free, Clean Course Label, Bullet List)
    // =========================================================================
    const db = getDb();
    const classId = "VT-C4K-GI34";
    db.prepare(
      `INSERT OR REPLACE INTO classes_sessions (classId, sessionId, sessionNumber, className)
       VALUES (?, ?, 14, ?)`
    ).run(classId, `${classId}_SESS_14`, classId);

    const gi34Seed = [
      { id: "S1", name: "Phạm Phú Quang", raw: 4.125, title: "MidNight Terminal - Phạm Phú Quang" },
      { id: "S2", name: "Lê Thế Khải", raw: 4.0, title: "plants vs zombie demo - Lê Thế Khải" },
      { id: "S3", name: "Nguyễn Hoàng Nhật Vũ", raw: 3.875, title: "plants vs zombie demo - Lê Thế Khải - Nguyễn Hoàng Nhật Vũ" },
      { id: "S4", name: "Võ Hải Nhật Khang", raw: 3.75, title: "Game Lost Realm - Võ Hải Nhật Khang" },
      { id: "S5", name: "Hoàng Huy Thuận", raw: 3.25, title: "cuối khóa thuận GML 6767 - Hoàng Huy Thuận" },
      { id: "S6", name: "Bùi Đăng Khoa", raw: 3.125, title: "Game Khám Phá Mê Cung 2D - Bùi Đăng Khoa" },
      { id: "S7", name: "Đỗ Tấn Phát", raw: 3.125, title: "Platformer run - Đỗ Tấn Phát" },
    ];

    for (const st of gi34Seed) {
      db.prepare(
        `INSERT OR REPLACE INTO students (studentId, classId, fullName, isActive) VALUES (?, ?, ?, 1)`
      ).run(st.id, classId, st.name);
      spckUploadRepo.upsert({
        classId,
        studentId: st.id,
        localFolderPath: path.join(tempSpckRoot, "GI34", st.name),
        matchScore: 1,
        isConfirmedByTeacher: 1,
        projectTitle: st.title,
        baseProjectTitle: st.title,
        thumbnailPath: "",
        screenshotsJson: "[]",
        attachmentsJson: "[]",
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
        teacherComment: "",
        contentHash: "",
        status: "DRAFT",
        verifiedAt: null,
        errorMessage: null,
      });
      spckSessionRepo.saveSessionDraft({
        classId,
        studentId: st.id,
        sessionNumber: 14,
        projectTitle: st.title,
        updateSharedPool: false,
      });
      session14EvalRepo.saveDraft({
        classId,
        studentId: st.id,
        demoRawTotalScore: st.raw,
        demoScores: {
          algorithm: Number((st.raw * 0.4).toFixed(2)),
          creativity: Number((st.raw * 0.2).toFixed(2)),
          communication: Number((st.raw * 0.1).toFixed(2)),
          problemSolving: Number((st.raw * 0.1).toFixed(2)),
          computerSkills: Number((st.raw * 0.2).toFixed(2)),
        },
      });
    }

    assert.equal(resolveSession14SummaryCourseLabel("VT-C4K-GI34"), "Game Creator Intensive");
    assert.equal(resolveSession14SummaryCourseLabel("VT-C4K-GB12"), "Game Creator Basic");
    assert.equal(resolveSession14SummaryCourseLabel("VT-C4K-GA38"), "Game Creator Advance");
    assert.equal(resolveSession14SummaryCourseLabel("VT-C4K-JSB08"), "Web Developer Basic");

    const draft = buildClassSession14SummaryDraft(classId);
    const fullText = `${draft.title}\n${draft.bodyText}`;

    // 1. Official course label without nested parentheses
    assert.ok(
      draft.bodyText.includes("(khóa Game Creator Intensive)"),
      `[S14S-02] Expected '(khóa Game Creator Intensive)', got:\n${draft.bodyText}`
    );
    assert.ok(!draft.bodyText.includes("((") && !draft.bodyText.includes("))"), "[S14S-02] Must not have nested parentheses");

    // 2. Strictly ZERO numeric scores anywhere in Summary
    assert.ok(
      !/\/\s*5(?:\.0)?\b/.test(fullText) &&
        !/\b(?:4\.125|4\.00|3\.875|3\.75|3\.25|3\.125)\b/.test(fullText) &&
        !/điểm\)/i.test(fullText),
      `[S14S-02] Class Summary must hide ALL numeric scores, got:\n${fullText}`
    );

    // 3. Clean Top 3 lines — no duplicate student names, no contaminated title for Nhật Vũ
    assert.ok(
      draft.bodyText.includes('🥇 Giải Nhất: Phạm Phú Quang — Đề tài "MidNight Terminal".'),
      `[S14S-02] Missing clean Giải Nhất line:\n${draft.bodyText}`
    );
    assert.ok(
      draft.bodyText.includes('🥈 Giải Nhì: Lê Thế Khải — Đề tài "Plants vs Zombie".'),
      `[S14S-02] Missing clean Giải Nhì line:\n${draft.bodyText}`
    );
    assert.ok(
      draft.bodyText.includes("🥉 Giải Ba: Nguyễn Hoàng Nhật Vũ."),
      `[S14S-02] Contaminated Nhật Vũ title must be omitted cleanly:\n${draft.bodyText}`
    );
    const vuLine = draft.bodyText.split("\n").find((l) => l.includes("Nguyễn Hoàng Nhật Vũ")) || "";
    assert.ok(
      !vuLine.toLowerCase().includes("plants") && !vuLine.includes("Lê Thế Khải"),
      `[S14S-02] Nhật Vũ line must NEVER contain Khải's game/name: ${vuLine}`
    );

    // 4. Bullet list for completed students — no junk `6767`, no duplicate names
    assert.ok(draft.bodyText.includes("👏 Tuyên dương các học viên đã hoàn thành dự án cuối khóa:"));
    assert.ok(draft.bodyText.includes('- Võ Hải Nhật Khang — Đề tài "Game Lost Realm"'));
    assert.ok(draft.bodyText.includes("- Hoàng Huy Thuận\n") || draft.bodyText.endsWith("- Hoàng Huy Thuận"));
    assert.ok(!draft.bodyText.includes("6767") && !draft.bodyText.includes("cuối khóa thuận"));
    assert.ok(draft.bodyText.includes('- Bùi Đăng Khoa — Đề tài "Game Khám Phá Mê Cung 2D"'));
    assert.ok(draft.bodyText.includes('- Đỗ Tấn Phát — Đề tài "Platformer Run"'));

    // Every student's full name must appear at most once in the entire Summary
    for (const st of gi34Seed) {
      const occurrences = draft.bodyText.split(st.name).length - 1;
      assert.equal(
        occurrences,
        1,
        `[S14S-02] Student name '${st.name}' must appear exactly once (no duplicate), got ${occurrences}`
      );
    }

    // HTML compilation & UI fallback consistency
    const compiledHtml = compileSession14SummaryHtml(draft.title, draft.bodyText);
    assert.ok(compiledHtml.includes("<p><strong>🥇 Giải Nhất:</strong>"));
    assert.ok(compiledHtml.includes("<p><strong>👏 Tuyên dương các học viên đã hoàn thành dự án cuối khóa:</strong></p>"));
    assert.ok(compiledHtml.includes("<p>- Hoàng Huy Thuận</p>"));

    const clientFallback = buildDefaultSession14ClassSummaryText(
      classId,
      gi34Seed.map((st, idx) => ({
        studentId: st.id,
        fullName: st.name,
        demoTotalScore: st.raw,
        demoRawScore3dp: st.raw,
        awardLabel: idx === 0 ? "Giải Nhất" : idx === 1 ? "Giải Nhì" : idx === 2 ? "Giải Ba" : "",
      })) as any
    );
    assert.ok(
      !/\/\s*5(?:\.0)?\b/.test(clientFallback) &&
        clientFallback.includes("🥇 Giải Nhất: Phạm Phú Quang.") &&
        clientFallback.includes("- Võ Hải Nhật Khang"),
      `[S14S-02] Client fallback summary must also hide scores & use bullets, got:\n${clientFallback}`
    );
    const uiHtml = plainTextSummaryToHtml(fullText);
    assert.ok(
      uiHtml.includes("<p><strong>KẾT QUẢ VINH DANH TỪ BAN GIÁM KHẢO:</strong></p>") &&
        uiHtml.includes("<p><strong>👏 Tuyên dương các học viên đã hoàn thành dự án cuối khóa:</strong></p>"),
      `[S14S-02] plainTextSummaryToHtml must bold KẾT QUẢ & Tuyên dương headings:\n${uiHtml}`
    );
    console.log("  [PASS] S14S-02: Score-free Summary, official course label, clean titles, and bullet layout verified.");

    // =========================================================================
    // [S14S-03] Student Portal E2E Cross-Student Bleed Guard + Backend + Scan Self-Heal
    // =========================================================================
    const portalClassId = "VT-C4K-GI99";
    const portalFolder = path.join(tempSpckRoot, "GI99");
    fs.mkdirSync(portalFolder, { recursive: true });
    db.prepare(
      `INSERT OR REPLACE INTO classes_sessions (classId, sessionId, sessionNumber, className)
       VALUES (?, ?, 13, ?)`
    ).run(portalClassId, `${portalClassId}_SESS_13`, portalClassId);
    const pStudents = [
      { id: "P_KHAI", name: "Lê Thế Khải" },
      { id: "P_VU", name: "Nguyễn Hoàng Nhật Vũ" },
      { id: "P_PHAT", name: "Đỗ Tấn Phát" },
    ];
    for (const ps of pStudents) {
      db.prepare(
        `INSERT OR REPLACE INTO students (studentId, classId, fullName, isActive) VALUES (?, ?, ?, 1)`
      ).run(ps.id, portalClassId, ps.name);
    }

    // Seed prior submission for Lê Thế Khải (simulating Buổi 12 title in DB)
    const khaiDir = path.join(portalFolder, "Lê Thế Khải");
    fs.mkdirSync(khaiDir, { recursive: true });
    fs.writeFileSync(path.join(khaiDir, "links.txt"), "Tiêu đề: plants vs zombie demo - Lê Thế Khải\n", "utf8");
    spckUploadRepo.upsert({
      classId: portalClassId,
      studentId: "P_KHAI",
      localFolderPath: khaiDir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "plants vs zombie demo - Lê Thế Khải",
      baseProjectTitle: "plants vs zombie demo - Lê Thế Khải",
      thumbnailPath: "",
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "",
      contentHash: "",
      status: "DRAFT",
      verifiedAt: null,
      errorMessage: null,
    });

    const portalStatus = await studentPortalManager.startPortal({
      classId: portalClassId,
      folderPath: portalFolder,
      autoUploadDrive: false,
      sessionNumber: 13,
    });

    // Verify inline JS parses cleanly with vm.Script
    const portalHtml = await (await fetch(portalStatus.localUrl, { cache: "no-store" })).text();
    const scriptMatches = Array.from(portalHtml.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi));
    assert.equal(scriptMatches.length, 1);
    assert.doesNotThrow(() => new vm.Script(scriptMatches[0][1], { filename: "portal-v3918.js" }));

    // Verify /status strips own name from Khải's prefilled title
    const statusJson = (await (await fetch(`${portalStatus.localUrl}/status`, { cache: "no-store" })).json()) as any;
    const khaiStatus = statusJson.students.find((s: any) => s.studentId === "P_KHAI");
    assert.equal(
      khaiStatus.projectTitle,
      "plants vs zombie demo",
      `[S14S-03] /status should strip own trailing name, got: ${khaiStatus.projectTitle}`
    );

    // Real Headless Chromium E2E: select Khải -> switch to Vũ -> inputs MUST clear!
    const sampleYyz = path.join(tempFixtures, "CASE_017_The_Last_Memory.yyz");
    {
      const z = new AdmZip();
      z.addFile("CASE_017_The_Last_Memory.yyp", Buffer.from('{"name":"Case 017 The Last Memory"}', "utf8"));
      fs.writeFileSync(sampleYyz, z.toBuffer());
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message || String(e)));
    page.on("dialog", async (d) => d.accept());

    await page.goto(portalStatus.localUrl, { waitUntil: "networkidle" });
    await page.selectOption("#studentSelect", "P_KHAI");
    assert.equal(await page.inputValue("#projectTitle"), "plants vs zombie demo");
    await page.fill("#youtubeUrl", "https://youtu.be/dQw4w9WgXcQ");
    await page.fill("#presentationUrl", "https://canva.link/khai-slide");

    // Switch dropdown to Nguyễn Hoàng Nhật Vũ -> ALL 3 inputs MUST clear immediately!
    await page.selectOption("#studentSelect", "P_VU");
    assert.equal(
      await page.inputValue("#projectTitle"),
      "",
      "[S14S-03] Switching to another student MUST clear previous student's projectTitle!"
    );
    assert.equal(
      await page.inputValue("#youtubeUrl"),
      "",
      "[S14S-03] Switching to another student MUST clear previous student's youtubeUrl!"
    );
    assert.equal(
      await page.inputValue("#presentationUrl"),
      "",
      "[S14S-03] Switching to another student MUST clear previous student's presentationUrl!"
    );

    // Submit Vũ's real game
    await page.fill("#projectTitle", "Case 017: The Last Memory");
    await page.setInputFiles("#filesInput", sampleYyz);
    await page.click("#submitBtn");
    await page.waitForSelector("#statusBox.status-box.success", { timeout: 10000 });
    const vuLinksTxt = fs.readFileSync(path.join(portalFolder, "Nguyễn Hoàng Nhật Vũ", "links.txt"), "utf8");
    assert.ok(
      vuLinksTxt.includes("Tiêu đề: Case 017: The Last Memory - Nguyễn Hoàng Nhật Vũ") &&
        !vuLinksTxt.includes("Lê Thế Khải"),
      `[S14S-03] Vũ's links.txt must store clean own title, got: ${vuLinksTxt}`
    );

    // Switch back to Khải -> prefill Khải's title; then switch to Phát -> clears again!
    await page.selectOption("#studentSelect", "P_KHAI");
    assert.equal(await page.inputValue("#projectTitle"), "plants vs zombie demo");
    await page.selectOption("#studentSelect", "P_PHAT");
    assert.equal(await page.inputValue("#projectTitle"), "");
    assert.equal(pageErrors.length, 0, `[S14S-03] Expected 0 pageerror, got: ${pageErrors.join("; ")}`);
    await context.close();

    // Backend adversarial POST: submit Khải's title directly under Đỗ Tấn Phát
    const phatYyz = path.join(tempFixtures, "Platformer_Run.yyz");
    {
      const z = new AdmZip();
      z.addFile("Platformer_Run.yyp", Buffer.from('{"name":"Platformer Run"}', "utf8"));
      fs.writeFileSync(phatYyz, z.toBuffer());
    }
    const advRes = await fetch(`${portalStatus.localUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        studentId: "P_PHAT",
        projectTitle: "plants vs zombie demo - Lê Thế Khải",
        files: [
          {
            relativePath: "Platformer_Run.yyz",
            base64Data: fs.readFileSync(phatYyz).toString("base64"),
          },
        ],
      }),
    });
    assert.equal(advRes.status, 200);
    const advJson = (await advRes.json()) as any;
    assert.equal(advJson.success, true);
    assert.ok(
      !String(advJson.submission?.projectTitle || "").includes("Lê Thế Khải"),
      `[S14S-03] Backend upload MUST reject foreign classmate name, got: ${advJson.submission?.projectTitle}`
    );
    const phatLinksPath = path.join(portalFolder, "Đỗ Tấn Phát", "links.txt");
    if (fs.existsSync(phatLinksPath)) {
      assert.ok(!fs.readFileSync(phatLinksPath, "utf8").includes("Lê Thế Khải"));
    }

    await studentPortalManager.stopPortal();

    // Scan API self-healing: legacy folder with contaminated links.txt + real .yyz
    const healClassId = "VT-C4K-GI88";
    const healDir = path.join(tempSpckRoot, "GI88");
    const healVuDir = path.join(healDir, "Nguyễn Hoàng Nhật Vũ");
    fs.mkdirSync(healVuDir, { recursive: true });
    fs.writeFileSync(
      path.join(healVuDir, "links.txt"),
      "Tiêu đề: plants vs zombie demo - Lê Thế Khải - Nguyễn Hoàng Nhật Vũ\n",
      "utf8"
    );
    fs.copyFileSync(sampleYyz, path.join(healVuDir, "CASE_017_The_Last_Memory.yyz"));
    db.prepare(
      `INSERT OR REPLACE INTO classes_sessions (classId, sessionId, sessionNumber, className)
       VALUES (?, ?, 14, ?)`
    ).run(healClassId, `${healClassId}_SESS_14`, healClassId);
    db.prepare(`INSERT OR REPLACE INTO students (studentId, classId, fullName, isActive) VALUES ('H_KHAI', ?, 'Lê Thế Khải', 1)`).run(healClassId);
    db.prepare(`INSERT OR REPLACE INTO students (studentId, classId, fullName, isActive) VALUES ('H_VU', ?, 'Nguyễn Hoàng Nhật Vũ', 1)`).run(healClassId);

    const scanReq = new Request("http://127.0.0.1:3000/api/spck/scan", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        host: "127.0.0.1:3000",
        origin: "http://127.0.0.1:3000",
      },
      body: JSON.stringify({
        classId: healClassId,
        folderPath: healDir,
        sessionNumber: 14,
      }),
    });
    const scanRes = await scanPost(scanReq);
    assert.equal(scanRes.status, 200);
    const healedVu = spckUploadRepo.findOne(healClassId, "H_VU");
    assert.ok(healedVu, "[S14S-03] Scan must persist H_VU record");
    const healedVuTitle = String(healedVu?.projectTitle || "");
    assert.ok(
      !healedVuTitle.includes("Lê Thế Khải") &&
        /case\s*017/i.test(healedVuTitle),
      `[S14S-03] Scan must self-heal contaminated links.txt from .yyz, got: ${healedVuTitle}`
    );
    console.log("  [PASS] S14S-03: Chromium E2E portal switch-clear, backend guard, and scan self-healing verified.");

    // =========================================================================
    // [S14S-04] Session 14 Personal Letter Vietnamese Typo Sanitizer
    // =========================================================================
    assert.equal(
      normalizeSession14VietnameseTypos("Đối đối với dự án cuối khóa, em đã hoàn thành xuất sắc."),
      "Đối với dự án cuối khóa, em đã hoàn thành xuất sắc."
    );
    assert.equal(
      normalizeSession14VietnameseTypos("Đối Đối với dự án cuối khóa, em đã hoàn thành."),
      "Đối với dự án cuối khóa, em đã hoàn thành."
    );
    // Real NFD decomposed string observed in VT-C4K-GI34 DB
    const nfdBroken = "Đối du\u031b\u0323 a\u0301n cuo\u0302\u0301i khoa\u0301, giáo viên ghi nhận em Nhật Vũ.";
    assert.equal(
      normalizeSession14VietnameseTypos(nfdBroken),
      "Đối với dự án cuối khoá, giáo viên ghi nhận em Nhật Vũ."
    );
    assert.equal(
      normalizeSession14VietnameseTypos("Đối diện thử thách và đối chiếu dự án rất cẩn thận."),
      "Đối diện thử thách và đối chiếu dự án rất cẩn thận."
    );
    // [P3-01] Vietnamese compound words ending in "đối" must NEVER be rewritten!
    for (const compound of [
      "Học viên không phản đối dự án này.",
      "Em cần cân đối dự án hợp lý hơn.",
      "Tương đối sản phẩm đã hoàn chỉnh.",
      "Tuyệt đối sản phẩm không bị lỗi.",
    ]) {
      assert.equal(
        normalizeSession14VietnameseTypos(compound),
        compound,
        `[P3-01] Compound phrase must remain untouched: ${compound}`
      );
    }
    assert.equal(
      normalizeSession14VietnameseTypos("Học tốt. Đối sản phẩm cuối khóa, em làm chỉn chu; đối dự án nhóm cũng rất ổn."),
      "Học tốt. Đối với sản phẩm cuối khóa, em làm chỉn chu; đối với dự án nhóm cũng rất ổn."
    );

    const assembled = assembleLearnedFromMindxLetter({
      fullName: "Nguyễn Hoàng Nhật Vũ",
      callName: "Nhật Vũ",
      knowledgeParagraph1: "Đoạn 1 tốt.",
      knowledgeParagraph2: "Đoạn 2 tốt.",
      knowledgeParagraph3: "Đối đối với dự án cuối khóa, Nhật Vũ làm rất tốt.",
      demoTotalScore: 3.89,
      competencyTotalScore: 3.11,
      softSkillsParagraph1: "Hợp tác tốt.",
      softSkillsParagraph2: "Thuyết trình tự tin.",
      personalParagraph1: "Tiến bộ rõ rệt.",
      personalParagraph2: "Tiếp tục phát huy.",
    });
    assert.ok(
      assembled.includes("Đối với dự án cuối khóa, Nhật Vũ làm rất tốt.") &&
        !assembled.includes("Đối đối với"),
      `[S14S-04] assembleLearnedFromMindxLetter must sanitize duplicate typo:\n${assembled}`
    );
    console.log("  [PASS] S14S-04: Vietnamese typo, NFD, and compound-word guard verified.");

    // =========================================================================
    // [S14S-05] Round-1 Audit Regressions (P1-01, P2-01, P2-02, P3-02)
    // =========================================================================
    // [P3-02] Bullet line containing ':' after keyword must NOT be bolded
    const bulletWithColon = '- Trần Minh Khôi — Đề tài "Hành trình Vinh danh: Phần 2"';
    const bulletHtml = plainTextSummaryToHtml(bulletWithColon);
    assert.ok(
      !bulletHtml.includes("<strong>") &&
        bulletHtml === '<p>- Trần Minh Khôi — Đề tài &quot;Hành trình Vinh danh: Phần 2&quot;</p>',
      `[P3-02] Bullet line with colon must never be partially bolded, got: ${bulletHtml}`
    );

    // [P1-01] + [P2-02] Existing unverified Session 14 drafts heal on scan & upload;
    // APPROVED rows stay intact (Rule 4); buildClassSession14SummaryDraft falls back from contaminated s14 to clean shared;
    // scan double-foreign fallback (both links.txt AND .yyz have peer name) falls back to SPCK <Own Name>.
    const p1ClassId = "VT-C4K-GI77";
    const p1Root = path.join(tempSpckRoot, "GI77");
    const p1VuDir = path.join(p1Root, "Nguyễn Hoàng Nhật Vũ");
    const p1ThuanDir = path.join(p1Root, "Hoàng Huy Thuận");
    const p1PhatDir = path.join(p1Root, "Đỗ Tấn Phát");
    fs.mkdirSync(p1VuDir, { recursive: true });
    fs.mkdirSync(p1ThuanDir, { recursive: true });
    fs.mkdirSync(p1PhatDir, { recursive: true });

    fs.writeFileSync(
      path.join(p1VuDir, "links.txt"),
      "Tiêu đề: plants vs zombie demo - Lê Thế Khải - Nguyễn Hoàng Nhật Vũ\n",
      "utf8"
    );
    fs.copyFileSync(sampleYyz, path.join(p1VuDir, "CASE_017_The_Last_Memory.yyz"));

    const spaceYyz = path.join(tempFixtures, "Space_Defense.yyz");
    {
      const z = new AdmZip();
      z.addFile("Space_Defense.yyp", Buffer.from('{"name":"Space Defense"}', "utf8"));
      fs.writeFileSync(spaceYyz, z.toBuffer());
    }
    fs.copyFileSync(spaceYyz, path.join(p1ThuanDir, "Space_Defense.yyz"));

    // Both links.txt AND .yyz contain peer name for Phát -> must fall back to SPCK Đỗ Tấn Phát
    const foreignYyz = path.join(tempFixtures, "Le_The_Khai_Game.yyz");
    {
      const z = new AdmZip();
      z.addFile("Le_The_Khai_Game.yyp", Buffer.from('{"name":"Le The Khai Game"}', "utf8"));
      fs.writeFileSync(foreignYyz, z.toBuffer());
    }
    fs.writeFileSync(
      path.join(p1PhatDir, "links.txt"),
      "Tiêu đề: plants vs zombie demo - Lê Thế Khải\n",
      "utf8"
    );
    fs.copyFileSync(foreignYyz, path.join(p1PhatDir, "Le_The_Khai_Game.yyz"));

    db.prepare(
      `INSERT OR REPLACE INTO classes_sessions (classId, sessionId, sessionNumber, className)
       VALUES (?, ?, 14, ?)`
    ).run(p1ClassId, `${p1ClassId}_SESS_14`, p1ClassId);
    for (const s of [
      { id: "U_KHAI", name: "Lê Thế Khải" },
      { id: "U_VU", name: "Nguyễn Hoàng Nhật Vũ" },
      { id: "U_THUAN", name: "Hoàng Huy Thuận" },
      { id: "U_PHAT", name: "Đỗ Tấn Phát" },
    ]) {
      db.prepare(`INSERT OR REPLACE INTO students (studentId, classId, fullName, isActive) VALUES (?, ?, ?, 1)`).run(
        s.id,
        p1ClassId,
        s.name
      );
    }

    // Seed unverified Session 14 drafts with contaminated/junk titles + APPROVED Session 13 row
    spckSessionRepo.saveSessionDraft({
      classId: p1ClassId,
      studentId: "U_VU",
      sessionNumber: 14,
      projectTitle: "plants vs zombie demo - Lê Thế Khải - Nguyễn Hoàng Nhật Vũ",
      updateSharedPool: false,
    });
    spckSessionRepo.saveSessionDraft({
      classId: p1ClassId,
      studentId: "U_VU",
      sessionNumber: 13,
      projectTitle: "plants vs zombie demo - Lê Thế Khải - Nguyễn Hoàng Nhật Vũ",
      updateSharedPool: false,
    });
    db.prepare(
      `UPDATE spck_session_submissions SET draftStatus = 'APPROVED', approvedContentHash = 'locked_hash'
       WHERE classId = ? AND studentId = 'U_VU' AND sessionNumber = 13`
    ).run(p1ClassId);
    spckSessionRepo.saveSessionDraft({
      classId: p1ClassId,
      studentId: "U_THUAN",
      sessionNumber: 14,
      projectTitle: "cuối khóa thuận GML 6767 - Hoàng Huy Thuận",
      updateSharedPool: false,
    });

    const p1ScanReq = new Request("http://127.0.0.1:3000/api/spck/scan", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        host: "127.0.0.1:3000",
        origin: "http://127.0.0.1:3000",
      },
      body: JSON.stringify({
        classId: p1ClassId,
        folderPath: p1Root,
        sessionNumber: 14,
        syncActiveSession: true,
      }),
    });
    const p1ScanRes = await scanPost(p1ScanReq);
    assert.equal(p1ScanRes.status, 200);

    const vuS14AfterScan = spckSessionRepo.findOne(p1ClassId, "U_VU", 14);
    const vuS13AfterScan = spckSessionRepo.findOne(p1ClassId, "U_VU", 13);
    const thuanS14AfterScan = spckSessionRepo.findOne(p1ClassId, "U_THUAN", 14);
    const phatSharedAfterScan = spckUploadRepo.findOne(p1ClassId, "U_PHAT");

    assert.ok(
      /case\s*017/i.test(String(vuS14AfterScan?.projectTitle || "")) &&
        !String(vuS14AfterScan?.projectTitle || "").includes("Lê Thế Khải"),
      `[P1-01] Unverified S14 draft for Vũ must heal on scan, got: ${vuS14AfterScan?.projectTitle}`
    );
    assert.equal(
      vuS13AfterScan?.draftStatus,
      "APPROVED",
      "[P1-01] APPROVED S13 row must remain strictly untouched (Rule 4)"
    );
    assert.ok(
      /space\s*defense/i.test(String(thuanS14AfterScan?.projectTitle || "")) &&
        !String(thuanS14AfterScan?.projectTitle || "").includes("6767"),
      `[P1-01] Unverified S14 junk draft for Thuận must heal on scan, got: ${thuanS14AfterScan?.projectTitle}`
    );
    assert.ok(
      !String(phatSharedAfterScan?.projectTitle || "").toLowerCase().includes("le the khai") &&
        String(phatSharedAfterScan?.projectTitle || "").includes("SPCK Đỗ Tấn Phát"),
      `[P2-02] Double-foreign fallback must safely default to SPCK <Own Name>, got: ${phatSharedAfterScan?.projectTitle}`
    );

    // [P1-01] Summary fallback when VERIFIED s14 has contaminated title while shared has clean healed title
    db.prepare(
      `UPDATE spck_session_submissions
       SET projectTitle = 'plants vs zombie demo - Lê Thế Khải - Nguyễn Hoàng Nhật Vũ', draftStatus = 'VERIFIED'
       WHERE classId = ? AND studentId = 'U_VU' AND sessionNumber = 14`
    ).run(p1ClassId);
    session14EvalRepo.saveDraft({
      classId: p1ClassId,
      studentId: "U_VU",
      demoRawTotalScore: 4.25,
      demoScores: { algorithm: 1.5, creativity: 0.75, communication: 0.5, problemSolving: 0.5, computerSkills: 1.0 },
    });
    session14EvalRepo.saveDraft({
      classId: p1ClassId,
      studentId: "U_THUAN",
      demoRawTotalScore: 3.75,
      demoScores: { algorithm: 1.25, creativity: 0.75, communication: 0.5, problemSolving: 0.5, computerSkills: 0.75 },
    });
    const p1Summary = buildClassSession14SummaryDraft(p1ClassId);
    assert.ok(
      p1Summary.bodyText.includes('🥇 Giải Nhất: Nguyễn Hoàng Nhật Vũ — Đề tài "CASE 017 The Last Memory".') &&
        p1Summary.bodyText.includes('🥈 Giải Nhì: Hoàng Huy Thuận — Đề tài "Space Defense".'),
      `[P1-01] Summary must fall back cleanly to shared healed title when s14 title is contaminated:\n${p1Summary.bodyText}`
    );

    // [P2-01] & [P2-02] Portal stale links.txt guard + in-flight upload studentSelect lock
    const p2ClassId = "VT-C4K-GI76";
    const p2Root = path.join(tempSpckRoot, "GI76");
    fs.mkdirSync(p2Root, { recursive: true });
    db.prepare(
      `INSERT OR REPLACE INTO classes_sessions (classId, sessionId, sessionNumber, className)
       VALUES (?, ?, 14, ?)`
    ).run(p2ClassId, `${p2ClassId}_SESS_14`, p2ClassId);
    db.prepare(`INSERT OR REPLACE INTO students (studentId, classId, fullName, isActive) VALUES ('R_KHAI', ?, 'Lê Thế Khải', 1)`).run(p2ClassId);
    db.prepare(`INSERT OR REPLACE INTO students (studentId, classId, fullName, isActive) VALUES ('R_PHAT', ?, 'Đỗ Tấn Phát', 1)`).run(p2ClassId);

    // Seed stale contaminated S14 draft for Phát before portal upload
    spckSessionRepo.saveSessionDraft({
      classId: p2ClassId,
      studentId: "R_PHAT",
      sessionNumber: 14,
      projectTitle: "plants vs zombie demo - Lê Thế Khải - Đỗ Tấn Phát",
      updateSharedPool: false,
    });
    const p2Portal = await studentPortalManager.startPortal({
      classId: p2ClassId,
      folderPath: p2Root,
      autoUploadDrive: false,
      sessionNumber: 14,
    });

    // [P2-02] Upload folder containing BOTH stale contaminated links.txt AND clean Platformer_Run.yyz with blank projectTitle
    const staleLinksUpload = await fetch(`${p2Portal.localUrl}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        studentId: "R_PHAT",
        projectTitle: "",
        files: [
          {
            relativePath: "links.txt",
            base64Data: Buffer.from("Tiêu đề: plants vs zombie demo - Lê Thế Khải\n", "utf8").toString("base64"),
          },
          {
            relativePath: "Platformer_Run.yyz",
            base64Data: fs.readFileSync(phatYyz).toString("base64"),
          },
        ],
      }),
    });
    assert.equal(staleLinksUpload.status, 200);
    const staleLinksJson = (await staleLinksUpload.json()) as any;
    const phatUploadDb = spckUploadRepo.findOne(p2ClassId, "R_PHAT");
    const phatS14Db = spckSessionRepo.findOne(p2ClassId, "R_PHAT", 14);
    assert.ok(
      !String(staleLinksJson.submission?.projectTitle || "").includes("Lê Thế Khải") &&
        !String(phatUploadDb?.projectTitle || "").includes("Lê Thế Khải") &&
        !String(phatS14Db?.projectTitle || "").includes("Lê Thế Khải") &&
        /platformer\s*run/i.test(String(phatS14Db?.projectTitle || "")),
      `[P2-02/P1-01] Stale links.txt upload must heal spck_uploads, response & unverified S14 draft (got sub='${staleLinksJson.submission?.projectTitle}', db='${phatUploadDb?.projectTitle}', s14='${phatS14Db?.projectTitle}')`
    );

    // [P2-01] Real Chromium: verify #studentSelect is disabled while upload is in flight (cannot race-switch students)
    const p2Ctx = await browser.newContext();
    const p2Page = await p2Ctx.newPage();
    p2Page.on("dialog", async (d) => d.accept());
    let disabledDuringUpload = false;
    await p2Page.route("**/upload", async (route) => {
      disabledDuringUpload = await p2Page.isDisabled("#studentSelect");
      await new Promise((r) => setTimeout(r, 250));
      await route.continue();
    });
    await p2Page.goto(p2Portal.localUrl, { waitUntil: "networkidle" });
    await p2Page.selectOption("#studentSelect", "R_KHAI");
    await p2Page.fill("#projectTitle", "Plants vs Zombie");
    await p2Page.setInputFiles("#filesInput", sampleYyz);
    await p2Page.click("#submitBtn");
    await p2Page.waitForSelector("#statusBox.status-box.success", { timeout: 10000 });
    assert.equal(
      disabledDuringUpload,
      true,
      "[P2-01] #studentSelect MUST be disabled while POST /upload is in flight!"
    );
    assert.equal(
      await p2Page.isDisabled("#studentSelect"),
      false,
      "[P2-01] #studentSelect MUST re-enable after upload completes!"
    );
    await p2Ctx.close();
    await studentPortalManager.stopPortal();
    console.log("  [PASS] S14S-05: All Round-1 audit regressions (P1-01, P2-01, P2-02, P3-01, P3-02) verified.");

    console.log("=== ALL [S14S-01..05] TESTS PASSED ===");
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
  console.error("TEST FAILED:", err);
  process.exit(1);
});
