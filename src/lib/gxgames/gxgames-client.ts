/**
 * MINDX AUTOMATION BOT - OFFICIAL GX.GAMES REST API CLIENT
 * Pure fetch client matching YoYoGames `@gamemaker/gm-cli` v2.4.1 (`https://api.gx.games/gamedev/*`),
 * with single retry on 401 refresh and clear Vietnamese error diagnostics.
 */

import { redactSecrets } from "../security/secret-redactor";
import {
  getActiveGxGamesSecretValues,
  getGxGamesApiBaseUrl,
  getValidGxGamesAccessToken,
  type GxGamesStudioOption,
} from "./gxgames-auth";

export interface GxGamesProfileData {
  username?: string;
  displayName?: string;
  name?: string;
  email?: string;
}

export interface GxGamesGameSummary {
  gameId: string;
  title?: string;
  name?: string;
  version?: string;
  studioId?: string;
}

export interface GxGamesGameDetails {
  gameId: string;
  title?: string;
  shortDescription?: string;
  ageRating?: string;
  platforms?: string[];
  version?: string;
  publishedVersion?: string;
  liveVersion?: string;
  activeVersion?: string;
  currentVersion?: string;
  studioId?: string;
  published?: boolean;
  isPublished?: boolean;
  status?: string;
  state?: string;
  publishStatus?: string;
  gameUrl?: string;
  liveUrl?: string;
  url?: string;
}

export interface GxGamesPublishResult {
  liveUrl: string;
  confirmedPublished: boolean;
  rawStatus?: string;
  reportedVersion?: string;
  versionConfirmed: boolean;
  versionMismatch: boolean;
}

export interface GxPublishStateEvaluation {
  confirmedPublished: boolean;
  explicitlyUnpublished: boolean;
  rawStatus?: string;
  reportedVersion?: string;
  versionConfirmed: boolean;
  versionMismatch: boolean;
}

const GX_UNPUBLISHED_STATUSES = new Set([
  "DRAFT",
  "UNPUBLISHED",
  "NOT_PUBLISHED",
  "FAILED",
  "FAIL",
  "ERROR",
  "REJECTED",
  "BLOCKED",
  "PENDING",
  "IN_REVIEW",
  "PRIVATE",
]);

const GX_PUBLISHED_STATUSES = new Set(["PUBLISHED", "LIVE", "PUBLIC", "ACTIVE"]);

export function evaluateGxPublishState(
  payload?: {
    published?: unknown;
    isPublished?: unknown;
    status?: unknown;
    state?: unknown;
    publishStatus?: unknown;
    publishedVersion?: unknown;
    liveVersion?: unknown;
    activeVersion?: unknown;
    currentVersion?: unknown;
    version?: unknown;
  } | null,
  expectedVersion?: string
): GxPublishStateEvaluation {
  const pubFlag =
    typeof payload?.published === "boolean"
      ? payload.published
      : typeof payload?.isPublished === "boolean"
      ? payload.isPublished
      : undefined;
  const rawStatus = [payload?.status, payload?.state, payload?.publishStatus]
    .find((v): v is string => typeof v === "string" && v.trim().length > 0)
    ?.trim();
  const upperStatus = rawStatus ? rawStatus.toUpperCase() : "";

  const reportedVersion = [
    payload?.publishedVersion,
    payload?.liveVersion,
    payload?.activeVersion,
    payload?.currentVersion,
    payload?.version,
  ]
    .find((v): v is string => typeof v === "string" && v.trim().length > 0)
    ?.trim();

  const expected = typeof expectedVersion === "string" ? expectedVersion.trim() : "";
  const hasExpected = expected.length > 0;
  const hasReported = Boolean(reportedVersion);
  const versionMismatch = Boolean(hasExpected && hasReported && reportedVersion !== expected);
  const versionConfirmed = Boolean(hasExpected && hasReported && reportedVersion === expected);

  if (pubFlag === false || (upperStatus && GX_UNPUBLISHED_STATUSES.has(upperStatus))) {
    return {
      confirmedPublished: false,
      explicitlyUnpublished: true,
      versionConfirmed: false,
      versionMismatch,
      ...(reportedVersion ? { reportedVersion } : {}),
      ...(rawStatus ? { rawStatus } : {}),
    };
  }

  if (versionMismatch) {
    return {
      confirmedPublished: false,
      explicitlyUnpublished: false,
      versionConfirmed: false,
      versionMismatch: true,
      ...(reportedVersion ? { reportedVersion } : {}),
      ...(rawStatus ? { rawStatus } : {}),
    };
  }

  if (pubFlag === true || (upperStatus && GX_PUBLISHED_STATUSES.has(upperStatus))) {
    return {
      confirmedPublished: true,
      explicitlyUnpublished: false,
      versionConfirmed,
      versionMismatch: false,
      ...(reportedVersion ? { reportedVersion } : {}),
      ...(rawStatus ? { rawStatus } : {}),
    };
  }

  return {
    confirmedPublished: false,
    explicitlyUnpublished: false,
    versionConfirmed,
    versionMismatch: false,
    ...(reportedVersion ? { reportedVersion } : {}),
    ...(rawStatus ? { rawStatus } : {}),
  };
}

