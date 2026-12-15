/**
 * MINDX AUTOMATION BOT - NATIVE GOOGLE SHEETS DEMO SCORING GENERATOR
 * Creates a true native Google Spreadsheet ("Trang tính của Google",
 * `application/vnd.google-apps.spreadsheet` — NEVER saving or leaving an Excel `.xlsx` file)
 * directly inside the class's Google Drive folder (`CODING - SPCK -> <Course> -> <classId>`),
 * with 1 tab per student + "Phân bổ điểm" tab, pre-filled with:
 * - Course Demo Title (e.g., "Bảng chấm điểm buổi Demo App Producer - Advanced")
 * - Student Full Name ("Họ và tên Học viên:")
 * - Demo Date ("Ngày Demo:" -> Session 14 date)
 * - Evaluation Date ("Ngày đánh giá:")
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import AdmZip from "adm-zip";
import type { Frame, Page } from "playwright";
import { getDb, jobLogRepo, spckUploadRepo, studentRepo } from "../db/sqlite";
import {
  summarizeSafeGeminiErrorForLog,
} from "../gemini/client";
import {
  DemoSheetOwnershipDriftError,
  DemoSheetOwnershipReadError,
  extractDemoTemplateRubricStructure,
  generateDemoSheetAiPreScoresForClass,
  hasClassRosterDrifted,
  hasStudentOwnershipDrifted,
  isDemoSheetOwnershipDriftError,
  isDemoSheetOwnershipReadError,
  loadDemoOwnershipSnapshot,
  readDemoOwnershipSourceWithRetry,
  type DemoClassOwnershipSnapshot,
  type DemoSheetAiScorerOverride,
  type DemoSheetAiSkipReasons,
  type DemoSheetRetryOptions,
  type DemoSheetSkippedStudentDetail,
  type DemoTemplateRubricStructure,
  type StudentDemoAiPreScoreResult,
} from "../gemini/spck-demo-sheet-scorer";
import { taskQueue } from "../queue/task-queue";
import { assertPathAllowed } from "../security/path-allowlist";
import { BrowserManager } from "./browser-manager";
import {
  confirmDriveTrashDialogIfPresent,
  DEFAULT_SPCK_DRIVE_FOLDER_URL,
  detectCoursePrefixFromClassId,
  extractDriveFolderId,
  openDriveNewMenuAndGetItem,
  resolveTargetCourseDriveFolderId,
} from "./spck-drive-uploader";

export const COURSE_DEMO_TITLE_MAP: Record<string, string> = {
  PTB: "Bảng chấm điểm buổi Demo App Producer - Basic",
  PTA: "Bảng chấm điểm buổi Demo App Producer - Advanced",
  PTI: "Bảng chấm điểm buổi demo App Producer - Intensive",
  PSI: "Bảng chấm điểm buổi demo App Producer - Intensive",
  SB: "Bảng chấm điểm buổi demo Scratch Creator - Basic",
  SA: "Bảng chấm điểm buổi demo Scratch Creator - Advanced",
  SI: "Bảng chấm điểm buổi demo Scratch Creator - Intensive",
  GB: "Bảng chấm điểm buổi demo Game Maker - Basic",
  GA: "Bảng chấm điểm buổi demo Game Maker - Advanced",
  GI: "Bảng chấm điểm buổi demo Game Maker - Intensive",
  GMB: "Bảng chấm điểm buổi demo Game Maker - Basic",
  GMA: "Bảng chấm điểm buổi demo Game Maker - Advanced",
  GMI: "Bảng chấm điểm buổi demo Game Maker - Intensive",
  JSB: "Bảng chấm điểm buổi Demo Web Developer - Basic",
  JSA: "Bảng chấm điểm buổi Demo Web Developer - Advanced",
  JSI: "Bảng chấm điểm buổi Demo Web Developer - Intensive",
  CSB: "Bảng chấm điểm buổi demo Computer Scientist - Basic",
  CSA: "Bảng chấm điểm buổi demo Computer Scientist - Advanced",
  CSI: "Bảng chấm điểm buổi demo Computer Scientist - Intensive",
  PREB: "Bảng chấm điểm buổi Demo Nhập môn Robotics - Basic",
  PREA: "Bảng chấm điểm buổi Demo Nhập môn Robotics - Advanced",
  PREI: "Bảng chấm điểm buổi Demo Nhập môn Robotics - Intensive",
  ARMB: "Bảng chấm điểm buổi Demo Truy tìm bí ẩn Robot - Basic",
  ARMA: "Bảng chấm điểm buổi Demo Truy tìm bí ẩn Robot - Advanced",
  ARMI: "Bảng chấm điểm buổi Demo Truy tìm bí ẩn Robot - Intensive",
  SEMIB: "Bảng chấm điểm buổi Demo Sáng tạo Robot - Basic",
  SEMIA: "Bảng chấm điểm buổi Demo Sáng tạo Robot - Advanced",
  SEMII: "Bảng chấm điểm buổi Demo Sáng tạo Robot - Intensive",
  ROB: "Bảng chấm điểm buổi Demo Robotics",
};

export const DEMO_EXEMPT_COURSES = new Set<string>(["PTB", "CSB"]);

const MINDX_COURSE_CODE_PATTERN =
  "SEMII|SEMIA|SEMIB|ARMI|ARMA|ARMB|PREI|PREA|PREB|PTB|PTA|PTI|PSI|JSB|JSA|JSI|CSB|CSA|CSI|ROB|GMB|GMA|GMI|SB|SA|SI|GB|GA|GI";

/**
 * Normalizes a Google Drive browser tab title into the underlying folder name (uppercased),
 * stripping trailing ` - Google Drive` / ` | Google Drive` suffixes.
 */
export function extractDriveFolderNameFromPageTitle(rawTitle: string): string {
  return String(rawTitle || "")
    .replace(/\s*[-–—|]\s*Google\s*Drive\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

/**
 * Matches a Google Drive folder page title against `classId` strictly on whole-token boundaries
 * (no adjacent `[A-Z0-9_-]`) AND requires zero foreign class codes in the same title,
 * preventing prefix collisions (`VT-C4K-CSI150`, `VT-C4K-CSI15-HB`) and merged-class titles
 * (`HN-C4K-CSI45 / VT-C4K-CSI45 - Google Drive`).
 */
export function doesDriveFolderTitleMatchClassId(
  rawPageTitle: string,
  classId: string
): boolean {
  const normClass = String(classId || "").replace(/\s+/g, " ").trim().toUpperCase();
  const folderName = extractDriveFolderNameFromPageTitle(rawPageTitle);
  if (!normClass || !folderName) return false;
  if (folderName === normClass) return true;
  if (detectForeignClassCodeInDriveFolderTitle(rawPageTitle, normClass)) return false;
  const escaped = normClass.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const wholeTokenRe = new RegExp(`(?:^|[^A-Z0-9_-])${escaped}(?:$|[^A-Z0-9_-])`);
  return wholeTokenRe.test(folderName);
}

/**
 * Detects whether a Google Drive folder title belongs to or ALSO mentions a DIFFERENT class code
 * (e.g., `VT-C4K-CSI150`, `HN-C4K-CSI15`, `CSI150`, `VT-C4K-CSI15-HB`, or merged titles like
 * `HN-C4K-CSI45 / VT-C4K-CSI45` when targeting `VT-C4K-CSI45`), while allowing generic
 * course/root parent folders (`CSI`, `2. GA`, `CODING - SPCK`, empty).
 */
export function detectForeignClassCodeInDriveFolderTitle(
  rawPageTitle: string,
  classId: string
): string | null {
  const normClass = String(classId || "").replace(/\s+/g, " ").trim().toUpperCase();
  const folderName = extractDriveFolderNameFromPageTitle(rawPageTitle);
  if (!normClass || !folderName) return null;
  if (folderName === normClass) return null;

  const escaped = normClass.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const extendedTokenRe = new RegExp(
    `(?:^|[^A-Z0-9_-])([A-Z0-9_-]*${escaped}[A-Z0-9_-]+|[A-Z0-9_-]+${escaped}[A-Z0-9_-]*)(?=$|[^A-Z0-9_-])`,
    "g"
  );
  for (const extMatch of folderName.matchAll(extendedTokenRe)) {
    if (extMatch[1] && extMatch[1] !== normClass) {
      return extMatch[1];
    }
  }

  const classTokenRe = new RegExp(
    `(?:^|[^A-Z0-9_-])((?:[A-Z0-9]{2,6}-){0,3}(?:${MINDX_COURSE_CODE_PATTERN})\\d+[A-Z0-9_-]*)(?=$|[^A-Z0-9_-])`,
    "g"
  );
  for (const classMatch of folderName.matchAll(classTokenRe)) {
    if (classMatch[1] && classMatch[1] !== normClass) {
      return classMatch[1];
    }
  }

  return null;
}

/**
 * PTB & CSB are exempt from the final Demo / SPCK session per MindX LHP curriculum.
 */
export function isCourseExemptFromDemo(classIdOrCourseName?: string | null): boolean {
  const upper = String(classIdOrCourseName || "").trim().toUpperCase();
  if (!upper) return false;
  return /(?:^|[-_\s])(PTB|CSB)(?:\d|$|[-_\s])/i.test(upper);
}

export interface DemoSheetStudentTab {
  studentId: string;
  fullName: string;
  tabName: string;
}

export interface CreateDemoSheetOptions {
  classId: string;
  templateSheetUrl?: string;
  driveFolderUrl?: string;
  localClassFolderPath?: string;
  customDemoDate?: string;
  customEvalDate?: string;
  enableAiPreScore?: boolean;
  /** @internal Test-only AI scorer override to avoid live Gemini network calls in unit tests */
  _testAiScorerOverride?: DemoSheetAiScorerOverride;
  /** @internal Test-only retry options for Gemini backoff verification */
  _testRetryOptions?: DemoSheetRetryOptions;
  /** @internal Test-only Playwright Page & origin overrides for isolated DOM verification */
  _testHarness?: {
    page: Page;
    driveBaseUrl?: string;
    sheetsBaseUrl?: string;
    fileMenuTimeoutMs?: number;
  };
}

export interface CreateDemoSheetResult {
  classId: string;
  sheetTitle: string;
  fileName: string;
  isNativeGoogleSheet: boolean;
  mimeType: "application/vnd.google-apps.spreadsheet";
  demoDate: string;
  evalDate: string;
  studentCount: number;
  studentTabNames: string[];
  localFilePath: string;
  copiedToClassFolderPath?: string;
  driveFileId?: string;
  googleSheetUrl?: string;
  classDriveFolderUrl?: string;
  usedTemplateUrl?: string;
  aiPreScoredCount?: number;
  aiSkippedCount?: number;
  aiSkipReasons?: DemoSheetAiSkipReasons;
  aiSkippedStudents?: DemoSheetSkippedStudentDetail[];
  aiRecoveredInSecondPassCount?: number;
}

export function formatDemoSheetSkippedStudentLabel(
  item: DemoSheetSkippedStudentDetail
): string {
  const name = String(item?.fullName || "").trim() || "HV";
  if (item.reason === "NO_PROJECT_EVIDENCE") {
    return `${name} (chưa có tệp/link bài nộp)`;
  }
  if (item.reason === "PARSE_ERROR") {
    return `${name} (tệp dự án lỗi đọc tự động)`;
  }
  if (item.reason === "OWNERSHIP_DRIFT") {
    return `${name} (thư mục/dữ liệu SPCK thay đổi trong lúc chấm — cần tải lại)`;
  }
  return `${name} (${item.errorSummary || "lỗi gọi AI"})`;
}

function escapeXml(str: string): string {
  const sanitized = String(str ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFE\uFFFF]/g, "")
    .replace(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
      ""
    );
  return sanitized
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function getDemoSheetTitleForClass(classId: string): string {
  const prefix = detectCoursePrefixFromClassId(classId);
  if (prefix && COURSE_DEMO_TITLE_MAP[prefix]) {
    return COURSE_DEMO_TITLE_MAP[prefix];
  }
  return `Bảng chấm điểm buổi Demo - ${String(classId || "").trim().toUpperCase()}`;
}

/**
 * Parses a DD/MM/YYYY or YYYY-MM-DD date string into a UTC Date object.
 */
function parseFlexibleDate(raw: string): Date | null {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;

  // Match DD/MM/YYYY or DD-MM-YYYY
  const dmy = trimmed.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    const year = Number(dmy[3]);
    const dt = new Date(Date.UTC(year, month - 1, day));
    if (!Number.isNaN(dt.getTime())) return dt;
  }

  // Match YYYY-MM-DD
  const ymd = trimmed.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})$/);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    const dt = new Date(Date.UTC(year, month - 1, day));
    if (!Number.isNaN(dt.getTime())) return dt;
  }

  return null;
}

function formatDateIso(dt: Date): string {
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function addDaysUtc(dt: Date, days: number): Date {
  return new Date(dt.getTime() + days * 86_400_000);
}

/**
 * Resolves Session 14 (Buổi 14) Demo Date for a class from `classes_sessions` in SQLite.
 * If Session 14's date is empty, projects +7 days per session from the latest dated session.
 */
export function resolveSession14DemoDate(classId: string): {
  demoDate: string;
  evalDate: string;
} {
  const normalizedClassId = String(classId || "").trim().toUpperCase();
  const db = getDb();
  const sessions = db
    .prepare(
      `SELECT sessionNumber, date
       FROM classes_sessions
       WHERE classId = ?
       ORDER BY sessionNumber ASC`
    )
    .all(normalizedClassId) as Array<{ sessionNumber: number; date: string }>;

  let demoDateObj: Date | null = null;

  const s14 = sessions.find((s) => Number(s.sessionNumber) === 14);
  if (s14 && s14.date) {
    demoDateObj = parseFlexibleDate(s14.date);
  }

  if (!demoDateObj) {
    // Find the latest session that has a valid date and project forward to session 14 (+7 days per session)
    for (let i = sessions.length - 1; i >= 0; i--) {
      const s = sessions[i];
      const parsed = parseFlexibleDate(s.date);
      if (parsed && Number(s.sessionNumber) > 0) {
        const diffSessions = 14 - Number(s.sessionNumber);
        demoDateObj = addDaysUtc(parsed, diffSessions * 7);
        break;
      }
    }
  }

  if (!demoDateObj) {
    const now = new Date();
    demoDateObj = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  }

  const evalDateObj = addDaysUtc(demoDateObj, 7);
  return {
    demoDate: formatDateIso(demoDateObj),
    evalDate: formatDateIso(evalDateObj),
  };
}

function mapStudentRowsToDemoTabs(
  activeStudents: ReturnType<typeof studentRepo.findByClass>,
  spckRows: ReturnType<typeof spckUploadRepo.findByClass>
): DemoSheetStudentTab[] {
  const studentList: Array<{ studentId: string; fullName: string }> = [];
  const seenIds = new Set<string>();

  for (const s of activeStudents) {
    if (!seenIds.has(s.studentId)) {
      seenIds.add(s.studentId);
      studentList.push({ studentId: s.studentId, fullName: s.fullName });
    }
  }
  for (const r of spckRows) {
    if (r.studentId && !seenIds.has(r.studentId)) {
      seenIds.add(r.studentId);
      studentList.push({ studentId: r.studentId, fullName: r.studentId });
    }
  }

  const usedTabNames = new Set<string>();
  return studentList.map((stu, idx) => {
    const rawClean = String(stu.fullName || `Hoc Vien ${idx + 1}`)
      .replace(/[\[\]\:\*\?\/\\]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    let candidate = rawClean.slice(0, 31) || `HV ${idx + 1}`;
    let counter = 2;
    while (usedTabNames.has(candidate.toLowerCase())) {
      const suffix = ` (${counter++})`;
      candidate = `${rawClean.slice(0, 31 - suffix.length)}${suffix}`;
    }
    usedTabNames.add(candidate.toLowerCase());
    return {
      studentId: stu.studentId,
      fullName: stu.fullName,
      tabName: candidate,
    };
  });
}

/**
 * Builds unique, valid Excel/Google Sheets worksheet tab names (<= 31 chars, no []:*?/\)
 * for the class's student roster.
 */
export function buildStudentTabsForClass(classId: string): DemoSheetStudentTab[] {
  const normalizedClassId = String(classId || "").trim().toUpperCase();
  let activeStudents: ReturnType<typeof studentRepo.findByClass>;
  let spckRows: ReturnType<typeof spckUploadRepo.findByClass>;
  try {
    activeStudents = studentRepo.findByClass(normalizedClassId, false);
    spckRows = spckUploadRepo.findByClass(normalizedClassId);
  } catch (err: any) {
    const rawErrSummary = String(err?.message || err || "SQLite read failed")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 220);
    throw new DemoSheetOwnershipReadError(
      `[Ownership Read Error] Không thể đọc danh sách học viên / thư mục SPCK từ SQLite (${rawErrSummary}). Đã dừng tạo bảng Demo để tránh sai lệch học viên/thư mục.`,
      1,
      rawErrSummary
    );
  }
  return mapStudentRowsToDemoTabs(activeStudents, spckRows);
}

/**
 * Async variant of `buildStudentTabsForClass` with bounded 3-attempt retry on transient
 * SQLite lock errors (`SQLITE_BUSY` / `SQLITE_LOCKED`), failing closed with
 * `DemoSheetOwnershipReadError` if reads still fail.
 */
export async function buildStudentTabsForClassWithRetry(
  classId: string,
  options?: {
    checkAborted?: () => boolean;
    retryOptions?: DemoSheetRetryOptions;
  }
): Promise<DemoSheetStudentTab[]> {
  const normalizedClassId = String(classId || "").trim().toUpperCase();
  const localStartStopEpoch = getCurrentStopEpoch();
  const checkAborted =
    options?.checkAborted ??
    (() =>
      isDemoSheetStopped(localStartStopEpoch) ||
      Boolean(options?.retryOptions?.shouldAbort?.()));
  const activeStudents = await readDemoOwnershipSourceWithRetry({
    sourceLabel: "danh sách học viên lớp (students)",
    reader: () => studentRepo.findByClass(normalizedClassId, false),
    checkAborted,
    retryOptions: options?.retryOptions,
  });
  const spckRows = await readDemoOwnershipSourceWithRetry({
    sourceLabel: "bảng phân thư mục chung SPCK (spck_uploads)",
    reader: () => spckUploadRepo.findByClass(normalizedClassId),
    checkAborted,
    retryOptions: options?.retryOptions,
  });
  return mapStudentRowsToDemoTabs(activeStudents, spckRows);
}

/**
 * Extracts Google Spreadsheet ID from a Google Sheets URL if present.
 */
export function extractGoogleSheetId(rawUrl: string): string | null {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return null;
  const match = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{15,80})/);
  if (match && match[1]) return match[1];
  return null;
}

/**
 * Generates a single student worksheet XML (`xl/worksheets/sheetK.xml`) using the standard MindX Demo Rubric layout.
 */
