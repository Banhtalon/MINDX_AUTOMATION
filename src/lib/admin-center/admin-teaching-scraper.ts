import { getDynamicAdminConfig } from "../config";
import { isRoboticsClassCode } from "../db/sqlite";
import { decodeHtmlEntitiesSinglePass } from "../lms/html-text-normalizer";
import { sanitizeErrorMessage } from "../security/secret-redactor";
import {
  LiveTeachingHttpTransport,
  type RemoteTeachingProject,
  type RemoteTeachingStudent,
  type RemoteTeachingTask,
} from "../playwright/teaching-project-service";
import {
  LiveTeachingReportCardHttpTransport,
  type RemoteTeachingExercise,
  type RemoteTeachingScoreRow,
} from "../playwright/teaching-report-card-sync";
import {
  TeachingHttpClient,
  ensureQueueNotStopped,
  resolveTeachingBaseOrigin,
  runWithStopGuard,
} from "../teaching/teaching-http-client";
import type { AdminBlockType } from "./admin-types";

export interface TeachingScheduleClassEntry {
  classCode: string;
  blockType: AdminBlockType;
  instructor: string;
  assistantTeacher: string;
  sessionNumber: number;
  specialEvent: string;
  timeSlot: string;
  rawText: string;
}

export type TeachingChannelComplianceState =
  | "DONE"
  | "IN_WINDOW"
  | "OVERDUE"
  | "UNVERIFIED";

export type TeachingBcnbLayoutKind =
  | "v2_14col"
  | "v1_13col"
  | "legacy_headered"
  | "legacy_positional"
  | "unverified";

export interface TeachingCheckNhanXetEntry {
  classCode: string;
  sessionNumber: number;
  sessionDate: string;
  mainTeacher: string;
  assistantTeacher: string;
  block: string;
  zaloDeadline: string;
  zaloStatus: string;
  lmsDeadline: string;
  lmsStatus: string;
  issueDescription: string;
  teacherNote: string;
  evalStatus: string;
  lmsAttendanceText?: string;
  lmsCommentHint?: string;
  zaloLateFlag?: boolean;
  lmsLateFlag?: boolean;
  zaloChannelState?: TeachingChannelComplianceState;
  lmsChannelState?: TeachingChannelComplianceState;
  bcnbWeekVerified?: boolean;
}

export interface TeachingCheckWeekProofResult {
  verified: boolean;
  mode: "current" | "explicit";
  week: number | null;
  year: number | null;
  isoMonday: string | null;
  isoSunday: string | null;
  selectedWeek: number | null;
  selectedYear: number | null;
  serverWeek: number | null;
  serverYear: number | null;
  currentWeekVar: number | null;
  currentYearVar: number | null;
  topbarWeekTexts: string[];
  currentWeekNoticeText: string;
  hasCurrentWeekResetLink: boolean;
  hasWeekQuery: boolean;
  reasons: string[];
}

export interface VerifyTeachingCheckNhanXetOptions {
  mode?: "current" | "explicit";
  expectedWeek?: number;
  expectedYear?: number;
  requestPath?: string;
  nowMs?: number;
  verifyAgainstVietnamClock?: boolean;
}

export interface TeachingBcnbWeekVerificationSummary {
  currentWeekVerified: boolean;
  prevWeekVerified: boolean;
  currentWeek: number | null;
  currentYear: number | null;
  verifiedAt: string | null;
  unverifiedReasons: string[];
  verifiedWeeks: Array<{
    week: number;
    year: number;
    role: "current" | "previous";
  }>;
}

export interface TeachingCheckNhanXetParseResult {
  rows: TeachingCheckNhanXetEntry[];
  layoutKind: TeachingBcnbLayoutKind;
  columnMappingVerified: boolean;
  columnUnverifiedReason?: string;
  headers: string[];
  bulkSelectColIndex: number;
}

export interface TeachingHocBuEntry {
  classCode: string;
  studentName: string;
  sessionLabel: string;
  teacher: string;
  status: string;
  attendanceStatus?: string;
}

export type TeachingEndpointKey =
  | "students"
  | "exercises"
  | "scores"
  | "project"
  | "tasks";

export interface TeachingPerClassDetail {
  classCode: string;
  students: RemoteTeachingStudent[];
  exercises: RemoteTeachingExercise[];
  scores: RemoteTeachingScoreRow[];
  project: RemoteTeachingProject | null;
  tasks: RemoteTeachingTask[];
  taskProgress: Record<string, number>;
  hasFetchError?: boolean;
  fetchErrors?: string[];
  failedEndpoints?: TeachingEndpointKey[];
}

export interface AdminTeachingCampusSnapshot {
  baseOrigin: string;
  scheduleByClass: Map<string, TeachingScheduleClassEntry>;
  checkRowsByClass: Map<string, TeachingCheckNhanXetEntry[]>;
  makeupRows: TeachingHocBuEntry[];
  makeupByClass: Map<string, TeachingHocBuEntry[]>;
  allMakeupByClass?: Map<string, TeachingHocBuEntry[]>;
  perClassDetails: Map<string, TeachingPerClassDetail>;
  fetchWarnings: string[];
  bcnbWeekVerification?: TeachingBcnbWeekVerificationSummary;
}

export { decodeHtmlEntitiesSinglePass };

function decodeTeachingHtmlEntitiesSinglePass(raw: string): string {
  return String(raw || "").replace(
    /&(?:nbsp|amp|lt|gt|quot|apos|ndash|mdash|minus|#\d+|#x[0-9a-f]+);/gi,
    (entity) => {
      const lower = entity.toLowerCase();
      if (lower === "&ndash;") return "–";
      if (lower === "&mdash;") return "—";
      if (lower === "&minus;") return "−";
      return decodeHtmlEntitiesSinglePass(entity);
    }
  );
}

function decodeHtmlEntities(raw: string): string {
  return decodeTeachingHtmlEntitiesSinglePass(raw).replace(/\s+/g, " ").trim();
}

function stripHtmlTags(raw: string): string {
  return decodeHtmlEntities(
    String(raw || "").replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, " ")
  );
}

function parseAttributesRaw(tagOpen: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let m: RegExpExecArray | null;
  while ((m = attrRegex.exec(tagOpen)) !== null) {
    const key = m[1].toLowerCase();
    if (Object.prototype.hasOwnProperty.call(attrs, key)) continue;
    const val = m[2] ?? m[3] ?? m[4] ?? "";
    attrs[key] = decodeTeachingHtmlEntitiesSinglePass(val);
  }
  return attrs;
}

function parseAttributes(tagOpen: string): Record<string, string> {
  const raw = parseAttributesRaw(tagOpen);
  const normalized: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    normalized[k] = v.replace(/\s+/g, " ").trim();
  }
  return normalized;
}

export function cleanTeacherPlaceholder(raw: string): string {
  const clean = String(raw || "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  if (
    /^(?:không\s*có|không|none|null|n\/a|n\.a\.?|chưa\s*có|chưa\s*phân\s*công|[-—–―−]+(?:\s*[-—–―−]+)*)$/i.test(
      clean
    )
  ) {
    return "";
  }
  return clean;
}

function resolveBlockFromHint(rawBlock: string, classCode: string): AdminBlockType {
  const b = String(rawBlock || "").trim().toUpperCase();
  if (b.includes("ROBOT")) return "ROBOTICS";
  if (b.includes("COD")) return "CODING";
  return isRoboticsClassCode(classCode) ? "ROBOTICS" : "CODING";
}

function normalizeSpecialEvent(raw: string): string {
  const clean = String(raw || "").trim().toUpperCase();
  if (!clean) return "";
  if (clean.includes("KHAI")) return "KHAI_GIANG";
  if (clean.includes("CP1") || clean.includes("CHECKPOINT 1")) return "CP1";
  if (clean.includes("CP2") || clean.includes("CHECKPOINT 2")) return "CP2";
  if (clean.includes("DEMO") || clean.includes("SPCK")) return "DEMO";
  return clean;
}

function findHtmlTagEnd(src: string, tagStart: number, limit: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = tagStart + 1; i < limit; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function extractBalancedElementRange(
  src: string,
  tagName: string,
  startIndex: number,
  hardEndLimit: number
): { outerEnd: number; innerStart: number; innerEnd: number } | null {
  const limit = Math.min(src.length, hardEndLimit);
  const firstTagEnd = findHtmlTagEnd(src, startIndex, limit);
  if (firstTagEnd < 0) return null;
  if (src[firstTagEnd - 1] === "/") {
    return {
      outerEnd: firstTagEnd + 1,
      innerStart: firstTagEnd + 1,
      innerEnd: firstTagEnd + 1,
    };
  }
  const tagRe = new RegExp(`<\\/?${tagName}(?=\\s|>|\\/)`, "gi");
  tagRe.lastIndex = firstTagEnd + 1;
  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(src)) !== null) {
    if (m.index >= limit) break;
    const tagEnd = findHtmlTagEnd(src, m.index, limit);
    if (tagEnd < 0) break;
    const isClose = m[0].startsWith("</");
    const isSelfClosing = !isClose && src[tagEnd - 1] === "/";
    if (!isClose && !isSelfClosing) {
      depth++;
    } else if (isClose) {
      depth--;
      if (depth <= 0) {
        return {
          outerEnd: tagEnd + 1,
          innerStart: firstTagEnd + 1,
          innerEnd: m.index,
        };
      }
    }
    tagRe.lastIndex = tagEnd + 1;
  }
  return null;
}

function extractBalancedDivChunk(
  src: string,
  startIndex: number,
  hardEndLimit: number
): string {
  const range = extractBalancedElementRange(src, "div", startIndex, hardEndLimit);
  if (range) {
    return src.slice(startIndex, range.outerEnd);
  }
  return src.slice(startIndex, Math.min(src.length, hardEndLimit));
}

function trimTrailingScheduleFieldNoise(raw: string): string {
  return String(raw || "")
    .replace(
      /\s*(?:Giờ\s*học\s*:|Sĩ\s*số|GV\s*chính|GV\s*:|🕒|[|\n])[\s\S]*$/i,
      ""
    )
    .trim();
}

function extractStructuredScheduleField(
  cardHtml: string,
  labelOnlyRe: RegExp,
  inlineLabelValueRe: RegExp
): { found: boolean; value: string } {
  // Pass 1: Paired label + value sibling tags (e.g. D+ 1.2 <span class="detail-label">Trợ giảng:</span><span class="detail-value">...</span>)
  const labelOpenRe = /<(span|strong|b|label|dt)\b/gi;
  let lm: RegExpExecArray | null;
  while ((lm = labelOpenRe.exec(cardHtml)) !== null) {
    const labelTag = lm[1].toLowerCase();
    const labelRange = extractBalancedElementRange(
      cardHtml,
      labelTag,
      lm.index,
      cardHtml.length
    );
    if (!labelRange) continue;
    const labelText = stripHtmlTags(
      cardHtml.slice(labelRange.innerStart, labelRange.innerEnd)
    );
    if (!labelOnlyRe.test(labelText)) continue;

    const afterLabel = cardHtml.slice(labelRange.outerEnd);
    const valOpenMatch = afterLabel.match(
      /^\s*(?:[:\-]\s*)?<(span|div|dd|p|strong|b|small|em|a)\b/i
    );
    if (valOpenMatch) {
      const valTag = valOpenMatch[1].toLowerCase();
      const valStart =
        labelRange.outerEnd + valOpenMatch[0].lastIndexOf("<");
      const valRange = extractBalancedElementRange(
        cardHtml,
        valTag,
        valStart,
        cardHtml.length
      );
      if (valRange) {
        const valText = trimTrailingScheduleFieldNoise(
          stripHtmlTags(cardHtml.slice(valRange.innerStart, valRange.innerEnd))
        );
        return { found: true, value: valText };
      }
    }
  }

  // Pass 2: Legacy leaf block elements (e.g. <div>Trợ giảng: TA Một</div> or <div class="detail-item">...</div>)
  const leafBlockRe = /<(div|p|li)\b[^>]*>((?:(?!<\/?\1\b)[\s\S])*?)<\/\1>/gi;
  let bm: RegExpExecArray | null;
  while ((bm = leafBlockRe.exec(cardHtml)) !== null) {
    const blockText = stripHtmlTags(bm[2]);
    const inlineMatch = blockText.match(inlineLabelValueRe);
    if (inlineMatch) {
      return {
        found: true,
        value: trimTrailingScheduleFieldNoise(inlineMatch[1] || ""),
      };
    }
  }

  return { found: false, value: "" };
}

function normalizeScheduleTimeSlot(raw: string): string {
  const clean = String(raw || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const withSeconds = clean.match(
    /^(\d{1,2}[:h]\d{2}):\d{2}\s*[-–—−]\s*(\d{1,2}[:h]\d{2}):\d{2}$/i
  );
  if (withSeconds) {
    return `${withSeconds[1]} - ${withSeconds[2]}`;
  }
  return clean;
}

/**
 * Parses `index.php` weekly schedule cards (`div.regular-class`).
 */
export function parseTeachingWeeklyScheduleHtml(
  html: string
): TeachingScheduleClassEntry[] {
  const out: TeachingScheduleClassEntry[] = [];
  const src = stripScriptAndStyleBlocks(html).replace(/<!--[\s\S]*?-->/g, " ");
  if (!src.trim()) return out;

  const openDivRegex =
    /<div\b[^>]*class\s*=\s*["'][^"']*\bregular-class\b[^"']*["'][^>]*>/gi;
  const matches: Array<{ index: number; tag: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = openDivRegex.exec(src)) !== null) {
    matches.push({ index: m.index, tag: m[0] });
  }

  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index;
    const hardEndLimit =
      i + 1 < matches.length
        ? matches[i + 1].index
        : Math.min(src.length, start + 6000);
    const chunk = extractBalancedDivChunk(src, start, hardEndLimit);
    const attrs = parseAttributes(matches[i].tag);
    const plain = stripHtmlTags(chunk);

    const codeAttr = attrs["data-class-code"] || attrs["data-class"] || "";
    const codeRegex = /\b(?:VT|205ALHP|KIND|TEENS|PRE|ARM|SEMI)[A-Z0-9_-]{2,40}\b/i;
    const codeMatch = plain.match(codeRegex);
    const classCode = (codeAttr || codeMatch?.[0] || "").trim().toUpperCase();
    if (!classCode) continue;

    const rawSession =
      attrs["data-session-number"] ||
      attrs["data-session"] ||
      (plain.match(/Buổi\s*[:#]?\s*(\d{1,2})/i)?.[1] ?? "0");
    const sessionNumber = Number.parseInt(String(rawSession), 10) || 0;

    const attrInstructor = cleanTeacherPlaceholder(
      attrs["data-instructor"] || attrs["data-teacher"] || ""
    );
    const structuredInstructor = attrInstructor
      ? { found: true, value: attrInstructor }
      : extractStructuredScheduleField(
          chunk,
          /^(?:[^\p{L}\p{N}]*)?(?:GV\s*chính|Giảng\s*viên\s*chính|Giảng\s*viên|GV)\s*[:\-]?$/iu,
          /^(?:[^\p{L}\p{N}]*)?(?:GV\s*chính|Giảng\s*viên\s*chính|Giảng\s*viên|GV)\s*[:\-]\s*([\s\S]*)$/iu
        );
    const rawInstructor = structuredInstructor.found
      ? structuredInstructor.value
      : plain.match(
          /\b(?:GV\s*chính|GV)\s*[:\-]\s*([^|\n,]*?)(?=\s*(?:Trợ\s*giảng\s*[:\-]|TA\s*[:\-]|Giờ\s*học\s*:|Sĩ\s*số|🕒|[|\n,]|$))/i
        )?.[1] || "";
    const instructor = cleanTeacherPlaceholder(rawInstructor);

    const attrTaClean = cleanTeacherPlaceholder(
      attrs["data-ta"] || attrs["data-assistant"] || attrs["data-ast-instructor"] || ""
    );
    const structuredTa = attrTaClean
      ? { found: true, value: attrTaClean }
      : extractStructuredScheduleField(
          chunk,
          /^(?:[^\p{L}\p{N}]*)?(?:Trợ\s*giảng|TA)\s*[:\-]?$/iu,
          /^(?:[^\p{L}\p{N}]*)?(?:Trợ\s*giảng|TA)\s*[:\-]\s*([\s\S]*)$/iu
        );
    const rawTa = structuredTa.found
      ? structuredTa.value
      : plain.match(
          /\b(?:Trợ\s*giảng|TA)\s*[:\-]\s*([^|\n,]*?)(?=\s*(?:Giờ\s*học\s*:|Sĩ\s*số|GV\s*chính|GV\s*:|🕒|[|\n,]|$))/i
        )?.[1] || "";
    const assistantTeacher = cleanTeacherPlaceholder(rawTa);

    const timeMatch = plain.match(
      /\b(\d{1,2}[:h]\d{2})(?::\d{2})?\s*[-–—−]\s*(\d{1,2}[:h]\d{2})(?::\d{2})?\b/i
    );
    const parsedTime = timeMatch ? `${timeMatch[1]} - ${timeMatch[2]}` : "";
    const attrTime = normalizeScheduleTimeSlot(
      attrs["data-time"] || attrs["data-time-slot"] || ""
    );
    const timeSlot = (attrTime || parsedTime).trim();

    out.push({
      classCode,
      blockType: resolveBlockFromHint(attrs["data-block"] || "", classCode),
      instructor,
      assistantTeacher,
      sessionNumber,
      specialEvent: normalizeSpecialEvent(attrs["data-special-event"] || ""),
      timeSlot,
      rawText: plain.slice(0, 240),
    });
  }

  return out;
}

interface TableCellSnapshot {
  text: string;
  html: string;
  attrs: Record<string, string>;
  colspan: number;
  rowspan: number;
}

interface DetailedTableRow {
  trAttrs: Record<string, string>;
  cells: TableCellSnapshot[];
  effectiveColSpan: number;
  hasColspanGt1: boolean;
  hasRowspanGt1: boolean;
  hasInvalidSpan: boolean;
  hasMixedThCell: boolean;
}

function parseTableCellSpanAttr(
  raw: string | undefined,
  maxVal: number
): { value: number; valid: boolean } {
  if (raw === undefined) return { value: 1, valid: true };
  const trimmed = raw.trim();
  if (!trimmed) return { value: 1, valid: true };
  if (!/^[0-9]+$/.test(trimmed)) return { value: 1, valid: false };
  const n = Number.parseInt(trimmed, 10);
  if (n >= 1 && n <= maxVal) return { value: n, valid: true };
  return { value: n, valid: false };
}

function stripScriptAndStyleBlocks(html: string): string {
  return String(html || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
}

function extractTableRowsDetailed(html: string): DetailedTableRow[] {
  const cleanHtml = stripScriptAndStyleBlocks(html)
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<thead\b[^>]*>[\s\S]*?<\/thead>/gi, " ")
    .replace(/<tfoot\b[^>]*>[\s\S]*?<\/tfoot>/gi, " ");
  const rows: DetailedTableRow[] = [];
  const rowRegex = /<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRegex.exec(cleanHtml)) !== null) {
    const trTag = rowMatch[1] || "";
    const rowHtml = rowMatch[2] || "";
    if (!/<td\b/i.test(rowHtml)) continue;
    const trAttrs = parseAttributesRaw(trTag);
    const hasMixedThCell = /<th\b/i.test(rowHtml);
    const cells: TableCellSnapshot[] = [];
    let effectiveColSpan = 0;
    let hasColspanGt1 = false;
    let hasRowspanGt1 = false;
    let hasInvalidSpan = false;
    const cellRegex = /<td\b([^>]*)>([\s\S]*?)<\/td>/gi;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRegex.exec(rowHtml)) !== null) {
      const tdTag = cellMatch[1] || "";
      const innerHtml = cellMatch[2] || "";
      const cellAttrs = parseAttributesRaw(tdTag);
      const colSpanInfo = parseTableCellSpanAttr(cellAttrs["colspan"], 50);
      const rowSpanInfo = parseTableCellSpanAttr(cellAttrs["rowspan"], 20);
      if (!colSpanInfo.valid || !rowSpanInfo.valid) hasInvalidSpan = true;
      if (colSpanInfo.value > 1) hasColspanGt1 = true;
      if (rowSpanInfo.value > 1) hasRowspanGt1 = true;
      effectiveColSpan += colSpanInfo.valid ? colSpanInfo.value : 1;
      cells.push({
        text: stripHtmlTags(innerHtml),
        html: innerHtml,
        attrs: cellAttrs,
        colspan: colSpanInfo.value,
        rowspan: rowSpanInfo.value,
      });
    }
    if (cells.length > 0) {
      rows.push({
        trAttrs,
        cells,
        effectiveColSpan,
        hasColspanGt1,
        hasRowspanGt1,
        hasInvalidSpan,
        hasMixedThCell,
      });
    }
  }
  return rows;
}

