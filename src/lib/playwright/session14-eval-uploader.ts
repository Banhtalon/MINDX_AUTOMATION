/**
 * MINDX AUTOMATION BOT - SESSION 14 COURSE EVALUATION & DEMO SCORE UPLOADER (v2.9.0)
 * Automates the Buổi 14 "Nhận xét học sinh" modal on MindX LMS:
 * - Selects the 9 [ĐNL] Competency radio buttons (scale 1..5, 45 radios total = 9 groups x 5)
 * - Fills the 5 Demo Score number inputs (Tư duy thuật toán 1.5, Sáng tạo 1.0, Giao tiếp 0.5, Giải quyết vấn đề 1.0, Kỹ năng máy tính 1.0)
 * - Fills the 3 Quill rich-text editors ("Learned From Mindx", "Suggestions From Mindx", "Future Direction")
 * - Clicks Save, verifies GraphQL HTTP 200 response + Read-after-Write DOM verification, and marks VERIFIED in SQLite.
 */

import fs from "node:fs";
import type { Page } from "playwright";
import {
  LEGO_COMPETENCY_AREA_SPECS,
} from "../checkpoint/competency-specs";
import {
  buildEnrichedSession14EvalList,
  calculateDemoTotalScore,
  calculateSha256,
  computeSession14EvalHash,
  formatRoboticsAwardRankingHtmlForLms,
  getSession14DemoLimitsForClass,
  isLegoRoboticsClassCode,
  isRoboticsClassCode,
  jobLogRepo,
  parseSession14CompetencyScores,
  parseSession14DemoScores,
  resolveRoboticsAwardRankGrade,
  SESSION14_COMPETENCY_KEYS,
  session14ClassSummaryRepo,
  session14EvalRepo,
  type SpckSession14CompetencyScores,
  studentRepo,
  verifySession14EvalIntegrity,
} from "../db/sqlite";
import { getEffectiveClassSession14Summary } from "../local-files/spck-demo-score-reader";
import {
  normalizeRawPlainTextForEval,
  stripHtmlTagsToPlainText,
} from "../lms/html-text-normalizer";
export { stripHtmlTagsToPlainText };
import {
  lmsHttpClient,
  resolveLmsTokenFilePath,
} from "../lms/lms-http-client";
import {
  isLmsApiWriteEnabled,
  isRecoverableLmsApiWriteError,
  uploadSession14EvalViaApi,
} from "../lms/lms-write-client";
import { taskQueue } from "../queue/task-queue";
import { redactSecrets } from "../security/secret-redactor";
import { resolveSession14ClassSummaryUploadScope } from "../spck/session14-summary-scope";
import { authService } from "./auth";
import { browserManager } from "./browser-manager";
import { LmsHelpers } from "./lms-helpers";
import { createNetworkInterceptor, type NetworkInterceptor } from "./network-interceptor";
import { SELECTORS } from "./selectors";

export interface UploadSession14EvalOptions {
  classId: string;
  studentIds?: string[];
  customPage?: Page;
  skipNavigation?: boolean;
  classSummaryHtml?: string;
  uploadClassSummary?: boolean;
  skipUnapproved?: boolean;
  forcePlaywright?: boolean;
  preferApiWrite?: boolean;
}

export interface Session14EvalStudentUploadResult {
  studentId: string;
  fullName: string;
  status: "VERIFIED" | "FAILED" | "DEMOTED_DRIFT" | "SKIPPED";
  errorMessage?: string;
  verifiedAt?: string;
}

export interface UploadSession14EvalSummary {
  classId: string;
  totalRequested: number;
  verifiedCount: number;
  failedCount: number;
  demotedCount: number;
  skippedCount: number;
  classSummaryVerified?: boolean;
  classSummaryStatus?: "VERIFIED" | "FAILED" | "SKIPPED";
  classSummaryError?: string;
  results: Session14EvalStudentUploadResult[];
}

export interface Session14NumberInputLayout {
  demoIndices: number[];
  rankInputIdx: number | null;
}

/**
 * Resolves the 5 Demo Score `<input type="number">` indices and optional Robotics
 * "Xếp hạng học viên trên lớp" (`0..5`) index from live or synthetic modal states.
 *
 * Handles:
 * - Live Robotics modal (`[New] ROB (Version 2024)`): `[rank(enabled), total(disabled), demo0..demo4]`
 * - Live Coding modal: `[total(disabled), demo0..demo4]`
 * - Synthetic test modals: `[total(disabled), demo0..demo4, rank?]` or `[demo0..demo4, rank?]`
 */
export function resolveSession14NumberInputLayout(
  states: Array<{ disabled: boolean }>,
  isRobotics: boolean
): Session14NumberInputLayout {
  const total = states.length;
  if (total < 5) {
    return { demoIndices: [], rankInputIdx: null };
  }

  // Prefer the first disabled total-score box immediately followed by 5 contiguous enabled Demo criteria inputs
  for (let i = 0; i < total; i++) {
    if (!states[i].disabled) continue;
    const afterEnabled: number[] = [];
    for (let j = i + 1; j < total && afterEnabled.length < 5; j++) {
      if (states[j].disabled) break;
      afterEnabled.push(j);
    }
    if (afterEnabled.length === 5) {
      let rankInputIdx: number | null = null;
      if (isRobotics) {
        const demoSet = new Set(afterEnabled);
        // Live Robotics renders "Xếp hạng học viên trên lớp" (enabled) BEFORE Demo2024 total (disabled)
        for (let k = 0; k < i; k++) {
          if (!states[k].disabled && !demoSet.has(k)) {
            rankInputIdx = k;
            break;
          }
        }
        // Fallback: enabled rank input placed AFTER the 5 Demo criteria inputs
        if (rankInputIdx === null) {
          for (let k = afterEnabled[4] + 1; k < total; k++) {
            if (!states[k].disabled && !demoSet.has(k)) {
              rankInputIdx = k;
              break;
            }
          }
        }
      }
      return { demoIndices: afterEnabled, rankInputIdx };
    }
  }

  // Fallback when there is no disabled Total Demo input (e.g. legacy synthetic DOMs)
  const allEnabled: number[] = [];
  for (let i = 0; i < total; i++) {
    if (!states[i].disabled) allEnabled.push(i);
  }
  if (allEnabled.length >= 5) {
    return {
      demoIndices: allEnabled.slice(0, 5),
      rankInputIdx: isRobotics && allEnabled.length >= 6 ? allEnabled[5] : null,
    };
  }

  const firstDisabled = Boolean(states[0]?.disabled);
  const offset = firstDisabled && total >= 6 ? 1 : 0;
  return {
    demoIndices: [offset, offset + 1, offset + 2, offset + 3, offset + 4],
    rankInputIdx: isRobotics && total >= offset + 6 ? offset + 5 : null,
  };
}

export interface Session14QuillLayout {
  letterIndices: [number, number, number];
  rankQuillIdx: number | null;
}

/**
 * Resolves the 3 StudentLetter `.ql-editor` indices (`Learned`, `Suggestions`, `Future`)
 * and optional 4th Robotics `"Xếp hạng học viên trên lớp"` `.ql-editor` index using
 * surrounding section labels when available, falling back cleanly to `[0, 1, 2]` + `3`.
 */
export function resolveSession14QuillLayout(
  labelTexts: string[],
  requiresFourthQuill: boolean
): Session14QuillLayout {
  const count = labelTexts.length;
  const fallbackRank = count >= 4 ? 3 : null;
  if (count < 3) {
    return { letterIndices: [0, 1, 2], rankQuillIdx: fallbackRank };
  }

  const norms = labelTexts.map((t) =>
    String(t || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/gi, "d")
      .toLowerCase()
  );

  // 1) Identify the 3 StudentLetter boxes FIRST so shared parent text ("Đánh giá chung") can never hijack a Letter editor
  const allIndices = Array.from({ length: count }, (_, i) => i);
  const findLetterIdx = (re: RegExp, used: Set<number>): number | null => {
    const hit = allIndices.find((idx) => !used.has(idx) && re.test(norms[idx]));
    if (hit !== undefined) {
      used.add(hit);
      return hit;
    }
    return null;
  };
  const usedLetters = new Set<number>();
  const idxLearned = findLetterIdx(/learned|da hoc|kien thuc/, usedLetters);
  const idxSuggestions = findLetterIdx(/suggestion|gop y|loi khuyen|can cai thien/, usedLetters);
  const idxFuture = findLetterIdx(/future|dinh huong|lo trinh/, usedLetters);

  if (idxLearned !== null && idxSuggestions !== null && idxFuture !== null) {
    let resolvedRank: number | null = null;
    if (count >= 4) {
      const leftover = allIndices.filter((i) => !usedLetters.has(i));
      const explicitRank = leftover.find(
        (i) =>
          norms[i].includes("xep hang") ||
          norms[i].includes("danh gia chung") ||
          norms[i].includes("award")
      );
      resolvedRank = explicitRank !== undefined ? explicitRank : leftover[0] ?? null;
    }
    return {
      letterIndices: [idxLearned, idxSuggestions, idxFuture],
      rankQuillIdx: resolvedRank,
    };
  }

  // 2) Fallback when Letter labels are missing/partial: only match a rank box that is NOT already a Letter box
  let rankIdx: number | null = null;
  if (count >= 4) {
    const isLetterNorm = (txt: string) =>
      /learned|da hoc|kien thuc|suggestion|gop y|loi khuyen|can cai thien|future|dinh huong|lo trinh/.test(
        txt
      );
    const rankCandidates = allIndices.filter(
      (i) =>
        !isLetterNorm(norms[i]) &&
        (norms[i].includes("xep hang") ||
          norms[i].includes("danh gia chung") ||
          norms[i].includes("award"))
    );
    if (rankCandidates.length === 1) {
      rankIdx = rankCandidates[0];
    }
  }

  if (rankIdx !== null) {
    const remaining = allIndices.filter((i) => i !== rankIdx);
    if (remaining.length >= 3) {
      return {
        letterIndices: [remaining[0], remaining[1], remaining[2]],
        rankQuillIdx: rankIdx,
      };
    }
  }

  return {
    letterIndices: [0, 1, 2],
    rankQuillIdx: requiresFourthQuill || count >= 4 ? fallbackRank : null,
  };
}

function normalizePlainText(raw: string): string {
  return normalizeRawPlainTextForEval(raw);
}

const SLOT_SUMMARY_MUTATION_KEY_RE =
  /^(updateSlotComment|createSlotComment|saveSlotComment|updateSlotSummary|saveSlotSummary)$/i;

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function hasMeaningfulValue(val: unknown): boolean {
  if (val === null || val === undefined || val === false) return false;
  if (typeof val === "string") return val.trim().length > 0;
  if (typeof val === "number") return Number.isFinite(val);
  if (typeof val === "boolean") return val === true;
  if (Array.isArray(val)) return val.length > 0;
  if (isPlainRecord(val)) {
    const keys = Object.keys(val).filter((k) => k !== "__typename");
    return keys.some((k) => hasMeaningfulValue(val[k]));
  }
  return false;
}

const MONGO_OBJECT_ID_RE = /^[a-f0-9]{24}$/i;

