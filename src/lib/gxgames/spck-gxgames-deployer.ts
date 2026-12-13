/**
 * MINDX AUTOMATION BOT - GAMEMAKER (GB, GA, GI) GX.GAMES SPCK DEPLOYER
 * Standalone batch / per-student deployer mirroring `SpckWebDeployer` (GitHub Pages):
 * packages `.yyz` / `.yyp` locally via Igor.exe -> uploads & publishes via official
 * `api.gx.games` REST API -> attaches `https://gx.games/games/<gameId>` into `relatedLinksJson`
 * while preserving Rule 4 approval integrity and reusing the same `gameId` across Sessions 12->14.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  demoDayRepo,
  isDefaultSpckProductTitle,
  jobLogRepo,
  spckSessionRepo,
  spckUploadRepo,
  stripSpckSessionSuffix,
  studentRepo,
  type SpckSessionNumber,
  type SpckUploadRecord,
} from "../db/sqlite";
import {
  computeStudentFolderContentDigest,
  extractSpckClassFolderCode,
  isCourseExemptFromSpck,
  isGameMakerGxTrack,
  MAX_SPCK_RELATED_LINKS,
  type SpckRelatedLink,
} from "../local-files/spck-scanner";
import {
  normalizeImagesToLms16x9,
  renderSyntheticOfflineHtmlCardPng,
} from "../local-files/spck-image-normalizer";
import { taskQueue } from "../queue/task-queue";
import { assertPathAllowed } from "../security/path-allowlist";
import { redactSecrets } from "../security/secret-redactor";
import {
  stripVietnameseAccentsPreserveCase,
  stripVietnameseDiacritics,
} from "../utils/vietnamese-match";
import {
  computeGameMakerSourceDigest,
  detectLocalGameMakerToolchain,
  inspectStudentGameMakerSources,
  packageGameMakerToOperaGxZip,
  resolveStudentGameMakerSourceOverride,
  selectStudentGameMakerSource,
  type PackagedGameMakerBundle,
  type StudentGameMakerSource,
} from "./gamemaker-packager";
import {
  getActiveGxGamesSecretValues,
  getValidGxGamesAccessToken,
  readStoredGxGamesAuth,
} from "./gxgames-auth";
import {
  evaluateGxPublishState,
  GxGamesApiClient,
  GxGamesApiError,
  gxGamesApiClient,
} from "./gxgames-client";

const SAFE_CLASS_ID_REGEX = /^[A-Z0-9_-]{2,80}$/;
const DEFAULT_MINDX_LOGO_REL = path.join("data", "config", "default-spck-thumbnail.png");

export interface SpckGxGamesDeployStudentResult {
  studentId: string;
  fullName: string;
  status: "SUCCESS" | "SKIPPED_NO_GAMEMAKER" | "FAILED";
  skippedUnchanged?: boolean;
  liveGameUrl?: string;
  gameId?: string;
  version?: string;
  sourceRelPath?: string;
  availableSourceRelPaths?: string[];
  multipleValidSources?: boolean;
  hasPendingLocalChanges?: boolean;
  studioChangedFrom?: string;
  stoppedByEmergencyStop?: boolean;
  reconciledRemoteState?: {
    checked: boolean;
    gameId?: string;
    studioId?: string;
    version?: string;
    published?: boolean;
    note: string;
  };
  patchedSoundsCount?: number;
  compileMs?: number;
  errorMessage?: string;
}

export interface SpckGxGamesDeployBatchResult {
  classId: string;
  studioId: string;
  totalRequested: number;
  successCount: number;
  deployedStudentsCount: number;
  skippedUnchangedCount: number;
  skippedNoGameMakerCount: number;
  failedStudentsCount: number;
  totalPatchedSoundsCount: number;
  abortedByEmergencyStop?: boolean;
  results: SpckGxGamesDeployStudentResult[];
}

export interface SpckGxGamesDeployOptions {
  classId: string;
  studioId?: string;
  studentIds?: string[];
  sessionNumber?: SpckSessionNumber;
  syncAllUnverifiedSessions?: boolean;
  forceRedeploy?: boolean;
  /** Optional explicit GameMaker `.yyz`/`.yyp` relative path override (validated inside student folder) */
  sourceRelPathOverride?: string;
  /** Optional per-student relative `.yyz`/`.yyp` overrides keyed by studentId */
  sourceRelPathOverridesByStudentId?: Record<string, string>;
  /** Optional monotonic emergency-stop epoch captured by caller before async pre-steps */
  expectedStopEpoch?: number;
  /** Optional dependency injection for isolated tests */
  packagerFn?: (opts: {
    studentFolderPath: string;
    sourceRelPathOverride?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }) => Promise<PackagedGameMakerBundle>;
  /** Optional dependency injection for isolated tests */
  apiClient?: GxGamesApiClient;
}

export type DeployClassGxGamesOptions = SpckGxGamesDeployOptions;

function getCurrentStopEpoch(): number {
  const queueEpoch = taskQueue.getStopEpoch();
  const procEpoch = Number(
    (process as unknown as { __mindxQueueStopEpoch?: number })?.__mindxQueueStopEpoch || 0
  );
  return Math.max(queueEpoch, procEpoch);
}

function isEmergencyStopped(): boolean {
  return (
    taskQueue.getStatus().isStopped ||
    (process as unknown as { __mindxQueueStopped?: boolean })?.__mindxQueueStopped === true
  );
}

interface EmergencyStopAbortBridge {
  controller: AbortController;
  signal: AbortSignal;
  startStopEpoch: number;
  isStopped: () => boolean;
  assertNotStopped: () => void;
  dispose: () => void;
}

function createEmergencyStopAbortBridge(
  initialStopEpochOverride?: number
): EmergencyStopAbortBridge {
  const controller = new AbortController();
  const startStopEpoch =
    typeof initialStopEpochOverride === "number" && Number.isFinite(initialStopEpochOverride)
      ? initialStopEpochOverride
      : getCurrentStopEpoch();
  let latchedStopped = false;

  const triggerAbort = () => {
    latchedStopped = true;
    if (!controller.signal.aborted) {
      controller.abort(
        new Error("Đã dừng tác vụ đẩy game lên GX.games theo lệnh Dừng khẩn cấp (Stop Bot).")
      );
    }
  };

  const evaluateStopped = (): boolean => {
    if (latchedStopped || controller.signal.aborted) {
      triggerAbort();
      return true;
    }
    if (isEmergencyStopped() || getCurrentStopEpoch() !== startStopEpoch) {
      triggerAbort();
      return true;
    }
    return false;
  };

  let unsubscribe: (() => void) | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  if (!evaluateStopped()) {
    unsubscribe = taskQueue.subscribeStatus((status) => {
      if (
        status.isStopped ||
        status.stopEpoch !== startStopEpoch ||
        isEmergencyStopped() ||
        getCurrentStopEpoch() !== startStopEpoch
      ) {
        triggerAbort();
      }
    });
    pollTimer = setInterval(() => {
      evaluateStopped();
    }, 25);
    pollTimer.unref?.();
  }

  const dispose = () => {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (unsubscribe) {
      try {
        unsubscribe();
      } catch {
        // ignore cleanup errors
      }
      unsubscribe = null;
    }
  };

  return {
    controller,
    signal: controller.signal,
    startStopEpoch,
    isStopped: evaluateStopped,
    assertNotStopped: () => {
      if (evaluateStopped()) {
        throw new Error(
          "Đã dừng tác vụ đẩy game lên GX.games theo lệnh Dừng khẩn cấp (Stop Bot)."
        );
      }
    },
    dispose,
  };
}