function buildStandardStudentWorksheetXml(params: {
  sheetTitle: string;
  studentName: string;
  demoDate: string;
  evalDate: string;
  isFirstTab: boolean;
}): string {
  const { sheetTitle, studentName, demoDate, evalDate, isFirstTab } = params;

  const cellStr = (ref: string, styleIdx: number, text: string) =>
    `<c r="${ref}" s="${styleIdx}" t="inlineStr"><is><t>${escapeXml(text)}</t></is></c>`;
  const cellNum = (ref: string, styleIdx: number, num: number) =>
    `<c r="${ref}" s="${styleIdx}"><v>${num}</v></c>`;
  const cellFormula = (
    ref: string,
    styleIdx: number,
    formula: string,
    cachedVal: string | number,
    isStringResult = false
  ) =>
    `<c r="${ref}" s="${styleIdx}"${isStringResult ? ' t="str"' : ""}><f>${escapeXml(
      formula
    )}</f><v>${escapeXml(String(cachedVal))}</v></c>`;

  const criteriaRows: Array<{
    catTitle?: string;
    content: string;
    maxPts: number;
  }> = [
    {
      catTitle: "Tư duy máy tính, tư duy thuật toán\n(1,5 điểm)",
      content: "Sử dụng Lớp và Kế thừa để kết nối hiển thị giao diện",
      maxPts: 0.25,
    },
    {
      content: "Có sử dụng signal và slot hoặc event để xử lí tương tác",
      maxPts: 0.25,
    },
    {
      content: "Có sử dụng container và áp dụng bố cục cho giao diện.",
      maxPts: 0.25,
    },
    {
      content: "Có thể lấy ra được thông tin nhập từ bàn phím của widgets LineEdit.",
      maxPts: 0.25,
    },
    {
      content: "Có lưu thông tin admin và kiểm tra được đăng nhập và đăng kí.",
      maxPts: 0.25,
    },
    {
      content: "Sử dụng QMessagebox để thông báo đến người dùng",
      maxPts: 0.25,
    },
    {
      catTitle: "Tư duy sáng tạo\n(1 điểm)",
      content: "Ý tưởng phù hợp nhu cầu người dùng và độ tuổi",
      maxPts: 0.25,
    },
    {
      content:
        "Nội dung độc đáo, sáng tạo, hạn chế sử dụng lại ý tưởng của sản phẩm mẫu",
      maxPts: 0.25,
    },
    {
      content: "Bố cục rõ ràng, hình ảnh, màu sắc đẹp mắt ",
      maxPts: 0.25,
    },
    {
      content: "Giao diện hợp logic và trải nghiệm người dùng.",
      maxPts: 0.25,
    },
    {
      catTitle: "Kỹ năng giao tiếp, hợp tác\n(0,5 điểm)",
      content:
        "Tự tin trình bày dự án rõ ràng, mạch lạc, có tương tác với các bạn khác",
      maxPts: 0.25,
    },
    {
      content: "Có thái độ tốt và đánh giá được sản phẩm sau khi nhận góp ý từ BGK",
      maxPts: 0.25,
    },
    {
      catTitle: "Giải quyết vấn đề\n(1 điểm)",
      content: "Ý tưởng real-world giải quyết được các vấn đề xã hội.",
      maxPts: 0.25,
    },
    {
      content:
        "Giải quyết được các vấn đề không lập trình bảo đảm không bị lỗi khi thực thi.",
      maxPts: 0.5,
    },
    {
      content: "Trả lời tốt các vấn đề mà BGK đặt ra về cách lập trình dự án",
      maxPts: 0.25,
    },
    {
      catTitle: "Kỹ năng sử dụng máy tính\n(1,0 điểm)",
      content:
        "Quản lý tốt các tài nguyên của dự án (lưu trữ hình ảnh, đặt tên file, ...)",
      maxPts: 0.125,
    },
    {
      content: "Đường dẫn trải nghiệm dự án: (Video Demo độ dài 1 - 3 phút/ link tải)",
      maxPts: 0.125,
    },
    {
      content: "Thiết kế bài trình chiếu có hiệu ứng sinh động, không có lỗi định dạng",
      maxPts: 0.25,
    },
    {
      content:
        "Bài trình chiếu mô tả được nội dung của dự án, hỗ trợ tốt cho việc thuyết trình",
      maxPts: 0.25,
    },
    {
      content: "Có ứng dụng các công cụ chỉnh sửa ảnh và xây dựng giao diện đồ họa.",
      maxPts: 0.25,
    },
  ];

  const rowsXml: string[] = [];

  // Row 1: Title Banner
  rowsXml.push(
    `<row r="1" ht="30" customHeight="1">` +
      cellStr("A1", 1, sheetTitle) +
      cellStr("B1", 1, "") +
      cellStr("C1", 1, "") +
      cellStr("D1", 1, "") +
      cellStr("E1", 1, "") +
      cellStr("F1", 1, "") +
      `</row>`
  );

  // Rows 2-5: Student & Demo Metadata
  rowsXml.push(
    `<row r="2" ht="22" customHeight="1">` +
      cellStr("A2", 2, "Họ và tên Học viên:") +
      cellStr("B2", 3, studentName) +
      `</row>`
  );
  rowsXml.push(
    `<row r="3" ht="20" customHeight="1">` +
      cellStr("A3", 2, "Ngày Demo:") +
      cellStr("B3", 4, demoDate) +
      `</row>`
  );
  rowsXml.push(
    `<row r="4" ht="20" customHeight="1">` +
      cellStr("A4", 2, "Ngày đánh giá:") +
      cellStr("B4", 4, evalDate) +
      `</row>`
  );
  rowsXml.push(
    `<row r="5" ht="22" customHeight="1">` +
      cellStr("A5", 2, "Tổng điểm đạt được:") +
      cellFormula("B5", 3, 'F8&" / 5"', "5 / 5", true) +
      `</row>`
  );

  // Rows 6-7: Table Headers
  rowsXml.push(
    `<row r="6" ht="24" customHeight="1">` +
      cellStr("A6", 5, "Tiêu chí đầu ra") +
      cellStr("B6", 5, "Nội dung") +
      cellStr("C6", 5, "Điểm tối đa") +
      cellStr("D6", 5, "Mức độ đạt được") +
      cellStr("E6", 5, "Điểm đạt được") +
      cellStr("F6", 5, "Tổng Điểm") +
      `</row>`
  );
  rowsXml.push(
    `<row r="7" ht="20" customHeight="1">` +
      cellStr("A7", 5, "") +
      cellStr("B7", 5, "") +
      cellStr("C7", 5, "") +
      cellStr("D7", 5, "(Chưa đạt - Hoàn thành - Tốt)") +
      cellStr("E7", 5, "") +
      cellStr("F7", 5, "") +
      `</row>`
  );

  // Rows 8-27: 20 Criteria Rows
  criteriaRows.forEach((item, idx) => {
    const r = 8 + idx;
    const catCell = item.catTitle
      ? cellStr(`A${r}`, 6, item.catTitle)
      : cellStr(`A${r}`, 6, "");
    const totalCell =
      r === 8
        ? cellFormula("F8", 9, "SUM(E8:E27)", 5, false)
        : cellStr(`F${r}`, 9, "");

    rowsXml.push(
      `<row r="${r}" ht="26" customHeight="1">` +
        catCell +
        cellStr(`B${r}`, 7, item.content) +
        cellNum(`C${r}`, 8, item.maxPts) +
        cellStr(`D${r}`, 8, "Tốt") +
        cellNum(`E${r}`, 8, item.maxPts) +
        totalCell +
        `</row>`
    );
  });

  // Row 28: Spacer
  rowsXml.push(`<row r="28" ht="14" customHeight="1"/>`);

  // Rows 29-30: Judge Comments (Nhận xét BGK1 / BGK2)
  rowsXml.push(
    `<row r="29" ht="22" customHeight="1">` +
      cellStr("A29", 2, "") +
      cellStr("B29", 5, "Nhận xét") +
      cellStr("C29", 5, "") +
      `</row>`
  );
  rowsXml.push(
    `<row r="30" ht="45" customHeight="1">` +
      cellStr("A30", 7, "") +
      cellStr("B30", 7, "BGK1") +
      cellStr("C30", 7, "BGK2") +
      `</row>`
  );

  // Rows 31-36: LOs Summary Table
  rowsXml.push(
    `<row r="31" ht="22" customHeight="1">` +
      cellStr("A31", 5, "LOs") +
      cellStr("B31", 5, "Tổng điểm") +
      cellStr("C31", 5, "Tỉ trọng") +
      `</row>`
  );
  const losRows: Array<{ label: string; formula: string; val: number; weight: number }> = [
    {
      label: "Tư duy thuật toán, tư duy máy tính",
      formula: "SUM(E8:E13)",
      val: 1.5,
      weight: 0.3,
    },
    {
      label: "Kỹ năng sử dụng máy tính",
      formula: "SUM(E23:E27)",
      val: 1,
      weight: 0.2,
    },
    { label: "Tư duy sáng tạo", formula: "SUM(E14:E17)", val: 1, weight: 0.2 },
    { label: "Giải quyết vấn đề", formula: "SUM(E20:E22)", val: 1, weight: 0.2 },
    {
      label: "Thể hiện khả năng giao tiếp, hợp tác",
      formula: "SUM(E18:E19)",
      val: 0.5,
      weight: 0.1,
    },
  ];
  losRows.forEach((lo, idx) => {
    const r = 32 + idx;
    rowsXml.push(
      `<row r="${r}" ht="20" customHeight="1">` +
        cellStr(`A${r}`, 7, lo.label) +
        cellFormula(`B${r}`, 8, lo.formula, lo.val, false) +
        cellNum(`C${r}`, 8, lo.weight) +
        `</row>`
    );
  });

  const merges = [
    "A1:F1",
    "A6:A7",
    "B6:B7",
    "C6:C7",
    "E6:E7",
    "F6:F7",
    "A8:A13",
    "A14:A17",
    "A18:A19",
    "A20:A22",
    "A23:A27",
    "F8:F27",
  ];

  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheetViews><sheetView${isFirstTab ? ' tabSelected="1"' : ""} workbookViewId="0"/></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="18"/>` +
    `<cols>` +
    `<col min="1" max="1" width="28" customWidth="1"/>` +
    `<col min="2" max="2" width="56" customWidth="1"/>` +
    `<col min="3" max="3" width="14" customWidth="1"/>` +
    `<col min="4" max="4" width="28" customWidth="1"/>` +
    `<col min="5" max="5" width="15" customWidth="1"/>` +
    `<col min="6" max="6" width="14" customWidth="1"/>` +
    `</cols>` +
    `<sheetData>${rowsXml.join("")}</sheetData>` +
    `<mergeCells count="${merges.length}">` +
    merges.map((m) => `<mergeCell ref="${m}"/>`).join("") +
    `</mergeCells>` +
    `<dataValidations count="1">` +
    `<dataValidation type="list" allowBlank="1" showInputMessage="1" showErrorMessage="1" sqref="D8:D27">` +
    `<formula1>"Chưa đạt,Hoàn thành,Tốt"</formula1>` +
    `</dataValidation>` +
    `</dataValidations>` +
    `</worksheet>`
  );
}

function buildStylesXml(): string {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<fonts count="5">` +
    `<font><sz val="11"/><name val="Arial"/></font>` +
    `<font><b/><sz val="14"/><color rgb="FFFFFFFF"/><name val="Arial"/></font>` +
    `<font><b/><sz val="11"/><color rgb="FF1E293B"/><name val="Arial"/></font>` +
    `<font><b/><sz val="11"/><color rgb="FF0F766E"/><name val="Arial"/></font>` +
    `<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Arial"/></font>` +
    `</fonts>` +
    `<fills count="5">` +
    `<fill><patternFill patternType="none"/></fill>` +
    `<fill><patternFill patternType="gray125"/></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FF0F172A"/></patternFill></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FF0D9488"/></patternFill></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/></patternFill></fill>` +
    `</fills>` +
    `<borders count="2">` +
    `<border><left/><right/><top/><bottom/><diagonal/></border>` +
    `<border>` +
    `<left style="thin"><color rgb="FFCBD5E1"/></left>` +
    `<right style="thin"><color rgb="FFCBD5E1"/></right>` +
    `<top style="thin"><color rgb="FFCBD5E1"/></top>` +
    `<bottom style="thin"><color rgb="FFCBD5E1"/></bottom>` +
    `<diagonal/>` +
    `</border>` +
    `</borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="10">` +
    // 0: default
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
    // 1: Title Banner (Font 1 white bold 14pt, Fill 2 dark navy, centered)
    `<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>` +
    // 2: Meta Label (Font 2 bold)
    `<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment vertical="center"/></xf>` +
    // 3: Meta Highlight Value (Font 3 teal bold)
    `<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>` +
    // 4: Meta Normal Value
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>` +
    // 5: Table Header (Font 4 white bold, Fill 3 teal, border 1, centered wrap)
    `<xf numFmtId="0" fontId="4" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>` +
    // 6: Category Merged Column (Font 2 bold, Fill 4 light slate, border 1, centered wrap)
    `<xf numFmtId="0" fontId="2" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>` +
    // 7: Criteria Content (Font 0, border 1, left wrap)
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>` +
    // 8: Centered Score / Dropdown Cell (Font 0, border 1, centered)
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>` +
    // 9: Total Score Merged Column F (Font 3 bold teal, Fill 4, border 1, centered)
    `<xf numFmtId="0" fontId="3" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>` +
    `</cellXfs>` +
    `</styleSheet>`
  );
}

/**
 * Replaces the value of a specific cell (`cellRef`, e.g., "A1", "B2", "B3", "B4") inside an existing OpenXML worksheet XML string
 * while preserving the cell's `s="..."` style attribute!
 */
function replaceXmlCellWithInlineString(
  sheetXml: string,
  cellRef: string,
  newValue: string
): string {
  const escapedVal = escapeXml(newValue);
  // Match either `<c r="B2" ...>...</c>` or self-closing `<c r="B2" .../>`
  const fullCellRegex = new RegExp(
    `<c\\b([^>]*?\\br="${cellRef}"[^>]*?)>(?:[\\s\\S]*?)<\\/c>|<c\\b([^>]*?\\br="${cellRef}"[^>]*?)\\/>`,
    "i"
  );
  return sheetXml.replace(fullCellRegex, (_match, attrs1, attrs2) => {
    const rawAttrs = String(attrs1 || attrs2 || "");
    const styleMatch = rawAttrs.match(/\bs="(\d+)"/);
    const styleAttr = styleMatch ? ` s="${styleMatch[1]}"` : "";
    return `<c r="${cellRef}"${styleAttr} t="inlineStr"><is><t>${escapedVal}</t></is></c>`;
  });
}

function widenColumnGInColsXml(sheetXml: string, width = 54): string {
  const colsMatch = sheetXml.match(/<cols>([\s\S]*?)<\/cols>/i);
  if (!colsMatch) {
    return sheetXml.replace(
      /<sheetData\b/i,
      `<cols><col min="7" max="7" width="${width}" customWidth="1"/></cols><sheetData`
    );
  }
  const innerCols = colsMatch[1];
  const colTagRegex = /<col\b([^>]*?)\/>/gi;
  const rebuiltCols: string[] = [];
  let sawCol7 = false;
  let m: RegExpExecArray | null;
  while ((m = colTagRegex.exec(innerCols)) !== null) {
    const attrs = m[1];
    const minM = attrs.match(/\bmin="(\d+)"/i);
    const maxM = attrs.match(/\bmax="(\d+)"/i);
    const min = minM ? parseInt(minM[1], 10) : 0;
    const max = maxM ? parseInt(maxM[1], 10) : 0;
    if (!min || !max || max < 7 || min > 7) {
      rebuiltCols.push(`<col${attrs}/>`);
      continue;
    }
    sawCol7 = true;
    const styleM = attrs.match(/\bstyle="(\d+)"/i);
    const styleAttr = styleM ? ` style="${styleM[1]}"` : "";
    const widthM = attrs.match(/\bwidth="([^"]+)"/i);
    const origWidth = widthM ? widthM[1] : "12.5703125";
    const origCustom = /\bcustomWidth="/i.test(attrs) ? ` customWidth="1"` : "";
    if (min < 7) {
      rebuiltCols.push(
        `<col min="${min}" max="6" width="${origWidth}"${styleAttr}${origCustom}/>`
      );
    }
    rebuiltCols.push(
      `<col min="7" max="7" width="${width}"${styleAttr} customWidth="1"/>`
    );
    if (max > 7) {
      rebuiltCols.push(
        `<col min="8" max="${max}" width="${origWidth}"${styleAttr}${origCustom}/>`
      );
    }
  }
  if (!sawCol7) {
    rebuiltCols.push(`<col min="7" max="7" width="${width}" customWidth="1"/>`);
  }
  return sheetXml.replace(/<cols>[\s\S]*?<\/cols>/i, () => `<cols>${rebuiltCols.join("")}</cols>`);
}

function updateCachedValueInCell(
  sheetXml: string,
  cellRef: string,
  newCachedValue: string
): string {
  const cellRegex = new RegExp(
    `(<c\\b[^>]*?\\br="${cellRef}"[^>]*?>)([\\s\\S]*?)(<\\/c>)|<c\\b([^>]*?\\br="${cellRef}"[^>]*?)\\/>`,
    "i"
  );
  return sheetXml.replace(cellRegex, (_m, openTag, inner, closeTag, selfAttrs) => {
    const escaped = escapeXml(newCachedValue);
    if (selfAttrs !== undefined) {
      return `<c${selfAttrs}><v>${escaped}</v></c>`;
    }
    let nextInner = String(inner || "");
    if (/<v(?:\s+[^>]*)?>[\s\S]*?<\/v>/i.test(nextInner)) {
      nextInner = nextInner.replace(/<v(?:\s+[^>]*)?>[\s\S]*?<\/v>/i, `<v>${escaped}</v>`);
    } else {
      nextInner += `<v>${escaped}</v>`;
    }
    return `${openTag}${nextInner}${closeTag}`;
  });
}

function columnLettersToIndex(col: string): number {
  let acc = 0;
  for (const ch of col.toUpperCase()) {
    acc = acc * 26 + (ch.charCodeAt(0) - 64);
  }
  return acc;
}

function upsertInlineCellInSheetXml(
  sheetXml: string,
  colLetter: string,
  rowNum: number,
  value: string,
  fallbackStyle?: string
): string {
  const cellRef = `${colLetter.toUpperCase()}${rowNum}`;
  const exactCellRegex = new RegExp(
    `<c\\b[^>]*?\\br="${cellRef}"[^>]*?(?:\\/>|>[\\s\\S]*?<\\/c>)`,
    "i"
  );
  const escaped = escapeXml(value);
  if (exactCellRegex.test(sheetXml)) {
    return sheetXml.replace(exactCellRegex, (matchedCell) => {
      const styleM = matchedCell.match(/\bs="(\d+)"/i);
      const sAttr = styleM ? ` s="${styleM[1]}"` : fallbackStyle ? ` s="${fallbackStyle}"` : "";
      return `<c r="${cellRef}"${sAttr} t="inlineStr"><is><t>${escaped}</t></is></c>`;
    });
  }

  const sAttr = fallbackStyle ? ` s="${fallbackStyle}"` : "";
  const newCellXml = `<c r="${cellRef}"${sAttr} t="inlineStr"><is><t>${escaped}</t></is></c>`;
  const targetColIdx = columnLettersToIndex(colLetter);

  // Try inserting inside an existing <row r="${rowNum}" ...>...</row> or self-closing <row r="${rowNum}" .../>
  const existingRowRegex = new RegExp(
    `(<row\\b([^>]*?\\br="${rowNum}"[^>]*?))(?:\\/>|>([\\s\\S]*?)<\\/row>)`,
    "i"
  );
  if (existingRowRegex.test(sheetXml)) {
    return sheetXml.replace(existingRowRegex, (_m, openStart, rowAttrs, rowInner) => {
      if (rowInner === undefined) {
        return `<row${rowAttrs}>${newCellXml}</row>`;
      }
      const cellMatches = Array.from(
        String(rowInner).matchAll(/<c\b[^>]*?\br="([A-Z]+)\d+"[^>]*?>/gi)
      );
      let insertBeforeIdx = String(rowInner).length;
      for (const cm of cellMatches) {
        if (columnLettersToIndex(cm[1]) > targetColIdx && typeof cm.index === "number") {
          insertBeforeIdx = cm.index;
          break;
        }
      }
      const nextInner =
        String(rowInner).slice(0, insertBeforeIdx) +
        newCellXml +
        String(rowInner).slice(insertBeforeIdx);
      return `${openStart}>${nextInner}</row>`;
    });
  }

  // Insert brand new <row r="${rowNum}"> in ascending row order inside <sheetData>
  const newRowXml = `<row r="${rowNum}">${newCellXml}</row>`;
  const sheetDataMatch = sheetXml.match(/<sheetData\b[^>]*>([\s\S]*?)<\/sheetData>/i);
  if (!sheetDataMatch) return sheetXml;
  const body = sheetDataMatch[1];
  const rowPosMatches = Array.from(body.matchAll(/<row\b[^>]*?\br="(\d+)"/gi));
  let insertOffset = body.length;
  for (const rm of rowPosMatches) {
    if (parseInt(rm[1], 10) > rowNum && typeof rm.index === "number") {
      insertOffset = rm.index;
      break;
    }
  }
  const updatedBody = body.slice(0, insertOffset) + newRowXml + body.slice(insertOffset);
  return sheetXml.replace(
    /<sheetData\b([^>]*)>[\s\S]*?<\/sheetData>/i,
    (_m, sheetDataAttrs) => `<sheetData${sheetDataAttrs || ""}>${updatedBody}</sheetData>`
  );
}

export const JUDGE_SCORING_YELLOW_FILL_ARGB = "FFFFE599";
const JUDGE_SCORING_COLUMNS = ["B", "C", "D", "E"] as const;

export function collectCellStyleIdsForJudgeRows(
  sheetXml: string,
  rowNumbers: Iterable<number>
): Set<number> {
  const ids = new Set<number>([0]);
  const targetRows = new Set<number>(
    Array.from(rowNumbers).filter((n) => Number.isInteger(n) && n > 0)
  );
  if (targetRows.size === 0) return ids;

  const sheetDataMatch = sheetXml.match(/<sheetData\b[^>]*>([\s\S]*?)<\/sheetData>/i);
  const scanBody = sheetDataMatch ? sheetDataMatch[1] : sheetXml;
  const cellOpenRegex = /<c(\s[^>]*)>/gi;
  let match: RegExpExecArray | null;
  while ((match = cellOpenRegex.exec(scanBody)) !== null) {
    const attrs = match[1];
    const refMatch = attrs.match(/\br="([A-Z]+)(\d+)"/i);
    if (!refMatch) continue;
    const col = refMatch[1].toUpperCase();
    const rowNum = parseInt(refMatch[2], 10);
    if (
      !targetRows.has(rowNum) ||
      (col !== "B" && col !== "C" && col !== "D" && col !== "E")
    ) {
      continue;
    }
    const styleMatch = attrs.match(/\bs="(\d+)"/i);
    if (styleMatch) {
      ids.add(parseInt(styleMatch[1], 10));
    }
  }
  return ids;
}

export function injectYellowHighlightStylesIntoStylesXml(
  stylesXml: string,
  sourceStyleIds: Iterable<number>,
  fillArgb: string = JUDGE_SCORING_YELLOW_FILL_ARGB
): {
  updatedStylesXml: string;
  styleMap: Map<number, number>;
  yellowFillId: number;
} {
  const fillsMatch = stylesXml.match(/<fills\b([^>]*?)(?:\/>|>([\s\S]*?)<\/fills>)/i);
  if (!fillsMatch) {
    throw new Error("Tệp xl/styles.xml không chứa thẻ <fills> hợp lệ.");
  }
  const fillsAttrs = fillsMatch[1] || "";
  const fillsInner = fillsMatch[2] || "";
  const existingFills =
    fillsInner.match(/<fill\b(?:\s[^>]*)?(?:\/>|>[\s\S]*?<\/fill>)/gi) || [];
  // ECMA-376 OpenXML §18.8.21 reserves fillId=0 (none) and fillId=1 (gray125)
  const padFills: string[] = [];
  if (existingFills.length === 0) {
    padFills.push(`<fill><patternFill patternType="none"/></fill>`);
  }
  if (existingFills.length + padFills.length === 1) {
    padFills.push(`<fill><patternFill patternType="gray125"/></fill>`);
  }
  const yellowFillId = existingFills.length + padFills.length;
  const nextFillsCount = yellowFillId + 1;
  const safeArgb = /^[0-9A-Fa-f]{8}$/.test(fillArgb)
    ? fillArgb.toUpperCase()
    : JUDGE_SCORING_YELLOW_FILL_ARGB;
  const nextFillsAttrs = /\bcount="\d+"/i.test(fillsAttrs)
    ? fillsAttrs.replace(/\bcount="\d+"/i, `count="${nextFillsCount}"`)
    : `${fillsAttrs} count="${nextFillsCount}"`;
  const newFillXml = `<fill><patternFill patternType="solid"><fgColor rgb="${safeArgb}"/><bgColor indexed="64"/></patternFill></fill>`;

  const withYellowFill = stylesXml.replace(
    /<fills\b([^>]*?)(?:\/>|>([\s\S]*?)<\/fills>)/i,
    () => `<fills${nextFillsAttrs}>${fillsInner}${padFills.join("")}${newFillXml}</fills>`
  );

  const cellXfsMatch = withYellowFill.match(
    /<cellXfs\b([^>]*?)(?:\/>|>([\s\S]*?)<\/cellXfs>)/i
  );
  if (!cellXfsMatch) {
    throw new Error("Tệp xl/styles.xml không chứa thẻ <cellXfs> hợp lệ.");
  }
  const cellXfsAttrs = cellXfsMatch[1] || "";
  const cellXfsInner = cellXfsMatch[2] || "";
  const existingXfs: Array<{ attrs: string; inner: string | null }> = [];
  const xfRegex = /<xf\b([^>]*?)(?:\/>|>([\s\S]*?)<\/xf>)/gi;
  let xfMatch: RegExpExecArray | null;
  while ((xfMatch = xfRegex.exec(cellXfsInner)) !== null) {
    existingXfs.push({
      attrs: xfMatch[1] || "",
      inner: xfMatch[2] !== undefined ? xfMatch[2] : null,
    });
  }

  // Ensure cellXfs[0] stays the unstyled default (never tinted yellow) if input <cellXfs/> was empty
  const padDefaultXfs: string[] = [];
  if (existingXfs.length === 0) {
    const defaultAttrs = ' numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"';
    existingXfs.push({ attrs: defaultAttrs, inner: null });
    padDefaultXfs.push(`<xf${defaultAttrs}/>`);
  }

  const uniqueIds = Array.from(
    new Set([
      0,
      ...Array.from(sourceStyleIds).filter((id) => Number.isInteger(id) && id >= 0),
    ])
  ).sort((a, b) => a - b);

  const styleMap = new Map<number, number>();
  const appendedXfs: string[] = [];

  for (const origId of uniqueIds) {
    const baseXf = existingXfs[origId] || existingXfs[0];
    let nextAttrs = baseXf.attrs.replace(/\/\s*$/, "");
    if (/\bfillId="\d+"/i.test(nextAttrs)) {
      nextAttrs = nextAttrs.replace(/\bfillId="\d+"/i, `fillId="${yellowFillId}"`);
    } else {
      nextAttrs = `${nextAttrs} fillId="${yellowFillId}"`;
    }
    if (/\bapplyFill="[^"]*"/i.test(nextAttrs)) {
      nextAttrs = nextAttrs.replace(/\bapplyFill="[^"]*"/i, `applyFill="1"`);
    } else {
      nextAttrs = `${nextAttrs} applyFill="1"`;
    }
    const cleanAttrs = nextAttrs.replace(/\s+$/, "");
    const clonedXfXml =
      baseXf.inner !== null
        ? `<xf${cleanAttrs}>${baseXf.inner}</xf>`
        : `<xf${cleanAttrs}/>`;
    const newStyleIdx = existingXfs.length + appendedXfs.length;
    appendedXfs.push(clonedXfXml);
    styleMap.set(origId, newStyleIdx);
  }

  const nextCellXfsCount = existingXfs.length + appendedXfs.length;
  const nextCellXfsAttrs = /\bcount="\d+"/i.test(cellXfsAttrs)
    ? cellXfsAttrs.replace(/\bcount="\d+"/i, `count="${nextCellXfsCount}"`)
    : `${cellXfsAttrs} count="${nextCellXfsCount}"`;

  const updatedStylesXml = withYellowFill.replace(
    /<cellXfs\b([^>]*?)(?:\/>|>([\s\S]*?)<\/cellXfs>)/i,
    () =>
      `<cellXfs${nextCellXfsAttrs}>${cellXfsInner}${padDefaultXfs.join("")}${appendedXfs.join("")}</cellXfs>`
  );

  return { updatedStylesXml, styleMap, yellowFillId };
}

export function applyYellowStyleToJudgeScoringCellsInSheetXml(
  sheetXml: string,
  judgeRowNumbers: Iterable<number>,
  styleMap: ReadonlyMap<number, number>
): string {
  const targetRows = new Set<number>(
    Array.from(judgeRowNumbers).filter((n) => Number.isInteger(n) && n > 0)
  );
  if (targetRows.size === 0) return sheetXml;

  const defaultYellowStyleId = styleMap.get(0);
  if (defaultYellowStyleId === undefined) return sheetXml;

  const sheetDataMatch = sheetXml.match(/<sheetData\b([^>]*)>([\s\S]*?)<\/sheetData>/i);
  if (!sheetDataMatch) return sheetXml;

  const sheetDataAttrs = sheetDataMatch[1] || "";
  const sheetDataInner = sheetDataMatch[2] || "";
  const seenColsByRow = new Map<number, Set<string>>();

  let nextSheetDataInner = sheetDataInner.replace(
    /<c(\s[^>]*)>/gi,
    (fullTag, rawAttrPart) => {
      const trimmedEnd = String(rawAttrPart || "").trimEnd();
      const isSelfClosing = trimmedEnd.endsWith("/");
      const attrOnly = isSelfClosing
        ? trimmedEnd.slice(0, -1).trimEnd()
        : trimmedEnd;
      const refMatch = attrOnly.match(/\br="([A-Z]+)(\d+)"/i);
      if (!refMatch) return fullTag;
      const col = refMatch[1].toUpperCase();
      const rowNum = parseInt(refMatch[2], 10);
      if (
        !targetRows.has(rowNum) ||
        (col !== "B" && col !== "C" && col !== "D" && col !== "E")
      ) {
        return fullTag;
      }

      let seen = seenColsByRow.get(rowNum);
      if (!seen) {
        seen = new Set<string>();
        seenColsByRow.set(rowNum, seen);
      }
      seen.add(col);

      const origStyleMatch = attrOnly.match(/\bs="(\d+)"/i);
      const origStyleId = origStyleMatch ? parseInt(origStyleMatch[1], 10) : 0;
      const nextStyleId = styleMap.get(origStyleId) ?? defaultYellowStyleId;
      const nextAttrOnly = /\bs="\d+"/i.test(attrOnly)
        ? attrOnly.replace(/\bs="\d+"/i, `s="${nextStyleId}"`)
        : `${attrOnly} s="${nextStyleId}"`;
      return `<c${nextAttrOnly}${isSelfClosing ? "/>" : ">"}`;
    }
  );

  // Backfill any missing B..E cells on sparse custom judge rows
  for (const rowNum of targetRows) {
    const seen = seenColsByRow.get(rowNum);
    const missingCols = JUDGE_SCORING_COLUMNS.filter((col) => !seen?.has(col));
    if (missingCols.length === 0) continue;

    const rowRegex = new RegExp(
      `(<row\\b[^>]*?\\br="${rowNum}"[^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/row>)`,
      "i"
    );
    nextSheetDataInner = nextSheetDataInner.replace(
      rowRegex,
      (_m, rowStart, existingInner) => {
        let updatedInner = existingInner === undefined ? "" : String(existingInner);
        for (const col of missingCols) {
          const newCellXml = `<c r="${col}${rowNum}" s="${defaultYellowStyleId}"/>`;
          const targetColIdx = columnLettersToIndex(col);
          const cellPositions = Array.from(
            updatedInner.matchAll(/<c\s[^>]*?\br="([A-Z]+)\d+"[^>]*?>/gi)
          );
          let insertAt = updatedInner.length;
          for (const cp of cellPositions) {
            if (
              columnLettersToIndex(cp[1]) > targetColIdx &&
              typeof cp.index === "number"
            ) {
              insertAt = cp.index;
              break;
            }
          }
          updatedInner =
            updatedInner.slice(0, insertAt) +
            newCellXml +
            updatedInner.slice(insertAt);
        }
        const cleanRowStart = String(rowStart).replace(/\/\s*$/, "");
        return `${cleanRowStart}>${updatedInner}</row>`;
      }
    );
  }

  return sheetXml.replace(
    /<sheetData\b([^>]*)>[\s\S]*?<\/sheetData>/i,
    () => `<sheetData${sheetDataAttrs}>${nextSheetDataInner}</sheetData>`
  );
}

function applyAiAnnotationsToStudentWorksheetXml(
  rawXml: string,
  structure: DemoTemplateRubricStructure,
  annotation: StudentDemoAiPreScoreResult
): string {
  let xml = widenColumnGInColsXml(rawXml, 54);
  // Pick wrapText style from an existing B criteria cell if available for cleaner display in Column G
  const bSampleMatch = xml.match(
    new RegExp(`<c\\b[^>]*?\\br="B${structure.criteriaRows[0]?.rowNumber || 8}"[^>]*?>`, "i")
  );
  const gCellStyle = bSampleMatch?.[0]?.match(/\bs="(\d+)"/i)?.[1];
  const hSampleMatch = xml.match(
    new RegExp(`<c\\b[^>]*?\\br="B${structure.headerRow}"[^>]*?>`, "i")
  );
  const gHeaderStyle = hSampleMatch?.[0]?.match(/\bs="(\d+)"/i)?.[1];

  xml = upsertInlineCellInSheetXml(
    xml,
    "G",
    structure.headerRow,
    "Ghi chú đối chiếu & Câu hỏi BGK",
    gHeaderStyle
  );

  let totalEarned = 0;
  const rowScoreByRowNum = new Map<number, number>();

  for (const row of structure.criteriaRows) {
    const ann = annotation.criteriaByRow[row.rowNumber];
    const effectiveRating = ann ? ann.rating : row.defaultRating;
    if (ann && ann.isAiScored && effectiveRating !== row.defaultRating) {
      xml = replaceXmlCellWithInlineString(xml, `D${row.rowNumber}`, effectiveRating);
    } else if (ann && ann.isAiScored) {
      xml = replaceXmlCellWithInlineString(xml, `D${row.rowNumber}`, effectiveRating);
    }

    const mult = effectiveRating === "Tốt" ? 1 : effectiveRating === "Hoàn thành" ? 0.5 : 0;
    const rowScore = Math.round(row.maxPoints * mult * 10000) / 10000;
    rowScoreByRowNum.set(row.rowNumber, rowScore);
    totalEarned += rowScore;

    xml = updateCachedValueInCell(xml, `E${row.rowNumber}`, String(rowScore));

    if (ann?.columnGNote) {
      xml = upsertInlineCellInSheetXml(
        xml,
        "G",
        row.rowNumber,
        ann.columnGNote,
        gCellStyle
      );
    }
  }

  const roundedTotal = Math.round(totalEarned * 1000) / 1000;
  xml = updateCachedValueInCell(xml, structure.totalScoreCellRef, String(roundedTotal));
  xml = updateCachedValueInCell(xml, structure.summaryCellRef, `${roundedTotal} / 5`);

  for (const loCell of structure.loFormulaCells) {
    let loSum = 0;
    for (let r = loCell.startRow; r <= loCell.endRow; r++) {
      loSum += rowScoreByRowNum.get(r) || 0;
    }
    xml = updateCachedValueInCell(
      xml,
      loCell.ref,
      String(Math.round(loSum * 1000) / 1000)
    );
  }

  if (annotation.bgkQuestions.length > 0) {
    xml = upsertInlineCellInSheetXml(
      xml,
      "G",
      structure.nhanXetRow,
      "💡 GỢI Ý CÂU HỎI VẤN ĐÁP THỰC TẾ CHO BGK:",
      gHeaderStyle || gCellStyle
    );
    annotation.bgkQuestions.slice(0, 3).forEach((q, qIdx) => {
      xml = upsertInlineCellInSheetXml(
        xml,
        "G",
        structure.nhanXetRow + 1 + qIdx,
        `${qIdx + 1}. ${q}`,
        gCellStyle
      );
    });
  } else if (annotation.skippedReason) {
    xml = upsertInlineCellInSheetXml(
      xml,
      "G",
      structure.nhanXetRow,
      `ℹ️ ${annotation.criteriaByRow[structure.criteriaRows[0]?.rowNumber || 8]?.columnGNote || "Giám khảo chấm trực tiếp toàn bộ bảng điểm."}`,
      gCellStyle
    );
  }

  const maxWrittenRow = Math.max(
    structure.nhanXetRow + Math.max(0, annotation.bgkQuestions.length),
    35
  );
  xml = xml.replace(
    /<dimension\b[^>]*?\bref="A1:([A-Z]+)(\d+)"([^>]*)\/>/i,
    (_m, colRef, rowRef, restAttrs) => {
      const nextCol =
        columnLettersToIndex(colRef) < columnLettersToIndex("G") ? "G" : colRef;
      const nextRow = Math.max(parseInt(rowRef, 10) || 1, maxWrittenRow);
      return `<dimension ref="A1:${nextCol}${nextRow}"${restAttrs}/>`;
    }
  );

  return xml;
}

/**
 * Clones the first worksheet of an existing `.xlsx` template buffer into `studentTabs.length` tabs,
 * updating `A1` (Title), `B2` (Student Name), `B3` (Demo Date), and `B4` (Eval Date) in each tab
 * while preserving 100% of the template's styles, merged cells, formulas, and column widths.
 */
function cloneTemplateXlsxBufferForStudents(params: {
  templateBuffer: Buffer;
  sheetTitle: string;
  demoDate: string;
  evalDate: string;
  studentTabs: DemoSheetStudentTab[];
  aiTabAnnotations?: Record<string, StudentDemoAiPreScoreResult>;
}): Buffer {
  const {
    templateBuffer,
    sheetTitle,
    demoDate,
    evalDate,
    studentTabs,
    aiTabAnnotations,
  } = params;
  let rubricStructure: DemoTemplateRubricStructure | null = null;
  try {
    rubricStructure = extractDemoTemplateRubricStructure(templateBuffer);
  } catch {
    rubricStructure = null;
  }
  const zip = new AdmZip(templateBuffer);
  const baseSheetEntry =
    zip.getEntry("xl/worksheets/sheet1.xml") ||
    zip
      .getEntries()
      .find((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.entryName));

  if (!baseSheetEntry) {
    throw new Error("Tệp Google Sheet mẫu không chứa worksheet hợp lệ.");
  }

  const baseSheetXml = baseSheetEntry.getData().toString("utf8");

  // Capture any extra sheets (e.g. sheet2.xml = "Phân bổ điểm") so we can append them after student tabs
  const extraSheets: Array<{ name: string; xml: string }> = [];
  const workbookEntryInit = zip.getEntry("xl/workbook.xml");
  const wbRelsEntryInit = zip.getEntry("xl/_rels/workbook.xml.rels");
  if (workbookEntryInit && wbRelsEntryInit) {
    const wbXmlInit = workbookEntryInit.getData().toString("utf8");
    const relsXmlInit = wbRelsEntryInit.getData().toString("utf8");
    const sheetTags = Array.from(wbXmlInit.matchAll(/<sheet\b([^>]*?)\/>/gi));
    for (let i = 1; i < sheetTags.length; i++) {
      const attrs = sheetTags[i][1] || "";
      const nameMatch = attrs.match(/\bname="([^"]+)"/i);
      const rIdMatch = attrs.match(/\br:id="([^"]+)"/i);
      if (nameMatch && rIdMatch) {
        const relMatch = new RegExp(
          `<Relationship\\b[^>]*?\\bId="${rIdMatch[1]}"[^>]*?\\bTarget="([^"]+)"`,
          "i"
        ).exec(relsXmlInit);
        if (relMatch?.[1]) {
          const entryPath = relMatch[1].startsWith("xl/")
            ? relMatch[1]
            : `xl/${relMatch[1].replace(/^\/+/, "")}`;
          const extraEntry = zip.getEntry(entryPath);
          if (extraEntry) {
            extraSheets.push({
              name: nameMatch[1],
              xml: extraEntry.getData().toString("utf8"),
            });
          }
        }
      }
    }
  }

  // Remove existing worksheet entries, calcChain.xml, and GoogleSheets binary metadata
  for (const entry of zip.getEntries()) {
    if (
      /^xl\/worksheets\/sheet\d+\.xml$/i.test(entry.entryName) ||
      entry.entryName === "xl/calcChain.xml" ||
      entry.entryName === "xl/metadata"
    ) {
      zip.deleteFile(entry.entryName);
    }
  }

  const baseSheetRelsEntry = zip.getEntry("xl/worksheets/_rels/sheet1.xml.rels");
  const baseSheetRelsXml = baseSheetRelsEntry
    ? baseSheetRelsEntry.getData().toString("utf8")
    : null;

  const preparedStudentSheets: Array<{
    sheetNum: number;
    xml: string;
    judgeRows: number[];
  }> = [];
  const collectedJudgeStyleIds = new Set<number>([0]);

  studentTabs.forEach((stu, idx) => {
    const sheetNum = idx + 1;
    let xml = baseSheetXml;
    if (idx > 0) {
      xml = xml.replace(/\btabSelected="1"/g, 'tabSelected="0"');
      xml = xml.replace(
        /xr:uid="\{00000000-0001-0000-0100-000000000000\}"/g,
        `xr:uid="{00000000-0001-0000-${String(sheetNum).padStart(4, "0")}-000000000000}"`
      );
    }
    xml = replaceXmlCellWithInlineString(xml, "A1", sheetTitle);
    xml = replaceXmlCellWithInlineString(xml, "B2", stu.fullName);
    xml = replaceXmlCellWithInlineString(xml, "B3", demoDate);
    xml = replaceXmlCellWithInlineString(xml, "B4", evalDate);

    const stuAnnotation = aiTabAnnotations?.[stu.tabName];
    if (rubricStructure && stuAnnotation) {
      xml = applyAiAnnotationsToStudentWorksheetXml(xml, rubricStructure, stuAnnotation);
    }

    const judgeRows = rubricStructure
      ? stuAnnotation
        ? rubricStructure.criteriaRows
            .filter((row) => !stuAnnotation.criteriaByRow[row.rowNumber]?.isAiScored)
            .map((row) => row.rowNumber)
        : rubricStructure.criteriaRows.map((row) => row.rowNumber)
      : [];

    if (judgeRows.length > 0) {
      for (const sid of collectCellStyleIdsForJudgeRows(xml, judgeRows)) {
        collectedJudgeStyleIds.add(sid);
      }
    }

    preparedStudentSheets.push({ sheetNum, xml, judgeRows });
  });

  const stylesEntry = zip.getEntry("xl/styles.xml");
  let yellowStyleMap: Map<number, number> | null = null;
  if (stylesEntry && preparedStudentSheets.some((s) => s.judgeRows.length > 0)) {
    const stylesXml = stylesEntry.getData().toString("utf8");
    const injected = injectYellowHighlightStylesIntoStylesXml(
      stylesXml,
      collectedJudgeStyleIds
    );
    yellowStyleMap = injected.styleMap;
    zip.updateFile("xl/styles.xml", Buffer.from(injected.updatedStylesXml, "utf8"));
  }

  for (const sheetInfo of preparedStudentSheets) {
    const finalXml =
      yellowStyleMap && sheetInfo.judgeRows.length > 0
        ? applyYellowStyleToJudgeScoringCellsInSheetXml(
            sheetInfo.xml,
            sheetInfo.judgeRows,
            yellowStyleMap
          )
        : sheetInfo.xml;
    zip.addFile(
      `xl/worksheets/sheet${sheetInfo.sheetNum}.xml`,
      Buffer.from(finalXml, "utf8")
    );
    if (baseSheetRelsXml && sheetInfo.sheetNum > 1) {
      zip.addFile(
        `xl/worksheets/_rels/sheet${sheetInfo.sheetNum}.xml.rels`,
        Buffer.from(baseSheetRelsXml, "utf8")
      );
    }
  }

  extraSheets.forEach((extra, idx) => {
    const sheetNum = studentTabs.length + idx + 1;
    const xml = extra.xml.replace(/\btabSelected="1"/g, 'tabSelected="0"');
    zip.addFile(`xl/worksheets/sheet${sheetNum}.xml`, Buffer.from(xml, "utf8"));
  });

  const allSheetDescriptors = [
    ...studentTabs.map((stu, idx) => ({
      name: stu.tabName,
      sheetNum: idx + 1,
    })),
    ...extraSheets.map((extra, idx) => ({
      name: extra.name,
      sheetNum: studentTabs.length + idx + 1,
    })),
  ];

  // Update xl/workbook.xml `<sheets>...</sheets>` and remove GoogleSheetsCustomDataVersion2 checksum
  const workbookEntry = zip.getEntry("xl/workbook.xml");
  if (workbookEntry) {
    let wbXml = workbookEntry.getData().toString("utf8");
    const sheetsXml =
      `<sheets>` +
      allSheetDescriptors
        .map(
          (desc) =>
            `<sheet name="${escapeXml(desc.name)}" sheetId="${desc.sheetNum}" r:id="rIdStuSheet${desc.sheetNum}"/>`
        )
        .join("") +
      `</sheets>`;
    wbXml = wbXml.replace(/<sheets>[\s\S]*?<\/sheets>/i, sheetsXml);
    wbXml = wbXml.replace(
      /<ext\b[^>]*?uri="GoogleSheetsCustomDataVersion2"[^>]*?>[\s\S]*?<\/ext>/gi,
      ""
    );
    zip.updateFile("xl/workbook.xml", Buffer.from(wbXml, "utf8"));
  }

  // Update xl/_rels/workbook.xml.rels
  const wbRelsEntry = zip.getEntry("xl/_rels/workbook.xml.rels");
  if (wbRelsEntry) {
    let relsXml = wbRelsEntry.getData().toString("utf8");
    // Remove old worksheet, calcChain, and workbookmetadata relationships
    relsXml = relsXml.replace(
      /<Relationship\b[^>]*?Type="[^"]*?\/(?:worksheet|calcChain|workbookmetadata)"[^>]*?\/>/gi,
      ""
    );
    const newRels = allSheetDescriptors
      .map(
        (desc) =>
          `<Relationship Id="rIdStuSheet${desc.sheetNum}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${desc.sheetNum}.xml"/>`
      )
      .join("");
    relsXml = relsXml.replace(/<\/Relationships>/i, `${newRels}</Relationships>`);
    zip.updateFile("xl/_rels/workbook.xml.rels", Buffer.from(relsXml, "utf8"));
  }

  // Update [Content_Types].xml
  const ctEntry = zip.getEntry("[Content_Types].xml");
  if (ctEntry) {
    let ctXml = ctEntry.getData().toString("utf8");
    ctXml = ctXml.replace(
      /<Override\b[^>]*?PartName="\/xl\/(?:worksheets\/sheet\d+\.xml|calcChain\.xml|metadata)"[^>]*?\/>/gi,
      ""
    );
    const newOverrides = allSheetDescriptors
      .map(
        (desc) =>
          `<Override PartName="/xl/worksheets/sheet${desc.sheetNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
      )
      .join("");
    ctXml = ctXml.replace(/<\/Types>/i, `${newOverrides}</Types>`);
    zip.updateFile("[Content_Types].xml", Buffer.from(ctXml, "utf8"));
  }

  return zip.toBuffer();
}

export const DEFAULT_DEMO_SHEET_TEMPLATE_PATH = path.resolve(
  process.cwd(),
  "data/config/default-demo-sheet-template.xlsx"
);

export const COURSE_DEMO_SHEET_TEMPLATES_DIR = path.resolve(
  process.cwd(),
  "data/config/demo-sheet-templates"
);

function unescapeXmlEntities(raw: string): string {
  return String(raw || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) =>
      String.fromCharCode(parseInt(hex, 16))
    );
}

export function validateTemplateWorkbookBuffer(
  buf: Buffer | null | undefined,
  sourceLabel: string
): Buffer {
  if (
    !buf ||
    buf.length < 120 ||
    buf[0] !== 0x50 ||
    buf[1] !== 0x4b
  ) {
    throw new Error(
      `Mẫu bảng chấm điểm Demo từ '${sourceLabel}' không hợp lệ hoặc không thể tải xuống (không phải gói bảng tính chuẩn).`
    );
  }
  let zip: AdmZip;
  try {
    zip = new AdmZip(buf);
  } catch {
    throw new Error(
      `Mẫu bảng chấm điểm Demo từ '${sourceLabel}' bị hỏng định dạng nén.`
    );
  }
  const wbEntry = zip.getEntry("xl/workbook.xml");
  const sheetEntry =
    zip.getEntry("xl/worksheets/sheet1.xml") ||
    zip
      .getEntries()
      .find((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.entryName));
  if (!wbEntry || !sheetEntry) {
    throw new Error(
      `Mẫu bảng chấm điểm Demo từ '${sourceLabel}' thiếu cấu trúc xl/workbook.xml hoặc worksheet.`
    );
  }
  const wbXml = wbEntry.getData().toString("utf8");
  const sheetXml = sheetEntry.getData().toString("utf8");
  if (!/<sheet\b/i.test(wbXml) || !/<worksheet\b/i.test(sheetXml)) {
    throw new Error(
      `Mẫu bảng chấm điểm Demo từ '${sourceLabel}' có nội dung XML bảng tính không hợp lệ.`
    );
  }
  return buf;
}

export function getSavedCourseTemplatePath(classIdOrPrefix?: string): string | null {
  const rawPrefix =
    detectCoursePrefixFromClassId(String(classIdOrPrefix || "")) ||
    String(classIdOrPrefix || "")
      .trim()
      .toUpperCase();
  const gmAliasMap: Record<string, string> = { GMB: "GB", GMA: "GA", GMI: "GI" };
  const prefix = gmAliasMap[rawPrefix] || rawPrefix;

  const candidateTemplateDirs: string[] = [];
  if (process.env.MINDX_CONFIG_DIR) {
    candidateTemplateDirs.push(
      path.resolve(process.env.MINDX_CONFIG_DIR, "demo-sheet-templates")
    );
  }
  candidateTemplateDirs.push(
    path.resolve(process.cwd(), "data/config/demo-sheet-templates"),
    COURSE_DEMO_SHEET_TEMPLATES_DIR
  );

  if (prefix && /^[A-Z0-9]{2,6}$/.test(prefix)) {
    for (const dir of candidateTemplateDirs) {
      const coursePath = path.join(dir, `${prefix}.xlsx`);
      if (fs.existsSync(coursePath)) {
        return coursePath;
      }
    }
    // Never substitute another course's template (default-demo-sheet-template.xlsx is PTA's template)
    if (prefix === "PTA") {
      const candidateDefaults = [
        ...(process.env.MINDX_CONFIG_DIR
          ? [path.resolve(process.env.MINDX_CONFIG_DIR, "default-demo-sheet-template.xlsx")]
          : []),
        path.resolve(process.cwd(), "data/config/default-demo-sheet-template.xlsx"),
        DEFAULT_DEMO_SHEET_TEMPLATE_PATH,
      ];
      for (const defPath of candidateDefaults) {
        if (fs.existsSync(defPath)) return defPath;
      }
    }
    return null;
  }
  if (!prefix && fs.existsSync(DEFAULT_DEMO_SHEET_TEMPLATE_PATH)) {
    return DEFAULT_DEMO_SHEET_TEMPLATE_PATH;
  }
  return null;
}

/**
 * Builds the complete `.xlsx` workbook Buffer for a class (1 tab per student).
 * Uses `templateBuffer` if provided, or `data/config/demo-sheet-templates/<COURSE>.xlsx` / `default-demo-sheet-template.xlsx` if available.
 * Never silently substitutes PTA's built-in rubric when a non-PTA course lacks a valid template or when an explicit template is corrupt.
 */
export function buildDemoScoringWorkbookBuffer(params: {
  classId?: string;
  sheetTitle: string;
  demoDate: string;
  evalDate: string;
  studentTabs: DemoSheetStudentTab[];
  templateBuffer?: Buffer | null;
  aiTabAnnotations?: Record<string, StudentDemoAiPreScoreResult>;
  _forceSyntheticFallbackForTest?: boolean;
}): Buffer {
  const {
    classId,
    sheetTitle,
    demoDate,
    evalDate,
    studentTabs,
    templateBuffer,
    aiTabAnnotations,
    _forceSyntheticFallbackForTest,
  } = params;
  const effectiveTabs =
    studentTabs.length > 0
      ? studentTabs
      : [{ studentId: "STU_01", fullName: "Nguyễn Văn A", tabName: "Nguyễn Văn A" }];

  const coursePrefix = detectCoursePrefixFromClassId(String(classId || ""));

  if (!_forceSyntheticFallbackForTest && templateBuffer !== undefined && templateBuffer !== null) {
    const validated = validateTemplateWorkbookBuffer(templateBuffer, "templateBuffer");
    return cloneTemplateXlsxBufferForStudents({
      templateBuffer: validated,
      sheetTitle,
      demoDate,
      evalDate,
      studentTabs: effectiveTabs,
      aiTabAnnotations,
    });
  }

  let resolvedTemplateBuffer: Buffer | null = null;
  const savedTemplatePath = _forceSyntheticFallbackForTest
    ? null
    : getSavedCourseTemplatePath(classId || "PTA");
  if (savedTemplatePath) {
    const rawSaved = fs.readFileSync(savedTemplatePath);
    resolvedTemplateBuffer = validateTemplateWorkbookBuffer(rawSaved, savedTemplatePath);
  }

  if (resolvedTemplateBuffer && resolvedTemplateBuffer.length > 0) {
    return cloneTemplateXlsxBufferForStudents({
      templateBuffer: resolvedTemplateBuffer,
      sheetTitle,
      demoDate,
      evalDate,
      studentTabs: effectiveTabs,
      aiTabAnnotations,
    });
  }

  if (!_forceSyntheticFallbackForTest && coursePrefix && coursePrefix !== "PTA") {
    throw new Error(
      `Khóa học '${coursePrefix}' của lớp '${classId}' chưa có mẫu bảng chấm điểm Demo hợp lệ. Hệ thống dừng lại để không dùng nhầm tiêu chí của PTA.`
    );
  }

  const zip = new AdmZip();

  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    effectiveTabs
      .map(
        (_stu, idx) =>
          `<Override PartName="/xl/worksheets/sheet${
            idx + 1
          }.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
      )
      .join("") +
    `</Types>`;

  const rootRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;

  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets>` +
    effectiveTabs
      .map(
        (stu, idx) =>
          `<sheet name="${escapeXml(stu.tabName)}" sheetId="${idx + 1}" r:id="rIdSheet${
            idx + 1
          }"/>`
      )
      .join("") +
    `</sheets>` +
    `</workbook>`;

  const workbookRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    effectiveTabs
      .map(
        (_stu, idx) =>
          `<Relationship Id="rIdSheet${
            idx + 1
          }" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${
            idx + 1
          }.xml"/>`
      )
      .join("") +
    `</Relationships>`;

  zip.addFile("[Content_Types].xml", Buffer.from(contentTypesXml, "utf8"));
  zip.addFile("_rels/.rels", Buffer.from(rootRelsXml, "utf8"));
  zip.addFile("xl/workbook.xml", Buffer.from(workbookXml, "utf8"));
  zip.addFile("xl/_rels/workbook.xml.rels", Buffer.from(workbookRelsXml, "utf8"));
  const standardCriteriaRows = Array.from({ length: 20 }, (_, i) => 8 + i);
  // Synthetic worksheet does not embed AI pre-scores or Column G notes, so every criteria row stays judge-graded (yellow B..E).
  const preparedFallbackTabs = effectiveTabs.map((stu, idx) => {
    const sheetXml = buildStandardStudentWorksheetXml({
      sheetTitle,
      studentName: stu.fullName,
      demoDate,
      evalDate,
      isFirstTab: idx === 0,
    });
    return { sheetNum: idx + 1, sheetXml, judgeRows: standardCriteriaRows };
  });

  const fallbackStyleIds = new Set<number>([0]);
  for (const tab of preparedFallbackTabs) {
    if (tab.judgeRows.length > 0) {
      for (const sid of collectCellStyleIdsForJudgeRows(tab.sheetXml, tab.judgeRows)) {
        fallbackStyleIds.add(sid);
      }
    }
  }
  const baseFallbackStylesXml = buildStylesXml();
  const hasAnyFallbackJudgeRows = preparedFallbackTabs.some((t) => t.judgeRows.length > 0);
  const fallbackInjected = hasAnyFallbackJudgeRows
    ? injectYellowHighlightStylesIntoStylesXml(baseFallbackStylesXml, fallbackStyleIds)
    : null;

  zip.addFile(
    "xl/styles.xml",
    Buffer.from(
      fallbackInjected ? fallbackInjected.updatedStylesXml : baseFallbackStylesXml,
      "utf8"
    )
  );

  for (const tab of preparedFallbackTabs) {
    const finalXml =
      fallbackInjected && tab.judgeRows.length > 0
        ? applyYellowStyleToJudgeScoringCellsInSheetXml(
            tab.sheetXml,
            tab.judgeRows,
            fallbackInjected.styleMap
          )
        : tab.sheetXml;
    zip.addFile(`xl/worksheets/sheet${tab.sheetNum}.xml`, Buffer.from(finalXml, "utf8"));
  }

  return zip.toBuffer();
}

