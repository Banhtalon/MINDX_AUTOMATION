import { parseCentreIdsList } from "../config";
import { googleFormRepo, type GoogleFormSubmissionRecord } from "../db/sqlite";
import { lmsHttpClient } from "../lms/lms-http-client";
import type { LmsAuthRole } from "../playwright/auth";
import { sanitizeErrorMessage } from "../security/secret-redactor";
import { normalizeVietnameseNamePreserveTones } from "../utils/vietnamese-match";
import { validatePeriodKey } from "./idempotency";
import { readZaloLocks, zaloLockKey } from "./zalo-locks";
import {
  MAX_GOOGLE_FORM_STUDENTS_PER_BATCH,
  type GoogleFormConflictKind,
  type GoogleFormExecutionMode,
  type GoogleFormObligationResolution,
  type GoogleFormObligationResolutionKind,
  type GoogleFormOverlapClassRef,
  type GoogleFormOverlapConflict,
  type GoogleFormRosterStudent,
} from "./types";

export const MAX_GOOGLE_FORM_CLASS_CODES = 30;
export const DEFAULT_GOOGLE_FORM_LMS_MAX_PAGES = 10;
export const DEFAULT_GOOGLE_FORM_LMS_PAGE_SIZE = 50;

/**
 * Strict MindX class code shape:
 * Campus prefix (2..12 alphanumeric) + 1..4 hyphen-separated segments (2..16 alphanumeric),
 * preserving `-HB` makeup suffix (e.g. `VT-C4K-JSB16`, `VT-C4K-JSB16-HB`, `VT-ROB-ARMB13`, `205ALHP-PTA13`).
 */
const MINDX_CLASS_CODE_REGEX = /^[A-Z0-9]{2,12}(?:-[A-Z0-9]{2,16}){1,4}$/;

export type NormalizeGoogleFormClassCodesResult =
  | { ok: true; classCodes: string[] }
  | { ok: false; error: string; invalidCodes?: string[] };

export function normalizeGoogleFormClassCodes(
  rawInput: string | string[] | unknown
): NormalizeGoogleFormClassCodesResult {
  let rawTokens: string[] = [];

  if (typeof rawInput === "string") {
    rawTokens = rawInput
      .split(/[\s,;]+/)
      .map((t) => t.normalize("NFKC").trim())
      .filter(Boolean);
  } else if (Array.isArray(rawInput)) {
    for (const item of rawInput) {
      if (typeof item !== "string") {
        return {
          ok: false,
          error: "Danh sách mã lớp chỉ chấp nhận chuỗi ký tự hợp lệ.",
        };
      }
      const pieces = item
        .split(/[\s,;]+/)
        .map((t) => t.normalize("NFKC").trim())
        .filter(Boolean);
      rawTokens.push(...pieces);
    }
  } else {
    return {
      ok: false,
      error: "Thiếu danh sách mã lớp (cần chuỗi hoặc mảng mã lớp).",
    };
  }

  if (rawTokens.length === 0) {
    return {
      ok: false,
      error: "Vui lòng nhập ít nhất 1 mã lớp MindX hợp lệ (ví dụ: VT-C4K-JSB16).",
    };
  }

  const deduped: string[] = [];
  const seen = new Set<string>();
  const invalidCodes: string[] = [];

  for (const token of rawTokens) {
    const upper = token.normalize("NFKC").trim().toUpperCase();
    if (
      !upper ||
      /[\x00-\x1F\x7F]/.test(upper) ||
      upper.includes("..") ||
      !MINDX_CLASS_CODE_REGEX.test(upper)
    ) {
      invalidCodes.push(token);
      continue;
    }
    if (!seen.has(upper)) {
      seen.add(upper);
      deduped.push(upper);
    }
  }

  if (invalidCodes.length > 0) {
    return {
      ok: false,
      error: `Mã lớp không đúng định dạng MindX (${invalidCodes.slice(0, 5).join(", ")}). Ví dụ hợp lệ: VT-C4K-JSB16 hoặc VT-C4K-JSB16-HB.`,
      invalidCodes,
    };
  }

  if (deduped.length === 0) {
    return {
      ok: false,
      error: "Không có mã lớp hợp lệ nào sau khi chuẩn hóa.",
    };
  }

  if (deduped.length > MAX_GOOGLE_FORM_CLASS_CODES) {
    return {
      ok: false,
      error: `Vượt quá giới hạn tối đa ${MAX_GOOGLE_FORM_CLASS_CODES} lớp mỗi lần lấy danh sách (nhận ${deduped.length} lớp).`,
    };
  }

  return { ok: true, classCodes: deduped };
}

export interface LmsRosterClientAdapter {
  listClasses: (
    role: LmsAuthRole,
    payload: Record<string, unknown>,
    options?: {
      allowMinimalFallback?: boolean;
      timeoutMs?: number;
      noPlaywrightBootstrap?: boolean;
    }
  ) => Promise<{
    data: any[];
    total: number | null;
    errors?: any[];
  }>;
  getClassById: (
    role: LmsAuthRole,
    lmsClassId: string,
    options?: {
      allowClassFieldFallback?: boolean;
      timeoutMs?: number;
      noPlaywrightBootstrap?: boolean;
    }
  ) => Promise<{ clsPayload: any | null; error?: string }>;
}

export interface FetchLmsRosterParams {
  classCodes: string[] | string;
  role?: LmsAuthRole;
  centerCode?: string;
  centreIds?: string[];
  lmsClientOverride?: LmsRosterClientAdapter;
  /** Default `true`: strictly HTTP-only, never launches Playwright or escalates role. */
  httpOnlyNoPlaywright?: boolean;
  /**
   * When `true` alongside `httpOnlyNoPlaywright`, permits pure HTTP Direct Auth token
   * bootstrap/refresh if no cached token exists on disk (still 0 Playwright launches).
   */
  allowDirectAuthBootstrap?: boolean;
  maxPages?: number;
  itemsPerPage?: number;
}

export interface GoogleFormFetchedClassSummary {
  classCode: string;
  lmsClassId: string;
  status: string;
  courseId: string;
  courseName: string;
  centreId?: string;
  centreCode?: string;
  totalStudentsInLms: number;
  activeStudentsCount: number;
  inactiveStudentsFilteredOut: number;
  pagesScanned: number;
  isMakeupClass: boolean;
}

export type FetchLmsRosterErrorCode =
  | "INVALID_CLASS_CODES"
  | "INVALID_ROLE"
  | "CLASS_NOT_FOUND"
  | "DUPLICATE_CLASS_ID"
  | "PAGINATION_ERROR"
  | "PAGINATION_INCOMPLETE"
  | "WRONG_CENTRE"
  | "CLASS_DETAIL_ERROR"
  | "MISSING_ACTIVE_IN_CLASS_FLAG"
  | "INVALID_STUDENT_RECORD"
  | "EMPTY_ACTIVE_ROSTER"
  | "BATCH_LIMIT_EXCEEDED";

