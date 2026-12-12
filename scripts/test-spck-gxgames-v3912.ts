/**
 * Isolated Verification Suite for v3.9.12 — GameMaker (GB, GA, GI) Standalone Upload to GX.games:
 *  - [GX-01]: Track scope (GB/GA/GI ONLY) & gx.games LIVE_PRODUCT link classification
 *  - [GX-02]: Opera OAuth2 127.0.0.1 callback (CSRF state guard, token exchange, refresh), secret redaction & .gitignore
 *  - [GX-03]: Local GameMaker packager (Zip Slip guard, silent-WAV auto-repair preserving original SHA-256, real Igor.exe build of synthetic project when installed)
 *  - [GX-04]: GX.games REST Client + SpckGxGamesDeployer E2E against local mock API + TEMP SQLite (create, 16:9 cover normalize, publish, fast-skip, version bump reuse, 401 refresh, error codes, Rule 4, error isolation)
 *  - [GX-05]: Live Next.js (:3095 --webpack, isolated os.tmpdir()) Chromium E2E across Light & Dark (1280x800 & 1440x900, WCAG AA >= 4.5:1, 0px overflow)
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import AdmZip from "adm-zip";
import { chromium } from "playwright";

const root = process.cwd();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-gx3912-"));
const tmpDbPath = path.join(tmpRoot, "gx3912.db");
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

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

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

async function waitForServerReady(url: string, timeoutMs = 100000): Promise<void> {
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

async function waitForReactHydrated(page: import("playwright").Page, timeoutMs = 20000) {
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

function makeFakeValidBundleZip(): Buffer {
  const z = new AdmZip();
  z.addFile("index.html", Buffer.from("<html><body>GX Test Game</body></html>", "utf8"));
  z.addFile("runner.wasm", Buffer.from("WASM_MOCK_DATA", "utf8"));
  z.addFile("game.unx", Buffer.from("UNX_MOCK_DATA", "utf8"));
  return z.toBuffer();
}

function startMockGxBackend() {
  let tokenIssueCount = 0;
  let refreshCount = 0;
  let expectedCodeChallenge: string | null = null;
  let tokenDelayMs = 0;
  let force401Once = false;
  let forceBundle401Once = false;
  let forceNameTakenOnce = false;
  let forceStrictAsciiNameOnce = false;
  let forceStrictAlnumNameOnce = false;
  let forceMaxLen40Once = false;
  let forceVersionTooLowOnce = false;
  let forceMaxGames = false;
  let forceSignupIncomplete = false;
  let gameSeq = 0;

  const games = new Map<
    string,
    {
      gameId: string;
      studioId: string;
      title: string;
      shortDescription?: string;
      ageRating?: string;
      platforms?: string[];
      version?: string;
      covers: number;
      graphics: number;
      published: boolean;
      lastCoverDims?: { w: number; h: number };
    }
  >();

  const callLog: string[] = [];

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const method = req.method || "GET";
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    }
    const rawBody = Buffer.concat(chunks);
    const bodyText = rawBody.toString("utf8");
    callLog.push(`${method} ${reqUrl.pathname}${reqUrl.search}`);

    const sendJson = (status: number, payload: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    // OAuth2 Token endpoint (strict RFC 7636 PKCE S256 verification)
    if (method === "POST" && reqUrl.pathname === "/oauth2/v1/token/") {
      const params = new URLSearchParams(bodyText);
      const grantType = params.get("grant_type");
      if (grantType === "authorization_code") {
        if (tokenDelayMs > 0) {
          await new Promise((r) => setTimeout(r, tokenDelayMs));
        }
        const codeVerifier = params.get("code_verifier") || "";
        if (!/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)) {
          return sendJson(400, {
            error: "invalid_grant",
            error_description: "Invalid or missing code_verifier.",
          });
        }
        if (expectedCodeChallenge) {
          const computedChallenge = crypto
            .createHash("sha256")
            .update(codeVerifier)
            .digest("base64url");
          if (computedChallenge !== expectedCodeChallenge) {
            return sendJson(400, {
              error: "invalid_grant",
              error_description: "Invalid code_verifier.",
            });
          }
        }
        tokenIssueCount++;
        return sendJson(200, {
          access_token: `mock_gx_access_tok_${tokenIssueCount}_SECRET`,
          expires_in: 3600,
          refresh_token: `mock_gx_refresh_tok_${tokenIssueCount}_SECRET`,
        });
      }
      if (grantType === "refresh_token") {
        if (params.get("code_verifier") !== null) {
          return sendJson(400, {
            error: "invalid_request",
            error_description: "code_verifier must not be sent on refresh_token grant.",
          });
        }
        refreshCount++;
        return sendJson(200, {
          access_token: `mock_gx_refreshed_tok_${refreshCount}_SECRET`,
          expires_in: 3600,
          refresh_token: `mock_gx_refresh_tok_new_${refreshCount}_SECRET`,
        });
      }
      return sendJson(400, { error: "unsupported_grant_type" });
    }

    // Auth header check for /gamedev/*
    const authHeader = String(req.headers.authorization || "");
    if (!authHeader.startsWith("Bearer ")) {
      return sendJson(401, { errors: [{ code: "sign_in_required" }] });
    }
    if (force401Once) {
      force401Once = false;
      return sendJson(401, { errors: [{ code: "sign_in_required" }] });
    }

    if (method === "GET" && reqUrl.pathname === "/gamedev/profile") {
      return sendJson(200, { data: { displayName: "MindX Teacher Mock", username: "mindx_teacher" } });
    }

    if (method === "GET" && reqUrl.pathname === "/gamedev/studios") {
      return sendJson(200, {
        data: {
          studios: [
            { studioId: "studio-mindx-1", name: "MindX Game Studio" },
            { studioId: "studio-mindx-2", name: "MindX Showcase 2026" },
          ],
        },
      });
    }

    if (method === "GET" && reqUrl.pathname === "/gamedev/games") {
      const studioFilter = reqUrl.searchParams.get("studioId");
      const list = Array.from(games.values())
        .filter((g) => !studioFilter || g.studioId === studioFilter)
        .map((g) => ({
          gameId: g.gameId,
          title: g.title,
          version: g.version,
          studioId: g.studioId,
        }));
      return sendJson(200, { data: { games: list } });
    }

    if (method === "POST" && reqUrl.pathname === "/gamedev/games") {
      if (forceMaxGames) {
        forceMaxGames = false;
        return sendJson(400, { errors: [{ code: "max_games_limit_reached" }] });
      }
      if (forceNameTakenOnce) {
        forceNameTakenOnce = false;
        return sendJson(409, { errors: [{ code: "game_name_taken" }] });
      }
      const payload = JSON.parse(bodyText || "{}") as {
        name?: string;
        studioId?: string;
        gameEngine?: string;
      };
      if (!payload.name || payload.gameEngine !== "game-maker") {
        return sendJson(400, { errors: [{ code: "invalid_request_payload" }] });
      }
      // Enforce real GX Dev validation rules (maxLength 50 & no []/() brackets)
      const nameErrors: Array<{ code: string }> = [];
      if (payload.name.length > 50) {
        nameErrors.push({ code: "game_name_too_long" });
      }
      if (/[\[\]()]/.test(payload.name)) {
        nameErrors.push({ code: "invalid_characters_in_name" });
      }
      if (forceMaxLen40Once && payload.name.length > 40) {
        nameErrors.push({ code: "game_name_too_long" });
      }
      if (forceStrictAsciiNameOnce && /[^\x20-\x7E]/.test(payload.name)) {
        nameErrors.push({ code: "invalid_characters_in_name" });
      } else if (forceStrictAlnumNameOnce && /[^A-Za-z0-9 ]/.test(payload.name)) {
        nameErrors.push({ code: "invalid_characters_in_name" });
      }
      if (nameErrors.length > 0) {
        return sendJson(400, { errors: nameErrors });
      }
      gameSeq++;
      const gameId = `gxm-${gameSeq}`;
      games.set(gameId, {
        gameId,
        studioId: payload.studioId || "studio-mindx-1",
        title: payload.name,
        covers: 0,
        graphics: 0,
        published: false,
      });
      return sendJson(201, { data: { gameId } });
    }

    const detailMatch = /^\/gamedev\/games\/([^/]+)$/.exec(reqUrl.pathname);
    if (detailMatch) {
      const gid = decodeURIComponent(detailMatch[1]);
      const g = games.get(gid);
      if (!g) return sendJson(404, { errors: [{ code: "game_not_found" }] });

      if (method === "GET") {
        return sendJson(200, { data: g });
      }
      if (method === "PATCH") {
        const patch = JSON.parse(bodyText || "{}") as Partial<typeof g>;
        if (patch.title !== undefined) g.title = patch.title;
        if (patch.shortDescription !== undefined) g.shortDescription = patch.shortDescription;
        if (patch.ageRating !== undefined) g.ageRating = patch.ageRating;
        if (patch.platforms !== undefined) g.platforms = patch.platforms;
        return sendJson(200, { data: g });
      }
    }

    const bundleMatch = /^\/gamedev\/games\/([^/]+)\/bundles$/.exec(reqUrl.pathname);
    if (method === "POST" && bundleMatch) {
      const gid = decodeURIComponent(bundleMatch[1]);
      const g = games.get(gid);
      if (!g) return sendJson(404, { errors: [{ code: "game_not_found" }] });
      if (forceBundle401Once) {
        forceBundle401Once = false;
        return sendJson(401, { errors: [{ code: "sign_in_required" }] });
      }
      if (rawBody.length < 40) {
        return sendJson(400, { errors: [{ code: "bundle_must_be_zip" }] });
      }
      if (forceVersionTooLowOnce) {
        forceVersionTooLowOnce = false;
        g.version = "1.0.5.0";
        return sendJson(400, { errors: [{ code: "version_number_too_low" }] });
      }
      const ver = reqUrl.searchParams.get("version") || "1.0.0.0";
      g.version = ver;
      return sendJson(200, { data: { version: ver } });
    }

    const coverMatch = /^\/gamedev\/games\/([^/]+)\/covers$/.exec(reqUrl.pathname);
    if (method === "POST" && coverMatch) {
      const gid = decodeURIComponent(coverMatch[1]);
      const g = games.get(gid);
      if (!g) return sendJson(404, { errors: [{ code: "game_not_found" }] });
      // Extract PNG IHDR width & height from multipart payload to verify exact 16:9 (960x540)
      const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const sigIdx = rawBody.indexOf(pngSig);
      if (sigIdx < 0) {
        return sendJson(400, { errors: [{ code: "invalid_image" }] });
      }
      const w = rawBody.readUInt32BE(sigIdx + 16);
      const h = rawBody.readUInt32BE(sigIdx + 20);
      if (w < 640 || h < 360) {
        return sendJson(400, { errors: [{ code: "image_too_small" }] });
      }
      if (Math.abs(w / h - 16 / 9) > 0.01) {
        return sendJson(400, { errors: [{ code: "image_invalid_aspect_ratio" }] });
      }
      g.covers++;
      g.lastCoverDims = { w, h };
      return sendJson(200, { data: { ok: true } });
    }

    const graphicMatch = /^\/gamedev\/games\/([^/]+)\/graphics$/.exec(reqUrl.pathname);
    if (method === "POST" && graphicMatch) {
      const gid = decodeURIComponent(graphicMatch[1]);
      const g = games.get(gid);
      if (!g) return sendJson(404, { errors: [{ code: "game_not_found" }] });
      g.graphics++;
      return sendJson(200, { data: { ok: true } });
    }

    const publishMatch = /^\/gamedev\/games\/([^/]+)\/publish$/.exec(reqUrl.pathname);
    if (method === "POST" && publishMatch) {
      const gid = decodeURIComponent(publishMatch[1]);
      const g = games.get(gid);
      if (!g) return sendJson(404, { errors: [{ code: "game_not_found" }] });
      if (forceSignupIncomplete) {
        forceSignupIncomplete = false;
        return sendJson(400, { errors: [{ code: "sign_up_not_completed" }] });
      }
      if (!g.version) return sendJson(400, { errors: [{ code: "no_release_for_track" }] });
      if (g.covers < 1) return sendJson(400, { errors: [{ code: "missing_game_covers" }] });
      if (g.graphics < 1) return sendJson(400, { errors: [{ code: "no_graphics_uploaded" }] });
      if (!g.shortDescription) return sendJson(400, { errors: [{ code: "game_description_empty" }] });
      if (!g.ageRating || g.ageRating === "NOT_SET") {
        return sendJson(400, { errors: [{ code: "age_rating_not_set" }] });
      }
      if (!g.platforms || g.platforms.length === 0) {
        return sendJson(400, { errors: [{ code: "no_platforms_added" }] });
      }
      g.published = true;
      return sendJson(200, { data: { published: true } });
    }

    return sendJson(404, { errors: [{ code: "not_found" }] });
  });

  return {
    server,
    games,
    callLog,
    getTokenIssueCount: () => tokenIssueCount,
    getRefreshCount: () => refreshCount,
    setExpectedCodeChallenge: (v: string | null) => {
      expectedCodeChallenge = v;
    },
    setTokenDelayMs: (ms: number) => {
      tokenDelayMs = ms;
    },
    setForce401Once: (v: boolean) => {
      force401Once = v;
    },
    setForceBundle401Once: (v: boolean) => {
      forceBundle401Once = v;
    },
    setForceNameTakenOnce: (v: boolean) => {
      forceNameTakenOnce = v;
    },
    setForceStrictAsciiNameOnce: (v: boolean) => {
      forceStrictAsciiNameOnce = v;
    },
    setForceStrictAlnumNameOnce: (v: boolean) => {
      forceStrictAlnumNameOnce = v;
    },
    setForceMaxLen40Once: (v: boolean) => {
      forceMaxLen40Once = v;
    },
    setForceVersionTooLowOnce: (v: boolean) => {
      forceVersionTooLowOnce = v;
    },
    setForceMaxGames: (v: boolean) => {
      forceMaxGames = v;
    },
    setForceSignupIncomplete: (v: boolean) => {
      forceSignupIncomplete = v;
    },
  };
}

async function main() {
  console.log("=== [v3.9.12] STARTING GAMEMAKER GX.GAMES VERIFICATION SUITE ===");

  const {
    classifySpckRelatedLink,
    isGameMakerGxTrack,
  } = await import("../src/lib/local-files/spck-scanner");
  const {
    classifyUiLinkCategory,
    isGameMakerGxClassUi,
  } = await import("../src/lib/spck/spck-ui-helpers");
  const { redactSecrets } = await import("../src/lib/security/secret-redactor");
  const {
    cancelPendingOAuthLoginServer,
    clearGxGamesAuth,
    generatePkcePair,
    getPublicGxGamesAuthStatus,
    getValidGxGamesAccessToken,
    readStoredGxGamesAuth,
    setSelectedGxGamesStudio,
    startInteractiveOAuthLogin,
    writeStoredGxGamesAuth,
  } = await import("../src/lib/gxgames/gxgames-auth");
  const {
    detectLocalGameMakerToolchain,
    extractOrStageGameMakerProject,
    packageGameMakerToOperaGxZip,
    repairMissingSoundFilesInTempProject,
    selectStudentGameMakerSource,
  } = await import("../src/lib/gxgames/gamemaker-packager");
  const {
    buildGxGamesUniqueTitle,
    GX_GAMES_MAX_TITLE_LENGTH,
    incrementGxGamesVersion,
    SpckGxGamesDeployer,
  } = await import("../src/lib/gxgames/spck-gxgames-deployer");
  const { computeDriveUploadTimeoutMs } = await import("../src/lib/playwright/spck-drive-uploader");
  const {
    closeDb,
    computeSpckContentHash,
    demoDayRepo,
    getDb,
    spckSessionRepo,
    spckUploadRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const { inspectClassDemoDayState } = await import("../src/lib/demo-day/demo-day-inspector");

  // ---------------------------------------------------------------------------
  // [GX-01] Track Scope (GB/GA/GI ONLY) & gx.games Link Classification
  // ---------------------------------------------------------------------------
  console.log("\n[GX-01] Verifying strict GB/GA/GI scope & LIVE_PRODUCT link classification...");
  {
    const allowed = [
      ["VT-C4K-GB43", "GB - [Game Creator] Level Basic"],
      ["VT-C4K-GA38", "GA - [Game Creator] Level Advanced"],
      ["VT-C4K-GI34", "GI - [Game Creator] Level Intensive"],
      ["GB12", ""],
      ["GA01", ""],
      ["GI99", ""],
    ];
    for (const [cid, cname] of allowed) {
      assert.equal(isGameMakerGxTrack(cid, cname), true, `Server must accept ${cid}`);
      assert.equal(isGameMakerGxClassUi(cid, cname), true, `UI must accept ${cid}`);
    }

    const rejected = [
      ["VT-C4K-GMB01", "GMB - GameMaker"],
      ["VT-C4K-GMA02", "GMA - GameMaker"],
      ["VT-C4K-GMI03", "GMI - GameMaker"],
      ["VT-JSB16", "JSB - Web Developer"],
      ["VT-JSA15", "JSA - Web Developer"],
      ["VT-JSI04", "JSI - Web Developer"],
      ["VT-CSA04", "CSA - Computer Scientist"],
      ["VT-CSI02", "CSI - Computer Scientist"],
      ["VT-CSB01", "CSB - Computer Scientist"],
      ["VT-PTB01", "PTB - App Producer"],
      ["VT-C4K-PTA12", "PTA - App Producer"],
      ["VT-C4K-PTI12", "PTI - App Producer"],
      ["VT-C4K-SB10", "SB - Scratch"],
      ["VT-C4K-SA10", "SA - Scratch"],
      ["VT-C4K-SI10", "SI - Scratch"],
      ["VT-ROB-ARMI13", "ARMI - Robotics"],
      ["VT-ROB-PREB01", "PreB - Robotics"],
      ["VT-ROB-SEMIA05", "SemiA - Robotics"],
    ];
    for (const [cid, cname] of rejected) {
      assert.equal(isGameMakerGxTrack(cid, cname), false, `Server must reject ${cid}`);
      assert.equal(isGameMakerGxClassUi(cid, cname), false, `UI must reject ${cid}`);
    }

    const srvCls = classifySpckRelatedLink({
      name: "Link Chơi Game GX.games (Minh Anh)",
      url: "https://gx.games/games/abc123",
    });
    assert.equal(srvCls.category, "LIVE_PRODUCT");
    const uiCls = classifyUiLinkCategory("https://gx.games/games/abc123");
    assert.equal(uiCls.category, "LIVE_PRODUCT");

    // Verify helper pure functions (GX Dev maxLength <= 50, no []/() brackets, no duplicated student name)
    assert.equal(GX_GAMES_MAX_TITLE_LENGTH, 50);
    const t0 = buildGxGamesUniqueTitle({
      classId: "VT-C4K-GA38",
      projectTitle: "Space Shooter",
      fullName: "Nguyễn Ngọc Minh Anh",
      studentId: "stu-1",
      attempt: 0,
    });
    assert.equal(t0, "GA38 - Space Shooter - Minh Anh");
    assert.ok(t0.length <= 50 && !/[\[\]()]/.test(t0));

    const t1 = buildGxGamesUniqueTitle({
      classId: "VT-C4K-GA38",
      projectTitle: "Space Shooter",
      fullName: "Nguyễn Ngọc Minh Anh",
      studentId: "stu-1",
      attempt: 1,
    });
    assert.match(t1, /^GA38 - Space Shooter - Minh Anh [A-F0-9]{4}$/);
    assert.ok(t1.length <= 50 && !/[\[\]()]/.test(t1));

    // Real GI34 student titles that already include "- <FullName>" must NOT duplicate student name & must stay <= 50
    const gi34Samples = [
      ["Game Khám Phá Mê Cung 2D - Bùi Đăng Khoa", "Bùi Đăng Khoa", "GI34 - Game Khám Phá Mê Cung 2D - Đăng Khoa"],
      ["Platformer run - Đỗ Tấn Phát", "Đỗ Tấn Phát", "GI34 - Platformer run - Tấn Phát"],
      ["MidNight Terminal - Phạm Phú Quang", "Phạm Phú Quang", "GI34 - MidNight Terminal - Phú Quang"],
      ["plants vs zombie demo - Lê Thế Khải - Nguyễn Hoàng Nhật Vũ", "Nguyễn Hoàng Nhật Vũ", ""],
    ];
    for (const [proj, full, exactExpected] of gi34Samples) {
      const built = buildGxGamesUniqueTitle({
        classId: "VT-C4K-GI34",
        projectTitle: proj,
        fullName: full,
        studentId: `stu-${full}`,
      });
      assert.ok(built.length <= 50, `Title '${built}' must be <= 50 chars`);
      assert.equal(/[\[\]()]/.test(built), false, `Title '${built}' must not contain brackets`);
      if (exactExpected) {
        assert.equal(built, exactExpected);
      }
      const alnum = buildGxGamesUniqueTitle({
        classId: "VT-C4K-GI34",
        projectTitle: proj,
        fullName: full,
        studentId: `stu-${full}`,
        charMode: "ascii_alnum",
        maxLength: 32,
      });
      assert.ok(alnum.length <= 32, `Shrunk alnum title '${alnum}' must be <= 32 chars`);
      assert.match(alnum, /^[A-Za-z0-9 ]+$/, `ascii_alnum title '${alnum}' must be strictly alphanumeric + space`);
    }

    assert.equal(incrementGxGamesVersion(""), "1.0.0.0");
    assert.equal(incrementGxGamesVersion("1.0.0.0"), "1.0.1.0");
    assert.equal(incrementGxGamesVersion("1.0.5.0"), "1.0.6.0");

    // Verify Google Drive upload timeout scales with file size while keeping small files at 45s
    const smallTmp = path.join(tmpRoot, "drive_small_1mb.bin");
    const big70Tmp = path.join(tmpRoot, "drive_big_70mb.bin");
    const huge200Tmp = path.join(tmpRoot, "drive_huge_200mb.bin");
    fs.writeFileSync(smallTmp, Buffer.alloc(1024));
    fs.writeFileSync(big70Tmp, "");
    fs.truncateSync(big70Tmp, 70 * 1024 * 1024);
    fs.writeFileSync(huge200Tmp, "");
    fs.truncateSync(huge200Tmp, 200 * 1024 * 1024);
    assert.equal(computeDriveUploadTimeoutMs([smallTmp]), 45_000, "Small 1-file upload must keep 45s baseline");
    assert.equal(computeDriveUploadTimeoutMs([big70Tmp]), 207_000, "70 MB zip must get ~207s upload budget");
    assert.equal(computeDriveUploadTimeoutMs([huge200Tmp]), 420_000, "200 MB upload must clamp at 420s cap");
    fs.unlinkSync(smallTmp);
    fs.unlinkSync(big70Tmp);
    fs.unlinkSync(huge200Tmp);

    console.log("  [PASS] [GX-01] Track scope & link classification verified.");
  }

  // Start local mock Opera OAuth2 + api.gx.games server for [GX-02] and [GX-04]
  const mockBackend = startMockGxBackend();
  await new Promise<void>((resolve) => mockBackend.server.listen(0, "127.0.0.1", resolve));
  const mockAddr = mockBackend.server.address() as { port: number };
  const mockBaseUrl = `http://127.0.0.1:${mockAddr.port}`;
  const testOAuthPort = 54891;
  process.env.MINDX_GXGAMES_OAUTH_BASE_URL = mockBaseUrl;
  process.env.MINDX_GXGAMES_API_BASE_URL = mockBaseUrl;
  process.env.MINDX_GXGAMES_OAUTH_PORT = String(testOAuthPort);

  try {
    // -------------------------------------------------------------------------
    // [GX-02] OAuth2 127.0.0.1 Callback, CSRF State Guard, Redaction & .gitignore
    // -------------------------------------------------------------------------
    console.log("\n[GX-02] Verifying OAuth2 callback security, token isolation & .gitignore...");
    {
      const gitignore = fs.readFileSync(path.join(root, ".gitignore"), "utf8");
      assert.ok(gitignore.includes("/data/config/gxgames_auth.json"), ".gitignore must block gxgames_auth.json");
      assert.ok(
        gitignore.includes("/data/config/gxgames_guest_licence.plist"),
        ".gitignore must block gxgames_guest_licence.plist"
      );

      // Direct RFC 7636 PKCE helper validation
      const pkceSample = generatePkcePair();
      assert.equal(pkceSample.codeChallengeMethod, "S256");
      assert.match(pkceSample.codeVerifier, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(
        crypto.createHash("sha256").update(pkceSample.codeVerifier).digest("base64url"),
        pkceSample.codeChallenge,
        "PKCE S256 challenge must equal base64url(SHA256(verifier))"
      );

      clearGxGamesAuth();
      // 1. Simulate OAuth error callback, verify full non-truncated HTML, then concurrent retry (must NOT hit EADDRINUSE)
      const firstLogin = await startInteractiveOAuthLogin();
      const firstUrl = new URL(firstLogin.authorizeUrl);
      const firstState = firstUrl.searchParams.get("state") || "";
      const errCbRes = await fetch(
        `http://127.0.0.1:${testOAuthPort}/?error=access_denied&state=${encodeURIComponent(firstState)}`
      );
      const errCbHtml = await errCbRes.text();
      assert.equal(errCbRes.status, 400, "Error callback without code must return HTTP 400");
      assert.ok(errCbHtml.includes("</html>") && errCbHtml.includes("access_denied"), "Error callback HTML must be complete and non-truncated");
      assert.equal(getPublicGxGamesAuthStatus().authenticated, false);

      // 2. Concurrent startInteractiveOAuthLogin() calls must serialize cleanly without EADDRINUSE
      const [, loginStart] = await Promise.all([
        startInteractiveOAuthLogin(),
        startInteractiveOAuthLogin(),
      ]);
      const authUrl = new URL(loginStart.authorizeUrl);
      const validState = authUrl.searchParams.get("state") || "";
      const codeChallenge = authUrl.searchParams.get("code_challenge") || "";
      const codeChallengeMethod = authUrl.searchParams.get("code_challenge_method") || "";
      assert.ok(validState.length >= 16, "OAuth state must be random hex");
      assert.match(codeChallenge, /^[A-Za-z0-9_-]{43}$/, "OAuth authorize URL must include S256 code_challenge");
      assert.equal(codeChallengeMethod, "S256", "OAuth authorize URL must specify code_challenge_method=S256");
      assert.equal(
        JSON.stringify(loginStart).includes("code_verifier") ||
          JSON.stringify(loginStart).includes("codeVerifier"),
        false,
        "startInteractiveOAuthLogin must NEVER return code_verifier to caller"
      );
      assert.ok(
        loginStart.authorizeUrl.includes("scope=https://api.gx.games/gamedev:write+https://api.gx.games/gamedev:read"),
        "OAuth scope must preserve + separator expected by Opera OAuth2"
      );
      mockBackend.setExpectedCodeChallenge(codeChallenge);

      // 3. Favicon request returns 204 and keeps callback server active
      const favRes = await fetch(`http://127.0.0.1:${testOAuthPort}/favicon.ico`);
      assert.equal(favRes.status, 204, "/favicon.ico must return HTTP 204");

      // 4. Tampered state MUST be rejected (HTTP 400) and leave user unauthenticated
      const badRes = await fetch(`http://127.0.0.1:${testOAuthPort}/?code=fake_code&state=tampered`);
      const badHtml = await badRes.text();
      assert.equal(badRes.status, 400, "Mismatched state must return HTTP 400");
      assert.ok(badHtml.includes("</html>"), "State-mismatch HTML must be complete");
      assert.equal(getPublicGxGamesAuthStatus().authenticated, false);

      // 5. Duplicate concurrent valid callbacks: only 1 redeems the code (200), duplicate gets 409
      const tokenCountBefore = mockBackend.getTokenIssueCount();
      mockBackend.setTokenDelayMs(150);
      const cbUrl = `http://127.0.0.1:${testOAuthPort}/?code=valid_code_123&state=${encodeURIComponent(validState)}`;
      const firstValidPromise = fetch(cbUrl);
      await new Promise((r) => setTimeout(r, 30));
      const dupValidRes = await fetch(cbUrl);
      const okRes = await firstValidPromise;
      mockBackend.setTokenDelayMs(0);
      mockBackend.setExpectedCodeChallenge(null);

      const okHtml = await okRes.text();
      const dupHtml = await dupValidRes.text();
      assert.equal(okRes.status, 200, "Valid OAuth callback must return HTTP 200");
      assert.ok(okHtml.includes("</html>") && okHtml.includes("thành công"), "Success callback HTML must be complete");
      assert.equal(okHtml.includes("mock_gx_access_tok"), false, "Success HTML must not leak token");
      assert.equal(dupValidRes.status, 409, "Duplicate in-flight callback must return HTTP 409");
      assert.ok(dupHtml.includes("</html>"), "Duplicate callback HTML must be complete");
      assert.equal(
        mockBackend.getTokenIssueCount() - tokenCountBefore,
        1,
        "Single-use authorization code must only be exchanged once"
      );

      const pubStatus = getPublicGxGamesAuthStatus();
      assert.equal(pubStatus.authenticated, true);
      assert.equal(pubStatus.selectedStudioId, "studio-mindx-1");
      assert.equal(pubStatus.studios.length, 2);
      assert.equal(
        JSON.stringify(pubStatus).includes("mock_gx_access_tok"),
        false,
        "Public auth status must NEVER expose accessToken"
      );
      assert.equal(
        JSON.stringify(pubStatus).includes("mock_gx_refresh_tok"),
        false,
        "Public auth status must NEVER expose refreshToken"
      );

      const stored = readStoredGxGamesAuth();
      assert.ok(stored?.accessToken.includes("mock_gx_access_tok"));
      assert.ok(fs.existsSync(path.join(tmpConfigDir, "gxgames_auth.json")));

      // Redaction check (including code_verifier)
      const redacted = redactSecrets(
        `Auth failed Authorization: Bearer ${stored!.accessToken} ?code=oauth_code_999&code_verifier=pkce_secret_verifier_12345&refresh_token=${stored!.refreshToken} {"code_verifier":"pkce_json_secret_999"}`,
        [stored!.accessToken, stored!.refreshToken || ""]
      );
      assert.equal(redacted.includes("mock_gx_access_tok"), false);
      assert.equal(redacted.includes("mock_gx_refresh_tok"), false);
      assert.equal(redacted.includes("oauth_code_999"), false);
      assert.equal(redacted.includes("pkce_secret_verifier_12345"), false);
      assert.equal(redacted.includes("pkce_json_secret_999"), false);

      setSelectedGxGamesStudio("studio-mindx-2", "MindX Showcase 2026");
      assert.equal(getPublicGxGamesAuthStatus().selectedStudioId, "studio-mindx-2");
      setSelectedGxGamesStudio("studio-mindx-1", "MindX Game Studio");

      console.log("  [PASS] [GX-02] OAuth2 callback, CSRF state guard & secret protection verified.");
    }

    // -------------------------------------------------------------------------
    // [GX-03] Local Packager: Zip Slip, Symlink, Silent WAV Repair & Real Igor Build
    // -------------------------------------------------------------------------
    console.log("\n[GX-03] Verifying Zip Slip guard, silent-WAV auto-repair & real Igor.exe compile...");
    {
      // 1. Zip Slip rejection (patch raw ZIP headers so ../ survives AdmZip's write sanitizer)
      const evilYyz = path.join(tmpRoot, "evil_slip.yyz");
      const evilZip = new AdmZip();
      evilZip.addFile("game.yyp", Buffer.from("{}", "utf8"));
      evilZip.addFile("AA/escape.txt", Buffer.from("pwned", "utf8"));
      const rawEvilBuf = evilZip.toBuffer();
      const needle = Buffer.from("AA/escape.txt", "utf8");
      const replacement = Buffer.from("../escape.txt", "utf8");
      let offset = 0;
      let patchedCount = 0;
      while ((offset = rawEvilBuf.indexOf(needle, offset)) !== -1) {
        replacement.copy(rawEvilBuf, offset);
        offset += replacement.length;
        patchedCount++;
      }
      assert.ok(patchedCount >= 2, "Must patch both local header and central directory");
      fs.writeFileSync(evilYyz, rawEvilBuf);
      assert.throws(
        () =>
          extractOrStageGameMakerProject(
            {
              kind: "yyz",
              fullPath: evilYyz,
              relPath: "evil_slip.yyz",
              depth: 0,
              inDraft: false,
              mtimeMs: Date.now(),
              sizeBytes: rawEvilBuf.length,
            },
            path.join(tmpRoot, "slip_out")
          ),
        /Zip Slip|vượt cấp|thoát khỏi/i,
        "Zip Slip must be rejected"
      );

      // 2. Empty soundFile repair on temp copy preserving original .yyz SHA-256 + real Igor.exe compile
      const toolchain = detectLocalGameMakerToolchain();
      const synthStudentDir = path.join(tmpRoot, "stu_synth_gm");
      fs.mkdirSync(synthStudentDir, { recursive: true });
      const synthYyzPath = path.join(synthStudentDir, "demo_empty_sound.yyz");

      if (toolchain.installed && toolchain.projectToolPath) {
        // Scaffold a 100% schema-valid LTS 2026 blank project via ProjectTool.exe, inject 1 empty sound, and zip into .yyz
        const scaffoldDir = path.join(tmpRoot, "scaffold_gm");
        fs.mkdirSync(scaffoldDir, { recursive: true });
        const ptRes = spawnSync(
          toolchain.projectToolPath,
          ["PROJECT", "NEW", "NAME=SynthGxTest", `DESTINATION=${scaffoldDir}`],
          { encoding: "utf8", windowsHide: true, timeout: 30_000 }
        );
        assert.equal(
          ptRes.status,
          0,
          `ProjectTool PROJECT NEW failed: ${ptRes.stderr || ptRes.stdout}`
        );

        // Locate generated .yyp inside scaffoldDir
        const findYyp = (d: string): string => {
          for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isFile() && e.name.toLowerCase().endsWith(".yyp")) return p;
            if (e.isDirectory()) {
              const sub = findYyp(p);
              if (sub) return sub;
            }
          }
          return "";
        };
        const genYypPath = findYyp(scaffoldDir);
        assert.ok(genYypPath, "ProjectTool must create a .yyp file");
        const genProjRoot = path.dirname(genYypPath);
        const genYypName = path.basename(genYypPath);
        const genProjStem = path.parse(genYypName).name;

        // Inject Room1 + an empty sound resource (student forgot to attach audio file)
        const roomDir = path.join(genProjRoot, "rooms", "Room1");
        fs.mkdirSync(roomDir, { recursive: true });
        fs.writeFileSync(
          path.join(roomDir, "Room1.yy"),
          JSON.stringify({
            $GMRoom: "v1",
            "%Name": "Room1",
            creationCodeFile: "",
            inheritCode: false,
            inheritCreationOrder: false,
            inheritLayers: false,
            instanceCreationOrder: [],
            isDnd: false,
            layers: [
              {
                $GMRBackgroundLayer: "",
                "%Name": "Background",
                animationFPS: 15,
                animationSpeedType: 0,
                colour: 4278190080,
                depth: 100,
                effectEnabled: true,
                effectType: null,
                gridX: 32,
                gridY: 32,
                hierarchyFrozen: false,
                hspeed: 0,
                htiled: false,
                inheritLayerDepth: false,
                inheritLayerSettings: false,
                inheritSubLayers: true,
                inheritVisibility: true,
                layers: [],
                name: "Background",
                properties: [],
                resourceType: "GMRBackgroundLayer",
                resourceVersion: "2.0",
                spriteId: null,
                stretch: false,
                userdefinedAnimFPS: false,
                userdefinedDepth: false,
                visible: true,
                vspeed: 0,
                vtiled: false,
                x: 0,
                y: 0,
              },
            ],
            name: "Room1",
            parent: { name: genProjStem, path: genYypName },
            parentRoom: null,
            physicsSettings: {
              inheritPhysicsSettings: false,
              PhysicsWorld: false,
              PhysicsWorldGravityX: 0,
              PhysicsWorldGravityY: 10,
              PhysicsWorldPixToMetres: 0.1,
            },
            resourceType: "GMRoom",
            resourceVersion: "2.0",
            roomSettings: {
              Height: 540,
              inheritRoomSettings: false,
              persistent: false,
              Width: 960,
            },
            sequenceId: null,
            views: [],
            viewSettings: {
              clearDisplayBuffer: true,
              clearViewBackground: false,
              enableViews: false,
              inheritViewSettings: false,
            },
            volume: 1,
          }),
          "utf8"
        );

        const sndDir = path.join(genProjRoot, "sounds", "snd_empty_test");
        fs.mkdirSync(sndDir, { recursive: true });
        fs.writeFileSync(
          path.join(sndDir, "snd_empty_test.yy"),
          JSON.stringify({
            $GMSound: "v2",
            "%Name": "snd_empty_test",
            audioGroupId: { name: "audiogroup_default", path: "audiogroups/audiogroup_default" },
            bitDepth: 1,
            channelFormat: 0,
            compression: 0,
            compressionQuality: 4,
            conversionMode: 0,
            duration: 0,
            exportDir: "",
            name: "snd_empty_test",
            parent: { name: genProjStem, path: genYypName },
            preload: false,
            resourceType: "GMSound",
            resourceVersion: "2.0",
            sampleRate: 44100,
            soundFile: "",
            volume: 1,
          }),
          "utf8"
        );
        // Register Room1 & empty sound in .yyp resources + RoomOrderNodes
        const rawYyp = fs.readFileSync(genYypPath, "utf8");
        let patchedYyp = rawYyp.replace(
          /"resources"\s*:\s*\[/,
          `"resources":[{"id":{"name":"Room1","path":"rooms/Room1/Room1.yy"}},{"id":{"name":"snd_empty_test","path":"sounds/snd_empty_test/snd_empty_test.yy"}},`
        );
        patchedYyp = patchedYyp.replace(
          /"RoomOrderNodes"\s*:\s*\[/,
          `"RoomOrderNodes":[{"roomId":{"name":"Room1","path":"rooms/Room1/Room1.yy"}},`
        );
        fs.writeFileSync(genYypPath, patchedYyp, "utf8");

        const sz = new AdmZip();
        const addDirToZip = (dir: string, relBase: string) => {
          for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const fp = path.join(dir, e.name);
            const rel = relBase ? `${relBase}/${e.name}` : e.name;
            if (e.isDirectory()) {
              addDirToZip(fp, rel);
            } else if (e.isFile()) {
              sz.addFile(rel, fs.readFileSync(fp));
            }
          }
        };
        addDirToZip(genProjRoot, "");
        sz.writeZip(synthYyzPath);

        const origHash = sha256File(synthYyzPath);
        const packaged = await packageGameMakerToOperaGxZip({
          studentFolderPath: synthStudentDir,
          timeoutMs: 120_000,
        });
        assert.equal(sha256File(synthYyzPath), origHash, "Original student .yyz must NEVER be mutated");
        assert.equal(packaged.patchedSoundsCount, 1, "Empty soundFile must be auto-repaired in temp copy");
        assert.ok(packaged.zipBuffer.length > 10_000, "Compiled OperaGX zip must be non-empty");
        const outEntries = new AdmZip(packaged.zipBuffer).getEntries().map((e) => e.entryName);
        assert.ok(outEntries.includes("index.html"), "Output zip must contain index.html");
        assert.ok(outEntries.includes("runner.wasm"), "Output zip must contain runner.wasm");
        assert.ok(outEntries.includes("game.unx"), "Output zip must contain game.unx");
        console.log(
          `  [PASS] [GX-03] Real Igor.exe build + silent-WAV auto-repair PASS (${(
            packaged.zipSizeBytes /
            (1024 * 1024)
          ).toFixed(2)} MB in ${(packaged.compileMs / 1000).toFixed(1)}s).`
        );
      } else {
        const tempProj = path.join(tmpRoot, "offline_snd_test");
        fs.mkdirSync(path.join(tempProj, "sounds", "snd_blank"), { recursive: true });
        fs.writeFileSync(
          path.join(tempProj, "sounds", "snd_blank", "snd_blank.yy"),
          JSON.stringify({ name: "snd_blank", soundFile: "" }),
          "utf8"
        );
        const rep = repairMissingSoundFilesInTempProject(tempProj);
        assert.equal(rep.patchedCount, 1);
        assert.ok(fs.existsSync(path.join(tempProj, "sounds", "snd_blank", "snd_blank.wav")));
        console.log("  [PASS] [GX-03] Packager guards & silent-WAV repair verified (no local Igor).");
      }
    }

    // -------------------------------------------------------------------------
    // [GX-04] SpckGxGamesDeployer E2E against Mock API + TEMP SQLite
    // -------------------------------------------------------------------------
    console.log("\n[GX-04] Verifying SpckGxGamesDeployer E2E (create, fast-skip, version reuse, 401 refresh, Rule 4, error isolation)...");
    {
      const classId = "VT-C4K-GA38";
      studentRepo.upsert({
        studentId: "stu-ga-1",
        classId,
        fullName: "Nguyễn Ngọc Minh Anh",
        isActive: 1,
      });
      studentRepo.upsert({
        studentId: "stu-ga-2",
        classId,
        fullName: "Trần Quốc Bảo",
        isActive: 1,
      });

      const stu1Dir = path.join(tmpRoot, "GA38", "Minh_Anh");
      const stu2Dir = path.join(tmpRoot, "GA38", "Quoc_Bao");
      fs.mkdirSync(stu1Dir, { recursive: true });
      fs.mkdirSync(stu2Dir, { recursive: true });

      const dummyYyz = new AdmZip();
      dummyYyz.addFile("game.yyp", Buffer.from('{"name":"TestGame"}', "utf8"));
      dummyYyz.writeZip(path.join(stu1Dir, "space_game.yyz"));
      dummyYyz.writeZip(path.join(stu2Dir, "platformer.yyz"));

      const defaultLogoPath = path.join(root, "data", "config", "default-spck-thumbnail.png");
      const baseRec1 = {
        classId,
        studentId: "stu-ga-1",
        localFolderPath: stu1Dir,
        matchScore: 1,
        isConfirmedByTeacher: 1,
        projectTitle: "Space Shooter",
        baseProjectTitle: "Space Shooter",
        thumbnailPath: defaultLogoPath, // 1024x682 (3:2) -> must auto-normalize to exact 16:9!
        screenshotsJson: "[]",
        attachmentsJson: JSON.stringify([path.join(stu1Dir, "space_game.yyz")]),
        youtubeUrlsJson: "[]",
        relatedLinksJson: JSON.stringify([
          { name: "Thư mục Google Drive", url: "https://drive.google.com/drive/folders/abc123" },
        ]),
        teacherComment: "Sản phẩm tốt.",
        status: "WAITING_APPROVAL" as const,
      };
      spckUploadRepo.upsert(baseRec1);
      spckUploadRepo.upsert({
        ...baseRec1,
        studentId: "stu-ga-2",
        localFolderPath: stu2Dir,
        projectTitle: "Platformer Hero",
        baseProjectTitle: "Platformer Hero",
        attachmentsJson: JSON.stringify([path.join(stu2Dir, "platformer.yyz")]),
      });

      // Seed an APPROVED Session 12 draft for stu-ga-1 to verify Rule 4 preservation!
      const approvedHash = computeSpckContentHash(baseRec1);
      spckSessionRepo.getOrInitSessionDraft(classId, "stu-ga-1", 12, "Nguyễn Ngọc Minh Anh");
      getDb()
        .prepare(
          `UPDATE spck_session_submissions
           SET draftStatus = 'APPROVED',
               approvedContentHash = ?,
               teacherComment = 'Nhận xét đã duyệt B12.'
           WHERE classId = ? AND studentId = ? AND sessionNumber = 12`
        )
        .run(approvedHash, classId, "stu-ga-1");

      // Reject non-GB/GA/GI class
      await assert.rejects(
        () =>
          SpckGxGamesDeployer.deployClassGameMakerToGxGames({
            classId: "VT-JSB16",
            studioId: "studio-mindx-1",
          }),
        /chỉ áp dụng cho các lớp GameMaker \(GB, GA, GI\)/i
      );

      let packagerCalls = 0;
      const fakeBundle = makeFakeValidBundleZip();
      const mockPackager = async (opts: { studentFolderPath: string }) => {
        packagerCalls++;
        if (opts.studentFolderPath === stu2Dir && packagerCalls === 2) {
          throw new Error("Lỗi cú pháp GML tại obj_player dòng 12");
        }
        return {
          zipBuffer: fakeBundle,
          zipFileName: "game.zip",
          zipSizeBytes: fakeBundle.length,
          sourceRelPath: path.basename(
            selectStudentGameMakerSource(opts.studentFolderPath)?.relPath || "game.yyz"
          ),
          patchedSoundsCount: 1,
          patchedSoundNames: ["snd_win"],
          compileMs: 123,
        };
      };

      // Force name_taken once + 401 refresh once during first deploy!
      mockBackend.setForceNameTakenOnce(true);
      mockBackend.setForce401Once(true);

      const run1 = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
        classId,
        studioId: "studio-mindx-1",
        sessionNumber: 13,
        packagerFn: mockPackager,
      });

      // stu-ga-1 succeeds despite 401 + game_name_taken; stu-ga-2 fails cleanly in isolation!
      assert.equal(run1.deployedStudentsCount, 1);
      assert.equal(run1.failedStudentsCount, 1);
      assert.equal(run1.totalPatchedSoundsCount, 1);
      assert.ok(mockBackend.getRefreshCount() >= 1, "401 must trigger automatic refresh_token");

      const r1Stu1 = run1.results.find((r) => r.studentId === "stu-ga-1");
      assert.equal(r1Stu1?.status, "SUCCESS");
      assert.equal(r1Stu1?.version, "1.0.0.0");
      assert.ok(r1Stu1?.liveGameUrl?.startsWith("https://gx.games/games/gxm-"));
      const mockGame = mockBackend.games.get(r1Stu1!.gameId!);
      assert.equal(mockGame?.published, true);
      assert.deepEqual(
        mockGame?.lastCoverDims,
        { w: 960, h: 540 },
        "3:2 MindX Logo must be normalized to exact 16:9 960x540 PNG"
      );

      // Verify SQLite persistence + Drive link preserved + Rule 4 Session 12 APPROVED untouched!
      const dbStu1 = spckUploadRepo.findOne(classId, "stu-ga-1");
      assert.equal(dbStu1?.gxGamesGameId, r1Stu1?.gameId);
      assert.equal(dbStu1?.gxGamesLastVersion, "1.0.0.0");
      assert.ok(Boolean(dbStu1?.lastGxGamesDeployedDigest));
      const linksStu1 = JSON.parse(dbStu1?.relatedLinksJson || "[]") as Array<{ url: string }>;
      assert.equal(linksStu1[0].url, r1Stu1?.liveGameUrl);
      assert.ok(linksStu1.some((l) => l.url.includes("drive.google.com")));

      const sess12After = spckSessionRepo.findOne(classId, "stu-ga-1", 12);
      assert.equal(
        sess12After?.draftStatus,
        "APPROVED",
        "Rule 4: Session 12 APPROVED status must remain intact"
      );

      // Repeat deploy for stu-ga-1 without changes -> FAST SKIP (0 packager calls)
      const callsBeforeSkip = packagerCalls;
      const run2 = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
        classId,
        studioId: "studio-mindx-1",
        studentIds: ["stu-ga-1"],
        packagerFn: mockPackager,
      });
      assert.equal(run2.skippedUnchangedCount, 1);
      assert.equal(run2.deployedStudentsCount, 0);
      assert.equal(packagerCalls, callsBeforeSkip, "Fast-skip must not invoke packager");

      // Edit student file -> reuses SAME gameId + recovers from version_number_too_low!
      fs.writeFileSync(path.join(stu1Dir, "notes.txt"), "Updated v2", "utf8");
      mockBackend.setForceVersionTooLowOnce(true);
      const run3 = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
        classId,
        studioId: "studio-mindx-1",
        studentIds: ["stu-ga-1"],
        packagerFn: mockPackager,
      });
      assert.equal(run3.deployedStudentsCount, 1);
      const r3Stu1 = run3.results[0];
      assert.equal(r3Stu1.gameId, r1Stu1?.gameId, "Must reuse same gameId across sessions");
      assert.equal(r3Stu1.version, "1.0.6.0", "Must recover from version_number_too_low using server version");

      // Verify single-flight refresh lock collapses parallel refresh calls into 1 token request
      const refBefore = mockBackend.getRefreshCount();
      const [tokA, tokB, tokC] = await Promise.all([
        getValidGxGamesAccessToken({ forceRefresh: true }),
        getValidGxGamesAccessToken({ forceRefresh: true }),
        getValidGxGamesAccessToken({ forceRefresh: true }),
      ]);
      assert.equal(tokA, tokB);
      assert.equal(tokB, tokC);
      assert.equal(
        mockBackend.getRefreshCount() - refBefore,
        1,
        "Parallel token refreshes must collapse to 1 single-flight call"
      );

      // Verify pre-check MAX_SPCK_RELATED_LINKS fails BEFORE packager & BEFORE creating orphan game
      const stu3Dir = path.join(tmpRoot, "GA38", "Max_Links");
      fs.mkdirSync(stu3Dir, { recursive: true });
      dummyYyz.writeZip(path.join(stu3Dir, "max_links.yyz"));
      studentRepo.upsert({
        studentId: "stu-ga-3",
        classId,
        fullName: "Võ Gia Khánh",
        isActive: 1,
      });
      spckUploadRepo.upsert({
        ...baseRec1,
        studentId: "stu-ga-3",
        localFolderPath: stu3Dir,
        projectTitle: "Five Links Game",
        baseProjectTitle: "Five Links Game",
        relatedLinksJson: JSON.stringify([
          { name: "Link 1", url: "https://example.com/1" },
          { name: "Link 2", url: "https://example.com/2" },
          { name: "Link 3", url: "https://example.com/3" },
          { name: "Link 4", url: "https://example.com/4" },
          { name: "Link 5", url: "https://example.com/5" },
        ]),
      });
      const packCallsBeforeMax5 = packagerCalls;
      const gamesBeforeMax5 = mockBackend.games.size;
      const runMax5 = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
        classId,
        studioId: "studio-mindx-1",
        studentIds: ["stu-ga-3"],
        packagerFn: mockPackager,
      });
      assert.equal(runMax5.failedStudentsCount, 1);
      assert.match(runMax5.results[0].errorMessage || "", /tối đa 5 link/i);
      assert.equal(packagerCalls, packCallsBeforeMax5, "Pre-check must fail before invoking packager");
      assert.equal(mockBackend.games.size, gamesBeforeMax5, "Pre-check must NOT create orphan remote game");

      // Verify 401 retry on multipart uploadGameBundle sends fresh non-empty FormData
      fs.writeFileSync(path.join(stu1Dir, "notes.txt"), "Updated v3 for multipart 401 retry", "utf8");
      mockBackend.setForceBundle401Once(true);
      const runMultipart401 = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
        classId,
        studioId: "studio-mindx-1",
        studentIds: ["stu-ga-1"],
        packagerFn: mockPackager,
      });
      assert.equal(runMultipart401.deployedStudentsCount, 1, "Multipart 401 retry must succeed with fresh FormData");

      // Verify clear Vietnamese error surfaces for max_games_limit_reached & sign_up_not_completed
      mockBackend.setForceMaxGames(true);
      const runMax = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
        classId,
        studioId: "studio-mindx-1",
        studentIds: ["stu-ga-2"],
        packagerFn: mockPackager,
      });
      assert.equal(runMax.failedStudentsCount, 1);
      assert.match(runMax.results[0].errorMessage || "", /giới hạn số lượng game/i);

      mockBackend.setForceSignupIncomplete(true);
      const runSignup = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
        classId,
        studioId: "studio-mindx-1",
        studentIds: ["stu-ga-2"],
        packagerFn: mockPackager,
      });
      assert.equal(runSignup.failedStudentsCount, 1);
      assert.match(runSignup.results[0].errorMessage || "", /dev\.gx\.games/i);

      // Verify automatic fallback for invalid_characters_in_name (unicode -> ascii_dash -> ascii_alnum) + game_name_too_long (50 -> 40)
      const stu4Dir = path.join(tmpRoot, "GA38", "Dang_Khoa");
      fs.mkdirSync(stu4Dir, { recursive: true });
      dummyYyz.writeZip(path.join(stu4Dir, "me_cung.yyz"));
      studentRepo.upsert({
        studentId: "stu-ga-4",
        classId,
        fullName: "Bùi Đăng Khoa",
        isActive: 1,
      });
      spckUploadRepo.upsert({
        ...baseRec1,
        studentId: "stu-ga-4",
        localFolderPath: stu4Dir,
        projectTitle: "Game Khám Phá Mê Cung 2D - Bùi Đăng Khoa",
        baseProjectTitle: "Game Khám Phá Mê Cung 2D - Bùi Đăng Khoa",
        relatedLinksJson: "[]",
      });
      mockBackend.setForceStrictAsciiNameOnce(true);
      mockBackend.setForceStrictAlnumNameOnce(true);
      mockBackend.setForceMaxLen40Once(true);
      let runTitleFallback;
      try {
        runTitleFallback = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
          classId,
          studioId: "studio-mindx-1",
          studentIds: ["stu-ga-4"],
          packagerFn: mockPackager,
        });
      } finally {
        mockBackend.setForceStrictAsciiNameOnce(false);
        mockBackend.setForceStrictAlnumNameOnce(false);
        mockBackend.setForceMaxLen40Once(false);
      }
      assert.equal(runTitleFallback.deployedStudentsCount, 1, "Title char & length fallback must recover cleanly");
      const fallbackGame = mockBackend.games.get(runTitleFallback.results[0].gameId!);
      assert.ok(fallbackGame && fallbackGame.title.length <= 40, "Recovered title must fit <= 40 chars");
      assert.match(fallbackGame!.title, /^[A-Za-z0-9 ]+$/, "Recovered title must downgrade cleanly to ascii_alnum");

      // Verify automatic unpin of stale Demo Day `.yyz`/`.yyp` & outdated GX.games overrides (v3.9.15+)
      {
        const stu5Dir = path.join(tmpRoot, "GA38", "Nhat_Khang");
        fs.mkdirSync(stu5Dir, { recursive: true });
        dummyYyz.writeZip(path.join(stu5Dir, "spck Khang.yyz"));
        studentRepo.upsert({
          studentId: "stu-ga-5",
          classId,
          fullName: "Võ Hải Nhật Khang",
          isActive: 1,
        });
        spckUploadRepo.upsert({
          ...baseRec1,
          studentId: "stu-ga-5",
          localFolderPath: stu5Dir,
          projectTitle: "Game Lost Realm - Võ Hải Nhật Khang",
          baseProjectTitle: "Game Lost Realm - Võ Hải Nhật Khang",
          relatedLinksJson: "[]",
        });

        // Seed Demo Day session with stale `.yyz` pin for stu-ga-5 + `.exe` pin for stu-ga-4 + `.yyz` pin for unchanged stu-ga-1
        demoDayRepo.upsert({
          classId,
          order: ["stu-ga-5", "stu-ga-1", "stu-ga-4"],
          currentStudentId: "stu-ga-5",
          completedStudentIds: ["stu-ga-4"],
          overrides: {
            "stu-ga-5": {
              slideUrl: "https://canva.link/khang-slide",
              productRelPath: "spck Khang.yyz",
              customTitle: "Lost Realm Demo",
            },
            "stu-ga-1": {
              slideUrl: "https://canva.link/minh-anh-slide",
              productRelPath: "space_game.yyz",
            },
            "stu-ga-4": {
              slideUrl: "https://canva.link/khoa-slide",
              productRelPath: "custom_build.exe",
            },
          },
        });

        // 1. Fresh deploy for stu-ga-5 must auto-unpin `spck Khang.yyz` while preserving slideUrl/customTitle/order/others
        const runUnpinFresh = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
          classId,
          studioId: "studio-mindx-1",
          studentIds: ["stu-ga-5"],
          packagerFn: mockPackager,
        });
        assert.equal(runUnpinFresh.deployedStudentsCount, 1);
        const khangGxUrl = runUnpinFresh.results[0].liveGameUrl!;
        assert.ok(khangGxUrl.startsWith("https://gx.games/games/"));

        const sessAfterFresh = demoDayRepo.findByClass(classId)!;
        const ovAfterFresh = JSON.parse(sessAfterFresh.overridesJson) as Record<
          string,
          { slideUrl?: string; productRelPath?: string; productLiveUrl?: string; customTitle?: string }
        >;
        assert.equal(ovAfterFresh["stu-ga-5"]?.productRelPath, undefined, "Fresh GX deploy must unpin stale .yyz override");
        assert.equal(ovAfterFresh["stu-ga-5"]?.slideUrl, "https://canva.link/khang-slide", "slideUrl must be preserved");
        assert.equal(ovAfterFresh["stu-ga-5"]?.customTitle, "Lost Realm Demo", "customTitle must be preserved");
        assert.equal(ovAfterFresh["stu-ga-1"]?.productRelPath, "space_game.yyz", "Other students must remain untouched");
        assert.equal(ovAfterFresh["stu-ga-4"]?.productRelPath, "custom_build.exe", "Non-.yyz/.yyp pin (.exe) must remain untouched");
        assert.equal(sessAfterFresh.currentStudentId, "stu-ga-5", "currentStudentId must be preserved");
        assert.deepEqual(JSON.parse(sessAfterFresh.orderJson), ["stu-ga-5", "stu-ga-1", "stu-ga-4"], "order must be preserved");

        // Verify Demo Day inspector now picks GAMEMAKER_GX + localFallbackProduct automatically for stu-ga-5
        const demoStateAfterUnpin = await inspectClassDemoDayState(classId);
        const khangDemoItem = demoStateAfterUnpin.students.find((s) => s.studentId === "stu-ga-5");
        assert.equal(khangDemoItem?.product.kind, "GAMEMAKER_GX", "Demo Day must now prioritize GX.games after auto-unpin");
        assert.equal(khangDemoItem?.product.url, khangGxUrl);
        assert.equal(khangDemoItem?.localFallbackProduct?.relPath, "spck Khang.yyz", "Local fallback must appear after auto-unpin");

        // 2. Class-wide / multi-student deploy (including UI batch array) must NOT clear manual `.yyz` pin for unchanged skipped student (stu-ga-1)
        const runClassSkipped = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
          classId,
          studioId: "studio-mindx-1",
          packagerFn: mockPackager,
        });
        assert.ok(runClassSkipped.skippedUnchangedCount >= 1);
        const runMultiBatchSkipped = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
          classId,
          studioId: "studio-mindx-1",
          studentIds: ["stu-ga-1", "stu-ga-5"],
          packagerFn: mockPackager,
        });
        assert.equal(runMultiBatchSkipped.skippedUnchangedCount, 2);
        const ovAfterClassSkip = JSON.parse(demoDayRepo.findByClass(classId)!.overridesJson) as Record<
          string,
          { productRelPath?: string; slideUrl?: string }
        >;
        assert.equal(
          ovAfterClassSkip["stu-ga-1"]?.productRelPath,
          "space_game.yyz",
          "Class-wide / multi-student skippedUnchanged must preserve teacher's intentional local pin"
        );

        // 3. Explicit single-student deploy on unchanged student (stu-ga-1) MUST unpin stale `.yyz`
        const runExplicitSingle = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
          classId,
          studioId: "studio-mindx-1",
          studentIds: ["stu-ga-1"],
          packagerFn: mockPackager,
        });
        assert.equal(runExplicitSingle.skippedUnchangedCount, 1);
        const ovAfterExplicitSingle = JSON.parse(demoDayRepo.findByClass(classId)!.overridesJson) as Record<
          string,
          { productRelPath?: string; slideUrl?: string }
        >;
        assert.equal(
          ovAfterExplicitSingle["stu-ga-1"]?.productRelPath,
          undefined,
          "Explicit single-student GX deploy must unpin stale .yyz override even when bundle unchanged"
        );
        assert.equal(ovAfterExplicitSingle["stu-ga-1"]?.slideUrl, "https://canva.link/minh-anh-slide");

        // 4. Outdated GX.games URL override must be cleared while non-.yyz/.yyp (.exe) is never cleared
        const clearedExe = demoDayRepo.clearStaleGameMakerFileOverride(classId, "stu-ga-4", khangGxUrl);
        assert.equal(clearedExe, false, "Non-.yyz/.yyp override (.exe) must not be cleared");

        demoDayRepo.upsert({
          classId,
          overrides: {
            ...ovAfterExplicitSingle,
            "stu-ga-5": {
              productLiveUrl: "https://gx.games/games/old-deleted-game-id",
            },
          },
        });
        const clearedOldGx = demoDayRepo.clearStaleGameMakerFileOverride(classId, "stu-ga-5", khangGxUrl);
        assert.equal(clearedOldGx, true, "Outdated GX.games URL override must be cleared");
        const ovFinal = JSON.parse(demoDayRepo.findByClass(classId)!.overridesJson) as Record<string, unknown>;
        assert.equal(ovFinal["stu-ga-5"], undefined, "Empty override entry must be pruned cleanly");
      }

      console.log("  [PASS] [GX-04] Deployer E2E, fast-skip, version reuse, 401 refresh, Rule 4 & Demo Day auto-unpin verified.");
    }

    // -------------------------------------------------------------------------
    // [GX-05] Live Next.js (:3095 --webpack) Playwright E2E — Light & Dark WCAG AA
    // -------------------------------------------------------------------------
    console.log("\n[GX-05] Running Live Next.js (:3095 --webpack) Playwright E2E across Light & Dark...");
    {
      // Seed 3 classes in TEMP DB & running_classes.json: GameMaker (GA38), Web (JSB16), App (PTA12)
      fs.writeFileSync(
        tmpRunningClassesPath,
        JSON.stringify(
          [
            {
              classCode: "VT-C4K-GA38",
              courseName: "GA - [Game Creator] Level Advanced (GameMaker Studio 2 & GML)",
              currentSession: 12,
              maxSession: 14,
              status: "RUNNING",
            },
            {
              classCode: "VT-JSB16",
              courseName: "JSB - [Web Developer] Level Basic",
              currentSession: 12,
              maxSession: 14,
              status: "RUNNING",
            },
            {
              classCode: "VT-C4K-PTA12",
              courseName: "PTA - [App Producer] Level Advanced",
              currentSession: 12,
              maxSession: 14,
              status: "RUNNING",
            },
          ],
          null,
          2
        ),
        "utf8"
      );

      studentRepo.upsert({
        studentId: "stu-jsb-1",
        classId: "VT-JSB16",
        fullName: "Lê Hoàng Nam",
        isActive: 1,
      });
      const jsbDir = path.join(tmpRoot, "JSB16", "Hoang_Nam");
      fs.mkdirSync(jsbDir, { recursive: true });
      fs.writeFileSync(path.join(jsbDir, "index.html"), "<h1>Web Demo</h1>", "utf8");
      spckUploadRepo.upsert({
        classId: "VT-JSB16",
        studentId: "stu-jsb-1",
        localFolderPath: jsbDir,
        matchScore: 1,
        isConfirmedByTeacher: 1,
        projectTitle: "My Portfolio",
        baseProjectTitle: "My Portfolio",
        thumbnailPath: "",
        screenshotsJson: "[]",
        attachmentsJson: "[]",
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
        teacherComment: "",
        status: "DRAFT",
      });

      studentRepo.upsert({
        studentId: "stu-pta-1",
        classId: "VT-C4K-PTA12",
        fullName: "Phạm Gia Huy",
        isActive: 1,
      });
      const ptaDir = path.join(tmpRoot, "PTA12", "Gia_Huy");
      fs.mkdirSync(ptaDir, { recursive: true });
      fs.writeFileSync(path.join(ptaDir, "main.py"), "print('hi')", "utf8");
      spckUploadRepo.upsert({
        classId: "VT-C4K-PTA12",
        studentId: "stu-pta-1",
        localFolderPath: ptaDir,
        matchScore: 1,
        isConfirmedByTeacher: 1,
        projectTitle: "Todo App",
        baseProjectTitle: "Todo App",
        thumbnailPath: "",
        screenshotsJson: "[]",
        attachmentsJson: "[]",
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
        teacherComment: "",
        status: "DRAFT",
      });

      // Ensure auth token is stored in tmpConfigDir for E2E status checks
      writeStoredGxGamesAuth({
        accessToken: "e2e_secret_access_token_xyz",
        expiresAt: Date.now() + 3600_000,
        refreshToken: "e2e_secret_refresh_token_xyz",
        profileName: "MindX Teacher Mock",
        selectedStudioId: "studio-mindx-1",
        selectedStudioName: "MindX Game Studio",
        cachedStudios: [
          { studioId: "studio-mindx-1", name: "MindX Game Studio" },
          { studioId: "studio-mindx-2", name: "MindX Showcase 2026" },
        ],
        updatedAt: new Date().toISOString(),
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
            MINDX_GXGAMES_OAUTH_BASE_URL: mockBaseUrl,
            MINDX_GXGAMES_API_BASE_URL: mockBaseUrl,
            MINDX_GXGAMES_OAUTH_PORT: String(testOAuthPort),
          },
          stdio: "pipe",
        }
      );

      const browser = await chromium.launch({ headless: true });
      try {
        await waitForServerReady(`${baseUrl}/api/spck/gxgames-auth`, 100000);

        // API security checks over live Next.js server
        const authApiRes = await fetch(`${baseUrl}/api/spck/gxgames-auth`);
        assert.equal(authApiRes.status, 200);
        const authApiText = await authApiRes.text();
        assert.equal(
          authApiText.includes("e2e_secret_access_token_xyz"),
          false,
          "API must never expose accessToken"
        );
        assert.equal(
          authApiText.includes("e2e_secret_refresh_token_xyz"),
          false,
          "API must never expose refreshToken"
        );

        const nonGmDeployRes = await fetch(`${baseUrl}/api/spck/deploy-gxgames`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ classId: "VT-JSB16" }),
        });
        assert.equal(nonGmDeployRes.status, 400, "Non-GameMaker class must get HTTP 400");

        const gmbDeployRes = await fetch(`${baseUrl}/api/spck/deploy-gxgames`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ classId: "VT-C4K-GMB01" }),
        });
        assert.equal(gmbDeployRes.status, 400, "GMB class must get HTTP 400 (GB/GA/GI only)");

        // Malformed / array JSON body guards
        const arrDeployRes = await fetch(`${baseUrl}/api/spck/deploy-gxgames`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "[]",
        });
        assert.equal(arrDeployRes.status, 400, "Array body on deploy-gxgames must return HTTP 400");
        const arrAuthRes = await fetch(`${baseUrl}/api/spck/gxgames-auth`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "[]",
        });
        assert.equal(arrAuthRes.status, 400, "Array body on gxgames-auth must return HTTP 400");

        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const page = await context.newPage();
        const pageErrors: string[] = [];
        page.on("pageerror", (err) => pageErrors.push(err.message));

        // Track if Bước 1 ever triggers /api/spck/deploy-gxgames
        let gxDeployCalledByStep1 = false;
        page.on("request", (req) => {
          if (req.url().includes("/api/spck/deploy-gxgames")) {
            gxDeployCalledByStep1 = true;
          }
        });

        const parseRgba = (s: string) => {
          const m = s.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
          if (!m) return null;
          return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
        };
        const lum = (c: { r: number; g: number; b: number }) => {
          const lin = (v: number) => {
            const x = v / 255;
            return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
          };
          return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
        };
        const assertWcag = async (label: string, selectors: string[]) => {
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

          for (const s of samples) {
            const fg = parseRgba(s.fg);
            let bg = { r: 255, g: 255, b: 255, a: 1 };
            for (const rawBg of s.bgChain) {
              const parsed = parseRgba(rawBg);
              if (parsed && parsed.a > 0.1) {
                bg = parsed;
                break;
              }
            }
            if (!fg) continue;
            const l1 = Math.max(lum(fg), lum(bg));
            const l2 = Math.min(lum(fg), lum(bg));
            const cr = (l1 + 0.05) / (l2 + 0.05);
            assert.ok(
              cr >= 4.5,
              `[${label}] WCAG AA contrast failed on ${s.sel}: CR=${cr.toFixed(2)} (<4.5), fg=${s.fg}, bg=rgb(${bg.r},${bg.g},${bg.b})`
            );
          }
        };

        // 1. Verify GameMaker class VT-C4K-GA38 shows GX.games standalone buttons & panel (Light + Dark)
        for (const theme of ["light", "dark"] as const) {
          for (const vp of [
            { width: 1280, height: 800 },
            { width: 1440, height: 900 },
          ]) {
            await page.setViewportSize(vp);
            await page.goto(`${baseUrl}/final-project?classId=VT-C4K-GA38&sessionNumber=12`, {
              waitUntil: "load",
            });
            await waitForReactHydrated(page);
            await page.evaluate((th) => {
              document.documentElement.setAttribute("data-theme", th);
              document.documentElement.classList.toggle("dark", th === "dark");
            }, theme);

            await page.locator('[data-testid="spck-gxgames-quick-deploy-btn"]').waitFor({
              state: "visible",
              timeout: 15000,
            });

            // Open Ngăn 2 (Tùy chọn nâng cao) -> check GX.games studio panel
            await page.locator('[data-testid="spck-advanced-tools-toggle"]').click();
            await page.locator('[data-testid="spck-gxgames-panel"]').waitFor({
              state: "visible",
              timeout: 10000,
            });
            await page.locator('[data-testid="spck-gxgames-studio-select"]').waitFor({
              state: "visible",
            });
            await page.locator('[data-testid="spck-gxgames-deploy-all-btn"]').waitFor({
              state: "visible",
            });

            // Expand first student row -> verify per-student GX.games button
            const firstStudentRowToggle = page.locator("tr, div").filter({ hasText: "Nguyễn Ngọc Minh Anh" }).first();
            await firstStudentRowToggle.click().catch(() => {});
            const rowBtn = page.locator('[data-testid="spck-row-gxgames-btn-stu-ga-1"]');
            if ((await rowBtn.count()) > 0 && (await rowBtn.isVisible())) {
              await assertWcag(`${theme}-${vp.width}-row`, [
                '[data-testid="spck-row-gxgames-btn-stu-ga-1"]',
              ]);
            }

            await assertWcag(`${theme}-${vp.width}-gx`, [
              '[data-testid="spck-gxgames-quick-deploy-btn"]',
              '[data-testid="spck-gxgames-deploy-all-btn"]',
              '[data-testid="spck-gxgames-login-btn"]',
            ]);

            const overflow = await page.evaluate(
              () => document.documentElement.scrollWidth - window.innerWidth
            );
            assert.ok(
              overflow <= 1,
              `[${theme}-${vp.width}] Horizontal overflow detected: ${overflow}px`
            );
          }
        }

        // 2. Verify Web class VT-JSB16 & App class VT-C4K-PTA12 HIDE all GX.games controls
        for (const nonGmClass of ["VT-JSB16", "VT-C4K-PTA12"]) {
          await page.goto(`${baseUrl}/final-project?classId=${nonGmClass}&sessionNumber=12`, {
            waitUntil: "load",
          });
          await waitForReactHydrated(page);
          await page.locator('[data-testid="spck-advanced-tools-toggle"]').click();
          await page.locator('[data-testid="spck-advanced-tools-drawer"]').waitFor({
            state: "visible",
            timeout: 10000,
          });
          assert.equal(
            await page.locator('[data-testid="spck-gxgames-quick-deploy-btn"]').count(),
            0,
            `${nonGmClass} must NOT show quick GX.games button`
          );
          assert.equal(
            await page.locator('[data-testid="spck-gxgames-panel"]').count(),
            0,
            `${nonGmClass} must NOT show GX.games panel`
          );
        }

        // 3. Static assertion that Bước 1 (runAutoPrepAfterScan) & handleRefreshSingleStudentAllInOne do NOT invoke GX.games
        const workflowSrc = fs.readFileSync(
          path.join(root, "src/components/final-project/useSpckWorkflow.ts"),
          "utf8"
        );
        const autoPrepIdx = workflowSrc.indexOf("const runAutoPrepAfterScan");
        const autoPrepEnd = workflowSrc.indexOf("const handleMainStep1Sync", autoPrepIdx);
        assert.ok(autoPrepIdx > 0 && autoPrepEnd > autoPrepIdx, "Must locate runAutoPrepAfterScan");
        const autoPrepSlice = workflowSrc.slice(autoPrepIdx, autoPrepEnd);
        assert.equal(
          autoPrepSlice.includes("handleDeployGameMakerToGxGames"),
          false,
          "Bước 1 (runAutoPrepAfterScan) must NEVER auto-run GX.games upload"
        );
        const refreshOneIdx = workflowSrc.indexOf("const handleRefreshSingleStudentAllInOne");
        assert.ok(refreshOneIdx > 0, "Must locate handleRefreshSingleStudentAllInOne");
        const refreshOneSlice = workflowSrc.slice(refreshOneIdx, refreshOneIdx + 3500);
        assert.equal(
          refreshOneSlice.includes("handleDeployGameMakerToGxGames"),
          false,
          "handleRefreshSingleStudentAllInOne must NEVER auto-run GX.games upload"
        );
        assert.equal(gxDeployCalledByStep1, false);
        assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join("; ")}`);

        console.log("  [PASS] [GX-05] Playwright E2E (Light/Dark WCAG AA, 0px overflow, GB/GA/GI visibility) verified.");
      } finally {
        await browser.close().catch(() => {});
        killTree(serverProc);
        await new Promise((r) => setTimeout(r, 800));
        fs.rmSync(e2eDistAbs, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        fs.rmSync(e2eTsconfigAbs, { force: true });
        if (origNextEnvDts !== null) {
          fs.writeFileSync(nextEnvPath, origNextEnvDts);
        }
      }
    }
  } finally {
    cancelPendingOAuthLoginServer();
    await new Promise<void>((resolve) => mockBackend.server.close(() => resolve()));
    try {
      closeDb();
    } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log("\n=== [v3.9.12] ALL 5 VERIFICATION GROUPS ([GX-01..05]) PASSED! ===");
}

main().catch((err) => {
  console.error("\n[FAIL] v3.9.12 GX.games verification failed:", err);
  process.exit(1);
});