function extractTableRowsText(html: string): string[][] {
  return extractTableRowsDetailed(html).map((row) =>
    row.cells.map((cell) => cell.text)
  );
}

function foldVietnameseText(raw: string): string {
  return decodeTeachingHtmlEntitiesSinglePass(String(raw || ""))
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .replace(/[\u00a0\s]+/g, " ")
    .trim();
}

const DEADLINE_MIN_MS = Date.UTC(2020, 0, 1);
const DEADLINE_MAX_MS = Date.UTC(2100, 0, 1);

type ParsedChannelDeadline =
  | { kind: "ok"; deadlineMs: number; isPast: boolean }
  | { kind: "missing" }
  | { kind: "unparseable"; reason: string }
  | { kind: "contradictory"; reason: string };

function isValidTimeHms(hh: number, mm: number, ss: number = 0): boolean {
  return (
    Number.isInteger(hh) &&
    Number.isInteger(mm) &&
    Number.isInteger(ss) &&
    hh >= 0 &&
    hh <= 23 &&
    mm >= 0 &&
    mm <= 59 &&
    ss >= 0 &&
    ss <= 59
  );
}

function parseVietnameseDeadlineTextMs(
  rawText: string
): { kind: "missing" | "unparseable" | "contradictory" | "ok"; deadlineMs?: number; reason?: string } {
  const clean = decodeTeachingHtmlEntitiesSinglePass(String(rawText || ""))
    .replace(/[\u00a0\s]+/g, " ")
    .trim();
  if (
    !clean ||
    /^(?:[-—–―−]+|n\/a|none|null|chưa\s*có)$/i.test(clean)
  ) {
    return { kind: "missing" };
  }

  const foundMs = new Set<number>();
  let hadInvalidToken = false;
  let masked = clean;

  const vnLocalToUtcMs = (
    yyyy: number,
    mo: number,
    dd: number,
    hh: number,
    mi: number,
    ss: number,
    ms: number = 0
  ): number | null => {
    if (!isValidCalendarDmy(dd, mo, yyyy) || !isValidTimeHms(hh, mi, ss)) {
      hadInvalidToken = true;
      return null;
    }
    const utcMs = Date.UTC(yyyy, mo - 1, dd, hh, mi, ss, ms) - 7 * 3600_000;
    if (!Number.isFinite(utcMs) || utcMs < DEADLINE_MIN_MS || utcMs > DEADLINE_MAX_MS) {
      hadInvalidToken = true;
      return null;
    }
    return utcMs;
  };

  // 1. ISO-8601 datetime (with optional explicit offset/Z; naive treated as VN UTC+7)
  masked = masked.replace(
    /(?<![0-9])([0-9]{4})-([0-9]{1,2})-([0-9]{1,2})[T\s]([0-9]{1,2}):([0-9]{2})(?::([0-9]{2}))?(Z|[+-][0-9]{2}:?[0-9]{2})?(?![0-9])/gi,
    (_full, yS, mS, dS, hS, miS, sS, tz) => {
      const yyyy = Number.parseInt(yS, 10);
      const mo = Number.parseInt(mS, 10);
      const dd = Number.parseInt(dS, 10);
      const hh = Number.parseInt(hS, 10);
      const mi = Number.parseInt(miS, 10);
      const ss = sS ? Number.parseInt(sS, 10) : 0;
      if (!isValidCalendarDmy(dd, mo, yyyy) || !isValidTimeHms(hh, mi, ss)) {
        hadInvalidToken = true;
        return " ";
      }
      if (tz) {
        const pad2 = (n: number) => String(n).padStart(2, "0");
        const normTz =
          tz.toUpperCase() === "Z"
            ? "Z"
            : tz.includes(":")
            ? tz
            : `${tz.slice(0, 3)}:${tz.slice(3)}`;
        const parsed = Date.parse(
          `${yyyy}-${pad2(mo)}-${pad2(dd)}T${pad2(hh)}:${pad2(mi)}:${pad2(ss)}${normTz}`
        );
        if (Number.isFinite(parsed) && parsed >= DEADLINE_MIN_MS && parsed <= DEADLINE_MAX_MS) {
          foundMs.add(parsed);
        } else {
          hadInvalidToken = true;
        }
      } else {
        const ms = vnLocalToUtcMs(yyyy, mo, dd, hh, mi, ss);
        if (ms !== null) foundMs.add(ms);
      }
      return " ";
    }
  );

  // 2. Time-first VN datetime: HH:MM(:SS)? DD/MM/YYYY
  masked = masked.replace(
    /(?<![0-9])([0-9]{1,2}):([0-9]{2})(?::([0-9]{2}))?\s*(?:[-–—,|]\s*)?([0-9]{1,2})[/.-]([0-9]{1,2})[/.-]([0-9]{4})(?![0-9])/g,
    (_full, hS, miS, sS, dS, mS, yS) => {
      const ms = vnLocalToUtcMs(
        Number.parseInt(yS, 10),
        Number.parseInt(mS, 10),
        Number.parseInt(dS, 10),
        Number.parseInt(hS, 10),
        Number.parseInt(miS, 10),
        sS ? Number.parseInt(sS, 10) : 0
      );
      if (ms !== null) foundMs.add(ms);
      return " ";
    }
  );

  // 3. Date-first VN datetime: DD/MM/YYYY HH:MM(:SS)?
  masked = masked.replace(
    /(?<![0-9])([0-9]{1,2})[/.-]([0-9]{1,2})[/.-]([0-9]{4})\s*(?:[-–—,|@]\s*)?([0-9]{1,2}):([0-9]{2})(?::([0-9]{2}))?(?![0-9])/g,
    (_full, dS, mS, yS, hS, miS, sS) => {
      const ms = vnLocalToUtcMs(
        Number.parseInt(yS, 10),
        Number.parseInt(mS, 10),
        Number.parseInt(dS, 10),
        Number.parseInt(hS, 10),
        Number.parseInt(miS, 10),
        sS ? Number.parseInt(sS, 10) : 0
      );
      if (ms !== null) foundMs.add(ms);
      return " ";
    }
  );

  // 4. Bare full date DD/MM/YYYY (end of VN day 23:59:59.999 +07:00)
  masked = masked.replace(
    /(?<![0-9])([0-9]{1,2})[/.-]([0-9]{1,2})[/.-]([0-9]{4})(?![0-9])/g,
    (_full, dS, mS, yS) => {
      const ms = vnLocalToUtcMs(
        Number.parseInt(yS, 10),
        Number.parseInt(mS, 10),
        Number.parseInt(dS, 10),
        23,
        59,
        59,
        999
      );
      if (ms !== null) foundMs.add(ms);
      return " ";
    }
  );

  // 5. Bare ISO date YYYY-MM-DD (end of VN day 23:59:59.999 +07:00)
  masked = masked.replace(
    /(?<![0-9])([0-9]{4})-([0-9]{1,2})-([0-9]{1,2})(?![0-9])/g,
    (_full, yS, mS, dS) => {
      const ms = vnLocalToUtcMs(
        Number.parseInt(yS, 10),
        Number.parseInt(mS, 10),
        Number.parseInt(dS, 10),
        23,
        59,
        59,
        999
      );
      if (ms !== null) foundMs.add(ms);
      return " ";
    }
  );

  if (hadInvalidToken) {
    return { kind: "unparseable", reason: "Ngày/giờ hạn không hợp lệ" };
  }
  if (foundMs.size === 0) {
    return { kind: "unparseable", reason: "Không nhận diện được mốc hạn" };
  }
  if (foundMs.size > 1) {
    return { kind: "contradictory", reason: "Nhiều mốc hạn khác nhau trong cùng một ô" };
  }
  const [deadlineMs] = Array.from(foundMs);
  return { kind: "ok", deadlineMs };
}

function parseTeachingChannelDeadline(
  deadlineCell: TableCellSnapshot | undefined,
  nowMs: number
): ParsedChannelDeadline {
  if (!deadlineCell) return { kind: "missing" };

  // 1. Inspect all data-deadline attributes in the channel's own deadline cell
  const epochValues = new Set<number>();
  let invalidEpochAttr = false;
  const epochRegex = /\bdata-deadline\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let em: RegExpExecArray | null;
  while ((em = epochRegex.exec(deadlineCell.html || "")) !== null) {
    const rawVal = (em[1] ?? em[2] ?? em[3] ?? "").trim();
    if (!rawVal) continue;
    if (!/^[0-9]{9,13}$/.test(rawVal)) {
      invalidEpochAttr = true;
      continue;
    }
    const rawNum = Number(rawVal);
    const ms = rawNum > 1e11 ? rawNum : rawNum * 1000;
    if (!Number.isFinite(ms) || ms < DEADLINE_MIN_MS || ms > DEADLINE_MAX_MS) {
      invalidEpochAttr = true;
      continue;
    }
    epochValues.add(ms);
  }
  if (invalidEpochAttr) {
    return { kind: "unparseable", reason: "Thuộc tính data-deadline không hợp lệ" };
  }
  if (epochValues.size > 1) {
    return { kind: "contradictory", reason: "Nhiều giá trị data-deadline mâu thuẫn" };
  }
  const epochMs = epochValues.size === 1 ? Array.from(epochValues)[0] : null;

  // 2. Inspect clean visible deadline text (excluding .cnx-approved-time and .countdown)
  const cleanText = extractCleanDeadlineText(deadlineCell);
  const textParsed = parseVietnameseDeadlineTextMs(cleanText);
  if (textParsed.kind === "contradictory") {
    return { kind: "contradictory", reason: textParsed.reason || "Mốc hạn hiển thị mâu thuẫn" };
  }
  if (textParsed.kind === "unparseable") {
    return { kind: "unparseable", reason: textParsed.reason || "Không đọc được mốc hạn hiển thị" };
  }
  const textMs = textParsed.kind === "ok" && typeof textParsed.deadlineMs === "number"
    ? textParsed.deadlineMs
    : null;

  // 3. Reconcile data-deadline epoch vs visible text (fail closed if they disagree on overdue vs in-window)
  if (epochMs !== null && textMs !== null) {
    const epochPast = epochMs < nowMs;
    const textPast = textMs < nowMs;
    if (epochPast !== textPast) {
      return {
        kind: "contradictory",
        reason: "Mâu thuẫn quá hạn/còn hạn giữa data-deadline và chữ hạn hiển thị",
      };
    }
    return { kind: "ok", deadlineMs: epochMs, isPast: epochPast };
  }
  if (epochMs !== null) {
    return { kind: "ok", deadlineMs: epochMs, isPast: epochMs < nowMs };
  }
  if (textMs !== null) {
    return { kind: "ok", deadlineMs: textMs, isPast: textMs < nowMs };
  }
  return { kind: "missing" };
}

function isBulkSelectCheckboxTag(inputTag: string): boolean {
  const attrs = parseAttributes(inputTag);
  const id = (attrs["id"] || "").toLowerCase();
  const cls = (attrs["class"] || "").toLowerCase();
  return (
    id === "selectallclasses" ||
    /\bemail-class-checkbox\b/.test(cls) ||
    /\bselect-all-classes\b/.test(cls)
  );
}

function resolveCheckColumnStatus(
  statusCell: TableCellSnapshot | undefined,
  deadlineCell: TableCellSnapshot | undefined,
  nowMs: number,
  trLateFlag: boolean = false
): { status: string; state: TeachingChannelComplianceState } {
  if (!statusCell) {
    return { status: "", state: "UNVERIFIED" };
  }

  // Extract channel checkboxes ONLY (never read hidden inputs or col 0 .email-class-checkbox)
  const inputTags = statusCell.html.match(/<input\b[^>]*>/gi) || [];
  const checkboxTags = inputTags.filter((tag) => {
    if (isBulkSelectCheckboxTag(tag)) return false;
    const attrs = parseAttributes(tag);
    const typeVal = (attrs["type"] || "").toLowerCase();
    return typeVal === "checkbox";
  });

  if (checkboxTags.length > 0) {
    const checkedStates = new Set<boolean>();
    for (const inputTag of checkboxTags) {
      const innerAttrs = inputTag.replace(/^<input\b/i, "").replace(/\/?>$/, "");
      const { attrs: tagAttrs, booleans } = parseTagAttrsAndBooleans(innerAttrs);
      if (booleans.has("checked")) {
        const checkedVal = (tagAttrs.get("checked") || "").trim().toLowerCase();
        if (checkedVal === "false" || checkedVal === "0") {
          return { status: "Chưa xác minh", state: "UNVERIFIED" };
        }
        checkedStates.add(true);
      } else {
        checkedStates.add(false);
      }
    }
    if (checkedStates.size > 1) {
      return { status: "Chưa xác minh", state: "UNVERIFIED" };
    }
    const isChecked = checkedStates.has(true);
    // Completed (whether on time or late) -> DONE
    if (isChecked) {
      return { status: "Đã hoàn thành", state: "DONE" };
    }
    // Unchecked + channel's OWN late flag true -> OVERDUE
    if (trLateFlag) {
      return { status: "Chưa hoàn thành (Quá hạn)", state: "OVERDUE" };
    }
    // Unchecked + channel's OWN deadline cell evaluation ONLY (never shared row evalStatus!)
    const deadlineEval = parseTeachingChannelDeadline(deadlineCell, nowMs);
    if (deadlineEval.kind !== "ok") {
      return { status: "Chưa xác minh", state: "UNVERIFIED" };
    }
    if (deadlineEval.isPast) {
      return { status: "Chưa hoàn thành (Quá hạn)", state: "OVERDUE" };
    }
    return { status: "Chưa hoàn thành", state: "IN_WINDOW" };
  }

  // Legacy text-only status cell (no checkbox input)
  const text = statusCell.text.trim();
  const lower = text.toLowerCase();
  if (!lower || /^(?:[-—–―−]+|chưa\s*xác\s*minh|unverified|chưa\s*có\s*dữ\s*liệu)$/i.test(lower)) {
    return { status: text, state: "UNVERIFIED" };
  }
  if (/^(?:đã\s*hoàn\s*thành|hoàn\s*thành|đã\s*nộp|đúng\s*hạn|đạt|ok|done|completed)\b/i.test(lower)) {
    return { status: text, state: "DONE" };
  }
  if (/quá\s*hạn|muộn|trễ|thiếu|overdue|late|missing|chưa\s*đạt/i.test(lower)) {
    return { status: text, state: "OVERDUE" };
  }
  if (/còn\s*hạn|trong\s*hạn/i.test(lower)) {
    return { status: text, state: "IN_WINDOW" };
  }
  if (/chưa\s*(?:hoàn\s*thành|nộp|kiểm\s*tra)/i.test(lower)) {
    if (trLateFlag) return { status: text, state: "OVERDUE" };
    const deadlineEval = parseTeachingChannelDeadline(deadlineCell, nowMs);
    if (deadlineEval.kind !== "ok") return { status: text, state: "UNVERIFIED" };
    return { status: text, state: deadlineEval.isPast ? "OVERDUE" : "IN_WINDOW" };
  }
  return { status: text, state: "UNVERIFIED" };
}

