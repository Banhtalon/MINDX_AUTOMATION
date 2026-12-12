/**
 * MINDX AUTOMATION BOT - ISOLATED LOCAL WEB & MEDIA PREVIEW SERVER FOR DEMO DAY
 * Serves static student Web projects, `.sb3`/`.pdf` files (`/p/<token>/...`),
 * GameMaker OperaGX WASM bundles (`/gm/<token>/...` with COOP/COEP/CORP), and
 * cached/local Slide PDFs (`/slide/<token>/...`) over an ephemeral loopback port
 * (`127.0.0.1:0`) isolated from `:3000`, using random 36-hex tokens and strict containment checks.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { isSensitiveSecretFile } from "../local-files/spck-scanner";
import {
  assertPathAllowed,
  getAllowedDirectories,
  isPathAllowed,
} from "../security/path-allowlist";

const TURBOWARP_ORIGIN = "https://turbowarp.org";

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
  ".unx": "application/octet-stream",
  ".data": "application/octet-stream",
  ".sb3": "application/x.scratch.sb3",
};

interface DemoPreviewServerState {
  server: http.Server | null;
  port: number | null;
  startPromise: Promise<number> | null;
  tokenToRoot: Map<string, string>;
  rootToToken: Map<string, string>;
  gmTokenToRoot: Map<string, string>;
  gmRootToToken: Map<string, string>;
  zipTokenToRoot: Map<string, string>;
  zipRootToToken: Map<string, string>;
  slideTokenToFile: Map<string, string>;
  slideFileToToken: Map<string, string>;
}

const g = globalThis as unknown as {
  __mindxDemoWebPreviewState?: DemoPreviewServerState;
};

function getState(): DemoPreviewServerState {
  if (!g.__mindxDemoWebPreviewState) {
    g.__mindxDemoWebPreviewState = {
      server: null,
      port: null,
      startPromise: null,
      tokenToRoot: new Map(),
      rootToToken: new Map(),
      gmTokenToRoot: new Map(),
      gmRootToToken: new Map(),
      zipTokenToRoot: new Map(),
      zipRootToToken: new Map(),
      slideTokenToFile: new Map(),
      slideFileToToken: new Map(),
    };
  }
  const st = g.__mindxDemoWebPreviewState;
  if (!st.gmTokenToRoot) st.gmTokenToRoot = new Map();
  if (!st.gmRootToToken) st.gmRootToToken = new Map();
  if (!st.zipTokenToRoot) st.zipTokenToRoot = new Map();
  if (!st.zipRootToToken) st.zipRootToToken = new Map();
  if (!st.slideTokenToFile) st.slideTokenToFile = new Map();
  if (!st.slideFileToToken) st.slideFileToToken = new Map();
  return st;
}

function getGmWasmBaseDir(): string {
  return path.resolve(os.tmpdir(), "mindx-demo-gm-wasm");
}

function getZipStageBaseDir(): string {
  return path.resolve(os.tmpdir(), "mindx-demo-zip-stage");
}

function getSlideCacheBaseDir(): string {
  return path.resolve(os.tmpdir(), "mindx-demo-slide-cache");
}

function isLoopbackAddress(addr: string | undefined | null): boolean {
  const clean = String(addr || "").trim();
  return clean === "127.0.0.1" || clean === "::1" || clean === "::ffff:127.0.0.1";
}

function normalizeRootKey(realDir: string): string {
  return process.platform === "win32" ? realDir.toLowerCase() : realDir;
}

function isStrictChildPath(baseReal: string, targetReal: string): boolean {
  const normBase = normalizeRootKey(baseReal);
  const normTarget = normalizeRootKey(targetReal);
  const prefix = normBase.endsWith(path.sep) ? normBase : normBase + path.sep;
  return normTarget.startsWith(prefix);
}

function isContainedOrEqualPath(baseReal: string, targetReal: string): boolean {
  const normBase = normalizeRootKey(baseReal);
  const normTarget = normalizeRootKey(targetReal);
  const prefix = normBase.endsWith(path.sep) ? normBase : normBase + path.sep;
  return normTarget === normBase || normTarget.startsWith(prefix);
}

/**
 * Verifies no path component below `baseDir` (up to and including `targetPath`) is a symlink.
 */