export interface GxRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

const DEFAULT_GX_REQUEST_TIMEOUT_MS = 30_000;
const UPLOAD_MEDIA_TIMEOUT_MS = 60_000;
const UPLOAD_BUNDLE_TIMEOUT_MS = 180_000;

export interface GxGamesUpdateMetadataPayload {
  title?: string;
  shortDescription?: string;
  ageRating?: "NOT_SET" | "EVERYONE" | "CHILDREN" | "EARLY_TEENS" | "TEENS" | "ADULTS" | "MATURE";
  platforms?: string[];
}

const GX_ERROR_VI_MAP: Record<string, string> = {
  age_rating_not_set: "Thiếu phân loại độ tuổi (ageRating) để xuất bản lên GX.games.",
  aws_upload_error: "Lỗi tải tệp lên máy chủ lưu trữ GX.games (S3). Vui lòng thử lại.",
  breaking_published_game: "Thao tác làm hỏng yêu cầu xuất bản của game đã công khai.",
  bundle_must_be_zip: "Gói game tải lên GX.games phải là tệp .zip.",
  game_access_denied: "Tài khoản không có quyền truy cập game này trên GX.games.",
  game_bundle_too_big: "Dung lượng gói game vượt quá giới hạn tối đa của GX.games (1 GB).",
  game_bundle_unsupported_charset: "Gói game chứa ký tự không được hỗ trợ.",
  game_creation_not_allowed: "Chỉ chủ Studio mới có quyền tạo game mới trong Studio này.",
  game_description_empty: "Thiếu mô tả ngắn để xuất bản lên GX.games.",
  game_engine_not_found: "Không nhận diện được engine game-maker trên GX.games.",
  game_is_blocked: "Game hiện đang bị khóa trên GX.games.",
  game_name_empty: "Tên game không được để trống.",
  game_name_taken: "Tên game đã được sử dụng bởi game khác trên GX.games.",
  game_name_too_long: "Tên game quá dài so với giới hạn GX.games.",
  game_not_found: "Không tìm thấy mã game trên GX.games (có thể đã bị xóa).",
  game_update_not_allowed: "Tài khoản không có quyền cập nhật game này.",
  image_invalid_aspect_ratio: "Ảnh tải lên chưa đúng tỷ lệ 16:9 chính xác.",
  image_too_small: "Ảnh tải lên quá nhỏ (tối thiểu 640×360 pixel).",
  internal_server_error: "Máy chủ GX.games đang gặp lỗi nội bộ. Vui lòng thử lại sau.",
  invalid_characters_in_name: "Tên game chứa ký tự không được GX.games chấp nhận.",
  invalid_image: "Tệp ảnh không hợp lệ.",
  invalid_request_payload: "Dữ liệu gửi lên GX.games không hợp lệ.",
  max_games_limit_reached:
    "Studio hiện tại trên GX.games đã đạt giới hạn số lượng game. Vui lòng tạo Studio mới trên https://dev.gx.games/ rồi chọn lại trong Bot.",
  max_graphics_limit_reached: "Game đã đạt số lượng ảnh chụp tối đa trên GX.games.",
  missing_game_covers: "Game chưa có ảnh bìa 16:9 hợp lệ.",
  missing_index_file: "Gói game tải lên thiếu tệp index.html ở thư mục gốc.",
  no_changes: "Không có thay đổi mới.",
  no_graphics_uploaded: "Cần ít nhất 1 ảnh chụp gameplay 16:9 để xuất bản lên GX.games.",
  no_platforms_added: "Cần chọn ít nhất 1 nền tảng (DESKTOP) để xuất bản.",
  no_release_for_track: "Chưa có bản build nào được tải lên trước khi xuất bản.",
  publish_not_confirmed: "GX.games chưa xác nhận trạng thái xuất bản công khai cho bản build mới.",
  publish_version_mismatch:
    "GX.games vẫn đang báo phiên bản cũ thay vì phiên bản mới vừa tải lên.",
  publish_version_unverified:
    "GX.games không trả về số phiên bản đã xuất bản nên chưa thể xác minh bản mới đã lên live.",
  short_description_too_long: "Mô tả ngắn vượt quá giới hạn ký tự cho phép.",
  sign_in_required: "Phiên đăng nhập GX.games đã hết hạn. Vui lòng đăng nhập lại.",
  sign_up_not_completed:
    "Tài khoản Opera chưa hoàn tất thiết lập Studio tại https://dev.gx.games/. Vui lòng mở trang này để hoàn tất 1 lần rồi thử lại.",
  studio_access_denied: "Tài khoản không có quyền truy cập Studio này.",
  studio_not_found: "Không tìm thấy Studio đã chọn trên GX.games.",
  unsupported_graphic_format: "Định dạng ảnh không được GX.games hỗ trợ (chỉ dùng PNG/JPG).",
  version_number_too_low: "Số phiên bản tải lên nhỏ hơn hoặc trùng phiên bản cũ trên GX.games.",
};