export function cleanCheckPlaceholder(text: string): string {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (
    /^\+?\s*(?:ghi\s*chú\s*qc|gv\s*(?:nhập\s*)?giải\s*trình|thêm\s*ghi\s*chú|[-—–]+)\s*$/i.test(
      clean
    )
  ) {
    return "";
  }
  return clean;
}

export function parseTeachingJsonNoteAttr(
  rawAttr: string | undefined
): string | null {
  if (rawAttr === undefined) return null;
  const trimmed = rawAttr.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === "string") {
      return cleanCheckPlaceholder(parsed.replace(/\s+/g, " ").trim());
    }
    return null;
  } catch {
    return null;
  }
}

function getIsoWeeksInYear(year: number): number {
  // Dec 28 is always in the last ISO week of its calendar year (52 or 53)
  const dec28 = Date.UTC(year, 11, 28);
  const jan4 = Date.UTC(year, 0, 4);
  const jan4Dow = (new Date(jan4).getUTCDay() + 6) % 7;
  const week1Mon = jan4 - jan4Dow * 86400000;
  return Math.floor((dec28 - week1Mon) / (7 * 86400000)) + 1;
}

export interface IsoWeekDateRange {
  week: number;
  year: number;
  mondayIso: string;
  sundayIso: string;
  mondayYear: number;
  sundayYear: number;
}

export function getIsoWeekDateRange(
  year: number,
  week: number
): IsoWeekDateRange | null {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(week) ||
    year <= 2000 ||
    year > 2100 ||
    week < 1 ||
    week > getIsoWeeksInYear(year)
  ) {
    return null;
  }
  const jan4 = Date.UTC(year, 0, 4);
  const jan4Dow = (new Date(jan4).getUTCDay() + 6) % 7;
  const week1MonMs = jan4 - jan4Dow * 86400000;
  const monMs = week1MonMs + (week - 1) * 7 * 86400000;
  const sunMs = monMs + 6 * 86400000;
  const mon = new Date(monMs);
  const sun = new Date(sunMs);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const mondayIso = `${mon.getUTCFullYear()}-${pad2(mon.getUTCMonth() + 1)}-${pad2(mon.getUTCDate())}`;
  const sundayIso = `${sun.getUTCFullYear()}-${pad2(sun.getUTCMonth() + 1)}-${pad2(sun.getUTCDate())}`;
  return {
    week,
    year,
    mondayIso,
    sundayIso,
    mondayYear: mon.getUTCFullYear(),
    sundayYear: sun.getUTCFullYear(),
  };
}

export function getPreviousIsoWeek(
  week: number,
  year: number
): { week: number; year: number } | null {
  if (!getIsoWeekDateRange(year, week)) return null;
  if (week > 1) return { week: week - 1, year };
  const prevYear = year - 1;
  return { week: getIsoWeeksInYear(prevYear), year: prevYear };
}

export function getVietnamIsoWeek(nowMs: number = Date.now()): {
  week: number;
  year: number;
  dateIso: string;
} {
  const vn = new Date(nowMs + 7 * 3600_000);
  const y = vn.getUTCFullYear();
  const m = vn.getUTCMonth() + 1;
  const d = vn.getUTCDate();
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const dateIso = `${y}-${pad2(m)}-${pad2(d)}`;
  const utcDate = new Date(Date.UTC(y, m - 1, d));
  const dayNum = utcDate.getUTCDay() || 7;
  utcDate.setUTCDate(utcDate.getUTCDate() + 4 - dayNum);
  const isoYear = utcDate.getUTCFullYear();
  const yearStart = Date.UTC(isoYear, 0, 1);
  const isoWeek = Math.ceil(((utcDate.getTime() - yearStart) / 86400000 + 1) / 7);
  return { week: isoWeek, year: isoYear, dateIso };
}

function stripJsCommentsSimple(src: string): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1] || "";
    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += "\n";
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
        out += " ";
      }
      continue;
    }
    if (inSingle) {
      out += ch;
      if (ch === "\\" && i + 1 < src.length) {
        out += src[++i];
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === "\\" && i + 1 < src.length) {
        out += src[++i];
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inTemplate) {
      out += ch;
      if (ch === "\\" && i + 1 < src.length) {
        out += src[++i];
      } else if (ch === "`") {
        inTemplate = false;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "`") inTemplate = true;
    out += ch;
  }
  return out;
}

function extractInlineScriptWeekVars(html: string): {
  serverWeek: number | null;
  serverYear: number | null;
  currentWeekVar: number | null;
  currentYearVar: number | null;
  conflicts: string[];
} {
  const withoutHtmlComments = String(html || "").replace(/<!--[\s\S]*?-->/g, " ");
  const scriptChunks: string[] = [];
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let sm: RegExpExecArray | null;
  while ((sm = scriptRe.exec(withoutHtmlComments)) !== null) {
    const tagAttrs = parseAttributesRaw(sm[1] || "");
    const scriptType = (tagAttrs["type"] || "").trim().toLowerCase();
    if (
      scriptType &&
      scriptType !== "text/javascript" &&
      scriptType !== "application/javascript" &&
      scriptType !== "module" &&
      scriptType !== "application/ecmascript" &&
      scriptType !== "text/ecmascript"
    ) {
      continue;
    }
    scriptChunks.push(stripJsCommentsSimple(sm[2] || ""));
  }
  const source = scriptChunks.join("\n");
  const conflicts: string[] = [];

  const readUniqueVar = (name: string): number | null => {
    const re = new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*([0-9]+)(?![0-9])`, "g");
    const vals = new Set<number>();
    let m: RegExpExecArray | null;
    while ((m = re.exec(source)) !== null) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isInteger(n)) vals.add(n);
    }
    if (vals.size > 1) {
      conflicts.push(`Xung đột nhiều khai báo script ${name}`);
      return null;
    }
    return vals.size === 1 ? Array.from(vals)[0] : null;
  };

  return {
    serverWeek: readUniqueVar("selectedWeek"),
    serverYear: readUniqueVar("selectedYear"),
    currentWeekVar: readUniqueVar("currentWeek"),
    currentYearVar: readUniqueVar("currentYear"),
    conflicts,
  };
}

function extractUnconditionalCssHiddenSelectors(html: string): {
  hiddenIds: Set<string>;
  hiddenClasses: Set<string>;
} {
  const hiddenIds = new Set<string>();
  const hiddenClasses = new Set<string>();
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let sm: RegExpExecArray | null;
  while ((sm = styleRe.exec(String(html || ""))) !== null) {
    const rawCss = (sm[1] || "").replace(/\/\*[\s\S]*?\*\//g, " ");
    // Walk top-level CSS blocks, skipping @media/@supports/@keyframes conditional blocks
    let i = 0;
    while (i < rawCss.length) {
      const braceIdx = rawCss.indexOf("{", i);
      if (braceIdx < 0) break;
      const prelude = rawCss.slice(i, braceIdx).trim();
      let depth = 1;
      let j = braceIdx + 1;
      while (j < rawCss.length && depth > 0) {
        if (rawCss[j] === "{") depth++;
        else if (rawCss[j] === "}") depth--;
        j++;
      }
      const body = rawCss.slice(braceIdx + 1, Math.max(braceIdx + 1, j - 1));
      i = j;
      if (!prelude || prelude.startsWith("@")) continue;
      if (isCssDeclarationsHidden(body)) {
        for (const selRaw of prelude.split(",")) {
          const sel = selRaw.trim();
          const idMatch = sel.match(/^#([a-zA-Z0-9_-]+)$/);
          if (idMatch) hiddenIds.add(idMatch[1].toLowerCase());
          const clsMatch = sel.match(/^\.([a-zA-Z0-9_-]+)$/);
          if (clsMatch) hiddenClasses.add(clsMatch[1].toLowerCase());
        }
      }
    }
  }
  return { hiddenIds, hiddenClasses };
}

function isCssDeclarationsHidden(styleText: string): boolean {
  const clean = String(styleText || "").replace(/\/\*[\s\S]*?\*\//g, " ");
  for (const decl of clean.split(";")) {
    const colonIdx = decl.indexOf(":");
    if (colonIdx < 0) continue;
    const prop = decl.slice(0, colonIdx).trim().toLowerCase();
    const val = decl
      .slice(colonIdx + 1)
      .replace(/!important/gi, "")
      .trim()
      .toLowerCase();
    if (prop === "display" && val === "none") return true;
    if (prop === "visibility" && (val === "hidden" || val === "collapse")) return true;
  }
  return false;
}

function parseTagAttrsAndBooleans(tagInner: string): {
  attrs: Map<string, string>;
  booleans: Set<string>;
} {
  const attrs = new Map<string, string>();
  const booleans = new Set<string>();
  let i = 0;
  const len = tagInner.length;
  while (i < len) {
    while (i < len && /[\s/]/.test(tagInner[i])) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(tagInner[i])) i++;
    const name = tagInner.slice(nameStart, i).toLowerCase();
    if (!name) {
      i++;
      continue;
    }
    while (i < len && /\s/.test(tagInner[i])) i++;
    if (i < len && tagInner[i] === "=") {
      i++;
      while (i < len && /\s/.test(tagInner[i])) i++;
      let val = "";
      if (i < len && (tagInner[i] === '"' || tagInner[i] === "'")) {
        const quote = tagInner[i++];
        const valStart = i;
        while (i < len && tagInner[i] !== quote) i++;
        val = tagInner.slice(valStart, i);
        if (i < len && tagInner[i] === quote) i++;
      } else {
        const valStart = i;
        while (i < len && !/[\s/>]/.test(tagInner[i])) i++;
        val = tagInner.slice(valStart, i);
      }
      // HTML5 DOM semantics: first occurrence of duplicate attribute wins
      if (!attrs.has(name)) {
        attrs.set(name, decodeTeachingHtmlEntitiesSinglePass(val));
      }
      booleans.add(name);
    } else {
      booleans.add(name);
      if (!attrs.has(name)) attrs.set(name, "");
    }
  }
  return { attrs, booleans };
}

function isElementTagHidden(
  attrs: Map<string, string>,
  booleans: Set<string>,
  cssHidden: { hiddenIds: Set<string>; hiddenClasses: Set<string> }
): boolean {
  if (booleans.has("hidden")) return true;
  const ariaHidden = (attrs.get("aria-hidden") || "").trim().toLowerCase();
  if (ariaHidden === "true") return true;
  const styleAttr = attrs.get("style") || "";
  if (styleAttr && isCssDeclarationsHidden(styleAttr)) return true;

  const idAttr = (attrs.get("id") || "").trim().toLowerCase();
  if (idAttr && cssHidden.hiddenIds.has(idAttr)) return true;

  const classList = (attrs.get("class") || "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (classList.length > 0) {
    const classSet = new Set(classList);
    if (classSet.has("visually-hidden") || classSet.has("sr-only")) return true;
    const hasResponsiveReveal = classList.some((c) =>
      /^d-(?:sm|md|lg|xl|xxl)-(?:block|flex|inline|inline-block|inline-flex|grid|table)$/.test(
        c
      )
    );
    if (classSet.has("d-none") && !hasResponsiveReveal) return true;
    for (const cls of classList) {
      if (cssHidden.hiddenClasses.has(cls)) return true;
    }
  }
  return false;
}

const HTML_VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

interface ScannedVisibleWeekDom {
  selectedWeek: number | null;
  selectedYear: number | null;
  inputConflicts: string[];
  visibleTopbarRawTexts: string[];
  hiddenTopbarCount: number;
  visibleNoticeTexts: string[];
  hasCurrentWeekResetLink: boolean;
}

function scanCheckNhanXetVisibleWeekDom(html: string): ScannedVisibleWeekDom {
  const cssHidden = extractUnconditionalCssHiddenSelectors(html);
  // Strip comments, script, style, template, noscript BEFORE visibility scan
  const cleaned = String(html || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ");

  const visibleTopbarRawTexts: string[] = [];
  const visibleNoticeTexts: string[] = [];
  let hiddenTopbarCount = 0;
  let hasCurrentWeekResetLink = false;

  const semanticWeekInputs: number[] = [];
  const semanticYearInputs: number[] = [];
  const explicitWeekIdInputs: number[] = [];
  const explicitYearIdInputs: number[] = [];

  interface StackFrame {
    tag: string;
    effectiveHidden: boolean;
    captureTopbar: boolean;
    captureNotice: boolean;
    captureAnchor: boolean;
    anchorHref: string;
    textBuf: string[];
    skippedHiddenText: boolean;
  }

  const stack: StackFrame[] = [];

  const flushFrame = (frame: StackFrame) => {
    const text = frame.textBuf.join(" ").replace(/\s+/g, " ").trim();
    if (frame.captureTopbar) {
      if (text) {
        visibleTopbarRawTexts.push(text);
        if (frame.skippedHiddenText && extractTopbarWeekProofs([text]).proofs.length === 0) {
          hiddenTopbarCount++;
        }
      } else if (frame.skippedHiddenText) {
        hiddenTopbarCount++;
      }
    }
    if (frame.captureNotice && text) {
      visibleNoticeTexts.push(text);
    }
    if (frame.captureAnchor && text && frame.anchorHref) {
      const hrefLower = frame.anchorHref.trim().toLowerCase();
      if (
        hrefLower.includes("check_nhanxet.php") &&
        !/[?&](?:week|year)=/i.test(hrefLower) &&
        foldVietnameseText(text) === "tuan nay"
      ) {
        hasCurrentWeekResetLink = true;
      }
    }
  };

  let pos = 0;
  const len = cleaned.length;
  while (pos < len) {
    const lt = cleaned.indexOf("<", pos);
    const textEnd = lt < 0 ? len : lt;
    if (textEnd > pos) {
      const rawChunk = cleaned.slice(pos, textEnd);
      const decoded = decodeTeachingHtmlEntitiesSinglePass(rawChunk);
      const hasNonWs = /\S/.test(decoded);
      const currentlyHidden =
        stack.length > 0 && stack[stack.length - 1].effectiveHidden;
      if (hasNonWs) {
        for (const frame of stack) {
          if (frame.captureTopbar || frame.captureNotice || frame.captureAnchor) {
            if (currentlyHidden) {
              frame.skippedHiddenText = true;
            } else {
              frame.textBuf.push(decoded);
            }
          }
        }
      }
    }
    if (lt < 0) break;

    const gt = findHtmlTagEnd(cleaned, lt, len);
    if (gt < 0) break;
    const rawTag = cleaned.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!rawTag || rawTag.startsWith("!") || rawTag.startsWith("?")) continue;

    if (rawTag.startsWith("/")) {
      const closeName = rawTag.slice(1).trim().split(/\s+/)[0]?.toLowerCase() || "";
      if (!closeName) continue;
      let matchIdx = -1;
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].tag === closeName) {
          matchIdx = k;
          break;
        }
      }
      if (matchIdx >= 0) {
        while (stack.length > matchIdx) {
          const popped = stack.pop()!;
          flushFrame(popped);
        }
      }
      continue;
    }

    const isSelfClosing = rawTag.endsWith("/");
    const nameMatch = rawTag.match(/^([a-zA-Z][a-zA-Z0-9:-]*)/);
    if (!nameMatch) continue;
    const tagName = nameMatch[1].toLowerCase();
    const attrPart = rawTag
      .slice(nameMatch[0].length, isSelfClosing ? -1 : undefined)
      .trim();
    const { attrs, booleans } = parseTagAttrsAndBooleans(attrPart);

    const parentHidden =
      stack.length > 0 ? stack[stack.length - 1].effectiveHidden : false;
    const selfHidden = isElementTagHidden(attrs, booleans, cssHidden);
    const effectiveHidden = parentHidden || selfHidden;

    if (tagName === "br" && !effectiveHidden) {
      for (const frame of stack) {
        if (frame.captureTopbar || frame.captureNotice || frame.captureAnchor) {
          frame.textBuf.push(" ");
        }
      }
      continue;
    }

    if (tagName === "input") {
      const id = (attrs.get("id") || "").trim().toLowerCase();
      const name = (attrs.get("name") || "").trim().toLowerCase();
      const desc = [
        name,
        id,
        (attrs.get("placeholder") || "").toLowerCase(),
        (attrs.get("aria-label") || "").toLowerCase(),
      ]
        .filter(Boolean)
        .join(" ");
      const rawVal = (attrs.get("value") || "").trim();
      if (/^[0-9]+$/.test(rawVal)) {
        const num = Number.parseInt(rawVal, 10);
        if (id === "week-input") explicitWeekIdInputs.push(num);
        if (id === "year-input") explicitYearIdInputs.push(num);
        if (/(?:^|[^a-z])(?:week|tuan)(?:[^a-z]|$)/.test(desc)) {
          semanticWeekInputs.push(num);
        }
        if (/(?:^|[^a-z])(?:year|nam)(?:[^a-z]|$)/.test(desc)) {
          semanticYearInputs.push(num);
        }
      }
      continue;
    }

    const idLower = (attrs.get("id") || "").trim().toLowerCase();
    const classes = new Set(
      (attrs.get("class") || "")
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean)
    );
    const insideHeader = stack.some((f) => f.tag === "header");
    const isBrandSubInHeader = insideHeader && classes.has("cs-brand-sub");
    const isNoticeEl = idLower === "currentweeknotice";
    const isAnchorEl = tagName === "a" && attrs.has("href");

    if (isBrandSubInHeader && effectiveHidden) {
      hiddenTopbarCount++;
    }

    if (isSelfClosing || HTML_VOID_TAGS.has(tagName)) {
      continue;
    }

    const alreadyCapturingTopbar = stack.some((f) => f.captureTopbar);
    const alreadyCapturingNotice = stack.some((f) => f.captureNotice);
    const alreadyCapturingAnchor = stack.some((f) => f.captureAnchor);

    stack.push({
      tag: tagName,
      effectiveHidden,
      captureTopbar: isBrandSubInHeader && !effectiveHidden && !alreadyCapturingTopbar,
      captureNotice: isNoticeEl && !effectiveHidden && !alreadyCapturingNotice,
      captureAnchor: isAnchorEl && !effectiveHidden && !alreadyCapturingAnchor,
      anchorHref: isAnchorEl ? attrs.get("href") || "" : "",
      textBuf: [],
      skippedHiddenText: false,
    });
  }

  while (stack.length > 0) {
    flushFrame(stack.pop()!);
  }

  const inputConflicts: string[] = [];
  const resolveInputNumber = (
    explicitIds: number[],
    semantics: number[],
    label: string
  ): number | null => {
    const primary = explicitIds.length > 0 ? explicitIds : semantics;
    const uniq = Array.from(new Set(primary));
    if (uniq.length > 1) {
      inputConflicts.push(`Xung đột nhiều ô nhập ${label}`);
      return null;
    }
    if (uniq.length === 1) return uniq[0];
    return null;
  };

  const selectedWeek = resolveInputNumber(
    explicitWeekIdInputs,
    semanticWeekInputs,
    "tuần"
  );
  const selectedYear = resolveInputNumber(
    explicitYearIdInputs,
    semanticYearInputs,
    "năm"
  );

  return {
    selectedWeek,
    selectedYear,
    inputConflicts,
    visibleTopbarRawTexts,
    hiddenTopbarCount,
    visibleNoticeTexts,
    hasCurrentWeekResetLink,
  };
}

interface ParsedTopbarWeekRange {
  canonicalText: string;
  week: number;
  startIso: string | null;
  endIso: string | null;
}

function extractTopbarWeekProofs(rawTexts: string[]): {
  proofs: ParsedTopbarWeekRange[];
  hasMalformedTopbar: boolean;
} {
  const proofs: ParsedTopbarWeekRange[] = [];
  const seenCanonical = new Set<string>();
  let hasMalformedTopbar = false;

  const pattern =
    /\btuan\s*([0-9]{1,2})\s*\(\s*([0-9]{1,2})\/([0-9]{1,2})\/([0-9]{4})\s*[-–—]\s*([0-9]{1,2})\/([0-9]{1,2})\/([0-9]{4})\s*\)/g;
  const pad2 = (n: number) => String(n).padStart(2, "0");

  for (const raw of rawTexts) {
    const folded = foldVietnameseText(raw);
    if (!folded) continue;
    let matchedInEl = 0;
    let m: RegExpExecArray | null;
    pattern.lastIndex = 0;
    while ((m = pattern.exec(folded)) !== null) {
      matchedInEl++;
      const w = Number.parseInt(m[1], 10);
      const d1 = Number.parseInt(m[2], 10);
      const mo1 = Number.parseInt(m[3], 10);
      const y1 = Number.parseInt(m[4], 10);
      const d2 = Number.parseInt(m[5], 10);
      const mo2 = Number.parseInt(m[6], 10);
      const y2 = Number.parseInt(m[7], 10);
      const startIso = isValidCalendarDmy(d1, mo1, y1)
        ? `${y1}-${pad2(mo1)}-${pad2(d1)}`
        : null;
      const endIso = isValidCalendarDmy(d2, mo2, y2)
        ? `${y2}-${pad2(mo2)}-${pad2(d2)}`
        : null;
      const canonicalText = `Tuần ${w} (${m[2]}/${m[3]}/${m[4]} - ${m[5]}/${m[6]}/${m[7]})`;
      if (!seenCanonical.has(canonicalText)) {
        seenCanonical.add(canonicalText);
        proofs.push({ canonicalText, week: w, startIso, endIso });
      }
    }
    if (matchedInEl === 0 && /(?:^|[\s·|•\-–—])tuan\b/i.test(folded)) {
      hasMalformedTopbar = true;
    }
  }
  return { proofs, hasMalformedTopbar };
}

function validateCurrentWeekNoticeText(
  noticeText: string,
  expectedWeek: number,
  isoRange: IsoWeekDateRange
): { ok: boolean; reason?: string } {
  const normalized = decodeTeachingHtmlEntitiesSinglePass(noticeText)
    .replace(/[\u00a0\s]+/g, " ")
    .trim();
  const folded = foldVietnameseText(noticeText);
  if (!folded) return { ok: false, reason: "#currentWeekNotice rỗng" };

  // 1. Match all ASCII week mentions; at least one must match expectedWeek and none may conflict
  const weekMentions = Array.from(folded.matchAll(/\btuan\s*([0-9]{1,2})(?![0-9])/g)).map(
    (m) => Number.parseInt(m[1], 10)
  );
  if (weekMentions.length === 0 || !weekMentions.includes(expectedWeek)) {
    return {
      ok: false,
      reason: `#currentWeekNotice không khớp Tuần ${expectedWeek}`,
    };
  }
  if (weekMentions.some((w) => w !== expectedWeek)) {
    return {
      ok: false,
      reason: "#currentWeekNotice chứa nhiều số tuần xung đột",
    };
  }

  // 2. Explicit "năm YYYY" / "year YYYY" / "tuần W/YYYY" / bare "(YYYY)" MUST strictly match isoRange.year
  const explicitYearPatterns = [
    /(?:\bnam|\byear)\s*[:/-]?\s*([0-9]{4})(?![0-9])/g,
    /\btuan\s*[0-9]{1,2}\s*\/\s*([0-9]{4})(?![0-9])/g,
    /(?<![0-9/])\(\s*([0-9]{4})\s*\)/g,
  ];
  for (const yp of explicitYearPatterns) {
    let ym: RegExpExecArray | null;
    while ((ym = yp.exec(folded)) !== null) {
      const explicitYr = Number.parseInt(ym[1], 10);
      if (explicitYr !== isoRange.year) {
        return {
          ok: false,
          reason: `#currentWeekNotice khai báo năm ${explicitYr} khác năm ISO ${isoRange.year}`,
        };
      }
    }
  }

  // 3. Parse all date ranges separated by -, –, —, ~, →, đến (den), or to
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const rangeRegex =
    /(?<![0-9])([0-9]{1,2})\/([0-9]{1,2})\/([0-9]{4})\s*(?:[-–—~→]|(?:\bden\b|\bto\b)(?:\s+ngay)?)\s*([0-9]{1,2})\/([0-9]{1,2})\/([0-9]{4})(?![0-9])/g;
  let rm: RegExpExecArray | null;
  let validRangeCount = 0;
  while ((rm = rangeRegex.exec(folded)) !== null) {
    const d1 = Number.parseInt(rm[1], 10);
    const mo1 = Number.parseInt(rm[2], 10);
    const y1 = Number.parseInt(rm[3], 10);
    const d2 = Number.parseInt(rm[4], 10);
    const mo2 = Number.parseInt(rm[5], 10);
    const y2 = Number.parseInt(rm[6], 10);
    if (!isValidCalendarDmy(d1, mo1, y1) || !isValidCalendarDmy(d2, mo2, y2)) {
      return {
        ok: false,
        reason: "#currentWeekNotice chứa ngày lịch không hợp lệ",
      };
    }
    const startIso = `${y1}-${pad2(mo1)}-${pad2(d1)}`;
    const endIso = `${y2}-${pad2(mo2)}-${pad2(d2)}`;
    if (startIso !== isoRange.mondayIso || endIso !== isoRange.sundayIso) {
      return {
        ok: false,
        reason: `#currentWeekNotice lệch khoảng ngày ISO (${startIso}..${endIso} != ${isoRange.mondayIso}..${isoRange.sundayIso})`,
      };
    }
    validRangeCount++;
  }

  // 4. Validate EVERY standalone DD/MM/YYYY date in notice lies inside [isoRange.mondayIso..isoRange.sundayIso]
  const allDatesRegex = /(?<![0-9])([0-9]{1,2})\/([0-9]{1,2})\/([0-9]{4})(?![0-9])/g;
  let dm: RegExpExecArray | null;
  let standaloneDateCount = 0;
  while ((dm = allDatesRegex.exec(normalized)) !== null) {
    standaloneDateCount++;
    const dd = Number.parseInt(dm[1], 10);
    const mo = Number.parseInt(dm[2], 10);
    const yyyy = Number.parseInt(dm[3], 10);
    if (!isValidCalendarDmy(dd, mo, yyyy)) {
      return {
        ok: false,
        reason: "#currentWeekNotice chứa ngày lịch không hợp lệ",
      };
    }
    const dateIso = `${yyyy}-${pad2(mo)}-${pad2(dd)}`;
    if (dateIso < isoRange.mondayIso || dateIso > isoRange.sundayIso) {
      return {
        ok: false,
        reason: `#currentWeekNotice chứa ngày ${dateIso} nằm ngoài khoảng ISO ${isoRange.mondayIso}..${isoRange.sundayIso}`,
      };
    }
  }

  // 5. Require strict ISO year when notice has no validated ISO date range
  if (validRangeCount === 0 && standaloneDateCount === 0) {
    const hasStrictIsoYear = new RegExp(`(?<![0-9])${isoRange.year}(?![0-9])`).test(
      normalized
    );
    if (!hasStrictIsoYear) {
      return {
        ok: false,
        reason: `#currentWeekNotice không khớp năm ISO ${isoRange.year}`,
      };
    }
  } else {
    const expectedYears = new Set([
      String(isoRange.year),
      String(isoRange.mondayYear),
      String(isoRange.sundayYear),
    ]);
    const hasExpectedYear = Array.from(expectedYears).some((yr) =>
      new RegExp(`(?<![0-9])${yr}(?![0-9])`).test(normalized)
    );
    if (!hasExpectedYear) {
      return {
        ok: false,
        reason: `#currentWeekNotice không khớp năm ${isoRange.year}`,
      };
    }
  }

  return { ok: true };
}