export type FetchLmsRosterResult =
  | {
      ok: true;
      role: LmsAuthRole;
      students: GoogleFormRosterStudent[];
      classSummaries: GoogleFormFetchedClassSummary[];
    }
  | {
      ok: false;
      code: FetchLmsRosterErrorCode;
      error: string;
      failedClassCode?: string;
      duplicateClassIds?: string[];
    };

function extractCentreInfo(cls: any): {
  centreId: string;
  centreCode: string;
  centreName: string;
} {
  const centreObj = cls?.centre && typeof cls.centre === "object" ? cls.centre : null;
  const centreId = String(centreObj?.id || cls?.centreId || "").trim();
  const centreCode = String(centreObj?.code || centreObj?.shortName || "")
    .normalize("NFKC")
    .trim()
    .toUpperCase();
  const centreName = String(centreObj?.name || "")
    .normalize("NFKC")
    .trim()
    .toUpperCase();
  return { centreId, centreCode, centreName };
}

function validateClassCentre(params: {
  classCode: string;
  cls: any;
  expectedCentreIds: string[];
  expectedCenterCode: string;
}): { ok: true } | { ok: false; error: string } {
  const { classCode, cls, expectedCentreIds, expectedCenterCode } = params;
  if (expectedCentreIds.length === 0 && !expectedCenterCode) {
    return { ok: true };
  }

  const { centreId, centreCode, centreName } = extractCentreInfo(cls);

  if (expectedCentreIds.length > 0) {
    if (!centreId) {
      return {
        ok: false,
        error: `Lớp '${classCode}' thiếu thông tin mã cơ sở (centre.id) trên LMS nên bị chặn theo chế độ an toàn.`,
      };
    }
    if (!expectedCentreIds.includes(centreId)) {
      return {
        ok: false,
        error: `Lớp '${classCode}' thuộc cơ sở khác (${centreCode || centreName || centreId}), không khớp cấu hình cơ sở được phép.`,
      };
    }
    return { ok: true };
  }

  if (expectedCenterCode) {
    if (!centreCode && !centreName && !centreId) {
      return {
        ok: false,
        error: `Lớp '${classCode}' thiếu thông tin cơ sở (centre) để đối chiếu với '${expectedCenterCode}'.`,
      };
    }
    const codeMatch = centreCode === expectedCenterCode;
    const nameMatch =
      centreName === expectedCenterCode ||
      centreName.includes(expectedCenterCode) ||
      centreCode.includes(expectedCenterCode);
    if (!codeMatch && !nameMatch) {
      return {
        ok: false,
        error: `Lớp '${classCode}' thuộc cơ sở '${centreCode || centreName || centreId}', không khớp cơ sở '${expectedCenterCode}'.`,
      };
    }
  }

  return { ok: true };
}

async function searchExactClassAcrossAllPages(params: {
  client: LmsRosterClientAdapter;
  role: LmsAuthRole;
  targetClassCode: string;
  searchText: string;
  noPlaywrightBootstrap: boolean;
  maxPages: number;
  itemsPerPage: number;
}): Promise<
  | {
      ok: true;
      matchesById: Map<string, any>;
      pagesScanned: number;
    }
  | {
      ok: false;
      code: "DUPLICATE_CLASS_ID" | "PAGINATION_ERROR" | "PAGINATION_INCOMPLETE";
      error: string;
      duplicateClassIds?: string[];
    }
