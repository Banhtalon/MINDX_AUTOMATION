/**
 * MINDX AUTOMATION BOT — ISOLATED VERIFICATION SUITE v3.9.16
 * Demo Day Judge Code Viewer & Pre-Showdown Quick Refresh / Student Portal
 *
 * 100% isolated inside `os.tmpdir()` (zero mutations to real `data/`, student folders, or `next-env.d.ts`):
 *  - [CR-01] `demo-code-inspector`: GameMaker `.yyz` GML extraction (Zip Slip / empty event / SHA-256 intact),
 *            Python/CS 2-layer secret guard (`.env`, `credentials.json`, `firebase-adminsdk*`, API key redaction),
 *            Web `.zip` code inspection, Scratch `/editor` & TurboWarp Editor, Robotics `.iqblocks` manifest.
 *  - [CR-02] Safe external openers (`OPEN_CODE_VSCODE`, `OPEN_STUDENT_FOLDER`, traversal/non-local guards)
 *            & `QUICK_REFRESH_STUDENT` (zip re-stage on file change, Python syntax/import refresh, Stop Bot 409).
 *  - [CR-03] Live Next.js (`:3098 --webpack`) Playwright E2E (Light & Dark, WCAG AA >= 4.5:1, 0px overflow):
 *            Stage `</> Xem code` button + `C` shortcut -> `DemoCodeViewerModal` (file switch, A+/A-, secret banner,
 *            external tool buttons, Esc close); Prep `📡 Thu bài nhanh` portal toggle + QR box + `🔄 Cập nhật` button.
 */

import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { chromium, type Page } from "playwright";

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function killProcessTree(pid: number | undefined) {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore" });
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch {
    // ignore
  }
}

async function waitForHttpReady(url: string, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // waiting
    }
    await sleep(350);
  }
  throw new Error(`Hết thời gian chờ máy chủ thử nghiệm tại ${url}`);
}

async function waitForReactHydrated(page: Page, timeoutMs = 25_000) {
  await page.waitForFunction(
    () => {
      const nodes = Array.from(document.querySelectorAll("button, a, select, input"));
      return nodes.some((el) =>
        Object.keys(el).some(
          (k) => k.startsWith("__reactProps$") || k.startsWith("__reactFiber$")
        )
      );
    },
    undefined,
    { timeout: timeoutMs }
  );
}

async function assertNoOverflow(page: Page, label: string) {
  const overflow = await page.evaluate(() => {
    const doc = document.documentElement;
    return {
      scrollWidth: doc.scrollWidth,
      innerWidth: window.innerWidth,
    };
  });
  assert.ok(
    overflow.scrollWidth <= overflow.innerWidth + 1,
    `[CR-03] Tràn ngang trên ${label}: scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`
  );
}