function parseOptionalFiniteInt(raw: unknown): number | null {
  if (raw === undefined || raw === null || typeof raw === "boolean") return null;
  if (typeof raw === "string" && raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isInteger(n) ? n : null;
}

function detectOneBasedSlotIndexArray(slots: Record<string, unknown>[]): boolean {
  const indices = slots
    .map((s) => parseOptionalFiniteInt(s.index ?? s.slotIndex))
    .filter((n): n is number => n !== null);
  if (indices.length === 0) return false;
  if (indices.includes(0)) return false;
  const maxIdx = Math.max(...indices);
  const minIdx = Math.min(...indices);
  if (maxIdx === 14) return true;
  if (minIdx === 1 && maxIdx === slots.length) return true;
  return false;
}

function extractRequestedSummaryAndSlotId(
  item: Record<string, unknown>
): {
  summary?: string;
  slotId?: string;
  slotIndex?: number;
  sessionNumber?: number;
  classId?: string;
} {
  const vars = isPlainRecord(item.variables) ? item.variables : null;
  if (!vars) return {};
  const payload = isPlainRecord(vars.payload) ? vars.payload : null;
  const input = isPlainRecord(vars.input) ? vars.input : null;
  const dataObj = isPlainRecord(vars.data) ? vars.data : null;
  const slotComment = isPlainRecord(vars.slotComment) ? vars.slotComment : null;

  let summary: string | undefined;
  for (const c of [
    vars.summary,
    payload?.summary,
    input?.summary,
    dataObj?.summary,
    slotComment?.summary,
  ]) {
    if (typeof c === "string") {
      summary = c;
      break;
    }
  }

  let slotId: string | undefined;
  for (const c of [
    vars.slotId,
    payload?.slotId,
    input?.slotId,
    dataObj?.slotId,
    slotComment?.slotId,
  ]) {
    if (typeof c === "string" && c.trim()) {
      slotId = c.trim();
      break;
    }
  }

  let slotIndex: number | undefined;
  for (const c of [
    vars.slotIndex,
    payload?.slotIndex,
    input?.slotIndex,
    dataObj?.slotIndex,
    slotComment?.slotIndex,
  ]) {
    const parsed = parseOptionalFiniteInt(c);
    if (parsed !== null && parsed >= 0) {
      slotIndex = parsed;
      break;
    }
  }

  let sessionNumber: number | undefined;
  for (const c of [
    vars.sessionNumber,
    payload?.sessionNumber,
    input?.sessionNumber,
    dataObj?.sessionNumber,
    slotComment?.sessionNumber,
  ]) {
    const parsed = parseOptionalFiniteInt(c);
    if (parsed !== null && parsed >= 1) {
      sessionNumber = parsed;
      break;
    }
  }

  let classId: string | undefined;
  for (const c of [
    vars.classId,
    payload?.classId,
    input?.classId,
    dataObj?.classId,
    slotComment?.classId,
  ]) {
    if (typeof c === "string" && c.trim()) {
      classId = c.trim();
      break;
    }
  }

  return { summary, slotId, slotIndex, sessionNumber, classId };
}

interface Slot14SummaryMutationValidationResult {
  summaryTextConfirmedInResponse: boolean;
  responseClassId?: string;
  unverifiedClassId?: string;
}

function validateSlot14ClassSummaryMutationResponse(params: {
  resJson: unknown;
  expectedPlain: string;
  expectedSlotId?: string;
  expectedSlotIndex?: number;
  expectedRequestClassId?: string;
  classId: string;
}): Slot14SummaryMutationValidationResult {
  const {
    resJson,
    expectedPlain,
    expectedSlotId,
    expectedSlotIndex,
    expectedRequestClassId,
    classId,
  } = params;
  if (!isPlainRecord(resJson)) {
    throw new Error(
      `Phản hồi mạng GraphQL UpdateSlotComment lớp ${classId} không phải đối tượng JSON hợp lệ.`
    );
  }
  if (Array.isArray(resJson.errors) && resJson.errors.length > 0) {
    const firstErr = isPlainRecord(resJson.errors[0]) ? resJson.errors[0] : null;
    throw new Error(
      `GraphQL trả về lỗi khi lưu ô Summary Buổi 14: ${String(
        firstErr?.message || "GraphQL Error"
      )}`
    );
  }
  if (!isPlainRecord(resJson.data)) {
    throw new Error(
      `Phản hồi GraphQL UpdateSlotComment lớp ${classId} thiếu trường data hợp lệ.`
    );
  }

  const dataObj = resJson.data;
  const pickMutationResult = (
    container: Record<string, unknown>
  ): { found: boolean; key: string; value: unknown } => {
    const nonMetaKeys = Object.keys(container).filter((k) => k !== "__typename");
    const explicitKey = nonMetaKeys.find((k) => SLOT_SUMMARY_MUTATION_KEY_RE.test(k));
    if (explicitKey) {
      return { found: true, key: explicitKey, value: container[explicitKey] };
    }
    for (const wrapperKey of ["classes", "class", "slot", "slots"]) {
      const nested = container[wrapperKey];
      if (isPlainRecord(nested)) {
        const nestedKeys = Object.keys(nested).filter((k) => k !== "__typename");
        const nestedExplicit = nestedKeys.find((k) => SLOT_SUMMARY_MUTATION_KEY_RE.test(k));
        if (nestedExplicit) {
          return {
            found: true,
            key: `${wrapperKey}.${nestedExplicit}`,
            value: nested[nestedExplicit],
          };
        }
      }
    }
    if (nonMetaKeys.length > 0) {
      const firstKey = nonMetaKeys[0];
      return { found: true, key: firstKey, value: container[firstKey] };
    }
    return { found: false, key: "", value: undefined };
  };

  const picked = pickMutationResult(dataObj);
  if (!picked.found) {
    throw new Error(
      `Phản hồi GraphQL UpdateSlotComment lớp ${classId} có data rỗng, không xác nhận lưu Summary.`
    );
  }

  const mutationVal = picked.value;
  if (!isPlainRecord(mutationVal)) {
    throw new Error(
      `Phản hồi GraphQL ${picked.key} lớp ${classId} trả về giá trị rỗng/không hợp lệ (${String(
        mutationVal
      )}), chưa xác nhận lưu Summary.`
    );
  }

  const nonMetaKeys = Object.keys(mutationVal).filter((k) => k !== "__typename");
  if (nonMetaKeys.length === 0 || !hasMeaningfulValue(mutationVal)) {
    throw new Error(
      `Phản hồi GraphQL ${picked.key} lớp ${classId} là đối tượng rỗng ({}), chưa xác nhận lưu Summary.`
    );
  }

  if (mutationVal.ok === false || mutationVal.success === false) {
    throw new Error(
      `Phản hồi GraphQL ${picked.key} lớp ${classId} báo thất bại (ok/success = false).`
    );
  }
  if (
    (Array.isArray(mutationVal.errors) && mutationVal.errors.length > 0) ||
    (Array.isArray(mutationVal.userErrors) && mutationVal.userErrors.length > 0)
  ) {
    throw new Error(
      `Phản hồi GraphQL ${picked.key} lớp ${classId} chứa lỗi thực thi (errors/userErrors).`
    );
  }

  const expectedClassCode = String(classId || "").trim().toUpperCase();
  const expectedReqCid = String(expectedRequestClassId || "").trim();
  const expectedReqCidUpper = expectedReqCid.toUpperCase();
  let unverifiedClassId: string | undefined;
  let responseClassId: string | undefined;

  const assertClassIdentityMatches = (
    obj: Record<string, unknown>,
    sourceLabel: string,
    opts: { checkGenericNameAndCode?: boolean; checkContainerId?: boolean } = {}
  ): void => {
    let confirmedByClassCode = false;
    const checkCodeField = (field: string): void => {
      const raw = obj[field];
      if (raw === undefined || raw === null) return;
      const clean = String(raw).trim();
      if (!clean) return;
      if (clean.toUpperCase() !== expectedClassCode) {
        throw new Error(
          `Phản hồi GraphQL ${picked.key} (${sourceLabel}.${field}="${clean}") không khớp mã lớp đích "${expectedClassCode}".`
        );
      }
      confirmedByClassCode = true;
    };
    checkCodeField("classCode");
    checkCodeField("className");
    if (opts.checkGenericNameAndCode) {
      checkCodeField("code");
      checkCodeField("name");
    }

    if (obj.classId !== undefined && obj.classId !== null) {
      const rawCid = String(obj.classId).trim();
      if (rawCid) {
        const rawCidUpper = rawCid.toUpperCase();
        if (expectedReqCid) {
          if (rawCidUpper !== expectedReqCidUpper && rawCidUpper !== expectedClassCode) {
            throw new Error(
              `Phản hồi GraphQL ${picked.key} (${sourceLabel}.classId="${rawCid}") không khớp lớp đích "${expectedReqCid}" / "${expectedClassCode}".`
            );
          }
        } else if (rawCidUpper !== expectedClassCode) {
          if (MONGO_OBJECT_ID_RE.test(rawCid)) {
            unverifiedClassId = rawCid;
          } else {
            throw new Error(
              `Phản hồi GraphQL ${picked.key} (${sourceLabel}.classId="${rawCid}") không khớp lớp đích "${expectedClassCode}".`
            );
          }
        }
        if (!responseClassId) responseClassId = rawCid;
      }
    }

    if (opts.checkContainerId) {
      for (const idField of ["_id", "id"]) {
        const rawId = obj[idField];
        if (rawId === undefined || rawId === null) continue;
        const cleanId = String(rawId).trim();
        if (!cleanId) continue;
        if (expectedReqCid) {
          if (
            cleanId.toUpperCase() !== expectedReqCidUpper &&
            cleanId.toUpperCase() !== expectedClassCode
          ) {
            throw new Error(
              `Phản hồi GraphQL ${picked.key} (${sourceLabel}.${idField}="${cleanId}") không khớp mã lớp đích "${expectedReqCid}".`
            );
          }
        } else if (MONGO_OBJECT_ID_RE.test(cleanId) && !confirmedByClassCode) {
          if (!unverifiedClassId) {
            unverifiedClassId = cleanId;
          } else if (unverifiedClassId.toUpperCase() !== cleanId.toUpperCase()) {
            throw new Error(
              `Phản hồi GraphQL ${picked.key} (${sourceLabel}.${idField}="${cleanId}") xung đột với ID lớp "${unverifiedClassId}".`
            );
          }
        }
        if (!responseClassId) responseClassId = cleanId;
      }
    }
  };

  const assertSlotMetadataMatchesTarget = (
    slotObj: Record<string, unknown>,
    sourceLabel: string,
    opts: { isOneBased?: boolean; allowContainerId?: boolean } = {}
  ): void => {
    assertClassIdentityMatches(slotObj, sourceLabel);

    const idFields = opts.allowContainerId ? ["slotId"] : ["_id", "id", "slotId"];
    if (expectedSlotId) {
      for (const idField of idFields) {
        const rawId = slotObj[idField];
        if (rawId === undefined || rawId === null) continue;
        const cleanId = String(rawId).trim();
        if (!cleanId) continue;
        if (cleanId !== expectedSlotId) {
          throw new Error(
            `Phản hồi GraphQL ${picked.key} (${sourceLabel}.${idField}="${cleanId}") không khớp mã buổi đích "${expectedSlotId}" của Buổi 14 lớp ${classId}.`
          );
        }
      }
    }

    for (const numField of ["sessionNumber", "slotNumber", "number", "order"]) {
      const rawVal = slotObj[numField];
      if (rawVal === undefined || rawVal === null || String(rawVal).trim() === "") continue;
      const parsed = Number(rawVal);
      if (!Number.isFinite(parsed) || parsed !== 14) {
        throw new Error(
          `Phản hồi GraphQL ${picked.key} (${sourceLabel}.${numField}=${String(
            rawVal
          )}) không phải Buổi 14 của lớp ${classId}.`
        );
      }
    }

    for (const idxField of ["slotIndex", "index"]) {
      const rawIdx = slotObj[idxField];
      if (rawIdx === undefined || rawIdx === null || String(rawIdx).trim() === "") continue;
      const parsedIdx = parseOptionalFiniteInt(rawIdx);
      if (parsedIdx === null) {
        throw new Error(
          `Phản hồi GraphQL ${picked.key} (${sourceLabel}.${idxField}=${String(
            rawIdx
          )}) không hợp lệ cho Buổi 14 lớp ${classId}.`
        );
      }
      let allowedIndices: number[];
      if (opts.isOneBased === true) {
        allowedIndices = [14];
      } else if (opts.isOneBased === false) {
        allowedIndices = [expectedSlotIndex !== undefined ? expectedSlotIndex : 13];
      } else if (expectedSlotIndex !== undefined) {
        allowedIndices = expectedSlotIndex === 13 ? [13, 14] : [expectedSlotIndex];
      } else {
        allowedIndices = [13, 14];
      }
      if (!allowedIndices.includes(parsedIdx) || (parsedIdx !== 13 && parsedIdx !== 14)) {
        throw new Error(
          `Phản hồi GraphQL ${picked.key} (${sourceLabel}.${idxField}=${parsedIdx}) không khớp chỉ số Buổi 14 của lớp ${classId}.`
        );
      }
    }
  };

  const isClassContainer =
    "slots" in mutationVal ||
    "slot" in mutationVal ||
    "class" in mutationVal ||
    String(mutationVal.__typename || "").trim().toLowerCase() === "class";

  assertClassIdentityMatches(mutationVal, "result", {
    checkGenericNameAndCode:
      "slots" in mutationVal ||
      String(mutationVal.__typename || "").trim().toLowerCase() === "class",
    checkContainerId:
      "slots" in mutationVal ||
      String(mutationVal.__typename || "").trim().toLowerCase() === "class",
  });

  if (isPlainRecord(mutationVal.class)) {
    assertClassIdentityMatches(mutationVal.class, "class", {
      checkGenericNameAndCode: true,
      checkContainerId: true,
    });
  }

  // Always check slot metadata on top-level mutationVal (skip top-level id/_id when mutationVal is a class wrapper)
  assertSlotMetadataMatchesTarget(mutationVal, "result", {
    allowContainerId: isClassContainer,
  });

  let summaryTextConfirmedInResponse = false;

  const assertSummaryFieldMatches = (rawSummary: unknown, sourceLabel: string): void => {
    if (typeof rawSummary !== "string") {
      throw new Error(
        `Phản hồi GraphQL ${picked.key} (${sourceLabel}) lớp ${classId} trả về trường summary không phải chuỗi hợp lệ.`
      );
    }
    const returnedPlain = normalizePlainText(stripHtmlTagsToPlainText(rawSummary));
    if (!returnedPlain || returnedPlain !== expectedPlain) {
      throw new Error(
        `Đối chiếu phản hồi GraphQL ${picked.key} (${sourceLabel}) lớp ${classId} thất bại: nội dung summary máy chủ trả về không khớp với bản đã gửi.`
      );
    }
    summaryTextConfirmedInResponse = true;
  };

  if ("summary" in mutationVal) {
    assertSummaryFieldMatches(mutationVal.summary, "summary");
  }

  if ("slot" in mutationVal) {
    if (!isPlainRecord(mutationVal.slot)) {
      throw new Error(
        `Phản hồi GraphQL ${picked.key}.slot lớp ${classId} không hợp lệ.`
      );
    }
    assertSlotMetadataMatchesTarget(mutationVal.slot, "slot");
    if ("summary" in mutationVal.slot) {
      assertSummaryFieldMatches(mutationVal.slot.summary, "slot.summary");
    }
  }

  if ("slots" in mutationVal) {
    if (!Array.isArray(mutationVal.slots) || mutationVal.slots.length === 0) {
      throw new Error(
        `Phản hồi GraphQL ${picked.key}.slots lớp ${classId} rỗng hoặc không hợp lệ.`
      );
    }
    const slotRecords = mutationVal.slots.filter(isPlainRecord);
    if (slotRecords.length === 0) {
      throw new Error(
        `Phản hồi GraphQL ${picked.key}.slots lớp ${classId} không chứa phần tử buổi hợp lệ.`
      );
    }
    const isOneBased = detectOneBasedSlotIndexArray(slotRecords);
    const targetIdx =
      expectedSlotIndex !== undefined
        ? isOneBased && expectedSlotIndex === 13
          ? 14
          : expectedSlotIndex
        : isOneBased
        ? 14
        : 13;

    const byMeta = slotRecords.filter((s) => {
      const hasSession14 =
        parseOptionalFiniteInt(s.sessionNumber) === 14 ||
        parseOptionalFiniteInt(s.slotNumber) === 14 ||
        parseOptionalFiniteInt(s.number) === 14 ||
        parseOptionalFiniteInt(s.order) === 14;
      const hasTargetIdx =
        parseOptionalFiniteInt(s.slotIndex) === targetIdx ||
        parseOptionalFiniteInt(s.index) === targetIdx;
      return hasSession14 || hasTargetIdx;
    });
    if (byMeta.length > 1) {
      throw new Error(
        `Phản hồi GraphQL ${picked.key}.slots lớp ${classId} có nhiều hơn 1 bản ghi trùng Buổi 14.`
      );
    }

    let matchedSlots: Record<string, unknown>[] = [];
    if (expectedSlotId) {
      matchedSlots = slotRecords.filter(
        (s) => String(s._id || s.id || s.slotId || "").trim() === expectedSlotId
      );
      if (matchedSlots.length !== 1) {
        throw new Error(
          `Phản hồi GraphQL ${picked.key}.slots lớp ${classId} không tìm thấy duy nhất buổi đích (${expectedSlotId}).`
        );
      }
      if (byMeta.length === 1 && byMeta[0] !== matchedSlots[0]) {
        throw new Error(
          `Phản hồi GraphQL ${picked.key}.slots lớp ${classId} có mã buổi đích (${expectedSlotId}) không trùng với Buổi 14 duy nhất.`
        );
      }
    } else {
      if (byMeta.length === 1) {
        matchedSlots = byMeta;
      } else if (mutationVal.slots.length > 13 && isPlainRecord(mutationVal.slots[13])) {
        matchedSlots = [mutationVal.slots[13] as Record<string, unknown>];
      }
      // [P1.2 · L06] NEVER fall back to mutationVal.slots[0] when slots.length === 1
      // without an explicit Slot 14 identifier (blocks singleWrong / wrong-slot singletons).
      if (matchedSlots.length !== 1) {
        throw new Error(
          `Phản hồi GraphQL ${picked.key}.slots lớp ${classId} không chứa bản ghi Buổi 14 hợp lệ.`
        );
      }
    }

    assertSlotMetadataMatchesTarget(matchedSlots[0], "slots[14]", { isOneBased });

    if ("summary" in matchedSlots[0]) {
      assertSummaryFieldMatches(matchedSlots[0].summary, "slots[14].summary");
    }
  }

  if (unverifiedClassId) {
    // Opaque 24-hex classId in response could not be verified without expectedRequestClassId;
    // require fresh LMS server readback to prove class identity + persisted Slot 14 summary.
    summaryTextConfirmedInResponse = false;
  }

  return {
    summaryTextConfirmedInResponse,
    responseClassId,
    unverifiedClassId,
  };
}

const SLOT14_SUMMARY_READBACK_QUERY = `
  query GetClassById($id: ID!) {
    classesById(id: $id) {
      id
      name
      slots {
        _id
        index
        summary
      }
    }
  }
`;

function verifySlot14SummaryFromFreshClassDoc(params: {
  clsDoc: Record<string, unknown>;
  classId: string;
  expectedPlain: string;
  expectedSlotId?: string;
  expectedSlotIndex?: number;
  expectedRequestClassId?: string;
  unverifiedClassId?: string;
}): void {
  const {
    clsDoc,
    classId,
    expectedPlain,
    expectedSlotId,
    expectedSlotIndex,
    expectedRequestClassId,
    unverifiedClassId,
  } = params;

  const expectedClassCode = String(classId || "").trim().toUpperCase();
  const docClassCode = String(
    clsDoc.name || clsDoc.code || clsDoc.classCode || clsDoc.className || ""
  )
    .trim()
    .toUpperCase();
  const docClassId = String(clsDoc.id || clsDoc._id || "").trim();

  if (docClassCode && docClassCode !== expectedClassCode) {
    throw new Error(
      `[Read-after-Write] Đọc lại lớp từ LMS trả về sai mã lớp ("${docClassCode}" !== "${expectedClassCode}").`
    );
  }
  if (expectedRequestClassId && docClassId) {
    const reqCidUpper = expectedRequestClassId.trim().toUpperCase();
    if (
      docClassId.toUpperCase() !== reqCidUpper &&
      docClassId.toUpperCase() !== expectedClassCode
    ) {
      throw new Error(
        `[Read-after-Write] Đọc lại lớp từ LMS trả về sai ID lớp ("${docClassId}" !== "${expectedRequestClassId}").`
      );
    }
  }
  if (unverifiedClassId && docClassId) {
    if (docClassId.toUpperCase() !== unverifiedClassId.trim().toUpperCase()) {
      throw new Error(
        `[Read-after-Write] Đọc lại lớp từ LMS trả về ID lớp "${docClassId}" không khớp classId "${unverifiedClassId}" trong phản hồi lưu.`
      );
    }
  }
  const classIdentityConfirmed =
    docClassCode === expectedClassCode ||
    Boolean(
      expectedRequestClassId &&
        docClassId &&
        docClassId.toUpperCase() === expectedRequestClassId.trim().toUpperCase()
    );
  if (!classIdentityConfirmed) {
    throw new Error(
      `[Read-after-Write] Dữ liệu đọc lại từ LMS không xác nhận được đúng lớp đích "${expectedClassCode}".`
    );
  }

  const rawSlots = Array.isArray(clsDoc.slots) ? clsDoc.slots : [];
  const slotRecords = rawSlots.filter(isPlainRecord);
  if (slotRecords.length === 0) {
    throw new Error(
      `[Read-after-Write] Dữ liệu đọc lại từ LMS cho lớp ${classId} không chứa danh sách slots hợp lệ.`
    );
  }

  const isOneBased = detectOneBasedSlotIndexArray(slotRecords);
  const targetIdx =
    expectedSlotIndex !== undefined
      ? isOneBased && expectedSlotIndex === 13
        ? 14
        : expectedSlotIndex
      : isOneBased
      ? 14
      : 13;

  const isSlot14Meta = (s: Record<string, unknown>): boolean =>
    parseOptionalFiniteInt(s.sessionNumber) === 14 ||
    parseOptionalFiniteInt(s.slotNumber) === 14 ||
    parseOptionalFiniteInt(s.number) === 14 ||
    parseOptionalFiniteInt(s.order) === 14 ||
    parseOptionalFiniteInt(s.slotIndex) === targetIdx ||
    parseOptionalFiniteInt(s.index) === targetIdx;

  const metaMatchedSlots = slotRecords.filter(isSlot14Meta);
  if (metaMatchedSlots.length > 1) {
    throw new Error(
      `[Read-after-Write] Dữ liệu đọc lại từ LMS lớp ${classId} có ${metaMatchedSlots.length} bản ghi trùng Buổi 14 (không duy nhất).`
    );
  }

  let targetSlot: Record<string, unknown> | null = null;
  if (expectedSlotId) {
    const byId = slotRecords.filter(
      (s) => String(s._id || s.id || s.slotId || "").trim() === expectedSlotId
    );
    if (byId.length !== 1) {
      throw new Error(
        `[Read-after-Write] Dữ liệu đọc lại từ LMS lớp ${classId} không tìm thấy duy nhất mã buổi đích "${expectedSlotId}".`
      );
    }
    targetSlot = byId[0];
    if (
      metaMatchedSlots.length === 1 &&
      metaMatchedSlots[0] !== targetSlot
    ) {
      throw new Error(
        `[Read-after-Write] Mã buổi "${expectedSlotId}" không trùng với Buổi 14 duy nhất trên LMS lớp ${classId}.`
      );
    }
  } else if (metaMatchedSlots.length === 1) {
    targetSlot = metaMatchedSlots[0];
  } else {
    const hasAnyExplicitMeta = slotRecords.some(
      (s) =>
        parseOptionalFiniteInt(s.sessionNumber) !== null ||
        parseOptionalFiniteInt(s.slotNumber) !== null ||
        parseOptionalFiniteInt(s.number) !== null ||
        parseOptionalFiniteInt(s.order) !== null ||
        parseOptionalFiniteInt(s.slotIndex) !== null ||
        parseOptionalFiniteInt(s.index) !== null
    );
    if (!hasAnyExplicitMeta && rawSlots.length >= 14 && isPlainRecord(rawSlots[13])) {
      targetSlot = rawSlots[13] as Record<string, unknown>;
    }
  }

  if (!targetSlot) {
    throw new Error(
      `[Read-after-Write] Không xác định được duy nhất Buổi 14 khi đọc lại từ LMS lớp ${classId}.`
    );
  }

  for (const numField of ["sessionNumber", "slotNumber", "number", "order"]) {
    const rawVal = targetSlot[numField];
    if (rawVal === undefined || rawVal === null || String(rawVal).trim() === "") continue;
    const parsed = Number(rawVal);
    if (!Number.isFinite(parsed) || parsed !== 14) {
      throw new Error(
        `[Read-after-Write] Buổi đọc lại từ LMS lớp ${classId} có ${numField}=${String(
          rawVal
        )} (không phải Buổi 14).`
      );
    }
  }
  for (const idxField of ["slotIndex", "index"]) {
    const rawIdx = targetSlot[idxField];
    if (rawIdx === undefined || rawIdx === null || String(rawIdx).trim() === "") continue;
    const parsedIdx = parseOptionalFiniteInt(rawIdx);
    if (parsedIdx !== targetIdx || (parsedIdx !== 13 && parsedIdx !== 14)) {
      throw new Error(
        `[Read-after-Write] Buổi đọc lại từ LMS lớp ${classId} có ${idxField}=${String(
          rawIdx
        )} không khớp chỉ số Buổi 14 (${targetIdx}).`
      );
    }
  }

  if (typeof targetSlot.summary !== "string") {
    throw new Error(
      `[Read-after-Write] Buổi 14 đọc lại từ LMS lớp ${classId} không chứa trường summary hợp lệ.`
    );
  }
  const actualPlain = normalizePlainText(stripHtmlTagsToPlainText(targetSlot.summary));
  if (!actualPlain || actualPlain !== expectedPlain) {
    throw new Error(
      `[Read-after-Write] Nội dung Summary Buổi 14 đọc lại từ LMS lớp ${classId} không khớp với bản đã gửi.`
    );
  }
}

function canSafelyUseLmsHttpClientReadback(saveResUrl: string): boolean {
  const hasTestTransport = Boolean(
    (globalThis as unknown as { __mindxLmsHttpTransportForTest?: unknown })
      .__mindxLmsHttpTransportForTest
  );
  if (hasTestTransport) return true;
  if (!saveResUrl || /\.invalid(?:\/|:|$)/i.test(saveResUrl)) return false;
  try {
    const tokenPath = resolveLmsTokenFilePath("TEACHER");
    if (!tokenPath || !fs.existsSync(tokenPath)) return false;
    const raw = JSON.parse(fs.readFileSync(tokenPath, "utf8"));
    const idToken = String(raw?.idToken || "").trim();
    const expMs = Number(raw?.expiresAtMs || 0);
    return Boolean(idToken && Number.isFinite(expMs) && Date.now() < expMs - 5 * 60 * 1000);
  } catch {
    return false;
  }
}

async function readBackAndVerifySlot14SummaryFromLms(params: {
  page: Page;
  saveRes: any;
  classId: string;
  expectedPlain: string;
  expectedSlotId?: string;
  expectedSlotIndex?: number;
  expectedRequestClassId?: string;
  responseClassId?: string;
  unverifiedClassId?: string;
  isLiveLms: boolean;
}): Promise<void> {
  const {
    page,
    saveRes,
    classId,
    expectedPlain,
    expectedSlotId,
    expectedSlotIndex,
    expectedRequestClassId,
    responseClassId,
    unverifiedClassId,
    isLiveLms,
  } = params;

  const saveResUrl =
    saveRes && typeof saveRes.url === "function" ? String(saveRes.url() || "").trim() : "";
  const reqObj = saveRes && typeof saveRes.request === "function" ? saveRes.request() : null;
  const reqHeaders: Record<string, string> =
    reqObj && typeof reqObj.headers === "function" ? reqObj.headers() || {} : {};
  const authHeader = String(reqHeaders.authorization || reqHeaders.Authorization || "").trim();

  const pageUrl =
    typeof (page as any)?.url === "function" ? String((page as any).url() || "") : "";
  const urlClassMatch = pageUrl.match(/\/classes?\/([a-f0-9]{24})\b/i);
  const urlLmsClassId = urlClassMatch ? urlClassMatch[1] : "";

  const candidateReadbackId =
    expectedRequestClassId || unverifiedClassId || responseClassId || urlLmsClassId || classId;

  let readbackFailureReason = "không có kênh đọc lại GetClassById khả dụng";

  // Path 1: In-page GraphQL GetClassById against the exact mutation endpoint (uses live browser session & Playwright routes)
  if (
    isLiveLms &&
    saveResUrl &&
    /^https?:\/\//i.test(saveResUrl) &&
    !/\.invalid(?:\/|:|$)/i.test(saveResUrl) &&
    typeof (page as any)?.evaluate === "function"
  ) {
    let fetchedDoc: Record<string, unknown> | null = null;
    try {
      const evalRes = await (page as any).evaluate(
        async (args: {
          endpoint: string;
          query: string;
          id: string;
          authHeader: string;
        }) => {
          if (typeof fetch !== "function") return { ok: false, reason: "no-fetch" };
          const controller =
            typeof AbortController === "function" ? new AbortController() : null;
          const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
          try {
            const headers: Record<string, string> = {
              "content-type": "application/json",
            };
            if (args.authHeader) {
              headers.authorization = args.authHeader;
            }
            const resp = await fetch(args.endpoint, {
              method: "POST",
              headers,
              body: JSON.stringify({
                operationName: "GetClassById",
                variables: { id: args.id },
                query: args.query,
              }),
              ...(controller ? { signal: controller.signal } : {}),
            });
            const json = await resp.json().catch(() => null);
            return { ok: resp.ok, status: resp.status, json };
          } catch (err: any) {
            return { ok: false, reason: String(err?.message || err || "fetch-error") };
          } finally {
            if (timer) clearTimeout(timer);
          }
        },
        {
          endpoint: saveResUrl,
          query: SLOT14_SUMMARY_READBACK_QUERY,
          id: candidateReadbackId,
          authHeader,
        }
      );

      if (
        isPlainRecord(evalRes) &&
        evalRes.ok === true &&
        isPlainRecord(evalRes.json) &&
        !(Array.isArray(evalRes.json.errors) && evalRes.json.errors.length > 0) &&
        isPlainRecord(evalRes.json.data)
      ) {
        const d = evalRes.json.data;
        const candidateDoc = d.classesById ?? d.class ?? d.getClassById ?? null;
        if (isPlainRecord(candidateDoc)) {
          fetchedDoc = candidateDoc;
        }
      } else if (isPlainRecord(evalRes) && evalRes.reason) {
        readbackFailureReason = `in-page GetClassById: ${String(evalRes.reason)}`;
      } else if (isPlainRecord(evalRes) && evalRes.status !== undefined) {
        readbackFailureReason = `in-page GetClassById HTTP ${String(evalRes.status)}`;
      }
    } catch (err) {
      readbackFailureReason =
        err instanceof Error ? err.message : String(err || "in-page readback error");
    }

    if (fetchedDoc) {
      verifySlot14SummaryFromFreshClassDoc({
        clsDoc: fetchedDoc,
        classId,
        expectedPlain,
        expectedSlotId,
        expectedSlotIndex,
        expectedRequestClassId,
        unverifiedClassId,
      });
      return;
    }
  }

  // Path 2: Safe non-interactive lmsHttpClient readback (ONLY when test transport or valid cached LMS token exists)
  if (isLiveLms && canSafelyUseLmsHttpClientReadback(saveResUrl)) {
    let fetchedDoc: Record<string, unknown> | null = null;
    try {
      let lmsClassIdToFetch =
        (expectedRequestClassId && MONGO_OBJECT_ID_RE.test(expectedRequestClassId)
          ? expectedRequestClassId
          : "") ||
        (unverifiedClassId && MONGO_OBJECT_ID_RE.test(unverifiedClassId)
          ? unverifiedClassId
          : "") ||
        (responseClassId && MONGO_OBJECT_ID_RE.test(responseClassId) ? responseClassId : "") ||
        urlLmsClassId;

      if (!lmsClassIdToFetch) {
        const foundCls = await lmsHttpClient.findClassByCode("TEACHER", classId);
        lmsClassIdToFetch = String(foundCls?.id || foundCls?._id || "").trim();
      }
      if (lmsClassIdToFetch) {
        const { clsPayload, error } = await lmsHttpClient.getClassById(
          "TEACHER",
          lmsClassIdToFetch,
          { timeoutMs: 8000 }
        );
        if (isPlainRecord(clsPayload)) {
          fetchedDoc = clsPayload;
        } else if (error) {
          readbackFailureReason = error;
        }
      } else {
        readbackFailureReason = `không tìm thấy mã lớp LMS của ${classId} để đọc lại`;
      }
    } catch (err) {
      readbackFailureReason =
        err instanceof Error ? err.message : String(err || "lmsHttpClient readback error");
    }

    if (fetchedDoc) {
      verifySlot14SummaryFromFreshClassDoc({
        clsDoc: fetchedDoc,
        classId,
        expectedPlain,
        expectedSlotId,
        expectedSlotIndex,
        expectedRequestClassId,
        unverifiedClassId,
      });
      return;
    }
  }

  throw new Error(
    `[Read-after-Write] Phản hồi lưu Summary Buổi 14 lớp ${classId} chưa kèm nội dung summary xác nhận từ máy chủ và không thể đọc lại từ LMS để xác minh (${readbackFailureReason}).`
  );
}

function verifyServerEvaluationPayload(
  payloadObj: Record<string, unknown>,
  record: {
    learnedFromMindx: string;
    suggestionsFromMindx: string;
    futureDirection: string;
    awardRanking?: string;
  },
  compScores: SpckSession14CompetencyScores,
  demoValuesInDomOrder: number[],
  classId: string,
  studentId: string
): boolean {
  if (
    payloadObj.studentId !== undefined &&
    String(payloadObj.studentId).trim() !== studentId
  ) {
    throw new Error("Đối tượng kết quả GraphQL trả về sai studentId.");
  }
  if (
    payloadObj.classId !== undefined &&
    String(payloadObj.classId).trim().toUpperCase() !== classId.toUpperCase()
  ) {
    throw new Error("Đối tượng kết quả GraphQL trả về sai classId.");
  }
  if (payloadObj.slotNumber !== undefined && Number(payloadObj.slotNumber) !== 14) {
    throw new Error("Đối tượng kết quả GraphQL trả về sai slotNumber.");
  }

  // 1. Check 3 letter parts (learnedFromMindx, suggestionsFromMindx, futureDirection or texts[0..2])
  const letterObj =
    payloadObj.letter && typeof payloadObj.letter === "object" && !Array.isArray(payloadObj.letter)
      ? (payloadObj.letter as Record<string, unknown>)
      : payloadObj;
  const textsArr =
    Array.isArray(payloadObj.texts) &&
    payloadObj.texts.length >= 3 &&
    payloadObj.texts.length <= 4
      ? (payloadObj.texts as unknown[])
      : null;

  const srvLearned =
    typeof letterObj.learnedFromMindx === "string"
      ? letterObj.learnedFromMindx
      : textsArr && typeof textsArr[0] === "string"
      ? textsArr[0]
      : undefined;
  const srvSuggestions =
    typeof letterObj.suggestionsFromMindx === "string"
      ? letterObj.suggestionsFromMindx
      : textsArr && typeof textsArr[1] === "string"
      ? textsArr[1]
      : undefined;
  const srvFuture =
    typeof letterObj.futureDirection === "string"
      ? letterObj.futureDirection
      : textsArr && typeof textsArr[2] === "string"
      ? textsArr[2]
      : undefined;

  if (
    typeof srvLearned === "string" &&
    normalizePlainText(srvLearned) !== normalizePlainText(record.learnedFromMindx)
  ) {
    throw new Error("Nội dung learnedFromMindx từ máy chủ trả về không khớp với bản đã duyệt.");
  }
  if (
    typeof srvSuggestions === "string" &&
    normalizePlainText(srvSuggestions) !== normalizePlainText(record.suggestionsFromMindx)
  ) {
    throw new Error("Nội dung suggestionsFromMindx từ máy chủ trả về không khớp với bản đã duyệt.");
  }
  if (
    typeof srvFuture === "string" &&
    normalizePlainText(srvFuture) !== normalizePlainText(record.futureDirection)
  ) {
    throw new Error("Nội dung futureDirection từ máy chủ trả về không khớp với bản đã duyệt.");
  }

  const isRobotics = isRoboticsClassCode(classId);
  const expectedAward = normalizePlainText(record.awardRanking || "");
  const srvAward =
    typeof letterObj.awardRanking === "string"
      ? letterObj.awardRanking
      : typeof payloadObj.awardRanking === "string"
      ? payloadObj.awardRanking
      : textsArr && typeof textsArr[3] === "string"
      ? textsArr[3]
      : undefined;

  if (typeof srvAward === "string" && normalizePlainText(srvAward) !== expectedAward) {
    throw new Error(
      "Nội dung Xếp hạng giải của học viên (awardRanking) từ máy chủ trả về không khớp với bản đã duyệt."
    );
  }
  const hasAwardWhenRequired =
    (!isRobotics && !expectedAward) || typeof srvAward === "string";

  const hasAllThreeLetters =
    typeof srvLearned === "string" &&
    typeof srvSuggestions === "string" &&
    typeof srvFuture === "string" &&
    hasAwardWhenRequired;

  // 2. Check 9 [ĐNL] competency ratings
  const compContainer =
    payloadObj.competencyScores &&
    typeof payloadObj.competencyScores === "object" &&
    !Array.isArray(payloadObj.competencyScores)
      ? (payloadObj.competencyScores as Record<string, unknown>)
      : payloadObj;
  const ratingsArr = Array.isArray(payloadObj.ratings)
    ? (payloadObj.ratings as unknown[])
    : Array.isArray(payloadObj.competencies)
    ? (payloadObj.competencies as unknown[])
    : null;

  const isLego = isLegoRoboticsClassCode(classId);
  const expectedCompKeys = isLego
    ? LEGO_COMPETENCY_AREA_SPECS.map((s) => s.key)
    : [...SESSION14_COMPETENCY_KEYS];
  let matchedCompetencyCount = 0;
  for (let groupIdx = 0; groupIdx < expectedCompKeys.length; groupIdx++) {
    const key = expectedCompKeys[groupIdx];
    const expectedRating = Math.min(5, Math.max(1, Math.round(Number(compScores[key]) || 4)));
    const rawVal =
      compContainer[key] !== undefined
        ? compContainer[key]
        : ratingsArr && groupIdx < ratingsArr.length
        ? ratingsArr[groupIdx]
        : undefined;
    if (
      rawVal !== undefined &&
      rawVal !== null &&
      typeof rawVal !== "boolean" &&
      String(rawVal).trim() !== ""
    ) {
      const actualRating = Number(rawVal);
      if (
        !Number.isFinite(actualRating) ||
        !Number.isInteger(actualRating) ||
        actualRating < 1 ||
        actualRating > 5 ||
        actualRating !== expectedRating
      ) {
        throw new Error(
          `Điểm Năng lực [ĐNL] mục #${groupIdx + 1} (${key}) từ máy chủ trả về (${rawVal}) không phải số nguyên hợp lệ (1..5) hoặc không khớp với bản đã duyệt (${expectedRating}).`
        );
      }
      matchedCompetencyCount++;
    }
  }
  const hasAllNineCompetencies = matchedCompetencyCount === expectedCompKeys.length;

  // 3. Check 5 Demo Scores
  const demoKeys =
    isRobotics && !isLego
      ? (["algorithm", "creativity", "communication", "computerSkills", "problemSolving"] as const)
      : (["algorithm", "creativity", "communication", "problemSolving", "computerSkills"] as const);
  const classDemoLimits = getSession14DemoLimitsForClass(classId);
  const demoMaxByIndex = demoKeys.map((k) => classDemoLimits[k]);
  const demoContainer =
    payloadObj.demoScores &&
    typeof payloadObj.demoScores === "object" &&
    !Array.isArray(payloadObj.demoScores)
      ? (payloadObj.demoScores as Record<string, unknown>)
      : payloadObj;
  const numsArr = Array.isArray(payloadObj.nums)
    ? (payloadObj.nums as unknown[])
    : Array.isArray(payloadObj.demoValues)
    ? (payloadObj.demoValues as unknown[])
    : null;

  let matchedDemoCount = 0;
  for (let idx = 0; idx < demoKeys.length; idx++) {
    const dKey = demoKeys[idx];
    const expectedVal = Number(demoValuesInDomOrder[idx]);
    const rawVal =
      demoContainer[dKey] !== undefined
        ? demoContainer[dKey]
        : numsArr && idx < numsArr.length
        ? numsArr[idx]
        : undefined;
    if (
      rawVal !== undefined &&
      rawVal !== null &&
      typeof rawVal !== "boolean" &&
      String(rawVal).trim() !== ""
    ) {
      const actualVal = Number(rawVal);
      if (
        !Number.isFinite(actualVal) ||
        actualVal < 0 ||
        actualVal > demoMaxByIndex[idx] + 1e-6 ||
        Math.abs(actualVal - expectedVal) > 1e-6
      ) {
        throw new Error(
          `Điểm Demo ô #${idx + 1} (${dKey}) từ máy chủ trả về (${rawVal}) không hợp lệ hoặc không khớp với điểm đã duyệt (${expectedVal}).`
        );
      }
      matchedDemoCount++;
    }
  }
  const hasAllFiveDemoScores = matchedDemoCount === demoKeys.length;

  return hasAllThreeLetters && hasAllNineCompetencies && hasAllFiveDemoScores;
}

export class Session14EvalUploader {
  static async uploadApprovedEvaluations(
    options: UploadSession14EvalOptions
  ): Promise<UploadSession14EvalSummary> {
    const normalizedClassId = String(options.classId || "").trim().toUpperCase();
    const hasExplicitStudentIdsParam = options.studentIds !== undefined;
    const normalizedRequestedStudentIds = Array.isArray(options.studentIds)
      ? Array.from(
          new Set(options.studentIds.map((id) => String(id ?? "").trim()).filter(Boolean))
        )
      : [];
    // [P2-H05-S14-EVAL-EMPTY-IDS] NEVER widen an explicit empty/whitespace-only `studentIds` list
    // to upload all approved students or mutate Slot 14 Summary!
    if (hasExplicitStudentIdsParam && normalizedRequestedStudentIds.length === 0) {
      return {
        classId: normalizedClassId,
        totalRequested: 0,
        verifiedCount: 0,
        failedCount: 0,
        demotedCount: 0,
        skippedCount: 0,
        results: [],
      };
    }

    const sanitizedOptions: UploadSession14EvalOptions = {
      ...options,
      ...(hasExplicitStudentIdsParam ? { studentIds: normalizedRequestedStudentIds } : {}),
    };

    if (sanitizedOptions.customPage) {
      return this.runUploadInternal(sanitizedOptions);
    }

    return await taskQueue.enqueue({
      id: `UPLOAD_S14_EVAL_${sanitizedOptions.classId}_${Date.now()}`,
      jobType: "UPLOAD_SPCK",
      description: `Đẩy đánh giá tổng kết & Điểm Demo Buổi 14 lớp ${sanitizedOptions.classId}`,
      classId: sanitizedOptions.classId,
      sessionId: `${sanitizedOptions.classId}_SESS_14_EVAL`,
      execute: async () => {
        return await this.runUploadInternal(sanitizedOptions);
      },
    });
  }

  static async runUploadInternal(
    options: UploadSession14EvalOptions
  ): Promise<UploadSession14EvalSummary> {
    const normalizedClassId = String(options.classId || "").trim().toUpperCase();
    if (!normalizedClassId) {
      throw new Error("Thiếu mã lớp (classId) khi đẩy đánh giá Buổi 14.");
    }

    // [P2-H05-S14-EVAL-EMPTY-IDS] Distinguish omitted `studentIds` from explicit empty/whitespace-only
    // arrays: immediately return a 0-work summary with 0 LMS calls, 0 Summary edits, and 0 DB writes!
    const hasExplicitStudentIdsParam = options.studentIds !== undefined;
    const normalizedRequestedStudentIds = Array.isArray(options.studentIds)
      ? Array.from(
          new Set(options.studentIds.map((id) => String(id ?? "").trim()).filter(Boolean))
        )
      : [];
    if (hasExplicitStudentIdsParam && normalizedRequestedStudentIds.length === 0) {
      return {
        classId: normalizedClassId,
        totalRequested: 0,
        verifiedCount: 0,
        failedCount: 0,
        demotedCount: 0,
        skippedCount: 0,
        results: [],
      };
    }

    if (isLmsApiWriteEnabled(options)) {
      try {
        return await uploadSession14EvalViaApi({
          classId: normalizedClassId,
          ...(hasExplicitStudentIdsParam ? { studentIds: normalizedRequestedStudentIds } : {}),
          classSummaryHtml: options.classSummaryHtml,
          uploadClassSummary: options.uploadClassSummary,
          skipUnapproved: options.skipUnapproved,
        });
      } catch (apiErr) {
        if (!isRecoverableLmsApiWriteError(apiErr)) {
          throw apiErr;
        }
        jobLogRepo.add({
          jobId: `job_s14_eval_${Date.now()}`,
          jobType: "UPLOAD_SESSION14_EVAL",
          classId: normalizedClassId,
          sessionId: `${normalizedClassId}_SESS_14_EVAL`,
          level: "WARN",
          message: `[LMS API Write -> Fallback Playwright] ${redactSecrets(
            apiErr instanceof Error ? apiErr.message : String(apiErr)
          )}`,
        });
      }
    }

    const jobId = `job_s14_eval_${Date.now()}`;
    const roster = studentRepo.findByClass(normalizedClassId, false);
    const studentMap = new Map(roster.map((s) => [s.studentId, s]));

    const allEvalRows = session14EvalRepo.findByClass(normalizedClassId);
    const normalizedRequestedStudentIdSet = new Set(normalizedRequestedStudentIds);
    const targetRows = hasExplicitStudentIdsParam
      ? allEvalRows.filter((r) => normalizedRequestedStudentIdSet.has(r.studentId))
      : allEvalRows.filter((r) => {
          const stu = studentMap.get(r.studentId);
          return Number(stu?.isActive ?? 1) !== 0 && r.status === "APPROVED";
        });

    const isLiveLms = !options.customPage;
    const explicitSummaryHtml =
      typeof options.classSummaryHtml === "string" ? options.classSummaryHtml.trim() : "";
    const shouldUploadClassSummary = resolveSession14ClassSummaryUploadScope({
      uploadClassSummary: options.uploadClassSummary,
      explicitSummaryHtml,
      hasExplicitStudentIdsParam,
      targetRowsCount: targetRows.length,
      isLiveLms,
    });

    const summary: UploadSession14EvalSummary = {
      classId: normalizedClassId,
      totalRequested: targetRows.length,
      verifiedCount: 0,
      failedCount: 0,
      demotedCount: 0,
      skippedCount: 0,
      results: [],
    };

    if (targetRows.length === 0 && !shouldUploadClassSummary) {
      return summary;
    }

    // [L05 v3.9.40] Pre-resolve Class Summary & enforce stale-start Integrity Guard BEFORE
    // opening Playwright DOM or dispatching any mutation (0 events & 0 DB corruption on stale start).
    type SummaryUploadPlan =
      | { kind: "NONE" }
      | { kind: "SKIPPED" }
      | { kind: "STALE_ABORT"; errorMessage: string }
      | {
          kind: "UPLOAD";
          resolvedSummaryHtml: string;
          resolvedSummaryHash: string;
          summaryRecForPin: ReturnType<typeof session14ClassSummaryRepo.findOne>;
          pinnedSummaryVersion: number | undefined;
          summaryCasOpts: {
            expectedContentHash: string;
            expectedDraftVersion?: number;
          };
        };

    let summaryPlan: SummaryUploadPlan = { kind: "NONE" };
    if (shouldUploadClassSummary) {
      const initialSummaryRec = session14ClassSummaryRepo.findOne(normalizedClassId);
      let resolvedSummaryHtml = explicitSummaryHtml;
      let summaryRecForPin = initialSummaryRec;
      if (!resolvedSummaryHtml) {
        const effective = getEffectiveClassSession14Summary(normalizedClassId);
        if (
          options.uploadClassSummary === true ||
          effective.classSummary.status !== "VERIFIED"
        ) {
          resolvedSummaryHtml = String(effective.classSummary.summaryHtml || "").trim();
          summaryRecForPin = session14ClassSummaryRepo.findOne(normalizedClassId);
        }
      }

      if (!resolvedSummaryHtml) {
        summaryPlan = { kind: "SKIPPED" };
        summary.classSummaryVerified = false;
        summary.classSummaryStatus = "SKIPPED";
      } else {
        const resolvedSummaryHash = calculateSha256(resolvedSummaryHtml);
        const resolvedPlainNorm = normalizePlainText(
          stripHtmlTagsToPlainText(resolvedSummaryHtml)
        );
        let staleStartReason = "";

        if (summaryRecForPin) {
          const liveHtml = String(summaryRecForPin.summaryHtml || "").trim();
          const liveHash = liveHtml ? calculateSha256(liveHtml) : "";
          const storedHash = String(summaryRecForPin.contentHash || "").trim();
          const livePlainNorm = normalizePlainText(
            stripHtmlTagsToPlainText(liveHtml || String(summaryRecForPin.bodyText || ""))
          );
          if (
            (liveHash && liveHash !== resolvedSummaryHash) ||
            (storedHash && storedHash !== resolvedSummaryHash) ||
            (livePlainNorm && resolvedPlainNorm && livePlainNorm !== resolvedPlainNorm)
          ) {
            staleStartReason =
              "[Integrity Guard] Tổng kết lớp Buổi 14 đã bị thay đổi sang phiên bản mới hơn trước khi đẩy (Playwright). Đã dừng gửi để bảo vệ bản mới.";
          }
        }

        if (staleStartReason) {
          summaryPlan = { kind: "STALE_ABORT", errorMessage: staleStartReason };
          summary.classSummaryVerified = false;
          summary.classSummaryStatus = "FAILED";
          summary.classSummaryError = staleStartReason;
          jobLogRepo.add({
            jobId,
            jobType: "UPLOAD_SESSION14_EVAL",
            classId: normalizedClassId,
            sessionId: `${normalizedClassId}_SESS_14_EVAL`,
            level: "WARN",
            message: staleStartReason,
          });
        } else {
          const pinnedSummaryVersion = summaryRecForPin?.draftVersion;
          summaryPlan = {
            kind: "UPLOAD",
            resolvedSummaryHtml,
            resolvedSummaryHash,
            summaryRecForPin,
            pinnedSummaryVersion,
            summaryCasOpts: {
              expectedContentHash: resolvedSummaryHash,
              ...(pinnedSummaryVersion !== undefined
                ? { expectedDraftVersion: pinnedSummaryVersion }
                : {}),
            },
          };
        }
      }
    }

    if (targetRows.length === 0 && summaryPlan.kind !== "UPLOAD") {
      return summary;
    }

    const page = options.customPage || (await browserManager.getPage());
    const interceptor = createNetworkInterceptor(page);

    if (!options.skipNavigation && isLiveLms) {
      await authService.ensureAuthenticated("LMS");
      await LmsHelpers.openClassDrawer(page, normalizedClassId);
      await LmsHelpers.switchDrawerTab(page, SELECTORS.tabs.comments);
      await LmsHelpers.ensureCommentsSlotReady(page, normalizedClassId, 14, {
        reopenDrawerIfClosed: true,
        waitForTableMs: 8000,
      });
    }

    // Step A: Upload & Verify Slot 14 Top Class Summary (`Summary` card on #tab-10, keeping checkbox id="13" unchecked)
    if (summaryPlan.kind === "UPLOAD") {
      const {
        resolvedSummaryHtml,
        resolvedSummaryHash,
        summaryRecForPin,
        pinnedSummaryVersion,
        summaryCasOpts,
      } = summaryPlan;

      const assertSummaryStillPinned = (): void => {
        const liveSum = session14ClassSummaryRepo.findOne(normalizedClassId);
        if (summaryRecForPin) {
          if (!liveSum) {
            throw new Error(
              `[Integrity Guard] Bản nháp Tổng kết lớp Buổi 14 của lớp '${normalizedClassId}' không còn tồn tại trước khi ghi LMS (Playwright).`
            );
          }
          const liveHtml = String(liveSum.summaryHtml || "").trim();
          const liveHash = liveHtml ? calculateSha256(liveHtml) : "";
          const storedHash = String(liveSum.contentHash || "").trim();
          if (
            liveHash !== resolvedSummaryHash ||
            (storedHash && storedHash !== resolvedSummaryHash) ||
            (pinnedSummaryVersion !== undefined &&
              Number(liveSum.draftVersion ?? 1) !== Number(pinnedSummaryVersion))
          ) {
            throw new Error(
              `[Integrity Guard] Tổng kết lớp Buổi 14 đã bị thay đổi sang phiên bản mới hơn (v${
                liveSum.draftVersion ?? 1
              }) trước khi đẩy (Playwright). Đã dừng gửi để bảo vệ bản mới.`
            );
          }
        } else if (liveSum) {
          const liveHtml = String(liveSum.summaryHtml || "").trim();
          const liveHash = liveHtml ? calculateSha256(liveHtml) : "";
          if (liveHash && liveHash !== resolvedSummaryHash) {
            throw new Error(
              `[Integrity Guard] Tổng kết lớp Buổi 14 vừa có bản nháp mới khác nội dung trước khi ghi LMS (Playwright). Đã dừng gửi để bảo vệ bản mới.`
            );
          }
        }
      };

      try {
        assertSummaryStillPinned();
        await this.uploadAndVerifySlot14ClassSummary({
          page,
          interceptor,
          classId: normalizedClassId,
          summaryHtml: resolvedSummaryHtml,
          skipNavigation: Boolean(options.skipNavigation),
          isLiveLms,
          assertStillPinned: assertSummaryStillPinned,
        });
        session14ClassSummaryRepo.markVerified(
          normalizedClassId,
          resolvedSummaryHtml,
          summaryCasOpts
        );
        summary.classSummaryVerified = true;
        summary.classSummaryStatus = "VERIFIED";

        jobLogRepo.add({
          jobId,
          jobType: "UPLOAD_SESSION14_EVAL",
          classId: normalizedClassId,
          sessionId: `${normalizedClassId}_SESS_14_EVAL`,
          level: "SUCCESS",
          message: `Đã điền & xác minh (Read-after-Write) ô Summary đầu trang Buổi 14 lớp ${normalizedClassId} (checkbox #14 giữ không tích).`,
        });
      } catch (sumErr) {
        const rawErrMsg = sumErr instanceof Error ? sumErr.message : String(sumErr);
        const liveAfterErr = session14ClassSummaryRepo.findOne(normalizedClassId);
        const liveAfterHtml = String(liveAfterErr?.summaryHtml || "").trim();
        const liveAfterHash = liveAfterHtml ? calculateSha256(liveAfterHtml) : "";
        const concurrentDriftDetected = Boolean(
          liveAfterErr &&
            ((pinnedSummaryVersion !== undefined &&
              Number(liveAfterErr.draftVersion ?? 1) !== Number(pinnedSummaryVersion)) ||
              (liveAfterHash && liveAfterHash !== resolvedSummaryHash))
        );
        const sumErrMsg = concurrentDriftDetected
          ? `[Reconciliation Required] Tổng kết lớp Buổi 14 đã chuyển sang phiên bản mới hơn (v${
              liveAfterErr?.draftVersion ?? "?"
            }) trong lúc đang đẩy lên LMS (Playwright). Đã bảo toàn bản mới trong máy — vui lòng đối chiếu lại nội dung trên LMS với bản mới nhất trước khi lưu lại. (${rawErrMsg})`
          : rawErrMsg;

        try {
          session14ClassSummaryRepo.markFailed(
            normalizedClassId,
            sumErrMsg,
            summaryCasOpts
          );
        } catch {
          // CAS mismatch on markFailed -> preserve newer DB row untouched
        }

        summary.classSummaryVerified = false;
        summary.classSummaryStatus = "FAILED";
        summary.classSummaryError = sumErrMsg;

        jobLogRepo.add({
          jobId,
          jobType: "UPLOAD_SESSION14_EVAL",
          classId: normalizedClassId,
          sessionId: `${normalizedClassId}_SESS_14_EVAL`,
          level: "ERROR",
          message: `Lỗi lưu ô Summary đầu trang Buổi 14 lớp ${normalizedClassId}: ${sumErrMsg}`,
        });
      }
    }

    // Step B: Upload & Verify eligible APPROVED student evaluations (safely skipping inactive/absent/unapproved when skipUnapproved=true)
    for (const row of targetRows) {
      const stu = studentMap.get(row.studentId);
      const fullName = stu?.fullName || row.studentId;

      if (stu && Number(stu.isActive ?? 1) === 0) {
        summary.skippedCount++;
        summary.results.push({
          studentId: row.studentId,
          fullName,
          status: "SKIPPED",
          errorMessage: "Bỏ qua an toàn học viên đã nghỉ/bảo lưu (isActive = 0).",
        });
        continue;
      }

      // Verify status & contentHash integrity before touching browser
      const freshRow = session14EvalRepo.findOne(normalizedClassId, row.studentId);
      if (!freshRow || freshRow.status !== "APPROVED") {
        if (options.skipUnapproved || freshRow?.status === "VERIFIED") {
          summary.skippedCount++;
          summary.results.push({
            studentId: row.studentId,
            fullName,
            status: "SKIPPED",
            errorMessage:
              freshRow?.status === "VERIFIED"
                ? "Học viên đã nộp xác thực (VERIFIED) trước đó."
                : "Bỏ qua học viên chưa đủ điều kiện / chưa bấm Duyệt (cho phép nộp trước các học viên đã APPROVED).",
          });
          continue;
        }
        session14EvalRepo.demoteToWaitingApproval(
          normalizedClassId,
          row.studentId,
          "Chưa được bấm Duyệt (APPROVED) trước khi đẩy lên LMS."
        );
        summary.demotedCount++;
        summary.results.push({
          studentId: row.studentId,
          fullName,
          status: "DEMOTED_DRIFT",
          errorMessage: "Bản ghi chưa ở trạng thái APPROVED. Đã chuyển về WAITING_APPROVAL.",
        });
        continue;
      }

      if (!verifySession14EvalIntegrity(freshRow)) {
        session14EvalRepo.demoteToWaitingApproval(
          normalizedClassId,
          row.studentId,
          "Phát hiện nội dung đánh giá Buổi 14 bị thay đổi sau khi duyệt (Hash Drift)."
        );
        summary.demotedCount++;
        summary.results.push({
          studentId: row.studentId,
          fullName,
          status: "DEMOTED_DRIFT",
          errorMessage: "Nội dung đã thay đổi sau khi duyệt (Hash Drift). Vui lòng duyệt lại.",
        });
        continue;
      }

      const expectedHash = freshRow.contentHash;

      try {
        await this.uploadSingleStudentEvaluation({
          page,
          interceptor,
          classId: normalizedClassId,
          studentId: row.studentId,
          fullName,
          expectedHash,
          skipNavigation: Boolean(options.skipNavigation),
          isLiveLms,
        });

        const verifiedRecord = session14EvalRepo.markVerified(
          normalizedClassId,
          row.studentId,
          expectedHash
        );
        summary.verifiedCount++;
        summary.results.push({
          studentId: row.studentId,
          fullName,
          status: "VERIFIED",
          verifiedAt: verifiedRecord.verifiedAt || new Date().toISOString(),
        });

        jobLogRepo.add({
          jobId,
          jobType: "UPLOAD_SESSION14_EVAL",
          classId: normalizedClassId,
          sessionId: `${normalizedClassId}_SESS_14_EVAL`,
          studentId: row.studentId,
          level: "SUCCESS",
          message: `Đã lưu & xác minh (Read-after-Write) đánh giá tổng kết Buổi 14 cho học viên ${fullName}.`,
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        session14EvalRepo.markFailed(normalizedClassId, row.studentId, errMsg);
        summary.failedCount++;
        summary.results.push({
          studentId: row.studentId,
          fullName,
          status: "FAILED",
          errorMessage: errMsg,
        });

        jobLogRepo.add({
          jobId,
          jobType: "UPLOAD_SESSION14_EVAL",
          classId: normalizedClassId,
          sessionId: `${normalizedClassId}_SESS_14_EVAL`,
          studentId: row.studentId,
          level: "ERROR",
          message: `Lỗi đẩy đánh giá Buổi 14 cho học viên ${fullName}: ${errMsg}`,
        });
      }
    }

    return summary;
  }

  private static async uploadAndVerifySlot14ClassSummary(params: {
    page: Page;
    interceptor: NetworkInterceptor;
    classId: string;
    summaryHtml: string;
    skipNavigation: boolean;
    isLiveLms: boolean;
    assertStillPinned?: () => void;
  }): Promise<void> {
    const {
      page,
      interceptor,
      classId,
      summaryHtml,
      skipNavigation,
      isLiveLms,
      assertStillPinned,
    } = params;

    const expectedPlain = normalizePlainText(stripHtmlTagsToPlainText(summaryHtml));
    if (!expectedPlain) {
      throw new Error(
        `Nội dung ô Summary Buổi 14 lớp ${classId} trống sau khi chuẩn hóa.`
      );
    }

    if (!skipNavigation) {
      await LmsHelpers.ensureCleanDialogAndToast(page, interceptor);
      await LmsHelpers.ensureCommentsSlotReady(page, classId, 14, {
        reopenDrawerIfClosed: true,
        waitForTableMs: 5000,
      });
    }

    const classDetailDrawer = page
      .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
      .first();
    const drawer =
      (await classDetailDrawer.count().catch(() => 0)) > 0
        ? classDetailDrawer
        : page.locator('.MuiDrawer-root, [role="presentation"], body').first();

    // 1. CRITICAL: Ensure top checkbox under Slot #14 (`input[type="checkbox"][id="13"]`) stays UNCHECKED (`checked === false`)
    const cb13 = drawer.locator('input[type="checkbox"][id="13"]').first();
    if ((await cb13.count().catch(() => 0)) > 0) {
      if (await cb13.isChecked().catch(() => false)) {
        await cb13.click({ force: true }).catch(() => {});
        await page.waitForTimeout(isLiveLms ? 350 : 50);
        if (await cb13.isChecked().catch(() => false)) {
          await cb13
            .evaluate((el: HTMLInputElement) => {
              el.checked = false;
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
            })
            .catch(() => {});
        }
      }
    }

    // 2. Locate Summary card outside [role="dialog"] and expand if collapsed
    const liveSummaryCard = drawer
      .locator(
        'div:has(> div > div > div > span:text-is("Summary")):not(:has([role="tablist"])):not(:has([role="tab"])):not([role="dialog"])'
      )
      .first();
    const fallbackSummaryCard = drawer
      .locator(
        '[data-summary-card], #slot14-summary-card, .slot-summary-card, div:has(> span:text-is("Summary")):not([role="dialog"]), div:has(> label:text-is("Summary")):not([role="dialog"])'
      )
      .first();

    const hasLiveCard = (await liveSummaryCard.count().catch(() => 0)) > 0;
    const sectionCard = hasLiveCard ? liveSummaryCard : fallbackSummaryCard;
    if ((await sectionCard.count().catch(() => 0)) === 0) {
      throw new Error(
        `Không tìm thấy khung "Summary" đầu trang Buổi 14 của lớp ${classId} trên tab Nhận xét.`
      );
    }

    const expandIcon = sectionCard.locator('[data-testid="ExpandMoreIcon"]').first();
    if (await expandIcon.isVisible().catch(() => false)) {
      await expandIcon.click({ force: true }).catch(() => {});
      await page.waitForTimeout(isLiveLms ? 400 : 80);
    }

    let inlineEditor = sectionCard.locator('.ql-editor[contenteditable="true"], .ql-editor').first();
    if (!(await inlineEditor.isVisible().catch(() => false))) {
      const sectionBody = sectionCard.locator("> div").nth(1);
      const clickableArea =
        (await sectionBody.count().catch(() => 0)) > 0
          ? sectionBody.locator("> div > div").first()
          : sectionCard;
      await clickableArea.scrollIntoViewIfNeeded().catch(() => {});
      await clickableArea.click({ force: true }).catch(() => {});
      await page.waitForTimeout(isLiveLms ? 450 : 80);
      inlineEditor = sectionCard.locator('.ql-editor[contenteditable="true"], .ql-editor').first();
      if (!(await inlineEditor.isVisible().catch(() => false))) {
        await sectionCard.click({ force: true }).catch(() => {});
        await page.waitForTimeout(isLiveLms ? 450 : 80);
      }
    }
    await inlineEditor.waitFor({ state: "visible", timeout: 5000 });

    // [L05] Re-check DB pin before clicking/focusing the editor
    assertStillPinned?.();

    await inlineEditor.click({ force: true });
    await page.waitForTimeout(isLiveLms ? 200 : 40);
    await page.keyboard.press("Control+A").catch(() => {});

    // [L05] Snapshot original editor HTML and re-check DB pin IMMEDIATELY BEFORE
    // clearing so any Tab B edit before the clear boundary aborts with 0 DOM clears
    // and 0 empty-autosave mutations.
    const previousEditorHtml = await inlineEditor
      .evaluate((ed: HTMLElement) => ed.innerHTML)
      .catch(() => null);
    assertStillPinned?.();

    // [L06] Clear editor FIRST so any empty/clear autosave triggered by Backspace
    // cannot satisfy our waitForResponse listener.
    await page.keyboard.press("Backspace").catch(() => {});
    await page.waitForTimeout(isLiveLms ? 180 : 30);

    // [L05] Re-check DB pin right before inserting final summary HTML; if DB drifted
    // during the clear settle window, restore previousEditorHtml immediately so the
    // page's debounce timer never persists an empty summary to LMS.
    try {
      assertStillPinned?.();
    } catch (pinErr) {
      if (typeof previousEditorHtml === "string") {
        await inlineEditor
          .evaluate((ed: HTMLElement, prevHtml: string) => {
            ed.innerHTML = prevHtml;
            ed.dispatchEvent(new Event("input", { bubbles: true }));
            ed.dispatchEvent(new Event("change", { bubbles: true }));
          }, previousEditorHtml)
          .catch(() => {});
      }
      throw pinErr;
    }

    let matchedRequestMeta: { slotId?: string; slotIndex?: number; classId?: string } = {};
    const isMatchingSummarySaveMutation = (res: any): boolean => {
      try {
        const url = String(res.url() || "").toLowerCase();
        if (!url.includes("graphql") && !url.includes("lms-api.mindx.edu.vn")) return false;
        if (String(res.request().method() || "").toUpperCase() !== "POST") return false;
        const postData = res.request().postData() || "";
        if (!postData) return false;
        const parsed = JSON.parse(postData);
        const candidates = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of candidates) {
          if (!isPlainRecord(item)) continue;
          const opName = String(item.operationName || "").trim();
          const queryStr = String(item.query || "").trim();
          if (opName && /^(get|list|fetch|find|load|query)/i.test(opName)) continue;
          if (/studentwork|studentEvaluation|updateStudentEvaluation/i.test(opName)) continue;
          const isSlotMutation =
            /^(UpdateSlotComment|CreateSlotComment|SaveSlotComment|UpdateSlotSummary|SaveSlotSummary)$/i.test(
              opName
            ) ||
            (/\bmutation\b/i.test(queryStr) &&
              /(UpdateSlotComment|CreateSlotComment|SaveSlotComment|UpdateSlotSummary|slotComment|summary)/i.test(
                queryStr
              ));
          if (!isSlotMutation) continue;
          const extracted = extractRequestedSummaryAndSlotId(item);
          if (typeof extracted.summary !== "string") continue;
          if (extracted.sessionNumber !== undefined && extracted.sessionNumber !== 14) continue;
          if (
            extracted.slotIndex !== undefined &&
            extracted.slotIndex !== 13 &&
            extracted.slotIndex !== 14
          ) {
            continue;
          }
          const reqPlain = normalizePlainText(stripHtmlTagsToPlainText(extracted.summary));
          if (reqPlain !== expectedPlain) continue;
          matchedRequestMeta = {
            slotId: extracted.slotId,
            slotIndex: extracted.slotIndex,
            classId: extracted.classId,
          };
          return true;
        }
        return false;
      } catch {
        return false;
      }
    };

    const gqlSavePromise = skipNavigation
      ? Promise.resolve(null)
      : page
          .waitForResponse((res) => isMatchingSummarySaveMutation(res), {
            timeout: isLiveLms ? 18000 : 8000,
          })
          .catch(() => null);

    await inlineEditor.evaluate((ed: HTMLElement, html: string) => {
      ed.focus();
      let inserted = false;
      if (typeof document !== "undefined" && typeof document.execCommand === "function") {
        try {
          inserted = document.execCommand("insertHTML", false, html);
        } catch {
          inserted = false;
        }
      }
      if (!inserted) {
        ed.innerHTML = html;
      }
      ed.dispatchEvent(new Event("input", { bubbles: true }));
      ed.dispatchEvent(new Event("change", { bubbles: true }));
    }, summaryHtml);

    // Trigger Quill text-change while keeping focus inside .ql-editor so longDebounceDelay (~3-4s) fires UpdateSlotComment!
    if (typeof page.keyboard?.type === "function") {
      await page.keyboard.type(" ").catch(() => {});
      await page.keyboard.press("Backspace").catch(() => {});
    }

    const saveRes = await gqlSavePromise;
    if (!skipNavigation) {
      if (!saveRes) {
        throw new Error(
          `Không bắt được phản hồi mạng GraphQL UpdateSlotComment khớp nội dung Summary (HTTP 200) khi lưu ô Summary Buổi 14 lớp ${classId}.`
        );
      }
      const status = saveRes.status();
      if (status !== 200 && status !== 201) {
        throw new Error(
          `API UpdateSlotComment trả về HTTP ${status} khi lưu ô Summary Buổi 14 lớp ${classId}.`
        );
      }
      const resJson = await saveRes.json().catch(() => null);
      const validation = validateSlot14ClassSummaryMutationResponse({
        resJson,
        expectedPlain,
        expectedSlotId: matchedRequestMeta.slotId,
        expectedSlotIndex: matchedRequestMeta.slotIndex,
        expectedRequestClassId: matchedRequestMeta.classId,
        classId,
      });

      // [P1.2 · L06] Never accept an ack-only response ({ id }, { ok: true }, or slots without summary)
      // using only local .ql-editor DOM text as proof of server persistence; require fresh LMS readback.
      if (!validation.summaryTextConfirmedInResponse) {
        await readBackAndVerifySlot14SummaryFromLms({
          page,
          saveRes,
          classId,
          expectedPlain,
          expectedSlotId: matchedRequestMeta.slotId,
          expectedSlotIndex: matchedRequestMeta.slotIndex,
          expectedRequestClassId: matchedRequestMeta.classId,
          responseClassId: validation.responseClassId,
          unverifiedClassId: validation.unverifiedClassId,
          isLiveLms,
        });
      }
    }

    await page.waitForTimeout(isLiveLms ? 600 : 60);
    // Blur safely onto table header (NEVER click active slot #14 or checkbox id="13")
    const safeBlurTarget = drawer.locator('th:has-text("student"), th:has-text("Comment")').first();
    if (await safeBlurTarget.isVisible().catch(() => false)) {
      await safeBlurTarget.click({ force: true }).catch(() => {});
      await page.waitForTimeout(isLiveLms ? 300 : 40);
    }

    // 3. Read-after-Write Verification: checkbox id="13" MUST remain false + Summary text MUST match
    if ((await cb13.count().catch(() => 0)) > 0) {
      const checkedAfter = await cb13.isChecked().catch(() => false);
      if (checkedAfter) {
        throw new Error(
          `Checkbox đầu trang Buổi 14 (id="13") đang ở trạng thái tích chọn (yêu cầu bắt buộc checked === false).`
        );
      }
    }

    const readBack = await sectionCard
      .evaluate((el: HTMLElement) => {
        const q = el.querySelector(".ql-editor") as HTMLElement | null;
        if (q) {
          return { hasQuill: true, text: q.innerText || q.textContent || "" };
        }
        return { hasQuill: false, text: el.innerText || el.textContent || "" };
      })
      .catch(() => ({ hasQuill: false, text: "" }));

    const actualPlain = normalizePlainText(readBack.text);
    const domMatches = readBack.hasQuill
      ? actualPlain === expectedPlain
      : actualPlain.includes(expectedPlain);
    if (!expectedPlain || !domMatches) {
      throw new Error(
        `Đối chiếu Read-after-Write ô Summary Buổi 14 thất bại: Nội dung đọc lại trên DOM không khớp 100% với bản Summary đã lưu.`
      );
    }
  }

  private static async fillQuillEditor(
    editorLoc: any,
    rawText: string,
    page?: Page,
    isLiveLms?: boolean
  ): Promise<void> {
    await editorLoc.click({ force: true }).catch(() => {});
    await editorLoc.evaluate((el: HTMLElement, text: string) => {
      const value = String(text || "");
      if (typeof document !== "undefined" && typeof el.replaceChildren === "function") {
        el.replaceChildren();
        const lines = value
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.length > 0);
        const blocks = lines.length > 0 ? lines : [value];
        for (const line of blocks) {
          const pEl = document.createElement("p");
          pEl.appendChild(document.createTextNode(line.replace(/\*\*([^*\n]+)\*\*/g, "$1")));
          el.appendChild(pEl);
        }
      } else {
        el.textContent = value;
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }, rawText);
    if (isLiveLms && page && typeof page.keyboard?.insertText === "function") {
      await page.keyboard.press("End").catch(() => {});
      await page.keyboard.insertText(" ").catch(() => {});
      await page.keyboard.press("Backspace").catch(() => {});
    }
  }

  private static async uploadSingleStudentEvaluation(params: {
    page: Page;
    interceptor: NetworkInterceptor;
    classId: string;
    studentId: string;
    fullName: string;
    expectedHash: string;
    skipNavigation: boolean;
    isLiveLms?: boolean;
  }): Promise<void> {
    const {
      page,
      interceptor,
      classId,
      studentId,
      fullName,
      expectedHash,
      skipNavigation,
      isLiveLms = false,
    } = params;

    const record = session14EvalRepo.findOne(classId, studentId);
    if (!record) {
      throw new Error(`Không tìm thấy bản ghi đánh giá Buổi 14 của ${fullName}.`);
    }

    const compScores = parseSession14CompetencyScores(record.competencyJson);
    const demoScores = parseSession14DemoScores(record.demoScoresJson, classId);
    const isRobotics = isRoboticsClassCode(classId);

    if (!skipNavigation) {
      await LmsHelpers.ensureCleanDialogAndToast(page, interceptor);
      await LmsHelpers.ensureCommentsSlotReady(page, classId, 14, {
        reopenDrawerIfClosed: true,
        waitForTableMs: 5000,
      });
    }

    const classDetailDrawer = page
      .locator('div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight')
      .first();
    const drawer =
      isLiveLms && (await classDetailDrawer.count().catch(() => 0)) > 0
        ? classDetailDrawer
        : page.locator('.MuiDrawer-root, [role="presentation"], body').first();

    // Locate student row by data-student-id first, then by exact name match
    const idRow = drawer
      .locator(`tr[data-student-id="${studentId}"], [data-student-id="${studentId}"]`)
      .first();
    const hasIdRow = (await idRow.count().catch(() => 0)) > 0;

    const escapedName = fullName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const nameRegex = new RegExp(`(?:^|[\\r\\n\\t|])${escapedName}(?:$|[\\r\\n\\t|])`, "i");

    const scanBodyRowsByLine = async () => {
      const bodyRows = drawer.locator(".comment-list-table table tbody tr, table tbody tr");
      const totalBodyRows = await bodyRows.count().catch(() => 0);
      const matchedIndices: number[] = [];
      for (let rIdx = 0; rIdx < totalBodyRows; rIdx++) {
        const candidateRow = bodyRows.nth(rIdx);
        const rawRowText = ((await candidateRow.innerText().catch(() => "")) || "").normalize(
          "NFC"
        );
        const cleanedMultiline = rawRowText
          .split(/[\r\n\t|]+/)
          .map((line: string) => line.replace(/\s+/g, " ").trim())
          .filter(Boolean)
          .join("\n");
        if (nameRegex.test(cleanedMultiline)) {
          matchedIndices.push(rIdx);
        }
      }
      return {
        count: matchedIndices.length,
        row: matchedIndices.length === 1 ? bodyRows.nth(matchedIndices[0]) : null,
      };
    };

    let studentRow = idRow;
    if (!hasIdRow) {
      const matchedRows = drawer.locator("table tbody tr").filter({ hasText: nameRegex });
      let count = await matchedRows.count().catch(() => 0);
      let resolvedByScan: any = null;
      if (count === 0 && isLiveLms) {
        const scan1 = await scanBodyRowsByLine();
        count = scan1.count;
        resolvedByScan = scan1.row;
        if (count === 0) {
          await LmsHelpers.ensureCommentsSlotReady(page, classId, 14, {
            reopenDrawerIfClosed: true,
            waitForTableMs: 3000,
          }).catch(() => {});
          const scan2 = await scanBodyRowsByLine();
          count = scan2.count;
          resolvedByScan = scan2.row;
        }
      }
      if (count !== 1) {
        throw new Error(
          `Không xác định được duy nhất 1 dòng cho học viên "${fullName}" (${studentId}) ở Buổi 14 (số dòng khớp=${count}).`
        );
      }
      studentRow = resolvedByScan || matchedRows.first();
    }

    await studentRow.scrollIntoViewIfNeeded().catch(() => {});
    const openEvalBtn = studentRow
      .locator('button:has-text("Nhận xét học sinh"), button:has-text("Nhận xét")')
      .first();

    const resolveOpenEvalBtn = async () => {
      if (!hasIdRow && isLiveLms) {
        const freshScan = await scanBodyRowsByLine();
        if (freshScan.count === 1 && freshScan.row) {
          return freshScan.row
            .locator('button:has-text("Nhận xét học sinh"), button:has-text("Nhận xét")')
            .first();
        }
      }
      return openEvalBtn;
    };

    const dialog = page.locator('[role="dialog"]').first();
    await openEvalBtn.click({ force: true });
    await dialog.waitFor({ state: "visible", timeout: 6000 });
    await page.waitForTimeout(400);

    const isLego = isLegoRoboticsClassCode(classId);
    const activeCompKeys = (
      isLego
        ? LEGO_COMPETENCY_AREA_SPECS.map((s) => s.key)
        : [...SESSION14_COMPETENCY_KEYS]
    ) as Array<keyof typeof compScores>;
    const minRequiredRadios = activeCompKeys.length * 5;

    // Ensure card inside dialog is expanded if it was previously saved and collapsed (or in View Mode on live LMS)
    const ensureDialogExpanded = async () => {
      let radioCount = await dialog.locator('input[type="radio"]').count().catch(() => 0);
      if (radioCount === 0) {
        const expandBtn = dialog
          .locator(
            'button:has-text("+"), button[aria-label*="expand" i], .ant-collapse-header, [class*="collapse"] button'
          )
          .first();
        if ((await expandBtn.count().catch(() => 0)) > 0) {
          await expandBtn.click({ force: true }).catch(() => {});
          await page.waitForTimeout(400);
        }
      }
      if (isLiveLms) {
        for (let expandAttempt = 1; expandAttempt <= 8; expandAttempt++) {
          const curRadios = await dialog.locator('input[type="radio"]').count().catch(() => 0);
          const curQuills = await dialog.locator(".ql-editor").count().catch(() => 0);
          if (curRadios >= minRequiredRadios && curQuills >= 3) {
            return;
          }
          const savedRow = dialog.locator("table tbody tr").first();
          if (await savedRow.isVisible().catch(() => false)) {
            await savedRow.hover().catch(() => {});
            await page.waitForTimeout(250);
            const editBtn = dialog
              .locator(
                'button:has([data-testid="EditIcon"]), [aria-label="Edit"] button, button:has-text("Edit"), [data-testid="EditIcon"]'
              )
              .first();
            if (await editBtn.isVisible().catch(() => false)) {
              await editBtn.click({ force: true }).catch(() => {});
            } else {
              await savedRow.click({ force: true }).catch(() => {});
            }
            await page.waitForTimeout(600);
          } else {
            await page.waitForTimeout(450);
          }
        }
      }
    };
    await ensureDialogExpanded();

    // 1. Fill [ĐNL] Competency Radio Groups (35 radios = 7 groups for LEGO; 45 radios = 9 groups for Coding/VEX)
    const radios = dialog.locator('input[type="radio"]');
    const totalRadios = await radios.count().catch(() => 0);
    if (totalRadios < minRequiredRadios) {
      throw new Error(
        `Modal "Nhận xét học sinh" Buổi 14 của "${fullName}" không đủ ${minRequiredRadios} nút chọn Điểm Năng lực [ĐNL] (tìm thấy ${totalRadios}).`
      );
    }

    for (let groupIdx = 0; groupIdx < activeCompKeys.length; groupIdx++) {
      const key = activeCompKeys[groupIdx];
      const rating = Math.min(5, Math.max(1, Math.round(Number(compScores[key]) || 4)));
      const radioIdx = groupIdx * 5 + (rating - 1);
      const targetRadio = radios.nth(radioIdx);
      await targetRadio.scrollIntoViewIfNeeded().catch(() => {});
      await targetRadio.click({ force: true });
    }

    // 2. Fill 5 Demo Score Number Inputs (auto-detecting Robotics Rank input before or after disabled Total Demo input)
    const numberInputs = dialog.locator('input[type="number"]');
    const totalNumInputs = await numberInputs.count().catch(() => 0);
    if (totalNumInputs < 5) {
      throw new Error(
        `Modal "Nhận xét học sinh" Buổi 14 của "${fullName}" không đủ 5 ô nhập Điểm Demo (tìm thấy ${totalNumInputs}).`
      );
    }

    const numberInputStates: Array<{ disabled: boolean }> = await numberInputs
      .evaluateAll((els) =>
        els.map((el) => ({
          disabled: Boolean((el as HTMLInputElement).disabled),
        }))
      )
      .catch(() =>
        Array.from({ length: totalNumInputs }, (_, i) => ({
          disabled: i === 0 && totalNumInputs >= 6,
        }))
      );
    const { demoIndices, rankInputIdx } = resolveSession14NumberInputLayout(
      numberInputStates,
      isRobotics
    );
    if (demoIndices.length < 5) {
      throw new Error(
        `Modal "Nhận xét học sinh" Buổi 14 của "${fullName}" không xác định được 5 ô nhập Điểm Demo hợp lệ (tìm thấy ${totalNumInputs} ô number).`
      );
    }

    const demoValuesInDomOrder: number[] =
      isRobotics && !isLego
        ? [
            demoScores.algorithm,
            demoScores.creativity,
            demoScores.communication,
            demoScores.computerSkills,
            demoScores.problemSolving,
          ]
        : [
            demoScores.algorithm,
            demoScores.creativity,
            demoScores.communication,
            demoScores.problemSolving,
            demoScores.computerSkills,
          ];

    const demoLabelsInDomOrder: string[] = isLego
      ? [
          "Tư duy máy tính, tư duy thuật toán",
          "Tư duy sáng tạo mô hình",
          "Kỹ năng giao tiếp, hợp tác",
          "Kỹ năng giải quyết vấn đề",
          "Kỹ năng sử dụng công nghệ",
        ]
      : isRobotics
      ? [
          "Tư duy máy tính, tư duy thuật toán",
          "Tư duy sáng tạo mô hình",
          "Kỹ năng giao tiếp, hợp tác",
          "Kỹ năng sử dụng máy tính",
          "Kỹ năng giải quyết vấn đề",
        ]
      : [
          "Tư duy máy tính, tư duy thuật toán",
          "Tư duy sáng tạo",
          "Kỹ năng giao tiếp, hợp tác",
          "Giải quyết vấn đề",
          "Kỹ năng sử dụng máy tính",
        ];

    const closeDialogSafely = async () => {
      const cancelBtn = dialog
        .locator('button:has-text("Cancel"), button:has-text("Hủy"), button:has-text("Đóng")')
        .first();
      if ((await cancelBtn.count().catch(() => 0)) > 0) {
        await cancelBtn.click({ force: true }).catch(() => {});
        await page.waitForTimeout(isLiveLms ? 250 : 60);
      }
      if (await dialog.isVisible().catch(() => false)) {
        const dialogCloseBtn = dialog
          .locator('button[aria-label="close" i]:not(.MuiAlert-root button)')
          .first();
        if ((await dialogCloseBtn.count().catch(() => 0)) > 0) {
          await dialogCloseBtn.click({ force: true }).catch(() => {});
          await page.waitForTimeout(isLiveLms ? 250 : 60);
        }
      }
      if (await dialog.isVisible().catch(() => false)) {
        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(isLiveLms ? 250 : 60);
      }
      if (await dialog.isVisible().catch(() => false)) {
        await LmsHelpers.ensureCleanDialogAndToast(page, interceptor).catch(() => {});
      }
    };

    for (let idx = 0; idx < 5; idx++) {
      const inputLoc = numberInputs.nth(demoIndices[idx]);
      const expectedVal = Number(demoValuesInDomOrder[idx]);
      const valStr = String(expectedVal);
      const criterionLabel = demoLabelsInDomOrder[idx];

      const rawMaxAttr = await inputLoc.getAttribute("max").catch(() => null);
      const parsedMax =
        rawMaxAttr !== null && rawMaxAttr.trim() !== "" ? Number(rawMaxAttr) : Number.NaN;
      if (Number.isFinite(parsedMax) && parsedMax > 0 && expectedVal > parsedMax + 1e-6) {
        await closeDialogSafely();
        throw new Error(
          `Điểm Demo ô #${idx + 1} (${criterionLabel}) đã duyệt (${expectedVal}) vượt quá trần tối đa trên MindX LMS (${parsedMax}). Đã dừng trước khi bấm Lưu để tránh bị cắt hụt điểm của "${fullName}".`
        );
      }

      await inputLoc.scrollIntoViewIfNeeded().catch(() => {});
      await inputLoc.fill(valStr);
      await inputLoc
        .evaluate((el: HTMLInputElement, v: string) => {
          const wasFocused = document.activeElement === el;
          const nativeSetter = Object.getOwnPropertyDescriptor(
            window.HTMLInputElement.prototype,
            "value"
          )?.set;
          if (nativeSetter) {
            nativeSetter.call(el, v);
          } else {
            el.value = v;
          }
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          if (typeof el.blur === "function") {
            el.blur();
          }
          if (!wasFocused) {
            el.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
          }
          el.dispatchEvent(new Event("blur", { bubbles: true }));
        }, valStr)
        .catch(() => {});
      await inputLoc.blur().catch(() => {});

      await page.waitForTimeout(isLiveLms ? 80 : 15);
      const actualBeforeSave = Number(await inputLoc.inputValue().catch(() => "NaN"));
      if (!Number.isFinite(actualBeforeSave) || Math.abs(actualBeforeSave - expectedVal) > 1e-4) {
        await closeDialogSafely();
        throw new Error(
          `Điểm Demo ô #${idx + 1} (${criterionLabel}) bị MindX LMS tự điều chỉnh thành ${actualBeforeSave} (khác điểm đã duyệt ${expectedVal}${
            Number.isFinite(parsedMax) ? `, trần LMS=${parsedMax}` : ""
          }). Đã dừng trước khi bấm Lưu để tránh lưu sai điểm của "${fullName}".`
        );
      }
    }

    // 3. Fill 3 Quill Editors ("Learned From Mindx", "Suggestions From Mindx", "Future Direction") + 4th ("Xếp hạng giải") for Robotics
    const enrichedStu = isRobotics
      ? buildEnrichedSession14EvalList(classId).find((item) => item.studentId === studentId)
      : undefined;
    const quills = dialog.locator(".ql-editor");
    const quillCount = await quills.count().catch(() => 0);
    const cleanAwardRanking = String(record.awardRanking || "").trim();
    const resolvedQuill4Text =
      isRobotics && (isLiveLms || !cleanAwardRanking)
        ? stripHtmlTagsToPlainText(
            formatRoboticsAwardRankingHtmlForLms({
              classId,
              awardRanking: cleanAwardRanking,
              demoScores,
              demoTotalScore: calculateDemoTotalScore(demoScores),
              demoJudgeNote: record.demoJudgeNote || "",
              awardLabel: enrichedStu?.awardLabel || "",
            })
          ).trim()
        : cleanAwardRanking;
    const requiresFourthQuill = isRobotics || cleanAwardRanking.length > 0;
    if (quillCount < 3) {
      throw new Error(
        `Modal "Nhận xét học sinh" Buổi 14 của "${fullName}" không đủ 3 ô Thư từ MindX (.ql-editor tìm thấy=${quillCount}).`
      );
    }
    if (requiresFourthQuill && quillCount < 4) {
      throw new Error(
        `Modal "Nhận xét học sinh" Buổi 14 của "${fullName}" thiếu ô thứ 4 "Xếp hạng giải của học viên" (.ql-editor tìm thấy=${quillCount}, yêu cầu >= 4).`
      );
    }

    const extractQuillLabels = async (): Promise<string[]> =>
      await quills
        .evaluateAll((els) =>
          els.map((el) => {
            const parts: string[] = [];
            let cur: HTMLElement | null = el.parentElement;
            for (let depth = 0; depth < 6 && cur; depth++) {
              if (
                cur === document.body ||
                cur.getAttribute("role") === "dialog" ||
                cur.querySelectorAll(".ql-editor").length > 1
              ) {
                break;
              }
              let sib: HTMLElement | null = cur.previousElementSibling as HTMLElement | null;
              for (let si = 0; si < 3 && sib; si++) {
                if (!sib.querySelector(".ql-editor")) {
                  const txt = (sib.innerText || sib.textContent || "").trim();
                  if (txt) parts.push(txt.slice(0, 140));
                }
                sib = sib.previousElementSibling as HTMLElement | null;
              }
              const headings = cur.querySelectorAll("label, p, span, h3, h4, h5, h6");
              for (let hi = 0; hi < headings.length && hi < 6; hi++) {
                const h = headings[hi] as HTMLElement;
                if (h !== el && !h.contains(el) && !el.contains(h) && !h.querySelector(".ql-editor")) {
                  const txt = (h.innerText || h.textContent || "").trim();
                  if (txt) parts.push(txt.slice(0, 140));
                }
              }
              cur = cur.parentElement;
            }
            return parts.join(" | ");
          })
        )
        .catch(() => Array.from({ length: quillCount }, () => ""));

    const initialQuillLayout = resolveSession14QuillLayout(
      await extractQuillLabels(),
      requiresFourthQuill
    );

    await this.fillQuillEditor(
      quills.nth(initialQuillLayout.letterIndices[0]),
      record.learnedFromMindx,
      page,
      isLiveLms
    );
    await this.fillQuillEditor(
      quills.nth(initialQuillLayout.letterIndices[1]),
      record.suggestionsFromMindx,
      page,
      isLiveLms
    );
    await this.fillQuillEditor(
      quills.nth(initialQuillLayout.letterIndices[2]),
      record.futureDirection,
      page,
      isLiveLms
    );
    if (initialQuillLayout.rankQuillIdx !== null && quillCount > initialQuillLayout.rankQuillIdx) {
      await this.fillQuillEditor(
        quills.nth(initialQuillLayout.rankQuillIdx),
        resolvedQuill4Text,
        page,
        isLiveLms
      );
    }

    // 3b. Fill Robotics numeric rank <input type="number"> ("Xếp hạng học viên trên lớp", 0..5) if present
    let expectedRoboticsRankGrade: number | null = null;
    if (isRobotics && rankInputIdx !== null && rankInputIdx < totalNumInputs) {
      const rankInput = numberInputs.nth(rankInputIdx);
      const isRankDisabled = await rankInput.isDisabled().catch(() => false);
      if (!isRankDisabled) {
        const resolvedRank =
          enrichedStu?.effectiveAwardRankGrade ??
          resolveRoboticsAwardRankGrade({
            manualGrade: record.awardRankGrade ?? null,
            isAbsent: Boolean(enrichedStu?.isAbsent),
            awardRank: enrichedStu?.awardRank ?? null,
            demoTotalScore: calculateDemoTotalScore(demoScores),
            awardRankingText: cleanAwardRanking || enrichedStu?.awardLabel || "",
          });
        expectedRoboticsRankGrade = resolvedRank;
        await rankInput.scrollIntoViewIfNeeded().catch(() => {});
        await rankInput.fill(String(resolvedRank));
        await rankInput
          .evaluate((el: HTMLInputElement, v: string) => {
            const setter = Object.getOwnPropertyDescriptor(
              window.HTMLInputElement.prototype,
              "value"
            )?.set;
            if (setter) setter.call(el, v);
            else el.value = v;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            if (typeof el.blur === "function") el.blur();
            el.dispatchEvent(new Event("blur", { bubbles: true }));
          }, String(resolvedRank))
          .catch(() => {});
      }
    }

    // Re-check CAS hash and Session 14 active slot immediately before clicking Save (F03)
    const latestBeforeSave = session14EvalRepo.findOne(classId, studentId);
    if (
      !latestBeforeSave ||
      latestBeforeSave.status !== "APPROVED" ||
      computeSession14EvalHash(latestBeforeSave) !== expectedHash
    ) {
      throw new Error(
        `Bản ghi đánh giá Buổi 14 của "${fullName}" đã thay đổi ngay trước khi bấm Save. Đã hủy lưu để bảo vệ dữ liệu.`
      );
    }

    if (!skipNavigation) {
      await LmsHelpers.ensureCommentsSlotReady(page, classId, 14, {
        reopenDrawerIfClosed: false,
        waitForTableMs: 3000,
      });
      const dialogStillOpen = await dialog.isVisible().catch(() => false);
      if (!dialogStillOpen) {
        throw new Error(
          `Hộp thoại đánh giá Buổi 14 của "${fullName}" không còn hiển thị ngay trước khi bấm Save.`
        );
      }
    }

    const saveBtn = dialog.locator('button:has-text("Save"), button:has-text("Lưu")').first();
    if ((await saveBtn.count().catch(() => 0)) === 0) {
      throw new Error(`Không tìm thấy nút "Save" trong modal đánh giá Buổi 14 của "${fullName}".`);
    }

    // Final pre-save check after Quill editors steal focus (guards against delegated React focusout/onBlur clamping)
    for (let idx = 0; idx < 5; idx++) {
      const expectedVal = Number(demoValuesInDomOrder[idx]);
      const actualPreSave = Number(
        await numberInputs
          .nth(demoIndices[idx])
          .inputValue()
          .catch(() => "NaN")
      );
      if (!Number.isFinite(actualPreSave) || Math.abs(actualPreSave - expectedVal) > 1e-4) {
        await closeDialogSafely();
        throw new Error(
          `Điểm Demo ô #${idx + 1} (${demoLabelsInDomOrder[idx]}) bị MindX LMS tự điều chỉnh thành ${actualPreSave} trước khi bấm Lưu (khác điểm đã duyệt ${expectedVal}). Đã dừng trước khi bấm Lưu để tránh lưu sai điểm của "${fullName}".`
        );
      }
    }

    const saveEvalMutationPattern =
      /^(update|create|save|submit|upsert|edit|set).*(evaluation|eval|slotcomment|studentcomment|comment|feedback)$/i;

    const isMatchingSaveRequest = (res: any): boolean => {
      const url = String(res.url() || "");
      const req = res.request();
      const method = String(req.method() || "").toUpperCase();
      if (method !== "POST") return false;

      try {
        const parsedUrl = new URL(url);
        const host = parsedUrl.hostname.toLowerCase();
        if (host !== "lms-api.mindx.edu.vn" && host !== "lms.mindx.edu.vn") {
          return false;
        }
        const pathnameLower = parsedUrl.pathname.toLowerCase();
        if (isLiveLms) {
          if (
            host === "lms.mindx.edu.vn" &&
            !pathnameLower.includes("/graphql") &&
            pathnameLower !== "/"
          ) {
            return false;
          }
        } else if (!pathnameLower.includes("/graphql")) {
          return false;
        }
      } catch {
        return false;
      }

      const postData = req.postData() || "";
      if (!postData) return false;
      try {
        const parsedReq = JSON.parse(postData);
        if (!parsedReq || typeof parsedReq !== "object" || Array.isArray(parsedReq)) {
          return false;
        }
        const opName = String(parsedReq?.operationName || "").trim();
        const queryStr = String(parsedReq?.query || "").trim();
        if (/studentwork/i.test(opName) || /studentwork/i.test(queryStr)) {
          return false;
        }
        if (opName && /^(get|list|fetch|find|load|query)/i.test(opName)) {
          return false;
        }
        const matchesOp = opName
          ? saveEvalMutationPattern.test(opName) ||
            (isLiveLms && /^(UpdateSlotComment|CreateSlotComment|SaveSlotComment|CommentMakeup)$/i.test(opName))
          : false;
        const matchesQuery = queryStr
          ? /^\s*mutation\b/i.test(queryStr) &&
            /(update|create|save|submit|upsert|edit|set).*(evaluation|eval|slotcomment|studentcomment|comment|feedback)/i.test(
              queryStr
            )
          : false;
        if (queryStr && !matchesQuery) {
          return false;
        }
        if (!matchesOp && !matchesQuery) {
          return false;
        }

        const vars = parsedReq?.variables;
        if (!vars || typeof vars !== "object" || Array.isArray(vars)) {
          return false;
        }
        if (isLiveLms) {
          const hasPayloadOrInput =
            (vars.payload && typeof vars.payload === "object") ||
            (vars.input && typeof vars.input === "object") ||
            vars.studentId !== undefined ||
            vars.slotId !== undefined;
          return Boolean(hasPayloadOrInput);
        }
        const reqStudentId = vars.studentId ?? vars.student_id ?? vars?.input?.studentId;
        if (
          reqStudentId === undefined ||
          reqStudentId === null ||
          String(reqStudentId).trim() !== studentId
        ) {
          return false;
        }
        const reqClassId = vars.classId ?? vars.class_id ?? vars?.input?.classId;
        if (
          reqClassId === undefined ||
          reqClassId === null ||
          String(reqClassId).trim().toUpperCase() !== classId.toUpperCase()
        ) {
          return false;
        }
        const reqSlot = vars.slotNumber ?? vars.sessionNumber ?? vars?.input?.slotNumber;
        if (reqSlot === undefined || reqSlot === null || Number(reqSlot) !== 14) {
          return false;
        }
        return true;
      } catch {
        return false;
      }
    };

    const responsePromise = page
      .waitForResponse((res) => isMatchingSaveRequest(res), {
        timeout: skipNavigation ? 500 : isLiveLms ? 45000 : 4000,
      })
      .catch(() => null);

    await saveBtn.click({ force: true });
    let apiRes = await responsePromise;
    if (!apiRes && isLiveLms && !skipNavigation) {
      const spinnerVisible = await dialog
        .locator(".MuiCircularProgress-root")
        .first()
        .isVisible()
        .catch(() => false);
      if (spinnerVisible) {
        apiRes = await page
          .waitForResponse((res) => isMatchingSaveRequest(res), { timeout: 20000 })
          .catch(() => null);
      }
    }
    let savePayloadObj: Record<string, unknown> | null = null;
    let reopenPayloadObj: Record<string, unknown> | null = null;
    let reopenAttempted = false;
    let liveSaveApiConfirmed = false;

    if (apiRes) {
      const status = apiRes.status();
      if (status !== 200 && status !== 201) {
        throw new Error(`LMS API trả về mã HTTP ${status} (yêu cầu 200/201) khi lưu đánh giá Buổi 14.`);
      }
      const bodyJson = await apiRes.json().catch(() => null);
      if (!bodyJson || typeof bodyJson !== "object" || Array.isArray(bodyJson)) {
        throw new Error("Phản hồi từ LMS API khi lưu đánh giá Buổi 14 không phải JSON hợp lệ.");
      }
      if (Array.isArray(bodyJson.errors) && bodyJson.errors.length > 0) {
        throw new Error(
          `LMS GraphQL trả về lỗi khi lưu đánh giá Buổi 14: ${
            bodyJson.errors[0]?.message || "GraphQL Error"
          }`
        );
      }
      const dataObj = bodyJson.data;
      if (!dataObj || typeof dataObj !== "object" || Array.isArray(dataObj)) {
        throw new Error("Phản hồi GraphQL thiếu trường data đối tượng hợp lệ.");
      }
      const matchedEntry = Object.entries(dataObj).find(([k, v]) => {
        if (/studentwork/i.test(k)) return false;
        if (isLiveLms) {
          return true;
        }
        return saveEvalMutationPattern.test(k) && v !== null && typeof v === "object";
      });
      if (!matchedEntry) {
        throw new Error(
          `Phản hồi GraphQL không chứa đối tượng kết quả lưu đánh giá Buổi 14 hợp lệ cho "${fullName}".`
        );
      }
      if (isLiveLms) {
        liveSaveApiConfirmed = true;
      }
      if (
        matchedEntry[1] &&
        typeof matchedEntry[1] === "object" &&
        !Array.isArray(matchedEntry[1]) &&
        Object.keys(matchedEntry[1] as Record<string, unknown>).length > 0
      ) {
        const payloadObj = matchedEntry[1] as Record<string, unknown>;
        if (!isLiveLms) {
          if (
            payloadObj.studentId !== undefined &&
            String(payloadObj.studentId).trim() !== studentId
          ) {
            throw new Error("Đối tượng kết quả GraphQL trả về sai studentId.");
          }
          if (
            payloadObj.classId !== undefined &&
            String(payloadObj.classId).trim().toUpperCase() !== classId.toUpperCase()
          ) {
            throw new Error("Đối tượng kết quả GraphQL trả về sai classId.");
          }
          if (payloadObj.slotNumber !== undefined && Number(payloadObj.slotNumber) !== 14) {
            throw new Error("Đối tượng kết quả GraphQL trả về sai slotNumber.");
          }
        }
        savePayloadObj = payloadObj;
      } else if (!isLiveLms) {
        throw new Error(
          `Phản hồi GraphQL không chứa đối tượng kết quả lưu đánh giá Buổi 14 hợp lệ cho "${fullName}".`
        );
      }
    } else if (!skipNavigation) {
      throw new Error(
        `Không bắt được phản hồi mạng (HTTP 200/201) từ đúng API lưu đánh giá Buổi 14 cho "${fullName}".`
      );
    }

    if (isLiveLms) {
      await dialog.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
      await interceptor.dismissForbiddenToast();
      await page.waitForTimeout(500);
    } else {
      await page.waitForTimeout(300);
    }

    // 4. Read-after-Write Verification:
    // Force re-opening the modal via openEvalBtn when !skipNavigation so the page reloads saved state rather than reading unclosed draft inputs.
    if (!skipNavigation) {
      const stillVis = await dialog.isVisible().catch(() => false);
      if (stillVis) {
        const closeBtn = dialog
          .locator(
            'button[aria-label="close" i], button:has-text("Cancel"), button:has-text("Hủy"), button:has-text("Đóng")'
          )
          .first();
        if ((await closeBtn.count().catch(() => 0)) > 0) {
          await closeBtn.click({ force: true }).catch(() => {});
        } else {
          await page.keyboard.press("Escape").catch(() => {});
        }
        await page.waitForTimeout(isLiveLms ? 400 : 150);
      }

      // Clear cached DOM inputs inside the dialog before re-opening via openEvalBtn.
      await page
        .evaluate(() => {
          const dlg = document.querySelector('[role="dialog"]');
          if (dlg) {
            dlg.querySelectorAll(".ql-editor").forEach((el) => {
              el.textContent = "";
            });
            dlg.querySelectorAll('input[type="number"]').forEach((el) => {
              (el as HTMLInputElement).value = "";
            });
            dlg.querySelectorAll('input[type="radio"]').forEach((el) => {
              (el as HTMLInputElement).checked = false;
            });
          }
        })
        .catch(() => {});

      if (!isLiveLms) {
        const isMatchingReopenRequest = (req: any): boolean => {
          try {
            const rawUrl = String(req.url() || "");
            const parsedUrl = new URL(rawUrl);
            const host = parsedUrl.hostname.toLowerCase();
            if (host !== "lms-api.mindx.edu.vn" && host !== "lms.mindx.edu.vn") {
              return false;
            }
            const method = String(req.method() || "").toUpperCase();
            if (method === "GET") {
              const sp = parsedUrl.searchParams;
              const qStu = sp.get("studentId") ?? sp.get("student_id");
              const qCls = sp.get("classId") ?? sp.get("class_id");
              const qSlot = sp.get("slotNumber") ?? sp.get("sessionNumber") ?? sp.get("slot");
              return (
                String(qStu || "").trim() === studentId &&
                String(qCls || "").trim().toUpperCase() === classId.toUpperCase() &&
                Number(qSlot) === 14
              );
            }
            if (method !== "POST") return false;
            const postData = req.postData() || "";
            if (!postData) return false;
            const parsedReq = JSON.parse(postData);
            const candidates = Array.isArray(parsedReq) ? parsedReq : [parsedReq];
            return candidates.some((item) => {
              if (!item || typeof item !== "object") return false;
              const opName = String(item.operationName || "").trim();
              const queryStr = String(item.query || "").trim();
              if (
                /user|profile|notification|attendance|upload|presign|studentwork/i.test(opName) ||
                /studentwork/i.test(queryStr)
              ) {
                return false;
              }
              const hasEvalHint =
                /evaluation|eval|slotcomment|studentcomment|comment|feedback|summary|mindx/i.test(
                  opName
                ) ||
                /evaluation|eval|slotcomment|studentcomment|comment|feedback|summary|mindx/i.test(
                  queryStr
                ) ||
                parsedUrl.pathname.toLowerCase().includes("evaluation");
              if (!hasEvalHint) return false;
              const vars = item.variables ?? item;
              if (!vars || typeof vars !== "object") return false;
              const reqStudentId = vars.studentId ?? vars.student_id ?? vars?.input?.studentId;
              const reqClassId = vars.classId ?? vars.class_id ?? vars?.input?.classId;
              const reqSlot =
                vars.slotNumber ??
                vars.sessionNumber ??
                vars.slot ??
                vars?.input?.slotNumber;
              return (
                String(reqStudentId ?? "").trim() === studentId &&
                String(reqClassId ?? "").trim().toUpperCase() === classId.toUpperCase() &&
                Number(reqSlot) === 14
              );
            });
          } catch {
            return false;
          }
        };

        const REOPEN_WINDOW_MS = 6000;
        let matchedReopenRequest: any = null;
        let matchedReopenResponsePromise: Promise<any> | null = null;

        const reopenRequestPromise = page
          .waitForRequest(
            (req) => {
              if (!matchedReopenRequest && isMatchingReopenRequest(req)) {
                matchedReopenRequest = req;
                matchedReopenResponsePromise = page
                  .waitForResponse((res) => res.request() === req, {
                    timeout: REOPEN_WINDOW_MS,
                  })
                  .catch(() => null);
                return true;
              }
              return false;
            },
            {
              timeout: REOPEN_WINDOW_MS,
            }
          )
          .catch(() => null);

        await openEvalBtn.click({ force: true });
        await dialog.waitFor({ state: "visible", timeout: 6000 });
        await page.waitForTimeout(250);

        const reopenReq = (await reopenRequestPromise) ?? matchedReopenRequest;
        reopenAttempted = Boolean(reopenReq);
        if (reopenReq) {
          const reopenResponse: any = matchedReopenResponsePromise
            ? await (matchedReopenResponsePromise as Promise<any>)
            : null;
          if (!reopenResponse) {
            throw new Error(
              `Quá thời gian chờ (${REOPEN_WINDOW_MS}ms) phản hồi tải lại đánh giá Buổi 14 từ máy chủ cho "${fullName}".`
            );
          }
          await page.waitForTimeout(50);
          const reopenStatus = reopenResponse.status();
          if (reopenStatus !== 200 && reopenStatus !== 201) {
            throw new Error(
              `API tải lại đánh giá Buổi 14 khi mở lại trả về HTTP ${reopenStatus} cho "${fullName}".`
            );
          }
          const reopenBody = await reopenResponse.json().catch(() => null);
          if (!reopenBody || typeof reopenBody !== "object" || Array.isArray(reopenBody)) {
            throw new Error(
              `Phản hồi API tải lại đánh giá Buổi 14 không phải JSON hợp lệ cho "${fullName}".`
            );
          }
          if (Array.isArray(reopenBody.errors) && reopenBody.errors.length > 0) {
            throw new Error(
              `GraphQL trả về lỗi khi tải lại đánh giá Buổi 14: ${
                reopenBody.errors[0]?.message || "Unknown GraphQL error"
              }`
            );
          }
          const reopenDataObj = reopenBody.data ?? reopenBody;
          if (!reopenDataObj || typeof reopenDataObj !== "object" || Array.isArray(reopenDataObj)) {
            throw new Error(
              `Phản hồi tải lại đánh giá Buổi 14 thiếu trường data hợp lệ cho "${fullName}".`
            );
          }
          const reopenEntries = Object.entries(reopenDataObj as Record<string, unknown>);
          const matchedReopenEntry = reopenEntries.find(
            ([k, v]) =>
              /evaluation|eval|slotcomment|studentcomment|comment|feedback|summary|mindx/i.test(k) &&
              !/studentwork/i.test(k) &&
              v !== null &&
              typeof v === "object" &&
              !Array.isArray(v) &&
              Object.keys(v as Record<string, unknown>).length > 0
          );
          if (!matchedReopenEntry) {
            throw new Error(
              `Phản hồi tải lại không chứa đối tượng đánh giá Buổi 14 hợp lệ cho "${fullName}".`
            );
          }
          reopenPayloadObj = matchedReopenEntry[1] as Record<string, unknown>;
        }
      } else {
        for (let verifyAttempt = 1; verifyAttempt <= 3; verifyAttempt++) {
          await interceptor.dismissForbiddenToast();
          const freshOpenBtn = await resolveOpenEvalBtn();
          await freshOpenBtn.scrollIntoViewIfNeeded().catch(() => {});
          await page.waitForTimeout(250);
          await freshOpenBtn.click({ force: true });
          const vis = await dialog
            .waitFor({ state: "visible", timeout: 4000 })
            .then(() => true)
            .catch(() => false);
          if (vis) break;
          if (verifyAttempt >= 2) {
            await freshOpenBtn
              .evaluate((el: any) => {
                if (el && typeof (el as HTMLElement).click === "function") {
                  (el as HTMLElement).click();
                }
              })
              .catch(() => {});
            const vis2 = await dialog
              .waitFor({ state: "visible", timeout: 4000 })
              .then(() => true)
              .catch(() => false);
            if (vis2) break;
          }
        }
        await page.waitForTimeout(600);
      }
    } else {
      const isDialogStillVisible = await dialog.isVisible().catch(() => false);
      if (!isDialogStillVisible) {
        await openEvalBtn.click({ force: true });
        await dialog.waitFor({ state: "visible", timeout: 6000 });
        await page.waitForTimeout(250);
      }
    }
    await ensureDialogExpanded();

    // Verify full text of all Quill editors after reopen (F02 + Robotics 4th Quill)
    const minRequiredQuills = requiresFourthQuill ? 4 : 3;
    const reopenQuillCount = await quills.count();
    if (reopenQuillCount < minRequiredQuills) {
      let diagInfo = "";
      if (isLiveLms) {
        diagInfo = await dialog
          .evaluate((dlg) => {
            const testIds = Array.from(dlg.querySelectorAll("[data-testid]")).map((el) =>
              el.getAttribute("data-testid")
            );
            const btns = Array.from(dlg.querySelectorAll("button,[role='button']")).map((el) =>
              `${(el.textContent || "").trim()}|${el.getAttribute("aria-label") || ""}|${el.className || ""}`
            );
            const trs = dlg.querySelectorAll("tr").length;
            const txt = (dlg as HTMLElement).innerText?.replace(/\s+/g, " ").slice(0, 250) || "";
            return ` [diag: tr=${trs}, testIds=${testIds.join(",")}, btns=${btns.slice(0, 8).join(";")}, txt=${txt}]`;
          })
          .catch(() => "");
      }
      throw new Error(
        `Đối chiếu Read-after-Write thất bại: Sau khi mở lại chỉ tìm thấy ${reopenQuillCount}/${minRequiredQuills} ô soạn thảo (.ql-editor) cho "${fullName}".${diagInfo}`
      );
    }

    const reopenQuillLayout = resolveSession14QuillLayout(
      await extractQuillLabels(),
      requiresFourthQuill
    );

    const readQuillText = async (index: number): Promise<string> => {
      const loc = quills.nth(index);
      const raw = await loc.evaluate(
        (el: HTMLElement) => el.innerText || el.textContent || ""
      );
      return normalizePlainText(raw);
    };

    const readQuill0 = await readQuillText(reopenQuillLayout.letterIndices[0]);
    const readQuill1 = await readQuillText(reopenQuillLayout.letterIndices[1]);
    const readQuill2 = await readQuillText(reopenQuillLayout.letterIndices[2]);

    const expQuill0 = normalizePlainText(record.learnedFromMindx);
    const expQuill1 = normalizePlainText(record.suggestionsFromMindx);
    const expQuill2 = normalizePlainText(record.futureDirection);

    if (readQuill0 !== expQuill0 || readQuill1 !== expQuill1 || readQuill2 !== expQuill2) {
      throw new Error(
        `Đối chiếu Read-after-Write thất bại: Nội dung toàn văn 3 ô Thư từ MindX trên DOM không khớp 100% với bản đã duyệt của "${fullName}".`
      );
    }
    if (requiresFourthQuill || reopenQuillCount >= 4 || quillCount >= 4) {
      if (reopenQuillCount < 4 || reopenQuillLayout.rankQuillIdx === null) {
        throw new Error(
          `Đối chiếu Read-after-Write thất bại: Không tìm thấy ô thứ 4 "Xếp hạng giải của học viên" trên DOM khi đọc lại của "${fullName}".`
        );
      }
      const readQuill3 = await readQuillText(reopenQuillLayout.rankQuillIdx);
      const expQuill3 = normalizePlainText(resolvedQuill4Text);
      if (readQuill3 !== expQuill3) {
        throw new Error(
          `Đối chiếu Read-after-Write thất bại: Nội dung ô "Xếp hạng giải của học viên" trên DOM ("${readQuill3}") không khớp với bản đã duyệt ("${expQuill3}") của "${fullName}".`
        );
      }
    }

    // Verify [ĐNL] Competency radio selections (7 groups for LEGO RBT 4+/6+, 9 groups for Coding/VEX)
    for (let groupIdx = 0; groupIdx < activeCompKeys.length; groupIdx++) {
      const key = activeCompKeys[groupIdx];
      const expectedRating = Math.min(5, Math.max(1, Math.round(Number(compScores[key]) || 4)));
      const radioIdx = groupIdx * 5 + (expectedRating - 1);
      const isChecked = await radios
        .nth(radioIdx)
        .isChecked()
        .catch(() => false);
      if (!isChecked) {
        throw new Error(
          `Đối chiếu Read-after-Write thất bại: Điểm Năng lực [ĐNL] mục #${groupIdx + 1} (${String(key)}=${expectedRating}) chưa được chọn trên DOM.`
        );
      }
    }

    // Verify 5 Demo Score inputs (re-resolve layout after reopen in case DOM structure changed)
    const reopenNumCount = await numberInputs.count().catch(() => 0);
    const reopenNumStates: Array<{ disabled: boolean }> = await numberInputs
      .evaluateAll((els) =>
        els.map((el) => ({
          disabled: Boolean((el as HTMLInputElement).disabled),
        }))
      )
      .catch(() => numberInputStates);
    const reopenNumLayout = resolveSession14NumberInputLayout(reopenNumStates, isRobotics);
    const verifyDemoIndices =
      reopenNumLayout.demoIndices.length >= 5 ? reopenNumLayout.demoIndices : demoIndices;

    for (let idx = 0; idx < 5; idx++) {
      const actualVal = Number(
        await numberInputs
          .nth(verifyDemoIndices[idx])
          .inputValue()
          .catch(() => "NaN")
      );
      const expectedVal = Number(demoValuesInDomOrder[idx]);
      if (!Number.isFinite(actualVal) || Math.abs(actualVal - expectedVal) > 1e-4) {
        throw new Error(
          `Đối chiếu Read-after-Write thất bại: Điểm Demo ô #${idx + 1} (${demoLabelsInDomOrder[idx]}) trên DOM (${actualVal}) không khớp với điểm đã duyệt (${expectedVal}).`
        );
      }
    }
    if (expectedRoboticsRankGrade !== null) {
      const verifyRankIdx = reopenNumLayout.rankInputIdx;
      if (verifyRankIdx === null || verifyRankIdx >= reopenNumCount) {
        throw new Error(
          `Đối chiếu Read-after-Write thất bại: Không tìm thấy ô số Xếp hạng Robotics trên DOM khi mở lại để xác minh giá trị đã duyệt (${expectedRoboticsRankGrade}).`
        );
      }
      const actualRankVal = Number(
        await numberInputs
          .nth(verifyRankIdx)
          .inputValue()
          .catch(() => "NaN")
      );
      if (
        !Number.isFinite(actualRankVal) ||
        Math.round(actualRankVal) !== expectedRoboticsRankGrade
      ) {
        throw new Error(
          `Đối chiếu Read-after-Write thất bại: Số thứ hạng Robotics trên DOM (${actualRankVal}) không khớp giá trị đã duyệt (${expectedRoboticsRankGrade}).`
        );
      }
    }

    // Verify independent server evaluation payload (3 letter parts, 9 competencies, 5 demo scores) (F01)
    let hasVerifiedServerSource = false;
    if (isLiveLms) {
      hasVerifiedServerSource = liveSaveApiConfirmed;
    } else if (reopenAttempted) {
      if (
        reopenPayloadObj &&
        verifyServerEvaluationPayload(
          reopenPayloadObj,
          record,
          compScores,
          demoValuesInDomOrder,
          classId,
          studentId
        )
      ) {
        hasVerifiedServerSource = true;
      } else {
        throw new Error(
          `Đối chiếu Read-after-Write thất bại: Phản hồi tải lại đánh giá Buổi 14 từ máy chủ không đầy đủ dữ liệu cho "${fullName}" (${studentId}).`
        );
      }
    } else if (savePayloadObj) {
      if (
        verifyServerEvaluationPayload(
          savePayloadObj,
          record,
          compScores,
          demoValuesInDomOrder,
          classId,
          studentId
        )
      ) {
        hasVerifiedServerSource = true;
      }
    }

    if (!skipNavigation && !hasVerifiedServerSource) {
      throw new Error(
        `Đối chiếu Read-after-Write thất bại: Không có bằng chứng bản đánh giá Buổi 14 đã lưu từ nguồn máy chủ độc lập cho "${fullName}" (${studentId}).`
      );
    }

    // Close dialog cleanly after verification
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(300);
  }
}