export class GxGamesApiError extends Error {
  public readonly status: number;
  public readonly codes: string[];

  constructor(message: string, status: number, codes: string[] = []) {
    super(message);
    this.name = "GxGamesApiError";
    this.status = status;
    this.codes = codes;
  }

  public hasCode(code: string): boolean {
    return this.codes.includes(code);
  }
}

function formatApiErrors(codes: string[], status: number, fallbackText: string): string {
  if (codes.length > 0) {
    const translated = codes.map((c) => GX_ERROR_VI_MAP[c] || `Lỗi GX.games (${c})`);
    return Array.from(new Set(translated)).join(" ");
  }
  return `Yêu cầu GX.games thất bại (HTTP ${status})${fallbackText ? `: ${fallbackText}` : "."}`;
}

function createCallerAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  return new Error("Đã hủy yêu cầu GX.games theo lệnh Dừng khẩn cấp (Stop Bot).");
}

async function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    throw createCallerAbortError(signal);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createCallerAbortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

async function gxRequest<T>(options: {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string | string[] | number | undefined>;
  jsonBody?: unknown;
  buildFormData?: () => FormData;
  retriedAfter401?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<T> {
  if (options.signal?.aborted) {
    throw createCallerAbortError(options.signal);
  }

  const token = await awaitWithAbort(
    getValidGxGamesAccessToken({
      forceRefresh: options.retriedAfter401 === true,
      signal: options.signal,
    }),
    options.signal
  );

  if (options.signal?.aborted) {
    throw createCallerAbortError(options.signal);
  }

  const baseUrl = getGxGamesApiBaseUrl();
  const url = new URL(options.path, baseUrl);

  if (options.query) {
    for (const [key, val] of Object.entries(options.query)) {
      if (val === undefined || val === null) continue;
      if (Array.isArray(val)) {
        for (const item of val) {
          url.searchParams.append(key, String(item));
        }
      } else {
        url.searchParams.append(key, String(val));
      }
    }
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  let body: BodyInit | undefined;
  if (options.buildFormData) {
    body = options.buildFormData();
  } else if (options.jsonBody !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.jsonBody);
  }

  const reqController = new AbortController();
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_GX_REQUEST_TIMEOUT_MS;
  let timedOut = false;
  const timeoutError = new Error(
    `Yêu cầu GX.games quá thời gian chờ (${Math.round(timeoutMs / 1000)}s).`
  );
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    reqController.abort(timeoutError);
  }, timeoutMs);
  timeoutHandle.unref?.();

  const onCallerAbort = () => {
    reqController.abort(createCallerAbortError(options.signal));
  };
  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timeoutHandle);
      throw createCallerAbortError(options.signal);
    }
    options.signal.addEventListener("abort", onCallerAbort, { once: true });
  }

  let res: Response;
  let rawText: string;
  try {
    res = await fetch(url.toString(), {
      method: options.method,
      headers,
      body,
      signal: reqController.signal,
    });
    rawText = await res.text();
  } catch (err) {
    if (options.signal?.aborted) {
      throw createCallerAbortError(options.signal);
    }
    if (timedOut) {
      throw timeoutError;
    }
    throw err;
  } finally {
    clearTimeout(timeoutHandle);
    options.signal?.removeEventListener("abort", onCallerAbort);
  }

  if (options.signal?.aborted) {
    throw createCallerAbortError(options.signal);
  }

  const contentType = String(res.headers.get("content-type") || "").toLowerCase();
  const trimmedRaw = rawText.trim();
  const isHtmlContentType =
    contentType.includes("text/html") || contentType.includes("application/xhtml");
  const looksLikeHtml = /^<!doctype\s+html\b|^<html\b/i.test(trimmedRaw);

  let parsed: {
    data?: T;
    errors?: Array<{ code?: string; message?: string }>;
  } | null = null;
  let jsonParseFailed = false;
  if (trimmedRaw) {
    try {
      const candidate = JSON.parse(trimmedRaw);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as {
          data?: T;
          errors?: Array<{ code?: string; message?: string }>;
        };
      } else {
        jsonParseFailed = true;
      }
    } catch {
      parsed = null;
      jsonParseFailed = true;
    }
  }

  const codes = Array.isArray(parsed?.errors)
    ? parsed!.errors.map((e) => String(e?.code || "").trim()).filter(Boolean)
    : [];

  if (
    (res.status === 401 || codes.includes("sign_in_required")) &&
    !options.retriedAfter401
  ) {
    if (options.signal?.aborted) {
      throw createCallerAbortError(options.signal);
    }
    return gxRequest<T>({ ...options, retriedAfter401: true });
  }

  if (!res.ok || codes.length > 0) {
    const safeTail = redactSecrets(
      trimmedRaw.slice(0, 220),
      [token, ...getActiveGxGamesSecretValues()]
    );
    const msg = formatApiErrors(codes, res.status, safeTail);
    throw new GxGamesApiError(msg, res.status, codes);
  }

  if (isHtmlContentType || looksLikeHtml || (trimmedRaw.length > 0 && jsonParseFailed)) {
    const safeTail = redactSecrets(
      trimmedRaw.slice(0, 220),
      [token, ...getActiveGxGamesSecretValues()]
    );
    throw new GxGamesApiError(
      `Máy chủ GX.games trả về phản hồi không phải JSON hợp lệ (HTTP ${res.status}${
        contentType ? `, ${contentType}` : ""
      })${safeTail ? `: ${safeTail}` : "."}`,
      res.status,
      ["invalid_response_format"]
    );
  }

  if (parsed && Object.prototype.hasOwnProperty.call(parsed, "data")) {
    return (parsed.data as T) ?? ({} as T);
  }
  if (parsed && !Object.prototype.hasOwnProperty.call(parsed, "errors")) {
    return parsed as unknown as T;
  }
  return {} as T;
}