function assertSafeOverrideSyntax(rawOverride: string): string {
  const rawRel = String(rawOverride || "").trim();
  if (
    !rawRel ||
    rawRel.includes("\0") ||
    path.isAbsolute(rawRel) ||
    rawRel.startsWith("/") ||
    rawRel.startsWith("\\") ||
    /^[a-zA-Z]:/.test(rawRel)
  ) {
    throw new Error(
      `[Security Exception] Đường dẫn tệp GameMaker override '${rawRel}' không hợp lệ.`
    );
  }
  const segments = rawRel.replace(/\\/g, "/").split("/");
  if (
    segments.length === 0 ||
    segments.some((seg) => !seg || seg === "." || seg === ".." || seg.includes(":"))
  ) {
    throw new Error(
      `[Security Exception] Phát hiện đường dẫn vượt cấp hoặc không hợp lệ trong GameMaker override: '${rawRel}'.`
    );
  }
  const lower = segments[segments.length - 1].toLowerCase();
  if (!((lower.endsWith(".yyz") && !lower.endsWith("_gamemaker.yyz")) || lower.endsWith(".yyp"))) {
    throw new Error(
      `[Security Exception] Tệp override '${rawRel}' phải có đuôi .yyz hoặc .yyp hợp lệ.`
    );
  }
  return rawRel;
}

export function buildGxDeployCompositeDigest(params: {
  sourceRelPath: string;
  sourceDigest: string;
  folderDigest: string;
}): string {
  const normRel = String(params.sourceRelPath || "").replace(/\\/g, "/");
  return crypto
    .createHash("sha256")
    .update(`GX_DEPLOY_V2|${normRel}|${params.sourceDigest}|${params.folderDigest}`)
    .digest("hex");
}

function doesGxLinkMatchGameId(rawUrl: string | undefined, gameId: string | undefined): boolean {
  const url = String(rawUrl || "").trim().toLowerCase();
  const gid = String(gameId || "").trim();
  if (!url || !gid) return false;
  const encoded = encodeURIComponent(gid).toLowerCase();
  const rawLower = gid.toLowerCase();
  return (
    url.includes(`/games/${encoded}`) ||
    url.includes(`/games/${rawLower}`)
  );
}

