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
}

interface DetailedTableRow {
  trAttrs: Record<string, string>;
  cells: TableCellSnapshot[];
}

function stripScriptAndStyleBlocks(html: string): string {
  return String(html || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
}

function extractTableRowsDetailed(html: string): DetailedTableRow[] {
  const cleanHtml = stripScriptAndStyleBlocks(html);
  const rows: DetailedTableRow[] = [];
  const rowRegex = /<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRegex.exec(cleanHtml)) !== null) {
    const trTag = rowMatch[1] || "";
    const rowHtml = rowMatch[2] || "";
    if (!/<td\b/i.test(rowHtml)) continue;
    const trAttrs = parseAttributesRaw(trTag);
    const cells: TableCellSnapshot[] = [];
    const cellRegex = /<td\b([^>]*)>([\s\S]*?)<\/td>/gi;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRegex.exec(rowHtml)) !== null) {
      const tdTag = cellMatch[1] || "";
      const innerHtml = cellMatch[2] || "";
      cells.push({
        text: stripHtmlTags(innerHtml),
        html: innerHtml,
        attrs: parseAttributesRaw(tdTag),
      });
    }
    if (cells.length > 0) rows.push({ trAttrs, cells });
  }
  return rows;
}

function extractTableRowsText(html: string): string[][] {
  return extractTableRowsDetailed(html).map((row) =>
    row.cells.map((cell) => cell.text)
  );
}

