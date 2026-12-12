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
  detectLocalGameMakerToolchain,
  packageGameMakerToOperaGxZip,
  selectStudentGameMakerSource,
  type PackagedGameMakerBundle,
} from "./gamemaker-packager";
import {
  getActiveGxGamesSecretValues,
  getValidGxGamesAccessToken,
  readStoredGxGamesAuth,
} from "./gxgames-auth";
import { GxGamesApiClient, GxGamesApiError, gxGamesApiClient } from "./gxgames-client";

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
  results: SpckGxGamesDeployStudentResult[];
}

export interface SpckGxGamesDeployOptions {
  classId: string;
  studioId?: string;
  studentIds?: string[];
  sessionNumber?: SpckSessionNumber;
  syncAllUnverifiedSessions?: boolean;
  forceRedeploy?: boolean;
  /** Optional dependency injection for isolated tests */
  packagerFn?: (opts: {
    studentFolderPath: string;
    timeoutMs?: number;
  }) => Promise<PackagedGameMakerBundle>;
  /** Optional dependency injection for isolated tests */
  apiClient?: GxGamesApiClient;
}

function isEmergencyStopped(): boolean {
  return (
    taskQueue.getStatus().isStopped ||
    (process as unknown as { __mindxQueueStopped?: boolean })?.__mindxQueueStopped === true
  );
}