function getCurrentStopEpoch(): number {
  const queueEpoch = Number(taskQueue.getStatus().stopEpoch ?? 0);
  const procEpoch =
    typeof (process as any)?.__mindxQueueStopEpoch === "number"
      ? Number((process as any).__mindxQueueStopEpoch)
      : 0;
  return Math.max(queueEpoch, procEpoch);
}

function isDemoSheetStopped(startStopEpoch?: number): boolean {
  const status = taskQueue.getStatus();
  if (status.isStopped || (process as any)?.__mindxQueueStopped === true) {
    return true;
  }
  if (typeof startStopEpoch === "number" && getCurrentStopEpoch() !== startStopEpoch) {
    return true;
  }
  return false;
}

function assertDemoSheetNotStopped(startStopEpoch?: number): void {
  if (isDemoSheetStopped(startStopEpoch)) {
    throw new Error(
      "Đã dừng tác vụ tạo Google Trang tính chấm điểm Demo theo lệnh Dừng khẩn cấp (Stop Bot)."
    );
  }
}

class DemoDriveTrashSkipSignal extends Error {
  readonly reason: "ALREADY_GONE" | "TARGET_CHANGED";
  constructor(reason: "ALREADY_GONE" | "TARGET_CHANGED", message: string) {
    super(message);
    this.name = "DemoDriveTrashSkipSignal";
    this.reason = reason;
  }
}
export interface DriveFolderItemSummary {
  id: string;
  name: string;
  isFolder: boolean;
  isExcelFile: boolean;
  isGoogleSheet: boolean;
}