function resolveCheckColumnStatus(
  statusCell: TableCellSnapshot | undefined,
  deadlineCell: TableCellSnapshot | undefined,
  evalStatusText: string,
  nowMs: number,
  trLateFlag: boolean = false
): string {
  if (!statusCell) return "";
  const inputMatch = statusCell.html.match(/<input\b[^>]*>/i);
  if (inputMatch) {
    const inputTag = inputMatch[0];
    const hasChecked =
      /(?:^|\s)checked(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s/>]+))?(?=[\s/>])/i.test(inputTag) &&
      !/\bchecked\s*=\s*["']?(?:false|0)["']?(?=[\s/>])/i.test(inputTag);
    if (hasChecked) return "Đã hoàn thành";

    const deadlineMatch = (deadlineCell?.html || "").match(/data-deadline\s*=\s*["'](\d{9,13})["']/i);
    let isOverdue = trLateFlag || /quá hạn|muộn|trễ/i.test(evalStatusText);
    if (deadlineMatch) {
      const rawEpoch = Number(deadlineMatch[1]);
      const deadlineMs = rawEpoch > 1e11 ? rawEpoch : rawEpoch * 1000;
      if (Number.isFinite(deadlineMs) && deadlineMs < nowMs) {
        isOverdue = true;
      }
    }
    return isOverdue ? "Chưa hoàn thành (Quá hạn)" : "Chưa hoàn thành";
  }
  return statusCell.text.trim();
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

export interface CheckNhanXetWeekContext {
  week: number;
  year: number;
  prevWeekPath: string | null;
}

export function extractCheckNhanXetWeekContext(
  html: string
): CheckNhanXetWeekContext | null {
  const cleanHtml = stripScriptAndStyleBlocks(html);
  if (!cleanHtml) return null;

  let week = 0;
  let year = 0;
  const weekTag = cleanHtml.match(/<input\b[^>]*\bid\s*=\s*["']week-input["'][^>]*>/i)?.[0];
  const yearTag = cleanHtml.match(/<input\b[^>]*\bid\s*=\s*["']year-input["'][^>]*>/i)?.[0];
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
      if (pw >= 1 && pw <= 53 && py >= 2020 && py <= 2099) {
        explicitPrevPath = `/check_nhanxet.php?week=${pw}&year=${py}`;
        break;
      }
    }
  }

  if (week > 0 && year > 0) {
    let prevWeekPath = explicitPrevPath;
    if (!prevWeekPath) {
      const prevYear = week > 1 ? year : year - 1;
      const prevWeek = week > 1 ? week - 1 : getIsoWeeksInYear(prevYear);
      prevWeekPath = `/check_nhanxet.php?week=${prevWeek}&year=${prevYear}`;
    }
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
    const headers = extractTableHeadersText(flattened);
    if (
      headers.some(
        (h) =>
          h.includes("mã lớp") ||
          h.includes("deadline zalo") ||
          h.includes("nx zalo")
      )
    ) {
      return flattened;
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

/**
 * Parses `check_nhanxet.php` weekly comment compliance table.
 * Supports both Bootstrap 5.3.3 13-column + `tr[data-*]` layout and legacy 14/15-column layout.
 */
export function parseTeachingCheckNhanXetHtml(
  html: string,
  nowMs: number = Date.now()
): TeachingCheckNhanXetEntry[] {
  const cleanHtml = stripScriptAndStyleBlocks(html);
  if (!cleanHtml) return [];

  const weekCtx = extractCheckNhanXetWeekContext(cleanHtml);
  const tableHtml = isolateCheckNhanXetTableHtml(cleanHtml);
  const headers = extractTableHeadersText(tableHtml);
  const rows = extractTableRowsDetailed(tableHtml);
  if (rows.length === 0) return [];

  const cCode = findTableColumnIndex(headers, ["mã lớp", "lớp"], 1);
  const cSession = findTableColumnIndex(headers, ["buổi"], 2);
  const cDate = findTableColumnIndex(headers, ["ngày học", "ngày"], -1);
  const cMain = findTableColumnIndex(headers, ["giảng viên chính", "gv chính", "giảng viên"], 4);
  const cTa = findTableColumnIndex(headers, ["trợ giảng", "ta"], 5);
  const cBlock = findTableColumnIndex(headers, ["khối"], 6);
  const cAtt = findTableColumnIndex(headers, ["đd lms", "điểm danh"], -1);
  const cZaloDl = findTableColumnIndex(headers, ["deadline zalo", "hạn zalo"], 7);
  const cZaloSt = findTableColumnIndex(headers, ["nx zalo", "tình trạng zalo", "zalo"], 8, ["deadline"]);
  const cLmsDl = findTableColumnIndex(headers, ["deadline lms", "hạn lms"], 9);
  const cLmsSt = findTableColumnIndex(headers, ["nx lms", "tình trạng lms", "lms"], 10, ["deadline", "đd"]);
  const cIssue = findTableColumnIndex(headers, ["mô tả vấn đề", "vấn đề"], 11);
  const cNote = findTableColumnIndex(headers, ["ghi chú"], 12);
  const cEval = findTableColumnIndex(
    headers,
    ["tình trạng đánh giá", "tình trạng", "đánh giá"],
    -1,
    ["zalo", "lms"]
  );

  const out: TeachingCheckNhanXetEntry[] = [];
  for (const row of rows) {
    const { trAttrs, cells } = row;
    const codeCell = cells[cCode];

    // 1. classCode: tr[data-class-code] -> a.cnx-class-link -> cell text (cleaned if merged with block)
    let rawCode = (trAttrs["data-class-code"] || "").replace(/\s+/g, " ").trim().toUpperCase();
    if (!rawCode && codeCell) {
      const linkMatch = codeCell.html.match(
        /<a\b[^>]*class\s*=\s*["'][^"']*\bcnx-class-link\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/i
      );
      if (linkMatch) {
        rawCode = stripHtmlTags(linkMatch[1]).toUpperCase();
      } else {
        const plainCode = codeCell.text.trim().toUpperCase();
        rawCode =
          cBlock === cCode
            ? plainCode.replace(/\s+(?:CODING|ROBOTICS|ART)\b[\s\S]*$/i, "").trim()
            : plainCode;
      }
    }
    if (!rawCode || rawCode === "-") continue;

    // 2. block: tr[data-block] -> span.blk-* inside col 1 -> separate block col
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

    // 3. sessionNumber: tr[data-session-num] -> B<N> / first session token (never glue date digits!)
    const sessCell = cells[cSession];
    let sessNum = 0;
    const attrSess = Number.parseInt(trAttrs["data-session-num"] || "", 10);
    if (Number.isInteger(attrSess) && attrSess >= 1 && attrSess <= 50) {
      sessNum = attrSess;
    } else if (sessCell) {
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
          sessNum = parsedSess;
        }
      }
    }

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
      cMain === cTa || /\brole-(?:lec|ta)\b/i.test(cells[cMain]?.html || "");
    const mergedTeachers =
      isMergedTeacherCol && cells[cMain]
        ? extractRoleTeachersFromMergedCell(cells[cMain].html)
        : { lec: "", ta: "" };

    const mainTeacher =
      cleanTeacherPlaceholder(trAttrs["data-main-instructor"] || "") ||
      (isMergedTeacherCol
        ? mergedTeachers.lec
        : cleanTeacherPlaceholder(cells[cMain]?.text || ""));

    const hasAstAttr = Object.prototype.hasOwnProperty.call(
      trAttrs,
      "data-ast-instructor"
    );
    const assistantTeacher = hasAstAttr
      ? cleanTeacherPlaceholder(trAttrs["data-ast-instructor"] || "")
      : isMergedTeacherCol
      ? mergedTeachers.ta
      : cleanTeacherPlaceholder(cells[cTa]?.text || "");

    // 6. evalStatus: col 11 ("Tình trạng") / legacy col 13 / tr[data-status]
    let evalStatus =
      cEval >= 0
        ? (cells[cEval]?.text || "").trim()
        : cells.length > 13
        ? (cells[13]?.text || "").trim()
        : "";
    if (!evalStatus && trAttrs["data-status"]) {
      evalStatus = mapTeachingDataStatusToVietnamese(trAttrs["data-status"]);
    }

    // 7. Deadlines & Zalo/LMS status (with tr late flags & clean .cnx-deadline-val)
    const zaloDeadline = extractCleanDeadlineText(cells[cZaloDl]);
    const lmsDeadline = extractCleanDeadlineText(cells[cLmsDl]);
    const hasZaloLateAttr = Object.prototype.hasOwnProperty.call(trAttrs, "data-zalo-late");
    const hasLmsLateAttr = Object.prototype.hasOwnProperty.call(trAttrs, "data-lms-late");
    const zaloLateFlag = trAttrs["data-zalo-late"] === "1";
    const lmsLateFlag = trAttrs["data-lms-late"] === "1";

    const zaloStatus = resolveCheckColumnStatus(
      cells[cZaloSt],
      cells[cZaloDl],
      evalStatus,
      nowMs,
      zaloLateFlag
    );
    const lmsStatus = resolveCheckColumnStatus(
      cells[cLmsSt],
      cells[cLmsDl],
      evalStatus,
      nowMs,
      lmsLateFlag
    );

    // 8. Notes: prefer data-note-type + JSON data-current-note, fallback to cleaned cell text
    const qcCell =
      cells.find((c) => (c.attrs["data-note-type"] || "").toLowerCase() === "checker") ||
      cells[cIssue];
    const teacherCell =
      cells.find((c) => {
        const nt = (c.attrs["data-note-type"] || "").toLowerCase();
        return nt === "teacher" || nt === "instructor";
      }) || cells[cNote];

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
      zaloStatus,
      lmsDeadline,
      lmsStatus,
      issueDescription,
      teacherNote,
      evalStatus,
      ...(lmsAttendanceText ? { lmsAttendanceText } : {}),
      ...(lmsCommentHint ? { lmsCommentHint } : {}),
      ...(hasZaloLateAttr ? { zaloLateFlag } : {}),
      ...(hasLmsLateAttr ? { lmsLateFlag } : {}),
    });
  }
  return out;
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

export function isTeachingCheckLateOrMissing(statusText: string): boolean {
  const s = String(statusText || "").trim().toLowerCase();
  if (!s) return false;
  if (/chưa\s*xác\s*minh|unverified|chưa\s*có\s*dữ\s*liệu/i.test(s)) return false;
  if (/muộn|trễ|chưa|thiếu|quá hạn|late|missing|chờ/i.test(s)) return true;
  if (/đạt|đúng hạn|ok|hoàn thành|đã/i.test(s)) return false;
  return false;
}

export interface AdminTeachingHttpFetcherDeps {
  httpClient?: TeachingHttpClient;
  projectTransport?: LiveTeachingHttpTransport;
  reportCardTransport?: LiveTeachingReportCardHttpTransport;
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
}> {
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
    appendCheckRows(parseTeachingCheckNhanXetHtml(checkHtml));

    const weekCtx = extractCheckNhanXetWeekContext(checkHtml);
    if (weekCtx?.prevWeekPath) {
      ensureQueueNotStopped();
      try {
        const prevCheckHtml = await runWithStopGuard(() =>
          client.getHtmlPage(
            weekCtx.prevWeekPath!,
            "đọc bảng kiểm tra nhận xét 48h tuần trước trên Teaching"
          )
        );
        appendCheckRows(parseTeachingCheckNhanXetHtml(prevCheckHtml));
      } catch (prevErr: any) {
        if (String(prevErr?.message || "").includes("QUEUE_STOPPED")) throw prevErr;
        fetchWarnings.push(
          `Không đọc được ${weekCtx.prevWeekPath} Teaching: ${sanitizeErrorMessage(prevErr)}`
        );
      }
    }
  } catch (err: any) {
    if (String(err?.message || "").includes("QUEUE_STOPPED")) throw err;
    fetchWarnings.push(`Không đọc được /check_nhanxet.php Teaching: ${sanitizeErrorMessage(err)}`);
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