export class GxGamesApiClient {
  public async getProfile(reqOpts?: GxRequestOptions): Promise<GxGamesProfileData> {
    return gxRequest<GxGamesProfileData>({
      method: "GET",
      path: "/gamedev/profile",
      signal: reqOpts?.signal,
      timeoutMs: reqOpts?.timeoutMs,
    });
  }

  public async getUserStudios(reqOpts?: GxRequestOptions): Promise<GxGamesStudioOption[]> {
    const data = await gxRequest<{ studios?: Array<{ studioId?: string; name?: string }> }>({
      method: "GET",
      path: "/gamedev/studios",
      query: { pageSize: 999 },
      signal: reqOpts?.signal,
      timeoutMs: reqOpts?.timeoutMs,
    });
    const list = Array.isArray(data?.studios) ? data.studios : [];
    return list
      .filter((s) => s && typeof s.studioId === "string" && s.studioId.trim())
      .map((s) => ({
        studioId: String(s.studioId).trim(),
        name: String(s.name || s.studioId).trim(),
      }));
  }

  public async getUserGames(
    studioId: string,
    reqOpts?: GxRequestOptions
  ): Promise<GxGamesGameSummary[]> {
    const data = await gxRequest<{ games?: GxGamesGameSummary[] }>({
      method: "GET",
      path: "/gamedev/games",
      query: {
        studioId: [studioId],
        pageSize: 999,
        gameEngine: ["game-maker"],
      },
      signal: reqOpts?.signal,
      timeoutMs: reqOpts?.timeoutMs,
    });
    return Array.isArray(data?.games) ? data.games : [];
  }