/**
 * Strictly verifies a `/check_nhanxet.php` HTML page BEFORE any rows are merged.
 * Supports separate current-week verification (no `?week=` query, no visible "Tuần này" reset link,
 * Vietnam clock cross-check) and explicit previous/requested-week verification (`expectedWeek`/`expectedYear`).
 * Inspects visibility attributes & inline styles BEFORE stripping tags/styles to safely ignore hidden decoy headers
 * while failing closed when the only week proof is hidden, missing, malformed, or conflicting.
 */
export function verifyTeachingCheckNhanXetPage(
  html: string,
  opts?: VerifyTeachingCheckNhanXetOptions
): TeachingCheckWeekProofResult {
  const mode: "current" | "explicit" =
    opts?.mode ||
    (opts?.expectedWeek !== undefined || opts?.expectedYear !== undefined
      ? "explicit"
      : "current");
  const requestPath = String(opts?.requestPath || "").trim();
  const hasWeekQuery = /[?&](?:week|year)=/i.test(requestPath);
  const nowMs = opts?.nowMs ?? Date.now();
  const verifyAgainstVietnamClock = opts?.verifyAgainstVietnamClock ?? true;

  const scriptVars = extractInlineScriptWeekVars(html);
  const dom = scanCheckNhanXetVisibleWeekDom(html);
  const { proofs: topbarProofs, hasMalformedTopbar } = extractTopbarWeekProofs(
    dom.visibleTopbarRawTexts
  );
  const topbarWeekTexts = topbarProofs.map((p) => p.canonicalText);
  const currentWeekNoticeText = dom.visibleNoticeTexts.join(" | ").trim();

  const reasons: string[] = [
    ...scriptVars.conflicts,
    ...dom.inputConflicts,
  ];

  const fail = (
    week: number | null = null,
    year: number | null = null,
    isoRange: IsoWeekDateRange | null = null
  ): TeachingCheckWeekProofResult => ({
    verified: false,
    mode,
    week,
    year,
    isoMonday: isoRange?.mondayIso ?? null,
    isoSunday: isoRange?.sundayIso ?? null,
    selectedWeek: dom.selectedWeek,
    selectedYear: dom.selectedYear,
    serverWeek: scriptVars.serverWeek,
    serverYear: scriptVars.serverYear,
    currentWeekVar: scriptVars.currentWeekVar,
    currentYearVar: scriptVars.currentYearVar,
    topbarWeekTexts,
    currentWeekNoticeText,
    hasCurrentWeekResetLink: dom.hasCurrentWeekResetLink,
    hasWeekQuery,
    reasons: reasons.length > 0 ? reasons : ["Thiếu bằng chứng xác minh tuần BCNB"],
  });

  if (!String(html || "").trim()) {
    reasons.push("Nội dung HTML BCNB rỗng");
    return fail();
  }
  if (reasons.length > 0) {
    return fail();
  }

  let candidateWeek: number | null = null;
  let candidateYear: number | null = null;

  if (mode === "current") {
    if (hasWeekQuery) {
      reasons.push("Trang tuần hiện tại không được có tham số ?week=/?year=");
      return fail();
    }
    if (dom.hasCurrentWeekResetLink) {
      reasons.push("Trang đang hiển thị nút 'Tuần này' (không phải tuần hiện tại)");
      return fail();
    }

    const hasLegacyCurrentVars =
      scriptVars.currentWeekVar !== null || scriptVars.currentYearVar !== null;
    if (hasLegacyCurrentVars) {
      if (scriptVars.currentWeekVar === null || scriptVars.currentYearVar === null) {
        reasons.push("Thiếu cặp biến currentWeek/currentYear đồng bộ từ máy chủ");
        return fail();
      }
      candidateWeek = scriptVars.currentWeekVar;
      candidateYear = scriptVars.currentYearVar;
      if (
        (dom.selectedWeek !== null || dom.selectedYear !== null) &&
        (dom.selectedWeek !== candidateWeek || dom.selectedYear !== candidateYear)
      ) {
        reasons.push(
          `Ô nhập tuần/năm (${dom.selectedWeek}/${dom.selectedYear}) lệch currentWeek (${candidateWeek}/${candidateYear})`
        );
        return fail(candidateWeek, candidateYear);
      }
      if (
        (scriptVars.serverWeek !== null || scriptVars.serverYear !== null) &&
        (scriptVars.serverWeek !== candidateWeek || scriptVars.serverYear !== candidateYear)
      ) {
        reasons.push(
          `Biến selectedWeek (${scriptVars.serverWeek}/${scriptVars.serverYear}) lệch currentWeek (${candidateWeek}/${candidateYear})`
        );
        return fail(candidateWeek, candidateYear);
      }
      const hasVisibleProof =
        topbarProofs.length > 0 || dom.visibleNoticeTexts.length > 0;
      if (dom.hiddenTopbarCount > 0 && !hasVisibleProof) {
        reasons.push(
          "Tiêu đề tuần trên topbar đang bị ẩn hoàn toàn (không có bằng chứng hiển thị hợp lệ)"
        );
        return fail(candidateWeek, candidateYear);
      }
    } else {
      if (dom.selectedWeek === null || dom.selectedYear === null) {
        reasons.push("Thiếu ô nhập tuần/năm (#week-input/#year-input) trên BCNB");
        return fail();
      }
      candidateWeek = dom.selectedWeek;
      candidateYear = dom.selectedYear;
      if (scriptVars.serverWeek !== null || scriptVars.serverYear !== null) {
        if (
          scriptVars.serverWeek !== candidateWeek ||
          scriptVars.serverYear !== candidateYear
        ) {
          reasons.push(
            `Biến máy chủ selectedWeek (${scriptVars.serverWeek}/${scriptVars.serverYear}) lệch ô nhập (${candidateWeek}/${candidateYear})`
          );
          return fail(candidateWeek, candidateYear);
        }
      }
      if (topbarProofs.length === 0 && dom.visibleNoticeTexts.length === 0) {
        reasons.push(
          dom.hiddenTopbarCount > 0
            ? "Tiêu đề tuần trên topbar đang bị ẩn (không có bằng chứng hiển thị hợp lệ)"
            : "Thiếu tiêu đề tuần hiển thị (topbar .cs-brand-sub hoặc #currentWeekNotice)"
        );
        return fail(candidateWeek, candidateYear);
      }
    }
  } else {
    // mode === "explicit" (requested previous or specific week ?week=W&year=Y)
    const expW = opts?.expectedWeek;
    const expY = opts?.expectedYear;
    if (
      typeof expW !== "number" ||
      typeof expY !== "number" ||
      !Number.isInteger(expW) ||
      !Number.isInteger(expY)
    ) {
      reasons.push("Thiếu expectedWeek/expectedYear khi xác minh tuần yêu cầu");
      return fail();
    }
    const expIsoRange = getIsoWeekDateRange(expY, expW);
    if (!expIsoRange) {
      reasons.push(`Tuần/năm yêu cầu không hợp lệ theo ISO (${expW}/${expY})`);
      return fail(expW, expY);
    }
    candidateWeek = expW;
    candidateYear = expY;

    if (dom.selectedWeek !== expW || dom.selectedYear !== expY) {
      reasons.push(
        `Ô nhập tuần/năm (${dom.selectedWeek}/${dom.selectedYear}) không khớp tuần yêu cầu (${expW}/${expY})`
      );
      return fail(candidateWeek, candidateYear, expIsoRange);
    }

    if (scriptVars.serverWeek !== null || scriptVars.serverYear !== null) {
      if (scriptVars.serverWeek !== expW || scriptVars.serverYear !== expY) {
        reasons.push(
          `Máy chủ trả về selectedWeek=${scriptVars.serverWeek}/${scriptVars.serverYear} thay vì ${expW}/${expY}`
        );
        return fail(candidateWeek, candidateYear, expIsoRange);
      }
    }

    const hasServerScriptProof =
      scriptVars.serverWeek === expW && scriptVars.serverYear === expY;
    const hasVisibleProof =
      topbarProofs.length > 0 || dom.visibleNoticeTexts.length > 0;

    if (dom.hiddenTopbarCount > 0 && !hasVisibleProof) {
      reasons.push(
        "Tiêu đề tuần trên topbar của trang tuần yêu cầu bị ẩn hoàn toàn"
      );
      return fail(candidateWeek, candidateYear, expIsoRange);
    }
    if (!hasVisibleProof && !hasServerScriptProof) {
      reasons.push(
        "Trang tuần yêu cầu thiếu bằng chứng máy chủ (topbar .cs-brand-sub, #currentWeekNotice hoặc selectedWeek)"
      );
      return fail(candidateWeek, candidateYear, expIsoRange);
    }
  }

  // Validate ISO calendar range for candidateWeek/candidateYear
  const isoRange =
    candidateWeek !== null && candidateYear !== null
      ? getIsoWeekDateRange(candidateYear, candidateWeek)
      : null;
  if (!isoRange || candidateWeek === null || candidateYear === null) {
    reasons.push(`Tuần/năm ISO không hợp lệ (${candidateWeek}/${candidateYear})`);
    return fail(candidateWeek, candidateYear);
  }

  // Validate visible topbar proofs if any exist (or if malformed visible topbar detected)
  if (hasMalformedTopbar) {
    reasons.push("Tiêu đề topbar .cs-brand-sub sai định dạng hoặc thiếu khoảng ngày Thứ Hai–Chủ Nhật");
    return fail(candidateWeek, candidateYear, isoRange);
  }
  if (topbarProofs.length > 1) {
    reasons.push(
      `Xung đột nhiều tiêu đề tuần hiển thị trên topbar (${topbarWeekTexts.join(" | ")})`
    );
    return fail(candidateWeek, candidateYear, isoRange);
  }
  if (topbarProofs.length === 1) {
    const p = topbarProofs[0];
    if (
      p.week !== candidateWeek ||
      p.startIso !== isoRange.mondayIso ||
      p.endIso !== isoRange.sundayIso
    ) {
      reasons.push(
        `Topbar (${p.canonicalText}) không khớp Tuần ${candidateWeek}/${candidateYear} (${isoRange.mondayIso}..${isoRange.sundayIso})`
      );
      return fail(candidateWeek, candidateYear, isoRange);
    }
  }

  // Validate every visible #currentWeekNotice if present
  for (const notice of dom.visibleNoticeTexts) {
    const noticeRes = validateCurrentWeekNoticeText(notice, candidateWeek, isoRange);
    if (!noticeRes.ok) {
      reasons.push(noticeRes.reason || "#currentWeekNotice không khớp tuần ISO");
      return fail(candidateWeek, candidateYear, isoRange);
    }
  }

  // Cross-check current week against Vietnam clock (Asia/Ho_Chi_Minh) at scan start
  if (mode === "current" && verifyAgainstVietnamClock) {
    const vnClock = getVietnamIsoWeek(nowMs);
    if (candidateWeek !== vnClock.week || candidateYear !== vnClock.year) {
      reasons.push(
        `Tuần BCNB (${candidateWeek}/${candidateYear}) lệch đồng hồ Việt Nam (${vnClock.week}/${vnClock.year}, ngày ${vnClock.dateIso})`
      );
      return fail(candidateWeek, candidateYear, isoRange);
    }
  }

  return {
    verified: true,
    mode,
    week: candidateWeek,
    year: candidateYear,
    isoMonday: isoRange.mondayIso,
    isoSunday: isoRange.sundayIso,
    selectedWeek: dom.selectedWeek,
    selectedYear: dom.selectedYear,
    serverWeek: scriptVars.serverWeek,
    serverYear: scriptVars.serverYear,
    currentWeekVar: scriptVars.currentWeekVar,
    currentYearVar: scriptVars.currentYearVar,
    topbarWeekTexts,
    currentWeekNoticeText,
    hasCurrentWeekResetLink: dom.hasCurrentWeekResetLink,
    hasWeekQuery,
    reasons: [],
  };
}