async function assertWcagContrast(page: Page, themeLabel: string, scopeSelector?: string) {
  const bad = await page.evaluate((scope) => {
    const parseColor = (raw: string): { r: number; g: number; b: number; a: number } | null => {
      const m = raw.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
      if (!m) return null;
      return {
        r: Number(m[1]),
        g: Number(m[2]),
        b: Number(m[3]),
        a: m[4] !== undefined ? Number(m[4]) : 1,
      };
    };
    const over = (fg: { r: number; g: number; b: number; a: number }, bg: { r: number; g: number; b: number; a: number }) => ({
      r: fg.r * fg.a + bg.r * (1 - fg.a),
      g: fg.g * fg.a + bg.g * (1 - fg.a),
      b: fg.b * fg.a + bg.b * (1 - fg.a),
      a: 1,
    });
    const bgOf = (el: Element): { r: number; g: number; b: number; a: number } => {
      let cur: Element | null = el;
      const layers: Array<{ r: number; g: number; b: number; a: number }> = [];
      while (cur) {
        const c = parseColor(getComputedStyle(cur).backgroundColor);
        if (c && c.a > 0) {
          layers.push(c);
          if (c.a >= 0.999) break;
        }
        cur = cur.parentElement;
      }
      let base = { r: 255, g: 255, b: 255, a: 1 };
      for (let i = layers.length - 1; i >= 0; i--) {
        base = over(layers[i], base);
      }
      return base;
    };
    const lum = (c: { r: number; g: number; b: number }) => {
      const toLin = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * toLin(c.r) + 0.7152 * toLin(c.g) + 0.0722 * toLin(c.b);
    };

    const root = scope ? document.querySelector(scope) : document;
    if (!root) return [`Missing scope ${scope}`];
    const targets = Array.from(
      root.querySelectorAll(
        "[data-testid], .dd-code-tok-keyword, .dd-code-tok-string, .dd-code-tok-comment, .dd-code-tok-number, .dd-code-gutter"
      )
    );
    const failures: string[] = [];
    for (const el of targets) {
      if (
        el.tagName === "IMG" ||
        el.tagName === "INPUT" ||
        el.tagName === "CANVAS" ||
        el.tagName === "SVG" ||
        el.tagName === "DETAILS" ||
        el.tagName === "SELECT"
      ) {
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.display === "none") continue;
      const txt = (el.textContent || "").trim();
      if (!txt) continue;

      const fgRaw = parseColor(cs.color);
      if (!fgRaw) continue;
      const bg = bgOf(el);
      const fg = fgRaw.a < 1 ? over(fgRaw, bg) : fgRaw;
      const l1 = lum(fg);
      const l2 = lum(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      if (ratio < 4.5) {
        failures.push(
          `${el.getAttribute("data-testid") || el.className} ("${txt.slice(0, 24)}"): ${ratio.toFixed(2)}`
        );
      }
    }
    return failures;
  }, scopeSelector || null);

  assert.deepEqual(bad, [], `[CR-03] WCAG AA >= 4.5 (${themeLabel}): ${bad.join("; ")}`);
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-cr-v3916-"));
  const tmpConfigDir = path.join(tmpRoot, "config");
  const tmpDbPath = path.join(tmpRoot, "test_cr_v3916.db");
  const tmpRunningClassesPath = path.join(tmpRoot, "running_classes.json");
  const spckBaseDir = path.join(tmpRoot, "MINDX_SPCK_FINAL");

  fs.mkdirSync(tmpConfigDir, { recursive: true });
  fs.mkdirSync(spckBaseDir, { recursive: true });

  const realConfigDir = path.join(process.cwd(), "data", "config");
  for (const cfgFile of [
    "courses_syllabus.json",
    "quick_tags.json",
    "default-spck-thumbnail.png",
  ]) {
    const srcPath = path.join(realConfigDir, cfgFile);
    if (fs.existsSync(srcPath)) {
      fs.copyFileSync(srcPath, path.join(tmpConfigDir, cfgFile));
    }
  }

  // Isolate BEFORE importing server/DB modules
  process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
  process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
  process.env.MINDX_DB_PATH = tmpDbPath;
  process.env.MINDX_CONFIG_DIR = tmpConfigDir;
  process.env.MINDX_RUNNING_CLASSES_PATH = tmpRunningClassesPath;
  process.env.MINDX_DEMO_LAUNCH_DRY_RUN = "1";
  process.env.MINDX_DEMO_ALLOW_PYTHON_IN_DRY_RUN = "1";
  process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";

  const {
    classSessionRepo,
    closeDb,
    demoDayRepo,
    spckUploadRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const { saveRunningClasses } = await import("../src/lib/db/json-config");
  const { inspectStudentProjectCode, sanitizeCodeForProjector } = await import(
    "../src/lib/demo-day/demo-code-inspector"
  );
  const { resolveStudentDemoLaunchTargets } = await import(
    "../src/lib/demo-day/demo-day-inspector"
  );
  const {
    clearDryRunLaunchLog,
    getDryRunLaunchLog,
    stopActiveDemoProcesses,
  } = await import("../src/lib/demo-day/demo-day-launcher");
  const { closeDemoWebPreviewServer } = await import(
    "../src/lib/demo-day/demo-web-preview-server"
  );
  const { POST: launchPOST } = await import("../src/app/api/demo-day/launch/route");
  const { POST: preflightPOST } = await import("../src/app/api/demo-day/preflight/route");

  let nextServer: ChildProcess | null = null;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  const serverLogs: string[] = [];
  const nextEnvPath = path.join(process.cwd(), "next-env.d.ts");
  const origNextEnvDts = fs.existsSync(nextEnvPath) ? fs.readFileSync(nextEnvPath) : null;
  const testPort = 3098;
  const runUid = `${process.pid}-${Date.now()}`;
  const e2eDistRel = `.next/e2e-cr3916-${runUid}`;
  const e2eDistAbs = path.join(process.cwd(), e2eDistRel);
  const e2eTsconfigRel = `.next/e2e-tsconfig-cr3916-${runUid}.json`;
  const e2eTsconfigAbs = path.join(process.cwd(), e2eTsconfigRel);
  let createdE2eDist = false;
  let createdE2eTsconfig = false;

  const localHeaders = {
    "Content-Type": "application/json",
    Origin: "http://127.0.0.1:3000",
    Host: "127.0.0.1:3000",
  };

  try {
    console.log("🚀 BẮT ĐẦU KIỂM THỬ v3.9.16 (Code Viewer & Quick Refresh):", tmpRoot);

    const gmClassId = "VT-C4K-GI98";
    const csClassId = "VT-CSI98";
    const webClassId = "VT-JSB98";
    const scClassId = "VT-C4K-SB98";
    const robClassId = "VT-ROB-SEMIA98";

    saveRunningClasses([
      { classCode: gmClassId, courseName: "GI - GameMaker Intensive", status: "Running" },
      { classCode: csClassId, courseName: "CSI - Computer Scientist Intensive", status: "Running" },
      { classCode: webClassId, courseName: "JSB - Web Developer Basic", status: "Running" },
      { classCode: scClassId, courseName: "SB - Scratch Basic", status: "Running" },
      { classCode: robClassId, courseName: "SemiA - Robotics Semi-Advanced", status: "Running" },
    ]);

    for (const cid of [gmClassId, csClassId, webClassId, scClassId, robClassId]) {
      classSessionRepo.upsert({
        classId: cid,
        className: cid,
        sessionId: `${cid}_SESS_14`,
        sessionNumber: 14,
      });
    }

    // -------------------------------------------------------------------------
    // Seed synthetic student projects across all 5 MindX tracks
    // -------------------------------------------------------------------------
    // 1. GameMaker `.yyz` with Scripts, Objects, empty DnD event, Zip Slip entry, and `.env`
    const gmStuDir = path.join(spckBaseDir, "GI98", "Võ Hải Nhật Khang");
    fs.mkdirSync(gmStuDir, { recursive: true });
    const yyzPath = path.join(gmStuDir, "lost_realm.yyz");
    const gmZip = new AdmZip();
    gmZip.addFile("LostRealm.yyp", Buffer.from('{"name":"LostRealm"}', "utf8"));
    gmZip.addFile(
      "scripts/player_movement/player_movement.gml",
      Buffer.from(
        'function move_player() {\n  var spd = 4;\n  x += (keyboard_check(ord("D")) - keyboard_check(ord("A"))) * spd;\n}\n',
        "utf8"
      )
    );
    gmZip.addFile(
      "objects/Obj_player/Step_0.gml",
      Buffer.from("move_player();\n// Update hero sprite\nif (vspeed == 0) image_speed = 1;\n", "utf8")
    );
    gmZip.addFile(
      "objects/Obj_empty/Draw_0.gml",
      Buffer.from("/// @DnDAction : Empty comment only\n   \n", "utf8")
    );
    gmZip.addFile("datafiles/.env", Buffer.from("SECRET_TOKEN=gm_secret_value_123456\n", "utf8"));
    gmZip.addFile("placeholder_slip.gml", Buffer.from("show_debug_message('evil');", "utf8"));
    const rawGmZipBuf = Buffer.from(gmZip.toBuffer());
    // Patch placeholder_slip.gml -> ../escape_gm.gml to verify Zip Slip skip
    const gmNeedle = Buffer.from("placeholder_slip.gml", "utf8");
    const gmRepl = Buffer.from("../escape_gm_001.gml", "utf8");
    let pos = 0;
    while ((pos = rawGmZipBuf.indexOf(gmNeedle, pos)) !== -1) {
      gmRepl.copy(rawGmZipBuf, pos);
      pos += gmRepl.length;
    }
    fs.writeFileSync(yyzPath, rawGmZipBuf);
    const yyzOrigSha = sha256File(yyzPath);

    studentRepo.upsert({
      studentId: "STU_GM_KHANG",
      classId: gmClassId,
      fullName: "Võ Hải Nhật Khang",
      isActive: 1,
    });
    spckUploadRepo.upsert({
      classId: gmClassId,
      studentId: "STU_GM_KHANG",
      localFolderPath: gmStuDir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Game Lost Realm - Võ Hải Nhật Khang",
      gxGamesGameId: "khang-demo-id-001",
      relatedLinksJson: JSON.stringify([
        {
          name: "Link Chơi Game GX.games (Võ Hải Nhật Khang)",
          url: "https://gx.games/games/khang-demo-id-001",
        },
        {
          name: "Slide Canva",
          url: "https://canva.link/khang-demo",
        },
      ]),
      status: "WAITING_APPROVAL",
    });

    // 2. Python / CS project with sensitive `.env`, `credentials.json`, `firebase-adminsdk.json` + hardcoded API keys
    const csStuDir = path.join(spckBaseDir, "CSI98", "Bùi Nguyễn Nhật Quân");
    fs.mkdirSync(path.join(csStuDir, "backend"), { recursive: true });
    fs.writeFileSync(
      path.join(csStuDir, "backend", "main.py"),
      [
        "import os",
        'GEMINI_API_KEY = "AIzaSyFAKE123456789012345678901234567"',
        'OPENAI_KEY = "sk-proj-fakeSecretKeyValue123456789012345"',
        'GITHUB_PAT = "ghp_fakeTokenValue12345678901234567890"',
        'PLACEHOLDER = "your_api_key_here"',
        "",
        "def run_chatbot(prompt: str) -> str:",
        '    return f"Xin chao: {prompt}"',
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(csStuDir, "ui_window.py"),
      "class UiWindow:\n    pass\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(csStuDir, "backend", ".env"),
      "GEMINI_API_KEY=AIzaSyENV_SECRET_DO_NOT_SHOW_9999999999\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(csStuDir, "credentials.json"),
      '{"client_secret":"super_secret_oauth_value_123456"}',
      "utf8"
    );
    fs.writeFileSync(
      path.join(csStuDir, "firebase-adminsdk-test.json"),
      '{"private_key":"-----BEGIN PRIVATE KEY-----\\nABC","client_email":"a@b.iam.gserviceaccount.com"}',
      "utf8"
    );

    studentRepo.upsert({
      studentId: "STU_CS_QUAN",
      classId: csClassId,
      fullName: "Bùi Nguyễn Nhật Quân",
      isActive: 1,
    });
    spckUploadRepo.upsert({
      classId: csClassId,
      studentId: "STU_CS_QUAN",
      localFolderPath: csStuDir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "AI Shop Assistant - Bùi Nguyễn Nhật Quân",
      relatedLinksJson: "[]",
      status: "WAITING_APPROVAL",
    });

    // 3. Web `.zip` project (only `.zip`, no unpacked `.html` on disk)
    const webStuDir = path.join(spckBaseDir, "JSB98", "Trần Gia Huy");
    fs.mkdirSync(webStuDir, { recursive: true });
    const webZipPath = path.join(webStuDir, "portfolio.zip");
    const writeWebZip = (versionTag: string) => {
      const wz = new AdmZip();
      wz.addFile(
        "index.html",
        Buffer.from(`<!doctype html><html><body><h1>Portfolio ${versionTag}</h1></body></html>`, "utf8")
      );
      wz.addFile("script.js", Buffer.from(`const version = "${versionTag}";\nconsole.log(version);\n`, "utf8"));
      wz.addFile(".env", Buffer.from("WEB_SECRET=do_not_expose_zip_env\n", "utf8"));
      wz.writeZip(webZipPath);
    };
    writeWebZip("v1");

    studentRepo.upsert({
      studentId: "STU_WEB_HUY",
      classId: webClassId,
      fullName: "Trần Gia Huy",
      isActive: 1,
    });
    spckUploadRepo.upsert({
      classId: webClassId,
      studentId: "STU_WEB_HUY",
      localFolderPath: webStuDir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Web Portfolio - Trần Gia Huy",
      relatedLinksJson: "[]",
      status: "WAITING_APPROVAL",
    });

    // 4. Scratch Online & Scratch `.sb3`
    const scOnlineDir = path.join(spckBaseDir, "SB98", "Lê Bảo Ngọc");
    const scSb3Dir = path.join(spckBaseDir, "SB98", "Phạm Đức Anh");
    fs.mkdirSync(scOnlineDir, { recursive: true });
    fs.mkdirSync(scSb3Dir, { recursive: true });
    fs.writeFileSync(path.join(scSb3Dir, "maze.sb3"), Buffer.from("PK\x03\x04dummy-sb3"));

    studentRepo.upsert({
      studentId: "STU_SC_ONLINE",
      classId: scClassId,
      fullName: "Lê Bảo Ngọc",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "STU_SC_SB3",
      classId: scClassId,
      fullName: "Phạm Đức Anh",
      isActive: 1,
    });
    spckUploadRepo.upsert({
      classId: scClassId,
      studentId: "STU_SC_ONLINE",
      localFolderPath: scOnlineDir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Scratch Cat Quest",
      relatedLinksJson: JSON.stringify([
        { name: "Scratch", url: "https://scratch.mit.edu/projects/987654321/" },
      ]),
      status: "WAITING_APPROVAL",
    });
    spckUploadRepo.upsert({
      classId: scClassId,
      studentId: "STU_SC_SB3",
      localFolderPath: scSb3Dir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Scratch Maze",
      relatedLinksJson: "[]",
      status: "WAITING_APPROVAL",
    });

    // 5. Robotics `.iqblocks`
    const robStuDir = path.join(spckBaseDir, "SEMIA98", "Cù Thụy Như Ý");
    fs.mkdirSync(robStuDir, { recursive: true });
    fs.writeFileSync(path.join(robStuDir, "Auto Retrieve.iqblocks"), '{"blocks":[]}', "utf8");
    studentRepo.upsert({
      studentId: "STU_ROB_Y",
      classId: robClassId,
      fullName: "Cù Thụy Như Ý",
      isActive: 1,
    });
    spckUploadRepo.upsert({
      classId: robClassId,
      studentId: "STU_ROB_Y",
      localFolderPath: robStuDir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Robot Auto Retrieve",
      relatedLinksJson: "[]",
      status: "WAITING_APPROVAL",
    });

    // =========================================================================
    // [CR-01] Code Inspector & 2-Layer Projector Secret Protection
    // =========================================================================
    console.log("\n[CR-01] Kiểm tra đọc mã nguồn 5 nhóm khóa & bảo mật 2 lớp chống lộ key...");
    {
      // Direct sanitizer check (including multiline PEM, truncated PEM, bot_token & email_password)
      const redacted = sanitizeCodeForProjector(
        [
          'apiKey: "AIzaSyABCDEF1234567890123456789012345"',
          'key="sk-proj-1234567890abcdefghijklmnop"',
          'BOT_TOKEN = "123456789:AABBCCDDEEFFGGHH"',
          'EMAIL_PASSWORD = "mySuperSecretMailPass123"',
          'placeholder="your_api_key_here"',
          '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA12345\n-----END RSA PRIVATE KEY-----',
          '-----BEGIN PRIVATE KEY-----\nTRUNCATED_AT_128KB_EDGE',
        ].join("\n")
      );
      assert.ok(!redacted.includes("AIzaSyABCDEF"), "AIza key must be redacted");
      assert.ok(!redacted.includes("sk-proj-123456"), "sk-proj key must be redacted");
      assert.ok(!redacted.includes("AABBCCDDEEFFGGHH"), "bot_token must be redacted");
      assert.ok(!redacted.includes("mySuperSecretMailPass123"), "email_password must be redacted");
      assert.ok(!redacted.includes("MIIEpAIBAAKCAQEA"), "multiline PEM must be redacted");
      assert.ok(!redacted.includes("TRUNCATED_AT_128KB_EDGE"), "truncated PEM must be redacted");
      assert.ok(redacted.includes("your_api_key_here"), "Non-secret placeholder must stay readable");

      // [P2-05c] File > 64KB containing PEM private key must still be hidden
      const bigPemPath = path.join(csStuDir, "large_key_dump.py");
      fs.writeFileSync(
        bigPemPath,
        `${"# padding line\n".repeat(5000)}-----BEGIN PRIVATE KEY-----\nBIG_SECRET_PEM_LINE\n-----END PRIVATE KEY-----\n`,
        "utf8"
      );

      // [P2-05a] Direct call with a root symlink/junction must be rejected
      const junctionDir = path.join(tmpRoot, "symlink_root_probe");
      try {
        fs.symlinkSync(csStuDir, junctionDir, "junction");
        const [csProbeTarget] = await resolveStudentDemoLaunchTargets(csClassId);
        await assert.rejects(
          () =>
            inspectStudentProjectCode({
              classId: csClassId,
              studentId: csProbeTarget.studentId,
              studentRootDir: junctionDir,
              trackCategory: csProbeTarget.trackCategory,
              scannedZipRelPaths: [],
              item: csProbeTarget.item,
            }),
          /symlink|junction/i,
          "[P2-05a] Root symlink/junction must be rejected"
        );
      } finally {
        try {
          fs.rmSync(junctionDir, { recursive: true, force: true });
        } catch {}
      }

      // 1. GameMaker `.yyz`
      const [gmTarget] = await resolveStudentDemoLaunchTargets(gmClassId);
      assert.equal(gmTarget.item.hasCodeViewer, true);
      const gmCode = await inspectStudentProjectCode({
        classId: gmClassId,
        studentId: gmTarget.studentId,
        studentRootDir: gmTarget.studentRootDir,
        trackCategory: gmTarget.trackCategory,
        scannedZipRelPaths: gmTarget.scannedZipRelPaths,
        item: gmTarget.item,
      });
      assert.equal(gmCode.sourceKind, "GAMEMAKER_ARCHIVE");
      assert.equal(gmCode.files.length, 2, "Must read exactly 2 non-empty GML files (skipping empty & Zip Slip)");
      assert.equal(gmCode.files[0].groupLabel, "Scripts", "Scripts must rank before Objects");
      assert.ok(gmCode.files[0].displayPath.includes("player_movement.gml"));
      assert.ok(gmCode.files[1].displayPath.includes("Obj_player"));
      assert.ok(gmCode.hiddenSensitiveCount >= 1, "Embedded .env in .yyz must be hidden & counted");
      assert.equal(gmCode.externalTools.canOpenGameMakerIde, true);
      assert.equal(sha256File(yyzPath), yyzOrigSha, "Original student .yyz SHA-256 must never change");
      assert.ok(
        !JSON.stringify(gmCode).includes("gm_secret_value"),
        "Embedded .env secret must NEVER leak into payload"
      );

      // 2. Python / CS with `.env` + `credentials.json` + `firebase-adminsdk` + hardcoded keys
      const [csTarget] = await resolveStudentDemoLaunchTargets(csClassId);
      const csCode = await inspectStudentProjectCode({
        classId: csClassId,
        studentId: csTarget.studentId,
        studentRootDir: csTarget.studentRootDir,
        trackCategory: csTarget.trackCategory,
        scannedZipRelPaths: csTarget.scannedZipRelPaths,
        item: csTarget.item,
      });
      assert.equal(csCode.sourceKind, "LOCAL_FOLDER");
      assert.equal(csCode.files.length, 2, "Only main.py & ui_window.py should be returned");
      assert.equal(csCode.files[0].displayPath, "backend/main.py", "main.py must rank ahead of ui_window.py");
      assert.ok(csCode.hiddenSensitiveCount >= 4, "Must hide .env, credentials.json, firebase-adminsdk & >64KB PEM file");
      const csSerialized = JSON.stringify(csCode);
      assert.ok(!csSerialized.includes("BIG_SECRET_PEM_LINE"), ">64KB PEM file must never leak");
      // Remove temporary >64KB PEM fixture so E2E sensitive count stays clean
      fs.rmSync(bigPemPath, { force: true });
      assert.ok(!csSerialized.includes("AIzaSy"), "Gemini API key must be masked");
      assert.ok(!csSerialized.includes("sk-proj-fake"), "OpenAI API key must be masked");
      assert.ok(!csSerialized.includes("ghp_fakeToken"), "GitHub PAT must be masked");
      assert.ok(!csSerialized.includes("super_secret_oauth"), "credentials.json must never leak");
      assert.ok(!csSerialized.includes("BEGIN PRIVATE KEY"), "Firebase private key must never leak");
      assert.ok(!csSerialized.includes("MINDX_SPCK_FINAL"), "Must not leak host absolute path");

      // 3. Web `.zip`
      const [webTarget] = await resolveStudentDemoLaunchTargets(webClassId);
      const webCode = await inspectStudentProjectCode({
        classId: webClassId,
        studentId: webTarget.studentId,
        studentRootDir: webTarget.studentRootDir,
        trackCategory: webTarget.trackCategory,
        scannedZipRelPaths: webTarget.scannedZipRelPaths,
        item: webTarget.item,
      });
      assert.equal(webCode.sourceKind, "ZIP_ARCHIVE");
      assert.equal(webCode.files.length, 2);
      assert.equal(webCode.files[0].displayPath, "index.html");
      assert.ok(webCode.files[0].content.includes("Portfolio v1"));
      assert.ok(!JSON.stringify(webCode).includes("do_not_expose_zip_env"));

      // 4. Scratch Online & `.sb3`
      const scTargets = await resolveStudentDemoLaunchTargets(scClassId);
      const scOnline = scTargets.find((t) => t.studentId === "STU_SC_ONLINE")!;
      const scSb3 = scTargets.find((t) => t.studentId === "STU_SC_SB3")!;
      const scOnlineCode = await inspectStudentProjectCode({
        classId: scClassId,
        studentId: scOnline.studentId,
        studentRootDir: scOnline.studentRootDir,
        trackCategory: scOnline.trackCategory,
        scannedZipRelPaths: scOnline.scannedZipRelPaths,
        item: scOnline.item,
      });
      assert.equal(scOnlineCode.sourceKind, "SCRATCH");
      assert.equal(
        scOnlineCode.externalTools.scratchEditorUrl,
        "https://scratch.mit.edu/projects/987654321/editor"
      );
      const scSb3Code = await inspectStudentProjectCode({
        classId: scClassId,
        studentId: scSb3.studentId,
        studentRootDir: scSb3.studentRootDir,
        trackCategory: scSb3.trackCategory,
        scannedZipRelPaths: scSb3.scannedZipRelPaths,
        item: scSb3.item,
      });
      assert.equal(scSb3Code.sourceKind, "SCRATCH");
      assert.ok(
        scSb3Code.externalTools.scratchEditorUrl?.startsWith(
          "https://turbowarp.org/editor?project_url="
        )
      );

      // 5. Robotics `.iqblocks`
      const [robTarget] = await resolveStudentDemoLaunchTargets(robClassId);
      const robCode = await inspectStudentProjectCode({
        classId: robClassId,
        studentId: robTarget.studentId,
        studentRootDir: robTarget.studentRootDir,
        trackCategory: robTarget.trackCategory,
        scannedZipRelPaths: robTarget.scannedZipRelPaths,
        item: robTarget.item,
      });
      assert.equal(robCode.sourceKind, "ROBOTICS");
      assert.equal(robCode.externalTools.canOpenFolder, true);
      assert.equal(robCode.externalTools.roboticsWebUrl, "https://codeiq.vex.com/");
      assert.ok(robCode.files[0]?.content.includes("Auto Retrieve.iqblocks"));

      console.log("   ✅ [CR-01] PASSED!");
    }

    // =========================================================================
    // [CR-02] External Code Openers (Dry-Run + Guards) & QUICK_REFRESH_STUDENT
    // =========================================================================
    console.log("\n[CR-02] Kiểm tra mở VS Code / Explorer an toàn & QUICK_REFRESH_STUDENT...");
    {
      clearDryRunLaunchLog();

      // Non-local origin must be rejected (403)
      const evilReq = new Request("http://127.0.0.1:3000/api/demo-day/launch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example.com",
          Host: "127.0.0.1:3000",
        },
        body: JSON.stringify({
          action: "GET_PROJECT_CODE",
          classId: csClassId,
          studentId: "STU_CS_QUAN",
        }),
      });
      const evilRes = await launchPOST(evilReq);
      assert.equal(evilRes.status, 403, "Non-local Origin must be rejected");

      // [P2-02] Explicit traversal/sensitive relPath on OPEN_CODE_VSCODE MUST fail-closed (HTTP 403)
      const vsTraversalRes = await launchPOST(
        new Request("http://127.0.0.1:3000/api/demo-day/launch", {
          method: "POST",
          headers: localHeaders,
          body: JSON.stringify({
            action: "OPEN_CODE_VSCODE",
            classId: csClassId,
            studentId: "STU_CS_QUAN",
            relPath: "../../.env.local",
          }),
        })
      );
      assert.equal(vsTraversalRes.status, 403, "[P2-02] Traversal relPath on OPEN_CODE_VSCODE must fail-closed 403");

      // OPEN_CODE_VSCODE dry-run
      const vsRes = await launchPOST(
        new Request("http://127.0.0.1:3000/api/demo-day/launch", {
          method: "POST",
          headers: localHeaders,
          body: JSON.stringify({
            action: "OPEN_CODE_VSCODE",
            classId: csClassId,
            studentId: "STU_CS_QUAN",
          }),
        })
      );
      assert.equal(vsRes.status, 200);
      const vsJson = await vsRes.json();
      assert.equal(vsJson.success, true);

      // OPEN_STUDENT_FOLDER dry-run
      const fldRes = await launchPOST(
        new Request("http://127.0.0.1:3000/api/demo-day/launch", {
          method: "POST",
          headers: localHeaders,
          body: JSON.stringify({
            action: "OPEN_STUDENT_FOLDER",
            classId: robClassId,
            studentId: "STU_ROB_Y",
          }),
        })
      );
      assert.equal(fldRes.status, 200);
      const dryLog = getDryRunLaunchLog();
      assert.ok(dryLog.some((r) => r.action === "OPEN_CODE_VSCODE" && r.studentId === "STU_CS_QUAN"));
      assert.ok(dryLog.some((r) => r.action === "OPEN_STUDENT_FOLDER" && r.studentId === "STU_ROB_Y"));

      // QUICK_REFRESH_STUDENT on Web `.zip` after student replaces zip with v2!
      await sleep(30);
      writeWebZip("v2-updated-pre-showdown");
      const refreshWebRes = await preflightPOST(
        new Request("http://127.0.0.1:3000/api/demo-day/preflight", {
          method: "POST",
          headers: localHeaders,
          body: JSON.stringify({
            action: "QUICK_REFRESH_STUDENT",
            classId: webClassId,
            studentId: "STU_WEB_HUY",
          }),
        })
      );
      assert.equal(refreshWebRes.status, 200);
      const refreshWebJson = await refreshWebRes.json();
      assert.equal(refreshWebJson.success, true);
      assert.equal(refreshWebJson.zipUnpacked, true, "Updated zip must trigger fresh unpack");
      assert.ok(refreshWebJson.updatedState?.students?.length === 1);

      // Confirm GET_PROJECT_CODE now reads v2 immediately
      const codeAfterRefreshRes = await launchPOST(
        new Request("http://127.0.0.1:3000/api/demo-day/launch", {
          method: "POST",
          headers: localHeaders,
          body: JSON.stringify({
            action: "GET_PROJECT_CODE",
            classId: webClassId,
            studentId: "STU_WEB_HUY",
          }),
        })
      );
      const codeAfterRefreshJson = await codeAfterRefreshRes.json();
      assert.ok(
        codeAfterRefreshJson.payload?.files?.[0]?.content?.includes("v2-updated-pre-showdown"),
        "Code viewer must immediately reflect freshly updated zip after QUICK_REFRESH_STUDENT"
      );

      // [P3-01] Corrupt zip on QUICK_REFRESH_STUDENT must return success:false with ⚠️ message (not ✓)
      const savedGoodZip = fs.readFileSync(webZipPath);
      try {
        fs.writeFileSync(webZipPath, Buffer.from("NOT_A_VALID_ZIP_BINARY", "utf8"));
        const badZipRefreshRes = await preflightPOST(
          new Request("http://127.0.0.1:3000/api/demo-day/preflight", {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
              action: "QUICK_REFRESH_STUDENT",
              classId: webClassId,
              studentId: "STU_WEB_HUY",
            }),
          })
        );
        assert.equal(badZipRefreshRes.status, 200);
        const badZipJson = await badZipRefreshRes.json();
        assert.equal(badZipJson.success, false, "Corrupt zip refresh must set success:false");
        assert.ok(
          String(badZipJson.message || "").startsWith("⚠️"),
          `[P3-01] Corrupt zip message must start with ⚠️ (got: ${badZipJson.message})`
        );
      } finally {
        fs.writeFileSync(webZipPath, savedGoodZip);
      }

      // Stop Bot guard on QUICK_REFRESH_STUDENT
      (process as unknown as { __mindxQueueStopped?: boolean }).__mindxQueueStopped = true;
      try {
        const stoppedRes = await preflightPOST(
          new Request("http://127.0.0.1:3000/api/demo-day/preflight", {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
              action: "QUICK_REFRESH_STUDENT",
              classId: csClassId,
              studentId: "STU_CS_QUAN",
            }),
          })
        );
        assert.equal(stoppedRes.status, 409, "Stop Bot must halt QUICK_REFRESH_STUDENT cleanly");
      } finally {
        (process as unknown as { __mindxQueueStopped?: boolean }).__mindxQueueStopped = false;
      }

      console.log("   ✅ [CR-02] PASSED!");
    }

    // Seed deterministic order for E2E
    demoDayRepo.upsert({
      classId: csClassId,
      order: ["STU_CS_QUAN"],
      currentStudentId: "STU_CS_QUAN",
      completedStudentIds: [],
    });
    demoDayRepo.upsert({
      classId: gmClassId,
      order: ["STU_GM_KHANG"],
      currentStudentId: "STU_GM_KHANG",
      completedStudentIds: [],
    });

    await closeDemoWebPreviewServer();
    stopActiveDemoProcesses();
    closeDb();

    // =========================================================================
    // [CR-03] Live Next.js (:3098 --webpack) Playwright E2E (Light & Dark)
    // =========================================================================
    console.log("\n[CR-03] Khởi chạy Next.js :3098 --webpack & kiểm thử Playwright E2E (Light & Dark)...");

    if (fs.existsSync(e2eDistAbs) || fs.existsSync(e2eTsconfigAbs)) {
      throw new Error(`Thư mục tạm E2E đã tồn tại: ${e2eDistAbs}`);
    }
    fs.mkdirSync(e2eDistAbs, { recursive: true });
    createdE2eDist = true;

    const rootTsconfig = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), "tsconfig.json"), "utf8")
    );
    rootTsconfig.compilerOptions = {
      ...(rootTsconfig.compilerOptions || {}),
      paths: { "@/*": ["../src/*"] },
    };
    fs.writeFileSync(e2eTsconfigAbs, JSON.stringify(rootTsconfig, null, 2), "utf8");
    createdE2eTsconfig = true;

    const baseUrl = `http://127.0.0.1:${testPort}`;
    nextServer = spawn(
      process.execPath,
      [
        "./node_modules/next/dist/bin/next",
        "dev",
        "--webpack",
        "-H",
        "127.0.0.1",
        "-p",
        String(testPort),
      ],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          MINDX_NEXT_DIST_DIR: e2eDistRel,
          MINDX_NEXT_TSCONFIG_PATH: e2eTsconfigRel,
          ALLOWED_LOCAL_DIRS: tmpRoot,
          MINDX_ALLOWED_EXTRA_PATHS: tmpRoot,
          MINDX_DB_PATH: tmpDbPath,
          MINDX_CONFIG_DIR: tmpConfigDir,
          MINDX_RUNNING_CLASSES_PATH: tmpRunningClassesPath,
          MINDX_DEMO_LAUNCH_DRY_RUN: "1",
          MINDX_DEMO_ALLOW_PYTHON_IN_DRY_RUN: "1",
          MINDX_DISABLE_PORTAL_TUNNEL: "1",
          NEXT_TELEMETRY_DISABLED: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    nextServer.stdout?.on("data", (d) => serverLogs.push(String(d)));
    nextServer.stderr?.on("data", (d) => serverLogs.push(String(d)));

    await waitForHttpReady(`${baseUrl}/api/demo-day/state?classId=${csClassId}`, 90_000);

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(() => {
      (globalThis as unknown as { __name?: <T>(x: T) => T }).__name =
        (globalThis as unknown as { __name?: <T>(x: T) => T }).__name || ((x) => x);
    });
    const page = await context.newPage();

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    let allowMockedState500ConsoleError = false;
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const txt = msg.text();
        if (allowMockedState500ConsoleError && /status of 500/i.test(txt)) {
          return;
        }
        consoleErrors.push(txt);
      }
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // 3a. Open CS class on Stage -> click `</> Xem code` -> verify Code Viewer Modal, secret hiding, font zoom, Light & Dark WCAG AA
    await page.goto(`${baseUrl}/demo-day?classId=${csClassId}`, {
      waitUntil: "load",
      timeout: 60_000,
    });
    await page.waitForSelector(`[data-testid="dd-stage-student-name"]`, { timeout: 45_000 });
    await page.waitForSelector(`[data-testid="dd-view-code-btn"]`, { timeout: 30_000 });
    await assertNoOverflow(page, "Stage 1280x800");

    await page.click(`[data-testid="dd-view-code-btn"]`);
    await page.waitForSelector(`[data-testid="dd-code-modal"]`, { timeout: 20_000 });
    await page.waitForSelector(`[data-testid="dd-code-active-path"]`, { timeout: 20_000 });
    await page.waitForSelector(`[data-testid="dd-code-sensitive-banner"]`, { timeout: 10_000 });

    const modalSnapshot = await page.evaluate(() => {
      const modal = document.querySelector(`[data-testid="dd-code-modal"]`);
      const text = modal?.textContent || "";
      const activePath =
        document.querySelector(`[data-testid="dd-code-active-path"]`)?.textContent?.trim() || "";
      return { text, activePath };
    });
    assert.equal(modalSnapshot.activePath, "backend/main.py");
    assert.ok(!modalSnapshot.text.includes("AIzaSy"), "Modal UI must never display Gemini API key");
    assert.ok(!modalSnapshot.text.includes("sk-proj-fake"), "Modal UI must never display OpenAI key");
    assert.ok(modalSnapshot.text.includes("[ĐÃ ẨN KHÓA BÍ MẬT]") || modalSnapshot.text.includes("[REDACTED]"));

    // Font zoom A+ / A-
    await page.click(`[data-testid="dd-code-font-inc"]`);
    const zoomedSize = await page.locator(`[data-testid="dd-code-font-size"]`).innerText();
    assert.equal(zoomedSize.trim(), "18px");
    await page.click(`[data-testid="dd-code-font-dec"]`);
    const resetSize = await page.locator(`[data-testid="dd-code-font-size"]`).innerText();
    assert.equal(resetSize.trim(), "16px");

    // WCAG AA Light & Dark inside Code Viewer Modal on rich `backend/main.py` + optional visual evidence screenshot
    await assertWcagContrast(page, "Code Modal Light", `[data-testid="dd-code-modal"]`);
    const shotDir = process.env.MINDX_TEST_SCREENSHOT_DIR || "";
    if (shotDir && fs.existsSync(shotDir)) {
      await page.screenshot({ path: path.join(shotDir, "v3916_code_modal_light.png") });
    }
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await sleep(150);
    await assertWcagContrast(page, "Code Modal Dark", `[data-testid="dd-code-modal"]`);
    if (shotDir && fs.existsSync(shotDir)) {
      await page.screenshot({ path: path.join(shotDir, "v3916_code_modal_dark.png") });
    }
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await sleep(150);

    // Switch to second file
    await page.click(`[data-testid="dd-code-file-file:ui_window.py"]`);
    const switchedPath = await page.locator(`[data-testid="dd-code-active-path"]`).innerText();
    assert.equal(switchedPath.trim(), "ui_window.py");

    // Close modal with Esc, reopen with `C` keyboard shortcut
    await page.keyboard.press("Escape");
    await page.waitForSelector(`[data-testid="dd-code-modal"]`, { state: "detached", timeout: 10_000 });
    await page.keyboard.press("c");
    await page.waitForSelector(`[data-testid="dd-code-modal"]`, { timeout: 15_000 });
    await page.click(`[data-testid="dd-code-close-btn"]`);
    await page.waitForSelector(`[data-testid="dd-code-modal"]`, { state: "detached", timeout: 10_000 });

    // 3b. Switch to Prep Tab -> verify Student Portal Quick Toggle, QR Box, and Quick Refresh button
    await page.click(`[data-testid="dd-tab-prep"]`);
    await page.waitForSelector(`[data-testid="dd-portal-toggle-btn"]`, { timeout: 15_000 });
    await assertNoOverflow(page, "Prep 1280x800");
    await assertWcagContrast(page, "Prep Light");

    // Toggle Student Portal ON -> verify active bar & QR box -> toggle OFF cleanly
    await page.click(`[data-testid="dd-portal-toggle-btn"]`);
    await page.waitForSelector(`[data-testid="dd-portal-active-bar"]`, { timeout: 20_000 });
    await page.waitForSelector(`[data-testid="dd-portal-share-url"]`, { timeout: 10_000 });
    await page.click(`[data-testid="dd-portal-qr-btn"]`);
    await page.waitForSelector(`[data-testid="dd-portal-qr-box"]`, { timeout: 10_000 });
    if (shotDir && fs.existsSync(shotDir)) {
      await page.screenshot({ path: path.join(shotDir, "v3916_prep_portal_light.png") });
    }
    await assertWcagContrast(page, "Prep Portal Light");

    // Stop Student Portal cleanly
    await page.click(`[data-testid="dd-portal-toggle-btn"]`);
    await page.waitForSelector(`[data-testid="dd-portal-active-bar"]`, {
      state: "detached",
      timeout: 15_000,
    });

    // Click single-student Quick Refresh button
    await page.click(`[data-testid="dd-quick-refresh-STU_CS_QUAN"]`);
    await page.waitForSelector(`[data-testid="dd-status-pill"]`, { timeout: 15_000 });

    // Check 1440x900 + Dark Mode on Prep Tab
    await page.setViewportSize({ width: 1440, height: 900 });
    await assertNoOverflow(page, "Prep 1440x900");
    await page.click("button.mindx-theme-toggle");
    await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark");
    await sleep(150);
    await assertWcagContrast(page, "Prep Dark");

    // Verify GameMaker `.yyz` Code Viewer on live server too
    await page.goto(`${baseUrl}/demo-day?classId=${gmClassId}`, {
      waitUntil: "load",
      timeout: 60_000,
    });
    await waitForReactHydrated(page);
    await page.waitForSelector(`[data-testid="dd-view-code-btn"]`, { timeout: 20_000 });
    await page.click(`[data-testid="dd-view-code-btn"]`);
    await page.waitForSelector(`[data-testid="dd-code-active-path"]`, { timeout: 15_000 });
    const gmActivePath = await page.locator(`[data-testid="dd-code-active-path"]`).innerText();
    assert.ok(gmActivePath.includes("player_movement.gml"), `Expected GML Script first, got ${gmActivePath}`);
    await page.waitForSelector(`[data-testid="dd-code-open-gm-ide-btn"]`, { timeout: 10_000 });
    await page.click(`[data-testid="dd-code-close-btn"]`);
    await page.waitForSelector(`[data-testid="dd-code-modal"]`, { state: "detached", timeout: 10_000 });

    // 3c. P2-05 Regression: Late QUICK_REFRESH_STUDENT response from GI98 arriving after
    //     switching to CS98 MUST NOT overwrite CS98 data, status pill, error banner, or busy state.
    console.log("   -> Kiểm tra P2-05: chuyển lớp giữa chừng khi QUICK_REFRESH_STUDENT đang chạy...");
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await page.click(`[data-testid="dd-tab-prep"]`);
    await page.waitForSelector(`[data-testid="dd-prep-name-STU_GM_KHANG"]`, { timeout: 15_000 });
    await page.waitForSelector(`[data-testid="dd-quick-refresh-STU_GM_KHANG"]`, { timeout: 15_000 });

    const staleGmStateRes = await fetch(`${baseUrl}/api/demo-day/state?classId=${gmClassId}`);
    const staleGmStateJson = await staleGmStateRes.json();
    assert.equal(staleGmStateJson.success, true);
    const freshCsStateRes = await fetch(`${baseUrl}/api/demo-day/state?classId=${csClassId}`);
    const freshCsStateJson = await freshCsStateRes.json();
    assert.equal(freshCsStateJson.success, true);

    const pendingGates: Array<{
      classId: string;
      studentId: string;
      hit: Promise<void>;
      resolveHit: () => void;
      waitRelease: Promise<Record<string, unknown>>;
      release: (payload: Record<string, unknown>) => void;
    }> = [];
    const queueGate = (targetCid: string, targetSid: string) => {
      let resolveHit!: () => void;
      const hit = new Promise<void>((r) => {
        resolveHit = r;
      });
      let release!: (payload: Record<string, unknown>) => void;
      const waitRelease = new Promise<Record<string, unknown>>((r) => {
        release = r;
      });
      const gate = {
        classId: targetCid.toUpperCase(),
        studentId: targetSid,
        hit,
        resolveHit,
        waitRelease,
        release,
      };
      pendingGates.push(gate);
      return gate;
    };

    const gate1GmLateSuccess = queueGate(gmClassId, "STU_GM_KHANG");
    const gate2GmLateError = queueGate(gmClassId, "STU_GM_KHANG");
    const gate3CsActive = queueGate(csClassId, "STU_CS_QUAN");

    await page.route("**/api/demo-day/preflight", async (route) => {
      let body: { action?: string; classId?: string; studentId?: string } | null = null;
      try {
        body = route.request().postDataJSON();
      } catch {
        body = null;
      }
      if (body?.action === "QUICK_REFRESH_STUDENT") {
        const cid = String(body.classId || "").trim().toUpperCase();
        const sid = String(body.studentId || "");
        const idx = pendingGates.findIndex((g) => g.classId === cid && g.studentId === sid);
        if (idx >= 0) {
          const [gate] = pendingGates.splice(idx, 1);
          gate.resolveHit();
          const reply = await gate.waitRelease;
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(reply),
          });
          return;
        }
      }
      await route.continue();
    });

    try {
      const classSelect = page.locator(`select:has(option[value="${csClassId}"])`).first();
      assert.equal(await classSelect.inputValue(), gmClassId);

      // Step 1: Start QUICK_REFRESH_STUDENT on GI98 and hold it in flight
      await page.click(`[data-testid="dd-quick-refresh-STU_GM_KHANG"]`);
      await gate1GmLateSuccess.hit;
      await page.waitForFunction(() =>
        document
          .querySelector(`[data-testid="dd-quick-refresh-STU_GM_KHANG"]`)
          ?.textContent?.includes("Đang cập nhật")
      );

      // Step 2: Switch to CS98 while GI98 refresh is still pending
      await classSelect.selectOption(csClassId);
      await page.waitForSelector(`[data-testid="dd-prep-name-STU_CS_QUAN"]`, { timeout: 15_000 });
      assert.equal(
        await page.locator(`[data-testid="dd-prep-name-STU_GM_KHANG"]`).count(),
        0,
        "[P2-05] Sau khi chuyển lớp sang CS98, học sinh lớp GI98 không được còn trên màn hình"
      );
      assert.equal(
        await page.locator(`[data-testid="dd-quick-refresh-STU_CS_QUAN"]`).isDisabled(),
        false,
        "[P2-05] Nút Cập nhật lớp CS98 phải sẵn sàng (đã reset refreshingStudentId khi đổi lớp)"
      );

      // Step 3: Late 200 OK response from GI98 arrives -> MUST be completely ignored
      gate1GmLateSuccess.release({
        success: true,
        message: "✓ STALE_GI98_REFRESH_SHOULD_BE_IGNORED",
        updatedState: staleGmStateJson.data,
      });
      await sleep(350);

      assert.equal(
        await classSelect.inputValue(),
        csClassId,
        "[P2-05] Phản hồi trễ từ GI98 tuyệt đối không được đổi ngược lớp đang chọn về GI98"
      );
      assert.equal(
        await page.locator(`[data-testid="dd-prep-name-STU_CS_QUAN"]`).isVisible(),
        true,
        "[P2-05] Dữ liệu lớp CS98 phải giữ nguyên 100% sau khi phản hồi trễ GI98 về"
      );
      assert.equal(
        await page.locator(`[data-testid="dd-prep-name-STU_GM_KHANG"]`).count(),
        0,
        "[P2-05] Phản hồi trễ GI98 không được ghi đè danh sách học sinh CS98"
      );
      const pillAfterLateOk = await page.locator(`[data-testid="dd-status-pill"]`).count();
      if (pillAfterLateOk > 0) {
        const pillTxt = await page.locator(`[data-testid="dd-status-pill"]`).innerText();
        assert.ok(
          !pillTxt.includes("STALE_GI98_REFRESH"),
          `[P2-05] Status pill từ GI98 không được rò sang CS98 (got: ${pillTxt})`
        );
      }
      assert.equal(
        await page.locator(`[data-testid="dd-error-banner"]`).count(),
        0,
        "[P2-05] Không được xuất hiện errorBanner khi phản hồi trễ GI98 bị loại bỏ"
      );
      assert.equal(
        await page.locator(`[data-testid="dd-quick-refresh-STU_CS_QUAN"]`).isDisabled(),
        false,
        "[P2-05] Trạng thái busy của CS98 phải nguyên vẹn"
      );

      // Step 4: Switch back to GI98, start a failing refresh, switch to CS98 and start CS98's OWN refresh,
      // then let GI98's stale error return -> MUST NOT show error banner/pill OR clear CS98's busy state!
      await classSelect.selectOption(gmClassId);
      await page.waitForSelector(`[data-testid="dd-prep-name-STU_GM_KHANG"]`, { timeout: 15_000 });
      await page.click(`[data-testid="dd-quick-refresh-STU_GM_KHANG"]`);
      await gate2GmLateError.hit;

      await classSelect.selectOption(csClassId);
      await page.waitForSelector(`[data-testid="dd-prep-name-STU_CS_QUAN"]`, { timeout: 15_000 });
      await page.click(`[data-testid="dd-quick-refresh-STU_CS_QUAN"]`);
      await gate3CsActive.hit;
      await page.waitForFunction(() =>
        document
          .querySelector(`[data-testid="dd-quick-refresh-STU_CS_QUAN"]`)
          ?.textContent?.includes("Đang cập nhật")
      );

      gate2GmLateError.release({
        success: false,
        error: "STALE_GI98_ERROR_MUST_NOT_LEAK",
        updatedState: staleGmStateJson.data,
      });
      await sleep(300);

      assert.equal(
        await page.locator(`[data-testid="dd-prep-name-STU_CS_QUAN"]`).isVisible(),
        true,
        "[P2-05] Phản hồi lỗi trễ của GI98 không được ghi đè dữ liệu CS98"
      );
      assert.equal(
        await page.locator(`[data-testid="dd-error-banner"]`).count(),
        0,
        "[P2-05] Lỗi trễ từ GI98 tuyệt đối không được hiện errorBanner trên CS98"
      );
      assert.equal(
        await page.locator(`[data-testid="dd-status-pill"]`).count(),
        0,
        "[P2-05] Status pill lỗi từ GI98 tuyệt đối không được hiện trên CS98"
      );
      const csBusyText = await page
        .locator(`[data-testid="dd-quick-refresh-STU_CS_QUAN"]`)
        .innerText();
      assert.ok(
        csBusyText.includes("Đang cập nhật"),
        `[P2-05] finally của GI98 tuyệt đối không được xóa trạng thái đang cập nhật của CS98 (got: ${csBusyText})`
      );

      // Finish CS98's own refresh cleanly
      gate3CsActive.release({
        success: true,
        message: "✓ CS98_REFRESH_DONE",
        updatedState: freshCsStateJson.data,
      });
      await page.waitForFunction(() =>
        document
          .querySelector(`[data-testid="dd-status-pill"]`)
          ?.textContent?.includes("CS98_REFRESH_DONE")
      );
      await page.waitForFunction(() => {
        const txt =
          document.querySelector(`[data-testid="dd-quick-refresh-STU_CS_QUAN"]`)?.textContent ||
          "";
        return txt.includes("Cập nhật") && !txt.includes("Đang cập nhật");
      });
      assert.equal(
        await page.locator(`[data-testid="dd-quick-refresh-STU_CS_QUAN"]`).isDisabled(),
        false
      );
    } finally {
      await page.unroute("**/api/demo-day/preflight");
    }

    // 3d. P2-05 Regression: Switching from VT-CSI98 to another class whose `/api/demo-day/state`
    //     returns HTTP 500 MUST show the error banner, keep VT-CSI98 displayed, AND restore
    //     activeClassIdRef so clicking `🔄 Cập nhật` on VT-CSI98 fires POST /api/demo-day/preflight
    //     (> 0 requests) and updates normally without deadlocking.
    console.log("   -> Kiểm tra P2-05 (HTTP 500): đổi lớp gặp lỗi 500 không khóa chết nút trên lớp cũ...");
    const post500PreflightBodies: Array<{
      action?: string;
      classId?: string;
      studentId?: string;
    }> = [];
    allowMockedState500ConsoleError = true;
    await page.route("**/api/demo-day/state*", async (route) => {
      const url = new URL(route.request().url());
      const reqClassId = String(url.searchParams.get("classId") || "")
        .trim()
        .toUpperCase();
      if (reqClassId === gmClassId) {
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({
            success: false,
            error: "Simulated HTTP 500 class load error",
          }),
        });
        return;
      }
      await route.continue();
    });
    await page.route("**/api/demo-day/preflight", async (route) => {
      let body: { action?: string; classId?: string; studentId?: string } | null = null;
      try {
        body = route.request().postDataJSON();
      } catch {
        body = null;
      }
      if (body?.action === "QUICK_REFRESH_STUDENT") {
        post500PreflightBodies.push(body);
      }
      await route.continue();
    });

    try {
      const classSelect = page.locator(`select:has(option[value="${gmClassId}"])`).first();
      assert.equal(await classSelect.inputValue(), csClassId);
      assert.equal(
        await page.locator(`[data-testid="dd-prep-name-STU_CS_QUAN"]`).isVisible(),
        true
      );

      // Attempt to switch from VT-CSI98 -> VT-C4K-GI98 (mocked HTTP 500)
      await classSelect.selectOption(gmClassId);
      await page.waitForSelector(`[data-testid="dd-error-banner"]`, { timeout: 15_000 });
      const errBannerText = await page.locator(`[data-testid="dd-error-banner"]`).innerText();
      assert.ok(
        errBannerText.includes("Simulated HTTP 500") || errBannerText.includes(gmClassId),
        `[P2-05] Error banner phải báo rõ lỗi chuyển lớp 500 (got: ${errBannerText})`
      );

      // Wait until loading settles and VT-CSI98 buttons are interactive again
      await page.waitForFunction(() => {
        const btn = document.querySelector(
          `[data-testid="dd-quick-refresh-STU_CS_QUAN"]`
        ) as HTMLButtonElement | null;
        return Boolean(btn && !btn.disabled);
      });
      assert.equal(
        await classSelect.inputValue(),
        csClassId,
        "[P2-05] Sau khi chuyển lớp gặp HTTP 500, lớp hiển thị vẫn phải là VT-CSI98"
      );
      assert.equal(
        await page.locator(`[data-testid="dd-prep-name-STU_CS_QUAN"]`).isVisible(),
        true,
        "[P2-05] Danh sách học sinh VT-CSI98 vẫn phải hiển thị nguyên vẹn sau lỗi HTTP 500"
      );

      // Clicking `🔄 Cập nhật` on VT-CSI98 MUST NOT deadlock (must fire POST /api/demo-day/preflight)
      const [preflightRes] = await Promise.all([
        page.waitForResponse(
          (res) =>
            res.url().includes("/api/demo-day/preflight") &&
            res.request().method() === "POST",
          { timeout: 15_000 }
        ),
        page.click(`[data-testid="dd-quick-refresh-STU_CS_QUAN"]`),
      ]);
      assert.equal(
        preflightRes.status(),
        200,
        "[P2-05] Sau lỗi HTTP 500, bấm Cập nhật trên VT-CSI98 phải gửi POST /api/demo-day/preflight trả 200"
      );
      assert.ok(
        post500PreflightBodies.length > 0,
        "[P2-05] Phải ghi nhận > 0 yêu cầu POST /api/demo-day/preflight sau lỗi chuyển lớp HTTP 500"
      );
      assert.equal(post500PreflightBodies[0].classId, csClassId);
      assert.equal(post500PreflightBodies[0].studentId, "STU_CS_QUAN");

      await page.waitForSelector(`[data-testid="dd-status-pill"]`, { timeout: 15_000 });
      await page.waitForFunction(() => {
        const btn = document.querySelector(
          `[data-testid="dd-quick-refresh-STU_CS_QUAN"]`
        ) as HTMLButtonElement | null;
        return Boolean(btn && !btn.disabled && !btn.textContent?.includes("Đang cập nhật"));
      });
    } finally {
      allowMockedState500ConsoleError = false;
      await page.unroute("**/api/demo-day/state*");
      await page.unroute("**/api/demo-day/preflight");
    }

    assert.deepEqual(pageErrors, [], `[CR-03] Unexpected page errors: ${pageErrors.join("; ")}`);
    assert.deepEqual(
      consoleErrors.filter((e) => !/qrserver\.com/i.test(e)),
      [],
      `[CR-03] Unexpected console errors: ${consoleErrors.join("; ")}`
    );

    console.log("   ✅ [CR-03] PASSED!");
    console.log("\n🎉 TẤT CẢ KIỂM THỬ v3.9.16 [CR-01..CR-03] ĐỀU ĐẠT 100%!");
  } catch (err) {
    console.error("\n❌ TEST v3.9.16 FAILED:", err);
    if (serverLogs.length > 0) {
      console.error("--- Recent Next.js Server Logs ---");
      console.error(serverLogs.slice(-30).join(""));
    }
    process.exitCode = 1;
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    if (nextServer) {
      killProcessTree(nextServer.pid);
    }
    await closeDemoWebPreviewServer().catch(() => {});
    stopActiveDemoProcesses();
    closeDb();

    if (origNextEnvDts !== null) {
      try {
        fs.writeFileSync(nextEnvPath, origNextEnvDts);
      } catch {
        // ignore
      }
    }
    if (createdE2eDist) {
      fs.rmSync(e2eDistAbs, { recursive: true, force: true });
    }
    if (createdE2eTsconfig) {
      fs.rmSync(e2eTsconfigAbs, { force: true });
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

void main();