  public async getGameDetails(
    gameId: string,
    reqOpts?: GxRequestOptions
  ): Promise<GxGamesGameDetails> {
    return gxRequest<GxGamesGameDetails>({
      method: "GET",
      path: `/gamedev/games/${encodeURIComponent(gameId)}`,
      signal: reqOpts?.signal,
      timeoutMs: reqOpts?.timeoutMs,
    });
  }

  public async createGame(
    params: {
      name: string;
      studioId: string;
    },
    reqOpts?: GxRequestOptions
  ): Promise<{ gameId: string }> {
    const data = await gxRequest<{ gameId?: string }>({
      method: "POST",
      path: "/gamedev/games",
      jsonBody: {
        name: params.name,
        studioId: params.studioId,
        gameEngine: "game-maker",
      },
      signal: reqOpts?.signal,
      timeoutMs: reqOpts?.timeoutMs,
    });
    if (!data?.gameId) {
      throw new GxGamesApiError("GX.games không trả về mã gameId sau khi tạo game mới.", 500);
    }
    return { gameId: String(data.gameId) };
  }

  public async updateGame(
    gameId: string,
    payload: GxGamesUpdateMetadataPayload,
    reqOpts?: GxRequestOptions
  ): Promise<{ unchanged: boolean }> {
    try {
      await gxRequest<unknown>({
        method: "PATCH",
        path: `/gamedev/games/${encodeURIComponent(gameId)}`,
        jsonBody: payload,
        signal: reqOpts?.signal,
        timeoutMs: reqOpts?.timeoutMs,
      });
      return { unchanged: false };
    } catch (err) {
      if (err instanceof GxGamesApiError && err.codes.length > 0 && err.codes.every((c) => c === "no_changes")) {
        return { unchanged: true };
      }
      throw err;
    }
  }

