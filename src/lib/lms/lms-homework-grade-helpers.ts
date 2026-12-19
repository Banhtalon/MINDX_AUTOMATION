import {
  verifyHomeworkContentIntegrity,
  type HomeworkSubmissionRecord,
} from "../db/sqlite";
import {
  decodeHtmlEntitiesSinglePass,
  normalizePlainTextForEval,
  normalizeRawPlainTextForEval,
  stripLmsHtmlToDisplayLines,
} from "./html-text-normalizer";

export interface SafeNoteRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
}

export function stripAnsiCodes(text: string): string {
  return String(text || "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

export function normalizeComparableNoteText(raw?: string | null): string {
  if (!raw) return "";
  return stripLmsHtmlToDisplayLines(raw)
    .normalize("NFC")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

export function normalizePlainEditorText(raw?: string | null): string {
  if (!raw) return "";
  return String(raw)
    .replace(/[\u200B\uFEFF]/g, "")
    .normalize("NFC")
    .replace(/\u00A0/g, " ")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

export function doesNormalizedNoteMatch(params: {
  actualRaw: string;
  expectedHtml: string;
  expectedPlainLines: string;
  actualIsPlainEditorText: boolean;
}): boolean {
  const expectedCompact = normalizePlainTextForEval(params.expectedHtml);
  if (!expectedCompact || !params.expectedPlainLines) return false;
  if (params.actualIsPlainEditorText) {
    const actualLines = normalizePlainEditorText(params.actualRaw);
    if (actualLines === params.expectedPlainLines) return true;
    return normalizeRawPlainTextForEval(params.actualRaw) === expectedCompact;
  }
  const actualLines = normalizeComparableNoteText(params.actualRaw);
  if (actualLines === params.expectedPlainLines) return true;
  return normalizePlainTextForEval(params.actualRaw) === expectedCompact;
}

export function escapeHtmlForLmsNote(text: string): string {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function stripDangerousBlocksLinear(src: string): string {
  const dangerousTags = new Set([
    "script",
    "style",
    "iframe",
    "object",
    "embed",
    "noscript",
  ]);
  const lower = src.toLowerCase();
  const out: string[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const lt = src.indexOf("<", i);
    if (lt === -1) {
      out.push(src.slice(i));
      break;
    }
    if (lt > i) {
      out.push(src.slice(i, lt));
    }
    if (src.startsWith("<!--", lt)) {
      const endComment = src.indexOf("-->", lt + 4);
      i = endComment === -1 ? n : endComment + 3;
      continue;
    }
    let nameStart = lt + 1;
    while (nameStart < n && /\s/.test(src[nameStart])) nameStart++;
    let nameEnd = nameStart;
    while (nameEnd < n && /[a-z0-9]/i.test(src[nameEnd])) nameEnd++;
    const tagName = lower.slice(nameStart, nameEnd);
    const nextChar = nameEnd < n ? src[nameEnd] : "";
    const isValidTagBoundary =
      tagName.length > 0 &&
      (nextChar === "" ||
        nextChar === ">" ||
        nextChar === "/" ||
        /\s/.test(nextChar));

    if (isValidTagBoundary && dangerousTags.has(tagName)) {
      const openEnd = findHtmlTagCloseIndex(src, nameEnd);
      if (openEnd === -1) {
        i = n;
        break;
      }
      const closeMarker = `</${tagName}`;
      const closeStart = lower.indexOf(closeMarker, openEnd + 1);
      if (closeStart === -1) {
        i = openEnd + 1;
      } else {
        const closeEnd = src.indexOf(">", closeStart + closeMarker.length);
        i = closeEnd === -1 ? n : closeEnd + 1;
      }
      continue;
    }

    out.push("<");
    i = lt + 1;
  }
  return out.join("");
}

function findHtmlTagCloseIndex(src: string, startIdx: number): number {
  let quote: string | null = null;
  for (let i = startIdx; i < src.length; i++) {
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

export function parseFeedbackHtmlToSafeBlocks(rawHtml?: string | null): SafeNoteRun[][] {
  const src = String(rawHtml || "").trim();
  if (!src) return [];
  const cleanedSrc = stripDangerousBlocksLinear(src);
  const blockNormalized = cleanedSrc
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\s*(p|div|li|tr|h[1-6]|blockquote)\b[^>]*>/gi, "\n")
    .replace(/<\/\s*(p|div|li|tr|h[1-6]|blockquote|ul|ol)\s*>/gi, "\n");
  const rawLines = blockNormalized
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const blocks: SafeNoteRun[][] = [];
  for (const line of rawLines) {
    const runs: SafeNoteRun[] = [];
    let bold = false;
    let italic = false;
    let code = false;
    let i = 0;
    const n = line.length;
    while (i < n) {
      const lt = line.indexOf("<", i);
      if (lt === -1) {
        const rawText = line.slice(i);
        const txt = decodeHtmlEntitiesSinglePass(rawText)
          .replace(/[\u200B\uFEFF]/g, "")
          .replace(/[ \t]+/g, " ");
        if (txt) runs.push({ text: txt, bold, italic, code });
        break;
      }
      if (lt > i) {
        const rawText = line.slice(i, lt);
        const txt = decodeHtmlEntitiesSinglePass(rawText)
          .replace(/[\u200B\uFEFF]/g, "")
          .replace(/[ \t]+/g, " ");
        if (txt) runs.push({ text: txt, bold, italic, code });
      }
      const nextCh = lt + 1 < n ? line[lt + 1] : "";
      if (!nextCh || !/[a-zA-Z/!]/.test(nextCh)) {
        // Bare '<' (e.g. "a < b") preserved as literal text
        runs.push({ text: "<", bold, italic, code });
        i = lt + 1;
        continue;
      }
      const gt = findHtmlTagCloseIndex(line, lt + 1);
      if (gt === -1) {
        const txt = decodeHtmlEntitiesSinglePass(line.slice(lt))
          .replace(/[\u200B\uFEFF]/g, "")
          .replace(/[ \t]+/g, " ");
        if (txt) runs.push({ text: txt, bold, italic, code });
        break;
      }
      const tagContent = line.slice(lt + 1, gt).trim();
      const tagMatch = tagContent.match(/^(\/?)\s*(strong|b|em|i|code)(?:\s|\/|$)/i);
      if (tagMatch) {
        const closing = tagMatch[1] === "/";
        const tag = tagMatch[2].toLowerCase();
        if (tag === "strong" || tag === "b") bold = !closing;
        else if (tag === "em" || tag === "i") italic = !closing;
        else if (tag === "code") code = !closing;
      }
      i = gt + 1;
    }
    const mergedRuns: SafeNoteRun[] = [];
    for (const r of runs) {
      const prev = mergedRuns[mergedRuns.length - 1];
      if (
        prev &&
        Boolean(prev.bold) === Boolean(r.bold) &&
        Boolean(prev.italic) === Boolean(r.italic) &&
        Boolean(prev.code) === Boolean(r.code)
      ) {
        prev.text += r.text;
      } else {
        mergedRuns.push({ ...r });
      }
    }
    const lineJoined = mergedRuns
      .map((r) => r.text)
      .join("")
      .trim();
    if (lineJoined.length > 0) {
      blocks.push(mergedRuns);
    }
  }
  return blocks;
}

/**
 * Serializes teacher feedback HTML into strict ReactQuill-compatible HTML
 * (`<p>` with only `<strong>`, `<em>`, `<code>` and HTML-escaped text nodes)
 * for direct GraphQL `MarkStudentSubmission` / `RequestRedoSubmission` payloads.
 */
export function renderSafeFeedbackHtmlForLms(rawHtml?: string | null): {
  html: string;
  plainLines: string;
  blocks: SafeNoteRun[][];
} {
  const blocks = parseFeedbackHtmlToSafeBlocks(rawHtml);
  if (blocks.length === 0) {
    return { html: "", plainLines: "", blocks: [] };
  }
  const paragraphs: string[] = [];
  for (const runs of blocks) {
    let inner = "";
    for (const run of runs) {
      if (!run.text) continue;
      let chunk = escapeHtmlForLmsNote(run.text);
      if (run.code) chunk = `<code>${chunk}</code>`;
      if (run.italic) chunk = `<em>${chunk}</em>`;
      if (run.bold) chunk = `<strong>${chunk}</strong>`;
      inner += chunk;
    }
    if (inner.trim().length > 0) {
      paragraphs.push(`<p>${inner}</p>`);
    }
  }
  const html = paragraphs.join("");
  const plainLines = normalizeComparableNoteText(html);
  return { html, plainLines, blocks };
}

export function isAuthorizedManualParseErrorRecord(
  record: HomeworkSubmissionRecord,
  decision: "GRADE" | "REDO"
): boolean {
  let parsedCriteria: any[] = [];
  try {
    const rawParsed = JSON.parse(record.criteriaGradesJson || "[]");
    if (Array.isArray(rawParsed)) parsedCriteria = rawParsed;
  } catch {
    parsedCriteria = [];
  }
  const manualAuditMarker = parsedCriteria.find(
    (c: any) =>
      c &&
      typeof c === "object" &&
      c.criterionId === "MANUAL_PARSE_ERROR_GRADE" &&
      Number.isFinite(Number(c.earnedPoints))
  );
  const hasValidManualOverride =
    typeof record.teacherOverrideScore === "number" &&
    Number.isFinite(record.teacherOverrideScore) &&
    Number.isInteger(record.teacherOverrideScore) &&
    record.teacherOverrideScore !== null &&
    record.teacherOverrideScore >= 0 &&
    record.teacherOverrideScore <= 100 &&
    Boolean(manualAuditMarker) &&
    Number(manualAuditMarker.earnedPoints) === record.teacherOverrideScore;
  const hasValidManualFeedback =
    normalizeComparableNoteText(record.feedbackHtml).length >= 10;
  const isValidStatusForManualPush =
    record.status === "APPROVED" ||
    (record.status === "FAILED" && Boolean(record.contentHash));
  return (
    isValidStatusForManualPush &&
    verifyHomeworkContentIntegrity(record) &&
    hasValidManualOverride &&
    hasValidManualFeedback &&
    decision === "GRADE"
  );
}

export function isManualTeacherCriteriaArray(arr: unknown): boolean {
  return (
    Array.isArray(arr) &&
    arr.length === 1 &&
    arr[0] !== null &&
    typeof arr[0] === "object" &&
    ((arr[0] as any).criterionId === "MANUAL_TEACHER_GRADE" ||
      (arr[0] as any).criterionId === "MANUAL_PARSE_ERROR_GRADE")
  );
}
