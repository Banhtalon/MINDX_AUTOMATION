/**
 * MINDX AUTOMATION BOT - GX.GAMES OPERA OAUTH2 AUTHENTICATION MANAGER
 * Manages official Opera OAuth2 (`gxe-gamemaker-cli`) sign-in via a temporary
 * local-only callback server (`127.0.0.1:53784`), atomic token storage under
 * `resolveConfigDir()/gxgames_auth.json`, and single-flight refresh_token renewal.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { resolveConfigDir } from "../db/json-config";
import { assertPathAllowed } from "../security/path-allowlist";
import { redactSecrets } from "../security/secret-redactor";

export const GXGAMES_OAUTH_CLIENT_ID = "gxe-gamemaker-cli";
export const GXGAMES_OAUTH_SCOPES = [
  "https://api.gx.games/gamedev:write",
  "https://api.gx.games/gamedev:read",
].join("+");

const DEFAULT_OAUTH_BASE_URL = "https://oauth2.opera-api.com";
const DEFAULT_API_BASE_URL = "https://api.gx.games";
const DEFAULT_OAUTH_REDIRECT_PORT = 53784;
const OAUTH_LOGIN_TIMEOUT_MS = 180_000;
const AUTH_FILENAME = "gxgames_auth.json";

export interface GxGamesStudioOption {
  studioId: string;
  name: string;
}

export interface StoredGxGamesAuth {
  accessToken: string;
  expiresAt: number;
  refreshToken?: string;
  profileName?: string;
  selectedStudioId?: string;
  selectedStudioName?: string;
  cachedStudios?: GxGamesStudioOption[];
  updatedAt: string;
}

export interface PublicGxGamesAuthStatus {
  authenticated: boolean;
  profileName?: string;
  selectedStudioId?: string;
  selectedStudioName?: string;
  studios: GxGamesStudioOption[];
  loginInProgress: boolean;
}

export function getOperaOAuthBaseUrl(): string {
  const custom = String(process.env.MINDX_GXGAMES_OAUTH_BASE_URL || "").trim();
  return custom ? custom.replace(/\/+$/, "") : DEFAULT_OAUTH_BASE_URL;
}

export function getGxGamesApiBaseUrl(): string {
  const custom = String(process.env.MINDX_GXGAMES_API_BASE_URL || "").trim();
  return custom ? custom.replace(/\/+$/, "") : DEFAULT_API_BASE_URL;
}

export function getOAuthRedirectPort(): number {
  const raw = Number(process.env.MINDX_GXGAMES_OAUTH_PORT);
  if (Number.isInteger(raw) && raw >= 1024 && raw <= 65535) {
    return raw;
  }
  return DEFAULT_OAUTH_REDIRECT_PORT;
}

function resolveAuthFilePath(): string {
  const configDir = assertPathAllowed(resolveConfigDir());
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }
  return assertPathAllowed(path.join(configDir, AUTH_FILENAME));
}

export function readStoredGxGamesAuth(): StoredGxGamesAuth | null {
  try {
    const filePath = resolveAuthFilePath();
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw) as Partial<StoredGxGamesAuth>;
    if (!parsed || typeof parsed.accessToken !== "string" || !parsed.accessToken.trim()) {
      return null;
    }
    return {
      accessToken: parsed.accessToken,
      expiresAt: Number(parsed.expiresAt) || 0,
      refreshToken: typeof parsed.refreshToken === "string" ? parsed.refreshToken : undefined,
      profileName: typeof parsed.profileName === "string" ? parsed.profileName : undefined,
      selectedStudioId:
        typeof parsed.selectedStudioId === "string" ? parsed.selectedStudioId : undefined,
      selectedStudioName:
        typeof parsed.selectedStudioName === "string" ? parsed.selectedStudioName : undefined,
      cachedStudios: Array.isArray(parsed.cachedStudios)
        ? parsed.cachedStudios
            .filter((s) => s && typeof s.studioId === "string" && typeof s.name === "string")
            .map((s) => ({ studioId: s.studioId, name: s.name }))
        : [],
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function writeStoredGxGamesAuth(data: StoredGxGamesAuth): void {
  const filePath = resolveAuthFilePath();
  const tempPath = assertPathAllowed(`${filePath}.tmp`);
  fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), "utf-8");
  fs.renameSync(tempPath, filePath);
}

export function clearGxGamesAuth(): void {
  cancelPendingOAuthLoginServer();
  try {
    const filePath = resolveAuthFilePath();
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // ignore
  }
}

export function getActiveGxGamesSecretValues(): string[] {
  const stored = readStoredGxGamesAuth();
  if (!stored) return [];
  const list: string[] = [];
  if (stored.accessToken) list.push(stored.accessToken);
  if (stored.refreshToken) list.push(stored.refreshToken);
  return list;
}

export function setSelectedGxGamesStudio(
  studioId: string,
  studioName?: string
): PublicGxGamesAuthStatus {
  const stored = readStoredGxGamesAuth();
  if (!stored) {
    throw new Error("Chưa đăng nhập GX.games nên chưa thể lưu Studio.");
  }
  const cleanId = String(studioId || "").trim();
  if (!cleanId) {
    throw new Error("Mã Studio GX.games không được để trống.");
  }
  const matched = (stored.cachedStudios || []).find((s) => s.studioId === cleanId);
  const next: StoredGxGamesAuth = {
    ...stored,
    selectedStudioId: cleanId,
    selectedStudioName: String(studioName || matched?.name || "").trim() || stored.selectedStudioName,
    updatedAt: new Date().toISOString(),
  };
  writeStoredGxGamesAuth(next);
  return getPublicGxGamesAuthStatus();
}

export function updateCachedGxGamesStudios(
  studios: GxGamesStudioOption[],
  profileName?: string
): PublicGxGamesAuthStatus {
  const stored = readStoredGxGamesAuth();
  if (!stored) {
    return getPublicGxGamesAuthStatus();
  }
  const cleanStudios = studios
    .filter((s) => s && typeof s.studioId === "string" && s.studioId.trim())
    .map((s) => ({
      studioId: s.studioId.trim(),
      name: String(s.name || s.studioId).trim(),
    }));

  let nextStudioId = stored.selectedStudioId;
  let nextStudioName = stored.selectedStudioName;

  if (nextStudioId) {
    const found = cleanStudios.find((s) => s.studioId === nextStudioId);
    if (found) {
      nextStudioName = found.name;
    } else if (cleanStudios.length > 0) {
      nextStudioId = cleanStudios[0].studioId;
      nextStudioName = cleanStudios[0].name;
    } else {
      nextStudioId = undefined;
      nextStudioName = undefined;
    }
  } else if (cleanStudios.length > 0) {
    nextStudioId = cleanStudios[0].studioId;
    nextStudioName = cleanStudios[0].name;
  }

  writeStoredGxGamesAuth({
    ...stored,
    profileName: profileName?.trim() || stored.profileName,
    selectedStudioId: nextStudioId,
    selectedStudioName: nextStudioName,
    cachedStudios: cleanStudios,
    updatedAt: new Date().toISOString(),
  });

  return getPublicGxGamesAuthStatus();
}

export function generatePkcePair(): {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
} {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto
    .createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: "S256",
  };
}

interface PendingOAuthServerState {
  server: http.Server;
  timer: ReturnType<typeof setTimeout>;
  loginSessionId: string;
}

interface ClosingOAuthServerState {
  server: http.Server;
  promise: Promise<void>;
}

interface ActiveRefreshFlight {
  promise: Promise<string>;
  controller: AbortController;
  activeWaiters: number;
  canceledByWaiters: boolean;
}

const OAUTH_TOKEN_REQUEST_TIMEOUT_MS = 30_000;

const globalAuthSlot = globalThis as unknown as {
  __mindxGxOAuthPending?: PendingOAuthServerState | null;
  __mindxGxOAuthClosing?: ClosingOAuthServerState | null;
  __mindxGxOAuthStartChain?: Promise<void> | null;
  __mindxGxRefreshFlight?: ActiveRefreshFlight | null;
};

function closeHttpServerSafely(
  server: http.Server,
  options?: { forceConnections?: boolean }
): Promise<void> {
  const closePromise = new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(fallbackTimer);
      resolve();
    };
    const fallbackTimer = setTimeout(() => {
      try {
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
      } catch {
        // ignore
      }
      finish();
    }, 1000);
    fallbackTimer.unref?.();
    try {
      server.close(() => finish());
    } catch {
      finish();
    }
    try {
      if (options?.forceConnections && typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      } else if (typeof server.closeIdleConnections === "function") {
        server.closeIdleConnections();
      }
    } catch {
      // ignore
    }
  });

  const entry: ClosingOAuthServerState = {
    server,
    promise: closePromise,
  };
  const wrapped = closePromise.finally(() => {
    if (globalAuthSlot.__mindxGxOAuthClosing === entry) {
      globalAuthSlot.__mindxGxOAuthClosing = null;
    }
  });
  entry.promise = wrapped;
  globalAuthSlot.__mindxGxOAuthClosing = entry;
  return wrapped;
}

export function cancelPendingOAuthLoginServer(options?: {
  forceConnections?: boolean;
  expectedLoginSessionId?: string;
}): void {
  const pending = globalAuthSlot.__mindxGxOAuthPending;
  if (!pending) return;
  if (
    options?.expectedLoginSessionId &&
    pending.loginSessionId !== options.expectedLoginSessionId
  ) {
    return;
  }
  globalAuthSlot.__mindxGxOAuthPending = null;
  try {
    clearTimeout(pending.timer);
  } catch {
    // ignore
  }
  void closeHttpServerSafely(pending.server, {
    forceConnections: options?.forceConnections ?? true,
  });
}

async function closePendingOAuthLoginServerAsync(): Promise<void> {
  const pending = globalAuthSlot.__mindxGxOAuthPending;
  if (pending) {
    globalAuthSlot.__mindxGxOAuthPending = null;
    try {
      clearTimeout(pending.timer);
    } catch {
      // ignore
    }
    await closeHttpServerSafely(pending.server, { forceConnections: true });
  }
  const closing = globalAuthSlot.__mindxGxOAuthClosing;
  if (closing) {
    try {
      if (typeof closing.server.closeAllConnections === "function") {
        closing.server.closeAllConnections();
      }
    } catch {
      // ignore
    }
    await closing.promise;
  }
}

export function getPublicGxGamesAuthStatus(): PublicGxGamesAuthStatus {
  const stored = readStoredGxGamesAuth();
  const hasUsableSession = Boolean(
    stored &&
      ((stored.accessToken && stored.expiresAt > Date.now() + 10_000) ||
        Boolean(stored.refreshToken))
  );
  return {
    authenticated: hasUsableSession,
    profileName: hasUsableSession ? stored?.profileName : undefined,
    selectedStudioId: hasUsableSession ? stored?.selectedStudioId : undefined,
    selectedStudioName: hasUsableSession ? stored?.selectedStudioName : undefined,
    studios: hasUsableSession ? stored?.cachedStudios || [] : [],
    loginInProgress: Boolean(globalAuthSlot.__mindxGxOAuthPending),
  };
}

function escapeHtml(text: string): string {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderOAuthResultHtml(success: boolean, detail?: string): string {
  const title = success
    ? "Đăng nhập GX.games thành công!"
    : "Đăng nhập GX.games chưa thành công";
  const body = success
    ? "Bạn đã kết nối tài khoản Opera / GX Dev thành công. Bạn có thể đóng tab này và quay lại MindX Automation Bot."
    : "Đã có lỗi xảy ra trong quá trình xác thực. Bạn có thể đóng tab này và thử đăng nhập lại từ Bot.";
  const accent = success ? "#15803d" : "#dc2626";
  const detailBlock = detail
    ? `<div style="margin-top:14px;padding:10px 12px;border:2px solid #0f172a;background:#f8fafc;font-family:Consolas,monospace;font-size:12px;word-break:break-word;">${escapeHtml(
        detail
      )}</div>`
    : "";

  return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f8fafc;color:#0f172a;font-family:'Segoe UI',system-ui,sans-serif;">
  <div style="max-width:440px;width:90%;background:#ffffff;border:2px solid #0f172a;border-top:6px solid ${accent};box-shadow:4px 4px 0 #0f172a;border-radius:12px;padding:28px 32px;">
    <h1 style="margin:0 0 10px 0;font-size:18px;font-weight:800;">${escapeHtml(title)}</h1>
    <p style="margin:0;font-size:14px;line-height:1.55;color:#334155;">${escapeHtml(body)}</p>
    ${detailBlock}
  </div>
</body>
</html>`;
}

function createGxAuthAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  return new Error(
    "Đã hủy yêu cầu làm mới phiên GX.games theo lệnh Dừng khẩn cấp (Stop Bot)."
  );
}

function awaitWithCallerAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  onAbortCallback?: () => void
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    onAbortCallback?.();
    return Promise.reject(createGxAuthAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      onAbortCallback?.();
      reject(createGxAuthAbortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

async function exchangeOperaToken(
  params: Record<string, string>,
  signal?: AbortSignal
): Promise<{ accessToken: string; expiresAt: number; refreshToken?: string }> {
  if (signal?.aborted) {
    throw createGxAuthAbortError(signal);
  }
  const tokenUrl = new URL("/oauth2/v1/token/", getOperaOAuthBaseUrl());
  const bodyStr =
    new URLSearchParams({
      ...params,
      client_id: GXGAMES_OAUTH_CLIENT_ID,
    }).toString() + `&scope=${GXGAMES_OAUTH_SCOPES}`;

  const reqController = new AbortController();
  let timedOut = false;
  const timeoutError = new Error(
    `Yêu cầu đổi token Opera OAuth2 quá thời gian chờ (${Math.round(
      OAUTH_TOKEN_REQUEST_TIMEOUT_MS / 1000
    )}s).`
  );
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    reqController.abort(timeoutError);
  }, OAUTH_TOKEN_REQUEST_TIMEOUT_MS);
  timeoutHandle.unref?.();

  const onSignalAbort = () => {
    reqController.abort(createGxAuthAbortError(signal));
  };
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timeoutHandle);
      throw createGxAuthAbortError(signal);
    }
    signal.addEventListener("abort", onSignalAbort, { once: true });
  }

  let res: Response;
  let rawText: string;
  try {
    res = await fetch(tokenUrl.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: bodyStr,
      signal: reqController.signal,
    });
    rawText = await res.text();
  } catch (err) {
    if (signal?.aborted) {
      throw createGxAuthAbortError(signal);
    }
    if (timedOut) {
      throw timeoutError;
    }
    throw err;
  } finally {
    clearTimeout(timeoutHandle);
    signal?.removeEventListener("abort", onSignalAbort);
  }

  if (signal?.aborted) {
    throw createGxAuthAbortError(signal);
  }

  let parsedBody: Record<string, unknown> | null = null;
  if (rawText.trim()) {
    try {
      const candidate = JSON.parse(rawText);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsedBody = candidate as Record<string, unknown>;
      }
    } catch {
      parsedBody = null;
    }
  }

  if (!res.ok) {
    const rawDetail =
      (typeof parsedBody?.error_description === "string" && parsedBody.error_description) ||
      (typeof parsedBody?.error === "string" && parsedBody.error) ||
      res.statusText;
    const extraSecrets = [
      params.code_verifier || "",
      params.refresh_token || "",
      params.code || "",
    ].filter(Boolean);
    throw new Error(
      redactSecrets(
        `Đổi token Opera OAuth2 thất bại (HTTP ${res.status}): ${rawDetail}`,
        extraSecrets
      )
    );
  }

  const data = parsedBody as {
    access_token?: string;
    expires_in?: number;
    refresh_token?: string;
  } | null;
  if (!data?.access_token) {
    throw new Error("Phản hồi đăng nhập Opera OAuth2 không có access_token.");
  }
  const expiresInSec = Number(data.expires_in) || 3600;
  return {
    accessToken: data.access_token,
    expiresAt: Date.now() + Math.max(60, expiresInSec - 60) * 1000,
    refreshToken: data.refresh_token || undefined,
  };
}

async function fetchInitialProfileAndStudios(accessToken: string): Promise<{
  profileName?: string;
  studios: GxGamesStudioOption[];
}> {
  const apiBase = getGxGamesApiBaseUrl();
  let profileName: string | undefined;
  let studios: GxGamesStudioOption[] = [];

  try {
    const profRes = await fetch(`${apiBase}/gamedev/profile`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (profRes.ok) {
      const profJson = (await profRes.json().catch(() => null)) as {
        data?: { username?: string; displayName?: string; name?: string; email?: string };
      } | null;
      profileName =
        profJson?.data?.displayName ||
        profJson?.data?.username ||
        profJson?.data?.name ||
        profJson?.data?.email ||
        undefined;
    }
  } catch {
    // non-fatal
  }

  try {
    const stuRes = await fetch(`${apiBase}/gamedev/studios?pageSize=999`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (stuRes.ok) {
      const stuJson = (await stuRes.json().catch(() => null)) as {
        data?: { studios?: Array<{ studioId?: string; name?: string }> };
      } | null;
      const list = stuJson?.data?.studios;
      if (Array.isArray(list)) {
        studios = list
          .filter((s) => s && typeof s.studioId === "string" && s.studioId.trim())
          .map((s) => ({
            studioId: String(s.studioId).trim(),
            name: String(s.name || s.studioId).trim(),
          }));
      }
    }
  } catch {
    // non-fatal
  }

  return { profileName, studios };
}

/**
 * Starts the temporary local-only (`127.0.0.1`) OAuth2 callback server and returns
 * the official Opera authorization URL for the browser to open.
 */