function hasNoSymlinkBelowBase(baseDir: string, targetPath: string): boolean {
  let baseResolved = path.resolve(baseDir);
  let targetResolved = path.resolve(targetPath);

  if (!isContainedOrEqualPath(baseResolved, targetResolved)) {
    try {
      const baseReal = fs.realpathSync(baseResolved);
      if (isContainedOrEqualPath(baseReal, targetResolved)) {
        baseResolved = baseReal;
      } else {
        return false;
      }
    } catch {
      return false;
    }
  }

  const rel = path.relative(baseResolved, targetResolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return false;
  }

  const segs = rel.split(/[\\/]+/).filter(Boolean);
  let current = baseResolved;
  for (const seg of segs) {
    current = path.join(current, seg);
    try {
      const st = fs.lstatSync(current);
      if (st.isSymbolicLink()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function validateTempCacheSubDir(
  targetDir: string,
  cacheBaseDir: string,
  label: string
): { ok: true; realDir: string; baseReal: string } | { ok: false; status: number; reason: string } {
  const raw = String(targetDir || "").trim();
  if (!raw || raw.includes("\0")) {
    return { ok: false, status: 403, reason: `Invalid ${label} directory` };
  }

  let baseReal = "";
  try {
    const baseStat = fs.lstatSync(cacheBaseDir);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      return { ok: false, status: 403, reason: `Invalid ${label} cache root` };
    }
    baseReal = fs.realpathSync(cacheBaseDir);
  } catch {
    return { ok: false, status: 404, reason: `${label} cache root missing` };
  }

  const resolved = path.resolve(raw);
  try {
    const dirStat = fs.lstatSync(resolved);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { ok: false, status: 403, reason: `${label} dir symlink rejected` };
    }
    const realDir = fs.realpathSync(resolved);
    if (!isStrictChildPath(baseReal, realDir)) {
      return { ok: false, status: 403, reason: `${label} dir outside cache root` };
    }
    if (!hasNoSymlinkBelowBase(cacheBaseDir, resolved)) {
      return { ok: false, status: 403, reason: "Symlink ancestor rejected" };
    }
    return { ok: true, realDir, baseReal };
  } catch {
    return { ok: false, status: 404, reason: `${label} directory missing` };
  }
}

function validateGmWasmDir(
  wasmDir: string
): { ok: true; realDir: string; gmBaseReal: string } | { ok: false; status: number; reason: string } {
  const res = validateTempCacheSubDir(wasmDir, getGmWasmBaseDir(), "GameMaker WASM");
  if (!res.ok) return res;
  return { ok: true, realDir: res.realDir, gmBaseReal: res.baseReal };
}

function validateZipStageDir(
  stagedDir: string
): { ok: true; realDir: string; zipBaseReal: string } | { ok: false; status: number; reason: string } {
  const res = validateTempCacheSubDir(stagedDir, getZipStageBaseDir(), "Zip Stage");
  if (!res.ok) return res;
  return { ok: true, realDir: res.realDir, zipBaseReal: res.baseReal };
}

function resolveContainedNonSymlinkFile(
  rootDir: string,
  relSegments: string[],
  mode: "allowlist" | "gm_wasm" | "zip_stage" = "allowlist"
): { ok: true; filePath: string } | { ok: false; status: number; reason: string } {
  let rootReal = "";
  let outerBaseReal: string | null = null;

  if (mode === "allowlist") {
    try {
      assertPathAllowed(rootDir);
    } catch {
      return { ok: false, status: 403, reason: "Root outside allowlist" };
    }
    try {
      const rootStat = fs.lstatSync(rootDir);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return { ok: false, status: 403, reason: "Invalid student root" };
      }
      rootReal = fs.realpathSync(rootDir);
    } catch {
      return { ok: false, status: 404, reason: "Student folder missing" };
    }
  } else if (mode === "gm_wasm") {
    const gmCheck = validateGmWasmDir(rootDir);
    if (!gmCheck.ok) {
      return gmCheck;
    }
    rootReal = gmCheck.realDir;
    outerBaseReal = gmCheck.gmBaseReal;
  } else {
    const zipCheck = validateZipStageDir(rootDir);
    if (!zipCheck.ok) {
      return zipCheck;
    }
    rootReal = zipCheck.realDir;
    outerBaseReal = zipCheck.zipBaseReal;
  }

  let current = rootDir;
  for (let i = 0; i < relSegments.length; i++) {
    const seg = relSegments[i];
    if (!seg || seg === "." || seg === ".." || seg.includes("\0") || seg.startsWith(".")) {
      return { ok: false, status: 403, reason: "Invalid segment" };
    }
    if (isSensitiveSecretFile(seg)) {
      return { ok: false, status: 403, reason: "Forbidden sensitive file" };
    }
    current = path.join(current, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(current);
    } catch {
      return { ok: false, status: 404, reason: "Not found" };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, status: 403, reason: "Symlink rejected" };
    }
    if (i < relSegments.length - 1 && !st.isDirectory()) {
      return { ok: false, status: 404, reason: "Not a directory" };
    }
  }

  try {
    if (mode === "allowlist") {
      assertPathAllowed(current);
    }
    const realTarget = fs.realpathSync(current);
    if (!isContainedOrEqualPath(rootReal, realTarget)) {
      return { ok: false, status: 403, reason: "Escaped preview root" };
    }
    if (outerBaseReal && !isStrictChildPath(outerBaseReal, realTarget)) {
      return { ok: false, status: 403, reason: "Escaped GameMaker WASM cache root" };
    }

    const finalStat = fs.lstatSync(current);
    if (finalStat.isDirectory()) {
      const idxHtml = path.join(current, "index.html");
      if (fs.existsSync(idxHtml)) {
        return resolveContainedNonSymlinkFile(rootDir, [...relSegments, "index.html"], mode);
      }
      return { ok: false, status: 404, reason: "Directory index missing" };
    }
    if (!finalStat.isFile()) {
      return { ok: false, status: 403, reason: "Not a regular file" };
    }
    const rawPreviewBuf = finalStat.size <= 64 * 1024 ? fs.readFileSync(current) : undefined;
    if (isSensitiveSecretFile(path.basename(current), rawPreviewBuf)) {
      return { ok: false, status: 403, reason: "Sensitive file blocked" };
    }
    return { ok: true, filePath: current };
  } catch {
    return { ok: false, status: 403, reason: "Access denied" };
  }
}