function parseJsonArraySafe<T>(raw?: string | null): T[] {
  if (!raw || typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function extractShortStudentName(fullName: string): string {
  const words = String(fullName || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length >= 3) {
    return words.slice(-2).join(" ");
  }
  return words.join(" ") || "Student";
}

export const GX_GAMES_MAX_TITLE_LENGTH = 50;

export type GxGamesTitleCharMode = "unicode_dash" | "ascii_dash" | "ascii_alnum";

function normalizeNameForCompare(raw: string): string {
  return stripVietnameseDiacritics(String(raw || ""))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Strips duplicate trailing `- <fullName>` or `- <shortStudent>` segments
 * commonly appended to MindX SPCK `projectTitle` values so GX.games titles
 * stay concise and never repeat the student's name twice.
 */
function stripTrailingStudentName(
  rawTitle: string,
  fullName: string,
  shortStudent: string
): string {
  const candidates = new Set(
    [normalizeNameForCompare(fullName), normalizeNameForCompare(shortStudent)].filter(Boolean)
  );
  if (candidates.size === 0) return rawTitle.trim();

  let current = rawTitle.trim();
  for (let pass = 0; pass < 2; pass++) {
    const match = /^(.*?)\s*[-–—]\s*([^-–—]+)$/.exec(current);
    if (!match) break;
    const head = match[1].trim();
    const tailNorm = normalizeNameForCompare(match[2]);
    if (head && tailNorm && candidates.has(tailNorm)) {
      current = head;
    } else {
      break;
    }
  }
  return current;
}

function cleanGxNameChars(raw: string, mode: GxGamesTitleCharMode): string {
  const input = String(raw || "");
  if (mode === "ascii_alnum") {
    return stripVietnameseAccentsPreserveCase(input)
      .replace(/[^A-Za-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  if (mode === "ascii_dash") {
    return stripVietnameseAccentsPreserveCase(input)
      .replace(/[^A-Za-z0-9\s-]/g, " ")
      .replace(/-+/g, "-")
      .replace(/\s+/g, " ")
      .replace(/^[\s-]+|[\s-]+$/g, "")
      .trim();
  }
  return input
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .replace(/-+/g, "-")
    .replace(/\s+/g, " ")
    .replace(/^[\s-]+|[\s-]+$/g, "")
    .trim();
}

/**
 * Builds a clean, globally-unique GX.games game title without brackets (`[]`/`()`),
 * clamped strictly to `<= 50` chars (GX Dev's hard `maxLength: 50` limit):
 * `<shortClassCode> - <cleanTitle> - <shortStudentName>` (or space-separated in `ascii_alnum` mode).
 */
export function buildGxGamesUniqueTitle(params: {
  classId: string;
  projectTitle?: string;
  fullName: string;
  studentId: string;
  attempt?: number;
  asciiOnly?: boolean;
  charMode?: GxGamesTitleCharMode;
  maxLength?: number;
}): string {
  const mode: GxGamesTitleCharMode =
    params.charMode || (params.asciiOnly === true ? "ascii_dash" : "unicode_dash");
  const maxLen = Math.max(
    16,
    Math.min(
      GX_GAMES_MAX_TITLE_LENGTH,
      Math.floor(params.maxLength || GX_GAMES_MAX_TITLE_LENGTH)
    )
  );

  const rawShortCode = extractSpckClassFolderCode(params.classId).shortCode || params.classId.trim();
  const shortCode = cleanGxNameChars(
    rawShortCode,
    mode === "ascii_alnum" ? "ascii_alnum" : "ascii_dash"
  ).slice(0, 10);
  const rawShortStudent = extractShortStudentName(params.fullName);
  let shortStudent = cleanGxNameChars(rawShortStudent, mode);

  const rawBaseTitle = stripSpckSessionSuffix(String(params.projectTitle || "").trim());
  const dedupedBaseTitle = stripTrailingStudentName(rawBaseTitle, params.fullName, rawShortStudent);
  const effectiveTitle =
    !dedupedBaseTitle || isDefaultSpckProductTitle(dedupedBaseTitle, params.fullName)
      ? "GameMaker Project"
      : cleanGxNameChars(dedupedBaseTitle, mode) || "GameMaker Project";

  const attempt = Math.max(0, Math.floor(params.attempt || 0));
  const suffix =
    attempt === 0
      ? ""
      : ` ${crypto
          .createHash("sha256")
          .update(`${params.classId}|${params.studentId}|${attempt}`)
          .digest("hex")
          .slice(0, 4)
          .toUpperCase()}`;

  const sep = mode === "ascii_alnum" ? " " : " - ";
  const prefix = shortCode ? `${shortCode}${sep}` : "";

  let tail = shortStudent ? `${sep}${shortStudent}${suffix}` : suffix;
  if (prefix.length + tail.length + 6 > maxLen && shortStudent) {
    const availStudent = maxLen - prefix.length - sep.length - suffix.length - 6;
    if (availStudent >= 3) {
      shortStudent = shortStudent.slice(0, availStudent).replace(/[\s-]+$/g, "").trim();
      tail = shortStudent ? `${sep}${shortStudent}${suffix}` : suffix;
    } else {
      tail = suffix;
    }
  }

  const maxTitleLen = Math.max(4, maxLen - prefix.length - tail.length);
  const clippedTitle =
    effectiveTitle.length > maxTitleLen
      ? effectiveTitle.slice(0, maxTitleLen).replace(/[\s-]+$/g, "").trim()
      : effectiveTitle;

  return `${prefix}${clippedTitle || "Game"}${tail}`
    .replace(/\s+/g, " ")
    .slice(0, maxLen)
    .replace(/[\s-]+$/g, "")
    .trim();
}

/**
 * Increments a semantic 4-part GX.games version (`X.Y.Z.B`).
 * Empty / invalid input initializes to `"1.0.0.0"`.
 */
export function incrementGxGamesVersion(prevVersion?: string | null): string {
  const raw = String(prevVersion || "").trim();
  const match = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(raw);
  if (!match) return "1.0.0.0";
  const major = Number(match[1]) || 0;
  const minor = Number(match[2]) || 0;
  const patch = Number(match[3]) || 0;
  const nextMajor = major === 0 && minor === 0 && patch === 0 ? 1 : major;
  return `${nextMajor}.${minor}.${patch + 1}.0`;
}

/**
 * Generates a clean non-empty short description (<= 160 chars) for GX.games metadata.
 */
export function sanitizeGxGamesShortDescription(params: {
  classId: string;
  projectTitle?: string;
  teacherComment?: string;
}): string {
  const shortCode = extractSpckClassFolderCode(params.classId).shortCode || params.classId.trim();
  const cleanTitle = stripSpckSessionSuffix(String(params.projectTitle || "").trim())
    .replace(/[\x00-\x1F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const fallback = cleanTitle
    ? `Sản phẩm cuối khóa ${shortCode} (${cleanTitle}) thực hiện bằng GameMaker tại MindX.`
    : `Sản phẩm cuối khóa ${shortCode} thực hiện bằng GameMaker tại MindX Technology School.`;

  const rawComment = String(params.teacherComment || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/[*_`#>-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!rawComment || rawComment.length < 20) {
    return fallback.slice(0, 160).trim();
  }

  // Keep concise single-sentence store description without em-dash or control chars
  const candidate = `${cleanTitle ? `${cleanTitle} - ` : ""}Sản phẩm cuối khóa ${shortCode} tại MindX Technology School.`;
  return candidate.slice(0, 160).trim();
}

async function loadAndNormalize16x9Png(imagePaths: string[], seedFallback: string): Promise<Buffer> {
  for (const candidatePath of imagePaths) {
    const trimmed = String(candidatePath || "").trim();
    if (!trimmed) continue;
    try {
      const safePath = assertPathAllowed(trimmed);
      if (!fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) continue;
      const buf = fs.readFileSync(safePath);
      const [normalized] = await normalizeImagesToLms16x9([{ buffer: buf, fit: "contain" }]);
      if (normalized && normalized.length > 0) {
        return normalized;
      }
    } catch {
      // try next candidate
    }
  }

  // Fallback to default MindX logo normalized to exact 960x540 (16:9)
  try {
    const logoPath = assertPathAllowed(path.resolve(process.cwd(), DEFAULT_MINDX_LOGO_REL));
    if (fs.existsSync(logoPath)) {
      const buf = fs.readFileSync(logoPath);
      const [normalized] = await normalizeImagesToLms16x9([{ buffer: buf, fit: "contain" }]);
      if (normalized && normalized.length > 0) {
        return normalized;
      }
    }
  } catch {
    // ignore and use deterministic synthetic 960x540 card
  }

  return renderSyntheticOfflineHtmlCardPng(seedFallback).frame;
}

async function prepareGraphics16x9Pngs(
  screenshotPaths: string[],
  coverPng: Buffer
): Promise<Buffer[]> {
  const results: Buffer[] = [];
  for (const p of screenshotPaths.slice(0, 3)) {
    const trimmed = String(p || "").trim();
    if (!trimmed) continue;
    try {
      const safePath = assertPathAllowed(trimmed);
      if (!fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) continue;
      const buf = fs.readFileSync(safePath);
      const [normalized] = await normalizeImagesToLms16x9([{ buffer: buf, fit: "contain" }]);
      if (normalized && normalized.length > 0) {
        results.push(normalized);
      }
    } catch {
      // skip unreadable screenshot
    }
  }
  if (results.length === 0) {
    results.push(coverPng);
  }
  return results;
}

export class SpckGxGamesDeployer {
  /**
   * Packages & publishes GameMaker (`GB`, `GA`, `GI`) student projects to GX.games,
   * reusing existing `gameId` across sessions and attaching `https://gx.games/games/<id>` into SQLite.
   */
  public static async deployClassGameMakerToGxGames(
    options: SpckGxGamesDeployOptions
  ): Promise<SpckGxGamesDeployBatchResult> {
    const normalizedClassId = String(options.classId || "").trim().toUpperCase();
    if (!normalizedClassId) {
      throw new Error("[SpckGxGamesDeployer] Thiếu mã lớp (classId).");
    }
    if (!SAFE_CLASS_ID_REGEX.test(normalizedClassId)) {
      throw new Error(
        `[Security Exception] Mã lớp '${normalizedClassId}' chứa ký tự không hợp lệ.`
      );
    }
    if (isCourseExemptFromSpck(normalizedClassId)) {
      throw new Error(
        `Khóa học của lớp '${normalizedClassId}' không thi cuối khóa nên được miễn đẩy GX.games.`
      );
    }
    if (!isGameMakerGxTrack(normalizedClassId)) {
      throw new Error(
        `Tính năng đẩy lên GX.games chỉ áp dụng cho các lớp GameMaker (GB, GA, GI). Lớp '${normalizedClassId}' không thuộc nhóm này.`
      );
    }

    if (options.sourceRelPathOverride !== undefined && String(options.sourceRelPathOverride).trim()) {
      assertSafeOverrideSyntax(options.sourceRelPathOverride);
    }
    if (options.sourceRelPathOverridesByStudentId) {
      for (const overrideVal of Object.values(options.sourceRelPathOverridesByStudentId)) {
        if (overrideVal !== undefined && String(overrideVal).trim()) {
          assertSafeOverrideSyntax(overrideVal);
        }
      }
    }

    // Create a permanently-latched emergency-stop bridge AT THE VERY START of the task
    // (before ANY await, including OAuth token refresh) so Stop -> Resume can never resurrect
    // a cancelled deploy task.
    const stopBridge = createEmergencyStopAbortBridge(options.expectedStopEpoch);

    try {
      stopBridge.assertNotStopped();

      const storedAuth = readStoredGxGamesAuth();
      const studioId = String(options.studioId || storedAuth?.selectedStudioId || "").trim();
      if (!studioId) {
        throw new Error(
          "Chưa chọn Studio trên GX.games. Vui lòng mở 'Tùy chọn nâng cao', đăng nhập GX.games và chọn Studio trước khi đẩy game."
        );
      }

      // Verify valid OAuth session up front (fails fast before compiling anything)
      await getValidGxGamesAccessToken({ signal: stopBridge.signal });
      stopBridge.assertNotStopped();

      // Verify local GameMaker runtime unless a test packager is injected
      if (!options.packagerFn) {
        const toolchain = detectLocalGameMakerToolchain();
        if (!toolchain.installed) {
          throw new Error(
            toolchain.reason ||
              "Chưa tìm thấy GameMaker Runtime (Igor.exe + module OperaGX) trên máy tính."
          );
        }
      }

      const client = options.apiClient || gxGamesApiClient;
      const packager = options.packagerFn || packageGameMakerToOperaGxZip;
      const jobId = `DEPLOY_SPCK_GXGAMES_${normalizedClassId}_${Date.now()}`;

      const allClassRecords = spckUploadRepo.findByClass(normalizedClassId);
      const targetRecords =
        options.studentIds && options.studentIds.length > 0
          ? allClassRecords.filter((r) => options.studentIds!.includes(r.studentId))
          : allClassRecords.filter((r) => Boolean(r.localFolderPath));

      if (targetRecords.length === 0) {
        return {
          classId: normalizedClassId,
          studioId,
          totalRequested: 0,
          successCount: 0,
          deployedStudentsCount: 0,
          skippedUnchangedCount: 0,
          skippedNoGameMakerCount: 0,
          failedStudentsCount: 0,
          totalPatchedSoundsCount: 0,
          results: [],
        };
      }

      const studentsInClass = studentRepo.findByClass(normalizedClassId);
      const studentMap = new Map(studentsInClass.map((s) => [s.studentId, s]));
      const forceRedeploy = options.forceRedeploy === true;

      const syncGxLinkSessionsIfNeeded = (studentId: string, expectedLiveUrl?: string) => {
        const slotsToCheck: SpckSessionNumber[] = options.syncAllUnverifiedSessions
          ? [12, 13, 14]
          : options.sessionNumber
          ? [options.sessionNumber]
          : [];
        const normExpected = String(expectedLiveUrl || "").trim().replace(/\/+$/, "").toLowerCase();
        for (const slot of slotsToCheck) {
          try {
            const sessRow = spckSessionRepo.findOne(normalizedClassId, studentId, slot);
            if (
              !sessRow ||
              sessRow.lastVerifiedAt ||
              sessRow.draftStatus === "VERIFIED" ||
              sessRow.draftStatus === "SAVING" ||
              sessRow.draftStatus === "APPROVED"
            ) {
              continue;
            }
            const sessLinks = parseJsonArraySafe<SpckRelatedLink>(sessRow.relatedLinksJson);
            const hasGxInSess = sessLinks.some((l) => {
              const normUrl = String(l.url || "").trim().replace(/\/+$/, "").toLowerCase();
              return normExpected
                ? normUrl === normExpected
                : normUrl.includes("gx.games/games/");
            });
            if (!hasGxInSess) {
              spckSessionRepo.syncLatestSharedResourcesToSessionDraft(
                normalizedClassId,
                studentId,
                slot
              );
            }
          } catch {
            // ignore non-fatal session sync
          }
        }
      };

      const results: SpckGxGamesDeployStudentResult[] = [];
      let skippedNoGameMakerCount = 0;
      let skippedUnchangedCount = 0;
      let failedStudentsCount = 0;
      let totalPatchedSoundsCount = 0;
      let abortedByEmergencyStop = false;

      const readyTargets: Array<{
        record: SpckUploadRecord;
        fullName: string;
        gmSource: StudentGameMakerSource;
        explicitOverride?: string;
        availableSourceRelPaths: string[];
        multipleValidSources: boolean;
        studioChangedFrom?: string;
      }> = [];

      for (const record of targetRecords) {
        stopBridge.assertNotStopped();
        const stu = studentMap.get(record.studentId);
        const fullName = stu?.fullName || record.studentId;
        try {
          if (!record.localFolderPath) {
            throw new Error(`Học viên '${fullName}' chưa có đường dẫn thư mục SPCK trên máy.`);
          }
          if (Number(record.isConfirmedByTeacher) !== 1) {
            throw new Error(
              `Học viên '${fullName}' chưa được giáo viên xác nhận ghép thư mục SPCK.`
            );
          }

          const rawExplicitOverride =
            options.sourceRelPathOverridesByStudentId?.[record.studentId] ??
            options.sourceRelPathOverride;
          const explicitOverride =
            rawExplicitOverride !== undefined && String(rawExplicitOverride).trim()
              ? String(rawExplicitOverride).trim()
              : undefined;

          const gmSelection = inspectStudentGameMakerSources(record.localFolderPath);
          const availableSourceRelPaths = (
            gmSelection.nonDraftCandidates.length > 0
              ? gmSelection.nonDraftCandidates
              : gmSelection.candidates
          ).map((c) => c.relPath);
          const multipleValidSources = gmSelection.hasMultipleNonDraftSources;

          let gmSource: StudentGameMakerSource | null = null;
          if (explicitOverride) {
            gmSource = resolveStudentGameMakerSourceOverride(
              record.localFolderPath,
              explicitOverride
            );
          } else {
            gmSource = gmSelection.selected;
          }

          if (!gmSource) {
            skippedNoGameMakerCount++;
            results.push({
              studentId: record.studentId,
              fullName,
              status: "SKIPPED_NO_GAMEMAKER",
              errorMessage: "Thư mục dự án không có tệp GameMaker (.yyz hoặc .yyp).",
            });
            continue;
          }

          if (multipleValidSources && !explicitOverride && gmSelection.ambiguousReason) {
            jobLogRepo.add({
              jobId,
              jobType: "UPLOAD_SPCK",
              classId: normalizedClassId,
              studentId: record.studentId,
              level: "INFO",
              message: `[GameMaker] '${fullName}': ${gmSelection.ambiguousReason}`,
              detailsJson: JSON.stringify({
                selectedSourceRelPath: gmSource.relPath,
                availableSourceRelPaths,
              }),
            });
          }

          const existingLinks = parseJsonArraySafe<SpckRelatedLink>(record.relatedLinksJson);
          const existingGxLink = existingLinks.find((l) =>
            String(l.url || "").toLowerCase().includes("gx.games/games/")
          );
          const prevStudioId = String(record.gxGamesStudioId || "").trim();
          const prevGameId = String(record.gxGamesGameId || "").trim();
          const studioChanged = Boolean(prevStudioId && prevStudioId !== studioId);

          if (!forceRedeploy) {
            if (
              existingGxLink?.url &&
              prevGameId &&
              prevStudioId === studioId &&
              doesGxLinkMatchGameId(existingGxLink.url, prevGameId) &&
              record.lastGxGamesDeployedDigest
            ) {
              const digestInfo = computeStudentFolderContentDigest(record.localFolderPath);
              if (
                digestInfo.readableDirectory &&
                digestInfo.filesCount > 0 &&
                digestInfo.digest
              ) {
                const currentSourceDigest = computeGameMakerSourceDigest(gmSource);
                const currentCompositeDigest = buildGxDeployCompositeDigest({
                  sourceRelPath: gmSource.relPath,
                  sourceDigest: currentSourceDigest,
                  folderDigest: digestInfo.digest,
                });
                if (currentCompositeDigest === record.lastGxGamesDeployedDigest) {
                  syncGxLinkSessionsIfNeeded(record.studentId, existingGxLink.url);
                  if (Array.isArray(options.studentIds) && options.studentIds.length === 1) {
                    try {
                      demoDayRepo.clearStaleGameMakerFileOverride(
                        normalizedClassId,
                        record.studentId,
                        existingGxLink.url
                      );
                    } catch {
                      // Non-fatal: Demo Day override cleanup must never block GX.games deploy
                    }
                  }
                  skippedUnchangedCount++;
                  results.push({
                    studentId: record.studentId,
                    fullName,
                    status: "SUCCESS",
                    skippedUnchanged: true,
                    liveGameUrl: existingGxLink.url,
                    gameId: prevGameId,
                    version: record.gxGamesLastVersion || undefined,
                    sourceRelPath: gmSource.relPath,
                    availableSourceRelPaths,
                    multipleValidSources,
                  });
                  continue;
                }
              }
            }
          }

          // Pre-check MAX_SPCK_RELATED_LINKS BEFORE compiling / creating an orphan remote game on GX.games
          const nonGxExistingLinks = existingLinks.filter(
            (l) => !String(l.url || "").toLowerCase().includes("gx.games/games/")
          );
          if (nonGxExistingLinks.length >= MAX_SPCK_RELATED_LINKS) {
            throw new Error(
              `Không thể tự động thêm Link Chơi Game GX.games cho '${fullName}' vì danh sách Đường dẫn liên quan đã đạt tối đa ${MAX_SPCK_RELATED_LINKS} link trên LMS. Vui lòng xóa bớt 1 link trước.`
            );
          }

          readyTargets.push({
            record,
            fullName,
            gmSource,
            explicitOverride,
            availableSourceRelPaths,
            multipleValidSources,
            ...(studioChanged ? { studioChangedFrom: prevStudioId } : {}),
          });
        } catch (err) {
          if (
            err instanceof Error &&
            /\[Security Exception\]/i.test(err.message)
          ) {
            throw err;
          }
          failedStudentsCount++;
          results.push({
            studentId: record.studentId,
            fullName,
            status: "FAILED",
            errorMessage: redactSecrets(err, getActiveGxGamesSecretValues()),
          });
        }
      }

      const persistPublishedStudentDeploy = (params: {
        record: SpckUploadRecord;
        fullName: string;
        gameId: string;
        uploadedVersion: string;
        liveUrl: string;
        packagedDigest: string;
        gmSource: StudentGameMakerSource;
        explicitOverride?: string;
        packagedSourceRelPath: string;
        patchedSoundsCount: number;
        compileMs: number;
        studioChangedFrom?: string;
      }): { hasPendingLocalChanges: boolean } => {
        const latestDbRecord = spckUploadRepo.findOne(normalizedClassId, params.record.studentId);
        if (
          !latestDbRecord ||
          latestDbRecord.localFolderPath !== params.record.localFolderPath
        ) {
          throw new Error(
            "Bản ghi SPCK của học viên đã thay đổi thư mục trong lúc đẩy GX.games. Đã bỏ qua cập nhật link."
          );
        }

        const existingLinks = parseJsonArraySafe<SpckRelatedLink>(
          latestDbRecord.relatedLinksJson
        );
        const nonGxLinks = existingLinks.filter(
          (l) => !String(l.url || "").toLowerCase().includes("gx.games/games/")
        );
        const updatedLinks: SpckRelatedLink[] = [
          {
            name: `Link Chơi Game GX.games (${params.fullName})`.slice(0, 80),
            url: params.liveUrl,
          },
          ...nonGxLinks,
        ];

        if (updatedLinks.length > MAX_SPCK_RELATED_LINKS) {
          throw new Error(
            `Không thể tự động thêm Link Chơi Game GX.games cho '${params.fullName}' vì danh sách Đường dẫn liên quan đã đạt tối đa ${MAX_SPCK_RELATED_LINKS} link trên LMS. Vui lòng xóa bớt 1 link trước.`
          );
        }

        spckUploadRepo.updateSharedResources(
          normalizedClassId,
          params.record.studentId,
          {
            relatedLinksJson: JSON.stringify(updatedLinks),
            lastGxGamesDeployedDigest: params.packagedDigest,
            gxGamesGameId: params.gameId,
            gxGamesStudioId: studioId,
            gxGamesLastVersion: params.uploadedVersion,
            syncSessionNumber: options.sessionNumber,
            syncAllUnverifiedSessions: options.syncAllUnverifiedSessions,
          },
          params.record.localFolderPath
        );

        try {
          demoDayRepo.clearStaleGameMakerFileOverride(
            normalizedClassId,
            params.record.studentId,
            params.liveUrl
          );
        } catch {
          // Non-fatal: Demo Day override cleanup must never fail an already-published GX.games deploy
        }

        let hasPendingLocalChanges = false;
        if (params.packagedDigest && params.record.localFolderPath) {
          try {
            const currentSource = params.explicitOverride
              ? resolveStudentGameMakerSourceOverride(
                  params.record.localFolderPath,
                  params.explicitOverride
                )
              : selectStudentGameMakerSource(params.record.localFolderPath);
            const postFolder = computeStudentFolderContentDigest(params.record.localFolderPath);
            if (
              !currentSource ||
              !postFolder.readableDirectory ||
              postFolder.filesCount <= 0 ||
              !postFolder.digest
            ) {
              hasPendingLocalChanges = true;
            } else {
              const postSourceDigest = computeGameMakerSourceDigest(currentSource);
              const postCompositeDigest = buildGxDeployCompositeDigest({
                sourceRelPath: currentSource.relPath,
                sourceDigest: postSourceDigest,
                folderDigest: postFolder.digest,
              });
              hasPendingLocalChanges = postCompositeDigest !== params.packagedDigest;
            }
          } catch {
            hasPendingLocalChanges = true;
          }
        }

        if (hasPendingLocalChanges) {
          jobLogRepo.add({
            jobId,
            jobType: "UPLOAD_SPCK",
            classId: normalizedClassId,
            studentId: params.record.studentId,
            level: "WARN",
            message: `Phát hiện học viên '${params.fullName}' có chỉnh sửa tệp mới trong lúc đang đẩy GX.games (${params.liveUrl}, v${params.uploadedVersion}). Đã giữ nguyên dấu vân tay bản đã đóng gói để lần đẩy kế tiếp tự động cập nhật bản mới.`,
            detailsJson: JSON.stringify({
              liveGameUrl: params.liveUrl,
              gameId: params.gameId,
              studioId,
              version: params.uploadedVersion,
              sourceRelPath: params.packagedSourceRelPath,
              hasPendingLocalChanges: true,
            }),
          });
        }

        jobLogRepo.add({
          jobId,
          jobType: "UPLOAD_SPCK",
          classId: normalizedClassId,
          studentId: params.record.studentId,
          level: "SUCCESS",
          message: `Đã đẩy GameMaker SPCK của '${params.fullName}' lên GX.games (${params.liveUrl}, v${params.uploadedVersion}) và gắn vào Đường dẫn liên quan.${
            params.studioChangedFrom
              ? ` (Đổi Studio: ${params.studioChangedFrom} → ${studioId})`
              : ""
          }`,
          detailsJson: JSON.stringify({
            liveGameUrl: params.liveUrl,
            gameId: params.gameId,
            studioId,
            ...(params.studioChangedFrom ? { studioChangedFrom: params.studioChangedFrom } : {}),
            version: params.uploadedVersion,
            sourceRelPath: params.packagedSourceRelPath,
            patchedSoundsCount: params.patchedSoundsCount,
            compileMs: params.compileMs,
            hasPendingLocalChanges,
          }),
        });

        return { hasPendingLocalChanges };
      };

      const reconcileRemoteStateAfterStop = async (params: {
        gameId: string;
        createdCandidateTitle: string;
        studioId: string;
        expectedVersion?: string;
        wasPreviouslyPublished?: boolean;
      }): Promise<{
        checked: boolean;
        gameId?: string;
        studioId?: string;
        version?: string;
        published?: boolean;
        note: string;
      }> => {
        let resolvedGameId = params.gameId;
        try {
          if (!resolvedGameId && params.createdCandidateTitle) {
            const studioGames = await client.getUserGames(params.studioId, { timeoutMs: 8_000 });
            const matched = studioGames.find(
              (g) =>
                g.title === params.createdCandidateTitle ||
                g.name === params.createdCandidateTitle
            );
            if (matched?.gameId) {
              resolvedGameId = matched.gameId;
            }
          }
          if (!resolvedGameId) {
            return {
              checked: true,
              studioId: params.studioId,
              published: false,
              note: "Đối chiếu từ xa: chưa phát hiện game mới được tạo trên GX.games.",
            };
          }
          const details = await client.getGameDetails(resolvedGameId, { timeoutMs: 8_000 });
          const pubEval = evaluateGxPublishState(details, params.expectedVersion);
          const unverifiedNewVersion = Boolean(
            pubEval.versionMismatch ||
              (params.wasPreviouslyPublished && !pubEval.versionConfirmed)
          );
          const isPub =
            pubEval.confirmedPublished && !unverifiedNewVersion
              ? true
              : pubEval.explicitlyUnpublished || unverifiedNewVersion
              ? false
              : undefined;
          const reportedVer = pubEval.reportedVersion || details?.version;
          return {
            checked: true,
            gameId: resolvedGameId,
            studioId: details?.studioId || params.studioId,
            version: reportedVer,
            published: isPub,
            note: `Đối chiếu từ xa GX.games: gameId=${resolvedGameId}, version=${
              reportedVer || "chưa có"
            }, published=${isPub === undefined ? "không rõ" : String(isPub)}${
              pubEval.versionMismatch && params.expectedVersion
                ? ` (lệch phiên bản kỳ vọng ${params.expectedVersion})`
                : params.wasPreviouslyPublished && !pubEval.versionConfirmed
                ? " (chưa xác minh được phiên bản mới đã xuất bản)"
                : ""
            }.`,
          };
        } catch (recErr) {
          if (recErr instanceof GxGamesApiError && recErr.hasCode("game_not_found")) {
            return {
              checked: true,
              gameId: resolvedGameId || undefined,
              studioId: params.studioId,
              published: false,
              note: "Đối chiếu từ xa: game chưa tồn tại trên GX.games.",
            };
          }
          return {
            checked: false,
            gameId: resolvedGameId || undefined,
            studioId: params.studioId,
            note: `Không thể đối chiếu trạng thái từ xa trên GX.games (${redactSecrets(
              recErr,
              getActiveGxGamesSecretValues()
            )}). Trạng thái từ xa chưa được xác minh.`,
          };
        }
      };

      for (const item of readyTargets) {
        if (stopBridge.isStopped()) {
          abortedByEmergencyStop = true;
          break;
        }
        const { record, fullName } = item;
        const reqOpts = { signal: stopBridge.signal };

        let gameId = "";
        let isReusedExistingGame = false;
        let existingWasPublished = false;
        let existingGameVersion = "";
        let wasPreviouslyPublished = false;
        let createdCandidateTitle = "";
        let remoteMutationStarted = false;
        let bundleUploaded = false;
        let publishDispatched = false;
        let publishCompleted = false;
        let uploadedVersion = "1.0.0.0";
        let packagedDigest = "";
        let packagedSourceRelPath = item.gmSource.relPath;
        let packagedPatchedSounds = 0;
        let packagedCompileMs = 0;
        let activeStage = "PRE_PACKAGE";
        let studioChangedFrom = item.studioChangedFrom;

        try {
          if (studioChangedFrom) {
            jobLogRepo.add({
              jobId,
              jobType: "UPLOAD_SPCK",
              classId: normalizedClassId,
              studentId: record.studentId,
              level: "INFO",
              message: `Phát hiện đổi Studio GX.games cho '${fullName}' (${studioChangedFrom} → ${studioId}). Không dùng lại mã game cũ (${
                record.gxGamesGameId || "trống"
              }) mà đẩy mới sang Studio '${studioId}'.`,
            });
          }

          // Snapshot pre-package folder & source digest BEFORE compiling
          const prePackageFolder = computeStudentFolderContentDigest(record.localFolderPath || "");
          const prePackageSourceDigest = computeGameMakerSourceDigest(item.gmSource);

          // 1. Compile / package .yyz or .yyp locally to OperaGXPackage_Zip
          activeStage = "PACKAGING";
          stopBridge.assertNotStopped();
          const packaged = await packager({
            studentFolderPath: record.localFolderPath || "",
            ...(item.explicitOverride ? { sourceRelPathOverride: item.explicitOverride } : {}),
            signal: stopBridge.signal,
          });
          stopBridge.assertNotStopped();

          packagedSourceRelPath = packaged.sourceRelPath || item.gmSource.relPath;
          packagedPatchedSounds = packaged.patchedSoundsCount || 0;
          packagedCompileMs = packaged.compileMs || 0;
          totalPatchedSoundsCount += packagedPatchedSounds;

          const effectivePackagedSourceDigest = packaged.sourceDigest || prePackageSourceDigest;
          packagedDigest =
            prePackageFolder.readableDirectory &&
            prePackageFolder.filesCount > 0 &&
            prePackageFolder.digest
              ? buildGxDeployCompositeDigest({
                  sourceRelPath: item.gmSource.relPath,
                  sourceDigest: effectivePackagedSourceDigest,
                  folderDigest: prePackageFolder.digest,
                })
              : "";

          // 2. Reuse existing GX.games gameId (ONLY when Studio matches) or create a new unique game slot
          let effectiveTitle = buildGxGamesUniqueTitle({
            classId: normalizedClassId,
            projectTitle: record.baseProjectTitle || record.projectTitle,
            fullName,
            studentId: record.studentId,
            attempt: 0,
          });
          let nextVersion = "1.0.0.0";

          if (
            record.gxGamesGameId &&
            (!record.gxGamesStudioId || record.gxGamesStudioId === studioId)
          ) {
            activeStage = "GET_EXISTING_GAME";
            stopBridge.assertNotStopped();
            try {
              const existingDetails = await client.getGameDetails(record.gxGamesGameId, reqOpts);
              stopBridge.assertNotStopped();
              if (existingDetails?.studioId && existingDetails.studioId !== studioId) {
                studioChangedFrom = studioChangedFrom || existingDetails.studioId;
                jobLogRepo.add({
                  jobId,
                  jobType: "UPLOAD_SPCK",
                  classId: normalizedClassId,
                  studentId: record.studentId,
                  level: "INFO",
                  message: `Mã game cũ '${record.gxGamesGameId}' của '${fullName}' thuộc Studio '${existingDetails.studioId}', khác Studio đích '${studioId}'. Bot sẽ tạo game mới trên Studio '${studioId}'.`,
                });
                gameId = "";
              } else {
                gameId = record.gxGamesGameId;
                isReusedExistingGame = true;
                const existingPubState = evaluateGxPublishState(existingDetails);
                existingWasPublished = existingPubState.confirmedPublished;
                existingGameVersion =
                  existingPubState.reportedVersion ||
                  (typeof existingDetails?.version === "string"
                    ? existingDetails.version.trim()
                    : "");
                if (existingDetails?.title) {
                  effectiveTitle = existingDetails.title;
                }
                nextVersion = incrementGxGamesVersion(
                  (typeof existingDetails?.version === "string"
                    ? existingDetails.version.trim()
                    : "") ||
                    existingGameVersion ||
                    record.gxGamesLastVersion
                );
              }
            } catch (detailErr) {
              if (detailErr instanceof GxGamesApiError && detailErr.hasCode("game_not_found")) {
                gameId = "";
              } else {
                throw detailErr;
              }
            }
          }

          if (!gameId) {
            activeStage = "CREATE_GAME";
            const charModes: GxGamesTitleCharMode[] = ["unicode_dash", "ascii_dash", "ascii_alnum"];
            const maxLengths = [GX_GAMES_MAX_TITLE_LENGTH, 40, 32];
            let modeIdx = 0;
            let lenIdx = 0;
            let nameTakenAttempt = 0;
            let createdId = "";

            for (let call = 0; call < 10; call++) {
              stopBridge.assertNotStopped();
              const candidateTitle = buildGxGamesUniqueTitle({
                classId: normalizedClassId,
                projectTitle: record.baseProjectTitle || record.projectTitle,
                fullName,
                studentId: record.studentId,
                attempt: nameTakenAttempt,
                charMode: charModes[modeIdx],
                maxLength: maxLengths[lenIdx],
              });
              createdCandidateTitle = candidateTitle;
              remoteMutationStarted = true;
              try {
                const created = await client.createGame(
                  {
                    name: candidateTitle,
                    studioId,
                  },
                  reqOpts
                );
                createdId = created.gameId;
                gameId = createdId;
                effectiveTitle = candidateTitle;
                stopBridge.assertNotStopped();
                break;
              } catch (createErr) {
                stopBridge.assertNotStopped();
                if (createErr instanceof GxGamesApiError) {
                  let shouldRetry = false;
                  if (
                    createErr.hasCode("invalid_characters_in_name") &&
                    modeIdx < charModes.length - 1
                  ) {
                    modeIdx++;
                    shouldRetry = true;
                  }
                  if (
                    createErr.hasCode("game_name_too_long") &&
                    lenIdx < maxLengths.length - 1
                  ) {
                    lenIdx++;
                    shouldRetry = true;
                  }
                  if (createErr.hasCode("game_name_taken") && nameTakenAttempt < 3) {
                    nameTakenAttempt++;
                    shouldRetry = true;
                  }
                  if (shouldRetry) {
                    continue;
                  }
                }
                throw createErr;
              }
            }
            if (!createdId) {
              throw new Error(
                `Không thể tạo game mới cho '${fullName}' vì tên game bị trùng hoặc không hợp lệ nhiều lần trên GX.games.`
              );
            }
            gameId = createdId;
            nextVersion = "1.0.0.0";
          }

          wasPreviouslyPublished = Boolean(
            isReusedExistingGame &&
              (existingWasPublished ||
                Boolean(String(record.gxGamesLastVersion || "").trim()) ||
                Boolean(existingGameVersion))
          );

          // 3. Upload compiled zip bundle (auto-recover once on version_number_too_low)
          activeStage = "UPLOAD_BUNDLE";
          stopBridge.assertNotStopped();
          uploadedVersion = nextVersion;
          remoteMutationStarted = true;
          try {
            await client.uploadGameBundle(
              gameId,
              uploadedVersion,
              packaged.zipBuffer,
              packaged.zipFileName,
              reqOpts
            );
            bundleUploaded = true;
            stopBridge.assertNotStopped();
          } catch (bundleErr) {
            stopBridge.assertNotStopped();
            if (
              bundleErr instanceof GxGamesApiError &&
              bundleErr.hasCode("version_number_too_low")
            ) {
              let serverVer = uploadedVersion;
              try {
                const studioGames = await client.getUserGames(studioId, reqOpts);
                stopBridge.assertNotStopped();
                const found = studioGames.find((g) => g.gameId === gameId);
                if (found?.version) {
                  serverVer = found.version;
                }
              } catch (listErr) {
                stopBridge.assertNotStopped();
                void listErr;
                // fallback to incrementing uploadedVersion
              }
              uploadedVersion = incrementGxGamesVersion(serverVer);
              stopBridge.assertNotStopped();
              await client.uploadGameBundle(
                gameId,
                uploadedVersion,
                packaged.zipBuffer,
                packaged.zipFileName,
                reqOpts
              );
              bundleUploaded = true;
              stopBridge.assertNotStopped();
            } else {
              throw bundleErr;
            }
          }

          // 4. Upload exact 16:9 cover (960x540 PNG) + 1..3 screenshots
          activeStage = "UPLOAD_COVER";
          stopBridge.assertNotStopped();
          const screenshots = parseJsonArraySafe<string>(record.screenshotsJson);
          const coverPng = await loadAndNormalize16x9Png(
            [record.thumbnailPath || "", ...screenshots],
            `${normalizedClassId}|${record.studentId}|${effectiveTitle}`
          );
          stopBridge.assertNotStopped();
          remoteMutationStarted = true;
          await client.uploadCover(gameId, coverPng, "cover_16x9.png", reqOpts);
          stopBridge.assertNotStopped();

          activeStage = "UPLOAD_GRAPHICS";
          const graphicsPngs = await prepareGraphics16x9Pngs(screenshots, coverPng);
          stopBridge.assertNotStopped();
          for (let gi = 0; gi < graphicsPngs.length; gi++) {
            stopBridge.assertNotStopped();
            remoteMutationStarted = true;
            const gRes = await client.uploadGraphic(
              gameId,
              graphicsPngs[gi],
              `screenshot_${gi + 1}_16x9.png`,
              reqOpts
            );
            stopBridge.assertNotStopped();
            if (gRes.skippedMaxLimit) break;
          }

          // 5. Update metadata (title, shortDescription, ageRating, platforms)
          activeStage = "UPDATE_METADATA";
          stopBridge.assertNotStopped();
          const shortDescription = sanitizeGxGamesShortDescription({
            classId: normalizedClassId,
            projectTitle: record.baseProjectTitle || record.projectTitle,
            teacherComment: record.teacherComment,
          });
          remoteMutationStarted = true;
          try {
            await client.updateGame(
              gameId,
              {
                title: effectiveTitle,
                shortDescription,
                ageRating: "EVERYONE",
                platforms: ["DESKTOP"],
              },
              reqOpts
            );
            stopBridge.assertNotStopped();
          } catch (metaErr) {
            stopBridge.assertNotStopped();
            if (metaErr instanceof GxGamesApiError) {
              const isTitleIssue =
                metaErr.hasCode("game_name_taken") ||
                metaErr.hasCode("invalid_characters_in_name") ||
                metaErr.hasCode("game_name_too_long");
              const isDescIssue =
                metaErr.hasCode("short_description_too_long") ||
                metaErr.hasCode("invalid_characters_in_name");

              if ((isReusedExistingGame && isTitleIssue) || isDescIssue) {
                const safeShortCode = cleanGxNameChars(
                  extractSpckClassFolderCode(normalizedClassId).shortCode || normalizedClassId,
                  "ascii_alnum"
                );
                const fallbackDesc = isDescIssue
                  ? `MindX ${safeShortCode || "GameMaker"} final project.`
                  : shortDescription;
                stopBridge.assertNotStopped();
                await client.updateGame(
                  gameId,
                  {
                    ...(isReusedExistingGame && isTitleIssue ? {} : { title: effectiveTitle }),
                    shortDescription: fallbackDesc,
                    ageRating: "EVERYONE",
                    platforms: ["DESKTOP"],
                  },
                  reqOpts
                );
                stopBridge.assertNotStopped();
              } else {
                throw metaErr;
              }
            } else {
              throw metaErr;
            }
          }

          // 6. STRICT emergency stop gate immediately before public publishGame
          activeStage = "PUBLISH";
          stopBridge.assertNotStopped();
          remoteMutationStarted = true;
          publishDispatched = true;
          const publishRes = await client.publishGame(gameId, reqOpts, uploadedVersion);
          const liveUrl = publishRes.liveUrl;

          // Read-after-Write confirmation whenever /publish is inconclusive, reports a mismatched
          // version, OR does not confirm the new uploadedVersion on a previously-published game.
          if (
            !publishRes.confirmedPublished ||
            publishRes.versionMismatch ||
            (wasPreviouslyPublished && !publishRes.versionConfirmed)
          ) {
            activeStage = "VERIFY_PUBLISH";
            stopBridge.assertNotStopped();
            const verifyDetails = await client.getGameDetails(gameId, reqOpts);
            stopBridge.assertNotStopped();
            const verifyState = evaluateGxPublishState(verifyDetails, uploadedVersion);

            if (verifyState.explicitlyUnpublished) {
              throw new GxGamesApiError(
                `[publish_not_confirmed] GX.games chưa xác nhận trạng thái xuất bản công khai cho game '${gameId}'${
                  verifyState.rawStatus
                    ? ` (trạng thái: ${verifyState.rawStatus})`
                    : verifyDetails?.published === false
                    ? " (published=false)"
                    : ""
                }. Chưa lưu link hoặc dấu vân tay để lần đẩy sau thử lại.`,
                502,
                ["publish_not_confirmed"]
              );
            }

            if (verifyState.versionMismatch) {
              throw new GxGamesApiError(
                `[publish_version_mismatch] GX.games chưa cập nhật phiên bản xuất bản mới cho game '${gameId}': máy chủ vẫn báo phiên bản cũ '${verifyState.reportedVersion}' thay vì '${uploadedVersion}'. Chưa lưu link hoặc dấu vân tay để lần đẩy sau thử lại.`,
                502,
                ["publish_version_mismatch", "publish_not_confirmed"]
              );
            }

            if (wasPreviouslyPublished && !verifyState.versionConfirmed) {
              throw new GxGamesApiError(
                `[publish_version_unverified] GX.games chỉ báo trạng thái xuất bản nhưng không trả về số phiên bản khớp '${uploadedVersion}' cho game đã xuất bản trước đó '${gameId}'${
                  verifyState.rawStatus ? ` (trạng thái: ${verifyState.rawStatus})` : ""
                }. Chưa lưu link hoặc dấu vân tay để lần đẩy sau thử lại.`,
                502,
                ["publish_version_unverified", "publish_not_confirmed"]
              );
            }

            if (!verifyState.confirmedPublished) {
              throw new GxGamesApiError(
                `[publish_not_confirmed] GX.games chưa xác nhận trạng thái xuất bản công khai cho game '${gameId}'${
                  verifyState.rawStatus
                    ? ` (trạng thái: ${verifyState.rawStatus})`
                    : verifyDetails?.published === false
                    ? " (published=false)"
                    : ""
                }. Chưa lưu link hoặc dấu vân tay để lần đẩy sau thử lại.`,
                502,
                ["publish_not_confirmed"]
              );
            }
          }
          publishCompleted = true;

          // 7. Re-verify student folder binding & persist into SQLite shared resource pool (Rule 4)
          activeStage = "PERSIST_SQLITE";
          const { hasPendingLocalChanges } = persistPublishedStudentDeploy({
            record,
            fullName,
            gameId,
            uploadedVersion,
            liveUrl,
            packagedDigest,
            gmSource: item.gmSource,
            explicitOverride: item.explicitOverride,
            packagedSourceRelPath,
            patchedSoundsCount: packagedPatchedSounds,
            compileMs: packagedCompileMs,
            studioChangedFrom,
          });

          results.push({
            studentId: record.studentId,
            fullName,
            status: "SUCCESS",
            liveGameUrl: liveUrl,
            gameId,
            version: uploadedVersion,
            sourceRelPath: packagedSourceRelPath,
            availableSourceRelPaths: item.availableSourceRelPaths,
            multipleValidSources: item.multipleValidSources,
            ...(hasPendingLocalChanges ? { hasPendingLocalChanges: true } : {}),
            ...(studioChangedFrom ? { studioChangedFrom } : {}),
            patchedSoundsCount: packagedPatchedSounds,
            compileMs: packagedCompileMs,
          });

          if (stopBridge.isStopped()) {
            abortedByEmergencyStop = true;
            break;
          }
        } catch (err) {
          const stoppedNow = stopBridge.isStopped();
          if (stoppedNow) {
            abortedByEmergencyStop = true;
            const reconciled = remoteMutationStarted
              ? await reconcileRemoteStateAfterStop({
                  gameId,
                  createdCandidateTitle,
                  studioId,
                  ...(bundleUploaded || publishDispatched
                    ? { expectedVersion: uploadedVersion }
                    : {}),
                  wasPreviouslyPublished,
                })
              : {
                  checked: true,
                  studioId,
                  published: false,
                  note: "Đã dừng trước khi gửi thay đổi lên GX.games.",
                };

            // Only for a newly-created game (`!isReusedExistingGame`) does `published === true`
            // prove that the in-flight `publishGame` request transitioned the game to published.
            // For an already-published reused game, `published` was already true before this run,
            // so we cannot assert the new update was published and must leave it unverified/failed.
            if (
              !isReusedExistingGame &&
              publishDispatched &&
              !publishCompleted &&
              reconciled.checked &&
              reconciled.gameId &&
              reconciled.published === true &&
              (!reconciled.version || reconciled.version === uploadedVersion)
            ) {
              const reconciledUrl = `https://gx.games/games/${encodeURIComponent(
                reconciled.gameId
              )}`;
              const finalVer = reconciled.version || uploadedVersion;
              const { hasPendingLocalChanges } = persistPublishedStudentDeploy({
                record,
                fullName,
                gameId: reconciled.gameId,
                uploadedVersion: finalVer,
                liveUrl: reconciledUrl,
                packagedDigest,
                gmSource: item.gmSource,
                explicitOverride: item.explicitOverride,
                packagedSourceRelPath,
                patchedSoundsCount: packagedPatchedSounds,
                compileMs: packagedCompileMs,
                studioChangedFrom,
              });
              jobLogRepo.add({
                jobId,
                jobType: "UPLOAD_SPCK",
                classId: normalizedClassId,
                studentId: record.studentId,
                level: "WARN",
                message: `Stop Bot kích hoạt khi lệnh xuất bản của '${fullName}' đã gửi đi; đối chiếu từ xa xác nhận game (${reconciledUrl}) đã xuất bản công khai và đã đồng bộ vào SQLite.`,
              });
              results.push({
                studentId: record.studentId,
                fullName,
                status: "SUCCESS",
                liveGameUrl: reconciledUrl,
                gameId: reconciled.gameId,
                version: finalVer,
                sourceRelPath: packagedSourceRelPath,
                availableSourceRelPaths: item.availableSourceRelPaths,
                multipleValidSources: item.multipleValidSources,
                ...(hasPendingLocalChanges ? { hasPendingLocalChanges: true } : {}),
                ...(studioChangedFrom ? { studioChangedFrom } : {}),
                stoppedByEmergencyStop: true,
                reconciledRemoteState: reconciled,
                patchedSoundsCount: packagedPatchedSounds,
                compileMs: packagedCompileMs,
              });
              break;
            }

            failedStudentsCount++;
            const stopMsg = `Đã dừng tác vụ đẩy GX.games của '${fullName}' tại bước ${activeStage} theo lệnh Dừng khẩn cấp (Stop Bot). ${reconciled.note}`;
            jobLogRepo.add({
              jobId,
              jobType: "UPLOAD_SPCK",
              classId: normalizedClassId,
              studentId: record.studentId,
              level: "WARN",
              message: stopMsg,
              detailsJson: JSON.stringify({
                stage: activeStage,
                publishDispatched,
                reconciledRemoteState: reconciled,
              }),
            });
            results.push({
              studentId: record.studentId,
              fullName,
              status: "FAILED",
              sourceRelPath: packagedSourceRelPath,
              availableSourceRelPaths: item.availableSourceRelPaths,
              multipleValidSources: item.multipleValidSources,
              ...(studioChangedFrom ? { studioChangedFrom } : {}),
              stoppedByEmergencyStop: true,
              reconciledRemoteState: reconciled,
              errorMessage: stopMsg,
            });
            break;
          }

          failedStudentsCount++;
          const safeErr = redactSecrets(err, getActiveGxGamesSecretValues());
          jobLogRepo.add({
            jobId,
            jobType: "UPLOAD_SPCK",
            classId: normalizedClassId,
            studentId: record.studentId,
            level: "ERROR",
            message: `Đẩy GameMaker SPCK của '${fullName}' lên GX.games thất bại: ${safeErr}`,
          });
          results.push({
            studentId: record.studentId,
            fullName,
            status: "FAILED",
            sourceRelPath: packagedSourceRelPath,
            availableSourceRelPaths: item.availableSourceRelPaths,
            multipleValidSources: item.multipleValidSources,
            ...(studioChangedFrom ? { studioChangedFrom } : {}),
            errorMessage: safeErr,
          });
        }
      }
      const successCount = results.filter((r) => r.status === "SUCCESS").length;
      const deployedStudentsCount = results.filter(
        (r) => r.status === "SUCCESS" && !r.skippedUnchanged
      ).length;

      return {
        classId: normalizedClassId,
        studioId,
        totalRequested: targetRecords.length,
        successCount,
        deployedStudentsCount,
        skippedUnchangedCount,
        skippedNoGameMakerCount,
        failedStudentsCount,
        totalPatchedSoundsCount,
        ...(abortedByEmergencyStop ? { abortedByEmergencyStop: true } : {}),
        results,
      };
    } finally {
      stopBridge.dispose();
    }
  }
}