> {
  const {
    client,
    role,
    targetClassCode,
    searchText,
    noPlaywrightBootstrap,
    maxPages,
    itemsPerPage,
  } = params;

  const matchesById = new Map<string, any>();
  const seenClassIds = new Set<string>();
  let observedTotal: number | null = null;
  let pagesScanned = 0;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    let res: { data: any[]; total: number | null; errors?: any[] };
    try {
      res = await client.listClasses(
        role,
        {
          filter_textSearch: searchText,
          pageIndex,
          itemsPerPage,
        },
        { noPlaywrightBootstrap }
      );
    } catch (err) {
      return {
        ok: false,
        code: "PAGINATION_ERROR",
        error: `Lỗi kết nối LMS khi tìm lớp '${targetClassCode}' tại trang ${pageIndex + 1}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }

    if (Array.isArray(res.errors) && res.errors.length > 0) {
      return {
        ok: false,
        code: "PAGINATION_ERROR",
        error: `LMS GraphQL trả lỗi khi tìm lớp '${targetClassCode}' tại trang ${pageIndex + 1}: ${String(
          res.errors[0]?.message || "GraphQL error"
        )}`,
      };
    }

    if (!Array.isArray(res.data)) {
      return {
        ok: false,
        code: "PAGINATION_ERROR",
        error: `Phản hồi danh sách lớp LMS không hợp lệ khi tìm '${targetClassCode}' tại trang ${pageIndex + 1}.`,
      };
    }

    if (
      res.total !== null &&
      res.total !== undefined &&
      (typeof res.total !== "number" || !Number.isFinite(res.total) || res.total < 0)
    ) {
      return {
        ok: false,
        code: "PAGINATION_ERROR",
        error: `Giá trị total phân trang LMS không hợp lệ khi tìm '${targetClassCode}' tại trang ${pageIndex + 1}.`,
      };
    }

    if (typeof res.total === "number") {
      observedTotal = observedTotal === null ? res.total : Math.max(observedTotal, res.total);
    }

    pagesScanned += 1;
    const pageItems = res.data;
    let newUniqueCountOnPage = 0;
    let repeatedIdsOnPage = 0;

    for (const item of pageItems) {
      const itemId = String(item?.id || "").trim();
      if (!itemId) {
        return {
          ok: false,
          code: "PAGINATION_INCOMPLETE",
          error: `Bản ghi lớp LMS thiếu mã định danh (id) khi tìm '${targetClassCode}' tại trang ${pageIndex + 1} — dừng an toàn để tránh bỏ sót lớp trùng.`,
        };
      }

      if (seenClassIds.has(itemId)) {
        repeatedIdsOnPage += 1;
      } else {
        seenClassIds.add(itemId);
        newUniqueCountOnPage += 1;
      }

      const itemName = String(item?.name || item?.code || "")
        .normalize("NFKC")
        .trim()
        .toUpperCase();
      // Exact match preserving `-HB` suffix — NEVER collapse `-HB` to base class!
      if (itemName === targetClassCode) {
        if (!matchesById.has(itemId)) {
          matchesById.set(itemId, item);
        }
      }
    }

    if (matchesById.size >= 2) {
      const duplicateClassIds = Array.from(matchesById.keys());
      return {
        ok: false,
        code: "DUPLICATE_CLASS_ID",
        duplicateClassIds,
        error: `Phát hiện mã lớp '${targetClassCode}' trùng tới ${duplicateClassIds.length} LMS classId khác nhau (${duplicateClassIds.join(", ")}). Đã dừng an toàn để tránh lấy nhầm lớp.`,
      };
    }

    if (pageItems.length > 0 && newUniqueCountOnPage === 0) {
      return {
        ok: false,
        code: "PAGINATION_INCOMPLETE",
        error: `Phân trang LMS cho lớp '${targetClassCode}' bị lặp trang tại trang ${pageIndex + 1} (0 mã lớp mới, ${repeatedIdsOnPage} bản ghi trùng lặp, duy nhất ${seenClassIds.size}/${observedTotal ?? "?"}).`,
      };
    }

    if (repeatedIdsOnPage > 0 && observedTotal !== null && seenClassIds.size < observedTotal) {
      return {
        ok: false,
        code: "PAGINATION_INCOMPLETE",
        error: `Phân trang LMS cho lớp '${targetClassCode}' có bản ghi trùng lặp (${repeatedIdsOnPage}) tại trang ${pageIndex + 1} khi chưa đủ tổng số lớp duy nhất (${seenClassIds.size}/${observedTotal}).`,
      };
    }

    if (pageItems.length === 0) {
      if (observedTotal !== null && seenClassIds.size < observedTotal) {
        return {
          ok: false,
          code: "PAGINATION_INCOMPLETE",
          error: `Phân trang LMS cho lớp '${targetClassCode}' bị thiếu dữ liệu (${seenClassIds.size}/${observedTotal} lớp duy nhất).`,
        };
      }
      break;
    }

    if (observedTotal !== null && seenClassIds.size >= observedTotal) {
      break;
    }

    if (observedTotal === null && pageItems.length < itemsPerPage) {
      break;
    }

    if (pageIndex === maxPages - 1) {
      const stillMore =
        (observedTotal !== null && seenClassIds.size < observedTotal) ||
        (observedTotal === null && pageItems.length >= itemsPerPage);
      if (stillMore) {
        return {
          ok: false,
          code: "PAGINATION_INCOMPLETE",
          error: `Kết quả tìm lớp '${targetClassCode}' vượt quá giới hạn ${maxPages} trang (${seenClassIds.size}/${observedTotal ?? "?"} lớp duy nhất), không thể đảm bảo không trùng ID.`,
        };
      }
    }
  }

  return { ok: true, matchesById, pagesScanned };
}

/**
 * Fetches verified active LMS students for 1..30 MindX class codes using strictly paginated
 * `listClasses` (NEVER page-0-only `findClassByCode`) and `getClassById` with `noPlaywrightBootstrap: true`.
 */
export async function fetchLmsActiveStudentsForGoogleForm(
  params: FetchLmsRosterParams
): Promise<FetchLmsRosterResult> {
  const normCodes = normalizeGoogleFormClassCodes(params.classCodes);
  if (!normCodes.ok) {
    return {
      ok: false,
      code: "INVALID_CLASS_CODES",
      error: normCodes.error,
    };
  }

  const role: LmsAuthRole = params.role ?? "TEACHER";
  if (role !== "ADMIN" && role !== "TEACHER") {
    return {
      ok: false,
      code: "INVALID_ROLE",
      error: `Vai trò LMS không hợp lệ: '${String(role)}' (chỉ chấp nhận ADMIN hoặc TEACHER).`,
    };
  }

  const noPlaywrightBootstrap = params.httpOnlyNoPlaywright !== false;
  const client: LmsRosterClientAdapter = params.lmsClientOverride ?? lmsHttpClient;

  // Seamless pure-HTTP Direct Auth bootstrap when opted in (NEVER launches Playwright!).
  if (params.allowDirectAuthBootstrap === true && client === lmsHttpClient) {
    try {
      await lmsHttpClient.getValidTokenRecord(role, {
        noPlaywrightBootstrap: true,
        allowDirectAuth: true,
      });
    } catch (authErr) {
      return {
        ok: false,
        code: "PAGINATION_ERROR",
        error: `Không thể xác thực phiên LMS (${role}) để lấy danh sách học viên: ${sanitizeErrorMessage(authErr)}`,
      };
    }
  }
  const maxPages =
    typeof params.maxPages === "number" && Number.isInteger(params.maxPages) && params.maxPages >= 1
      ? Math.min(20, params.maxPages)
      : DEFAULT_GOOGLE_FORM_LMS_MAX_PAGES;
  const itemsPerPage =
    typeof params.itemsPerPage === "number" &&
    Number.isInteger(params.itemsPerPage) &&
    params.itemsPerPage >= 1
      ? Math.min(100, params.itemsPerPage)
      : DEFAULT_GOOGLE_FORM_LMS_PAGE_SIZE;

  const expectedCenterCode = String(params.centerCode || "")
    .normalize("NFKC")
    .trim()
    .toUpperCase();
  const explicitCentreIds = Array.isArray(params.centreIds)
    ? Array.from(new Set(params.centreIds.map((id) => String(id || "").trim()).filter(Boolean)))
    : [];
  const expectedCentreIds =
    explicitCentreIds.length > 0
      ? explicitCentreIds
      : expectedCenterCode
        ? parseCentreIdsList(undefined, expectedCenterCode)
        : [];

  const allStudents: GoogleFormRosterStudent[] = [];
  const classSummaries: GoogleFormFetchedClassSummary[] = [];

  for (const classCode of normCodes.classCodes) {
    let searchRes = await searchExactClassAcrossAllPages({
      client,
      role,
      targetClassCode: classCode,
      searchText: classCode,
      noPlaywrightBootstrap,
      maxPages,
      itemsPerPage,
    });

    if (!searchRes.ok) {
      return {
        ok: false,
        code: searchRes.code,
        error: searchRes.error,
        failedClassCode: classCode,
        duplicateClassIds: searchRes.duplicateClassIds,
      };
    }

    let totalPagesScanned = searchRes.pagesScanned;

    // If `-HB` search returned 0 exact matches (e.g. LMS search tokenizer skips `-HB`),
    // retry search with base prefix while STILL matching exact `classCode` (including `-HB`) across ALL pages!
    if (searchRes.matchesById.size === 0 && classCode.endsWith("-HB")) {
      const baseQuery = classCode.replace(/-HB$/i, "");
      if (baseQuery) {
        const retryRes = await searchExactClassAcrossAllPages({
          client,
          role,
          targetClassCode: classCode,
          searchText: baseQuery,
          noPlaywrightBootstrap,
          maxPages,
          itemsPerPage,
        });
        if (!retryRes.ok) {
          return {
            ok: false,
            code: retryRes.code,
            error: retryRes.error,
            failedClassCode: classCode,
            duplicateClassIds: retryRes.duplicateClassIds,
          };
        }
        totalPagesScanned += retryRes.pagesScanned;
        searchRes = retryRes;
      }
    }

    if (searchRes.matchesById.size === 0) {
      return {
        ok: false,
        code: "CLASS_NOT_FOUND",
        failedClassCode: classCode,
        error: `Không tìm thấy lớp '${classCode}' (khớp chính xác) trên LMS với vai trò ${role}.`,
      };
    }

    const [[lmsClassId, listItem]] = Array.from(searchRes.matchesById.entries());

    // Pre-check centre on list item if centre info is present
    if (listItem?.centre || listItem?.centreId) {
      const listCentreCheck = validateClassCentre({
        classCode,
        cls: listItem,
        expectedCentreIds,
        expectedCenterCode,
      });
      if (!listCentreCheck.ok) {
        return {
          ok: false,
          code: "WRONG_CENTRE",
          failedClassCode: classCode,
          error: listCentreCheck.error,
        };
      }
    }

    let detailRes: { clsPayload: any | null; error?: string };
    try {
      detailRes = await client.getClassById(role, lmsClassId, { noPlaywrightBootstrap });
    } catch (err) {
      return {
        ok: false,
        code: "CLASS_DETAIL_ERROR",
        failedClassCode: classCode,
        error: `Lỗi tải chi tiết lớp '${classCode}' (${lmsClassId}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }

    if (detailRes.error || !detailRes.clsPayload || typeof detailRes.clsPayload !== "object") {
      return {
        ok: false,
        code: "CLASS_DETAIL_ERROR",
        failedClassCode: classCode,
        error:
          detailRes.error ||
          `Không đọc được chi tiết lớp '${classCode}' (${lmsClassId}) từ LMS.`,
      };
    }

    const cls = detailRes.clsPayload;
    const verifiedId = String(cls.id || "").trim();
    const verifiedName = String(cls.name || "")
      .normalize("NFKC")
      .trim()
      .toUpperCase();
    const verifiedStatus = String(cls.status || "").trim();
    const verifiedCourseId = String(cls.course?.id || "").trim();
    const verifiedCourseName = String(cls.course?.name || cls.course?.shortName || "").trim();

    if (!verifiedId || verifiedId !== lmsClassId) {
      return {
        ok: false,
        code: "CLASS_DETAIL_ERROR",
        failedClassCode: classCode,
        error: `ID chi tiết lớp LMS không khớp cho '${classCode}' (mong đợi ${lmsClassId}, nhận '${verifiedId}').`,
      };
    }

    if (!verifiedName || verifiedName !== classCode) {
      return {
        ok: false,
        code: "CLASS_DETAIL_ERROR",
        failedClassCode: classCode,
        error: `Tên chi tiết lớp LMS ('${verifiedName}') không khớp chính xác mã lớp yêu cầu '${classCode}'.`,
      };
    }

    if (!verifiedStatus) {
      return {
        ok: false,
        code: "CLASS_DETAIL_ERROR",
        failedClassCode: classCode,
        error: `Chi tiết lớp '${classCode}' thiếu trường trạng thái (status).`,
      };
    }

    if (!verifiedCourseId) {
      return {
        ok: false,
        code: "CLASS_DETAIL_ERROR",
        failedClassCode: classCode,
        error: `Chi tiết lớp '${classCode}' thiếu mã khóa học (course.id).`,
      };
    }

    const detailCentreCheck = validateClassCentre({
      classCode,
      cls,
      expectedCentreIds,
      expectedCenterCode,
    });
    if (!detailCentreCheck.ok) {
      return {
        ok: false,
        code: "WRONG_CENTRE",
        failedClassCode: classCode,
        error: detailCentreCheck.error,
      };
    }

    if (!Array.isArray(cls.students) || cls.students.length === 0) {
      return {
        ok: false,
        code: "EMPTY_ACTIVE_ROSTER",
        failedClassCode: classCode,
        error: `Lớp '${classCode}' không có danh sách học viên (students[]) trên LMS.`,
      };
    }

    const { centreId, centreCode } = extractCentreInfo(cls);
    const seenStudentInClass = new Map<string, string>();
    let activeCount = 0;
    let inactiveCount = 0;

    for (let idx = 0; idx < cls.students.length; idx++) {
      const entry = cls.students[idx];
      if (!entry || typeof entry !== "object") {
        return {
          ok: false,
          code: "INVALID_STUDENT_RECORD",
          failedClassCode: classCode,
          error: `Bản ghi học viên thứ ${idx + 1} của lớp '${classCode}' không hợp lệ.`,
        };
      }

      if (typeof entry.activeInClass !== "boolean") {
        return {
          ok: false,
          code: "MISSING_ACTIVE_IN_CLASS_FLAG",
          failedClassCode: classCode,
          error: `Bản ghi học viên thứ ${idx + 1} của lớp '${classCode}' thiếu cờ activeInClass dạng boolean — dừng an toàn để không nộp nhầm học viên đã nghỉ.`,
        };
      }

      if (entry.activeInClass !== true) {
        inactiveCount += 1;
        continue;
      }

      const studentId = String(entry.student?.id || "").trim();
      const fullName = String(entry.student?.fullName || "")
        .normalize("NFC")
        .trim()
        .replace(/\s+/g, " ");

      if (!studentId || !fullName) {
        return {
          ok: false,
          code: "INVALID_STUDENT_RECORD",
          failedClassCode: classCode,
          error: `Học viên đang học (activeInClass=true) tại dòng ${idx + 1} của lớp '${classCode}' thiếu student.id hoặc fullName.`,
        };
      }

      const prevName = seenStudentInClass.get(studentId);
      if (prevName !== undefined) {
        if (
          normalizeVietnameseNamePreserveTones(prevName) !==
          normalizeVietnameseNamePreserveTones(fullName)
        ) {
          return {
            ok: false,
            code: "INVALID_STUDENT_RECORD",
            failedClassCode: classCode,
            error: `LMS trả về cùng student.id '${studentId}' với 2 tên khác nhau trong lớp '${classCode}'.`,
          };
        }
        continue;
      }

      seenStudentInClass.set(studentId, fullName);
      activeCount += 1;

      allStudents.push({
        lmsStudentId: studentId,
        studentName: fullName,
        actualClassId: verifiedId,
        actualClassCode: classCode,
        obligationClassId: verifiedId,
        courseId: verifiedCourseId,
        courseName: verifiedCourseName || undefined,
        centreId: centreId || undefined,
        centreCode: centreCode || undefined,
        activeInClass: true,
        isMakeupClass: classCode.endsWith("-HB"),
      });
    }

    if (activeCount === 0) {
      return {
        ok: false,
        code: "EMPTY_ACTIVE_ROSTER",
        failedClassCode: classCode,
        error: `Lớp '${classCode}' có ${cls.students.length} học viên nhưng 0 học viên đang học (activeInClass === true).`,
      };
    }

    if (allStudents.length > MAX_GOOGLE_FORM_STUDENTS_PER_BATCH) {
      return {
        ok: false,
        code: "BATCH_LIMIT_EXCEEDED",
        failedClassCode: classCode,
        error: `Tổng số học viên đang học sau khi gộp các lớp vượt quá giới hạn tối đa ${MAX_GOOGLE_FORM_STUDENTS_PER_BATCH} học viên/lô (đã đạt ${allStudents.length}).`,
      };
    }

    classSummaries.push({
      classCode,
      lmsClassId: verifiedId,
      status: verifiedStatus,
      courseId: verifiedCourseId,
      courseName: verifiedCourseName,
      centreId: centreId || undefined,
      centreCode: centreCode || undefined,
      totalStudentsInLms: cls.students.length,
      activeStudentsCount: activeCount,
      inactiveStudentsFilteredOut: inactiveCount,
      pagesScanned: totalPagesScanned,
      isMakeupClass: classCode.endsWith("-HB"),
    });
  }

  return {
    ok: true,
    role,
    students: allStudents,
    classSummaries,
  };
}

// ============================================================================
// OBLIGATION RESOLUTIONS & ROSTER CONFLICT DETECTION
// ============================================================================

export type GoogleFormRosterConflictKind = GoogleFormConflictKind | "UNVERIFIED_IDENTITY";

export interface GoogleFormRosterConflict extends Omit<GoogleFormOverlapConflict, "kind"> {
  kind: GoogleFormRosterConflictKind;
  rowIndices?: number[];
}

export function normalizeObligationResolutionKind(
  rawKind: unknown
): GoogleFormObligationResolutionKind | null {
  if (typeof rawKind !== "string") return null;
  const upper = rawKind.trim().toUpperCase();
  if (upper === "INDEPENDENT_COURSES" || upper === "INDEPENDENT_SUBJECTS") {
    return "INDEPENDENT_COURSES";
  }
  if (upper === "SHARED_MAKEUP_OBLIGATION" || upper === "SAME_OBLIGATION") {
    return "SHARED_MAKEUP_OBLIGATION";
  }
  return null;
}

export function normalizeGoogleFormObligationResolutions(
  rawResolutions: unknown
):
  | { ok: true; resolutions: GoogleFormObligationResolution[] }
  | { ok: false; error: string } {
  if (rawResolutions === undefined || rawResolutions === null) {
    return { ok: true, resolutions: [] };
  }
  if (!Array.isArray(rawResolutions)) {
    return {
      ok: false,
      error: "obligationResolutions phải là một mảng hợp lệ.",
    };
  }

  const out: GoogleFormObligationResolution[] = [];
  const seenStudent = new Set<string>();

  for (let i = 0; i < rawResolutions.length; i++) {
    const item = rawResolutions[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return {
        ok: false,
        error: `Mục obligationResolutions[${i}] không phải object hợp lệ.`,
      };
    }
    const obj = item as Record<string, unknown>;
    const lmsStudentId = String(obj.lmsStudentId || "").trim();
    if (!lmsStudentId) {
      return {
        ok: false,
        error: `Mục obligationResolutions[${i}] thiếu lmsStudentId.`,
      };
    }
    const kind = normalizeObligationResolutionKind(obj.resolutionKind);
    if (!kind) {
      return {
        ok: false,
        error: `Mục obligationResolutions[${i}] có resolutionKind không hợp lệ: '${String(
          obj.resolutionKind
        )}'.`,
      };
    }
    if (!Array.isArray(obj.actualClassIds)) {
      return {
        ok: false,
        error: `Mục obligationResolutions[${i}] thiếu mảng actualClassIds.`,
      };
    }
    const actualClassIds = Array.from(
      new Set(
        obj.actualClassIds
          .map((id) => String(id || "").trim())
          .filter(Boolean)
      )
    );
    if (actualClassIds.length < 2) {
      return {
        ok: false,
        error: `Mục obligationResolutions[${i}] cần ít nhất 2 actualClassIds để xác nhận tách/gộp nghĩa vụ.`,
      };
    }

    const obligationClassId =
      typeof obj.obligationClassId === "string" && obj.obligationClassId.trim()
        ? obj.obligationClassId.trim()
        : undefined;
    if (kind === "SHARED_MAKEUP_OBLIGATION") {
      if (!obligationClassId) {
        return {
          ok: false,
          error: `Xác nhận gộp nghĩa vụ (SHARED_MAKEUP_OBLIGATION) cho '${lmsStudentId}' bắt buộc chỉ định rõ obligationClassId của lớp chính.`,
        };
      }
      if (!actualClassIds.includes(obligationClassId)) {
        return {
          ok: false,
          error: `obligationClassId ('${obligationClassId}') của '${lmsStudentId}' phải thuộc danh sách actualClassIds đã xác nhận.`,
        };
      }
    }

    if (seenStudent.has(lmsStudentId)) {
      return {
        ok: false,
        error: `Trùng lặp obligationResolution cho cùng học viên '${lmsStudentId}'.`,
      };
    }
    seenStudent.add(lmsStudentId);

    out.push({
      lmsStudentId,
      resolutionKind: kind,
      ...(kind === "SHARED_MAKEUP_OBLIGATION" ? { obligationClassId } : {}),
      actualClassIds,
      ...(typeof obj.note === "string" && obj.note.trim()
        ? { note: obj.note.trim().slice(0, 500) }
        : {}),
    });
  }

  return { ok: true, resolutions: out };
}

export interface DetectRosterConflictsParams {
  students: Array<
    Partial<GoogleFormRosterStudent> & {
      studentName?: string;
      actualClassCode?: string;
      actualClassId?: string;
      lmsStudentId?: string;
      obligationClassId?: string;
    }
  >;
  formId: string;
  periodKey: string;
  executionMode?: GoogleFormExecutionMode;
  obligationResolutions?: GoogleFormObligationResolution[];
  /** Optional DB lookup override for isolated testing */
  findExistingLockedFn?: (params: {
    formId: string;
    periodKey: string;
    lmsStudentId: string;
    executionMode?: GoogleFormExecutionMode;
  }) => GoogleFormSubmissionRecord[];
  /** When true, skips SQLite & Zalo lock lookup (e.g., draft preview before periodKey is provided) */
  skipDbLookup?: boolean;
  /** Optional isolated dataDir override for reading Zalo lock files in tests */
  dataDirOverride?: string;
}

export interface DetectRosterConflictsResult {
  ok: boolean;
  code?: string;
  error?: string;
  studentsCount: number;
  hasBlockingConflicts: boolean;
  conflicts: GoogleFormRosterConflict[];
  resolvedStudents: GoogleFormRosterStudent[];
  blockedRowIndices: number[];
}

/**
 * Validates roster capacity (`<= 200`), verified LMS identities, tone-preserving homonyms,
 * cross-class same-student obligations (in-batch + SQLite including hidden history & `UNKNOWN`),
 * in-batch duplicate obligations, and already-locked SQLite submissions.
 */
export function detectGoogleFormRosterConflicts(
  params: DetectRosterConflictsParams
): DetectRosterConflictsResult {
  const rawStudents = Array.isArray(params.students) ? params.students : [];
  if (rawStudents.length > MAX_GOOGLE_FORM_STUDENTS_PER_BATCH) {
    return {
      ok: false,
      error: `Vượt quá giới hạn tối đa ${MAX_GOOGLE_FORM_STUDENTS_PER_BATCH} học viên mỗi lô (nhận ${rawStudents.length}).`,
      studentsCount: rawStudents.length,
      hasBlockingConflicts: true,
      conflicts: [],
      resolvedStudents: [],
      blockedRowIndices: [],
    };
  }

  const formId = String(params.formId || "").trim();
  let normalizedPeriodKey = String(params.periodKey || "")
    .trim()
    .toUpperCase();
  if (!params.skipDbLookup) {
    const pkCheck = validatePeriodKey(params.periodKey);
    if (!pkCheck.ok) {
      return {
        ok: false,
        error: pkCheck.error,
        studentsCount: rawStudents.length,
        hasBlockingConflicts: true,
        conflicts: [],
        resolvedStudents: [],
        blockedRowIndices: [],
      };
    }
    normalizedPeriodKey = pkCheck.periodKey;
  }

  const normRes = normalizeGoogleFormObligationResolutions(params.obligationResolutions);
  if (!normRes.ok) {
    return {
      ok: false,
      error: normRes.error,
      studentsCount: rawStudents.length,
      hasBlockingConflicts: true,
      conflicts: [],
      resolvedStudents: [],
      blockedRowIndices: [],
    };
  }
  const resolutionByStudent = new Map<string, GoogleFormObligationResolution>();
  for (const res of normRes.resolutions) {
    resolutionByStudent.set(res.lmsStudentId, res);
  }

  let zaloLocks = new Set<string>();
  if (!params.skipDbLookup && formId && normalizedPeriodKey) {
    try {
      zaloLocks = readZaloLocks(params.dataDirOverride);
    } catch {
      return {
        ok: false,
        code: "ZALO_LOCKS_UNREADABLE",
        error:
          "Không đọc được dữ liệu khóa đối chiếu từ lịch sử Zalo (tệp bị lỗi hoặc không hợp lệ). Đã dừng an toàn trước khi duyệt/nộp.",
        studentsCount: rawStudents.length,
        hasBlockingConflicts: true,
        conflicts: [],
        resolvedStudents: [],
        blockedRowIndices: [],
      };
    }
  }

  // Always check production locks against SQLite unless a specific executionMode is requested;
  // local_simulation / form_dry_run still inspect existing production locks so teachers see them early.
  const dbLookupMode: GoogleFormExecutionMode =
    params.executionMode === "production" ? "production" : "production";
  const findExistingLocked =
    params.findExistingLockedFn ??
    ((q) => googleFormRepo.findActiveOrLockedSubmissionsForStudent(q));

  const conflicts: GoogleFormRosterConflict[] = [];
  const blockedIndices = new Set<number>();

  // Normalize rows while tracking verified vs unverified rows
  const normalizedRows: GoogleFormRosterStudent[] = [];
  const verifiedIndices: number[] = [];

  for (let i = 0; i < rawStudents.length; i++) {
    const raw = rawStudents[i] ?? {};
    const lmsStudentId = String(raw.lmsStudentId || "").trim();
    const actualClassId = String(raw.actualClassId || "").trim();
    const actualClassCode = String(raw.actualClassCode || "")
      .normalize("NFKC")
      .trim()
      .toUpperCase();
    const studentName = String(raw.studentName || "")
      .normalize("NFC")
      .trim()
      .replace(/\s+/g, " ");
    const obligationClassId = String(raw.obligationClassId || actualClassId).trim();
    const activeInClass = raw.activeInClass !== false;

    const cleanRow: GoogleFormRosterStudent = {
      lmsStudentId,
      studentName,
      actualClassId,
      actualClassCode,
      obligationClassId: obligationClassId || actualClassId,
      courseId: raw.courseId ? String(raw.courseId).trim() : undefined,
      courseName: raw.courseName ? String(raw.courseName).trim() : undefined,
      centreId: raw.centreId ? String(raw.centreId).trim() : undefined,
      centreCode: raw.centreCode
        ? String(raw.centreCode).trim().toUpperCase()
        : undefined,
      campusValue: raw.campusValue ? String(raw.campusValue).trim() : undefined,
      activeInClass,
      isMakeupClass: raw.isMakeupClass ?? actualClassCode.endsWith("-HB"),
      customAnswers:
        raw.customAnswers && typeof raw.customAnswers === "object" && !Array.isArray(raw.customAnswers)
          ? { ...raw.customAnswers }
          : undefined,
      lockedStatus: null,
      lockedSubmissionUuid: null,
      lockedBatchId: null,
      hasSameNameCollision: false,
      hasCrossClassOverlap: false,
    };

    normalizedRows.push(cleanRow);

    const missingFields: string[] = [];
    if (!lmsStudentId) missingFields.push("lmsStudentId");
    if (!actualClassId) missingFields.push("actualClassId");
    if (!actualClassCode) missingFields.push("actualClassCode");
    if (!studentName) missingFields.push("studentName");

    if (missingFields.length > 0 || !activeInClass) {
      blockedIndices.add(i);
      conflicts.push({
        conflictKey: `unverified:${i}:${actualClassCode || "UNKNOWN"}:${lmsStudentId || "NO_ID"}`,
        kind: "UNVERIFIED_IDENTITY",
        severity: "BLOCKING",
        lmsStudentId: lmsStudentId || undefined,
        studentName: studentName || `(Dòng ${i + 1})`,
        formId,
        periodKey: normalizedPeriodKey,
        classes: actualClassCode
          ? [
              {
                actualClassId,
                actualClassCode,
                obligationClassId: obligationClassId || actualClassId,
                source: "CURRENT_BATCH",
              },
            ]
          : [],
        resolved: false,
        rowIndices: [i],
        message: !activeInClass
          ? `Dòng ${i + 1} (${studentName || "chưa rõ tên"}) có trạng thái nghỉ học (activeInClass=false) — không được phép nộp Form.`
          : `Dòng ${i + 1} (${studentName || "chưa rõ tên"}) thiếu định danh LMS đã xác minh (${missingFields.join(", ")}). Vui lòng lấy lại từ LMS trước khi duyệt.`,
      });
    } else {
      verifiedIndices.push(i);
    }
  }

  // 1. Homonym detection: >= 2 rows in same classCode (or same actualClassId) with DIFFERENT lmsStudentIds
  //    but identical tone-preserving studentName (`normalizeVietnameseNamePreserveTones`).
  const homonymGroups = new Map<string, number[]>();
  for (const idx of verifiedIndices) {
    const row = normalizedRows[idx];
    const toneName = normalizeVietnameseNamePreserveTones(row.studentName);
    if (!toneName) continue;
    const key = `${row.actualClassCode}::${toneName}`;
    const list = homonymGroups.get(key) ?? [];
    list.push(idx);
    homonymGroups.set(key, list);
  }

  for (const [groupKey, indices] of homonymGroups.entries()) {
    const distinctIds = Array.from(
      new Set(indices.map((idx) => normalizedRows[idx].lmsStudentId))
    );
    if (distinctIds.length < 2) continue;

    for (const idx of indices) {
      blockedIndices.add(idx);
      normalizedRows[idx].hasSameNameCollision = true;
    }

    const firstRow = normalizedRows[indices[0]];
    conflicts.push({
      conflictKey: `homonym:${formId}:${normalizedPeriodKey}:${groupKey}`,
      kind: "SAME_NAME_DIFFERENT_STUDENT",
      severity: "BLOCKING",
      lmsStudentIds: distinctIds,
      studentName: firstRow.studentName,
      formId,
      periodKey: normalizedPeriodKey,
      classes: indices.map((idx) => ({
        actualClassId: normalizedRows[idx].actualClassId,
        actualClassCode: normalizedRows[idx].actualClassCode,
        obligationClassId: normalizedRows[idx].obligationClassId,
        source: "CURRENT_BATCH" as const,
      })),
      resolved: false,
      rowIndices: indices,
      message: `Lớp ${firstRow.actualClassCode} có ${distinctIds.length} học viên khác mã LMS trùng tên có dấu '${firstRow.studentName}' — tạm khóa cả ${indices.length} dòng để giáo viên xử lý thủ công (không tự thêm thông tin cá nhân vào Form).`,
    });
  }

  // 2. Group verified rows by lmsStudentId and query existing SQLite locked rows (INCLUDING hidden & UNKNOWN)
  const indicesByStudent = new Map<string, number[]>();
  for (const idx of verifiedIndices) {
    const sid = normalizedRows[idx].lmsStudentId;
    const list = indicesByStudent.get(sid) ?? [];
    list.push(idx);
    indicesByStudent.set(sid, list);
  }

  const existingLockedByStudent = new Map<string, GoogleFormSubmissionRecord[]>();
  for (const sid of indicesByStudent.keys()) {
    if (!params.skipDbLookup && formId && normalizedPeriodKey) {
      const existingRows = findExistingLocked({
        formId,
        periodKey: normalizedPeriodKey,
        lmsStudentId: sid,
        executionMode: dbLookupMode,
      });
      existingLockedByStudent.set(sid, Array.isArray(existingRows) ? existingRows : []);
    } else {
      existingLockedByStudent.set(sid, []);
    }
  }

  // 3. Cross-class same-student detection (within batch AND against SQLite including hidden/UNKNOWN)
  for (const [lmsStudentId, rowIndices] of indicesByStudent.entries()) {
    const existingRows = existingLockedByStudent.get(lmsStudentId) ?? [];
    const distinctActualClassIds = new Set<string>();
    for (const idx of rowIndices) {
      distinctActualClassIds.add(normalizedRows[idx].actualClassId);
    }
    for (const ex of existingRows) {
      if (ex.actualClassId) distinctActualClassIds.add(ex.actualClassId);
    }

    if (distinctActualClassIds.size < 2) {
      const explicitRes = resolutionByStudent.get(lmsStudentId);
      if (
        explicitRes &&
        explicitRes.resolutionKind === "SHARED_MAKEUP_OBLIGATION" &&
        explicitRes.obligationClassId
      ) {
        for (const idx of rowIndices) {
          if (explicitRes.actualClassIds.includes(normalizedRows[idx].actualClassId)) {
            normalizedRows[idx].obligationClassId = explicitRes.obligationClassId;
          }
        }
      }
      continue;
    }

    for (const idx of rowIndices) {
      normalizedRows[idx].hasCrossClassOverlap = true;
    }

    const resolution = resolutionByStudent.get(lmsStudentId);
    const resolutionCoversAll =
      resolution !== undefined &&
      Array.from(distinctActualClassIds).every((cid) =>
        resolution.actualClassIds.includes(cid)
      );

    const classRefs: GoogleFormOverlapClassRef[] = [
      ...existingRows.map((e) => ({
        actualClassId: e.actualClassId,
        actualClassCode: e.actualClassCode,
        obligationClassId: e.obligationClassId,
        source: "EXISTING_SUBMISSION" as const,
        submissionUuid: e.submissionUuid,
        batchId: e.batchId,
        status: e.status,
        hiddenAt: e.hiddenAt,
      })),
      ...rowIndices.map((idx) => ({
        actualClassId: normalizedRows[idx].actualClassId,
        actualClassCode: normalizedRows[idx].actualClassCode,
        obligationClassId: normalizedRows[idx].obligationClassId,
        source: "CURRENT_BATCH" as const,
      })),
    ];

    const studentName = normalizedRows[rowIndices[0]].studentName;

    if (resolution && resolutionCoversAll) {
      if (resolution.resolutionKind === "INDEPENDENT_COURSES") {
        for (const idx of rowIndices) {
          normalizedRows[idx].obligationClassId = normalizedRows[idx].actualClassId;
        }
        conflicts.push({
          conflictKey: `cross:${formId}:${normalizedPeriodKey}:${lmsStudentId}`,
          kind: "SAME_STUDENT_MULTI_CLASS",
          severity: "WARNING",
          lmsStudentId,
          studentName,
          formId,
          periodKey: normalizedPeriodKey,
          classes: classRefs,
          resolved: true,
          resolutionKind: "INDEPENDENT_COURSES",
          rowIndices,
          message: `Đã xác nhận học viên '${studentName}' học 2 môn độc lập — mỗi lớp giữ obligationClassId riêng.`,
        });
        continue;
      }

      if (resolution.resolutionKind === "SHARED_MAKEUP_OBLIGATION") {
        const sharedOblId = String(resolution.obligationClassId || "").trim();
        const hasExistingLockedInGroup = existingRows.some(
          (e) =>
            (e.status === "PENDING" ||
              e.status === "SUBMITTING" ||
              e.status === "SUCCESS" ||
              e.status === "UNKNOWN") &&
            (e.obligationClassId === sharedOblId ||
              resolution.actualClassIds.includes(e.actualClassId))
        );

        if (sharedOblId && distinctActualClassIds.has(sharedOblId)) {
          for (const idx of rowIndices) {
            normalizedRows[idx].obligationClassId = sharedOblId;
          }

          if (!hasExistingLockedInGroup) {
            conflicts.push({
              conflictKey: `cross:${formId}:${normalizedPeriodKey}:${lmsStudentId}`,
              kind: "SAME_STUDENT_MULTI_CLASS",
              severity: "WARNING",
              lmsStudentId,
              studentName,
              formId,
              periodKey: normalizedPeriodKey,
              classes: classRefs.map((ref) =>
                ref.source === "CURRENT_BATCH"
                  ? { ...ref, obligationClassId: sharedOblId }
                  : ref
              ),
              resolved: true,
              resolutionKind: "SHARED_MAKEUP_OBLIGATION",
              resolvedObligationClassId: sharedOblId,
              rowIndices,
              message: `Đã xác nhận cùng 1 nghĩa vụ học bù (lớp chính ID ${sharedOblId}) cho '${studentName}'.`,
            });
            continue;
          }
        }
      }
    }

    // Unresolved or blocked cross-class conflict -> lock ALL related rows!
    for (const idx of rowIndices) {
      blockedIndices.add(idx);
    }

    const blockedReason =
      resolution && resolutionCoversAll && resolution.resolutionKind === "SHARED_MAKEUP_OBLIGATION"
        ? `Nghĩa vụ học bù gộp của học viên '${studentName}' đã có bản ghi khóa PENDING/SUBMITTING/SUCCESS/UNKNOWN ở lớp liên quan trong kỳ '${normalizedPeriodKey}'.`
        : `Học viên '${studentName}' xuất hiện ở ${distinctActualClassIds.size} lớp khác nhau trong cùng kỳ '${normalizedPeriodKey}'. Bắt buộc giáo viên xác nhận rõ là 2 môn độc lập hay cùng 1 nghĩa vụ (chọn rõ lớp chính) trước khi duyệt.`;

    conflicts.push({
      conflictKey: `cross:${formId}:${normalizedPeriodKey}:${lmsStudentId}`,
      kind: "SAME_STUDENT_MULTI_CLASS",
      severity: "BLOCKING",
      lmsStudentId,
      studentName,
      formId,
      periodKey: normalizedPeriodKey,
      classes: classRefs,
      resolved: false,
      rowIndices,
      message: blockedReason,
    });
  }

  // 4. Duplicate `(obligationClassId, lmsStudentId)` inside current batch (after applying resolutions)
  const obligationMap = new Map<string, number[]>();
  for (const idx of verifiedIndices) {
    const row = normalizedRows[idx];
    const key = `${row.obligationClassId}::${row.lmsStudentId}`;
    const list = obligationMap.get(key) ?? [];
    list.push(idx);
    obligationMap.set(key, list);
  }

  for (const [oblKey, indices] of obligationMap.entries()) {
    if (indices.length < 2) continue;
    for (const idx of indices) {
      blockedIndices.add(idx);
    }
    const firstRow = normalizedRows[indices[0]];
    conflicts.push({
      conflictKey: `dup:${formId}:${normalizedPeriodKey}:${oblKey}`,
      kind: "DUPLICATE_OBLIGATION_IN_BATCH",
      severity: "BLOCKING",
      lmsStudentId: firstRow.lmsStudentId,
      studentName: firstRow.studentName,
      formId,
      periodKey: normalizedPeriodKey,
      classes: indices.map((idx) => ({
        actualClassId: normalizedRows[idx].actualClassId,
        actualClassCode: normalizedRows[idx].actualClassCode,
        obligationClassId: normalizedRows[idx].obligationClassId,
        source: "CURRENT_BATCH" as const,
      })),
      resolved: false,
      rowIndices: indices,
      message: `Học viên '${firstRow.studentName}' bị trùng cùng nghĩa vụ (obligationClassId=${firstRow.obligationClassId}) tới ${indices.length} dòng trong lô. Vui lòng giữ duy nhất 1 dòng cần nộp.`,
    });
  }

  // 5. Already-locked SQLite submissions (`PENDING` | `SUBMITTING` | `SUCCESS` | `UNKNOWN`, INCLUDING hidden rows!)
  //    AND shared Zalo-lock protection across BOTH Quick and Advanced modes
  for (const idx of verifiedIndices) {
    const row = normalizedRows[idx];
    const existingRows = existingLockedByStudent.get(row.lmsStudentId) ?? [];
    const matchingLocked = existingRows.find(
      (ex) =>
        (ex.status === "PENDING" ||
          ex.status === "SUBMITTING" ||
          ex.status === "SUCCESS" ||
          ex.status === "UNKNOWN") &&
        (ex.obligationClassId === row.obligationClassId ||
          ex.obligationClassId === row.actualClassId ||
          ex.actualClassId === row.obligationClassId ||
          ex.actualClassId === row.actualClassId)
    );
    if (matchingLocked) {
      blockedIndices.add(idx);
      row.lockedStatus = matchingLocked.status;
      row.lockedSubmissionUuid = matchingLocked.submissionUuid;
      row.lockedBatchId = matchingLocked.batchId;

      conflicts.push({
        conflictKey: `locked:${dbLookupMode}:${formId}:${normalizedPeriodKey}:${row.obligationClassId}:${row.lmsStudentId}:${idx}`,
        kind: "ALREADY_LOCKED_SUBMISSION",
        severity: "BLOCKING",
        lmsStudentId: row.lmsStudentId,
        studentName: row.studentName,
        formId,
        periodKey: normalizedPeriodKey,
        classes: [
          {
            actualClassId: matchingLocked.actualClassId,
            actualClassCode: matchingLocked.actualClassCode,
            obligationClassId: matchingLocked.obligationClassId,
            source: "EXISTING_SUBMISSION",
            submissionUuid: matchingLocked.submissionUuid,
            batchId: matchingLocked.batchId,
            status: matchingLocked.status,
            hiddenAt: matchingLocked.hiddenAt,
          },
          {
            actualClassId: row.actualClassId,
            actualClassCode: row.actualClassCode,
            obligationClassId: row.obligationClassId,
            source: "CURRENT_BATCH",
          },
        ],
        resolved: false,
        rowIndices: [idx],
        message: `Học viên '${row.studentName}' đã bị khóa nộp trùng (${matchingLocked.status}${
          matchingLocked.hiddenAt ? ", đã ẩn lịch sử" : ""
        }) cho lớp ${matchingLocked.actualClassCode} trong kỳ '${normalizedPeriodKey}'.`,
      });
      continue;
    }

    if (
      zaloLocks.size > 0 &&
      formId &&
      normalizedPeriodKey &&
      zaloLocks.has(
        zaloLockKey(formId, normalizedPeriodKey, row.actualClassCode, row.studentName)
      )
    ) {
      blockedIndices.add(idx);
      row.lockedStatus = "SUCCESS";
      row.lockedSubmissionUuid = null;
      row.lockedBatchId = "ZALO_IMPORT";

      conflicts.push({
        conflictKey: `zalo-locked:${formId}:${normalizedPeriodKey}:${row.actualClassCode}:${row.lmsStudentId}:${idx}`,
        kind: "ALREADY_LOCKED_SUBMISSION",
        severity: "BLOCKING",
        lmsStudentId: row.lmsStudentId,
        studentName: row.studentName,
        formId,
        periodKey: normalizedPeriodKey,
        classes: [
          {
            actualClassId: row.actualClassId,
            actualClassCode: row.actualClassCode,
            obligationClassId: row.obligationClassId,
            source: "EXISTING_SUBMISSION",
            batchId: "ZALO_IMPORT",
            status: "SUCCESS",
          },
          {
            actualClassId: row.actualClassId,
            actualClassCode: row.actualClassCode,
            obligationClassId: row.obligationClassId,
            source: "CURRENT_BATCH",
          },
        ],
        resolved: false,
        rowIndices: [idx],
        message: `Học viên '${row.studentName}' (lớp ${row.actualClassCode}) đã được khóa đối chiếu từ lịch sử Zalo trong kỳ '${normalizedPeriodKey}' — chặn nộp trùng.`,
      });
    }
  }

  const hasBlockingConflicts = conflicts.some(
    (c) => c.severity === "BLOCKING" && !c.resolved
  );

  return {
    ok: true,
    studentsCount: normalizedRows.length,
    hasBlockingConflicts,
    conflicts,
    resolvedStudents: normalizedRows,
    blockedRowIndices: Array.from(blockedIndices).sort((a, b) => a - b),
  };
}