function validateLocalSlidePdfFile(
  filePath: string
): { ok: true; realFilePath: string } | { ok: false; status: number; reason: string } {
  const raw = String(filePath || "").trim();
  if (!raw || raw.includes("\0")) {
    return { ok: false, status: 403, reason: "Invalid PDF path" };
  }

  const resolved = path.resolve(raw);
  if (path.extname(resolved).toLowerCase() !== ".pdf") {
    return { ok: false, status: 403, reason: "Only .pdf files are allowed for slide preview" };
  }

  let st: fs.Stats;
  try {
    st = fs.lstatSync(resolved);
  } catch {
    return { ok: false, status: 404, reason: "PDF file not found" };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, status: 403, reason: "Symlink or non-file rejected" };
  }

  const baseName = path.basename(resolved);
  if (baseName.startsWith(".") || isSensitiveSecretFile(baseName)) {
    return { ok: false, status: 403, reason: "Forbidden file" };
  }

  let realFile = "";
  try {
    realFile = fs.realpathSync(resolved);
  } catch {
    return { ok: false, status: 404, reason: "PDF file not found" };
  }

  if (path.extname(realFile).toLowerCase() !== ".pdf") {
    return { ok: false, status: 403, reason: "Resolved file is not a .pdf" };
  }

  // Zone 1: os.tmpdir()/mindx-demo-slide-cache/
  const slideCacheBase = getSlideCacheBaseDir();
  if (fs.existsSync(slideCacheBase)) {
    try {
      const cacheStat = fs.lstatSync(slideCacheBase);
      if (!cacheStat.isSymbolicLink() && cacheStat.isDirectory()) {
        const realCacheBase = fs.realpathSync(slideCacheBase);
        if (isStrictChildPath(realCacheBase, realFile)) {
          if (!hasNoSymlinkBelowBase(slideCacheBase, resolved)) {
            return { ok: false, status: 403, reason: "Symlink ancestor rejected" };
          }
          return { ok: true, realFilePath: realFile };
        }
      }
    } catch {
      // Fall through to allowlist check
    }
  }

  // Zone 2: assertPathAllowed student folders
  if (isPathAllowed(resolved) && isPathAllowed(realFile)) {
    try {
      assertPathAllowed(resolved);
      const allowedRoots = getAllowedDirectories();
      const matchedWithoutSymlink = allowedRoots.some((root) =>
        hasNoSymlinkBelowBase(root, resolved)
      );
      if (!matchedWithoutSymlink) {
        return { ok: false, status: 403, reason: "Symlink ancestor rejected" };
      }
      return { ok: true, realFilePath: realFile };
    } catch {
      return { ok: false, status: 403, reason: "PDF outside allowlist" };
    }
  }

  return { ok: false, status: 403, reason: "PDF outside allowed directories" };
}