function assertEmergencyNotStopped(): void {
  if (isEmergencyStopped()) {
    throw new Error("Đã dừng tác vụ đẩy game lên GX.games theo lệnh Dừng khẩn cấp (Stop Bot).");
  }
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

    const storedAuth = readStoredGxGamesAuth();
    const studioId = String(options.studioId || storedAuth?.selectedStudioId || "").trim();
    if (!studioId) {
      throw new Error(
        "Chưa chọn Studio trên GX.games. Vui lòng mở 'Tùy chọn nâng cao', đăng nhập GX.games và chọn Studio trước khi đẩy game."
      );
    }

    // Verify valid OAuth session up front (fails fast before compiling anything)
    await getValidGxGamesAccessToken();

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

    const syncGxLinkSessionsIfNeeded = (studentId: string) => {
      const slotsToCheck: SpckSessionNumber[] = options.syncAllUnverifiedSessions
        ? [12, 13, 14]
        : options.sessionNumber
        ? [options.sessionNumber]
        : [];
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
          const hasGxInSess = sessLinks.some((l) =>
            String(l.url || "").toLowerCase().includes("gx.games/games/")
          );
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

    const readyTargets: Array<{
      record: SpckUploadRecord;
      fullName: string;
      sourceRelPath: string;
    }> = [];

    for (const record of targetRecords) {
      assertEmergencyNotStopped();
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
        const gmSource = selectStudentGameMakerSource(record.localFolderPath);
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

        const existingLinks = parseJsonArraySafe<SpckRelatedLink>(record.relatedLinksJson);
        const existingGxLink = existingLinks.find((l) =>
          String(l.url || "").toLowerCase().includes("gx.games/games/")
        );

        if (!forceRedeploy) {
          if (existingGxLink?.url && record.lastGxGamesDeployedDigest) {
            const digestInfo = computeStudentFolderContentDigest(record.localFolderPath);
            if (
              digestInfo.readableDirectory &&
              digestInfo.filesCount > 0 &&
              digestInfo.digest &&
              digestInfo.digest === record.lastGxGamesDeployedDigest
            ) {
              syncGxLinkSessionsIfNeeded(record.studentId);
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
                gameId: record.gxGamesGameId || undefined,
                version: record.gxGamesLastVersion || undefined,
                sourceRelPath: gmSource.relPath,
              });
              continue;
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

        readyTargets.push({ record, fullName, sourceRelPath: gmSource.relPath });
      } catch (err) {
        failedStudentsCount++;
        results.push({
          studentId: record.studentId,
          fullName,
          status: "FAILED",
          errorMessage: redactSecrets(err, getActiveGxGamesSecretValues()),
        });
      }
    }

    for (const item of readyTargets) {
      assertEmergencyNotStopped();
      const { record, fullName } = item;

      try {
        // 1. Compile / package .yyz or .yyp locally to OperaGXPackage_Zip
        const packaged = await packager({
          studentFolderPath: record.localFolderPath || "",
        });
        assertEmergencyNotStopped();
        totalPatchedSoundsCount += packaged.patchedSoundsCount || 0;

        // 2. Reuse existing GX.games gameId or create a new unique game slot
        let gameId = "";
        let effectiveTitle = buildGxGamesUniqueTitle({
          classId: normalizedClassId,
          projectTitle: record.baseProjectTitle || record.projectTitle,
          fullName,
          studentId: record.studentId,
          attempt: 0,
        });
        let nextVersion = "1.0.0.0";
        let isReusedExistingGame = false;

        if (
          record.gxGamesGameId &&
          (!record.gxGamesStudioId || record.gxGamesStudioId === studioId)
        ) {
          try {
            const existingDetails = await client.getGameDetails(record.gxGamesGameId);
            gameId = record.gxGamesGameId;
            isReusedExistingGame = true;
            if (existingDetails?.title) {
              effectiveTitle = existingDetails.title;
            }
            nextVersion = incrementGxGamesVersion(
              existingDetails?.version || record.gxGamesLastVersion
            );
          } catch (detailErr) {
            if (detailErr instanceof GxGamesApiError && detailErr.hasCode("game_not_found")) {
              gameId = "";
            } else {
              throw detailErr;
            }
          }
        }

        if (!gameId) {
          const charModes: GxGamesTitleCharMode[] = ["unicode_dash", "ascii_dash", "ascii_alnum"];
          const maxLengths = [GX_GAMES_MAX_TITLE_LENGTH, 40, 32];
          let modeIdx = 0;
          let lenIdx = 0;
          let nameTakenAttempt = 0;
          let createdId = "";

          for (let call = 0; call < 10; call++) {
            const candidateTitle = buildGxGamesUniqueTitle({
              classId: normalizedClassId,
              projectTitle: record.baseProjectTitle || record.projectTitle,
              fullName,
              studentId: record.studentId,
              attempt: nameTakenAttempt,
              charMode: charModes[modeIdx],
              maxLength: maxLengths[lenIdx],
            });
            try {
              const created = await client.createGame({
                name: candidateTitle,
                studioId,
              });
              createdId = created.gameId;
              effectiveTitle = candidateTitle;
              break;
            } catch (createErr) {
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

        // 3. Upload compiled zip bundle (auto-recover once on version_number_too_low)
        let uploadedVersion = nextVersion;
        try {
          await client.uploadGameBundle(
            gameId,
            uploadedVersion,
            packaged.zipBuffer,
            packaged.zipFileName
          );
        } catch (bundleErr) {
          if (
            bundleErr instanceof GxGamesApiError &&
            bundleErr.hasCode("version_number_too_low")
          ) {
            let serverVer = uploadedVersion;
            try {
              const studioGames = await client.getUserGames(studioId);
              const found = studioGames.find((g) => g.gameId === gameId);
              if (found?.version) {
                serverVer = found.version;
              }
            } catch {
              // fallback to incrementing uploadedVersion
            }
            uploadedVersion = incrementGxGamesVersion(serverVer);
            await client.uploadGameBundle(
              gameId,
              uploadedVersion,
              packaged.zipBuffer,
              packaged.zipFileName
            );
          } else {
            throw bundleErr;
          }
        }

        assertEmergencyNotStopped();

        // 4. Upload exact 16:9 cover (960x540 PNG) + 1..3 screenshots
        const screenshots = parseJsonArraySafe<string>(record.screenshotsJson);
        const coverPng = await loadAndNormalize16x9Png(
          [record.thumbnailPath || "", ...screenshots],
          `${normalizedClassId}|${record.studentId}|${effectiveTitle}`
        );
        await client.uploadCover(gameId, coverPng, "cover_16x9.png");

        const graphicsPngs = await prepareGraphics16x9Pngs(screenshots, coverPng);
        for (let gi = 0; gi < graphicsPngs.length; gi++) {
          const gRes = await client.uploadGraphic(
            gameId,
            graphicsPngs[gi],
            `screenshot_${gi + 1}_16x9.png`
          );
          if (gRes.skippedMaxLimit) break;
        }

        // 5. Update metadata (title, shortDescription, ageRating, platforms)
        const shortDescription = sanitizeGxGamesShortDescription({
          classId: normalizedClassId,
          projectTitle: record.baseProjectTitle || record.projectTitle,
          teacherComment: record.teacherComment,
        });
        try {
          await client.updateGame(gameId, {
            title: effectiveTitle,
            shortDescription,
            ageRating: "EVERYONE",
            platforms: ["DESKTOP"],
          });
        } catch (metaErr) {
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
              await client.updateGame(gameId, {
                ...(isReusedExistingGame && isTitleIssue ? {} : { title: effectiveTitle }),
                shortDescription: fallbackDesc,
                ageRating: "EVERYONE",
                platforms: ["DESKTOP"],
              });
            } else {
              throw metaErr;
            }
          } else {
            throw metaErr;
          }
        }

        // 6. Publish publicly -> returns playable URL https://gx.games/games/<gameId>
        const { liveUrl } = await client.publishGame(gameId);

        // 7. Re-verify student folder binding & persist into SQLite shared resource pool (Rule 4)
        const latestDbRecord = spckUploadRepo.findOne(normalizedClassId, record.studentId);
        if (
          !latestDbRecord ||
          latestDbRecord.localFolderPath !== record.localFolderPath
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
            name: `Link Chơi Game GX.games (${fullName})`.slice(0, 80),
            url: liveUrl,
          },
          ...nonGxLinks,
        ];

        if (updatedLinks.length > MAX_SPCK_RELATED_LINKS) {
          throw new Error(
            `Không thể tự động thêm Link Chơi Game GX.games cho '${fullName}' vì danh sách Đường dẫn liên quan đã đạt tối đa ${MAX_SPCK_RELATED_LINKS} link trên LMS. Vui lòng xóa bớt 1 link trước.`
          );
        }

        const postDeployDigest = computeStudentFolderContentDigest(
          record.localFolderPath || ""
        );

        spckUploadRepo.updateSharedResources(
          normalizedClassId,
          record.studentId,
          {
            relatedLinksJson: JSON.stringify(updatedLinks),
            lastGxGamesDeployedDigest:
              postDeployDigest.readableDirectory && postDeployDigest.filesCount > 0
                ? postDeployDigest.digest
                : "",
            gxGamesGameId: gameId,
            gxGamesStudioId: studioId,
            gxGamesLastVersion: uploadedVersion,
            syncSessionNumber: options.sessionNumber,
            syncAllUnverifiedSessions: options.syncAllUnverifiedSessions,
          },
          record.localFolderPath
        );

        try {
          demoDayRepo.clearStaleGameMakerFileOverride(
            normalizedClassId,
            record.studentId,
            liveUrl
          );
        } catch {
          // Non-fatal: Demo Day override cleanup must never fail an already-published GX.games deploy
        }

        jobLogRepo.add({
          jobId,
          jobType: "UPLOAD_SPCK",
          classId: normalizedClassId,
          studentId: record.studentId,
          level: "SUCCESS",
          message: `Đã đẩy GameMaker SPCK của '${fullName}' lên GX.games (${liveUrl}, v${uploadedVersion}) và gắn vào Đường dẫn liên quan.`,
          detailsJson: JSON.stringify({
            liveGameUrl: liveUrl,
            gameId,
            studioId,
            version: uploadedVersion,
            sourceRelPath: packaged.sourceRelPath,
            patchedSoundsCount: packaged.patchedSoundsCount,
            compileMs: packaged.compileMs,
          }),
        });

        results.push({
          studentId: record.studentId,
          fullName,
          status: "SUCCESS",
          liveGameUrl: liveUrl,
          gameId,
          version: uploadedVersion,
          sourceRelPath: packaged.sourceRelPath,
          patchedSoundsCount: packaged.patchedSoundsCount,
          compileMs: packaged.compileMs,
        });
      } catch (err) {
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
          sourceRelPath: item.sourceRelPath,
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
      results,
    };
  }
}