export function startInteractiveOAuthLogin(): Promise<{
  authorizeUrl: string;
  loginSessionId: string;
  redirectUri: string;
}> {
  const prev = globalAuthSlot.__mindxGxOAuthStartChain ?? Promise.resolve();
  const run = prev
    .catch(() => {
      // Previous start attempt failed; proceed cleanly with new attempt
    })
    .then(() => startInteractiveOAuthLoginSerialized());

  globalAuthSlot.__mindxGxOAuthStartChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function startInteractiveOAuthLoginSerialized(): Promise<{
  authorizeUrl: string;
  loginSessionId: string;
  redirectUri: string;
}> {
  await closePendingOAuthLoginServerAsync();

  const port = getOAuthRedirectPort();
  const redirectUri = `http://localhost:${port}/`;
  const expectedState = crypto.randomBytes(16).toString("hex");
  const loginSessionId = crypto.randomBytes(8).toString("hex");
  const { codeVerifier, codeChallenge, codeChallengeMethod } = generatePkcePair();
  let callbackHandled = false;

  const authUrl = new URL("/oauth2/v1/authorize/", getOperaOAuthBaseUrl());
  authUrl.search =
    new URLSearchParams({
      response_type: "code",
      client_id: GXGAMES_OAUTH_CLIENT_ID,
      redirect_uri: redirectUri,
      state: expectedState,
      code_challenge: codeChallenge,
      code_challenge_method: codeChallengeMethod,
    }).toString() + `&scope=${GXGAMES_OAUTH_SCOPES}`;

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", redirectUri);
    // Ignore unrelated browser favicon requests
    if (reqUrl.pathname === "/favicon.ico") {
      res.writeHead(204, { Connection: "close" });
      res.end();
      return;
    }

    const code = reqUrl.searchParams.get("code");
    const state = reqUrl.searchParams.get("state");
    const errDesc =
      reqUrl.searchParams.get("error_description") || reqUrl.searchParams.get("error");

    const scheduleGracefulTeardown = () => {
      if (globalAuthSlot.__mindxGxOAuthPending?.loginSessionId === loginSessionId) {
        cancelPendingOAuthLoginServer({
          forceConnections: false,
          expectedLoginSessionId: loginSessionId,
        });
      } else {
        try {
          server.close();
        } catch {
          // ignore
        }
      }
      res.once("finish", () => {
        try {
          if (typeof server.closeIdleConnections === "function") {
            server.closeIdleConnections();
          }
        } catch {
          // ignore
        }
      });
    };

    if (state !== expectedState) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
      res.end(
        renderOAuthResultHtml(
          false,
          "Mã kiểm tra bảo mật (state) không khớp. Yêu cầu bị từ chối."
        )
      );
      return;
    }

    if (callbackHandled) {
      res.writeHead(409, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
      res.end(
        renderOAuthResultHtml(
          false,
          "Phiên đăng nhập này đang được xử lý hoặc đã hoàn tất. Bạn có thể đóng tab này."
        )
      );
      return;
    }
    callbackHandled = true;

    if (!code) {
      scheduleGracefulTeardown();
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
      res.end(
        renderOAuthResultHtml(
          false,
          redactSecrets(errDesc || "Không nhận được mã xác thực từ Opera.", [codeVerifier])
        )
      );
      return;
    }

    try {
      const tokens = await exchangeOperaToken({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      });
      const existing = readStoredGxGamesAuth();
      const { profileName, studios } = await fetchInitialProfileAndStudios(tokens.accessToken);

      const matchedExisting = existing?.selectedStudioId
        ? studios.find((s) => s.studioId === existing.selectedStudioId)
        : undefined;
      const chosenStudio = matchedExisting || studios[0];

      writeStoredGxGamesAuth({
        accessToken: tokens.accessToken,
        expiresAt: tokens.expiresAt,
        refreshToken: tokens.refreshToken || existing?.refreshToken,
        profileName: profileName || existing?.profileName,
        selectedStudioId: chosenStudio?.studioId || existing?.selectedStudioId,
        selectedStudioName: chosenStudio?.name || existing?.selectedStudioName,
        cachedStudios: studios.length > 0 ? studios : existing?.cachedStudios || [],
        updatedAt: new Date().toISOString(),
      });

      scheduleGracefulTeardown();
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
      res.end(renderOAuthResultHtml(true));
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), [
        codeVerifier,
        code,
      ]);
      scheduleGracefulTeardown();
      res.writeHead(500, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
      res.end(renderOAuthResultHtml(false, msg));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", (err: NodeJS.ErrnoException) => {
      if (err?.code === "EADDRINUSE") {
        reject(
          new Error(
            `Cổng đăng nhập GX.games cục bộ (127.0.0.1:${port}) đang được ứng dụng khác sử dụng. Vui lòng đóng cửa sổ gm-cli hoặc GameMaker đang chờ đăng nhập rồi thử lại.`
          )
        );
      } else {
        reject(err);
      }
    });
    server.listen(port, "127.0.0.1", () => {
      resolve();
    });
  });

  const timer = setTimeout(() => {
    if (globalAuthSlot.__mindxGxOAuthPending?.loginSessionId === loginSessionId) {
      cancelPendingOAuthLoginServer();
    }
  }, OAUTH_LOGIN_TIMEOUT_MS);
  timer.unref?.();

  globalAuthSlot.__mindxGxOAuthPending = {
    server,
    timer,
    loginSessionId,
  };

  return {
    authorizeUrl: authUrl.toString(),
    loginSessionId,
    redirectUri,
  };
}