function streamFileResponse(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string,
  extraHeaders?: Record<string, string>
) {
  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME_BY_EXT[ext] || "application/octet-stream";

  try {
    const st = fs.statSync(filePath);
    const headers: Record<string, string> = {
      "Content-Type": mime,
      "Content-Length": String(st.size),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      ...(extraHeaders || {}),
    };
    if (ext === ".pdf" && !headers["Content-Disposition"]) {
      headers["Content-Disposition"] = "inline";
    }
    res.writeHead(200, headers);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      }
      res.end();
    });
    stream.pipe(res);
  } catch {
    res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Read error");
  }
}

function decodeRouteSegments(
  rawRest: string,
  defaultSegments: string[]
): { ok: true; segments: string[] } | { ok: false } {
  try {
    const rawParts = rawRest.split("/").filter((s) => s.length > 0);
    const decoded = rawParts.map((seg) => decodeURIComponent(seg));
    return { ok: true, segments: decoded.length > 0 ? decoded : defaultSegments };
  } catch {
    return { ok: false };
  }
}

function handlePreviewRequest(req: http.IncomingMessage, res: http.ServerResponse) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }

  const method = req.method || "";
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed");
    return;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Bad Request");
    return;
  }

  const state = getState();

  // Route 1: /p/<36-hex>/... (Student static web, .sb3, .pdf)
  const pMatch = parsedUrl.pathname.match(/^\/p\/([a-f0-9]{36})(?:\/(.*))?$/i);
  if (pMatch) {
    const token = pMatch[1].toLowerCase();
    const rootDir = state.tokenToRoot.get(token);
    if (!rootDir) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Invalid token");
      return;
    }

    const decoded = decodeRouteSegments(pMatch[2] || "index.html", ["index.html"]);
    if (!decoded.ok) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad path encoding");
      return;
    }

    const resolved = resolveContainedNonSymlinkFile(rootDir, decoded.segments, "allowlist");
    if (!resolved.ok) {
      res.writeHead(resolved.status, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(resolved.reason);
      return;
    }

    const ext = path.extname(resolved.filePath).toLowerCase();
    if (method === "OPTIONS") {
      if (ext !== ".sb3") {
        res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Method Not Allowed");
        return;
      }
      const reqOrigin = String(req.headers.origin || "").trim();
      if (reqOrigin && reqOrigin !== TURBOWARP_ORIGIN) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden origin");
        return;
      }
      res.writeHead(204, {
        "Access-Control-Allow-Origin": TURBOWARP_ORIGIN,
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Range",
        "Access-Control-Allow-Private-Network": "true",
        "Access-Control-Max-Age": "600",
        Vary: "Origin",
      });
      res.end();
      return;
    }

    const extraHeaders: Record<string, string> = {};
    if (ext === ".sb3") {
      extraHeaders["Access-Control-Allow-Origin"] = TURBOWARP_ORIGIN;
      extraHeaders["Access-Control-Allow-Private-Network"] = "true";
      extraHeaders["Vary"] = "Origin";
    }
    streamFileResponse(req, res, resolved.filePath, extraHeaders);
    return;
  }

  // Non-GET/HEAD not allowed on any route other than /p/*.sb3
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed");
    return;
  }

  // Route 2: /gm/<36-hex>/... (GameMaker OperaGX WASM with COOP/COEP/CORP)
  const gmMatch = parsedUrl.pathname.match(/^\/gm\/([a-f0-9]{36})(?:\/(.*))?$/i);
  if (gmMatch) {
    const token = gmMatch[1].toLowerCase();
    const wasmDir = state.gmTokenToRoot.get(token);
    if (!wasmDir) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Invalid token");
      return;
    }

    const decoded = decodeRouteSegments(gmMatch[2] || "index.html", ["index.html"]);
    if (!decoded.ok) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad path encoding");
      return;
    }

    const resolved = resolveContainedNonSymlinkFile(wasmDir, decoded.segments, "gm_wasm");
    if (!resolved.ok) {
      res.writeHead(resolved.status, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(resolved.reason);
      return;
    }

    streamFileResponse(req, res, resolved.filePath, {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cross-Origin-Resource-Policy": "same-origin",
    });
    return;
  }

  // Route 2b: /z/<36-hex>/... (Staged student .zip static web preview strictly inside mindx-demo-zip-stage)
  const zMatch = parsedUrl.pathname.match(/^\/z\/([a-f0-9]{36})(?:\/(.*))?$/i);
  if (zMatch) {
    const token = zMatch[1].toLowerCase();
    const stagedDir = state.zipTokenToRoot.get(token);
    if (!stagedDir) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Invalid token");
      return;
    }

    const decoded = decodeRouteSegments(zMatch[2] || "index.html", ["index.html"]);
    if (!decoded.ok) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad path encoding");
      return;
    }

    const resolved = resolveContainedNonSymlinkFile(stagedDir, decoded.segments, "zip_stage");
    if (!resolved.ok) {
      res.writeHead(resolved.status, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(resolved.reason);
      return;
    }

    streamFileResponse(req, res, resolved.filePath);
    return;
  }

  // Route 3: /slide/<36-hex>(/<filename.pdf>)? (Single registered local or cached Slide PDF)
  const slideMatch = parsedUrl.pathname.match(/^\/slide\/([a-f0-9]{36})(?:\/(.*))?$/i);
  if (slideMatch) {
    const token = slideMatch[1].toLowerCase();
    const mappedFile = state.slideTokenToFile.get(token);
    if (!mappedFile) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Invalid token");
      return;
    }

    const rawSuffix = slideMatch[2] || "";
    if (rawSuffix) {
      let decodedName = "";
      try {
        decodedName = decodeURIComponent(rawSuffix);
      } catch {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Bad path encoding");
        return;
      }
      if (
        decodedName.includes("/") ||
        decodedName.includes("\\") ||
        decodedName.includes("\0") ||
        decodedName === "." ||
        decodedName === ".."
      ) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Invalid slide path");
        return;
      }
      if (decodedName !== path.basename(mappedFile)) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }
    }

    const checked = validateLocalSlidePdfFile(mappedFile);
    if (!checked.ok) {
      res.writeHead(checked.status, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(checked.reason);
      return;
    }

    streamFileResponse(req, res, checked.realFilePath, {
      "Content-Disposition": "inline",
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not Found");
}

export async function ensureDemoWebPreviewServer(): Promise<number> {
  const state = getState();
  if (state.server && state.port !== null && state.server.listening) {
    return state.port;
  }
  if (state.startPromise) {
    return state.startPromise;
  }

  state.startPromise = new Promise<number>((resolve, reject) => {
    const srv = http.createServer(handlePreviewRequest);
    srv.once("error", (err) => {
      state.startPromise = null;
      reject(err);
    });
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as AddressInfo | null;
      if (!addr || typeof addr.port !== "number") {
        state.startPromise = null;
        reject(new Error("Failed to bind Demo Web Preview server"));
        return;
      }
      state.server = srv;
      state.port = addr.port;
      state.startPromise = null;
      resolve(addr.port);
    });
  });

  return state.startPromise;
}