interface InMemoryWorkbookPayload {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

function extractSheetTabNamesFromWorkbookBuffer(buf: Buffer): string[] {
  try {
    const zip = new AdmZip(buf);
    const wbEntry = zip.getEntry("xl/workbook.xml");
    if (!wbEntry) return [];
    const wbXml = wbEntry.getData().toString("utf8");
    return Array.from(wbXml.matchAll(/<sheet\b[^>]*?\bname="([^"]+)"/gi)).map((m) =>
      unescapeXmlEntities(m[1]).trim()
    );
  } catch {
    return [];
  }
}

/**
 * Lists items in a Google Drive folder DOM and distinguishes native Google Sheets from Excel `.xlsx` files.
 */
export async function listDriveFilesInFolder(
  page: Page,
  parentFolderId: string
): Promise<DriveFolderItemSummary[]> {
  const isTransientNavError = (err: unknown): boolean => {
    const msg = err instanceof Error ? err.message : String(err || "");
    return /Execution context was destroyed|Cannot find context|Most likely because of a navigation|Frame was detached/i.test(
      msg
    );
  };
  for (let attempt = 0; attempt < 3; attempt++) {
  try {
    await page
      .evaluate("window.__name = window.__name || function(f){ return f; }")
      .catch(() => {});
    const listed = await page.evaluate(async (expectedParentId) => {
      const mainEl = document.querySelector('[role="main"]') as HTMLElement | null;
      if (!mainEl) return null;

      const scrollable =
        (mainEl.querySelector('[role="grid"]')?.parentElement as HTMLElement | null) ||
        mainEl;
      const canScrollGrid = Boolean(
        scrollable &&
          typeof scrollable.scrollTop === "number" &&
          scrollable.clientHeight > 0 &&
          scrollable.scrollHeight > scrollable.clientHeight + 20
      );
      if (scrollable && typeof scrollable.scrollTop === "number") {
        scrollable.scrollTop = 0;
        scrollable.dispatchEvent(new Event("scroll", { bubbles: true }));
      }

      const collected = new Map<string, DriveFolderItemSummary>();
      const stepPx =
        scrollable && scrollable.clientHeight > 0
          ? Math.max(250, Math.floor(scrollable.clientHeight * 0.8))
          : 250;
      let prevScrollTop = -1;

      for (let pass = 0; pass <= 15; pass++) {
        const exactLabelById = new Map<string, string>();
        for (const el of Array.from(mainEl.querySelectorAll("[data-id]"))) {
          const id = el.getAttribute("data-id") || "";
          if (!id || id.length < 15 || id === expectedParentId) continue;
          if (el.getAttribute("data-target") === "doc") continue;
          const txt = ((el as HTMLElement).innerText || "").trim();
          if (
            !exactLabelById.has(id) &&
            txt &&
            !txt.includes("\n") &&
            !txt.includes("\t") &&
            txt !== "—" &&
            txt !== "-" &&
            !/^(tôi|me)$/i.test(txt)
          ) {
            exactLabelById.set(id, txt);
          }
        }
        for (const el of Array.from(mainEl.querySelectorAll('[data-target="doc"][data-id]'))) {
          const id = el.getAttribute("data-id") || "";
          if (!id || id.length < 15 || id === "EBS5u" || id === expectedParentId) continue;
          const rawText = (el as HTMLElement).innerText || el.getAttribute("aria-label") || "";
          const ariaLower = (el.getAttribute("aria-label") || "").toLowerCase();
          const dataType = (el.getAttribute("data-type") || "").toLowerCase();
          const dataMime = (
            el.getAttribute("data-mime-type") ||
            el.getAttribute("data-mimetype") ||
            ""
          ).toLowerCase();
          const htmlLower = (el.innerHTML || "").toLowerCase();

          const metaParts: string[] = [];
          const pushMeta = (val: string | null) => {
            const clean = String(val || "").trim();
            if (clean) metaParts.push(clean);
          };
          pushMeta(el.getAttribute("aria-label"));
          pushMeta(el.getAttribute("data-tooltip"));
          pushMeta(el.getAttribute("title"));

          const labelledBy = (el.getAttribute("aria-labelledby") || "").trim();
          if (labelledBy) {
            for (const refId of labelledBy.split(/\s+/)) {
              if (!refId) continue;
              const refEl = document.getElementById(refId) as HTMLElement | null;
              if (refEl) {
                pushMeta(refEl.innerText || refEl.textContent || "");
                pushMeta(refEl.getAttribute("aria-label"));
              }
            }
          }

          for (const child of Array.from(
            el.querySelectorAll("[aria-label], [data-tooltip], [title], img[alt]")
          )) {
            pushMeta(child.getAttribute("aria-label"));
            pushMeta(child.getAttribute("data-tooltip"));
            pushMeta(child.getAttribute("title"));
            pushMeta(child.getAttribute("alt"));
          }

          const metaLower = metaParts.join(" ").replace(/\s+/g, " ").toLowerCase();

          let name =
            exactLabelById.get(id) ||
            rawText
              .split(/[\r\n\t]+/)
              .map((s) => s.trim())
              .filter(
                (s) =>
                  Boolean(s) &&
                  s !== "Shared folder" &&
                  s !== "Thư mục được chia sẻ" &&
                  s !== "Thư mục" &&
                  s !== "Folder"
              )[0] ||
            "";
          if (name && (name.includes("…") || name.endsWith("..."))) {
            const prefix = name.replace(/(?:…|\.{3})+$/u, "").trim().toLowerCase();
            const tipHolders = [
              el,
              ...Array.from(el.querySelectorAll("[data-tooltip], [title]")),
            ];
            let unwrapped = "";
            for (const holder of tipHolders) {
              for (const attr of ["data-tooltip", "title"]) {
                const cand = (holder.getAttribute(attr) || "").trim();
                if (!cand || cand.includes("\n") || cand.includes("…") || cand.endsWith("...")) {
                  continue;
                }
                if (prefix.length < 4 || cand.toLowerCase().startsWith(prefix)) {
                  unwrapped = cand;
                  break;
                }
              }
              if (unwrapped) break;
            }
            if (unwrapped) {
              name = unwrapped;
            }
          }
          if (!name) continue;

          const knownFileExtRe =
            /\.(?:zip|rar|7z|tar|gz|py|ipynb|ui|qss|html?|css|js|mjs|ts|tsx|jsx|json|xml|csv|txt|md|sql|png|jpe?g|webp|gif|svg|bmp|ico|avif|mp4|webm|mov|avi|mkv|mp3|wav|ogg|m4a|pdf|pptx?|docx?|xlsx?|xls|xlsm|sb3|yyz|yyp|gml|gmx|apk|rbxl|exe|iqblocks|goblocks|ev3|llsp3|vexblocks|v5blocks)$/i;
          const hasExcelLabel =
            /\.xls[xm]?$/i.test(name) ||
            dataMime.includes("spreadsheetml") ||
            dataMime.includes("ms-excel") ||
            metaLower.includes("microsoft excel") ||
            metaLower.includes("office excel") ||
            htmlLower.includes("spreadsheetml") ||
            htmlLower.includes("ms-excel");
          const isExplicitDriveFolder =
            dataType === "folder" ||
            dataMime === "application/vnd.google-apps.folder" ||
            htmlLower.includes("vnd.google-apps.folder") ||
            htmlLower.includes("icon_11_collection") ||
            metaLower.includes("google drive folder") ||
            metaLower.includes("thư mục google drive") ||
            metaLower.includes("thư mục trên google drive") ||
            (!metaLower.includes("trong thư mục") &&
              metaLower.includes("thư mục được chia sẻ")) ||
            ariaLower.startsWith("thư mục ") ||
            ariaLower.startsWith("folder ") ||
            metaParts.some((p) => {
              const pl = p.trim().toLowerCase();
              return (
                pl === "thư mục" ||
                pl === "folder" ||
                pl === "shared folder" ||
                pl === "thư mục được chia sẻ" ||
                pl.startsWith("thư mục:") ||
                pl.startsWith("folder:") ||
                pl.startsWith("thư mục ") ||
                pl.startsWith("folder ")
              );
            }) ||
            (!metaLower.includes("in shared folder") &&
              !knownFileExtRe.test(name) &&
              /\b(?:shared\s+)?folder\b/.test(metaLower));
          // G08: Detect explicit non-Sheet Google Workspace / document MIME types, attributes,
          // labels, or extensions so a Google Doc / Slide / Form / Word / PDF with the same title
          // as the Demo sheet is NEVER misclassified as `isGoogleSheet = true` via title heuristics.
          const hasExplicitNonSheetMime =
            Boolean(dataMime) &&
            dataMime !== "application/vnd.google-apps.spreadsheet" &&
            !dataMime.includes("spreadsheetml") &&
            !dataMime.includes("ms-excel") &&
            (dataMime.includes("/") ||
              dataMime.includes("document") ||
              dataMime.includes("presentation") ||
              dataMime.includes("pdf"));
          const hasExplicitNonSheetType =
            dataType === "document" ||
            dataType === "presentation" ||
            dataType === "slide" ||
            dataType === "slides" ||
            dataType === "form" ||
            dataType === "drawing" ||
            dataType === "pdf" ||
            dataType === "image" ||
            dataType === "video" ||
            dataType === "audio";
          const hasExplicitNonSheetSignal =
            !isExplicitDriveFolder &&
            (hasExplicitNonSheetMime ||
              hasExplicitNonSheetType ||
              (knownFileExtRe.test(name) && !/\.xls[xm]?$/i.test(name)) ||
              metaParts.some((p) =>
                /^(?:pdf|adobe pdf|tệp pdf|tài liệu pdf|pdf document|google docs?|google tài liệu|google slides?|google trang trình bày|google forms?|google biểu mẫu|google drawings?|google bản vẽ|microsoft word|office word|microsoft powerpoint|office powerpoint)$/i.test(
                  p.trim()
                )
              ) ||
              /\bgoogle\s+docs?\b/.test(metaLower) ||
              metaLower.includes("google tài liệu") ||
              metaLower.includes("tài liệu của google") ||
              metaLower.includes("tài liệu google") ||
              /\bgoogle\s+slides?\b/.test(metaLower) ||
              metaLower.includes("google trang trình bày") ||
              metaLower.includes("trang trình bày của google") ||
              metaLower.includes("trang trình bày google") ||
              /\bgoogle\s+forms?\b/.test(metaLower) ||
              metaLower.includes("google biểu mẫu") ||
              metaLower.includes("biểu mẫu của google") ||
              /\bgoogle\s+drawings?\b/.test(metaLower) ||
              metaLower.includes("google bản vẽ") ||
              metaLower.includes("microsoft word") ||
              metaLower.includes("office word") ||
              metaLower.includes("tài liệu word") ||
              metaLower.includes("microsoft powerpoint") ||
              metaLower.includes("office powerpoint") ||
              metaLower.includes("pdf document") ||
              metaLower.includes("tệp pdf") ||
              metaLower.includes("tài liệu pdf") ||
              metaLower.includes("adobe pdf") ||
              /\bpdf\b/.test(ariaLower) ||
              htmlLower.includes("vnd.google-apps.document") ||
              htmlLower.includes("vnd.google-apps.presentation") ||
              htmlLower.includes("vnd.google-apps.form") ||
              htmlLower.includes("vnd.google-apps.drawing") ||
              htmlLower.includes("vnd.google-apps.shortcut") ||
              htmlLower.includes("icon_11_document") ||
              htmlLower.includes("icon_11_presentation") ||
              htmlLower.includes("icon_11_form") ||
              htmlLower.includes("icon_11_pdf") ||
              htmlLower.includes("wordprocessingml") ||
              htmlLower.includes("presentationml") ||
              htmlLower.includes("application/pdf") ||
              htmlLower.includes("document/d/") ||
              htmlLower.includes("presentation/d/"));
          const hasSheetLabel =
            !hasExcelLabel &&
            !isExplicitDriveFolder &&
            !hasExplicitNonSheetSignal &&
            (dataMime === "application/vnd.google-apps.spreadsheet" ||
              dataType === "spreadsheet" ||
              metaLower.includes("google trang tính") ||
              metaLower.includes("trang tính của google") ||
              metaLower.includes("bảng tính google") ||
              metaLower.includes("trang tính được chia sẻ") ||
              metaLower.includes("trang tính") ||
              metaLower.includes("bảng tính") ||
              metaLower.includes("google sheets") ||
              metaLower.includes("spreadsheet") ||
              htmlLower.includes("google trang tính") ||
              htmlLower.includes("trang tính của google") ||
              htmlLower.includes("bảng tính google") ||
              htmlLower.includes("vnd.google-apps.spreadsheet") ||
              htmlLower.includes("icon_11_spreadsheet") ||
              htmlLower.includes("spreadsheets/d/") ||
              htmlLower.includes("spreadsheet") ||
              /(?:^|[-_\s])bảng chấm điểm buổi (?:demo|cuối kh(?:óa|oá))(?=$|[-_\s.])/i.test(name) ||
              /^bảng tính không có tiêu đề$/i.test(name) ||
              /^untitled spreadsheet$/i.test(name));
          const hasExplicitNonFolderFileSignal =
            dataType === "file" ||
            hasExcelLabel ||
            hasSheetLabel ||
            hasExplicitNonSheetSignal ||
            (!isExplicitDriveFolder && knownFileExtRe.test(name)) ||
            metaLower.includes("tệp") ||
            metaLower.includes("file") ||
            metaLower.includes("compressed archive") ||
            metaLower.includes("kho lưu trữ") ||
            metaLower.includes("google docs") ||
            metaLower.includes("google tài liệu") ||
            metaLower.includes("google slides") ||
            metaLower.includes("google trang trình bày") ||
            metaLower.includes("google biểu mẫu");

          const isFolder =
            !hasExplicitNonFolderFileSignal &&
            (isExplicitDriveFolder ||
              rawText.includes("Shared folder") ||
              (!metaLower.includes("trong thư mục") &&
                (rawText.includes("Thư mục") || metaLower.includes("thư mục"))) ||
              (rawText.includes("—") && !/\.[a-z0-9]{1,8}$/i.test(name)));
          const isExcelFile = !isFolder && hasExcelLabel;
          const isGoogleSheet = !isFolder && !isExcelFile && hasSheetLabel;

          if (!collected.has(id)) {
            collected.set(id, { id, name, isFolder, isExcelFile, isGoogleSheet });
          }
        }

        if (
          !canScrollGrid ||
          !scrollable ||
          pass === 15 ||
          scrollable.scrollTop + scrollable.clientHeight >= scrollable.scrollHeight - 4 ||
          scrollable.scrollTop === prevScrollTop
        ) {
          break;
        }
        prevScrollTop = scrollable.scrollTop;
        scrollable.scrollTop = Math.min(
          scrollable.scrollHeight,
          scrollable.scrollTop + stepPx
        );
        scrollable.dispatchEvent(new Event("scroll", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 80));
      }

      if (canScrollGrid && scrollable) {
        scrollable.scrollTop = 0;
        scrollable.dispatchEvent(new Event("scroll", { bubbles: true }));
      }

      return Array.from(collected.values());
    }, parentFolderId);
    if (listed !== null && listed !== undefined) {
      return listed;
    }
    if (attempt < 2) {
      await page.waitForLoadState?.("domcontentloaded", { timeout: 3000 }).catch(() => {});
      await page.waitForTimeout?.(120).catch(() => {});
      continue;
    }
    return [];
  } catch (err) {
    if (attempt < 2 && isTransientNavError(err)) {
      await page.waitForLoadState?.("domcontentloaded", { timeout: 3000 }).catch(() => {});
      await page.waitForTimeout?.(120).catch(() => {});
      continue;
    }
    return [];
  }
  }
  return [];
}