/**
 * Refreshes the GX.games access token via single-flight lock with per-caller
 * AbortSignal isolation: aborting one cancelled waiter rejects ONLY that caller
 * immediately, while aborting the underlying fetch only if ALL waiters abort.
 */
export function refreshAccessToken(
  stored: StoredGxGamesAuth,
  options?: { signal?: AbortSignal }
): Promise<string> {
  const signal = options?.signal;
  if (signal?.aborted) {
    return Promise.reject(createGxAuthAbortError(signal));
  }
  if (!stored.refreshToken) {
    return Promise.reject(
      new Error(
        "Phiên đăng nhập GX.games đã hết hạn. Vui lòng mở 'Tùy chọn nâng cao' và bấm '🔐 Đăng nhập GX.games' lại."
      )
    );
  }

  let flight = globalAuthSlot.__mindxGxRefreshFlight;
  if (!flight || flight.canceledByWaiters) {
    const controller = new AbortController();
    const newFlight: ActiveRefreshFlight = {
      promise: Promise.resolve(""),
      controller,
      activeWaiters: 0,
      canceledByWaiters: false,
    };
    const refreshTask = (async () => {
      try {
        const refreshed = await exchangeOperaToken(
          {
            grant_type: "refresh_token",
            refresh_token: stored.refreshToken!,
          },
          controller.signal
        );
        const latest = readStoredGxGamesAuth() || stored;
        writeStoredGxGamesAuth({
          ...latest,
          accessToken: refreshed.accessToken,
          expiresAt: refreshed.expiresAt,
          refreshToken: refreshed.refreshToken || latest.refreshToken,
          updatedAt: new Date().toISOString(),
        });
        return refreshed.accessToken;
      } catch (err) {
        if (controller.signal.aborted) {
          throw createGxAuthAbortError(controller.signal);
        }
        const detail = redactSecrets(err, [stored.accessToken, stored.refreshToken || ""]);
        throw new Error(
          `Phiên đăng nhập GX.games đã hết hạn và không thể tự gia hạn (${detail}). Vui lòng bấm '🔐 Đăng nhập GX.games' lại.`
        );
      } finally {
        if (globalAuthSlot.__mindxGxRefreshFlight === newFlight) {
          globalAuthSlot.__mindxGxRefreshFlight = null;
        }
      }
    })();
    // Prevent unhandled rejection when all waiters abort before refreshTask settles
    refreshTask.catch(() => {});
    newFlight.promise = refreshTask;
    globalAuthSlot.__mindxGxRefreshFlight = newFlight;
    flight = newFlight;
  }

  const currentFlight = flight;
  currentFlight.activeWaiters += 1;
  let released = false;
  const releaseWaiter = (aborted: boolean) => {
    if (released) return;
    released = true;
    currentFlight.activeWaiters = Math.max(0, currentFlight.activeWaiters - 1);
    if (aborted && currentFlight.activeWaiters === 0) {
      currentFlight.canceledByWaiters = true;
      if (globalAuthSlot.__mindxGxRefreshFlight === currentFlight) {
        globalAuthSlot.__mindxGxRefreshFlight = null;
      }
      if (!currentFlight.controller.signal.aborted) {
        currentFlight.controller.abort(createGxAuthAbortError(signal));
      }
    }
  };

  const trackedPromise = currentFlight.promise.finally(() => releaseWaiter(false));
  if (!signal) {
    return trackedPromise;
  }

  return awaitWithCallerAbort(trackedPromise, signal, () => releaseWaiter(true));
}

/**
 * Returns a valid Bearer access token, automatically refreshing via `refreshToken`
 * under a single-flight lock when expired or when `forceRefresh` is requested.
 */
export async function getValidGxGamesAccessToken(options?: {
  forceRefresh?: boolean;
  signal?: AbortSignal;
}): Promise<string> {
  if (options?.signal?.aborted) {
    throw createGxAuthAbortError(options.signal);
  }

  const stored = readStoredGxGamesAuth();
  if (!stored) {
    throw new Error(
      "Chưa đăng nhập GX.games. Vui lòng mở 'Tùy chọn nâng cao' và bấm '🔐 Đăng nhập GX.games'."
    );
  }

  if (!options?.forceRefresh && stored.accessToken && stored.expiresAt > Date.now() + 60_000) {
    return stored.accessToken;
  }

  if (!stored.refreshToken) {
    throw new Error(
      "Phiên đăng nhập GX.games đã hết hạn. Vui lòng mở 'Tùy chọn nâng cao' và bấm '🔐 Đăng nhập GX.games' lại."
    );
  }

  return refreshAccessToken(stored, { signal: options?.signal });
}