function registerStudentRootToken(studentRootDir: string): {
  token: string;
  realRoot: string;
} {
  const safeRoot = assertPathAllowed(studentRootDir);
  const rootStat = fs.lstatSync(safeRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("Thư mục học sinh không hợp lệ hoặc là symlink.");
  }
  const realRoot = fs.realpathSync(safeRoot);
  const key = normalizeRootKey(realRoot);

  const state = getState();
  let token = state.rootToToken.get(key);
  if (!token) {
    token = crypto.randomBytes(18).toString("hex");
    state.rootToToken.set(key, token);
    state.tokenToRoot.set(token, realRoot);
  }
  return { token, realRoot };
}

/**
 * Registers a safely staged `.zip` directory strictly inside `os.tmpdir()/mindx-demo-zip-stage/`
 * and returns a loopback preview URL (`/z/<token>/...`).
 */
export async function ensureStagedZipWebPreviewUrl(
  stagedDir: string,
  relHtmlPath: string
): Promise<string> {
  const checked = validateZipStageDir(stagedDir);
  if (!checked.ok) {
    throw new Error(`Thư mục giải nén .zip không hợp lệ: ${checked.reason}`);
  }

  const key = normalizeRootKey(checked.realDir);
  const state = getState();
  let token = state.zipRootToToken.get(key);
  if (!token) {
    token = crypto.randomBytes(18).toString("hex");
    state.zipRootToToken.set(key, token);
    state.zipTokenToRoot.set(token, checked.realDir);
  }

  const port = await ensureDemoWebPreviewServer();
  const cleanSegs = relHtmlPath
    .replace(/\\/g, "/")
    .split("/")
    .filter((s) => s.length > 0 && s !== "." && s !== "..")
    .map((s) => encodeURIComponent(s));

  return `http://127.0.0.1:${port}/z/${token}/${cleanSegs.join("/")}`;
}

