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

  let onTokenRefreshHook: (() => Promise<void> | void) | null = null;
  let onBundleUploadHook: ((gid: string) => Promise<void> | void) | null = null;
  let onCoverUploadHook: ((gid: string) => Promise<void> | void) | null = null;
  let onGraphicUploadHook: ((gid: string) => Promise<void> | void) | null = null;
  let onMetadataUpdateHook: ((gid: string) => Promise<void> | void) | null = null;
  let onPublishHook: ((gid: string) => Promise<void> | void) | null = null;
  let publishResponseMode:
    | "normal"
    | "html_200"
    | "published_false"
    | "empty_200_unpublished"
    | "empty_200_published" = "normal";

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
        if (onTokenRefreshHook) {
          await onTokenRefreshHook();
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
        if (onMetadataUpdateHook) {
          await onMetadataUpdateHook(gid);
        }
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
      if (onBundleUploadHook) {
        await onBundleUploadHook(gid);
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
      if (onCoverUploadHook) {
        await onCoverUploadHook(gid);
      }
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
      if (onGraphicUploadHook) {
        await onGraphicUploadHook(gid);
      }
      g.graphics++;
      return sendJson(200, { data: { ok: true } });
    }

    const publishMatch = /^\/gamedev\/games\/([^/]+)\/publish$/.exec(reqUrl.pathname);
    if (method === "POST" && publishMatch) {
      const gid = decodeURIComponent(publishMatch[1]);
      const g = games.get(gid);
      if (!g) return sendJson(404, { errors: [{ code: "game_not_found" }] });
      if (onPublishHook) {
        await onPublishHook(gid);
      }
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
      if (publishResponseMode === "html_200") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<!DOCTYPE html><html><body><h1>502 Bad Gateway</h1></body></html>");
        return;
      }
      if (publishResponseMode === "published_false") {
        g.published = false;
        return sendJson(200, { data: { published: false, status: "DRAFT" } });
      }
      if (publishResponseMode === "empty_200_unpublished") {
        g.published = false;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("");
        return;
      }
      if (publishResponseMode === "empty_200_published") {
        g.published = true;
        res.writeHead(204);
        res.end();
        return;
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
    setOnTokenRefresh: (fn: (() => Promise<void> | void) | null) => {
      onTokenRefreshHook = fn;
    },
    setPublishResponseMode: (
      mode:
        | "normal"
        | "html_200"
        | "published_false"
        | "empty_200_unpublished"
        | "empty_200_published"
    ) => {
      publishResponseMode = mode;
    },
    setOnBundleUpload: (fn: ((gid: string) => Promise<void> | void) | null) => {
      onBundleUploadHook = fn;
    },
    setOnCoverUpload: (fn: ((gid: string) => Promise<void> | void) | null) => {
      onCoverUploadHook = fn;
    },
    setOnGraphicUpload: (fn: ((gid: string) => Promise<void> | void) | null) => {
      onGraphicUploadHook = fn;
    },
    setOnMetadataUpdate: (fn: ((gid: string) => Promise<void> | void) | null) => {
      onMetadataUpdateHook = fn;
    },
    setOnPublish: (fn: ((gid: string) => Promise<void> | void) | null) => {
      onPublishHook = fn;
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
    computeGameMakerSourceDigest,
    detectLocalGameMakerToolchain,
    extractOrStageGameMakerProject,
    inspectStudentGameMakerSources,
    packageGameMakerToOperaGxZip,
    repairMissingSoundFilesInTempProject,
    resolveStudentGameMakerSourceOverride,
    selectStudentGameMakerSource,
  } = await import("../src/lib/gxgames/gamemaker-packager");
  const {
    buildGxDeployCompositeDigest,
    buildGxGamesUniqueTitle,
    GX_GAMES_MAX_TITLE_LENGTH,
    incrementGxGamesVersion,
    SpckGxGamesDeployer,
  } = await import("../src/lib/gxgames/spck-gxgames-deployer");
  const { GxGamesApiClient, GxGamesApiError } = await import("../src/lib/gxgames/gxgames-client");
  const {
    computeGameMakerSourceFingerprint,
    computeGameMakerWasmCacheKey,
    GM_WASM_CACHE_ROOT,
  } = await import("../src/lib/demo-day/demo-gm-local-runner");
  const { computeStudentFolderContentDigest } = await import("../src/lib/local-files/spck-scanner");
  const { taskQueue } = await import("../src/lib/queue/task-queue");
  const { inspectStudentProjectCode } = await import("../src/lib/demo-day/demo-code-inspector");
  const { POST: demoPreflightPost } = await import("../src/app/api/demo-day/preflight/route");
  const { computeDriveUploadTimeoutMs } = await import("../src/lib/playwright/spck-drive-uploader");
  const {
    classSessionRepo,
    closeDb,
    computeSpckContentHash,
    demoDayRepo,
    getDb,
    spckSessionRepo,
    spckUploadRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const { inspectClassDemoDayState } = await import("../src/lib/demo-day/demo-day-inspector");
  const { closeDemoWebPreviewServer } = await import(
    "../src/lib/demo-day/demo-web-preview-server"
  );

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

      // -----------------------------------------------------------------------
      // [GX-04B] P1-02 Emergency Stop Bot during Cover / Graphics / Metadata -> 0 publishGame calls
      // -----------------------------------------------------------------------
      console.log("\n[GX-04B] Verifying P1-02 Emergency Stop Bot abort & remote reconciliation...");
      {
        const stopClassId = "VT-C4K-GB12";
        const stuStop1Dir = path.join(tmpRoot, "GB12", "Stop_Test_1");
        const stuStop2Dir = path.join(tmpRoot, "GB12", "Stop_Test_2");
        fs.mkdirSync(stuStop1Dir, { recursive: true });
        fs.mkdirSync(stuStop2Dir, { recursive: true });
        dummyYyz.writeZip(path.join(stuStop1Dir, "hero_stop1.yyz"));
        dummyYyz.writeZip(path.join(stuStop2Dir, "hero_stop2.yyz"));

        studentRepo.upsert({
          studentId: "stu-stop-1",
          classId: stopClassId,
          fullName: "Nguyễn Minh Stop",
          isActive: 1,
        });
        studentRepo.upsert({
          studentId: "stu-stop-2",
          classId: stopClassId,
          fullName: "Lê Hoàng Không Chạy",
          isActive: 1,
        });
        spckUploadRepo.upsert({
          ...baseRec1,
          classId: stopClassId,
          studentId: "stu-stop-1",
          localFolderPath: stuStop1Dir,
          projectTitle: "Stop Test Game 1",
          baseProjectTitle: "Stop Test Game 1",
          relatedLinksJson: "[]",
          gxGamesGameId: "",
          gxGamesStudioId: "",
          gxGamesLastVersion: "",
          lastGxGamesDeployedDigest: "",
        });
        spckUploadRepo.upsert({
          ...baseRec1,
          classId: stopClassId,
          studentId: "stu-stop-2",
          localFolderPath: stuStop2Dir,
          projectTitle: "Stop Test Game 2",
          baseProjectTitle: "Stop Test Game 2",
          relatedLinksJson: "[]",
          gxGamesGameId: "",
          gxGamesStudioId: "",
          gxGamesLastVersion: "",
          lastGxGamesDeployedDigest: "",
        });

        const clearEmergencyStop = () => {
          (process as unknown as { __mindxQueueStopped?: boolean }).__mindxQueueStopped = false;
          taskQueue.resumeQueue();
          mockBackend.setOnTokenRefresh(null);
          mockBackend.setOnCoverUpload(null);
          mockBackend.setOnGraphicUpload(null);
          mockBackend.setOnMetadataUpdate(null);
          mockBackend.setOnBundleUpload(null);
          mockBackend.setOnPublish(null);
        };

        // 0. Verify monotonic stopEpoch + Stop -> Resume while OAuth token refresh is pending
        {
          const epoch0 = taskQueue.getStopEpoch();
          assert.equal(taskQueue.getStatus().stopEpoch, epoch0);

          // Shared single-flight refresh per-caller abort isolation:
          // Aborting Caller A rejects Caller A immediately while Caller B still resolves cleanly!
          const savedAuth = readStoredGxGamesAuth()!;
          writeStoredGxGamesAuth({
            ...savedAuth,
            expiresAt: Date.now() - 60_000,
          });
          let releaseSharedRefresh!: () => void;
          const sharedGate = new Promise<void>((r) => {
            releaseSharedRefresh = r;
          });
          let notifySharedStarted!: () => void;
          const sharedStarted = new Promise<void>((r) => {
            notifySharedStarted = r;
          });
          mockBackend.setOnTokenRefresh(async () => {
            notifySharedStarted();
            await sharedGate;
          });
          try {
            const acA = new AbortController();
            const acB = new AbortController();
            const pA = getValidGxGamesAccessToken({ forceRefresh: true, signal: acA.signal });
            const pB = getValidGxGamesAccessToken({ forceRefresh: true, signal: acB.signal });
            await sharedStarted;
            acA.abort(new Error("Caller A cancelled"));
            await assert.rejects(() => pA, /Caller A cancelled/i, "Aborted caller A must reject immediately");
            releaseSharedRefresh();
            const tokB = await pB;
            assert.ok(tokB.includes("mock_gx_refreshed_tok_"), "Non-aborted caller B must still receive refreshed token");
          } finally {
            mockBackend.setOnTokenRefresh(null);
          }

          // Repro P1-02: Hold auth refresh pending -> Stop Bot -> Resume Bot -> resolve refresh:
          // Old cancelled deploy task MUST abort with 0 createGame / 0 uploadGameBundle / 0 publishGame!
          const expiredAuth = readStoredGxGamesAuth()!;
          writeStoredGxGamesAuth({
            ...expiredAuth,
            expiresAt: Date.now() - 60_000,
          });

          let releaseAuthRefresh!: () => void;
          let authRefreshGate = new Promise<void>((r) => {
            releaseAuthRefresh = r;
          });
          let notifyAuthRefreshStarted!: () => void;
          const authRefreshStarted = new Promise<void>((r) => {
            notifyAuthRefreshStarted = r;
          });
          let authRefreshCalls = 0;
          mockBackend.setOnTokenRefresh(async () => {
            authRefreshCalls++;
            if (authRefreshCalls === 1) {
              notifyAuthRefreshStarted();
              await authRefreshGate;
            }
          });

          let oldTaskPackagerCalls = 0;
          const callLogStart = mockBackend.callLog.length;
          try {
            const oldTaskPromise = SpckGxGamesDeployer.deployClassGameMakerToGxGames({
              classId: stopClassId,
              studioId: "studio-mindx-1",
              studentIds: ["stu-stop-1"],
              packagerFn: async (opts) => {
                oldTaskPackagerCalls++;
                return {
                  zipBuffer: fakeBundle,
                  zipFileName: "game.zip",
                  zipSizeBytes: fakeBundle.length,
                  sourceRelPath: path.basename(
                    selectStudentGameMakerSource(opts.studentFolderPath)?.relPath || "game.yyz"
                  ),
                  patchedSoundsCount: 0,
                  patchedSoundNames: [],
                  compileMs: 15,
                };
              },
            });

            await authRefreshStarted;

            // Stop Bot -> stopEpoch increments; Resume Bot -> stopEpoch MUST NOT reset!
            const epochBeforeStop = taskQueue.getStopEpoch();
            taskQueue.stopQueue();
            const epochAfterStop = taskQueue.getStopEpoch();
            assert.ok(epochAfterStop > epochBeforeStop, "stopQueue() must monotonically increment stopEpoch");
            assert.equal(taskQueue.getStatus().stopEpoch, epochAfterStop);

            taskQueue.resumeQueue();
            assert.equal(
              taskQueue.getStopEpoch(),
              epochAfterStop,
              "resumeQueue() must NEVER reset stopEpoch"
            );
            assert.equal(taskQueue.getStatus().isStopped, false);

            // Now resolve the pending OAuth refresh after Resume
            releaseAuthRefresh();

            await assert.rejects(
              () => oldTaskPromise,
              /Dừng khẩn cấp|Stop Bot/i,
              "[P1-02] Old task stopped during auth refresh MUST stay aborted even after Resume"
            );

            const callsDuringOldTask = mockBackend.callLog.slice(callLogStart);
            assert.equal(oldTaskPackagerCalls, 0, "[P1-02] Old task must make 0 packager calls");
            assert.equal(
              callsDuringOldTask.filter((c) => /^POST \/gamedev\/games(?:\?|$)/.test(c)).length,
              0,
              "[P1-02] Old task must make 0 createGame calls"
            );
            assert.equal(
              callsDuringOldTask.filter((c) => /\/bundles/.test(c)).length,
              0,
              "[P1-02] Old task must make 0 uploadGameBundle calls"
            );
            assert.equal(
              callsDuringOldTask.filter((c) => /\/publish/.test(c)).length,
              0,
              "[P1-02] Old task must make 0 publishGame calls"
            );
            const dbAfterOldTask = spckUploadRepo.findOne(stopClassId, "stu-stop-1");
            assert.equal(dbAfterOldTask?.lastGxGamesDeployedDigest || "", "");
            assert.equal((dbAfterOldTask?.relatedLinksJson || "").includes("gx.games/games/"), false);

            // Fresh task started AFTER Resume MUST succeed normally!
            const freshRun = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
              classId: stopClassId,
              studioId: "studio-mindx-1",
              studentIds: ["stu-stop-2"],
              packagerFn: async (opts) => ({
                zipBuffer: fakeBundle,
                zipFileName: "game.zip",
                zipSizeBytes: fakeBundle.length,
                sourceRelPath: path.basename(
                  selectStudentGameMakerSource(opts.studentFolderPath)?.relPath || "game.yyz"
                ),
                patchedSoundsCount: 0,
                patchedSoundNames: [],
                compileMs: 15,
              }),
            });
            assert.equal(
              freshRun.deployedStudentsCount,
              1,
              "[P1-02] Fresh deploy task started AFTER Resume must succeed normally"
            );
            assert.equal(freshRun.results[0]?.status, "SUCCESS");
            assert.equal(mockBackend.games.get(freshRun.results[0]!.gameId!)?.published, true);
            // Reset stu-stop-2 back to clean state for the stage tests below
            spckUploadRepo.upsert({
              ...baseRec1,
              classId: stopClassId,
              studentId: "stu-stop-2",
              localFolderPath: stuStop2Dir,
              projectTitle: "Stop Test Game 2",
              baseProjectTitle: "Stop Test Game 2",
              relatedLinksJson: "[]",
              gxGamesGameId: "",
              gxGamesStudioId: "",
              gxGamesLastVersion: "",
              lastGxGamesDeployedDigest: "",
            });
          } finally {
            clearEmergencyStop();
          }
        }

        // Direct GxGamesApiClient AbortSignal check
        {
          const directClient = new GxGamesApiClient();
          const ac = new AbortController();
          mockBackend.setOnCoverUpload(async () => {
            await new Promise((r) => setTimeout(r, 400));
          });
          try {
            const tmpGame = await directClient.createGame({
              name: "DirectAbortSignalCheck",
              studioId: "studio-mindx-1",
            });
            setTimeout(() => ac.abort(new Error("Manual abort test")), 30);
            await assert.rejects(
              () =>
                directClient.uploadCover(
                  tmpGame.gameId,
                  Buffer.from([0x89, 0x50, 0x4e, 0x47]),
                  "cover.png",
                  { signal: ac.signal }
                ),
              /Manual abort test|Dừng khẩn cấp|abort/i,
              "GxGamesApiClient must abort in-flight request via AbortSignal"
            );
          } finally {
            clearEmergencyStop();
          }
        }

        const stages: Array<{
          label: string;
          hookSetter: (fn: ((gid: string) => Promise<void> | void) | null) => void;
          useTaskQueueStop?: boolean;
        }> = [
          {
            label: "cover upload",
            hookSetter: mockBackend.setOnCoverUpload,
            useTaskQueueStop: true,
          },
          {
            label: "graphics upload",
            hookSetter: mockBackend.setOnGraphicUpload,
            useTaskQueueStop: false,
          },
          {
            label: "metadata updateGame",
            hookSetter: mockBackend.setOnMetadataUpdate,
            useTaskQueueStop: true,
          },
        ];

        for (const stage of stages) {
          let publishCallsInStage = 0;
          let stu2PackagerCalls = 0;
          mockBackend.setOnPublish(() => {
            publishCallsInStage++;
          });
          stage.hookSetter(async () => {
            if (stage.useTaskQueueStop) {
              taskQueue.stopQueue();
              // Also immediately resume on cover upload stage to verify latched stopEpoch survives Resume mid-API!
              if (stage.label === "cover upload") {
                taskQueue.resumeQueue();
              }
            } else {
              (process as unknown as { __mindxQueueStopped?: boolean }).__mindxQueueStopped = true;
            }
            // Hold response open long enough for AbortSignal to fire cleanly in-flight
            await new Promise((r) => setTimeout(r, 150));
          });

          try {
            const stopRun = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
              classId: stopClassId,
              studioId: "studio-mindx-1",
              studentIds: ["stu-stop-1", "stu-stop-2"],
              packagerFn: async (opts) => {
                if (opts.studentFolderPath === stuStop2Dir) {
                  stu2PackagerCalls++;
                }
                return {
                  zipBuffer: fakeBundle,
                  zipFileName: "game.zip",
                  zipSizeBytes: fakeBundle.length,
                  sourceRelPath: path.basename(
                    selectStudentGameMakerSource(opts.studentFolderPath)?.relPath || "game.yyz"
                  ),
                  patchedSoundsCount: 0,
                  patchedSoundNames: [],
                  compileMs: 20,
                };
              },
            });

            assert.equal(
              publishCallsInStage,
              0,
              `[P1-02] Stop Bot during ${stage.label} MUST make 0 publishGame calls`
            );
            assert.equal(
              stopRun.abortedByEmergencyStop,
              true,
              `[P1-02] Batch result must report abortedByEmergencyStop during ${stage.label}`
            );
            assert.equal(
              stopRun.deployedStudentsCount,
              0,
              `[P1-02] No student may be marked deployed when stopped during ${stage.label}`
            );
            assert.equal(
              stu2PackagerCalls,
              0,
              `[P1-02] Remaining student 2 must NOT start after Stop Bot during ${stage.label}`
            );
            const r1 = stopRun.results.find((r) => r.studentId === "stu-stop-1");
            assert.equal(r1?.status, "FAILED");
            assert.equal(r1?.stoppedByEmergencyStop, true);
            assert.equal(
              r1?.reconciledRemoteState?.checked,
              true,
              `[P1-02] Remote state must be reconciled after stop during ${stage.label}`
            );
            assert.equal(
              r1?.reconciledRemoteState?.published,
              false,
              `[P1-02] Reconciled remote state must confirm unpublished during ${stage.label}`
            );
            const dbStop1 = spckUploadRepo.findOne(stopClassId, "stu-stop-1");
            assert.equal(
              dbStop1?.lastGxGamesDeployedDigest || "",
              "",
              `[P1-02] Unpublished stopped deploy must NOT persist deployed digest (${stage.label})`
            );
            assert.equal(
              (dbStop1?.relatedLinksJson || "").includes("gx.games/games/"),
              false,
              `[P1-02] Unpublished stopped deploy must NOT attach fake live gx.games link (${stage.label})`
            );
          } finally {
            clearEmergencyStop();
          }
        }
        console.log("  [PASS] [GX-04B] P1-02 Stop Bot (cover/graphics/metadata -> 0 publish calls + remote reconciliation) verified.");
      }

      // -----------------------------------------------------------------------
      // [GX-04C] P1-03 Backup .yyz vs root .yyp selection, candidate exposure,
      //          sourceRelPathOverride validation, and QUICK_REFRESH_STUDENT wiring
      // -----------------------------------------------------------------------
      console.log("\n[GX-04C] Verifying P1-03 GameMaker source selection, sourceRelPathOverride & QUICK_REFRESH_STUDENT...");
      {
        const p103ClassId = "VT-C4K-GI39";
        const stuP103Dir = path.join(tmpRoot, "GI39", "Root_Yyp_Vs_Backup_Yyz");
        fs.mkdirSync(path.join(stuP103Dir, "backup"), { recursive: true });
        fs.mkdirSync(path.join(stuP103Dir, "draft"), { recursive: true });
        fs.mkdirSync(path.join(stuP103Dir, "autosave"), { recursive: true });
        fs.mkdirSync(path.join(stuP103Dir, "objects", "obj_player"), { recursive: true });

        fs.writeFileSync(path.join(stuP103Dir, "game.yyp"), '{"name":"RootYypGame"}', "utf8");
        fs.writeFileSync(
          path.join(stuP103Dir, "objects", "obj_player", "Step_0.gml"),
          "x += 5; // ROOT_YYP_CODE_MARKER\n",
          "utf8"
        );

        const backupYyz = new AdmZip();
        backupYyz.addFile("old.yyp", Buffer.from('{"name":"OldBackupGame"}', "utf8"));
        backupYyz.addFile(
          "objects/obj_player/Step_0.gml",
          Buffer.from("x += 1; // BACKUP_YYZ_CODE_MARKER\n", "utf8")
        );
        backupYyz.writeZip(path.join(stuP103Dir, "backup", "old.yyz"));
        backupYyz.writeZip(path.join(stuP103Dir, "game_copy.yyz"));
        backupYyz.writeZip(path.join(stuP103Dir, "draft", "v0.yyz"));
        backupYyz.writeZip(path.join(stuP103Dir, "autosave", "auto.yyz"));

        const sel1 = inspectStudentGameMakerSources(stuP103Dir);
        assert.equal(
          sel1.selected?.relPath,
          "game.yyp",
          "[P1-03] Root game.yyp MUST beat backup/old.yyz, game_copy.yyz, draft/v0.yyz, autosave/auto.yyz"
        );
        assert.equal(sel1.selected?.kind, "yyp");
        assert.equal(sel1.nonDraftCandidates.length, 1);
        assert.equal(sel1.candidates.length, 5);
        assert.equal(sel1.hasMultipleNonDraftSources, false);
        assert.equal(selectStudentGameMakerSource(stuP103Dir)?.relPath, "game.yyp");

        // Demo Day inspector & Code Viewer MUST agree with `selectStudentGameMakerSource` -> `game.yyp`!
        studentRepo.upsert({
          studentId: "stu-p103-1",
          classId: p103ClassId,
          fullName: "Phạm Gia Bảo",
          isActive: 1,
        });
        spckUploadRepo.upsert({
          ...baseRec1,
          classId: p103ClassId,
          studentId: "stu-p103-1",
          localFolderPath: stuP103Dir,
          projectTitle: "Root YYP Adventure",
          baseProjectTitle: "Root YYP Adventure",
          relatedLinksJson: "[]",
          gxGamesGameId: "",
          gxGamesStudioId: "",
          gxGamesLastVersion: "",
          lastGxGamesDeployedDigest: "",
        });
        const demoP103State = await inspectClassDemoDayState(p103ClassId);
        const demoStuP103 = demoP103State.students.find((s) => s.studentId === "stu-p103-1");
        assert.equal(
          demoStuP103?.product.relPath,
          "game.yyp",
          "[P1-03] Demo Day inspector must also pick root game.yyp over backup/old.yyz"
        );
        const codeP103 = await inspectStudentProjectCode({
          classId: p103ClassId,
          studentId: "stu-p103-1",
          studentRootDir: stuP103Dir,
          trackCategory: "GAMEMAKER",
          scannedZipRelPaths: [],
          item: demoStuP103!,
        });
        assert.ok(
          codeP103.files.some((f) => f.content.includes("ROOT_YYP_CODE_MARKER")),
          "[P1-03] Code viewer must read GML from root game.yyp, NOT backup/old.yyz"
        );
        assert.equal(
          codeP103.files.some((f) => f.content.includes("BACKUP_YYZ_CODE_MARKER")),
          false,
          "[P1-03] Code viewer must NOT read GML from backup/old.yyz"
        );

        // When ZERO non-draft exist, fallback to draft tier cleanly (prefer .yyz over .yyp)
        const onlyDraftDir = path.join(tmpRoot, "GI39", "Only_Drafts");
        fs.mkdirSync(path.join(onlyDraftDir, "backup"), { recursive: true });
        fs.mkdirSync(path.join(onlyDraftDir, "draft"), { recursive: true });
        backupYyz.writeZip(path.join(onlyDraftDir, "backup", "only_backup.yyz"));
        fs.writeFileSync(path.join(onlyDraftDir, "draft", "only_draft.yyp"), "{}", "utf8");
        assert.equal(
          selectStudentGameMakerSource(onlyDraftDir)?.relPath,
          "backup/only_backup.yyz",
          "[P1-03] Must fall back to backup/draft only when zero non-draft sources exist"
        );

        // Multiple valid non-draft sources -> expose ambiguity + honor explicit `sourceRelPathOverride`
        fs.mkdirSync(path.join(stuP103Dir, "release"), { recursive: true });
        const releaseYyz = new AdmZip();
        releaseYyz.addFile("release.yyp", Buffer.from('{"name":"ReleaseYyz"}', "utf8"));
        releaseYyz.writeZip(path.join(stuP103Dir, "release", "final_build.yyz"));

        const sel2 = inspectStudentGameMakerSources(stuP103Dir);
        assert.equal(
          sel2.selected?.relPath,
          "release/final_build.yyz",
          "[P1-03] Within non-draft tier, .yyz is preferred over .yyp"
        );
        assert.equal(sel2.hasMultipleNonDraftSources, true);
        assert.deepEqual(
          sel2.nonDraftCandidates.map((c) => c.relPath).sort(),
          ["game.yyp", "release/final_build.yyz"]
        );
        assert.ok(sel2.ambiguousReason && sel2.ambiguousReason.includes("game.yyp"));

        // Reject traversal, absolute path, non-GM extension & symlink on `sourceRelPathOverride`
        const outsideYyz = path.join(tmpRoot, "outside_escape.yyz");
        releaseYyz.writeZip(outsideYyz);
        for (const badOverride of [
          "../outside_escape.yyz",
          "..\\outside_escape.yyz",
          outsideYyz,
          "/etc/passwd.yyz",
          "objects/obj_player/Step_0.gml",
        ]) {
          assert.throws(
            () => resolveStudentGameMakerSourceOverride(stuP103Dir, badOverride),
            /Security Exception/i,
            `resolveStudentGameMakerSourceOverride must reject '${badOverride}'`
          );
          await assert.rejects(
            () =>
              SpckGxGamesDeployer.deployClassGameMakerToGxGames({
                classId: p103ClassId,
                studioId: "studio-mindx-1",
                studentIds: ["stu-p103-1"],
                sourceRelPathOverride: badOverride,
                packagerFn: mockPackager,
              }),
            /Security Exception/i,
            `Deployer must reject traversal/unsafe sourceRelPathOverride '${badOverride}'`
          );
        }

        // Symlink override inside student folder (when OS permits creating symlink)
        const symlinkPath = path.join(stuP103Dir, "link_escape.yyz");
        let createdSymlink = false;
        try {
          fs.symlinkSync(outsideYyz, symlinkPath, "file");
          createdSymlink = true;
        } catch {
          // Windows without Developer Mode may disallow file symlinks; junction check below
        }
        if (createdSymlink) {
          try {
            assert.throws(
              () => resolveStudentGameMakerSourceOverride(stuP103Dir, "link_escape.yyz"),
              /Security Exception/i,
              "Symlink file override must be rejected"
            );
          } finally {
            fs.unlinkSync(symlinkPath);
          }
        }
        const junctionTargetDir = path.join(tmpRoot, "outside_gm_dir");
        fs.mkdirSync(junctionTargetDir, { recursive: true });
        releaseYyz.writeZip(path.join(junctionTargetDir, "escaped.yyz"));
        const junctionDir = path.join(stuP103Dir, "junction_sub");
        let createdJunction = false;
        try {
          fs.symlinkSync(junctionTargetDir, junctionDir, "junction");
          createdJunction = true;
        } catch {
          // ignore if OS blocks junction
        }
        if (createdJunction) {
          try {
            assert.throws(
              () => resolveStudentGameMakerSourceOverride(stuP103Dir, "junction_sub/escaped.yyz"),
              /Security Exception/i,
              "Directory junction override must be rejected"
            );
          } finally {
            fs.rmSync(junctionDir, { recursive: true, force: true });
          }
        }

        // Valid `sourceRelPathOverride: "game.yyp"` overrides `release/final_build.yyz` cleanly
        let receivedOverride = "";
        const overrideRun = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
          classId: p103ClassId,
          studioId: "studio-mindx-1",
          studentIds: ["stu-p103-1"],
          sourceRelPathOverride: "game.yyp",
          packagerFn: async (opts) => {
            receivedOverride = opts.sourceRelPathOverride || "";
            const resolved = resolveStudentGameMakerSourceOverride(
              opts.studentFolderPath,
              receivedOverride
            );
            return {
              zipBuffer: fakeBundle,
              zipFileName: "game.zip",
              zipSizeBytes: fakeBundle.length,
              sourceRelPath: resolved.relPath,
              sourceDigest: computeGameMakerSourceDigest(resolved),
              patchedSoundsCount: 0,
              patchedSoundNames: [],
              compileMs: 15,
            };
          },
        });
        assert.equal(overrideRun.deployedStudentsCount, 1);
        assert.equal(receivedOverride, "game.yyp", "Deployer must pass sourceRelPathOverride to packager");
        assert.equal(overrideRun.results[0].sourceRelPath, "game.yyp");
        assert.equal(overrideRun.results[0].multipleValidSources, true);
        assert.deepEqual(
          [...(overrideRun.results[0].availableSourceRelPaths || [])].sort(),
          ["game.yyp", "release/final_build.yyz"]
        );

        // Verify QUICK_REFRESH_STUDENT passes exact resolved Demo Day GameMaker source to SpckGxGamesDeployer
        demoDayRepo.upsert({
          classId: p103ClassId,
          order: ["stu-p103-1"],
          currentStudentId: "stu-p103-1",
          overrides: {
            "stu-p103-1": {
              productRelPath: "game.yyp",
            },
          },
        });
        const origDeployFn = SpckGxGamesDeployer.deployClassGameMakerToGxGames;
        let capturedQuickRefreshOverride = "";
        try {
          SpckGxGamesDeployer.deployClassGameMakerToGxGames = async (opts) => {
            capturedQuickRefreshOverride = opts.sourceRelPathOverride || "";
            return {
              classId: opts.classId,
              studioId: opts.studioId || "studio-mindx-1",
              totalRequested: 1,
              successCount: 1,
              deployedStudentsCount: 1,
              skippedUnchangedCount: 0,
              skippedNoGameMakerCount: 0,
              failedStudentsCount: 0,
              totalPatchedSoundsCount: 0,
              results: [
                {
                  studentId: "stu-p103-1",
                  fullName: "Phạm Gia Bảo",
                  status: "SUCCESS",
                  version: "1.0.2.0",
                  sourceRelPath: opts.sourceRelPathOverride || "",
                },
              ],
            };
          };
          const req = new Request("http://127.0.0.1:3000/api/demo-day/preflight", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              host: "127.0.0.1:3000",
            },
            body: JSON.stringify({
              action: "QUICK_REFRESH_STUDENT",
              classId: p103ClassId,
              studentId: "stu-p103-1",
              syncGxGames: true,
            }),
          });
          const preflightRes = await demoPreflightPost(req);
          assert.equal(preflightRes.status, 200);
          assert.equal(
            capturedQuickRefreshOverride,
            "game.yyp",
            "[P1-03] QUICK_REFRESH_STUDENT must pass exact resolved Demo Day sourceRelPathOverride to SpckGxGamesDeployer"
          );
        } finally {
          SpckGxGamesDeployer.deployClassGameMakerToGxGames = origDeployFn;
        }

        // P1-03 Regression: Existing GX link + NO .exe + uncached Main.yyp + warm cached backup/old.yyz
        // Inspector (localFallbackProduct), Code Viewer, AND QUICK_REFRESH_STUDENT / GX deploy MUST ALL choose Main.yyp!
        {
          const cachedBackupStuDir = path.join(tmpRoot, "GI39", "ExistingGx_UncachedMain_CachedBackup");
          fs.mkdirSync(path.join(cachedBackupStuDir, "backup"), { recursive: true });
          fs.mkdirSync(path.join(cachedBackupStuDir, "objects", "obj_main"), { recursive: true });

          const mainYypPath = path.join(cachedBackupStuDir, "Main.yyp");
          fs.writeFileSync(mainYypPath, '{"name":"MainGameFresh"}', "utf8");
          fs.writeFileSync(
            path.join(cachedBackupStuDir, "objects", "obj_main", "Step_0.gml"),
            "score += 10; // MAIN_YYP_UNCACHED_MARKER\n",
            "utf8"
          );

          const oldBackupZip = new AdmZip();
          oldBackupZip.addFile("old.yyp", Buffer.from('{"name":"OldBackupCached"}', "utf8"));
          oldBackupZip.addFile(
            "objects/obj_old/Step_0.gml",
            Buffer.from("score += 1; // OLD_BACKUP_CACHED_MARKER\n", "utf8")
          );
          const oldBackupAbs = path.join(cachedBackupStuDir, "backup", "old.yyz");
          oldBackupZip.writeZip(oldBackupAbs);

          studentRepo.upsert({
            studentId: "stu-p103-gx-cached",
            classId: p103ClassId,
            fullName: "Nguyễn Bảo Nam",
            isActive: 1,
          });
          spckUploadRepo.upsert({
            ...baseRec1,
            classId: p103ClassId,
            studentId: "stu-p103-gx-cached",
            localFolderPath: cachedBackupStuDir,
            projectTitle: "Main Fresh Game",
            baseProjectTitle: "Main Fresh Game",
            relatedLinksJson: JSON.stringify([
              {
                name: "Link Chơi Game GX.games (Bảo Nam)",
                url: "https://gx.games/games/gxm-existing-p103",
              },
            ]),
            gxGamesGameId: "gxm-existing-p103",
            gxGamesStudioId: "studio-mindx-1",
            gxGamesLastVersion: "1.0.0.0",
            lastGxGamesDeployedDigest: "",
          });

          // Populate a genuine warm WASM cache ONLY for `backup/old.yyz` (leaving `Main.yyp` uncached)
          const realOldBackup = fs.realpathSync(oldBackupAbs);
          const oldBackupStat = fs.statSync(realOldBackup);
          const oldBackupFp = computeGameMakerSourceFingerprint(realOldBackup);
          const oldBackupCacheKey = computeGameMakerWasmCacheKey(
            p103ClassId,
            "stu-p103-gx-cached",
            realOldBackup,
            oldBackupFp.fingerprint
          );
          const fakeWarmCacheDir = path.join(GM_WASM_CACHE_ROOT, oldBackupCacheKey);
          fs.mkdirSync(fakeWarmCacheDir, { recursive: true });
          fs.writeFileSync(
            path.join(fakeWarmCacheDir, "index.html"),
            "<html><body>Warm Backup Cache</body></html>",
            "utf8"
          );
          fs.writeFileSync(
            path.join(fakeWarmCacheDir, ".ready.json"),
            JSON.stringify({
              sourcePath: realOldBackup,
              sourceKind: oldBackupFp.kind,
              sourceFingerprint: oldBackupFp.fingerprint,
              fileCount: oldBackupFp.fileCount,
              size: oldBackupStat.size,
              mtimeMs: oldBackupStat.mtimeMs,
              patchedSoundsCount: 0,
              compiledAt: new Date().toISOString(),
            }),
            "utf8"
          );

          const origDeployFn2 = SpckGxGamesDeployer.deployClassGameMakerToGxGames;
          try {
            const inspectedGxCached = await inspectClassDemoDayState(p103ClassId);
            const stuItem = inspectedGxCached.students.find(
              (s) => s.studentId === "stu-p103-gx-cached"
            );
            assert.ok(stuItem, "Student stu-p103-gx-cached must appear in Demo Day inspector");
            assert.equal(stuItem!.product.kind, "GAMEMAKER_GX");
            assert.equal(
              stuItem!.localFallbackProduct?.relPath,
              "Main.yyp",
              "[P1-03] localFallbackProduct MUST choose primary uncached Main.yyp, NEVER cached backup/old.yyz"
            );
            assert.equal(
              stuItem!.localFallbackProduct?.kind,
              "GAMEMAKER_YYP",
              "[P1-03] Uncached Main.yyp localFallbackProduct must have kind GAMEMAKER_YYP (not backup WASM)"
            );
            assert.equal(
              stuItem!.hasLocalGameMakerWasmCache,
              false,
              "[P1-03] Warm cache on backup/old.yyz must NOT mark primary Main.yyp as cached"
            );

            // Code viewer must read Main.yyp, NEVER backup/old.yyz
            const codeGxCached = await inspectStudentProjectCode({
              classId: p103ClassId,
              studentId: "stu-p103-gx-cached",
              studentRootDir: cachedBackupStuDir,
              trackCategory: "GAMEMAKER",
              scannedZipRelPaths: [],
              item: stuItem!,
            });
            assert.ok(
              codeGxCached.files.some((f) => f.content.includes("MAIN_YYP_UNCACHED_MARKER")),
              "[P1-03] Code viewer must read GML from Main.yyp"
            );
            assert.equal(
              codeGxCached.files.some((f) => f.content.includes("OLD_BACKUP_CACHED_MARKER")),
              false,
              "[P1-03] Code viewer must NEVER read GML from cached backup/old.yyz"
            );

            // QUICK_REFRESH_STUDENT must pass `Main.yyp` (NEVER `backup/old.yyz`) to SpckGxGamesDeployer
            let quickRefreshRel = "";
            SpckGxGamesDeployer.deployClassGameMakerToGxGames = async (opts) => {
              quickRefreshRel = opts.sourceRelPathOverride || "";
              return {
                classId: opts.classId,
                studioId: opts.studioId || "studio-mindx-1",
                totalRequested: 1,
                successCount: 1,
                deployedStudentsCount: 1,
                skippedUnchangedCount: 0,
                skippedNoGameMakerCount: 0,
                failedStudentsCount: 0,
                totalPatchedSoundsCount: 0,
                results: [
                  {
                    studentId: "stu-p103-gx-cached",
                    fullName: "Nguyễn Bảo Nam",
                    status: "SUCCESS",
                    version: "1.0.1.0",
                    sourceRelPath: quickRefreshRel,
                  },
                ],
              };
            };

            const qReq = new Request("http://127.0.0.1:3000/api/demo-day/preflight", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                host: "127.0.0.1:3000",
              },
              body: JSON.stringify({
                action: "QUICK_REFRESH_STUDENT",
                classId: p103ClassId,
                studentId: "stu-p103-gx-cached",
                syncGxGames: true,
              }),
            });
            const qRes = await demoPreflightPost(qReq);
            assert.equal(qRes.status, 200);
            assert.equal(
              quickRefreshRel,
              "Main.yyp",
              "[P1-03] QUICK_REFRESH_STUDENT MUST deploy Main.yyp, NEVER cached backup/old.yyz"
            );

            // Restore real deployer and verify full deployClassGameMakerToGxGames also packages Main.yyp
            SpckGxGamesDeployer.deployClassGameMakerToGxGames = origDeployFn2;
            let deployedRel = "";
            const fullDeployRes = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
              classId: p103ClassId,
              studioId: "studio-mindx-1",
              studentIds: ["stu-p103-gx-cached"],
              sourceRelPathOverride: quickRefreshRel,
              packagerFn: async (opts) => {
                deployedRel =
                  opts.sourceRelPathOverride ||
                  selectStudentGameMakerSource(opts.studentFolderPath)?.relPath ||
                  "";
                return {
                  zipBuffer: fakeBundle,
                  zipFileName: "main.zip",
                  zipSizeBytes: fakeBundle.length,
                  sourceRelPath: deployedRel,
                  patchedSoundsCount: 0,
                  patchedSoundNames: [],
                  compileMs: 10,
                };
              },
            });
            assert.equal(fullDeployRes.deployedStudentsCount, 1);
            assert.equal(deployedRel, "Main.yyp");
            assert.equal(fullDeployRes.results[0]?.sourceRelPath, "Main.yyp");
          } finally {
            SpckGxGamesDeployer.deployClassGameMakerToGxGames = origDeployFn2;
            fs.rmSync(fakeWarmCacheDir, { recursive: true, force: true });
          }
        }
        console.log("  [PASS] [GX-04C] P1-03 root .yyp > backup .yyz, cached backup guard, ambiguity list, override security & QUICK_REFRESH_STUDENT verified.");
      }

      // -----------------------------------------------------------------------
      // [GX-04D] P2-01 (#04) Mid-upload edit A -> B records A's digest, next run uploads B
      // -----------------------------------------------------------------------
      console.log("\n[GX-04D] Verifying P2-01 mid-upload source edit A -> B is never skipped...");
      {
        const p201ClassId = "VT-C4K-GA41";
        const stuP201Dir = path.join(tmpRoot, "GA41", "Mid_Upload_Mutate");
        fs.mkdirSync(path.join(stuP201Dir, "objects", "obj_hero"), { recursive: true });
        fs.writeFileSync(path.join(stuP201Dir, "hero.yyp"), '{"name":"HeroA"}', "utf8");
        const gmlPath = path.join(stuP201Dir, "objects", "obj_hero", "Step_0.gml");
        fs.writeFileSync(gmlPath, "x += 4;\n", "utf8"); // Version A

        studentRepo.upsert({
          studentId: "stu-p201-1",
          classId: p201ClassId,
          fullName: "Trần Hải Đăng",
          isActive: 1,
        });
        spckUploadRepo.upsert({
          ...baseRec1,
          classId: p201ClassId,
          studentId: "stu-p201-1",
          localFolderPath: stuP201Dir,
          projectTitle: "Mid Upload Game",
          baseProjectTitle: "Mid Upload Game",
          relatedLinksJson: "[]",
          gxGamesGameId: "",
          gxGamesStudioId: "",
          gxGamesLastVersion: "",
          lastGxGamesDeployedDigest: "",
        });

        const srcA = selectStudentGameMakerSource(stuP201Dir)!;
        const digestA = buildGxDeployCompositeDigest({
          sourceRelPath: srcA.relPath,
          sourceDigest: computeGameMakerSourceDigest(srcA),
          folderDigest: computeStudentFolderContentDigest(stuP201Dir).digest,
        });

        // Mutate A -> B (same byte length `x += 4;` -> `x += 9;`) WHILE upload of A is in progress!
        let mutatedMidUpload = false;
        const packagedGmlSnapshots: string[] = [];
        mockBackend.setOnBundleUpload(() => {
          if (!mutatedMidUpload) {
            mutatedMidUpload = true;
            fs.writeFileSync(gmlPath, "x += 9;\n", "utf8"); // Version B
          }
        });

        const snapshotPackager = async (opts: {
          studentFolderPath: string;
          sourceRelPathOverride?: string;
        }) => {
          const src = opts.sourceRelPathOverride
            ? resolveStudentGameMakerSourceOverride(opts.studentFolderPath, opts.sourceRelPathOverride)
            : selectStudentGameMakerSource(opts.studentFolderPath)!;
          const stageDir = fs.mkdtempSync(path.join(tmpRoot, "p201-stage-"));
          try {
            const staged = extractOrStageGameMakerProject(src, stageDir);
            packagedGmlSnapshots.push(
              fs.readFileSync(path.join(staged.projectRootDir, "objects", "obj_hero", "Step_0.gml"), "utf8").trim()
            );
            return {
              zipBuffer: fakeBundle,
              zipFileName: "hero.zip",
              zipSizeBytes: fakeBundle.length,
              sourceRelPath: src.relPath,
              sourceDigest: staged.sourceDigest,
              patchedSoundsCount: 0,
              patchedSoundNames: [],
              compileMs: 12,
            };
          } finally {
            fs.rmSync(stageDir, { recursive: true, force: true });
          }
        };

        try {
          const deployA = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
            classId: p201ClassId,
            studioId: "studio-mindx-1",
            studentIds: ["stu-p201-1"],
            packagerFn: snapshotPackager,
          });
          assert.equal(deployA.deployedStudentsCount, 1);
          assert.equal(mutatedMidUpload, true, "Hook must have mutated A -> B mid-upload");
          assert.equal(packagedGmlSnapshots[0], "x += 4;", "Deploy 1 must have packaged A");
          assert.equal(
            deployA.results[0].hasPendingLocalChanges,
            true,
            "[P2-01] Deploy 1 must report pending local changes detected after mid-upload edit"
          );

          const srcB = selectStudentGameMakerSource(stuP201Dir)!;
          const digestB = buildGxDeployCompositeDigest({
            sourceRelPath: srcB.relPath,
            sourceDigest: computeGameMakerSourceDigest(srcB),
            folderDigest: computeStudentFolderContentDigest(stuP201Dir).digest,
          });
          assert.notEqual(digestA, digestB);

          const dbAfterA = spckUploadRepo.findOne(p201ClassId, "stu-p201-1");
          assert.equal(
            dbAfterA?.lastGxGamesDeployedDigest,
            digestA,
            "[P2-01] DB MUST store A's packagedDigest, NEVER B's post-upload digest"
          );

          // Subsequent deploy MUST detect B as changed and upload B!
          const deployB = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
            classId: p201ClassId,
            studioId: "studio-mindx-1",
            studentIds: ["stu-p201-1"],
            packagerFn: snapshotPackager,
          });
          assert.equal(deployB.skippedUnchangedCount, 0, "[P2-01] Next deploy MUST NOT skip B");
          assert.equal(deployB.deployedStudentsCount, 1, "[P2-01] Next deploy must upload B");
          assert.equal(packagedGmlSnapshots[1], "x += 9;", "Deploy 2 must have packaged B");
          assert.equal(deployB.results[0].version, "1.0.1.0");
          assert.equal(deployB.results[0].hasPendingLocalChanges, undefined);
          assert.equal(
            spckUploadRepo.findOne(p201ClassId, "stu-p201-1")?.lastGxGamesDeployedDigest,
            digestB,
            "[P2-01] DB must now record B's packagedDigest"
          );

          // Third deploy with no more edits -> fast-skips cleanly
          const deploySkip = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
            classId: p201ClassId,
            studioId: "studio-mindx-1",
            studentIds: ["stu-p201-1"],
            packagerFn: snapshotPackager,
          });
          assert.equal(deploySkip.skippedUnchangedCount, 1);
          assert.equal(packagedGmlSnapshots.length, 2, "Fast-skip must not re-package");
        } finally {
          mockBackend.setOnBundleUpload(null);
        }
        console.log("  [PASS] [GX-04D] P2-01 mid-upload edit A -> B persistence & re-deploy verified.");
      }

      // -----------------------------------------------------------------------
      // [GX-04E] P2-03 (#06) Switching GX.games Studio with identical source MUST NOT skip
      // -----------------------------------------------------------------------
      console.log("\n[GX-04E] Verifying P2-03 Studio switch (Studio 1 -> Studio 2) never fast-skips...");
      {
        const p203ClassId = "VT-C4K-GI42";
        const stuP203Dir = path.join(tmpRoot, "GI42", "Studio_Switch");
        fs.mkdirSync(stuP203Dir, { recursive: true });
        dummyYyz.writeZip(path.join(stuP203Dir, "studio_game.yyz"));

        studentRepo.upsert({
          studentId: "stu-p203-1",
          classId: p203ClassId,
          fullName: "Lê Minh Quân",
          isActive: 1,
        });
        spckUploadRepo.upsert({
          ...baseRec1,
          classId: p203ClassId,
          studentId: "stu-p203-1",
          localFolderPath: stuP203Dir,
          projectTitle: "Studio Switch Quest",
          baseProjectTitle: "Studio Switch Quest",
          relatedLinksJson: "[]",
          gxGamesGameId: "",
          gxGamesStudioId: "",
          gxGamesLastVersion: "",
          lastGxGamesDeployedDigest: "",
        });

        // Deploy 1 -> Studio 1
        const studio1Run = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
          classId: p203ClassId,
          studioId: "studio-mindx-1",
          studentIds: ["stu-p203-1"],
          packagerFn: mockPackager,
        });
        assert.equal(studio1Run.deployedStudentsCount, 1);
        const gameIdStudio1 = studio1Run.results[0].gameId!;
        assert.equal(mockBackend.games.get(gameIdStudio1)?.studioId, "studio-mindx-1");
        assert.equal(spckUploadRepo.findOne(p203ClassId, "stu-p203-1")?.gxGamesStudioId, "studio-mindx-1");

        // Switch to Studio 2 with IDENTICAL source (0 edits, forceRedeploy = false) -> MUST NOT skip!
        const studio2Run = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
          classId: p203ClassId,
          studioId: "studio-mindx-2",
          studentIds: ["stu-p203-1"],
          packagerFn: mockPackager,
        });
        assert.equal(
          studio2Run.skippedUnchangedCount,
          0,
          "[P2-03] Switching Studio 1 -> Studio 2 with identical source MUST NOT fast-skip"
        );
        assert.equal(studio2Run.deployedStudentsCount, 1);
        const gameIdStudio2 = studio2Run.results[0].gameId!;
        assert.notEqual(
          gameIdStudio2,
          gameIdStudio1,
          "[P2-03] Must NOT reuse old Studio 1 gameId when switching to Studio 2"
        );
        assert.equal(studio2Run.results[0].studioChangedFrom, "studio-mindx-1");
        assert.equal(mockBackend.games.get(gameIdStudio2)?.studioId, "studio-mindx-2");
        assert.equal(mockBackend.games.get(gameIdStudio2)?.published, true);

        const dbStudio2 = spckUploadRepo.findOne(p203ClassId, "stu-p203-1");
        assert.equal(dbStudio2?.gxGamesStudioId, "studio-mindx-2");
        assert.equal(dbStudio2?.gxGamesGameId, gameIdStudio2);
        const studio2Links = JSON.parse(dbStudio2?.relatedLinksJson || "[]") as Array<{ url: string }>;
        assert.equal(studio2Links[0]?.url, `https://gx.games/games/${gameIdStudio2}`);

        // Repeat on Studio 2 with identical source -> NOW fast-skips cleanly
        const studio2Skip = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
          classId: p203ClassId,
          studioId: "studio-mindx-2",
          studentIds: ["stu-p203-1"],
          packagerFn: mockPackager,
        });
        assert.equal(studio2Skip.skippedUnchangedCount, 1);
        assert.equal(studio2Skip.deployedStudentsCount, 0);
        console.log("  [PASS] [GX-04E] P2-03 Studio switch deploy & fast-skip guard verified.");
      }

      // -----------------------------------------------------------------------
      // [GX-04F] Bonus: Reject HTTP 200 HTML error page & published=false on publishGame
      // -----------------------------------------------------------------------
      console.log("\n[GX-04F] Verifying GX.games publish confirmation (reject HTTP 200 HTML & published=false)...");
      {
        const pubClassId = "VT-C4K-GB19";
        const stuPubDir = path.join(tmpRoot, "GB19", "Publish_Confirm");
        fs.mkdirSync(stuPubDir, { recursive: true });
        dummyYyz.writeZip(path.join(stuPubDir, "confirm_game.yyz"));

        studentRepo.upsert({
          studentId: "stu-pub-1",
          classId: pubClassId,
          fullName: "Đặng Minh Khôi",
          isActive: 1,
        });
        spckUploadRepo.upsert({
          ...baseRec1,
          classId: pubClassId,
          studentId: "stu-pub-1",
          localFolderPath: stuPubDir,
          projectTitle: "Confirm Publish Quest",
          baseProjectTitle: "Confirm Publish Quest",
          relatedLinksJson: "[]",
          gxGamesGameId: "",
          gxGamesStudioId: "",
          gxGamesLastVersion: "",
          lastGxGamesDeployedDigest: "",
        });

        try {
          // (a) HTTP 200 HTML error page on /publish -> MUST throw/fail, NEVER save link or digest
          mockBackend.setPublishResponseMode("html_200");
          const htmlRun = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
            classId: pubClassId,
            studioId: "studio-mindx-1",
            studentIds: ["stu-pub-1"],
            packagerFn: mockPackager,
          });
          assert.equal(htmlRun.failedStudentsCount, 1, "HTTP 200 HTML on publishGame must fail");
          assert.equal(htmlRun.deployedStudentsCount, 0);
          assert.match(
            htmlRun.results[0]?.errorMessage || "",
            /JSON|HTML|không hợp lệ/i,
            "Error message must explain non-JSON/HTML response"
          );
          const dbAfterHtml = spckUploadRepo.findOne(pubClassId, "stu-pub-1");
          assert.equal(
            dbAfterHtml?.lastGxGamesDeployedDigest || "",
            "",
            "HTTP 200 HTML publish failure must NOT persist lastGxGamesDeployedDigest"
          );
          assert.equal(
            (dbAfterHtml?.relatedLinksJson || "").includes("gx.games/games/"),
            false,
            "HTTP 200 HTML publish failure must NOT save live gx.games link"
          );

          // Direct GxGamesApiClient check for HTTP 200 HTML
          const directClient = new GxGamesApiClient();
          const probeGame = await directClient.createGame({
            name: "ProbeHtmlPublish",
            studioId: "studio-mindx-1",
          });
          await directClient.uploadGameBundle(probeGame.gameId, "1.0.0.0", fakeBundle, "g.zip");
          const defaultLogoBuf = fs.readFileSync(
            path.join(root, "data", "config", "default-spck-thumbnail.png")
          );
          const { normalizeImagesToLms16x9 } = await import(
            "../src/lib/local-files/spck-image-normalizer"
          );
          const [norm16x9] = await normalizeImagesToLms16x9([{ buffer: defaultLogoBuf, fit: "contain" }]);
          assert.ok(norm16x9, "Normalized 16:9 cover PNG must not be null");
          await directClient.uploadCover(probeGame.gameId, norm16x9);
          await directClient.uploadGraphic(probeGame.gameId, norm16x9);
          await directClient.updateGame(probeGame.gameId, {
            title: "ProbeHtmlPublish",
            shortDescription: "Probe desc",
            ageRating: "EVERYONE",
            platforms: ["DESKTOP"],
          });
          await assert.rejects(
            () => directClient.publishGame(probeGame.gameId),
            (err: unknown) =>
              err instanceof GxGamesApiError && err.hasCode("invalid_response_format"),
            "GxGamesApiClient.publishGame must reject HTTP 200 HTML with GxGamesApiError"
          );

          // (b) HTTP 200 `{ data: { published: false, status: "DRAFT" } }` -> MUST fail, NEVER save link or digest
          mockBackend.setPublishResponseMode("published_false");
          const falseRun = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
            classId: pubClassId,
            studioId: "studio-mindx-1",
            studentIds: ["stu-pub-1"],
            packagerFn: mockPackager,
          });
          assert.equal(falseRun.failedStudentsCount, 1, "published=false must fail deploy");
          assert.equal(falseRun.deployedStudentsCount, 0);
          assert.match(
            falseRun.results[0]?.errorMessage || "",
            /xuất bản|DRAFT|published=false/i
          );
          const dbAfterFalse = spckUploadRepo.findOne(pubClassId, "stu-pub-1");
          assert.equal(
            dbAfterFalse?.lastGxGamesDeployedDigest || "",
            "",
            "published=false failure must NOT persist lastGxGamesDeployedDigest"
          );
          assert.equal(
            (dbAfterFalse?.relatedLinksJson || "").includes("gx.games/games/"),
            false,
            "published=false failure must NOT save live gx.games link"
          );

          // (c) HTTP 200 empty body on /publish + getGameDetails still unpublished -> MUST fail!
          mockBackend.setPublishResponseMode("empty_200_unpublished");
          const emptyUnpubRun = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
            classId: pubClassId,
            studioId: "studio-mindx-1",
            studentIds: ["stu-pub-1"],
            packagerFn: mockPackager,
          });
          assert.equal(
            emptyUnpubRun.failedStudentsCount,
            1,
            "Empty 200 /publish where getGameDetails reports published=false must fail"
          );
          const dbAfterEmptyUnpub = spckUploadRepo.findOne(pubClassId, "stu-pub-1");
          assert.equal(dbAfterEmptyUnpub?.lastGxGamesDeployedDigest || "", "");
          assert.equal((dbAfterEmptyUnpub?.relatedLinksJson || "").includes("gx.games/games/"), false);

          // (d) HTTP 204 empty body on /publish + getGameDetails confirms published=true -> MUST succeed (and NOT skip!)
          mockBackend.setPublishResponseMode("empty_200_published");
          const emptyPubRun = await SpckGxGamesDeployer.deployClassGameMakerToGxGames({
            classId: pubClassId,
            studioId: "studio-mindx-1",
            studentIds: ["stu-pub-1"],
            packagerFn: mockPackager,
          });
          assert.equal(emptyPubRun.skippedUnchangedCount, 0, "Retry after failed publish must NOT skip");
          assert.equal(emptyPubRun.deployedStudentsCount, 1, "Confirmed empty-body 204 publish via getGameDetails must succeed");
          assert.equal(emptyPubRun.results[0]?.status, "SUCCESS");
          const dbAfterConfirmed = spckUploadRepo.findOne(pubClassId, "stu-pub-1");
          assert.ok(Boolean(dbAfterConfirmed?.lastGxGamesDeployedDigest));
          assert.ok((dbAfterConfirmed?.relatedLinksJson || "").includes("gx.games/games/"));
        } finally {
          mockBackend.setPublishResponseMode("normal");
        }
        console.log("  [PASS] [GX-04F] GX.games publish confirmation (HTTP 200 HTML, published=false, empty-body verification) verified.");
      }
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

      // Seed synced classes_sessions rows so E2E classes have needsSync=false (never trigger live LMS auto-sync)
      for (const [cid, cname] of [
        ["VT-C4K-GA38", "GA - [Game Creator] Level Advanced (GameMaker Studio 2 & GML)"],
        ["VT-JSB16", "JSB - [Web Developer] Level Basic"],
        ["VT-C4K-PTA12", "PTA - [App Producer] Level Advanced"],
      ] as const) {
        classSessionRepo.upsert({
          classId: cid,
          className: cname,
          sessionId: `${cid}-S12`,
          sessionNumber: 12,
          topic: "SPCK Session 12",
          date: "2026-12-20",
        });
      }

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
        let nextDialogAction: "accept" | "dismiss" = "accept";
        let dialogCount = 0;
        page.on("dialog", (d) => {
          dialogCount += 1;
          if (nextDialogAction === "dismiss") {
            void d.dismiss();
          } else {
            void d.accept();
          }
        });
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

            const quickDeployBtn = page.locator('[data-testid="spck-gxgames-quick-deploy-btn"]');
            await quickDeployBtn.waitFor({
              state: "visible",
              timeout: 15000,
            });
            assert.ok(
              (await quickDeployBtn.textContent())?.includes("Up GX.games"),
              `[${theme}-${vp.width}] Default top button label must be 'Up GX.games'`
            );

            // Open Ngăn 2 (Tùy chọn nâng cao) -> check GX.games studio panel (single class-wide button on top bar)
            await page.locator('[data-testid="spck-advanced-tools-toggle"]').click();
            await page.locator('[data-testid="spck-gxgames-panel"]').waitFor({
              state: "visible",
              timeout: 10000,
            });
            await page.locator('[data-testid="spck-gxgames-studio-select"]').waitFor({
              state: "visible",
            });
            assert.equal(
              await page.locator('[data-testid="spck-gxgames-deploy-all-btn"]').count(),
              0,
              `[${theme}-${vp.width}] Duplicate spck-gxgames-deploy-all-btn must be removed`
            );

            // Check force checkbox wiring -> top button label switches to 'Đăng lại GX.games' with explicit scope tooltip
            const forceCheckbox = page.locator('[data-testid="spck-gxgames-force-checkbox"]');
            await forceCheckbox.waitFor({ state: "visible" });
            assert.equal(await forceCheckbox.isChecked(), false);
            await forceCheckbox.check();
            assert.ok(
              (await quickDeployBtn.textContent())?.includes("Đăng lại GX.games"),
              `[${theme}-${vp.width}] Top button label must switch to 'Đăng lại GX.games' when force checkbox is checked`
            );
            const forceTitle = (await quickDeployBtn.getAttribute("title")) || "";
            assert.ok(
              /ép đăng lại/i.test(forceTitle),
              `[${theme}-${vp.width}] Top button title must clearly state force redeploy scope, got '${forceTitle}'`
            );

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
              '[data-testid="spck-gxgames-login-btn"]',
            ]);

            await forceCheckbox.uncheck();
            assert.ok(
              (await quickDeployBtn.textContent())?.includes("Up GX.games"),
              `[${theme}-${vp.width}] Top button label must revert to 'Up GX.games' when force checkbox is unchecked`
            );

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

        // 4. Verify top quick button: cancel resets forceRedeploy with 0 requests, accept forwards forceRedeploy: true & resets, AND class/session switch reset
        await page.goto(`${baseUrl}/final-project?classId=VT-C4K-GA38&sessionNumber=12`, {
          waitUntil: "load",
        });
        await waitForReactHydrated(page);
        await page.locator('[data-testid="spck-advanced-tools-toggle"]').click();
        const forceCb = page.locator('[data-testid="spck-gxgames-force-checkbox"]');
        const quickBtn = page.locator('[data-testid="spck-gxgames-quick-deploy-btn"]');
        await forceCb.waitFor({ state: "visible", timeout: 10000 });

        const capturedDeployBodies: Array<Record<string, any>> = [];
        await page.route("**/api/spck/deploy-gxgames", async (route) => {
          capturedDeployBodies.push(route.request().postDataJSON());
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              success: true,
              records: [],
              deployResult: {
                totalRequested: 1,
                deployedStudentsCount: 1,
                skippedUnchangedCount: 0,
                skippedNoGameMakerCount: 0,
                failedStudentsCount: 0,
                results: [],
              },
            }),
          });
        });

        // 4a. Cancel confirm dialog on approved row -> 0 deploy requests AND force checkbox resets to false
        await forceCb.check();
        assert.ok((await quickBtn.textContent())?.includes("Đăng lại GX.games"));
        const dialogsBeforeCancel = dialogCount;
        nextDialogAction = "dismiss";
        await quickBtn.click();
        await page.waitForFunction(
          () => {
            const cb = document.querySelector('[data-testid="spck-gxgames-force-checkbox"]') as HTMLInputElement | null;
            return Boolean(cb && !cb.checked);
          },
          null,
          { timeout: 10000 }
        );
        await page.waitForTimeout(200);
        assert.ok(
          dialogCount > dialogsBeforeCancel,
          "Clicking force redeploy with APPROVED student must prompt confirmation dialog"
        );
        assert.equal(
          capturedDeployBodies.length,
          0,
          "Canceling confirm dialog must fire 0 /api/spck/deploy-gxgames requests"
        );
        assert.ok(
          (await quickBtn.textContent())?.includes("Up GX.games"),
          "Top button label must reset to 'Up GX.games' when confirm dialog is canceled"
        );

        // 4b. Accept confirm dialog -> forwards forceRedeploy: true and resets checkbox after run
        nextDialogAction = "accept";
        await forceCb.check();
        assert.ok((await quickBtn.textContent())?.includes("Đăng lại GX.games"));
        await quickBtn.click();
        await page.waitForFunction(
          () => {
            const cb = document.querySelector('[data-testid="spck-gxgames-force-checkbox"]') as HTMLInputElement | null;
            return Boolean(cb && !cb.checked);
          },
          null,
          { timeout: 15000 }
        );
        await page.unroute("**/api/spck/deploy-gxgames");
        assert.equal(
          capturedDeployBodies.length,
          1,
          "Expected exactly 1 /api/spck/deploy-gxgames request on accepted deploy"
        );
        assert.equal(
          capturedDeployBodies[0]?.forceRedeploy,
          true,
          "Top spck-gxgames-quick-deploy-btn must forward forceRedeploy: true when checkbox is checked"
        );
        assert.ok(
          (await quickBtn.textContent())?.includes("Up GX.games"),
          "Top button label must reset to 'Up GX.games' after force redeploy completes"
        );

        // 4c. Class switch resets forceRedeploy checkbox
        await forceCb.check();
        assert.equal(await forceCb.isChecked(), true);
        const classSelect = page.locator("select").first();
        await classSelect.selectOption("VT-JSB16");
        await page.waitForFunction(
          () => !document.querySelector('[data-testid="spck-gxgames-quick-deploy-btn"]'),
          null,
          { timeout: 10000 }
        );
        await classSelect.selectOption("VT-C4K-GA38");
        await quickBtn.waitFor({ state: "visible", timeout: 15000 });
        assert.equal(
          await forceCb.isChecked(),
          false,
          "Switching selectedClassId must reset spck-gxgames-force-checkbox to false"
        );
        assert.ok(
          (await quickBtn.textContent())?.includes("Up GX.games"),
          "Top button label must be 'Up GX.games' after switching back to GameMaker class"
        );

        // 4d. Session switch resets forceRedeploy checkbox
        await forceCb.check();
        assert.equal(await forceCb.isChecked(), true);
        assert.ok((await quickBtn.textContent())?.includes("Đăng lại GX.games"));
        await page.getByRole("button", { name: /^Buổi 13$/ }).click();
        await page.waitForFunction(
          () => {
            const cb = document.querySelector('[data-testid="spck-gxgames-force-checkbox"]') as HTMLInputElement | null;
            return Boolean(cb && !cb.checked);
          },
          null,
          { timeout: 10000 }
        );
        assert.ok(
          (await quickBtn.textContent())?.includes("Up GX.games"),
          "Switching selectedSessionNumber must reset spck-gxgames-force-checkbox and revert top button to 'Up GX.games'"
        );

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
    await closeDemoWebPreviewServer().catch(() => {});
    mockBackend.server.closeAllConnections?.();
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