  public async uploadGameBundle(
    gameId: string,
    version: string,
    zipBuffer: Buffer,
    fileName: string,
    reqOpts?: GxRequestOptions
  ): Promise<void> {
    await gxRequest<unknown>({
      method: "POST",
      path: `/gamedev/games/${encodeURIComponent(gameId)}/bundles`,
      query: { version },
      buildFormData: () => {
        const fd = new FormData();
        const blob = new Blob([new Uint8Array(zipBuffer)], { type: "application/zip" });
        fd.append("file", blob, fileName || "game.zip");
        return fd;
      },
      signal: reqOpts?.signal,
      timeoutMs: reqOpts?.timeoutMs ?? UPLOAD_BUNDLE_TIMEOUT_MS,
    });
  }

  public async uploadCover(
    gameId: string,
    pngBuffer: Buffer,
    fileName = "cover_16x9.png",
    reqOpts?: GxRequestOptions
  ): Promise<void> {
    await gxRequest<unknown>({
      method: "POST",
      path: `/gamedev/games/${encodeURIComponent(gameId)}/covers`,
      query: { aspectRatio: "16:9", coverType: "IMAGE" },
      buildFormData: () => {
        const fd = new FormData();
        const blob = new Blob([new Uint8Array(pngBuffer)], { type: "image/png" });
        fd.append("file", blob, fileName);
        return fd;
      },
      signal: reqOpts?.signal,
      timeoutMs: reqOpts?.timeoutMs ?? UPLOAD_MEDIA_TIMEOUT_MS,
    });
  }

  public async uploadGraphic(
    gameId: string,
    pngBuffer: Buffer,
    fileName = "screenshot_16x9.png",
    reqOpts?: GxRequestOptions
  ): Promise<{ skippedMaxLimit: boolean }> {
    try {
      await gxRequest<unknown>({
        method: "POST",
        path: `/gamedev/games/${encodeURIComponent(gameId)}/graphics`,
        buildFormData: () => {
          const fd = new FormData();
          const blob = new Blob([new Uint8Array(pngBuffer)], { type: "image/png" });
          fd.append("file", blob, fileName);
          return fd;
        },
        signal: reqOpts?.signal,
        timeoutMs: reqOpts?.timeoutMs ?? UPLOAD_MEDIA_TIMEOUT_MS,
      });
      return { skippedMaxLimit: false };
    } catch (err) {
      if (err instanceof GxGamesApiError && err.hasCode("max_graphics_limit_reached")) {
        return { skippedMaxLimit: true };
      }
      throw err;
    }
  }

  public async publishGame(
    gameId: string,
    reqOpts?: GxRequestOptions,
    expectedVersion?: string
  ): Promise<GxGamesPublishResult> {
    const data = await gxRequest<Partial<GxGamesGameDetails>>({
      method: "POST",
      path: `/gamedev/games/${encodeURIComponent(gameId)}/publish`,
      signal: reqOpts?.signal,
      timeoutMs: reqOpts?.timeoutMs,
    });

    const evalState = evaluateGxPublishState(data, expectedVersion);
    if (evalState.explicitlyUnpublished) {
      throw new GxGamesApiError(
        `GX.games từ chối hoặc chưa xác nhận xuất bản công khai game '${gameId}'${
          evalState.rawStatus ? ` (trạng thái: ${evalState.rawStatus})` : " (published=false)"
        }.`,
        422,
        ["publish_not_confirmed"]
      );
    }

    const candidateUrl = [data?.liveUrl, data?.gameUrl, data?.url].find(
      (v): v is string =>
        typeof v === "string" &&
        /^https?:\/\/(?:www\.)?gx\.games\/games\/[^/\s]+/i.test(v.trim())
    );
    return {
      liveUrl: candidateUrl
        ? candidateUrl.trim()
        : `https://gx.games/games/${encodeURIComponent(gameId)}`,
      confirmedPublished: evalState.confirmedPublished,
      versionConfirmed: evalState.versionConfirmed,
      versionMismatch: evalState.versionMismatch,
      ...(evalState.reportedVersion ? { reportedVersion: evalState.reportedVersion } : {}),
      ...(evalState.rawStatus ? { rawStatus: evalState.rawStatus } : {}),
    };
  }
}

export const gxGamesApiClient = new GxGamesApiClient();