/**
 * Registers `studentRootDir` and returns a clean loopback URL for `relHtmlPath`
 * (e.g. `http://127.0.0.1:54123/p/<token>/index.html`).
 * Transparently routes staged `.zip` temp directories under `os.tmpdir()/mindx-demo-zip-stage/`
 * to the isolated `/z/<token>/...` handler.
 */
export async function ensureStudentWebPreviewUrl(
  studentRootDir: string,
  relHtmlPath: string
): Promise<string> {
  if (!isPathAllowed(studentRootDir) && validateZipStageDir(studentRootDir).ok) {
    return ensureStagedZipWebPreviewUrl(studentRootDir, relHtmlPath);
  }
  const { token } = registerStudentRootToken(studentRootDir);
  const port = await ensureDemoWebPreviewServer();
  const cleanSegs = relHtmlPath
    .replace(/\\/g, "/")
    .split("/")
    .filter((s) => s.length > 0 && s !== "." && s !== "..")
    .map((s) => encodeURIComponent(s));

  return `http://127.0.0.1:${port}/p/${token}/${cleanSegs.join("/")}`;
}

/**
 * Validates `relPath` strictly inside `studentRootDir` (no traversal, symlinks, or sensitive files)
 * and returns a loopback preview URL on `/p/<token>/...` (for `.sb3`, `.pdf`, or `.html`).
 */