export interface CheckNhanXetWeekContext {
  week: number;
  year: number;
  prevWeekPath: string | null;
}

export function extractCheckNhanXetWeekContext(
  html: string
): CheckNhanXetWeekContext | null {
  const cleanHtml = stripScriptAndStyleBlocks(html).replace(/<!--[\s\S]*?-->/g, " ");
  if (!cleanHtml) return null;

  let week = 0;
  let year = 0;
  const weekTag =
    cleanHtml.match(/<input\b[^>]*\bid\s*=\s*["']week-input["'][^>]*>/i)?.[0] ||
    cleanHtml.match(/<input\b[^>]*\bname\s*=\s*["']week["'][^>]*>/i)?.[0];
  const yearTag =
    cleanHtml.match(/<input\b[^>]*\bid\s*=\s*["']year-input["'][^>]*>/i)?.[0] ||
    cleanHtml.match(/<input\b[^>]*\bname\s*=\s*["']year["'][^>]*>/i)?.[0];
  if (weekTag) {
    const wVal = Number.parseInt(parseAttributesRaw(weekTag)["value"] || "", 10);
    if (Number.isInteger(wVal) && wVal >= 1 && wVal <= 53) week = wVal;
  }
  if (yearTag) {
    const yVal = Number.parseInt(parseAttributesRaw(yearTag)["value"] || "", 10);
    if (Number.isInteger(yVal) && yVal >= 2020 && yVal <= 2099) year = yVal;
  }

  let explicitPrevPath: string | null = null;
  const anchorRegex = /<a\b[^>]*>/gi;
  let am: RegExpExecArray | null;
  while ((am = anchorRegex.exec(cleanHtml)) !== null) {
    const aAttrs = parseAttributesRaw(am[0]);
    const title = (aAttrs["title"] || "").toLowerCase();
    const href = (aAttrs["href"] || "").trim();
    if (!href || !/tuần\s*trước/i.test(title)) continue;
    const qm = href.match(/(?:^|\/check_nhanxet\.php)\?week=(\d{1,2})&year=(\d{4})$/i);
    if (qm) {
      const pw = Number.parseInt(qm[1], 10);
      const py = Number.parseInt(qm[2], 10);
      if (getIsoWeekDateRange(py, pw)) {
        explicitPrevPath = `/check_nhanxet.php?week=${pw}&year=${py}`;
        break;
      }
    }
  }

  if (week > 0 && year > 0 && getIsoWeekDateRange(year, week)) {
    const isoPrev = getPreviousIsoWeek(week, year);
    const computedPrevPath = isoPrev
      ? `/check_nhanxet.php?week=${isoPrev.week}&year=${isoPrev.year}`
      : null;
    const prevWeekPath = explicitPrevPath || computedPrevPath;
    return { week, year, prevWeekPath };
  }

  if (explicitPrevPath) {
    return { week: 0, year: 0, prevWeekPath: explicitPrevPath };
  }
  return null;
}

function isValidCalendarDmy(dd: number, mm: number, yyyy: number): boolean {
  if (
    !Number.isInteger(dd) ||
    !Number.isInteger(mm) ||
    !Number.isInteger(yyyy) ||
    mm < 1 ||
    mm > 12 ||
    dd < 1 ||
    dd > 31
  ) {
    return false;
  }
  const d = new Date(Date.UTC(yyyy, mm - 1, dd));
  return (
    d.getUTCFullYear() === yyyy &&
    d.getUTCMonth() + 1 === mm &&
    d.getUTCDate() === dd
  );
}

export function resolveShortCheckDateToDmy(
  rawDate: string,
  weekCtx: { week: number; year: number } | null,
  deadlineCellHtml?: string,
  nowMs: number = Date.now()
): string {
  const clean = String(rawDate || "").trim();
  if (!clean) return "";
  if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(clean) || /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(clean)) {
    return clean;
  }
  const m = clean.match(/^(\d{1,2})\/(\d{1,2})$/);
  if (!m) return clean;
  const dd = Number.parseInt(m[1], 10);
  const mm = Number.parseInt(m[2], 10);
  if (dd < 1 || dd > 31 || mm < 1 || mm > 12) return "";
  const pad2 = (n: number) => String(n).padStart(2, "0");

  // Priority 1: exact ISO-8601 week math (handles Dec 30/31 <-> Jan 1/2 across year rollover)
  if (weekCtx && weekCtx.week >= 1 && weekCtx.week <= 53 && weekCtx.year >= 2020 && weekCtx.year <= 2099) {
    const jan4 = Date.UTC(weekCtx.year, 0, 4);
    const jan4Dow = (new Date(jan4).getUTCDay() + 6) % 7;
    const week1Mon = jan4 - jan4Dow * 86400000;
    const targetWeekMon = week1Mon + (weekCtx.week - 1) * 7 * 86400000;
    for (let offset = 0; offset < 7; offset++) {
      const d = new Date(targetWeekMon + offset * 86400000);
      if (d.getUTCDate() === dd && d.getUTCMonth() + 1 === mm) {
        return `${pad2(dd)}/${pad2(mm)}/${d.getUTCFullYear()}`;
      }
    }
  }

  // Priority 2: derive year from deadline cell (.cnx-deadline-val or data-deadline epoch in UTC+7)
  if (deadlineCellHtml) {
    const dlValHtml =
      deadlineCellHtml.match(
        /<div\b[^>]*class\s*=\s*["'][^"']*\bcnx-deadline-val\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i
      )?.[1] ||
      deadlineCellHtml.replace(
        /<div\b[^>]*class\s*=\s*["'][^"']*\bcnx-approved-time\b[^"']*["'][^>]*>[\s\S]*?<\/div>/gi,
        " "
      );
    const dmyMatch = stripHtmlTags(dlValHtml).match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
    let dlMonth = 0;
    let dlYear = 0;
    if (dmyMatch) {
      dlMonth = Number.parseInt(dmyMatch[2], 10);
      dlYear = Number.parseInt(dmyMatch[3], 10);
    } else {
      const epMatch = deadlineCellHtml.match(/data-deadline\s*=\s*["'](\d{9,13})["']/i);
      if (epMatch) {
        const rawEp = Number(epMatch[1]);
        const ms = rawEp > 1e11 ? rawEp : rawEp * 1000;
        if (Number.isFinite(ms)) {
          const vn = new Date(ms + 7 * 3600_000);
          dlMonth = vn.getUTCMonth() + 1;
          dlYear = vn.getUTCFullYear();
        }
      }
    }
    if (dlYear >= 2020 && dlYear <= 2099) {
      let resolvedYear = dlYear;
      if (mm === 12 && dlMonth === 1) resolvedYear = dlYear - 1;
      else if (mm === 1 && dlMonth === 12) resolvedYear = dlYear + 1;
      return isValidCalendarDmy(dd, mm, resolvedYear)
        ? `${pad2(dd)}/${pad2(mm)}/${resolvedYear}`
        : "";
    }
  }

  // Priority 3: Asia/Ho_Chi_Minh current year with ±1 rollover guard
  const nowVn = new Date(nowMs + 7 * 3600_000);
  const nowYear = nowVn.getUTCFullYear();
  const nowMonth = nowVn.getUTCMonth() + 1;
  let resolvedYear = nowYear;
  if (mm - nowMonth > 6) resolvedYear = nowYear - 1;
  else if (nowMonth - mm > 6) resolvedYear = nowYear + 1;
  return isValidCalendarDmy(dd, mm, resolvedYear)
    ? `${pad2(dd)}/${pad2(mm)}/${resolvedYear}`
    : "";
}

function flattenNestedTablesInsideTable(outerTableHtml: string): string {
  const tagRe = /<\/?table(?=\s|>|\/)/gi;
  let depth = 0;
  let nestedStart = -1;
  let out = "";
  let lastCopied = 0;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(outerTableHtml)) !== null) {
    const isClose = m[0].startsWith("</");
    const tagEnd = outerTableHtml.indexOf(">", m.index);
    if (tagEnd < 0) break;
    if (!isClose) {
      depth++;
      if (depth === 2) {
        nestedStart = m.index;
      }
    } else {
      if (depth === 2 && nestedStart >= 0) {
        out += outerTableHtml.slice(lastCopied, nestedStart);
        const innerSlice = outerTableHtml.slice(nestedStart, tagEnd + 1);
        out += ` ${stripHtmlTags(innerSlice)} `;
        lastCopied = tagEnd + 1;
        nestedStart = -1;
      }
      if (depth > 0) depth--;
    }
  }
  if (lastCopied === 0) return outerTableHtml;
  out += outerTableHtml.slice(lastCopied);
  return out;
}

interface TableHeaderCellSnapshot {
  text: string;
  folded: string;
  html: string;
  colspan: number;
  rowspan: number;
  isSpanContinuation: boolean;
}

interface ExtractedTableHeaderGrid {
  headers: TableHeaderCellSnapshot[];
  hasInvalidSpan: boolean;
  hasRowWidthMismatch: boolean;
  hasRowspanOverflow: boolean;
}

function extractTableHeadersGrid(html: string): ExtractedTableHeaderGrid {
  const cleanHtml = stripScriptAndStyleBlocks(html).replace(/<!--[\s\S]*?-->/g, " ");
  const theadMatch = cleanHtml.match(/<thead\b[^>]*>([\s\S]*?)<\/thead>/i);
  let headerRowsHtml: string[] = [];
  if (theadMatch) {
    const trMatches = theadMatch[1].match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
    headerRowsHtml = trMatches.filter((tr) => /<(?:th|td)\b/i.test(tr));
  } else {
    const firstTr = cleanHtml.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/i)?.[0] || "";
    if (/<th\b/i.test(firstTr)) {
      headerRowsHtml = [firstTr];
    }
  }
  if (headerRowsHtml.length === 0) {
    return {
      headers: [],
      hasInvalidSpan: false,
      hasRowWidthMismatch: false,
      hasRowspanOverflow: false,
    };
  }

  const rowCount = headerRowsHtml.length;
  const grid: Array<Array<TableHeaderCellSnapshot | undefined>> = Array.from(
    { length: rowCount },
    () => []
  );
  let hasInvalidSpan = false;
  let hasRowspanOverflow = false;

  for (let r = 0; r < rowCount; r++) {
    const rowHtml = headerRowsHtml[r];
    const cellRegex = /<(?:th|td)\b([^>]*)>([\s\S]*?)<\/(?:th|td)>/gi;
    let m: RegExpExecArray | null;
    let colIdx = 0;
    while ((m = cellRegex.exec(rowHtml)) !== null) {
      while (grid[r][colIdx] !== undefined) colIdx++;
      const attrs = parseAttributesRaw(m[1] || "");
      const innerHtml = m[2] || "";
      const colSpanInfo = parseTableCellSpanAttr(attrs["colspan"], 50);
      const rowSpanInfo = parseTableCellSpanAttr(attrs["rowspan"], 20);
      if (!colSpanInfo.valid || !rowSpanInfo.valid) hasInvalidSpan = true;
      const colspan = colSpanInfo.valid ? colSpanInfo.value : 1;
      const rowspan = rowSpanInfo.valid ? rowSpanInfo.value : 1;
      const text = stripHtmlTags(innerHtml).toLowerCase();
      const folded = foldVietnameseText(text);

      for (let dr = 0; dr < rowspan; dr++) {
        const targetRow = r + dr;
        if (targetRow >= rowCount) {
          hasRowspanOverflow = true;
          continue;
        }
        for (let dc = 0; dc < colspan; dc++) {
          const targetCol = colIdx + dc;
          if (grid[targetRow][targetCol] !== undefined) {
            hasInvalidSpan = true;
          }
          grid[targetRow][targetCol] = {
            text,
            folded,
            html: innerHtml,
            colspan,
            rowspan,
            isSpanContinuation: dc > 0,
          };
        }
      }
      colIdx += colspan;
    }
  }

  const expectedWidth = Math.max(...grid.map((row) => row.length), 0);
  let hasRowWidthMismatch = false;
  for (let r = 0; r < rowCount; r++) {
    if (grid[r].length !== expectedWidth) {
      hasRowWidthMismatch = true;
      break;
    }
    for (let c = 0; c < expectedWidth; c++) {
      if (grid[r][c] === undefined) {
        hasRowWidthMismatch = true;
        break;
      }
    }
    if (hasRowWidthMismatch) break;
  }

  const bottomRow = grid[rowCount - 1] || [];
  const headers: TableHeaderCellSnapshot[] = [];
  for (let c = 0; c < expectedWidth; c++) {
    const cell = bottomRow[c];
    if (cell) {
      headers.push(cell);
    } else {
      hasRowWidthMismatch = true;
      headers.push({
        text: "",
        folded: "",
        html: "",
        colspan: 1,
        rowspan: 1,
        isSpanContinuation: false,
      });
    }
  }

  return {
    headers,
    hasInvalidSpan,
    hasRowWidthMismatch,
    hasRowspanOverflow,
  };
}

function extractTableHeadersDetailed(html: string): TableHeaderCellSnapshot[] {
  return extractTableHeadersGrid(html).headers;
}

function isBulkSelectHeaderCell(header: TableHeaderCellSnapshot | undefined): boolean {
  if (!header) return false;
  const hasCheckboxOrSelectAll =
    /<input\b[^>]*type\s*=\s*["']?checkbox["']?[^>]*>/i.test(header.html) ||
    /\bid\s*=\s*["']?selectAllClasses["']?/i.test(header.html) ||
    /\b(?:email-class-checkbox|select-all-classes)\b/i.test(header.html);
  if (!hasCheckboxOrSelectAll) return false;
  return !header.folded || /^(?:chon(?:\s*tat\s*ca)?|select\s*all)$/.test(header.folded);
}

function isRecognizedLegacyHeaderlessRows(
  rows: DetailedTableRow[],
  tableHtml: string
): boolean {
  if (rows.length === 0) return false;
  // Never fall back to positional indices if any modern v1/v2 markers exist
  if (
    /(?:email-class-checkbox|selectAllClasses|cnx-class-link|data-note-type|role-lec|role-ta|data-session-id|data-zalo-late|data-lms-late|cnx-deadline-val)/i.test(
      tableHtml
    )
  ) {
    return false;
  }
  return rows.some((row) => {
    const c = row.cells;
    if (c.length < 14 || c.length > 15) return false;
    const sttOk = /^[0-9]+$/.test((c[0]?.text || "").trim());
    const codeOk = /[A-Z0-9]+-[A-Z0-9]/i.test((c[1]?.text || "").trim());
    const sessOk = /^(?:buổi\s*)?[0-9]{1,2}$/i.test((c[2]?.text || "").trim());
    const dateOk = /[0-9]{1,2}\/[0-9]{1,2}\/[0-9]{4}/.test((c[3]?.text || "").trim());
    return sttOk && codeOk && sessOk && dateOk;
  });
}

function isolateCheckNhanXetTableHtml(cleanHtml: string): string {
  const tagRe = /<\/?table(?=\s|>|\/)/gi;
  const openStack: number[] = [];
  const balancedTables: Array<{ start: number; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(cleanHtml)) !== null) {
    const isClose = m[0].startsWith("</");
    const tagEnd = cleanHtml.indexOf(">", m.index);
    if (tagEnd < 0) break;
    if (!isClose) {
      openStack.push(m.index);
    } else if (openStack.length > 0) {
      const start = openStack.pop()!;
      balancedTables.push({ start, end: tagEnd + 1 });
    }
  }

  for (const span of balancedTables) {
    const candidate = cleanHtml.slice(span.start, span.end);
    const flattened = flattenNestedTablesInsideTable(candidate);
    const headers = extractTableHeadersDetailed(flattened);
    if (
      headers.some(
        (h) =>
          h.folded.includes("ma lop") ||
          h.folded.includes("class code") ||
          h.folded.includes("deadline zalo") ||
          h.folded.includes("nx zalo") ||
          h.folded.includes("nhan xet zalo") ||
          h.folded.includes("deadline lms") ||
          h.folded.includes("nx lms") ||
          h.folded.includes("nhan xet lms")
      )
    ) {
      return flattened;
    }
  }

  for (const span of balancedTables) {
    const candidate = cleanHtml.slice(span.start, span.end);
    const flattened = flattenNestedTablesInsideTable(candidate);
    const headers = extractTableHeadersDetailed(flattened);
    if (headers.length === 0) {
      const rows = extractTableRowsDetailed(flattened);
      if (isRecognizedLegacyHeaderlessRows(rows, flattened)) {
        return flattened;
      }
    }
  }

  return cleanHtml;
}

function extractCleanDeadlineText(cell: TableCellSnapshot | undefined): string {
  if (!cell) return "";
  const valMatch = cell.html.match(
    /<div\b[^>]*class\s*=\s*["'][^"']*\bcnx-deadline-val\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i
  );
  if (valMatch) {
    return stripHtmlTags(valMatch[1]);
  }
  const stripped = cell.html
    .replace(
      /<div\b[^>]*class\s*=\s*["'][^"']*\bcnx-approved-time\b[^"']*["'][^>]*>[\s\S]*?<\/div>/gi,
      " "
    )
    .replace(
      /<span\b[^>]*class\s*=\s*["'][^"']*\bcountdown\b[^"']*["'][^>]*>[\s\S]*?<\/span>/gi,
      " "
    );
  return stripHtmlTags(stripped);
}

function extractRoleTeachersFromMergedCell(cellHtml: string): {
  lec: string;
  ta: string;
} {
  let lec = "";
  let ta = "";
  const divBlocks = Array.from(cellHtml.matchAll(/<div\b[^>]*>([\s\S]*?)<\/div>/gi)).map(
    (m) => m[1]
  );
  const targets = divBlocks.length > 0 ? divBlocks : [cellHtml];
  for (const blk of targets) {
    if (!lec && /\brole-lec\b/i.test(blk)) {
      const withoutPill = blk.replace(
        /<span\b[^>]*class\s*=\s*["'][^"']*\brole-lec\b[^"']*["'][^>]*>[\s\S]*?<\/span>/gi,
        " "
      );
      lec = cleanTeacherPlaceholder(stripHtmlTags(withoutPill));
    } else if (!ta && /\brole-ta\b/i.test(blk)) {
      const withoutPill = blk.replace(
        /<span\b[^>]*class\s*=\s*["'][^"']*\brole-ta\b[^"']*["'][^>]*>[\s\S]*?<\/span>/gi,
        " "
      );
      ta = cleanTeacherPlaceholder(stripHtmlTags(withoutPill));
    }
  }
  return { lec, ta };
}

function mapTeachingDataStatusToVietnamese(rawStatus: string): string {
  switch (String(rawStatus || "").trim().toLowerCase()) {
    case "completed":
      return "Đã hoàn thành nhận xét";
    case "zalo_completed_only":
      return "Đã hoàn tất nhận xét Zalo, chưa nhận xét LMS";
    case "lms_completed_only":
      return "Đã hoàn tất nhận xét LMS, chưa nhận xét Zalo";
    case "none":
      return "Chưa kiểm tra";
    default:
      return "";
  }
}

function extractTableHeadersText(html: string): string[] {
  const cleanHtml = stripScriptAndStyleBlocks(html);
  const theadMatch = cleanHtml.match(/<thead\b[^>]*>([\s\S]*?)<\/thead>/i);
  const target = theadMatch ? theadMatch[1] : cleanHtml.slice(0, 4000);
  const headers: string[] = [];
  const thRegex = /<th\b[^>]*>([\s\S]*?)<\/th>/gi;
  let m: RegExpExecArray | null;
  while ((m = thRegex.exec(target)) !== null) {
    headers.push(stripHtmlTags(m[1]).toLowerCase());
  }
  return headers;
}

function findTableColumnIndex(
  headers: string[],
  keywords: string[],
  fallback: number,
  excludeKeywords: string[] = []
): number {
  for (const kw of keywords) {
    const idx = headers.findIndex(
      (h) => h.includes(kw) && !excludeKeywords.some((ex) => h.includes(ex))
    );
    if (idx >= 0) return idx;
  }
  return fallback;
}

interface ResolvedCheckNhanXetColumns {
  verified: boolean;
  layoutKind: TeachingBcnbLayoutKind;
  reason?: string;
  bulkSelectColIndex: number;
  cCode: number;
  cSession: number;
  cDate: number;
  cMain: number;
  cTa: number;
  cBlock: number;
  cAtt: number;
  cZaloDl: number;
  cZaloSt: number;
  cLmsDl: number;
  cLmsSt: number;
  cIssue: number;
  cNote: number;
  cEval: number;
}

function resolveCheckNhanXetColumnsStrict(
  headers: TableHeaderCellSnapshot[],
  rows: DetailedTableRow[],
  tableHtml: string
): ResolvedCheckNhanXetColumns {
  const unverified = (
    reason: string,
    bulkSelectColIndex = -1
  ): ResolvedCheckNhanXetColumns => ({
    verified: false,
    layoutKind: "unverified",
    reason,
    bulkSelectColIndex,
    cCode: -1,
    cSession: -1,
    cDate: -1,
    cMain: -1,
    cTa: -1,
    cBlock: -1,
    cAtt: -1,
    cZaloDl: -1,
    cZaloSt: -1,
    cLmsDl: -1,
    cLmsSt: -1,
    cIssue: -1,
    cNote: -1,
    cEval: -1,
  });

  if (headers.length === 0) {
    if (isRecognizedLegacyHeaderlessRows(rows, tableHtml)) {
      return {
        verified: true,
        layoutKind: "legacy_positional",
        bulkSelectColIndex: -1,
        cCode: 1,
        cSession: 2,
        cDate: 3,
        cMain: 4,
        cTa: 5,
        cBlock: 6,
        cAtt: -1,
        cZaloDl: 7,
        cZaloSt: 8,
        cLmsDl: 9,
        cLmsSt: 10,
        cIssue: 11,
        cNote: 12,
        cEval: 13,
      };
    }
    return unverified("Bảng BCNB thiếu hàng tiêu đề (<th>) và không khớp mẫu legacy 14/15 cột");
  }

  const bulkSelectColIndex = isBulkSelectHeaderCell(headers[0]) ? 0 : -1;
  if (bulkSelectColIndex === 0 && headers[0].colspan > 1) {
    return unverified(
      `Cột chọn đầu bảng có colspan=${headers[0].colspan} (>1) gây lệch chỉ số cột`,
      bulkSelectColIndex
    );
  }
  const collectIndexes = (predicate: (folded: string) => boolean): number[] => {
    const out: number[] = [];
    for (let i = 0; i < headers.length; i++) {
      if (i === bulkSelectColIndex) continue;
      if (predicate(headers[i].folded)) out.push(i);
    }
    return out;
  };
  const uniqueOrNeg = (idxs: number[]): number => (idxs.length === 1 ? idxs[0] : -1);

  const classIndexes = collectIndexes(
    (f) => f.includes("ma lop") || f.includes("class code") || f === "lop"
  );
  const sessionIndexes = collectIndexes(
    (f) => f.includes("buoi") || f === "session"
  );
  const dateIndexes = collectIndexes(
    (f) =>
      f.includes("ngay hoc") ||
      f.includes("lesson date") ||
      f === "ngay" ||
      f === "date"
  );
  const zaloDeadlineIndexes = collectIndexes(
    (f) =>
      f.includes("deadline zalo") ||
      f.includes("han zalo") ||
      (f.includes("zalo") && f.includes("deadline"))
  );
  const lmsDeadlineIndexes = collectIndexes(
    (f) =>
      f.includes("deadline lms") ||
      f.includes("han lms") ||
      (f.includes("lms") && f.includes("deadline"))
  );

  const zaloStatusCurrent = collectIndexes(
    (f) =>
      !f.includes("deadline") &&
      !f.includes("ghi chu") &&
      !f.includes("note") &&
      !f.includes("mo ta") &&
      !f.includes("van de") &&
      (f.includes("nhan xet zalo") ||
        /^nx\s*zalo$/.test(f) ||
        f.includes("tinh trang zalo"))
  );
  const zaloStatusLegacy = collectIndexes(
    (f) =>
      !f.includes("deadline") &&
      !f.includes("lms") &&
      !f.includes("ghi chu") &&
      !f.includes("note") &&
      !f.includes("mo ta") &&
      !f.includes("van de") &&
      (f === "zalo" || f.includes("bao cao") || f.includes("da nop"))
  );
  const zaloStatusIndexes =
    zaloStatusCurrent.length > 0 ? zaloStatusCurrent : zaloStatusLegacy;

  const lmsStatusCurrent = collectIndexes(
    (f) =>
      !f.includes("deadline") &&
      !f.includes("dd") &&
      !f.includes("diem danh") &&
      !f.includes("ghi chu") &&
      !f.includes("note") &&
      !f.includes("mo ta") &&
      !f.includes("van de") &&
      (f.includes("nhan xet lms") ||
        /^nx\s*lms$/.test(f) ||
        f.includes("tinh trang lms"))
  );
  const lmsStatusLegacy = collectIndexes(
    (f) =>
      !f.includes("deadline") &&
      !f.includes("dd") &&
      !f.includes("diem danh") &&
      !f.includes("ghi chu") &&
      !f.includes("mo ta") &&
      !f.includes("van de") &&
      f === "lms"
  );
  const lmsStatusIndexes =
    lmsStatusCurrent.length > 0 ? lmsStatusCurrent : lmsStatusLegacy;

  const mainPrimary = collectIndexes(
    (f) =>
      !f.includes("ghi chu") &&
      !f.includes("note") &&
      !f.includes("tro giang") &&
      (f.includes("giang vien chinh") ||
        f.includes("giao vien chinh") ||
        f.includes("gv chinh") ||
        f === "main instructor")
  );
  const mainGeneric = collectIndexes(
    (f) =>
      !f.includes("ghi chu") &&
      !f.includes("note") &&
      !f.includes("tro giang") &&
      (f.includes("giang vien") ||
        f.includes("giao vien") ||
        f === "gv" ||
        f === "instructor" ||
        f === "teacher")
  );
  const mainMerged = collectIndexes(
    (f) =>
      !f.includes("ghi chu") &&
      !f.includes("note") &&
      (f.includes("giang vien") || f.includes("giao vien")) &&
      f.includes("tro giang")
  );
  const mainIndexes =
    mainPrimary.length > 0
      ? mainPrimary
      : mainGeneric.length > 0
      ? mainGeneric
      : mainMerged;

  const taIndexes = collectIndexes(
    (f) =>
      !f.includes("ghi chu") &&
      !f.includes("note") &&
      (f.includes("tro giang") || /^ta$/.test(f))
  );
  const blockIndexes = collectIndexes(
    (f) => f.includes("khoi") || f === "block"
  );
  const attIndexes = collectIndexes(
    (f) => f.includes("dd lms") || f.includes("diem danh")
  );
  const issueIndexes = collectIndexes(
    (f) =>
      f.includes("mo ta van de") ||
      f.includes("van de") ||
      f.includes("te/tf/qc") ||
      f.includes("ghi chu qc")
  );
  const notePrimary = collectIndexes(
    (f) =>
      !f.includes("qc") &&
      (f.includes("ghi chu giang vien") || f.includes("ghi chu gv"))
  );
  const noteFallback = collectIndexes((f) => !f.includes("qc") && f === "ghi chu");
  const noteIndexes = notePrimary.length > 0 ? notePrimary : noteFallback;

  const evalIndexes = collectIndexes(
    (f) =>
      !f.includes("zalo") &&
      !f.includes("lms") &&
      (f === "tinh trang" ||
        f.includes("tinh trang danh gia") ||
        f.includes("tinh trang kiem tra") ||
        f.includes("trang thai danh gia") ||
        f === "danh gia")
  );

  // Strict fail-closed check on all 6 critical columns (NO positional fallbacks!)
  const criticalChecks: Array<{ label: string; idxs: number[] }> = [
    { label: "Mã lớp", idxs: classIndexes },
    { label: "Buổi", idxs: sessionIndexes },
    { label: "Deadline Zalo", idxs: zaloDeadlineIndexes },
    { label: "NX Zalo", idxs: zaloStatusIndexes },
    { label: "Deadline LMS", idxs: lmsDeadlineIndexes },
    { label: "NX LMS", idxs: lmsStatusIndexes },
  ];
  const problems: string[] = [];
  for (const chk of criticalChecks) {
    if (chk.idxs.length === 0) problems.push(`thiếu cột "${chk.label}"`);
    else if (chk.idxs.length > 1) problems.push(`trùng cột "${chk.label}"`);
  }
  if (problems.length > 0) {
    return unverified(
      `Cấu trúc cột bảng BCNB thay đổi/không hợp lệ: ${problems.join(", ")}`,
      bulkSelectColIndex
    );
  }

  const cCode = classIndexes[0];
  const cSession = sessionIndexes[0];
  const cZaloDl = zaloDeadlineIndexes[0];
  const cZaloSt = zaloStatusIndexes[0];
  const cLmsDl = lmsDeadlineIndexes[0];
  const cLmsSt = lmsStatusIndexes[0];

  const distinctCritical = new Set([
    cCode,
    cSession,
    cZaloDl,
    cZaloSt,
    cLmsDl,
    cLmsSt,
  ]);
  if (distinctCritical.size !== 6) {
    return unverified(
      "Các cột quan trọng (Mã lớp/Buổi/Deadline/NX Zalo/NX LMS) bị trùng chỉ số cột",
      bulkSelectColIndex
    );
  }

  const cDate = uniqueOrNeg(dateIndexes);
  const cMain = uniqueOrNeg(mainIndexes);
  const cTa = uniqueOrNeg(taIndexes);
  const cBlock = uniqueOrNeg(blockIndexes);
  const cAtt = uniqueOrNeg(attIndexes);
  const cIssue = uniqueOrNeg(issueIndexes);
  const cNote = uniqueOrNeg(noteIndexes);
  const cEval = uniqueOrNeg(evalIndexes);

  if (
    (cIssue >= 0 && (cIssue === cZaloSt || cIssue === cLmsSt)) ||
    (cNote >= 0 && (cNote === cZaloSt || cNote === cLmsSt))
  ) {
    return unverified(
      "Cột NX Zalo/NX LMS bị trùng với cột ghi chú QC/Giảng viên",
      bulkSelectColIndex
    );
  }

  const layoutKind: TeachingBcnbLayoutKind =
    bulkSelectColIndex === 0 && cDate < 0 && cBlock === cCode
      ? "v2_14col"
      : cDate < 0 && cBlock === cCode
      ? "v1_13col"
      : "legacy_headered";

  return {
    verified: true,
    layoutKind,
    bulkSelectColIndex,
    cCode,
    cSession,
    cDate,
    cMain,
    cTa,
    cBlock,
    cAtt,
    cZaloDl,
    cZaloSt,
    cLmsDl,
    cLmsSt,
    cIssue,
    cNote,
    cEval,
  };
}

export function parseTeachingCheckNhanXetHtmlDetailed(
  html: string,
  opts?: {
    nowMs?: number;
    bcnbWeekVerified?: boolean;
    weekCtxOverride?: { week: number; year: number } | null;
  }
): TeachingCheckNhanXetParseResult {
  const nowMs = opts?.nowMs ?? Date.now();
  const cleanHtml = stripScriptAndStyleBlocks(html).replace(/<!--[\s\S]*?-->/g, " ");
  if (!cleanHtml.trim()) {
    return {
      rows: [],
      layoutKind: "unverified",
      columnMappingVerified: false,
      columnUnverifiedReason: "Nội dung HTML bảng BCNB rỗng",
      headers: [],
      bulkSelectColIndex: -1,
    };
  }

  const weekCtx =
    opts?.weekCtxOverride !== undefined
      ? opts.weekCtxOverride
      : extractCheckNhanXetWeekContext(cleanHtml);
  const tableHtml = isolateCheckNhanXetTableHtml(cleanHtml);
  const headerGrid = extractTableHeadersGrid(tableHtml);
  const detailedHeaders = headerGrid.headers;
  const rows = extractTableRowsDetailed(tableHtml);

  if (
    detailedHeaders.length > 0 &&
    (headerGrid.hasInvalidSpan ||
      headerGrid.hasRowWidthMismatch ||
      headerGrid.hasRowspanOverflow)
  ) {
    return {
      rows: [],
      layoutKind: "unverified",
      columnMappingVerified: false,
      columnUnverifiedReason:
        "Tiêu đề bảng BCNB (<thead>) có colspan/rowspan không hợp lệ hoặc độ rộng không đồng nhất",
      headers: detailedHeaders.map((h) => h.text),
      bulkSelectColIndex: -1,
    };
  }

  const cols = resolveCheckNhanXetColumnsStrict(detailedHeaders, rows, tableHtml);
  if (!cols.verified) {
    return {
      rows: [],
      layoutKind: "unverified",
      columnMappingVerified: false,
      columnUnverifiedReason: cols.reason || "Không xác minh được cấu trúc cột BCNB",
      headers: detailedHeaders.map((h) => h.text),
      bulkSelectColIndex: cols.bulkSelectColIndex,
    };
  }

  if (rows.length === 0) {
    return {
      rows: [],
      layoutKind: cols.layoutKind,
      columnMappingVerified: true,
      headers: detailedHeaders.map((h) => h.text),
      bulkSelectColIndex: cols.bulkSelectColIndex,
    };
  }

  // P2-5 strict row width validation against expanded header width (fail closed on any column shift!)
  const expectedHeaderWidth = detailedHeaders.length;
  const alignedRows: DetailedTableRow[] = [];
  for (const row of rows) {
    const isEmptyStateBannerRow =
      row.cells.length === 1 &&
      row.effectiveColSpan >= 2 &&
      !row.hasInvalidSpan &&
      !row.hasRowspanGt1 &&
      !row.hasMixedThCell;
    if (isEmptyStateBannerRow) continue;

    if (expectedHeaderWidth > 0) {
      if (
        row.hasInvalidSpan ||
        row.hasRowspanGt1 ||
        row.hasColspanGt1 ||
        row.hasMixedThCell ||
        row.cells.length !== expectedHeaderWidth ||
        row.effectiveColSpan !== expectedHeaderWidth
      ) {
        return {
          rows: [],
          layoutKind: "unverified",
          columnMappingVerified: false,
          columnUnverifiedReason: `Số cột dòng dữ liệu (${row.cells.length} ô, span=${row.effectiveColSpan}) không khớp tiêu đề (${expectedHeaderWidth} cột)`,
          headers: detailedHeaders.map((h) => h.text),
          bulkSelectColIndex: cols.bulkSelectColIndex,
        };
      }
    } else if (
      row.hasInvalidSpan ||
      row.hasRowspanGt1 ||
      row.hasColspanGt1 ||
      row.hasMixedThCell ||
      row.cells.length < 14 ||
      row.cells.length > 15
    ) {
      return {
        rows: [],
        layoutKind: "unverified",
        columnMappingVerified: false,
        columnUnverifiedReason: `Dòng dữ liệu legacy không hợp lệ (${row.cells.length} ô, span=${row.effectiveColSpan})`,
        headers: [],
        bulkSelectColIndex: -1,
      };
    }
    alignedRows.push(row);
  }

  const {
    cCode,
    cSession,
    cDate,
    cMain,
    cTa,
    cBlock,
    cAtt,
    cZaloDl,
    cZaloSt,
    cLmsDl,
    cLmsSt,
    cIssue,
    cNote,
    cEval,
  } = cols;
  const maxCriticalIdx = Math.max(cCode, cSession, cZaloDl, cZaloSt, cLmsDl, cLmsSt);

  const out: TeachingCheckNhanXetEntry[] = [];
  for (const row of alignedRows) {
    const { trAttrs, cells } = row;
    if (cells.length <= maxCriticalIdx) continue;
    const codeCell = cells[cCode];

    // 1. classCode: tr[data-class-code] & a.cnx-class-link (fail closed on conflict!) -> cell text
    const attrCode = (trAttrs["data-class-code"] || "")
      .replace(/\s+/g, " ")
      .trim()
      .toUpperCase();
    const linkMatch = codeCell?.html.match(
      /<a\b[^>]*class\s*=\s*["'][^"']*\bcnx-class-link\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/i
    );
    const linkCode = linkMatch ? stripHtmlTags(linkMatch[1]).toUpperCase() : "";
    if (attrCode && linkCode && attrCode !== linkCode) {
      continue;
    }
    let rawCode = attrCode || linkCode;
    if (!rawCode && codeCell) {
      const plainCode = codeCell.text.trim().toUpperCase();
      rawCode =
        cBlock === cCode
          ? plainCode
              .replace(/\s+(?:CODING|ROBOTICS|ART)\b[\s\S]*$/i, "")
              .replace(/\s+\d+\s*HS\b[\s\S]*$/i, "")
              .trim()
          : plainCode;
    }
    if (!rawCode || rawCode === "-") continue;

    // 2. block: tr[data-block] -> span.blk-* inside merged class cell -> separate block col
    let block = (trAttrs["data-block"] || "").replace(/\s+/g, " ").trim();
    if (!block) {
      if (cBlock === cCode && codeCell) {
        const blkMatch = codeCell.html.match(
          /<span\b[^>]*class\s*=\s*["'][^"']*\bblk-[^"']*["'][^>]*>([\s\S]*?)<\/span>/i
        );
        if (blkMatch) block = stripHtmlTags(blkMatch[1]);
      } else if (cBlock >= 0 && cBlock !== cCode) {
        block = (cells[cBlock]?.text || "").trim();
      }
    }

    // 3. sessionNumber: tr[data-session-num] & cell session token (fail closed on explicit conflict!)
    const sessCell = cells[cSession];
    const attrSessRaw = Number.parseInt(trAttrs["data-session-num"] || "", 10);
    const attrSess =
      Number.isInteger(attrSessRaw) && attrSessRaw >= 1 && attrSessRaw <= 50
        ? attrSessRaw
        : 0;
    let cellSess = 0;
    if (sessCell) {
      const withoutMeta = sessCell.html.replace(
        /<div\b[^>]*class\s*=\s*["'][^"']*\bcnx-sub-meta\b[^"']*["'][^>]*>[\s\S]*?<\/div>/gi,
        " "
      );
      const plainWithoutDates = stripHtmlTags(withoutMeta).replace(
        /\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g,
        " "
      );
      const sm = plainWithoutDates.match(/(?:^|[^\d])(?:buổi|b)?\s*\.?\s*(\d{1,2})(?!\d)/i);
      if (sm) {
        const parsedSess = Number.parseInt(sm[1], 10);
        if (Number.isInteger(parsedSess) && parsedSess >= 1 && parsedSess <= 50) {
          cellSess = parsedSess;
        }
      }
    }
    if (attrSess > 0 && cellSess > 0 && attrSess !== cellSess) {
      continue;
    }
    const sessNum = attrSess || cellSess;

    // 4. sessionDate: separate legacy cDate col OR merged .cnx-sub-meta DD/MM resolved to DD/MM/YYYY
    let sessionDate = "";
    if (cDate >= 0 && cells[cDate]) {
      sessionDate = (cells[cDate].text || "").trim();
    } else if (sessCell) {
      const metaMatches = Array.from(
        sessCell.html.matchAll(
          /<div\b[^>]*class\s*=\s*["'][^"']*\bcnx-sub-meta\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi
        )
      );
      let rawShortDate = "";
      for (const mm of metaMatches) {
        const dm = stripHtmlTags(mm[1]).match(/\b(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\b/);
        if (dm) {
          rawShortDate = dm[1];
          break;
        }
      }
      if (!rawShortDate) {
        const dm = sessCell.text.match(/\b(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\b/);
        if (dm) rawShortDate = dm[1];
      }
      if (rawShortDate) {
        sessionDate = resolveShortCheckDateToDmy(
          rawShortDate,
          weekCtx,
          cells[cZaloDl]?.html || cells[cLmsDl]?.html,
          nowMs
        );
      }
    }

    // 5. mainTeacher & assistantTeacher (strict separation + placeholder cleanup)
    const isMergedTeacherCol =
      (cMain >= 0 && cMain === cTa) ||
      (cMain >= 0 && /\brole-(?:lec|ta)\b/i.test(cells[cMain]?.html || ""));
    const mergedTeachers =
      isMergedTeacherCol && cMain >= 0 && cells[cMain]
        ? extractRoleTeachersFromMergedCell(cells[cMain].html)
        : { lec: "", ta: "" };

    const mainTeacher =
      cleanTeacherPlaceholder(trAttrs["data-main-instructor"] || "") ||
      (isMergedTeacherCol
        ? mergedTeachers.lec
        : cMain >= 0
        ? cleanTeacherPlaceholder(cells[cMain]?.text || "")
        : "");

    const hasAstAttr = Object.prototype.hasOwnProperty.call(
      trAttrs,
      "data-ast-instructor"
    );
    const assistantTeacher = hasAstAttr
      ? cleanTeacherPlaceholder(trAttrs["data-ast-instructor"] || "")
      : isMergedTeacherCol
      ? mergedTeachers.ta
      : cTa >= 0
      ? cleanTeacherPlaceholder(cells[cTa]?.text || "")
      : "";

    // 6. evalStatus: semantic cEval column ONLY (NO unsafe cells[13] positional fallback!) -> tr[data-status]
    let evalStatus = cEval >= 0 ? (cells[cEval]?.text || "").trim() : "";
    if (!evalStatus && trAttrs["data-status"]) {
      evalStatus = mapTeachingDataStatusToVietnamese(trAttrs["data-status"]);
    }

    // 7. Deadlines & INDEPENDENT Per-Channel 4-State Evaluation (NEVER pass shared evalStatus!)
    const zaloDeadline = extractCleanDeadlineText(cells[cZaloDl]);
    const lmsDeadline = extractCleanDeadlineText(cells[cLmsDl]);
    const hasZaloLateAttr = Object.prototype.hasOwnProperty.call(trAttrs, "data-zalo-late");
    const hasLmsLateAttr = Object.prototype.hasOwnProperty.call(trAttrs, "data-lms-late");
    const zaloLateFlag = trAttrs["data-zalo-late"] === "1";
    const lmsLateFlag = trAttrs["data-lms-late"] === "1";

    const zaloEval = resolveCheckColumnStatus(
      cells[cZaloSt],
      cells[cZaloDl],
      nowMs,
      zaloLateFlag
    );
    const lmsEval = resolveCheckColumnStatus(
      cells[cLmsSt],
      cells[cLmsDl],
      nowMs,
      lmsLateFlag
    );

    // 8. Notes: prefer data-note-type + JSON data-current-note, fallback to semantic column ONLY
    const qcCell =
      cells.find((c) => (c.attrs["data-note-type"] || "").toLowerCase() === "checker") ||
      (cIssue >= 0 ? cells[cIssue] : undefined);
    const teacherCell =
      cells.find((c) => {
        const nt = (c.attrs["data-note-type"] || "").toLowerCase();
        return nt === "teacher" || nt === "instructor";
      }) || (cNote >= 0 ? cells[cNote] : undefined);

    const qcJsonNote = parseTeachingJsonNoteAttr(qcCell?.attrs["data-current-note"]);
    const issueDescription =
      qcJsonNote !== null ? qcJsonNote : cleanCheckPlaceholder(qcCell?.text || "");

    const teacherJsonNote = parseTeachingJsonNoteAttr(
      teacherCell?.attrs["data-current-note"]
    );
    const teacherNote =
      teacherJsonNote !== null
        ? teacherJsonNote
        : cleanCheckPlaceholder(teacherCell?.text || "");

    // 9. Optional Bootstrap 5.3.3 metadata (ĐD LMS & cnx-lms-hint)
    const rawAttText = cAtt >= 0 ? (cells[cAtt]?.text || "").trim() : "";
    const lmsAttendanceText =
      rawAttText && !/^[-—–]+$/.test(rawAttText) ? rawAttText : "";
    const lmsHintMatch = (cells[cLmsSt]?.html || "").match(
      /<div\b[^>]*class\s*=\s*["'][^"']*\bcnx-lms-hint\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i
    );
    const lmsCommentHint = lmsHintMatch ? stripHtmlTags(lmsHintMatch[1]) : "";

    out.push({
      classCode: rawCode,
      sessionNumber: sessNum,
      sessionDate,
      mainTeacher,
      assistantTeacher,
      block,
      zaloDeadline,
      zaloStatus: zaloEval.status,
      lmsDeadline,
      lmsStatus: lmsEval.status,
      issueDescription,
      teacherNote,
      evalStatus,
      ...(lmsAttendanceText ? { lmsAttendanceText } : {}),
      ...(lmsCommentHint ? { lmsCommentHint } : {}),
      ...(hasZaloLateAttr ? { zaloLateFlag } : {}),
      ...(hasLmsLateAttr ? { lmsLateFlag } : {}),
      zaloChannelState: zaloEval.state,
      lmsChannelState: lmsEval.state,
      ...(opts?.bcnbWeekVerified !== undefined
        ? { bcnbWeekVerified: opts.bcnbWeekVerified }
        : {}),
    });
  }

  return {
    rows: out,
    layoutKind: cols.layoutKind,
    columnMappingVerified: true,
    headers: detailedHeaders.map((h) => h.text),
    bulkSelectColIndex: cols.bulkSelectColIndex,
  };
}

/**
 * Parses `check_nhanxet.php` weekly comment compliance table.
 * Supports Teaching 2026-12 v2 14-column (with col 0 `.email-class-checkbox`),
 * Bootstrap 5.3.3 13-column v1, and verified legacy 14/15-column layouts.
 * Fails closed (returns 0 rows) if critical headers are missing or duplicated.
 */
export function parseTeachingCheckNhanXetHtml(
  html: string,
  nowMs: number = Date.now()
): TeachingCheckNhanXetEntry[] {
  return parseTeachingCheckNhanXetHtmlDetailed(html, { nowMs }).rows;
}

/**
 * Returns true if a makeup entry was explicitly cancelled / declined.
 */
export function isMakeupCancelledStatus(status: string): boolean {
  return /hủy|huỷ|cancel|từ\s*chối|không\s*học\s*bù/i.test(String(status || ""));
}

/**
 * Returns true if a makeup entry has already been completed or attended
 * (strictly excluding "Chưa ...", "Chờ ...", or cancelled entries).
 */
export function isMakeupCompletedStatus(
  status: string,
  attendanceStatus = ""
): boolean {
  const s = String(status || "").trim();
  const a = String(attendanceStatus || "").trim();
  if (isMakeupCancelledStatus(s)) return false;
  if (
    /(?:đã\s*học|hoàn\s*thành|đã\s*bù|đã\s*dạy\s*bù|done|completed)/i.test(s) &&
    !/(?:chưa|chờ|đang\s*chờ)/i.test(s)
  ) {
    return true;
  }
  if (/có\s*mặt|đã\s*điểm\s*danh|present|attended/i.test(a)) {
    return true;
  }
  return false;
}

/**
 * Returns true if a makeup entry is already completed, attended, or cancelled
 * (i.e. NOT pending makeup debt). Shared cleanly between HTML and DataTables JSON parsers.
 */
export function isCompletedOrCancelledMakeupStatus(
  status: string,
  attendanceStatus = ""
): boolean {
  return (
    isMakeupCancelledStatus(status) ||
    isMakeupCompletedStatus(status, attendanceStatus)
  );
}

/**
 * Parses `hocbu.php` makeup classes table for pending / unscheduled makeup debt
 * (or all rows including completed/cancelled when `options.includeAll` is true).
 */
export function parseTeachingHocBuHtml(
  html: string,
  options?: { includeAll?: boolean }
): TeachingHocBuEntry[] {
  const headers = extractTableHeadersText(html);
  const rows = extractTableRowsText(html);
  if (rows.length === 0) return [];

  const cCode = findTableColumnIndex(headers, ["mã lớp", "lớp"], 1);
  const cStu = findTableColumnIndex(headers, ["học sinh", "học viên", "tên"], 2);
  const cSess = findTableColumnIndex(headers, ["buổi"], 3);
  const cTeacher = findTableColumnIndex(headers, ["giảng viên", "gv"], 4);
  const cStatus = findTableColumnIndex(headers, ["trạng thái", "tình trạng"], 5);
  const cAtt = findTableColumnIndex(headers, ["điểm danh"], -1);

  const out: TeachingHocBuEntry[] = [];
  for (const cells of rows) {
    if (cells.some((c) => c.includes("${"))) continue;
    const joined = cells.join(" ").toUpperCase();
    let classCode = (cells[cCode] || "").trim().toUpperCase();
    if (!classCode || classCode.length > 40) {
      const m = joined.match(/\b(?:VT|205ALHP|KIND|TEENS)[A-Z0-9_-]{2,30}\b/);
      classCode = m ? m[0] : "";
    }
    if (!classCode) continue;

    const status = (cells[cStatus] || "Chờ học bù").trim();
    const attendanceStatus = cAtt >= 0 ? (cells[cAtt] || "").trim() : "";
    if (!options?.includeAll && isCompletedOrCancelledMakeupStatus(status, attendanceStatus)) {
      continue;
    }

    out.push({
      classCode,
      studentName: (cells[cStu] || "").trim(),
      sessionLabel: (cells[cSess] || "").trim(),
      teacher: (cells[cTeacher] || "").trim(),
      status: status || "Chờ học bù",
      ...(attendanceStatus ? { attendanceStatus } : {}),
    });
  }
  return out;
}

function parseTeachingHocBuDatatablePage(
  rawJson: string,
  options?: { includeAll?: boolean }
): {
  rows: TeachingHocBuEntry[];
  recordsFiltered: number | null;
  rawCount: number;
  isJson: boolean;
} {
  const src = String(rawJson || "").trim();
  if (!src) return { rows: [], recordsFiltered: 0, rawCount: 0, isJson: false };
  let parsed: any = null;
  try {
    parsed = JSON.parse(src);
  } catch {
    return { rows: [], recordsFiltered: 0, rawCount: 0, isJson: false };
  }
  if (!Array.isArray(parsed?.data)) {
    return { rows: [], recordsFiltered: 0, rawCount: 0, isJson: true };
  }

  const totalRaw = Number(parsed?.recordsFiltered ?? parsed?.recordsTotal ?? NaN);
  const recordsFiltered = Number.isFinite(totalRaw) && totalRaw >= 0 ? totalRaw : null;

  const out: TeachingHocBuEntry[] = [];
  for (const row of parsed.data) {
    const status = String(row?.status ?? "").trim();
    const attendanceStatus = String(row?.attendance_status ?? "").trim();
    if (!options?.includeAll && isCompletedOrCancelledMakeupStatus(status, attendanceStatus)) {
      continue;
    }

    const classCode = String(row?.class_code ?? "").trim().toUpperCase();
    if (!classCode) continue;

    const sessNum = Number(row?.session_number || 0);
    const sessionLabel =
      Number.isFinite(sessNum) && sessNum > 0
        ? `Buổi ${sessNum}`
        : String(row?.session_label ?? "").trim();
    const teacher = String(row?.instructor_name || row?.instructor || "").trim();

    out.push({
      classCode,
      studentName: String(row?.student_name ?? "").trim(),
      sessionLabel,
      teacher,
      status: status || "Chờ học bù",
      ...(attendanceStatus ? { attendanceStatus } : {}),
    });
  }
  return {
    rows: out,
    recordsFiltered,
    rawCount: parsed.data.length,
    isJson: true,
  };
}

/**
 * Parses `hocbu.php?datatable=hocbu` DataTables JSON payload for pending makeup debt.
 */
export function parseTeachingHocBuDatatableJson(
  rawJson: string,
  options?: { includeAll?: boolean }
): TeachingHocBuEntry[] {
  return parseTeachingHocBuDatatablePage(rawJson, options).rows;
}

export function isTeachingCheckLateOrMissing(
  statusText: string,
  channelState?: TeachingChannelComplianceState
): boolean {
  if (channelState !== undefined) {
    return channelState === "OVERDUE";
  }
  const s = String(statusText || "").trim().toLowerCase();
  if (!s) return false;
  if (
    /chưa\s*xác\s*minh|unverified|chưa\s*có\s*dữ\s*liệu|chưa\s*kiểm\s*tra|còn\s*hạn|trong\s*hạn|in_window/i.test(
      s
    )
  ) {
    return false;
  }
  if (/^chưa\s*hoàn\s*thành$/i.test(s)) {
    return false;
  }
  if (
    /^(?:đã\s*hoàn\s*thành|hoàn\s*thành|đã\s*nộp|đúng\s*hạn|đạt|ok|done|completed)\b/i.test(
      s
    )
  ) {
    return false;
  }
  if (/quá\s*hạn|muộn|trễ|thiếu|overdue|late|missing|chưa\s*đạt/i.test(s)) {
    return true;
  }
  return false;
}

export interface AdminTeachingHttpFetcherDeps {
  httpClient?: TeachingHttpClient;
  projectTransport?: LiveTeachingHttpTransport;
  reportCardTransport?: LiveTeachingReportCardHttpTransport;
  nowMs?: number;
}

export async function fetchAdminTeachingOverviewPages(
  deps?: AdminTeachingHttpFetcherDeps
): Promise<{
  baseOrigin: string;
  scheduleByClass: Map<string, TeachingScheduleClassEntry>;
  checkRowsByClass: Map<string, TeachingCheckNhanXetEntry[]>;
  makeupRows: TeachingHocBuEntry[];
  makeupByClass: Map<string, TeachingHocBuEntry[]>;
  allMakeupByClass: Map<string, TeachingHocBuEntry[]>;
  fetchWarnings: string[];
  bcnbWeekVerification: TeachingBcnbWeekVerificationSummary;
}> {
  const scanStartMs = deps?.nowMs ?? Date.now();
  const adminCfg = getDynamicAdminConfig();
  const baseOrigin = resolveTeachingBaseOrigin();
  const credentials = {
    username: adminCfg.adminTeachingUsername,
    password: adminCfg.adminTeachingPassword,
  };
  const client =
    deps?.httpClient || new TeachingHttpClient(baseOrigin, 25000, credentials);

  const scheduleByClass = new Map<string, TeachingScheduleClassEntry>();
  const checkRowsByClass = new Map<string, TeachingCheckNhanXetEntry[]>();
  const makeupRows: TeachingHocBuEntry[] = [];
  const makeupByClass = new Map<string, TeachingHocBuEntry[]>();
  const allMakeupByClass = new Map<string, TeachingHocBuEntry[]>();
  const fetchWarnings: string[] = [];
  const bcnbWeekVerification: TeachingBcnbWeekVerificationSummary = {
    currentWeekVerified: false,
    prevWeekVerified: false,
    currentWeek: null,
    currentYear: null,
    verifiedAt: null,
    unverifiedReasons: [],
    verifiedWeeks: [],
  };

  ensureQueueNotStopped();
  try {
    const indexHtml = await runWithStopGuard(() =>
      client.getHtmlPage("/index.php", "đọc lịch dạy tuần cơ sở trên Teaching")
    );
    for (const item of parseTeachingWeeklyScheduleHtml(indexHtml)) {
      scheduleByClass.set(item.classCode, item);
    }
  } catch (err: any) {
    if (String(err?.message || "").includes("QUEUE_STOPPED")) throw err;
    fetchWarnings.push(`Không đọc được /index.php Teaching: ${sanitizeErrorMessage(err)}`);
  }

  ensureQueueNotStopped();
  try {
    const seenCheckKeys = new Set<string>();
    const appendCheckRows = (rows: TeachingCheckNhanXetEntry[]) => {
      for (const row of rows) {
        const dedupKey = `${row.classCode}::${row.sessionNumber}::${row.sessionDate}`;
        if (seenCheckKeys.has(dedupKey)) continue;
        seenCheckKeys.add(dedupKey);
        const list = checkRowsByClass.get(row.classCode) || [];
        list.push(row);
        checkRowsByClass.set(row.classCode, list);
      }
    };

    const checkHtml = await runWithStopGuard(() =>
      client.getHtmlPage("/check_nhanxet.php", "đọc bảng kiểm tra nhận xét 48h trên Teaching")
    );

    const currentWeekProof = verifyTeachingCheckNhanXetPage(checkHtml, {
      mode: "current",
      requestPath: "/check_nhanxet.php",
      nowMs: scanStartMs,
      verifyAgainstVietnamClock: true,
    });

    if (
      !currentWeekProof.verified ||
      currentWeekProof.week === null ||
      currentWeekProof.year === null
    ) {
      const reasonText = currentWeekProof.reasons.join("; ") || "Không xác minh được tuần hiện tại";
      bcnbWeekVerification.unverifiedReasons.push(`Tuần hiện tại: ${reasonText}`);
      fetchWarnings.push(
        `Không xác minh được tuần hiện tại /check_nhanxet.php Teaching: ${reasonText}`
      );
    } else {
      const parsedCurrent = parseTeachingCheckNhanXetHtmlDetailed(checkHtml, {
        nowMs: scanStartMs,
        bcnbWeekVerified: true,
        weekCtxOverride: {
          week: currentWeekProof.week,
          year: currentWeekProof.year,
        },
      });
      if (!parsedCurrent.columnMappingVerified) {
        const colReason =
          parsedCurrent.columnUnverifiedReason || "Cấu trúc cột bảng BCNB không hợp lệ";
        bcnbWeekVerification.unverifiedReasons.push(`Tuần hiện tại: ${colReason}`);
        fetchWarnings.push(
          `Không xác minh được cấu trúc cột /check_nhanxet.php Teaching: ${colReason}`
        );
      } else {
        bcnbWeekVerification.currentWeekVerified = true;
        bcnbWeekVerification.currentWeek = currentWeekProof.week;
        bcnbWeekVerification.currentYear = currentWeekProof.year;
        bcnbWeekVerification.verifiedAt = new Date(scanStartMs).toISOString();
        bcnbWeekVerification.verifiedWeeks.push({
          week: currentWeekProof.week,
          year: currentWeekProof.year,
          role: "current",
        });
        appendCheckRows(parsedCurrent.rows);

        const prevIso = getPreviousIsoWeek(
          currentWeekProof.week,
          currentWeekProof.year
        );
        if (prevIso) {
          const prevWeekPath = `/check_nhanxet.php?week=${prevIso.week}&year=${prevIso.year}`;
          ensureQueueNotStopped();
          try {
            const prevCheckHtml = await runWithStopGuard(() =>
              client.getHtmlPage(
                prevWeekPath,
                "đọc bảng kiểm tra nhận xét 48h tuần trước trên Teaching"
              )
            );
            const prevWeekProof = verifyTeachingCheckNhanXetPage(prevCheckHtml, {
              mode: "explicit",
              expectedWeek: prevIso.week,
              expectedYear: prevIso.year,
              requestPath: prevWeekPath,
              nowMs: scanStartMs,
            });
            if (!prevWeekProof.verified) {
              const prevReason =
                prevWeekProof.reasons.join("; ") || "Không xác minh được tuần trước";
              bcnbWeekVerification.unverifiedReasons.push(
                `Tuần trước (${prevIso.week}/${prevIso.year}): ${prevReason}`
              );
              fetchWarnings.push(
                `Không xác minh được ${prevWeekPath} Teaching: ${prevReason}`
              );
            } else {
              const parsedPrev = parseTeachingCheckNhanXetHtmlDetailed(prevCheckHtml, {
                nowMs: scanStartMs,
                bcnbWeekVerified: true,
                weekCtxOverride: {
                  week: prevIso.week,
                  year: prevIso.year,
                },
              });
              if (!parsedPrev.columnMappingVerified) {
                const prevColReason =
                  parsedPrev.columnUnverifiedReason ||
                  "Cấu trúc cột bảng BCNB tuần trước không hợp lệ";
                bcnbWeekVerification.unverifiedReasons.push(
                  `Tuần trước (${prevIso.week}/${prevIso.year}): ${prevColReason}`
                );
                fetchWarnings.push(
                  `Không xác minh được cấu trúc cột ${prevWeekPath} Teaching: ${prevColReason}`
                );
              } else {
                bcnbWeekVerification.prevWeekVerified = true;
                bcnbWeekVerification.verifiedWeeks.push({
                  week: prevIso.week,
                  year: prevIso.year,
                  role: "previous",
                });
                appendCheckRows(parsedPrev.rows);
              }
            }
          } catch (prevErr: any) {
            if (String(prevErr?.message || "").includes("QUEUE_STOPPED")) throw prevErr;
            const safePrevErr = sanitizeErrorMessage(prevErr);
            bcnbWeekVerification.unverifiedReasons.push(
              `Tuần trước (${prevIso.week}/${prevIso.year}): ${safePrevErr}`
            );
            fetchWarnings.push(
              `Không đọc được ${prevWeekPath} Teaching: ${safePrevErr}`
            );
          }
        }
      }
    }
  } catch (err: any) {
    if (String(err?.message || "").includes("QUEUE_STOPPED")) throw err;
    const safeErr = sanitizeErrorMessage(err);
    bcnbWeekVerification.unverifiedReasons.push(`Tuần hiện tại: ${safeErr}`);
    fetchWarnings.push(`Không đọc được /check_nhanxet.php Teaching: ${safeErr}`);
  }

  ensureQueueNotStopped();
  try {
    const pageSize = 200;
    const maxPages = 25;
    let start = 0;
    let expectedFiltered: number | null = null;
    for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
      ensureQueueNotStopped();
      const hocBuRaw = await runWithStopGuard(() =>
        client.getHtmlPage(
          `/hocbu.php?datatable=hocbu&start=${start}&length=${pageSize}`,
          "đọc danh sách học bù trên Teaching"
        )
      );
      if (pageIdx === 0 && !hocBuRaw.trim().startsWith("{")) {
        const allHtmlRows = parseTeachingHocBuHtml(hocBuRaw, { includeAll: true });
        for (const row of allHtmlRows) {
          const allList = allMakeupByClass.get(row.classCode) || [];
          allList.push(row);
          allMakeupByClass.set(row.classCode, allList);
          if (!isCompletedOrCancelledMakeupStatus(row.status, row.attendanceStatus)) {
            makeupRows.push(row);
            const list = makeupByClass.get(row.classCode) || [];
            list.push(row);
            makeupByClass.set(row.classCode, list);
          }
        }
        break;
      }

      const page = parseTeachingHocBuDatatablePage(hocBuRaw, { includeAll: true });
      if (!page.isJson) {
        fetchWarnings.push("Phản hồi /hocbu.php Teaching không phải JSON DataTables hợp lệ.");
        break;
      }
      if (page.recordsFiltered !== null) {
        expectedFiltered = page.recordsFiltered;
      }
      for (const row of page.rows) {
        const allList = allMakeupByClass.get(row.classCode) || [];
        allList.push(row);
        allMakeupByClass.set(row.classCode, allList);
        if (!isCompletedOrCancelledMakeupStatus(row.status, row.attendanceStatus)) {
          makeupRows.push(row);
          const list = makeupByClass.get(row.classCode) || [];
          list.push(row);
          makeupByClass.set(row.classCode, list);
        }
      }

      if (page.rawCount === 0) {
        if (expectedFiltered !== null && start < expectedFiltered) {
          fetchWarnings.push(
            `Danh sách học bù Teaching chưa tải đủ (${start}/${expectedFiltered} bản ghi; trang kế tiếp trả rỗng).`
          );
        }
        break;
      }
      start += page.rawCount;
      if (expectedFiltered !== null) {
        if (start >= expectedFiltered) break;
        if (pageIdx === maxPages - 1 && start < expectedFiltered) {
          fetchWarnings.push(
            `Danh sách học bù Teaching chưa tải đủ (${start}/${expectedFiltered} bản ghi).`
          );
        }
      } else if (page.rawCount < pageSize) {
        break;
      }
    }
  } catch (err: any) {
    if (String(err?.message || "").includes("QUEUE_STOPPED")) throw err;
    fetchWarnings.push(`Không đọc được /hocbu.php Teaching: ${sanitizeErrorMessage(err)}`);
  }

  return {
    baseOrigin,
    scheduleByClass,
    checkRowsByClass,
    makeupRows,
    makeupByClass,
    allMakeupByClass,
    fetchWarnings,
    bcnbWeekVerification,
  };
}

export async function fetchTeachingClassDetailsBatch(
  targets: Array<{
    classCode: string;
    blockType: AdminBlockType;
    needScores: boolean;
    needSpckProject: boolean;
  }>,
  deps?: AdminTeachingHttpFetcherDeps
): Promise<{
  detailsByClass: Map<string, TeachingPerClassDetail>;
  warnings: string[];
}> {
  const adminCfg = getDynamicAdminConfig();
  const baseOrigin = resolveTeachingBaseOrigin();
  const credentials = {
    username: adminCfg.adminTeachingUsername,
    password: adminCfg.adminTeachingPassword,
  };

  const projectTransport =
    deps?.projectTransport || new LiveTeachingHttpTransport(baseOrigin, 20000, credentials);
  const rcTransport =
    deps?.reportCardTransport ||
    new LiveTeachingReportCardHttpTransport(baseOrigin, 20000, credentials);

  const detailsByClass = new Map<string, TeachingPerClassDetail>();
  const warnings: string[] = [];

  for (const t of targets) {
    ensureQueueNotStopped();
    const classCode = t.classCode.trim().toUpperCase();
    const failedEndpoints: TeachingEndpointKey[] = [];
    const fetchErrors: string[] = [];

    const captureCall = async <R>(
      endpoint: TeachingEndpointKey,
      fn: () => Promise<R>,
      fallback: R
    ): Promise<R> => {
      try {
        return await runWithStopGuard(fn);
      } catch (err: any) {
        if (String(err?.message || "").includes("QUEUE_STOPPED")) throw err;
        const safeErr = sanitizeErrorMessage(err);
        if (!failedEndpoints.includes(endpoint)) {
          failedEndpoints.push(endpoint);
        }
        fetchErrors.push(`${endpoint}: ${safeErr}`);
        warnings.push(`Lỗi đọc Teaching (${endpoint}) lớp ${classCode}: ${safeErr}`);
        return fallback;
      }
    };

    try {
      const students = await captureCall(
        "students",
        () => rcTransport.getStudents(classCode),
        [] as RemoteTeachingStudent[]
      );

      const exercises = t.needScores
        ? await captureCall(
            "exercises",
            () => rcTransport.getExercises(classCode),
            [] as RemoteTeachingExercise[]
          )
        : [];
      const scores = t.needScores
        ? await captureCall(
            "scores",
            () => rcTransport.getScores(classCode),
            [] as RemoteTeachingScoreRow[]
          )
        : [];

      let project: RemoteTeachingProject | null = null;
      let tasks: RemoteTeachingTask[] = [];
      let taskProgress: Record<string, number> = {};

      if (t.needSpckProject) {
        project = await captureCall(
          "project",
          () => projectTransport.getProject(classCode),
          null
        );
        if (project && project.id) {
          const projectId = project.id;
          const [tList, progMap] = await captureCall(
            "tasks",
            () =>
              Promise.all([
                projectTransport.getTasks(projectId),
                projectTransport.getTaskProgress(projectId),
              ]),
            [[], {}] as [RemoteTeachingTask[], Record<string, number>]
          );
          tasks = tList;
          taskProgress = progMap;
        }
      }

      detailsByClass.set(classCode, {
        classCode,
        students,
        exercises,
        scores,
        project,
        tasks,
        taskProgress,
        hasFetchError: failedEndpoints.length > 0,
        fetchErrors,
        failedEndpoints,
      });
    } catch (err: any) {
      if (String(err?.message || "").includes("QUEUE_STOPPED")) throw err;
      const safeErr = sanitizeErrorMessage(err);
      warnings.push(`Lỗi đọc Teaching lớp ${classCode}: ${safeErr}`);
      detailsByClass.set(classCode, {
        classCode,
        students: [],
        exercises: [],
        scores: [],
        project: null,
        tasks: [],
        taskProgress: {},
        hasFetchError: true,
        fetchErrors: [safeErr],
        failedEndpoints: ["students"],
      });
    }
  }

  return { detailsByClass, warnings };
}