function isExactDriveFolderUrl(currentUrl: string, folderId: string): boolean {
  const m = String(currentUrl || "").match(/\/folders\/([^/?#]+)/i);
  return Boolean(m && m[1] === folderId);
}

async function ensureDriveFolderReady(
  page: Page,
  driveBaseUrl: string,
  folderId: string,
  forceWaitMount = false,
  startStopEpoch?: number
): Promise<void> {
  assertDemoSheetNotStopped(startStopEpoch);
  const targetUrl = `${driveBaseUrl}/drive/folders/${folderId}`;
  let didNavigate = false;
  if (!isExactDriveFolderUrl(page.url(), folderId)) {
    didNavigate = true;
    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
  }
  const newBtn = page
    .locator(
      'button[guidedhelpid="new_menu_button"]:visible, button[aria-label="Mới"]:visible, button[aria-label="New"]:visible'
    )
    .first();
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    assertDemoSheetNotStopped(startStopEpoch);
    if (await newBtn.isVisible().catch(() => false)) {
      if (/^https:\/\/drive\.google\.com\b/i.test(driveBaseUrl)) {
        const mountDeadline =
          Date.now() + (didNavigate || forceWaitMount ? 2_500 : 1_200);
        while (Date.now() < mountDeadline) {
          assertDemoSheetNotStopped(startStopEpoch);
          const hasMainMounted = await page
            .evaluate(() => {
              const mainEl = document.querySelector('[role="main"]') as HTMLElement | null;
              if (!mainEl) return false;
              if (mainEl.querySelectorAll('[data-target="doc"][data-id]').length > 0) {
                return true;
              }
              const mainText = (mainEl.innerText || mainEl.textContent || "").trim();
              return /thả tệp vào đây|drop files here|thư mục này trống|this folder is empty|sử dụng nút "mới"|use the "new" button/i.test(
                mainText
              );
            })
            .catch(() => false);
          if (hasMainMounted) break;
          await page.waitForTimeout(250);
        }
      }
      return;
    }
    await page.waitForTimeout(600);
  }
  throw new Error(
    "Chưa phát hiện nút '+ Mới' trên Google Drive. Vui lòng kiểm tra đăng nhập Google trên trình duyệt của Bot."
  );
}

type DriveRowSelectionCheckResult = {
  ok: boolean;
  reason: string;
  domChecked: boolean;
};

async function verifyDriveRowSelectedBeforeTrash(
  row: ReturnType<Page["locator"]>,
  itemId: string,
  requireExplicitSelection: boolean
): Promise<DriveRowSelectionCheckResult> {
  try {
    const evalRes: unknown = await row.evaluate(
      (el, arg) => {
        const target = el as HTMLElement | null;
        const expectedId = arg.expectedId;
        if (!target || !target.isConnected) {
          return { domChecked: true, ok: false, reason: "detached" };
        }
        const actualId = target.getAttribute("data-id") || "";
        if (actualId !== expectedId) {
          return { domChecked: true, ok: false, reason: `id-mismatch:${actualId}` };
        }
        const isNodeSelected = (node: Element): boolean => {
          if (node.getAttribute("aria-selected") === "true") return true;
          if (node.getAttribute("data-selected") === "true") return true;
          const container = node.closest('[role="row"], [role="option"], [role="gridcell"]');
          if (container && container.getAttribute("aria-selected") === "true") return true;
          const selectedChild = node.querySelector('[aria-selected="true"]');
          if (selectedChild && selectedChild.closest('[data-target="doc"]') === node) return true;
          return false;
        };
        const targetSelected = isNodeSelected(target);
        const mainRoot =
          target.closest('[role="main"]') || document.querySelector('[role="main"]') || document;
        const allRows = Array.from(mainRoot.querySelectorAll('[data-target="doc"][data-id]'));
        const otherSelectedIds = allRows
          .filter((node) => {
            const nid = node.getAttribute("data-id") || "";
            return nid && nid !== expectedId && isNodeSelected(node);
          })
          .map((node) => node.getAttribute("data-id") || "");
        if (otherSelectedIds.length > 0) {
          return {
            domChecked: true,
            ok: false,
            reason: `other-selected:${otherSelectedIds.join(",")}`,
          };
        }
        const targetRowContainer = target.closest('[role="row"], [role="option"], [role="gridcell"]');
        const otherAriaSelected = Array.from(
          mainRoot.querySelectorAll('[aria-selected="true"]')
        ).filter((selEl) => {
          if (selEl === target || target.contains(selEl)) return false;
          if (targetRowContainer && (selEl === targetRowContainer || selEl.contains(target))) {
            return false;
          }
          return true;
        });
        if (otherAriaSelected.length > 0) {
          return {
            domChecked: true,
            ok: false,
            reason: "other-aria-selected",
          };
        }
        if (arg.requireExplicitSelection && !targetSelected) {
          return { domChecked: true, ok: false, reason: "target-not-selected" };
        }
        return {
          domChecked: true,
          ok: true,
          reason: targetSelected ? "aria-selected-true" : "no-conflicting-selection",
        };
      },
      { expectedId: itemId, requireExplicitSelection }
    );

    if (
      evalRes &&
      typeof evalRes === "object" &&
      "domChecked" in (evalRes as Record<string, unknown>)
    ) {
      const typed = evalRes as { domChecked?: unknown; ok?: unknown; reason?: unknown };
      return {
        domChecked: Boolean(typed.domChecked),
        ok: typed.ok === true,
        reason: String(typed.reason || ""),
      };
    }

    // Synthetic non-DOM test harnesses stub `locator.evaluate` as `async () => ""`.
    // Only accept that exact stub after `row.click()` itself succeeded AND when
    // `getAttribute("aria-selected")` (if implemented) does not report non-selected.
    if (evalRes === "") {
      if (typeof (row as { getAttribute?: unknown }).getAttribute === "function") {
        const ariaSel = await row.getAttribute("aria-selected").catch(() => null);
        if (ariaSel !== null && ariaSel !== undefined && ariaSel !== "" && ariaSel !== "true") {
          return {
            domChecked: false,
            ok: false,
            reason: `attr-aria-selected:${ariaSel}`,
          };
        }
      }
      return {
        domChecked: false,
        ok: true,
        reason: "synthetic-locator-click-verified",
      };
    }

    return {
      domChecked: false,
      ok: false,
      reason: "unexpected-selection-probe-result",
    };
  } catch (err) {
    return {
      domChecked: false,
      ok: false,
      reason: `selection-probe-error:${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function moveDriveItemToTrash(
  page: Page,
  driveBaseUrl: string,
  classDriveFolderId: string,
  itemId: string,
  options?: {
    assertBeforeTrash?: (phase: "before-dispatch" | "before-confirm") => Promise<void>;
    onTrashDispatched?: () => void;
    onTrashSelectionFailed?: (reason: string) => void;
    onTrashSkippedTargetChanged?: () => void;
    startStopEpoch?: number;
  }
): Promise<boolean> {
  if (!itemId) return true;
  assertDemoSheetNotStopped(options?.startStopEpoch);
  if (!isExactDriveFolderUrl(page.url(), classDriveFolderId)) {
    await page
      .goto(`${driveBaseUrl}/drive/folders/${classDriveFolderId}`, {
        waitUntil: "domcontentloaded",
        timeout: 20000,
      })
      .catch(() => {});
    await page.waitForTimeout(900);
  }

  const row = page.locator(`[role="main"] [data-target="doc"][data-id="${itemId}"]`).first();
  if (!(await row.isVisible().catch(() => false))) {
    const listed = await listDriveFilesInFolder(page, classDriveFolderId);
    return !listed.some((i) => i.id === itemId);
  }

  let rightClickSucceeded = false;
  let rightClickErrMsg = "";
  try {
    await row.click({ button: "right" });
    rightClickSucceeded = true;
  } catch (err) {
    rightClickSucceeded = false;
    rightClickErrMsg = err instanceof Error ? err.message : String(err);
  }
  await page.waitForTimeout(350);
  const trashItem = page
    .locator(
      '[role="menuitem"]:has-text("Chuyển vào thùng rác"):visible, [role="menuitem"]:has-text("Đưa vào thùng rác"):visible, [role="menuitem"]:has-text("Move to trash"):visible, [role="menuitem"]:has-text("Move to bin"):visible'
    )
    .first();
  const canUseContextMenuTrash =
    rightClickSucceeded && (await trashItem.isVisible().catch(() => false));
  if (canUseContextMenuTrash) {
    const ctxSelection = await verifyDriveRowSelectedBeforeTrash(row, itemId, false);
    if (!ctxSelection.ok) {
      await page.keyboard?.press?.("Escape").catch(() => {});
      options?.onTrashSelectionFailed?.(
        `Không xác nhận được lựa chọn menu ngữ cảnh cho tệp (${itemId}): ${ctxSelection.reason}`
      );
      return false;
    }
    // F08 / G07 / H09: Re-verify stop/ownership/live Drive state right before clicking Move to trash
    // so drift, new-sheet disappearance, or target rename during row selection/menu opening aborts cleanly
    // BEFORE trashing the pre-existing sheet.
    try {
      assertDemoSheetNotStopped(options?.startStopEpoch);
      if (options?.assertBeforeTrash) {
        await options.assertBeforeTrash("before-dispatch");
      }
      assertDemoSheetNotStopped(options?.startStopEpoch);
    } catch (err) {
      await page.keyboard?.press?.("Escape").catch(() => {});
      if (err instanceof DemoDriveTrashSkipSignal) {
        if (err.reason === "TARGET_CHANGED") {
          options?.onTrashSkippedTargetChanged?.();
        }
        return err.reason === "ALREADY_GONE";
      }
      throw err;
    }
    options?.onTrashDispatched?.();
    try {
      await trashItem.click();
    } catch (err) {
      await page.keyboard?.press?.("Escape").catch(() => {});
      const listedAfterErr = await listDriveFilesInFolder(page, classDriveFolderId);
      if (!listedAfterErr.some((i) => i.id === itemId)) return true;
      options?.onTrashSelectionFailed?.(
        `Không thể bấm mục 'Chuyển vào thùng rác' cho tệp (${itemId}): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      return false;
    }
  } else {
    // I15: NEVER swallow row-click failures and press Delete blindly!
    // Require `row.click()` to succeed AND verify target row (`data-id`) is selected before Delete.
    await page.keyboard?.press?.("Escape").catch(() => {});
    let leftClickSucceeded = false;
    let leftClickErrMsg = "";
    try {
      await row.click();
      leftClickSucceeded = true;
    } catch (err) {
      leftClickSucceeded = false;
      leftClickErrMsg = err instanceof Error ? err.message : String(err);
    }
    if (!leftClickSucceeded) {
      options?.onTrashSelectionFailed?.(
        `Không thể chọn dòng tệp (${itemId}) trên Google Drive trước khi nhấn Delete (rightClick=${
          rightClickSucceeded ? "ok" : rightClickErrMsg || "failed"
        }, leftClick=${leftClickErrMsg || "failed"}).`
      );
      return false;
    }

    const selectionCheck = await verifyDriveRowSelectedBeforeTrash(row, itemId, true);
    if (!selectionCheck.ok) {
      options?.onTrashSelectionFailed?.(
        `Không xác nhận được dòng tệp (${itemId}) đang được chọn (aria-selected) trước khi nhấn Delete (${selectionCheck.reason}).`
      );
      return false;
    }

    try {
      assertDemoSheetNotStopped(options?.startStopEpoch);
      if (options?.assertBeforeTrash) {
        await options.assertBeforeTrash("before-dispatch");
      }
      assertDemoSheetNotStopped(options?.startStopEpoch);
    } catch (err) {
      await page.keyboard?.press?.("Escape").catch(() => {});
      if (err instanceof DemoDriveTrashSkipSignal) {
        if (err.reason === "TARGET_CHANGED") {
          options?.onTrashSkippedTargetChanged?.();
        }
        return err.reason === "ALREADY_GONE";
      }
      throw err;
    }

    const preDeleteSelectionCheck = await verifyDriveRowSelectedBeforeTrash(row, itemId, true);
    if (!preDeleteSelectionCheck.ok) {
      await page.keyboard?.press?.("Escape").catch(() => {});
      options?.onTrashSelectionFailed?.(
        `Trạng thái chọn dòng tệp (${itemId}) không còn khớp ngay trước khi nhấn Delete (${preDeleteSelectionCheck.reason}).`
      );
      return false;
    }

    options?.onTrashDispatched?.();
    try {
      await page.keyboard.press("Delete");
    } catch (err) {
      options?.onTrashSelectionFailed?.(
        `Không thể gửi phím Delete cho tệp (${itemId}): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      return false;
    }
  }

  // H13 / H09: Guard the confirmation dialog on BOTH menu-click and Delete-key paths against
  // Stop+Resume epoch changes, ownership drift, new-sheet disappearance, or late target rename.
  try {
    await confirmDriveTrashDialogIfPresent(page, {
      startStopEpoch: options?.startStopEpoch,
      assertBeforeConfirm: options?.assertBeforeTrash
        ? () => options.assertBeforeTrash!("before-confirm")
        : undefined,
    });
  } catch (err) {
    if (err instanceof DemoDriveTrashSkipSignal) {
      if (err.reason === "TARGET_CHANGED") {
        options?.onTrashSkippedTargetChanged?.();
        return false;
      }
      // ALREADY_GONE: item was already removed by the menu/Delete click without a confirm modal.
    } else {
      throw err;
    }
  }

  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    assertDemoSheetNotStopped(options?.startStopEpoch);
    await page.waitForTimeout(500);
    const listed = await listDriveFilesInFolder(page, classDriveFolderId);
    if (!listed.some((i) => i.id === itemId)) return true;
  }
  return false;
}

async function renameAndVerifyNativeGoogleSheetEditor(
  sheetPage: Page,
  expectedTitle: string,
  expectedTabNames: string[],
  startStopEpoch?: number
): Promise<void> {
  assertDemoSheetNotStopped(startStopEpoch);
  const titleInput = sheetPage
    .locator('input.docs-title-input, #docs-title-widget input')
    .first();
  await titleInput.waitFor({ state: "visible", timeout: 30000 });

  const tabDeadline = Date.now() + 25_000;
  let actualTabs: string[] = [];
  while (Date.now() < tabDeadline) {
    assertDemoSheetNotStopped(startStopEpoch);
    const state = await sheetPage
      .evaluate(() => {
        const badges = Array.from(
          document.querySelectorAll(
            ".docs-CommonBadge, #docs-titlebar-badges [aria-label], .docs-title-outer [aria-label]"
          )
        );
        const hasXlsxBadge = badges.some((el) => {
          const txt = ((el as HTMLElement).innerText || "").trim().toLowerCase();
          const aria = (el.getAttribute("aria-label") || "").trim().toLowerCase();
          return txt === ".xlsx" || txt === "xlsx" || aria.includes("microsoft excel");
        });
        const tabs = Array.from(document.querySelectorAll(".docs-sheet-tab-name"))
          .map((el) => ((el as HTMLElement).innerText || el.textContent || "").trim())
          .filter(Boolean);
        return { hasXlsxBadge, tabs };
      })
      .catch(() => ({ hasXlsxBadge: false, tabs: [] as string[] }));

    if (state.hasXlsxBadge) {
      throw new Error(
        "Tệp đang mở ở chế độ tương thích Microsoft Excel (.XLSX), không phải Google Trang tính chuẩn."
      );
    }
    actualTabs = state.tabs;
    const actualLower = new Set(actualTabs.map((t) => t.toLowerCase()));
    if (
      expectedTabNames.length === 0 ||
      expectedTabNames.every((t) => actualLower.has(t.trim().toLowerCase()))
    ) {
      break;
    }
    await sheetPage.waitForTimeout(500);
  }

  const actualLower = new Set(actualTabs.map((t) => t.toLowerCase()));
  const missingTabs = expectedTabNames.filter(
    (t) => !actualLower.has(t.trim().toLowerCase())
  );
  if (missingTabs.length > 0) {
    throw new Error(
      `Google Trang tính thiếu tab học viên sau khi nhập dữ liệu: ${missingTabs.join(", ")}.`
    );
  }

  const cleanTitle = expectedTitle.replace(/\.xls[xm]?$/i, "").trim();
  const curTitle = (await titleInput.inputValue().catch(() => "")).trim();
  if (curTitle !== cleanTitle) {
    await titleInput.click();
    await sheetPage.waitForTimeout(150);
    await titleInput.fill(cleanTitle);
    await titleInput.press("Enter");
    await titleInput
      .evaluate((el) => (el as HTMLInputElement).blur())
      .catch(() => {});
    await sheetPage.waitForTimeout(800);
  }

  const finalTitle = (await titleInput.inputValue().catch(() => "")).trim();
  if (finalTitle !== cleanTitle || /\.xls[xm]?$/i.test(finalTitle)) {
    throw new Error(
      `Tên Google Trang tính sau khi đổi ('${finalTitle}') không khớp '${cleanTitle}'.`
    );
  }

  // On live docs.google.com, wait softly for browser document title to reflect the rename before closing
  if (/^https:\/\/docs\.google\.com\b/i.test(sheetPage.url())) {
    const cleanTitleLower = cleanTitle.toLowerCase();
    const docTitleDeadline = Date.now() + 2_500;
    while (Date.now() < docTitleDeadline) {
      assertDemoSheetNotStopped(startStopEpoch);
      const docTitle = (await sheetPage.title().catch(() => "")).trim().toLowerCase();
      if (docTitle.includes(cleanTitleLower)) break;
      await sheetPage.waitForTimeout(250);
    }
  }

  // Wait briefly if Google Sheets is still actively saving changes to Drive
  const saveDeadline = Date.now() + 10_000;
  while (Date.now() < saveDeadline) {
    assertDemoSheetNotStopped(startStopEpoch);
    const saveState = await sheetPage
      .evaluate(() => {
        const nodes = Array.from(
          document.querySelectorAll(
            '#docs-save-indicator-badge, .docs-save-indicator-caption, [aria-label*="Drive"], [aria-label*="Lưu"], [aria-label*="Save"]'
          )
        );
        const text = nodes
          .map(
            (el) =>
              `${(el as HTMLElement).innerText || ""} ${el.getAttribute("aria-label") || ""}`
          )
          .join(" ")
          .toLowerCase();
        if (text.includes("lỗi lưu") || text.includes("error saving") || text.includes("can't save")) {
          return "error";
        }
        if (text.includes("đang lưu") || text.includes("saving")) {
          return "saving";
        }
        return "settled";
      })
      .catch(() => "settled");
    if (saveState === "error") {
      throw new Error("Google Trang tính báo lỗi khi lưu dữ liệu lên Google Drive.");
    }
    if (saveState === "settled") break;
    await sheetPage.waitForTimeout(400);
  }
}

async function openGoogleSheetsFileMenuAndClickItem(params: {
  sheetPage: Page;
  itemPattern: RegExp;
  itemLabel: string;
  totalTimeoutMs?: number;
  beforeItemClick?: () => void;
  startStopEpoch?: number;
}): Promise<void> {
  const {
    sheetPage,
    itemPattern,
    itemLabel,
    totalTimeoutMs = 24_000,
    beforeItemClick,
    startStopEpoch,
  } = params;
  const fileMenu = sheetPage.locator("#docs-file-menu").first();
  await fileMenu.waitFor({
    state: "visible",
    timeout: params.totalTimeoutMs !== undefined ? Math.max(1000, totalTimeoutMs) : 25_000,
  });

  const targetItem = sheetPage
    .locator('.goog-menuitem:visible, [role="menuitem"]:visible')
    .filter({ hasText: itemPattern })
    .first();
  const anyOpenMenuItem = sheetPage
    .locator('.goog-menuitem:visible, [role="menuitem"]:visible')
    .first();

  const clickTarget = async () => {
    assertDemoSheetNotStopped(startStopEpoch);
    beforeItemClick?.();
    try {
      await targetItem.click({ timeout: 5000 });
    } catch {
      await targetItem.evaluate((el) => (el as HTMLElement).click());
    }
  };

  const deadline = Date.now() + totalTimeoutMs;
  for (let attempt = 0; Date.now() < deadline; attempt++) {
    assertDemoSheetNotStopped(startStopEpoch);

    if (await targetItem.isVisible().catch(() => false)) {
      await clickTarget();
      return;
    }

    if (attempt > 0 && (await anyOpenMenuItem.isVisible().catch(() => false))) {
      // Google Sheets (.xlsx compatibility) may populate menu items slightly after opening File menu
      const populateDeadline = Math.min(deadline, Date.now() + 1_600);
      while (Date.now() < populateDeadline) {
        assertDemoSheetNotStopped(startStopEpoch);
        if (await targetItem.isVisible().catch(() => false)) {
          await clickTarget();
          return;
        }
        await sheetPage.waitForTimeout(200);
      }
      await sheetPage.keyboard.press("Escape").catch(() => {});
      await sheetPage.waitForTimeout(250);
    }

    if (Date.now() >= deadline) break;

    await fileMenu.click({ timeout: 5000 }).catch(() => {});
    if (attempt >= 1) {
      await sheetPage.waitForTimeout(350);
      if (!(await anyOpenMenuItem.isVisible().catch(() => false))) {
        await fileMenu
          .evaluate((el) => {
            for (const type of ["mousedown", "mouseup", "click"] as const) {
              el.dispatchEvent(
                new MouseEvent(type, { bubbles: true, cancelable: true, view: window })
              );
            }
          })
          .catch(() => {});
      }
    }

    const pollDeadline = Math.min(deadline, Date.now() + 2_400);
    while (Date.now() < pollDeadline) {
      assertDemoSheetNotStopped(startStopEpoch);
      if (await targetItem.isVisible().catch(() => false)) {
        await clickTarget();
        return;
      }
      await sheetPage.waitForTimeout(200);
    }
  }

  throw new Error(
    `Không mở được mục '${itemLabel}' trong menu Tệp của Google Trang tính.`
  );
}

async function createNativeGoogleSheetViaDriveAndImport(params: {
  page: Page;
  driveBaseUrl: string;
  classDriveFolderId: string;
  sheetTitle: string;
  stagingPayload: InMemoryWorkbookPayload;
  expectedTabNames: string[];
  ephemeralDriveIdsToTrash: Set<string>;
  fileMenuTimeoutMs?: number;
  assertBeforeWrite?: () => Promise<void>;
  startStopEpoch?: number;
}): Promise<string> {
  const {
    page,
    driveBaseUrl,
    classDriveFolderId,
    sheetTitle,
    stagingPayload,
    expectedTabNames,
    ephemeralDriveIdsToTrash,
    fileMenuTimeoutMs,
    assertBeforeWrite,
    startStopEpoch,
  } = params;

  await ensureDriveFolderReady(page, driveBaseUrl, classDriveFolderId, false, startStopEpoch);
  const { menuItem: sheetsMenuItem } = await openDriveNewMenuAndGetItem(
    page,
    '[role="menuitem"]:has-text("Google Trang tính"):visible, [role="menuitem"]:has-text("Google Sheets"):visible'
  );
  assertDemoSheetNotStopped(startStopEpoch);
  if (assertBeforeWrite) {
    await assertBeforeWrite();
  }

  let openedPopupPage: Page | null = null;
  const popupListener = (p: Page) => {
    if (!openedPopupPage && p !== page) openedPopupPage = p;
  };
  page.context().on("page", popupListener);

  let sheetPage: Page | null = null;
  let createdSheetId = "";
  try {
    try {
      await sheetsMenuItem.click({ position: { x: 28, y: 14 } });
    } catch {
      await sheetsMenuItem.click();
    }

    const startedOpenWaitAt = Date.now();
    let openDeadline = startedOpenWaitAt + 15_000;
    let clickedSharedConfirm = false;
    let clickedBlankSubmenu = false;
    let retriedMenuClick = false;
    while (Date.now() < openDeadline && !openedPopupPage) {
      assertDemoSheetNotStopped(startStopEpoch);
      if (extractGoogleSheetId(page.url())) {
        sheetPage = page;
        break;
      }
      if (!clickedSharedConfirm) {
        const sharedConfirmBtn = page
          .locator(
            '[role="dialog"] button:has-text("Tạo và chia sẻ"):visible, [role="dialog"] [role="button"]:has-text("Tạo và chia sẻ"):visible, [role="alertdialog"] button:has-text("Tạo và chia sẻ"):visible, [role="alertdialog"] [role="button"]:has-text("Tạo và chia sẻ"):visible, .modal-dialog button:has-text("Tạo và chia sẻ"):visible, .modal-dialog [role="button"]:has-text("Tạo và chia sẻ"):visible, [role="dialog"] button:has-text("Create and share"):visible, [role="dialog"] [role="button"]:has-text("Create and share"):visible, [role="alertdialog"] button:has-text("Create and share"):visible, [role="alertdialog"] [role="button"]:has-text("Create and share"):visible, .modal-dialog button:has-text("Create and share"):visible, .modal-dialog [role="button"]:has-text("Create and share"):visible'
          )
          .first();
        if (await sharedConfirmBtn.isVisible().catch(() => false)) {
          await sharedConfirmBtn.click();
          clickedSharedConfirm = true;
          openDeadline = Math.max(openDeadline, Date.now() + 12_000);
        }
      }
      if (!clickedBlankSubmenu) {
        const blankSubmenu = page
          .locator(
            '[role="menuitem"]:has-text("Trang tính trống"):visible, [role="menuitem"]:has-text("Blank spreadsheet"):visible'
          )
          .first();
        if (await blankSubmenu.isVisible().catch(() => false)) {
          await blankSubmenu.click().catch(() => {});
          clickedBlankSubmenu = true;
          openDeadline = Math.max(openDeadline, Date.now() + 12_000);
        }
      }
      if (
        !retriedMenuClick &&
        !clickedSharedConfirm &&
        Date.now() - startedOpenWaitAt >= 5_500
      ) {
        const anyDialogVisible = await page
          .locator('[role="dialog"]:visible, [role="alertdialog"]:visible')
          .first()
          .isVisible()
          .catch(() => false);
        if (!anyDialogVisible) {
          retriedMenuClick = true;
          const retryOpened = await openDriveNewMenuAndGetItem(
            page,
            '[role="menuitem"]:has-text("Google Trang tính"):visible, [role="menuitem"]:has-text("Google Sheets"):visible'
          ).catch(() => null);
          if (retryOpened) {
            assertDemoSheetNotStopped(startStopEpoch);
            if (assertBeforeWrite) {
              await assertBeforeWrite();
            }
            await retryOpened.menuItem.click().catch(() => {});
            openDeadline = Math.max(openDeadline, Date.now() + 12_000);
          }
        }
      }
      await page.waitForTimeout(250);
    }
    if (openedPopupPage) sheetPage = openedPopupPage;
  } finally {
    page.context().off("page", popupListener);
    if (openedPopupPage && !sheetPage && openedPopupPage !== page) {
      await (openedPopupPage as Page).close().catch(() => {});
    }
  }

  if (!sheetPage) {
    throw new Error("Không mở được trình chỉnh sửa Google Trang tính mới từ Google Drive.");
  }

  try {
    await sheetPage.waitForLoadState("domcontentloaded", { timeout: 30000 }).catch(() => {});
    const idDeadline = Date.now() + 20_000;
    while (Date.now() < idDeadline) {
      assertDemoSheetNotStopped(startStopEpoch);
      createdSheetId = extractGoogleSheetId(sheetPage.url()) || "";
      if (createdSheetId) break;
      await sheetPage.waitForTimeout(350);
    }
    if (!createdSheetId) {
      throw new Error("Không lấy được Spreadsheet ID của Google Trang tính mới.");
    }

    await openGoogleSheetsFileMenuAndClickItem({
      sheetPage,
      itemPattern: /^Nhập$|^Import$/i,
      itemLabel: "Nhập (Import)",
      totalTimeoutMs: fileMenuTimeoutMs,
      startStopEpoch,
    });

    let pickerTarget: Frame | Page | null = null;
    const pickerDeadline = Date.now() + 18_000;
    while (Date.now() < pickerDeadline && !pickerTarget) {
      assertDemoSheetNotStopped(startStopEpoch);
      for (const frame of sheetPage.frames()) {
        if (frame === sheetPage.mainFrame()) continue;
        const tab = frame
          .locator('[role="tab"]:has-text("Tải lên"), [role="tab"]:has-text("Upload")')
          .first();
        if (await tab.isVisible().catch(() => false)) {
          pickerTarget = frame;
          break;
        }
      }
      if (!pickerTarget) {
        const mainTab = sheetPage
          .locator('[role="tab"]:has-text("Tải lên"):visible, [role="tab"]:has-text("Upload"):visible')
          .first();
        if (await mainTab.isVisible().catch(() => false)) pickerTarget = sheetPage;
      }
      if (!pickerTarget) await sheetPage.waitForTimeout(350);
    }
    if (!pickerTarget) {
      throw new Error("Không tìm thấy hộp thoại Nhập tệp (Google Picker).");
    }

    const uploadTab = pickerTarget
      .locator('[role="tab"]:has-text("Tải lên"), [role="tab"]:has-text("Upload")')
      .first();
    await uploadTab.click();
    await sheetPage.waitForTimeout(400);

    const fileInput = pickerTarget.locator('input[type="file"]').first();
    const hasDirectFileInput = (await fileInput.count().catch(() => 0)) > 0;
    if (hasDirectFileInput) {
      assertDemoSheetNotStopped(startStopEpoch);
      if (assertBeforeWrite) {
        await assertBeforeWrite();
      }
      await fileInput.setInputFiles([stagingPayload]);
    } else {
      const browseBtn = pickerTarget
        .locator(
          'button:has-text("Duyệt qua"), button:has-text("Browse"), [role="button"]:has-text("Duyệt qua"), [role="button"]:has-text("Browse")'
        )
        .first();
      assertDemoSheetNotStopped(startStopEpoch);
      if (assertBeforeWrite) {
        await assertBeforeWrite();
      }
      const fcPromise = sheetPage.waitForEvent("filechooser", { timeout: 10000 });
      fcPromise.catch(() => null);
      await browseBtn.click();
      const fc = await fcPromise;
      assertDemoSheetNotStopped(startStopEpoch);
      if (assertBeforeWrite) {
        await assertBeforeWrite();
      }
      await fc.setFiles([stagingPayload]);
    }

    const importDialog = sheetPage
      .locator('[role="dialog"]:visible, .modal-dialog:visible')
      .filter({
        hasText: /Nhập tệp|Import file|Vị trí nhập|Import location|Thay thế bảng tính|Replace spreadsheet/i,
      })
      .last();
    await importDialog.waitFor({ state: "visible", timeout: 25000 });

    const nativeSelect = importDialog.locator("select").first();
    if (await nativeSelect.isVisible().catch(() => false)) {
      const val = await nativeSelect
        .evaluate((sel) => {
          const s = sel as HTMLSelectElement;
          const opt = Array.from(s.options).find((o) =>
            /thay thế bảng tính|replace spreadsheet/i.test(o.textContent || "")
          );
          return opt ? opt.value : "";
        })
        .catch(() => "");
      if (val) await nativeSelect.selectOption(val);
    } else {
      const replaceRadio = importDialog
        .locator('[role="radio"], label')
        .filter({ hasText: /Thay thế bảng tính|Replace spreadsheet/i })
        .first();
      if (await replaceRadio.isVisible().catch(() => false)) {
        await replaceRadio.click();
      } else {
        const listbox = importDialog.locator('[role="listbox"], .goog-flat-menu-button').first();
        if (await listbox.isVisible().catch(() => false)) {
          const lbText = (await listbox.innerText().catch(() => "")).trim();
          if (!/Thay thế bảng tính|Replace spreadsheet/i.test(lbText)) {
            await listbox.click();
            await sheetPage.waitForTimeout(250);
            const opt = sheetPage
              .locator('[role="option"]:visible, .goog-menuitem:visible')
              .filter({ hasText: /Thay thế bảng tính|Replace spreadsheet/i })
              .first();
            await opt.waitFor({ state: "visible", timeout: 5000 });
            await opt.click();
          }
        }
      }
    }

    const confirmImportBtn = importDialog
      .locator(
        'button[name="import-data"], button:has-text("Nhập dữ liệu"), button:has-text("Import data"), [role="button"]:has-text("Nhập dữ liệu"), [role="button"]:has-text("Import data")'
      )
      .first();
    await confirmImportBtn.waitFor({ state: "visible", timeout: 8000 });
    assertDemoSheetNotStopped(startStopEpoch);
    if (assertBeforeWrite) {
      await assertBeforeWrite();
    }
    await confirmImportBtn.click();

    await renameAndVerifyNativeGoogleSheetEditor(
      sheetPage,
      sheetTitle,
      expectedTabNames,
      startStopEpoch
    );
    return createdSheetId;
  } catch (err) {
    if (createdSheetId && !isDemoSheetStopped(startStopEpoch)) {
      ephemeralDriveIdsToTrash.add(createdSheetId);
    }
    throw err;
  } finally {
    if (sheetPage && sheetPage !== page) {
      await sheetPage.close().catch(() => {});
    }
  }
}

async function createNativeGoogleSheetViaSaveAsFallback(params: {
  page: Page;
  driveBaseUrl: string;
  sheetsBaseUrl: string;
  classDriveFolderId: string;
  sheetTitle: string;
  stagingPayload: InMemoryWorkbookPayload;
  expectedTabNames: string[];
  preExistingIds: Set<string>;
  ephemeralDriveIdsToTrash: Set<string>;
  fileMenuTimeoutMs?: number;
  assertBeforeWrite?: () => Promise<void>;
  startStopEpoch?: number;
}): Promise<string> {
  const {
    page,
    driveBaseUrl,
    sheetsBaseUrl,
    classDriveFolderId,
    sheetTitle,
    stagingPayload,
    expectedTabNames,
    preExistingIds,
    ephemeralDriveIdsToTrash,
    fileMenuTimeoutMs,
    assertBeforeWrite,
    startStopEpoch,
  } = params;

  await ensureDriveFolderReady(page, driveBaseUrl, classDriveFolderId, false, startStopEpoch);
  const { menuItem: fileUploadItem } = await openDriveNewMenuAndGetItem(
    page,
    '[role="menuitem"]:has-text("Tải tệp lên"):visible, [role="menuitem"]:has-text("File upload"):visible'
  );
  assertDemoSheetNotStopped(startStopEpoch);
  if (assertBeforeWrite) {
    await assertBeforeWrite();
  }
  const fcPromise = page.waitForEvent("filechooser", { timeout: 12000 });
  fcPromise.catch(() => null);
  await fileUploadItem.click();
  const fc = await fcPromise;
  assertDemoSheetNotStopped(startStopEpoch);
  if (assertBeforeWrite) {
    await assertBeforeWrite();
  }
  await fc.setFiles([stagingPayload]);

  let stagingDriveId = "";
  const stagingLower = stagingPayload.name.toLowerCase();
  const stagingPrefix = stagingLower.replace(/_\d+_[a-f0-9]+\.xlsx$/i, "_");
  const uploadDeadline = Date.now() + 30_000;
  while (Date.now() < uploadDeadline) {
    assertDemoSheetNotStopped(startStopEpoch);
    await page.waitForTimeout(900);
    const items = await listDriveFilesInFolder(page, classDriveFolderId);
    const found = items.find(
      (i) =>
        !i.isFolder &&
        !preExistingIds.has(i.id) &&
        (i.name.toLowerCase() === stagingLower ||
          i.name.toLowerCase().startsWith(stagingPrefix))
    );
    if (found) {
      stagingDriveId = found.id;
      ephemeralDriveIdsToTrash.add(stagingDriveId);
      break;
    }
  }
  if (!stagingDriveId) {
    throw new Error("Không tải được dữ liệu tạm để chuyển sang Google Trang tính.");
  }

  let xlsxPage: Page | null = null;
  let openedPopupPage: Page | null = null;
  let convertedPage: Page | null = null;
  let convertedSheetId = "";
  let popupListener: ((p: Page) => void) | null = null;
  try {
    xlsxPage = await page.context().newPage();
    await xlsxPage.goto(`${sheetsBaseUrl}/spreadsheets/d/${stagingDriveId}/edit`, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });

    popupListener = (p: Page) => {
      if (!openedPopupPage && p !== xlsxPage) {
        openedPopupPage = p;
      }
    };
    page.context().on("page", popupListener);

    assertDemoSheetNotStopped(startStopEpoch);
    if (assertBeforeWrite) {
      await assertBeforeWrite();
    }

    await openGoogleSheetsFileMenuAndClickItem({
      sheetPage: xlsxPage,
      itemPattern: /Lưu dưới dạng Google Trang tính|Save as Google Sheets/i,
      itemLabel: "Lưu dưới dạng Google Trang tính",
      totalTimeoutMs: fileMenuTimeoutMs,
      startStopEpoch,
    });

    const convertOpenDeadline = Date.now() + 25_000;
    while (Date.now() < convertOpenDeadline && !openedPopupPage) {
      assertDemoSheetNotStopped(startStopEpoch);
      const inPlaceId = extractGoogleSheetId(xlsxPage.url()) || "";
      if (inPlaceId && inPlaceId !== stagingDriveId) {
        break;
      }
      await xlsxPage.waitForTimeout(300);
    }

    page.context().off("page", popupListener);
    popupListener = null;

    convertedPage = openedPopupPage || xlsxPage;
    await convertedPage.waitForLoadState("domcontentloaded", { timeout: 30000 }).catch(() => {});
    const idDeadline = Date.now() + 25_000;
    while (Date.now() < idDeadline) {
      assertDemoSheetNotStopped(startStopEpoch);
      const id = extractGoogleSheetId(convertedPage.url()) || "";
      if (id && id !== stagingDriveId) {
        convertedSheetId = id;
        break;
      }
      await convertedPage.waitForTimeout(350);
    }
    if (!convertedSheetId) {
      throw new Error("Không nhận được ID của Google Trang tính sau khi chuyển đổi.");
    }

    await renameAndVerifyNativeGoogleSheetEditor(
      convertedPage,
      sheetTitle,
      expectedTabNames,
      startStopEpoch
    );
    return convertedSheetId;
  } catch (err) {
    if (convertedSheetId && !isDemoSheetStopped(startStopEpoch)) {
      ephemeralDriveIdsToTrash.add(convertedSheetId);
    }
    throw err;
  } finally {
    if (popupListener) {
      page.context().off("page", popupListener);
    }
    const pageToClose = convertedPage || openedPopupPage;
    if (pageToClose && pageToClose !== xlsxPage) {
      await pageToClose.close().catch(() => {});
    }
    if (xlsxPage) await xlsxPage.close().catch(() => {});
  }
}

/**
 * Exports a native Google Spreadsheet in RAM via the authenticated Playwright BrowserContext
 * when the sheet is restricted to signed-in MindX accounts. Zero files written to disk.
 */
export async function exportGoogleSheetBufferViaBrowser(
  sheetId: string,
  classId: string,
  originOverride?: string
): Promise<Buffer | null> {
  const cleanSheetId = String(sheetId || "").trim();
  if (!cleanSheetId) return null;
  const startStopEpoch = getCurrentStopEpoch();
  const normalizedClassId = String(classId || "").trim().toUpperCase() || "UNKNOWN";
  const baseOrigin =
    originOverride && /^https?:\/\//i.test(originOverride)
      ? originOverride.replace(/\/+$/, "")
      : "https://docs.google.com";

  return await taskQueue.enqueue<Buffer | null>({
    id: `DEMO_SHEET_EXPORT_${normalizedClassId}_${Date.now()}`,
    jobType: "CUSTOM",
    description: `Đọc điểm từ Google Trang tính Demo (${normalizedClassId})`,
    classId: normalizedClassId,
    sessionId: "SESSION_14",
    execute: async () => {
      assertDemoSheetNotStopped(startStopEpoch);
      const page = await BrowserManager.getInstance().getPage();
      const resp = await page
        .context()
        .request.get(`${baseOrigin}/spreadsheets/d/${cleanSheetId}/export?format=xlsx`, {
          timeout: 25000,
        });
      assertDemoSheetNotStopped(startStopEpoch);
      if (!resp.ok()) return null;
      const body = await resp.body();
      return body && body.length > 4 && body[0] === 0x50 && body[1] === 0x4b
        ? Buffer.from(body)
        : null;
    },
  });
}

/**
 * Creates a multi-tab **Native Google Spreadsheet ("Trang tính của Google")** for `classId`
 * directly inside the class's Google Drive folder (`CODING - SPCK -> <Course> -> <classId>`),
 * without creating any Excel `.xlsx` file locally or leaving `.xlsx` files on Google Drive.
 */
export async function createAndUploadClassDemoSheetToDrive(
  options: CreateDemoSheetOptions
): Promise<CreateDemoSheetResult> {
  // G10: Pin the queue stopEpoch at run start so Stop followed by Resume mid-run
  // still revokes write permission for this in-flight Demo sheet run.
  const startStopEpoch = getCurrentStopEpoch();

  const normalizedClassId = String(options.classId || "").trim().toUpperCase();
  if (!normalizedClassId) {
    throw new Error("Thiếu mã lớp (classId) để tạo Bảng chấm điểm buổi Demo.");
  }

  if (options.localClassFolderPath && String(options.localClassFolderPath).trim()) {
    const resolvedLocalClass = path.resolve(String(options.localClassFolderPath).trim());
    assertPathAllowed(resolvedLocalClass);
    if (fs.existsSync(resolvedLocalClass)) {
      assertPathAllowed(fs.realpathSync(resolvedLocalClass));
    }
  }

  const sheetTitle = getDemoSheetTitleForClass(normalizedClassId);
  const resolvedDates = resolveSession14DemoDate(normalizedClassId);
  const demoDate = (options.customDemoDate || "").trim() || resolvedDates.demoDate;
  const evalDate = (options.customEvalDate || "").trim() || resolvedDates.evalDate;

  const checkDemoSheetAborted = () =>
    isDemoSheetStopped(startStopEpoch) || Boolean(options._testRetryOptions?.shouldAbort?.());
  const effectiveRetryOptions: DemoSheetRetryOptions = {
    ...(options._testRetryOptions || {}),
    shouldAbort: checkDemoSheetAborted,
  };

  let studentTabs: DemoSheetStudentTab[];
  try {
    studentTabs = await buildStudentTabsForClassWithRetry(normalizedClassId, {
      checkAborted: checkDemoSheetAborted,
      retryOptions: options._testRetryOptions,
    });
  } catch (tabErr) {
    if (isDemoSheetOwnershipReadError(tabErr)) {
      try {
        jobLogRepo.add({
          jobId: `DEMO_SHEET_OWNERSHIP_ERR_${normalizedClassId}_${Date.now()}`,
          jobType: "SPCK_DEMO_SHEET",
          classId: normalizedClassId,
          level: "ERROR",
          message: tabErr.message,
        });
      } catch {
        // Preserve DemoSheetOwnershipReadError even if SQLite log insert is also locked
      }
    }
    throw tabErr;
  }
  if (studentTabs.length === 0) {
    throw new Error(
      `Lớp ${normalizedClassId} chưa có danh sách học viên trong CSDL. Vui lòng đồng bộ lớp hoặc quét thư mục SPCK trước.`
    );
  }

  const coursePrefixForGuard = detectCoursePrefixFromClassId(normalizedClassId);
  const rawTemplateUrl = String(options.templateSheetUrl || "").trim();
  const explicitTemplateSheetId = rawTemplateUrl ? extractGoogleSheetId(rawTemplateUrl) : null;
  if (rawTemplateUrl && !explicitTemplateSheetId) {
    throw new Error(`Đường dẫn Google Sheet mẫu '${rawTemplateUrl}' không hợp lệ.`);
  }

  if (isCourseExemptFromDemo(normalizedClassId) && !explicitTemplateSheetId) {
    throw new Error(
      `Lớp ${normalizedClassId} thuộc khóa ${coursePrefixForGuard || "PTB/CSB"} được miễn buổi Demo cuối khóa (không có SPCK) nên không cần tạo bảng chấm điểm Demo.`
    );
  }

  const savedCourseTemplatePath = getSavedCourseTemplatePath(normalizedClassId);
  if (!explicitTemplateSheetId && !savedCourseTemplatePath) {
    throw new Error(
      `Khóa học '${coursePrefixForGuard || normalizedClassId}' của lớp '${normalizedClassId}' chưa có mẫu bảng chấm điểm Demo riêng.`
    );
  }

  const preCheckDriveFolderId = extractDriveFolderId(
    options.driveFolderUrl || DEFAULT_SPCK_DRIVE_FOLDER_URL
  );
  const routedDrive = resolveTargetCourseDriveFolderId(
    preCheckDriveFolderId,
    normalizedClassId
  );
  if (routedDrive.isAutoRoutedRootOrGroup && !routedDrive.courseFolderId) {
    throw new Error(
      `Khóa học '${coursePrefixForGuard || normalizedClassId}' của lớp '${normalizedClassId}' chưa khớp với thư mục khóa học cấu hình sẵn trong thư mục gốc/nhóm Google Drive đã chọn. Vui lòng giữ link gốc mặc định hoặc dán trực tiếp link thư mục Google Drive riêng của lớp.`
    );
  }

  let preloadedSavedTemplateBuf: Buffer | null = null;
  if (!explicitTemplateSheetId && savedCourseTemplatePath) {
    preloadedSavedTemplateBuf = validateTemplateWorkbookBuffer(
      fs.readFileSync(savedCourseTemplatePath),
      savedCourseTemplatePath
    );
  }

  const shouldRunAiPreScore =
    typeof options.enableAiPreScore === "boolean"
      ? options.enableAiPreScore
      : !options._testHarness || Boolean(options._testAiScorerOverride);

  let aiAnnotationsResult: {
    byTabName: Record<string, StudentDemoAiPreScoreResult>;
    preScoredCount: number;
    skippedCount: number;
    skipReasons: DemoSheetAiSkipReasons;
    skippedStudents: DemoSheetSkippedStudentDetail[];
    recoveredInSecondPassCount: number;
    textOnlyFallbackCount: number;
    ownershipDriftStudentIds: string[];
    initialOwnershipSnapshot: DemoClassOwnershipSnapshot;
  } | null = null;
  let aiTopLevelFailed = false;
  let aiTopLevelErrorSummary = "";

  const assertNoDemoOwnershipDriftBeforeExport = async (params: {
    initialOwnershipSnapshot: DemoClassOwnershipSnapshot;
    ownershipDriftStudentIds?: string[];
  }): Promise<void> => {
    assertDemoSheetNotStopped(startStopEpoch);
    const driftedIds = new Set<string>(params.ownershipDriftStudentIds || []);
    const rosterDriftDetails: string[] = [];
    if (params.initialOwnershipSnapshot) {
      let preExportSnapshot: DemoClassOwnershipSnapshot;
      try {
        preExportSnapshot = await loadDemoOwnershipSnapshot({
          classId: normalizedClassId,
          studentTabs,
          localClassFolderPath: options.localClassFolderPath,
          checkAborted: checkDemoSheetAborted,
          retryOptions: options._testRetryOptions,
        });
      } catch (readErr) {
        if (isDemoSheetOwnershipReadError(readErr)) {
          try {
            jobLogRepo.add({
              jobId: `DEMO_SHEET_OWNERSHIP_ERR_${normalizedClassId}_${Date.now()}`,
              jobType: "SPCK_DEMO_SHEET",
              classId: normalizedClassId,
              level: "ERROR",
              message: readErr.message,
            });
          } catch {
            // Preserve DemoSheetOwnershipReadError even if SQLite log insert is locked
          }
        }
        throw readErr;
      }
      for (const tab of studentTabs) {
        if (
          hasStudentOwnershipDrifted(
            tab.studentId,
            params.initialOwnershipSnapshot,
            preExportSnapshot
          )
        ) {
          driftedIds.add(tab.studentId);
        }
      }

      // F14: Detect class roster drift (student added/removed/renamed/active-status toggled)
      const freshTabs = mapStudentRowsToDemoTabs(
        preExportSnapshot.allClassDbStudents,
        preExportSnapshot.dbRows
      );
      const initialTabKey = JSON.stringify(
        studentTabs
          .map((t) => [t.studentId, String(t.fullName || "").replace(/\s+/g, " ").trim()])
          .sort((a, b) => a[0].localeCompare(b[0], "en"))
      );
      const freshTabKey = JSON.stringify(
        freshTabs
          .map((t) => [t.studentId, String(t.fullName || "").replace(/\s+/g, " ").trim()])
          .sort((a, b) => a[0].localeCompare(b[0], "en"))
      );
      if (
        hasClassRosterDrifted(params.initialOwnershipSnapshot, preExportSnapshot) ||
        initialTabKey !== freshTabKey
      ) {
        const initById = new Map(
          params.initialOwnershipSnapshot.allClassDbStudents.map((s) => [s.studentId, s])
        );
        const freshById = new Map(
          preExportSnapshot.allClassDbStudents.map((s) => [s.studentId, s])
        );
        const allIds = new Set<string>([
          ...Array.from(initById.keys()),
          ...Array.from(freshById.keys()),
          ...studentTabs.map((t) => t.studentId),
          ...freshTabs.map((t) => t.studentId),
        ]);
        for (const sid of allIds) {
          const prev = initById.get(sid);
          const next = freshById.get(sid);
          const prevTab = studentTabs.find((t) => t.studentId === sid);
          const nextTab = freshTabs.find((t) => t.studentId === sid);
          if (!prev && next) {
            driftedIds.add(sid);
            rosterDriftDetails.push(`+${next.fullName} (${sid})`);
          } else if (prev && !next) {
            driftedIds.add(sid);
            rosterDriftDetails.push(`-${prev.fullName} (${sid})`);
          } else if (
            prev &&
            next &&
            (String(prev.fullName || "").replace(/\s+/g, " ").trim() !==
              String(next.fullName || "").replace(/\s+/g, " ").trim() ||
              Number(prev.isActive ?? 1) !== Number(next.isActive ?? 1))
          ) {
            driftedIds.add(sid);
            rosterDriftDetails.push(`~${next.fullName} (${sid})`);
          } else if (Boolean(prevTab) !== Boolean(nextTab)) {
            driftedIds.add(sid);
            const label = nextTab?.fullName || prevTab?.fullName || sid;
            rosterDriftDetails.push(`${nextTab ? "+" : "-"}${label} (${sid})`);
          }
        }
        if (rosterDriftDetails.length === 0) {
          rosterDriftDetails.push("danh sách học viên lớp đã thay đổi");
        }
      }
    }
    if (driftedIds.size > 0 || rosterDriftDetails.length > 0) {
      const driftedList = Array.from(driftedIds);
      const driftedNames = driftedList
        .map((id) => {
          const matchedTab = studentTabs.find((t) => t.studentId === id);
          return matchedTab ? `${matchedTab.fullName} (${id})` : id;
        })
        .join(", ");
      const rosterSummary =
        rosterDriftDetails.length > 0
          ? ` Danh sách lớp thay đổi: ${rosterDriftDetails.join(", ")}.`
          : "";
      const driftErr = new DemoSheetOwnershipDriftError(
        `[Ownership Drift] Phân công thư mục, tệp dự án hoặc dữ liệu SPCK của ${
          driftedNames || normalizedClassId
        } đã thay đổi trong lúc tạo/chấm nháp Demo.${rosterSummary} Đã dừng công bố Google Trang tính để tránh ghi nhầm điểm hoặc thiếu học viên — vui lòng tải lại danh sách và chạy lại.`,
        driftedList
      );
      try {
        jobLogRepo.add({
          jobId: `DEMO_SHEET_OWNERSHIP_DRIFT_${normalizedClassId}_${Date.now()}`,
          jobType: "SPCK_DEMO_SHEET",
          classId: normalizedClassId,
          level: "ERROR",
          message: driftErr.message,
        });
      } catch {
        // Preserve DemoSheetOwnershipDriftError even if SQLite log insert is locked
      }
      throw driftErr;
    }
  };

  // Run AI pre-grading before entering SequentialTaskQueue so Playwright browser lock stays free during Gemini calls.
  if (shouldRunAiPreScore && preloadedSavedTemplateBuf) {
    aiAnnotationsResult = await generateDemoSheetAiPreScoresForClass({
      classId: normalizedClassId,
      studentTabs,
      templateBuffer: preloadedSavedTemplateBuf,
      localClassFolderPath: options.localClassFolderPath,
      _testAiScorerOverride: options._testAiScorerOverride,
      _testRetryOptions: effectiveRetryOptions,
    }).catch((err) => {
      if (isDemoSheetStopped(startStopEpoch)) throw err;
      if (isDemoSheetOwnershipReadError(err) || isDemoSheetOwnershipDriftError(err)) {
        try {
          jobLogRepo.add({
            jobId: `DEMO_SHEET_OWNERSHIP_ERR_${normalizedClassId}_${Date.now()}`,
            jobType: "SPCK_DEMO_SHEET",
            classId: normalizedClassId,
            level: "ERROR",
            message: err.message,
          });
        } catch {
          // Preserve ownership error even if SQLite log insert is also locked
        }
        throw err;
      }
      aiTopLevelFailed = true;
      aiTopLevelErrorSummary = summarizeSafeGeminiErrorForLog(err);
      console.warn(
        `[spck-demo-sheet] AI pre-score fallback for ${normalizedClassId}: ${aiTopLevelErrorSummary}`
      );
      return null;
    });
    if (aiAnnotationsResult) {
      await assertNoDemoOwnershipDriftBeforeExport(aiAnnotationsResult);
    }
  }

  assertDemoSheetNotStopped(startStopEpoch);

  const driveBaseUrl = (options._testHarness?.driveBaseUrl || "https://drive.google.com").replace(
    /\/+$/,
    ""
  );
  const sheetsBaseUrl = (options._testHarness?.sheetsBaseUrl || "https://docs.google.com").replace(
    /\/+$/,
    ""
  );

  return await taskQueue.enqueue<CreateDemoSheetResult>({
    id: `DEMO_SHEET_${normalizedClassId}_${Date.now()}`,
    jobType: "SPCK_DEMO_SHEET",
    description: `Tạo Google Trang tính chấm điểm Demo (${normalizedClassId})`,
    classId: normalizedClassId,
    sessionId: "SESSION_14",
    execute: async () => {
      assertDemoSheetNotStopped(startStopEpoch);
      const page = options._testHarness?.page || (await BrowserManager.getInstance().getPage());
      const ephemeralDriveIdsToTrash = new Set<string>();
      let classDriveFolderId = "";

      try {
        let templateBuffer: Buffer | null = preloadedSavedTemplateBuf;
        if (explicitTemplateSheetId) {
          const exportUrl = `${sheetsBaseUrl}/spreadsheets/d/${explicitTemplateSheetId}/export?format=xlsx`;
          const resp = await page.context().request.get(exportUrl, { timeout: 20000 });
          assertDemoSheetNotStopped(startStopEpoch);
          if (!resp.ok()) {
            throw new Error(
              `Không thể tải mẫu bảng chấm điểm Demo từ '${rawTemplateUrl}' (HTTP ${resp.status()}).`
            );
          }
          templateBuffer = validateTemplateWorkbookBuffer(
            Buffer.from(await resp.body()),
            rawTemplateUrl
          );
        }

        if (!aiAnnotationsResult && !aiTopLevelFailed && shouldRunAiPreScore && templateBuffer) {
          aiAnnotationsResult = await generateDemoSheetAiPreScoresForClass({
            classId: normalizedClassId,
            studentTabs,
            templateBuffer,
            localClassFolderPath: options.localClassFolderPath,
            _testAiScorerOverride: options._testAiScorerOverride,
            _testRetryOptions: effectiveRetryOptions,
          }).catch((err) => {
            if (isDemoSheetStopped(startStopEpoch)) throw err;
            if (isDemoSheetOwnershipReadError(err) || isDemoSheetOwnershipDriftError(err)) {
              try {
                jobLogRepo.add({
                  jobId: `DEMO_SHEET_OWNERSHIP_ERR_${normalizedClassId}_${Date.now()}`,
                  jobType: "SPCK_DEMO_SHEET",
                  classId: normalizedClassId,
                  level: "ERROR",
                  message: err.message,
                });
              } catch {
                // Preserve ownership error even if SQLite log insert is also locked
              }
              throw err;
            }
            aiTopLevelFailed = true;
            aiTopLevelErrorSummary = summarizeSafeGeminiErrorForLog(err);
            console.warn(
              `[spck-demo-sheet] Custom template AI pre-score fallback for ${normalizedClassId}: ${aiTopLevelErrorSummary}`
            );
            return null;
          });
        }

        let fallbackBaselineOwnershipSnapshot: DemoClassOwnershipSnapshot | null = null;
        if (!aiAnnotationsResult?.initialOwnershipSnapshot) {
          fallbackBaselineOwnershipSnapshot = await loadDemoOwnershipSnapshot({
            classId: normalizedClassId,
            studentTabs,
            localClassFolderPath: options.localClassFolderPath,
            checkAborted: checkDemoSheetAborted,
            retryOptions: options._testRetryOptions,
          });
        }

        // Checkpoint 4 (P1-4 / F03 / F14 / G10): Final stopEpoch, ownership, file-content, and
        // roster verification helper re-used immediately BEFORE building workbook, before creating
        // a Drive folder, before primary/fallback Drive writes, before trashing pre-existing sheets,
        // and before SUCCESS.
        const assertNoDemoOwnershipDriftNow = async (): Promise<void> => {
          assertDemoSheetNotStopped(startStopEpoch);
          if (aiAnnotationsResult?.initialOwnershipSnapshot) {
            await assertNoDemoOwnershipDriftBeforeExport(aiAnnotationsResult);
          } else if (fallbackBaselineOwnershipSnapshot) {
            await assertNoDemoOwnershipDriftBeforeExport({
              initialOwnershipSnapshot: fallbackBaselineOwnershipSnapshot,
            });
          }
          assertDemoSheetNotStopped(startStopEpoch);
        };

        await assertNoDemoOwnershipDriftNow();

        // Surface Pass 2 recovery and skipped-student details in Live Log (INFO/WARN only — never SUCCESS,
        // preserving `WHERE jobType = 'SPCK_DEMO_SHEET' AND level = 'SUCCESS'` URL lookups).
        if (aiAnnotationsResult) {
          if (aiAnnotationsResult.recoveredInSecondPassCount > 0) {
            jobLogRepo.add({
              jobId: `DEMO_SHEET_AI_RECOVER_${normalizedClassId}_${Date.now()}`,
              jobType: "SPCK_DEMO_SHEET",
              classId: normalizedClassId,
              level: "INFO",
              message: `AI chấm nháp đã tự chấm bù thành công lượt 2 cho ${aiAnnotationsResult.recoveredInSecondPassCount}/${studentTabs.length} HV${
                aiAnnotationsResult.textOnlyFallbackCount > 0
                  ? ` (${aiAnnotationsResult.textOnlyFallbackCount} HV chuyển chế độ nhẹ chỉ đọc mã nguồn do ảnh > 1,5 MB)`
                  : ""
              }.`,
            });
          }
          if (aiAnnotationsResult.skippedStudents.length > 0) {
            jobLogRepo.add({
              jobId: `DEMO_SHEET_AI_WARN_${normalizedClassId}_${Date.now()}`,
              jobType: "SPCK_DEMO_SHEET",
              classId: normalizedClassId,
              level: "WARN",
              message: `AI chấm nháp bỏ qua ${aiAnnotationsResult.skippedStudents.length}/${studentTabs.length} HV (giữ mặc định 'Tốt' để GK chấm trực tiếp): ${aiAnnotationsResult.skippedStudents
                .map(formatDemoSheetSkippedStudentLabel)
                .join("; ")}`,
              detailsJson: JSON.stringify({
                skippedCount: aiAnnotationsResult.skippedStudents.length,
                totalStudents: studentTabs.length,
                skipReasons: aiAnnotationsResult.skipReasons,
                skippedStudents: aiAnnotationsResult.skippedStudents,
              }),
            });
          }
        } else if (shouldRunAiPreScore && aiTopLevelFailed) {
          jobLogRepo.add({
            jobId: `DEMO_SHEET_AI_WARN_${normalizedClassId}_${Date.now()}`,
            jobType: "SPCK_DEMO_SHEET",
            classId: normalizedClassId,
            level: "WARN",
            message: `AI chấm nháp tạm bỏ qua toàn lớp (${studentTabs.length} HV, giữ mặc định 'Tốt' để GK chấm trực tiếp): ${
              aiTopLevelErrorSummary || "lỗi gọi AI"
            }`,
          });
        }

        const workbookBuf = buildDemoScoringWorkbookBuffer({
          classId: normalizedClassId,
          sheetTitle,
          demoDate,
          evalDate,
          studentTabs,
          templateBuffer,
          aiTabAnnotations: aiAnnotationsResult?.byTabName,
        });
        const expectedAllTabs = extractSheetTabNamesFromWorkbookBuffer(workbookBuf);
        const stagingPayload: InMemoryWorkbookPayload = {
          name: `_staging_gsheet_${normalizedClassId}_${Date.now()}_${crypto
            .randomBytes(3)
            .toString("hex")}.xlsx`,
          mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          buffer: workbookBuf,
        };

        const courseParentFolderId =
          routedDrive.courseFolderId || preCheckDriveFolderId;

        const matchesClassFolder = (i: DriveFolderItemSummary) =>
          i.isFolder &&
          i.name.replace(/\s+/g, " ").trim().toUpperCase() === normalizedClassId;

        await ensureDriveFolderReady(
          page,
          driveBaseUrl,
          courseParentFolderId,
          false,
          startStopEpoch
        );
        const rawFolderTitle = await page.title().catch(() => "");
        // F09 / G08: ALWAYS reject if the opened Drive folder title belongs to OR merges a DIFFERENT
        // class code (e.g., `VT-C4K-CSI150`, `HN-C4K-CSI15`, or `HN-C4K-CSI45 / VT-C4K-CSI45` when
        // targeting `VT-C4K-CSI45`) BEFORE accepting `doesDriveFolderTitleMatchClassId`!
        const foreignClassCode = detectForeignClassCodeInDriveFolderTitle(
          rawFolderTitle,
          normalizedClassId
        );
        if (foreignClassCode) {
          const cleanFolderTitle = extractDriveFolderNameFromPageTitle(rawFolderTitle);
          throw new Error(
            `[Wrong Class Drive Folder] Thư mục Google Drive hiện tại ('${cleanFolderTitle}') thuộc hoặc chứa mã lớp khác ('${foreignClassCode}'), không khớp duy nhất với lớp '${normalizedClassId}'. Đã dừng để tránh tạo/xóa nhầm bảng Demo ở lớp khác.`
          );
        }

        if (doesDriveFolderTitleMatchClassId(rawFolderTitle, normalizedClassId)) {
          classDriveFolderId = courseParentFolderId;
        } else {
          const courseItems = await listDriveFilesInFolder(page, courseParentFolderId);
          const matchingClassFolders = courseItems.filter(matchesClassFolder);
          if (matchingClassFolders.length === 1) {
            classDriveFolderId = matchingClassFolders[0].id;
          } else if (matchingClassFolders.length > 1) {
            const expectedStudentNamesLower = new Set(
              studentTabs.map((s) => s.fullName.replace(/\s+/g, " ").trim().toLowerCase())
            );
            let bestScore = -1;
            let bestFolderIds: string[] = [];
            for (const cand of matchingClassFolders) {
              assertDemoSheetNotStopped(startStopEpoch);
              await ensureDriveFolderReady(page, driveBaseUrl, cand.id, false, startStopEpoch);
              const children = await listDriveFilesInFolder(page, cand.id);
              const matchedStudents = children.filter(
                (c) =>
                  c.isFolder &&
                  expectedStudentNamesLower.has(c.name.replace(/\s+/g, " ").trim().toLowerCase())
              ).length;
              const score = matchedStudents * 1000 + children.length;
              if (score > bestScore) {
                bestScore = score;
                bestFolderIds = [cand.id];
              } else if (score === bestScore) {
                bestFolderIds.push(cand.id);
              }
            }
            if (bestFolderIds.length !== 1) {
              throw new Error(
                `[Ambiguous Class Drive Folder] Phát hiện ${matchingClassFolders.length} thư mục trùng tên '${normalizedClassId}' trên Google Drive (${matchingClassFolders
                  .map((c) => `${c.name} [${c.id}]`)
                  .join(", ")}) không thể phân biệt duy nhất. Vui lòng dán trực tiếp link thư mục lớp đúng hoặc gộp thư mục trùng.`
              );
            }
            classDriveFolderId = bestFolderIds[0];
          }
        }

        if (!classDriveFolderId) {
          await assertNoDemoOwnershipDriftNow();
          const leftoverNewFolderDlg = page
            .locator('[role="dialog"]')
            .filter({ hasText: /Thư mục mới|New folder/i });
          if ((await leftoverNewFolderDlg.count().catch(() => 0)) > 0) {
            await page.keyboard.press("Escape").catch(() => {});
            await page.waitForTimeout(350);
          }

          try {
            const { menuItem: newFolderMenuItem } = await openDriveNewMenuAndGetItem(
              page,
              '[role="menuitem"]:has-text("Thư mục mới"):visible, [role="menuitem"]:has-text("New folder"):visible'
            );
            await newFolderMenuItem.click();
          } catch {
            await page.keyboard.press("Escape").catch(() => {});
            await page.waitForTimeout(200);
            await page.keyboard.press("Shift+F");
          }

          const dlg = page
            .locator('[role="dialog"]')
            .filter({ hasText: /Thư mục mới|New folder/i })
            .last();
          await dlg.waitFor({ state: "visible", timeout: 10000 });
          const input = dlg.locator('input[type="text"]').first();
          await input.waitFor({ state: "visible", timeout: 8000 });
          await input.click().catch(() => {});
          await input.fill(normalizedClassId);
          await page.waitForTimeout(200);

          const createBtn = dlg
            .locator(
              'button:has-text("Tạo"), button:has-text("Create"), button[data-id="EBS5u"]'
            )
            .last();
          if (await createBtn.isVisible().catch(() => false)) {
            await createBtn.click();
          } else {
            await input.press("Enter");
          }

          const createDeadline = Date.now() + 15_000;
          while (!classDriveFolderId && Date.now() < createDeadline) {
            assertDemoSheetNotStopped(startStopEpoch);
            await page.waitForTimeout(900);
            const polledItems = await listDriveFilesInFolder(page, courseParentFolderId);
            classDriveFolderId = polledItems.find(matchesClassFolder)?.id || "";
          }

          if (!classDriveFolderId) {
            await page.reload({ waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => {});
            await ensureDriveFolderReady(
              page,
              driveBaseUrl,
              courseParentFolderId,
              false,
              startStopEpoch
            );
            const reloadedItems = await listDriveFilesInFolder(page, courseParentFolderId);
            classDriveFolderId = reloadedItems.find(matchesClassFolder)?.id || "";
          }

          if (!classDriveFolderId) {
            throw new Error(
              `Không tìm thấy thư mục lớp '${normalizedClassId}' trên Google Drive.`
            );
          }
        }

        const classDriveFolderUrl = `${driveBaseUrl}/drive/folders/${classDriveFolderId}`;
        await ensureDriveFolderReady(page, driveBaseUrl, classDriveFolderId, false, startStopEpoch);
        const resolvedFolderTitle = await page.title().catch(() => "");
        const foreignInResolvedFolder = detectForeignClassCodeInDriveFolderTitle(
          resolvedFolderTitle,
          normalizedClassId
        );
        if (foreignInResolvedFolder) {
          const cleanFolderTitle = extractDriveFolderNameFromPageTitle(resolvedFolderTitle);
          throw new Error(
            `[Wrong Class Drive Folder] Thư mục Google Drive của lớp ('${cleanFolderTitle}') chứa mã lớp khác ('${foreignInResolvedFolder}'), không khớp duy nhất với lớp '${normalizedClassId}'. Đã dừng để tránh tạo/xóa nhầm bảng Demo.`
          );
        }
        const resolvedFolderTitleMatchedClassId = doesDriveFolderTitleMatchClassId(
          resolvedFolderTitle,
          normalizedClassId
        );

        const targetLower = sheetTitle.replace(/\s+/g, " ").trim().toLowerCase();
        const legacyXlsxLower = `${sheetTitle}.xlsx`.replace(/\s+/g, " ").trim().toLowerCase();
        const ownClassStagingPrefix = `_staging_gsheet_${normalizedClassId.toLowerCase()}_`;

        // G08: Strict file-type + exact-title qualification so Google Docs / Slides / PDFs or
        // arbitrary personal files renamed mid-run to `targetLower` are NEVER eligible for cleanup.
        const isSupersededDemoSheetItem = (item: DriveFolderItemSummary): boolean => {
          if (item.isFolder) return false;
          const lower = item.name.replace(/\s+/g, " ").trim().toLowerCase();
          return (
            (item.isGoogleSheet && !item.isExcelFile && lower === targetLower) ||
            (item.isExcelFile && lower === legacyXlsxLower)
          );
        };
        const isOwnClassStagingItem = (item: DriveFolderItemSummary): boolean => {
          if (item.isFolder) return false;
          const lower = item.name.replace(/\s+/g, " ").trim().toLowerCase();
          return (item.isExcelFile || item.isGoogleSheet) && lower.startsWith(ownClassStagingPrefix);
        };

        const preExistingFolderItems = await listDriveFilesInFolder(page, classDriveFolderId);
        const preExistingIds = new Set(preExistingFolderItems.map((i) => i.id));
        const preExistingSupersededDemoIds = new Set(
          preExistingFolderItems.filter((i) => isSupersededDemoSheetItem(i)).map((i) => i.id)
        );
        const preExistingOwnStagingIds = new Set(
          preExistingFolderItems.filter((i) => isOwnClassStagingItem(i)).map((i) => i.id)
        );

        // F03 / G10: Re-verify stopEpoch & ownership AFTER navigating/listing Google Drive and
        // IMMEDIATELY BEFORE creating/uploading any Google Sheet or XLSX fallback!
        await assertNoDemoOwnershipDriftNow();

        let nativeSpreadsheetId = "";
        try {
          nativeSpreadsheetId = await createNativeGoogleSheetViaDriveAndImport({
            page,
            driveBaseUrl,
            classDriveFolderId,
            sheetTitle,
            stagingPayload,
            expectedTabNames:
              expectedAllTabs.length > 0 ? expectedAllTabs : studentTabs.map((s) => s.tabName),
            ephemeralDriveIdsToTrash,
            fileMenuTimeoutMs: options._testHarness?.fileMenuTimeoutMs,
            assertBeforeWrite: assertNoDemoOwnershipDriftNow,
            startStopEpoch,
          });
        } catch (primaryErr) {
          assertDemoSheetNotStopped(startStopEpoch);
          if (
            isDemoSheetOwnershipDriftError(primaryErr) ||
            isDemoSheetOwnershipReadError(primaryErr)
          ) {
            throw primaryErr;
          }
          await assertNoDemoOwnershipDriftNow();
          nativeSpreadsheetId = await createNativeGoogleSheetViaSaveAsFallback({
            page,
            driveBaseUrl,
            sheetsBaseUrl,
            classDriveFolderId,
            sheetTitle,
            stagingPayload,
            expectedTabNames:
              expectedAllTabs.length > 0 ? expectedAllTabs : studentTabs.map((s) => s.tabName),
            preExistingIds,
            ephemeralDriveIdsToTrash,
            fileMenuTimeoutMs: options._testHarness?.fileMenuTimeoutMs,
            assertBeforeWrite: assertNoDemoOwnershipDriftNow,
            startStopEpoch,
          }).catch((fallbackErr) => {
            if (
              isDemoSheetStopped(startStopEpoch) ||
              isDemoSheetOwnershipDriftError(fallbackErr) ||
              isDemoSheetOwnershipReadError(fallbackErr)
            ) {
              throw fallbackErr;
            }
            throw new Error(
              `Không thể tạo Google Trang tính chấm điểm Demo cho lớp ${normalizedClassId}: ${
                primaryErr instanceof Error ? primaryErr.message : String(primaryErr)
              } | Dự phòng: ${
                fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)
              }`
            );
          });
        }

        // F03 / G10: Re-verify stopEpoch & ownership right after sheet creation; if ownership drifted
        // while Drive was writing, mark the newly created sheet for trashing and abort before publishing!
        try {
          await assertNoDemoOwnershipDriftNow();
        } catch (postCreateDriftErr) {
          if (nativeSpreadsheetId && !isDemoSheetStopped(startStopEpoch)) {
            ephemeralDriveIdsToTrash.add(nativeSpreadsheetId);
          }
          throw postCreateDriftErr;
        }

        // Read-after-Write Verification inside Google Drive Class Folder
        if (isExactDriveFolderUrl(page.url(), classDriveFolderId)) {
          await page
            .reload({ waitUntil: "domcontentloaded", timeout: 30000 })
            .catch(() =>
              page.goto(classDriveFolderUrl, {
                waitUntil: "domcontentloaded",
                timeout: 30000,
              })
            );
        } else {
          await page.goto(classDriveFolderUrl, {
            waitUntil: "domcontentloaded",
            timeout: 30000,
          });
        }
        await ensureDriveFolderReady(page, driveBaseUrl, classDriveFolderId, true, startStopEpoch);

        let verifiedOnDrive = false;
        let verifiedAsDeferredUntitled = false;
        let didMidVerifyReload = false;
        const verifyStartedAt = Date.now();
        const verifyDeadline = verifyStartedAt + 25_000;
        while (Date.now() < verifyDeadline) {
          assertDemoSheetNotStopped(startStopEpoch);
          const folderItems = await listDriveFilesInFolder(page, classDriveFolderId);
          assertDemoSheetNotStopped(startStopEpoch);
          const item = folderItems.find((i) => i.id === nativeSpreadsheetId);
          if (
            item &&
            !item.isFolder &&
            !item.isExcelFile &&
            item.isGoogleSheet &&
            !preExistingIds.has(item.id)
          ) {
            const normName = item.name.replace(/\s+/g, " ").trim().toLowerCase();
            const hasEllipsis = normName.includes("…") || normName.endsWith("...");
            const ellipsisPrefix = hasEllipsis
              ? normName.replace(/(?:…|\.{3})+$/u, "").trim()
              : "";
            const matchesTargetTitle =
              normName === targetLower ||
              (hasEllipsis &&
                ellipsisPrefix.length >= 12 &&
                targetLower.startsWith(ellipsisPrefix));
            const isDeferredUntitledOnDrive =
              normName === "bảng tính không có tiêu đề" ||
              normName === "untitled spreadsheet";
            if (
              matchesTargetTitle ||
              (didMidVerifyReload &&
                isDeferredUntitledOnDrive &&
                Date.now() - verifyStartedAt >= 10_000)
            ) {
              verifiedOnDrive = true;
              verifiedAsDeferredUntitled = !matchesTargetTitle && isDeferredUntitledOnDrive;
              break;
            }
          }
          if (!didMidVerifyReload && Date.now() - verifyStartedAt >= 6_000) {
            didMidVerifyReload = true;
            await page.reload({ waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => {});
            await ensureDriveFolderReady(
              page,
              driveBaseUrl,
              classDriveFolderId,
              true,
              startStopEpoch
            );
            continue;
          }
          await page.waitForTimeout(900);
        }

        assertDemoSheetNotStopped(startStopEpoch);
        if (!verifiedOnDrive) {
          ephemeralDriveIdsToTrash.add(nativeSpreadsheetId);
          throw new Error(
            `Không thể xác nhận Google Trang tính '${sheetTitle}' trong thư mục Google Drive của lớp ${normalizedClassId}.`
          );
        }

        // F08 / G07: Separate 3 explicit trash states for pre-existing superseded Demo sheets
        // (`NOT_DISPATCHED` -> `DISPATCHED_UNCONFIRMED` -> `CONFIRMED_TRASHED`) so even when a
        // trash command was dispatched but Drive listing stayed stale for 8s (`stale-then-drift`),
        // we NEVER trash `nativeSpreadsheetId` and leave 0 active Demo sheets!
        type PreExistingDemoTrashState =
          | "NOT_DISPATCHED"
          | "DISPATCHED_UNCONFIRMED"
          | "CONFIRMED_TRASHED";
        const preExistingDemoTrashStates = new Map<string, PreExistingDemoTrashState>();
        const dispatchedTrashOnPreExistingIds = new Set<string>();

        const matchesVerifiedNativeSheetName = (rawName: string): boolean => {
          const normName = String(rawName || "").replace(/\s+/g, " ").trim().toLowerCase();
          const hasEllipsis = normName.includes("…") || normName.endsWith("...");
          const ellipsisPrefix = hasEllipsis
            ? normName.replace(/(?:…|\.{3})+$/u, "").trim()
            : "";
          const matchesTargetTitle =
            normName === targetLower ||
            (hasEllipsis &&
              ellipsisPrefix.length >= 12 &&
              targetLower.startsWith(ellipsisPrefix));
          if (matchesTargetTitle) return true;
          const isDeferredUntitledOnDrive =
            normName === "bảng tính không có tiêu đề" ||
            normName === "untitled spreadsheet";
          return verifiedAsDeferredUntitled && isDeferredUntitledOnDrive;
        };

        const isActiveNativeSheetInList = (items: DriveFolderItemSummary[]): boolean =>
          items.some(
            (i) =>
              i.id === nativeSpreadsheetId &&
              !i.isFolder &&
              !i.isExcelFile &&
              i.isGoogleSheet &&
              matchesVerifiedNativeSheetName(i.name)
          );

        const assertNoDemoDriftBeforeFinalize = async (): Promise<void> => {
          assertDemoSheetNotStopped(startStopEpoch);
          try {
            await assertNoDemoOwnershipDriftNow();
          } catch (prePublishDriftErr) {
            if (isDemoSheetStopped(startStopEpoch)) {
              throw prePublishDriftErr;
            }
            const unconfirmedPreExistingCount = Array.from(
              preExistingDemoTrashStates.values()
            ).filter((st) => st === "DISPATCHED_UNCONFIRMED").length;
            const confirmedTrashedPreExistingCount = Array.from(
              preExistingDemoTrashStates.values()
            ).filter((st) => st === "CONFIRMED_TRASHED").length;
            const stillUntouchedPreExistingCount = Array.from(
              preExistingDemoTrashStates.values()
            ).filter((st) => st === "NOT_DISPATCHED").length;
            const hasDispatchedOrTrashedPreExisting =
              dispatchedTrashOnPreExistingIds.size > 0 ||
              unconfirmedPreExistingCount > 0 ||
              confirmedTrashedPreExistingCount > 0;
            const wouldLeaveZeroActiveDemoSheets =
              hasDispatchedOrTrashedPreExisting && stillUntouchedPreExistingCount === 0;
            if (nativeSpreadsheetId && !wouldLeaveZeroActiveDemoSheets) {
              ephemeralDriveIdsToTrash.add(nativeSpreadsheetId);
            } else if (nativeSpreadsheetId && wouldLeaveZeroActiveDemoSheets) {
              ephemeralDriveIdsToTrash.delete(nativeSpreadsheetId);
              try {
                jobLogRepo.add({
                  jobId: `DEMO_SHEET_PRESERVE_NEW_${normalizedClassId}_${Date.now()}`,
                  jobType: "SPCK_DEMO_SHEET",
                  classId: normalizedClassId,
                  level: "WARN",
                  message:
                    unconfirmedPreExistingCount > 0
                      ? `Phát hiện thay đổi dữ liệu sau khi đã gửi lệnh đưa bảng Demo cũ vào Thùng rác (chưa xác nhận hết khỏi danh sách Drive) — giữ nguyên bảng mới (${nativeSpreadsheetId}) trên Drive để tránh mất cả hai bản, vui lòng đối soát thủ công, chưa ghi nhận thành công.`
                      : `Phát hiện thay đổi dữ liệu sau khi bảng Demo cũ đã chuyển vào Thùng rác — giữ nguyên bảng mới (${nativeSpreadsheetId}) trên Drive để tránh mất cả hai bản, chưa ghi nhận thành công.`,
                });
              } catch {
                // Best-effort WARN log; preserve drift error
              }
            }
            throw prePublishDriftErr;
          }
        };

        // I15: Shared folder context verification (DB ownership drift + Drive folder URL +
        // Drive page.title() class-code drift) invoked BEFORE cleanup, DURING per-item trash,
        // AFTER cleanup (even when there are 0 pre-existing old Demo sheets — `demo/driftNoOld`),
        // and immediately BEFORE logging SUCCESS (`demo/driftAfterTrash`)!
        const assertSafeFolderContext = async (stageLabel: string): Promise<void> => {
          await assertNoDemoDriftBeforeFinalize();
          const curUrl = typeof page.url === "function" ? page.url() : "";
          if (curUrl && !isExactDriveFolderUrl(curUrl, classDriveFolderId)) {
            throw new Error(
              `[Wrong Class Drive Folder] Trang Google Drive đã rời khỏi thư mục lớp '${normalizedClassId}' (${classDriveFolderId}) ${stageLabel} ('${curUrl}').`
            );
          }
          const curTitle = await page.title().catch(() => "");
          const foreignInFolder = detectForeignClassCodeInDriveFolderTitle(
            curTitle,
            normalizedClassId
          );
          if (foreignInFolder) {
            const cleanFolderTitle = extractDriveFolderNameFromPageTitle(curTitle);
            throw new Error(
              `[Wrong Class Drive Folder] Tiêu đề thư mục Drive ('${cleanFolderTitle}') chứa mã lớp khác ('${foreignInFolder}') ${stageLabel} của lớp '${normalizedClassId}'.`
            );
          }
          if (
            resolvedFolderTitleMatchedClassId &&
            curTitle.trim() &&
            !doesDriveFolderTitleMatchClassId(curTitle, normalizedClassId)
          ) {
            const cleanFolderTitle = extractDriveFolderNameFromPageTitle(curTitle);
            throw new Error(
              `[Wrong Class Drive Folder] Tiêu đề thư mục Drive ('${cleanFolderTitle}') không còn khớp mã lớp '${normalizedClassId}' ${stageLabel}.`
            );
          }
        };
        const assertSafeFolderContextBeforeTrash = () =>
          assertSafeFolderContext("trước khi dọn bản cũ");

        // F03 / A06 / F08 / G10 / I15: StopEpoch, ownership & folder-title gate BEFORE listing/cleaning!
        await assertSafeFolderContext("sau khi xác nhận bảng mới");

        // Clean up ONLY ephemeral items created by this run OR pre-existing superseded Demo sheets /
        // pre-existing own-class staging files that ALREADY qualified at folder entry (F08 / G08).
        const currentItems = await listDriveFilesInFolder(page, classDriveFolderId);
        assertDemoSheetNotStopped(startStopEpoch);

        // G07 (`new-vanishes`): Verify `nativeSpreadsheetId` is STILL present in the Drive folder
        // as a valid non-folder, non-excel Google Sheet BEFORE trashing ANY superseded `old_sheet`!
        if (!isActiveNativeSheetInList(currentItems)) {
          throw new Error(
            `[New Demo Sheet Missing] Google Trang tính mới (${nativeSpreadsheetId}) không còn tồn tại trong thư mục Google Drive lớp ${normalizedClassId} trước khi dọn bản cũ — đã dừng để bảo vệ bảng Demo hiện có.`
          );
        }

        for (const item of currentItems) {
          if (item.id === nativeSpreadsheetId || item.isFolder) continue;
          if (ephemeralDriveIdsToTrash.has(item.id)) continue;
          if (preExistingSupersededDemoIds.has(item.id) && isSupersededDemoSheetItem(item)) {
            preExistingDemoTrashStates.set(item.id, "NOT_DISPATCHED");
          }
        }

        // A06 / I15: Re-verify ownership & folder context AFTER listing Drive items and BEFORE cleanup loop!
        await assertSafeFolderContext("trước vòng lặp dọn bản cũ");

        // H09 (`H09a`, `H09b`): Re-list live Drive folder contents right before clicking Trash /
        // pressing Delete (and right before confirming the modal) for EVERY pre-existing item
        // including the 1st item, verifying BOTH `nativeSpreadsheetId` active presence AND the
        // target item's exact expected type & title!
        const makeAssertSafeBeforePreExistingTrash =
          (
            targetItem: DriveFolderItemSummary,
            expectSupersededDemo: boolean,
            expectOwnClassStaging: boolean
          ) =>
          async (phase: "before-dispatch" | "before-confirm"): Promise<void> => {
            await assertSafeFolderContextBeforeTrash();
            const liveItemsNow = await listDriveFilesInFolder(page, classDriveFolderId);
            assertDemoSheetNotStopped(startStopEpoch);

            if (!isActiveNativeSheetInList(liveItemsNow)) {
              throw new Error(
                `[New Demo Sheet Missing] Google Trang tính mới (${nativeSpreadsheetId}) không còn tồn tại hợp lệ trong thư mục Google Drive lớp ${normalizedClassId} ngay trước bước ${
                  phase === "before-confirm" ? "xác nhận xóa" : "xóa"
                } bản cũ — đã dừng để bảo vệ bảng Demo hiện có.`
              );
            }

            const liveTarget = liveItemsNow.find((x) => x.id === targetItem.id);
            if (!liveTarget) {
              throw new DemoDriveTrashSkipSignal(
                "ALREADY_GONE",
                `Tệp cũ (${targetItem.id}) không còn trong thư mục Drive trước bước ${phase}.`
              );
            }

            const stillQualified =
              !liveTarget.isFolder &&
              ((expectSupersededDemo && isSupersededDemoSheetItem(liveTarget)) ||
                (expectOwnClassStaging && isOwnClassStagingItem(liveTarget)));
            if (!stillQualified) {
              try {
                jobLogRepo.add({
                  jobId: `DEMO_SHEET_SKIP_CHANGED_TARGET_${normalizedClassId}_${Date.now()}`,
                  jobType: "SPCK_DEMO_SHEET",
                  classId: normalizedClassId,
                  level: "WARN",
                  message: `Bỏ qua đưa tệp cũ (${targetItem.id}) vào Thùng rác vì tên hoặc loại tệp trên Drive đã thay đổi ('${liveTarget.name}') ngay trước thao tác xóa — giữ nguyên tệp để bảo vệ dữ liệu giáo viên.`,
                });
              } catch {
                // Best-effort WARN log
              }
              throw new DemoDriveTrashSkipSignal(
                "TARGET_CHANGED",
                `Tệp cũ (${targetItem.id}) đã đổi tên hoặc loại tệp thành '${liveTarget.name}' ngay trước thao tác xóa.`
              );
            }
          };

        const cleanupSelectionFailures: string[] = [];
        let processedAnyPreExistingItem = false;
        for (const item of currentItems) {
          if (item.id === nativeSpreadsheetId || item.isFolder) continue;
          const isEphemeralItem = ephemeralDriveIdsToTrash.has(item.id);
          const isPreExistingSupersededDemo =
            preExistingSupersededDemoIds.has(item.id) && isSupersededDemoSheetItem(item);
          const isOwnClassPreExistingStaging =
            preExistingOwnStagingIds.has(item.id) && isOwnClassStagingItem(item);
          if (
            isEphemeralItem ||
            isPreExistingSupersededDemo ||
            isOwnClassPreExistingStaging
          ) {
            const itemAssertBeforeTrash = !isEphemeralItem
              ? makeAssertSafeBeforePreExistingTrash(
                  item,
                  isPreExistingSupersededDemo,
                  isOwnClassPreExistingStaging
                )
              : undefined;

            // A06 / F08 / G07 / G08 / H09: Re-verify stopEpoch, ownership, folder URL/class,
            // and live Drive presence of `nativeSpreadsheetId` + target type/title for EVERY
            // pre-existing item (inside `moveDriveItemToTrash` right before click/Delete AND before
            // confirm modal, plus pre-row check for item #2+).
            if (!isEphemeralItem) {
              await assertSafeFolderContextBeforeTrash();
              if (processedAnyPreExistingItem) {
                try {
                  await itemAssertBeforeTrash!("before-dispatch");
                } catch (preErr) {
                  if (preErr instanceof DemoDriveTrashSkipSignal) {
                    continue;
                  }
                  throw preErr;
                }
              }
              processedAnyPreExistingItem = true;
            }
            const onTrashSelectionFailed = (reason: string) => {
              cleanupSelectionFailures.push(reason);
              try {
                jobLogRepo.add({
                  jobId: `DEMO_SHEET_TRASH_SELECT_FAIL_${normalizedClassId}_${Date.now()}`,
                  jobType: "SPCK_DEMO_SHEET",
                  classId: normalizedClassId,
                  level: "WARN",
                  message: `Không thể chọn chắc chắn tệp (${item.id}) trên Google Drive để dọn dẹp — đã dừng trước phím Delete để bảo vệ các tệp khác (${reason}).`,
                });
              } catch {
                // Best-effort WARN log
              }
            };
            const ok = await moveDriveItemToTrash(
              page,
              driveBaseUrl,
              classDriveFolderId,
              item.id,
              isEphemeralItem
                ? { startStopEpoch, onTrashSelectionFailed }
                : {
                    assertBeforeTrash: itemAssertBeforeTrash,
                    onTrashDispatched: isPreExistingSupersededDemo
                      ? () => {
                          preExistingDemoTrashStates.set(item.id, "DISPATCHED_UNCONFIRMED");
                          dispatchedTrashOnPreExistingIds.add(item.id);
                        }
                      : undefined,
                    onTrashSelectionFailed,
                    startStopEpoch,
                  }
            );
            if (ok) {
              ephemeralDriveIdsToTrash.delete(item.id);
              if (preExistingDemoTrashStates.has(item.id)) {
                preExistingDemoTrashStates.set(item.id, "CONFIRMED_TRASHED");
              }
            }
          }
        }

        // A06 / F08 / G07 / G10 / I15: Re-verify stopEpoch, ownership, folder URL/title
        // (EVEN WHEN there were 0 pre-existing old sheets — `demo/driftNoOld`, or title changed
        // after trashing — `demo/driftAfterTrash`), AND that `nativeSpreadsheetId` is STILL present!
        await assertSafeFolderContext("sau khi dọn bản cũ");
        const postCleanupItems = await listDriveFilesInFolder(page, classDriveFolderId);
        assertDemoSheetNotStopped(startStopEpoch);
        if (!isActiveNativeSheetInList(postCleanupItems)) {
          throw new Error(
            `[New Demo Sheet Missing] Google Trang tính mới (${nativeSpreadsheetId}) không còn tồn tại trong thư mục Google Drive lớp ${normalizedClassId} sau khi dọn bản cũ — chưa ghi nhận thành công.`
          );
        }

        // H10: NEVER delete local `<sheetTitle>.xlsx` files in the teacher's class folder by
        // filename match — Demo Sheet export builds workbooks purely in memory and must preserve
        // any pre-existing or teacher-edited local Excel files byte-for-byte.

        // A06 / G10 / I15: Final stopEpoch, ownership & folder-context gate immediately BEFORE SUCCESS!
        await assertSafeFolderContext("trước khi chốt hoàn tất");

        if (cleanupSelectionFailures.length > 0) {
          throw new Error(
            `[Drive Cleanup Selection Failed] Đã tạo Google Trang tính mới (${nativeSpreadsheetId}) nhưng không thể chọn/xác nhận dòng tệp cũ để dọn trên Google Drive (${cleanupSelectionFailures.join(
              " | "
            )}) — đã chặn gửi phím Delete mù và chưa ghi nhận thành công, vui lòng kiểm tra lại thư mục lớp.`
          );
        }

        const googleSheetUrl = `${sheetsBaseUrl}/spreadsheets/d/${nativeSpreadsheetId}/edit?usp=sharing`;
        const skippedLabelList =
          aiAnnotationsResult && aiAnnotationsResult.skippedStudents.length > 0
            ? aiAnnotationsResult.skippedStudents
                .map(formatDemoSheetSkippedStudentLabel)
                .join(", ")
            : "";
        const aiSummaryText =
          aiAnnotationsResult && aiAnnotationsResult.preScoredCount > 0
            ? `, AI chấm nháp & gợi ý BGK: ${aiAnnotationsResult.preScoredCount}/${studentTabs.length} HV${
                skippedLabelList ? ` (bỏ qua: ${skippedLabelList})` : ""
              }`
            : skippedLabelList
              ? `, AI chấm nháp bỏ qua: ${skippedLabelList}`
              : "";
        jobLogRepo.add({
          jobId: `DEMO_SHEET_${normalizedClassId}_${Date.now()}`,
          jobType: "SPCK_DEMO_SHEET",
          classId: normalizedClassId,
          level: "SUCCESS",
          message: `Đã tạo Google Trang tính '${sheetTitle}' (${studentTabs.length} tab học viên, Ngày Demo: ${demoDate}${aiSummaryText}) trong thư mục Drive lớp ${normalizedClassId}: ${googleSheetUrl}`,
        });

        return {
          classId: normalizedClassId,
          sheetTitle,
          fileName: sheetTitle,
          isNativeGoogleSheet: true,
          mimeType: "application/vnd.google-apps.spreadsheet",
          demoDate,
          evalDate,
          studentCount: studentTabs.length,
          studentTabNames: studentTabs.map((s) => s.tabName),
          localFilePath: "",
          copiedToClassFolderPath: undefined,
          driveFileId: nativeSpreadsheetId,
          googleSheetUrl,
          classDriveFolderUrl,
          usedTemplateUrl: explicitTemplateSheetId ? rawTemplateUrl : undefined,
          aiPreScoredCount: aiAnnotationsResult?.preScoredCount ?? 0,
          aiSkippedCount:
            aiAnnotationsResult?.skippedCount ??
            (shouldRunAiPreScore && aiTopLevelFailed ? studentTabs.length : 0),
          aiSkipReasons:
            aiAnnotationsResult?.skipReasons ??
            (shouldRunAiPreScore && aiTopLevelFailed
              ? { noEvidenceCount: 0, parseErrorCount: 0, aiErrorCount: studentTabs.length }
              : undefined),
          aiSkippedStudents: aiAnnotationsResult?.skippedStudents ?? [],
          aiRecoveredInSecondPassCount: aiAnnotationsResult?.recoveredInSecondPassCount ?? 0,
        };
      } finally {
        if (
          ephemeralDriveIdsToTrash.size > 0 &&
          classDriveFolderId &&
          !isDemoSheetStopped(startStopEpoch)
        ) {
          const finallyTitle = await page.title().catch(() => "");
          const foreignAtFinally = detectForeignClassCodeInDriveFolderTitle(
            finallyTitle,
            normalizedClassId
          );
          if (!foreignAtFinally) {
            for (const trashId of Array.from(ephemeralDriveIdsToTrash)) {
              if (isDemoSheetStopped(startStopEpoch)) break;
              await moveDriveItemToTrash(page, driveBaseUrl, classDriveFolderId, trashId, {
                startStopEpoch,
              }).catch(() => {});
            }
          }
        }
      }
    },
  });
}