export async function ensureStudentFilePreviewUrl(
  studentRootDir: string,
  relPath: string
): Promise<string> {
  const rawRel = String(relPath || "").trim();
  if (!rawRel || rawRel.includes("\0")) {
    throw new Error("Đường dẫn tệp không hợp lệ.");
  }
  if (/^[a-z]:/i.test(rawRel) || rawRel.startsWith("/") || rawRel.startsWith("\\")) {
    throw new Error("Chỉ chấp nhận đường dẫn tương đối bên trong thư mục học sinh.");
  }

  const rawSegs = rawRel
    .replace(/\\/g, "/")
    .split("/")
    .filter((s) => s.length > 0);
  if (rawSegs.length === 0 || rawSegs.some((s) => s === "." || s === "..")) {
    throw new Error("Đường dẫn tệp vượt ra ngoài thư mục học sinh.");
  }

  const { token, realRoot } = registerStudentRootToken(studentRootDir);
  const check = resolveContainedNonSymlinkFile(realRoot, rawSegs, "allowlist");
  if (!check.ok) {
    throw new Error(`Không thể cấp đường dẫn xem trước tệp: ${check.reason}`);
  }

  const port = await ensureDemoWebPreviewServer();
  const encodedSegs = rawSegs.map((s) => encodeURIComponent(s));
  return `http://127.0.0.1:${port}/p/${token}/${encodedSegs.join("/")}`;
}

/**
 * Registers a compiled GameMaker OperaGX WASM output folder strictly inside
 * `os.tmpdir()/mindx-demo-gm-wasm/` and returns `http://127.0.0.1:<port>/gm/<token>/index.html`
 * served with COOP/COEP/CORP isolation headers for `SharedArrayBuffer`.
 */
export async function ensureGameMakerWasmPreviewUrl(wasmDir: string): Promise<string> {
  const checked = validateGmWasmDir(wasmDir);
  if (!checked.ok) {
    throw new Error(`Thư mục GameMaker WASM không hợp lệ: ${checked.reason}`);
  }

  const key = normalizeRootKey(checked.realDir);
  const state = getState();
  let token = state.gmRootToToken.get(key);
  if (!token) {
    token = crypto.randomBytes(18).toString("hex");
    state.gmRootToToken.set(key, token);
    state.gmTokenToRoot.set(token, checked.realDir);
  }

  const port = await ensureDemoWebPreviewServer();
  return `http://127.0.0.1:${port}/gm/${token}/index.html`;
}

/**
 * Registers a single `.pdf` slide file located inside either an allowlisted student folder
 * or `os.tmpdir()/mindx-demo-slide-cache/` and returns an inline loopback preview URL.
 */
export async function ensureLocalSlidePdfPreviewUrl(filePath: string): Promise<string> {
  const checked = validateLocalSlidePdfFile(filePath);
  if (!checked.ok) {
    throw new Error(`Không thể cấp đường dẫn Slide PDF: ${checked.reason}`);
  }

  const key = normalizeRootKey(checked.realFilePath);
  const state = getState();
  let token = state.slideFileToToken.get(key);
  if (!token) {
    token = crypto.randomBytes(18).toString("hex");
    state.slideFileToToken.set(key, token);
    state.slideTokenToFile.set(token, checked.realFilePath);
  }

  const port = await ensureDemoWebPreviewServer();
  return `http://127.0.0.1:${port}/slide/${token}/${encodeURIComponent(path.basename(checked.realFilePath))}`;
}

export async function closeDemoWebPreviewServer(): Promise<void> {
  const state = getState();
  const srv = state.server;
  state.server = null;
  state.port = null;
  state.startPromise = null;
  state.tokenToRoot.clear();
  state.rootToToken.clear();
  state.gmTokenToRoot.clear();
  state.gmRootToToken.clear();
  state.zipTokenToRoot.clear();
  state.zipRootToToken.clear();
  state.slideTokenToFile.clear();
  state.slideFileToToken.clear();
  if (!srv) return;
  await new Promise<void>((resolve) => {
    srv.close(() => resolve());
  });
}
