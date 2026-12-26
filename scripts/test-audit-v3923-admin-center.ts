/**
 * KIỂM THỬ TỰ ĐỘNG (`v3.9.23`) — ADMIN CENTER AUDIT FIXES (P2.1, P2.2, P2.3, P2.4 + LEAF 20-CAP FAIL-CLOSED)
 *
 * Chạy 100% cô lập trong `os.tmpdir()` — KHÔNG chạm `data/` thật hay gọi mạng MindX thật.
 * Xác minh nhất quán cả 3 đường đọc của Admin Center:
 *   1) Pure-Node HTTP API (`lmsHttpClient` / `fetchSingleLmsClassViaAdminApi` / `scanAdminCenterClasses`)
 *   2) Single-class Playwright `page.evaluate` (`fetchSingleLmsClassGqlInAdminSession` qua `vm` mock)
 *   3) Multi-class Playwright `page.evaluate` (`scanAdminCenterClasses` nhánh Playwright qua `vm` mock)
 *
 * Các kịch bản kiểm thử:
 * - [P2.1] Lần quét đầu lỗi `findAllStudentWorks` (không có `prevRecord`) -> `spckAudit.dataUnavailable === true`,
 *          `totalMissingUploads === 0`, ẩn khỏi `spckAuditIssuesCount`, redact secret; khi có `prevRecord` hợp lệ -> giữ số cũ + ghi `lastError`.
 * - [P2.2] Thiếu ID slot Buổi 14 trong `clsPayload.slots` (chỉ có slot 12 & 13) trên lớp 21 bài (trần cứng 20 của LMS) ->
 *          vẫn đọc đủ 21/21 qua fan-out theo `studentIds` trên cả 3 đường đọc; fail-closed nếu `studentIds` rỗng; fast-path 1 query nếu < 20.
 * - [P2.3] Truy vấn đầy đủ lỗi schema, tự lùi sang Minimal query trên cả 3 đường đọc -> đọc đủ 21/21,
 *          `spckAudit.mediaFieldsUnavailable === true`, `totalMissingMediaOrLinks === 0` (0 cảnh báo giả thiếu ảnh/link),
 *          vẫn kiểm tra đúng nộp bài & nhận xét GV.
 * - [P2.4] Tráo vị trí slot 13 & 14 trong mảng `clsPayload.slots` (cả 0-based lẫn 1-based `slot.index`) ->
 *          đếm đúng 0 cho B13 và 7 cho B14; bài mâu thuẫn (`classSessionId` B14, `classSessionNumber: 13`) chỉ thuộc đúng 1 buổi (B14).
 * - [CAP20-LEAF] 1 học viên có 20 bản ghi soft-deleted + 1 bài hoạt động trong 1 buổi -> fail-closed `[Truncated]` trên cả 3 đường đọc.
 * - [UI-SSR] Xác minh `AdminTabsContent` Tab 3 hiển thị `"Chưa đủ dữ liệu"` và `"Ảnh/link: Chưa đọc được"` sạch sẽ, không hiện `"Xem chi tiết đủ 100%"` giả.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3923-admin-"));
const configDir = path.join(tmpRoot, "config");
const tokenDir = path.join(tmpRoot, "tokens");
const roleDir = path.join(tmpRoot, "role-state");
fs.mkdirSync(configDir, { recursive: true });
fs.mkdirSync(tokenDir, { recursive: true });
fs.mkdirSync(roleDir, { recursive: true });

(process.env as Record<string, string | undefined>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = path.join(tmpRoot, "mindx_v3923_admin.db");
process.env.MINDX_CONFIG_DIR = configDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tmpRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(configDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = roleDir;
process.env.MINDX_LMS_TOKEN_DIR = tokenDir;
process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
process.env.MINDX_LMS_API_READ = "true";
process.env.ADMIN_CENTER_CODE = "205ALHP";
process.env.ADMIN_LMS_USERNAME = "admin.v3923@mindx.com.vn";
process.env.ADMIN_LMS_PASSWORD = "AdminDummySecret#3923";
process.env.LMS_USERNAME = "teacher.v3923@mindx.net.vn";
process.env.LMS_PASSWORD = "TeacherDummySecret#3923";
process.env.ADMIN_TEACHING_USERNAME = "teaching.v3923";
process.env.ADMIN_TEACHING_PASSWORD = "TeachingDummySecret#3923";
process.env.TEACHING_USERNAME = "teaching.v3923";
process.env.TEACHING_PASSWORD = "TeachingDummySecret#3923";

const HARD_WORKS_CAP = 20;

function makeJwt(email: string): string {
  const h = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
  const p = Buffer.from(
    JSON.stringify({ email, exp: Math.floor(Date.now() / 1000) + 7200, user_id: "uid_admin_3923" })
  ).toString("base64url");
  return `${h}.${p}.${crypto.randomBytes(8).toString("base64url")}`;
}

interface MockStudent {
  id: string;
  fullName: string;
}

interface MockWork {
  id: string;
  status: string;
  studentId: string;
  classSessionId: string;
  classSessionNumber: number;
  classId: string;
  isDeleted: boolean | "true" | "false";
  latestData: {
    title: string;
    comment: string;
    thumbnail?: string;
    imageUrl?: string[];
    attachmentUrls?: string[];
    videoUrls?: string[];
  };
}

function makeStudents(prefix: string, count: number): MockStudent[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `${prefix}_stu_${idx + 1}`,
    fullName: `Học Viên ${prefix} ${idx + 1}`,
  }));
}

function buildClassPayload(params: {
  lmsClassId: string;
  classCode: string;
  courseName?: string;
  status?: string;
  students: MockStudent[];
  occurredCount?: number;
  totalSlots?: number;
  oneBasedIndex?: boolean;
  omitSlot14?: boolean;
  blankSlot14Id?: boolean;
  swapSlots13And14?: boolean;
  emptyRosterAndAttendance?: boolean;
  s14CompleteEval?: boolean;
}) {
  const totalSlots = params.totalSlots ?? 14;
  const occurredCount = params.occurredCount ?? 14;
  const basePast = Date.now() - 14 * 7 * 86_400_000 - 3 * 86_400_000;
  const slots: any[] = [];

  for (let sn = 1; sn <= totalSlots; sn++) {
    if (params.omitSlot14 && sn === 14) continue;
    const occurred = sn <= occurredCount;
    const ts = occurred
      ? basePast + (sn - 1) * 7 * 86_400_000
      : Date.now() + (sn - occurredCount) * 7 * 86_400_000;
    const dateIso = new Date(ts).toISOString();

    const studentAttendance = params.emptyRosterAndAttendance
      ? []
      : params.students.map((stu) => {
          const commentByAreas: any[] = [];
          if (occurred && sn === 14 && params.s14CompleteEval !== false) {
            for (let k = 0; k < 9; k++) {
              commentByAreas.push({ type: "RATE", grade: 4 });
            }
            commentByAreas.push(
              { type: "DEMO", grade: 4.5 },
              {
                type: "CONTENT",
                content:
                  "- **Học được:** Hoàn thành dự án tốt.\n- **Điểm cần cải thiện:** Luyện thuyết trình.\n- **Gợi ý định hướng:** Tiếp tục lộ trình MindX.",
              }
            );
          }
          return {
            _id: `${params.lmsClassId}_att_${sn}_${stu.id}`,
            student: { id: stu.id, fullName: stu.fullName },
            status: occurred ? "ATTENDED" : "",
            comment: occurred
              ? sn === 14 && params.s14CompleteEval !== false
                ? "- **Học được:** Tốt.\n- **Điểm cần cải thiện:** Cẩn thận hơn.\n- **Gợi ý định hướng:** Lên khóa mới."
                : "Tốt"
              : "",
            sendCommentStatus: occurred ? "SENT" : "",
            commentByAreas,
          };
        });

    const slotId =
      params.blankSlot14Id && sn === 14 ? "" : `${params.lmsClassId}_slot_${sn}`;
    slots.push({
      _id: slotId,
      index: params.oneBasedIndex ? sn : sn - 1,
      date: dateIso,
      startTime: "18:00",
      endTime: "20:00",
      summary: occurred ? `<p>Tổng kết buổi ${sn}</p>` : "",
      homework: occurred ? `<p>BTVN buổi ${sn}</p>` : "",
      teachers: [
        {
          isActive: true,
          role: { name: "Teacher", shortName: "Teacher" },
          teacher: { id: "t_1", fullName: "GV Kiểm Thử", username: "gvtest" },
        },
      ],
      teacherAttendance: occurred
        ? [
            {
              status: "ATTENDED",
              teacher: { id: "t_1", fullName: "GV Kiểm Thử", username: "gvtest" },
            },
          ]
        : [],
      studentAttendance,
    });
  }

  if (params.swapSlots13And14 && slots.length >= 14) {
    const tmp = slots[12];
    slots[12] = slots[13];
    slots[13] = tmp;
  }

  return {
    id: params.lmsClassId,
    name: params.classCode,
    status: params.status || "RUNNING",
    startDate: new Date(basePast).toISOString(),
    endDate: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    centre: { id: "644346f794300678908f79bc", shortName: "205ALHP", code: "205ALHP" },
    course: { id: `course_${params.classCode}`, name: params.courseName || "Game Creator Intensive" },
    teachers: [
      {
        isActive: true,
        role: { name: "Teacher" },
        teacher: { id: "t_1", fullName: "GV Kiểm Thử", username: "gvtest" },
      },
    ],
    students: params.emptyRosterAndAttendance
      ? []
      : params.students.map((s) => ({
          activeInClass: true,
          student: { id: s.id, fullName: s.fullName },
        })),
    slots,
  };
}

function buildWorksForSessions(params: {
  lmsClassId: string;
  students: MockStudent[];
  sessions: Array<12 | 13 | 14>;
  missingUploadKey?: string; // `${sn}:${studentId}`
  missingCommentKey?: string; // `${sn}:${studentId}`
}): MockWork[] {
  const out: MockWork[] = [];
  for (const sn of params.sessions) {
    for (const stu of params.students) {
      const key = `${sn}:${stu.id}`;
      if (params.missingUploadKey === key) continue;
      out.push({
        id: `work_${params.lmsClassId}_${sn}_${stu.id}`,
        status: "SUBMITTED",
        studentId: stu.id,
        classSessionId: `${params.lmsClassId}_slot_${sn}`,
        classSessionNumber: sn,
        classId: params.lmsClassId,
        isDeleted: "false",
        latestData: {
          title: `SPCK B${sn} ${stu.fullName}`,
          comment: params.missingCommentKey === key ? "" : "Sản phẩm hoàn thiện rất tốt!",
          thumbnail: "https://resources.mindx.edu.vn/thumb.png",
          imageUrl: ["https://resources.mindx.edu.vn/img1.png"],
          attachmentUrls: [],
          videoUrls: [],
        },
      });
    }
  }
  return out;
}

function stripMediaFieldsForMinimal(works: MockWork[]): any[] {
  return works.map((w) => ({
    id: w.id,
    status: w.status,
    studentId: w.studentId,
    classSessionId: w.classSessionId,
    classSessionNumber: w.classSessionNumber,
    classId: w.classId,
    isDeleted: w.isDeleted,
    latestData: {
      title: w.latestData.title,
      comment: w.latestData.comment,
    },
  }));
}

function buildEmptyTeachingDeps() {
  return {
    httpClient: {
      getHtmlPage: async (rel: string) => {
        if (String(rel || "").includes("check_nhanxet.php")) {
          const {
            getVietnamIsoWeek,
            getIsoWeekDateRange,
            getPreviousIsoWeek,
          } = await import("../src/lib/admin-center/admin-teaching-scraper");
          const fmtDmy = (iso: string) => {
            const [y, m, d] = iso.split("-");
            return `${d}/${m}/${y}`;
          };
          const curWk = getVietnamIsoWeek();
          const prevWk = getPreviousIsoWeek(curWk.week, curWk.year)!;
          const isExplicitWeek = /[?&]week=/.test(String(rel || ""));
          const target = isExplicitWeek ? prevWk : curWk;
          const range = getIsoWeekDateRange(target.year, target.week)!;
          return `
            <header class="cs-topbar"><div class="cs-brand-sub">Tuần ${target.week} (${fmtDmy(range.mondayIso)} - ${fmtDmy(range.sundayIso)})</div></header>
            <input id="week-input" value="${target.week}"><input id="year-input" value="${target.year}">
            <script>const selectedWeek = ${target.week}; const selectedYear = ${target.year};</script>
            <table><thead><tr><th>STT</th><th>Mã lớp</th><th>Buổi</th><th>Ngày học</th><th>Giảng viên chính</th><th>Trợ giảng</th><th>Khối</th><th>Deadline Zalo</th><th>NX Zalo</th><th>Deadline LMS</th><th>NX LMS</th><th>Mô tả vấn đề</th><th>Ghi chú</th><th>Tình trạng đánh giá</th></tr></thead><tbody></tbody></table>
          `;
        }
        return "<table><thead><tr><th>STT</th></tr></thead><tbody></tbody></table>";
      },
    },
    reportCardTransport: {
      getStudents: async () => [],
      getExercises: async () => [],
      getScores: async () => [],
    },
    projectTransport: {
      getProject: async () => null,
      getTasks: async () => [],
      getTaskProgress: async () => ({}),
    },
  };
}

interface MockGqlState {
  classesById: Map<string, any>;
  worksByClassId: Map<string, MockWork[]>;
  worksModeByClassId: Map<
    string,
    "ok" | "http500" | "gqlError" | "minimalOnly"
  >;
  worksQueryLog: Array<{
    op: string;
    minimal: boolean;
    classId?: string;
    classSessionId?: string;
    studentId?: string;
    returned: number;
  }>;
}

function handleMockGraphql(
  state: MockGqlState,
  rawBody: string
): { status: number; json: any } {
  const parsed = JSON.parse(rawBody || "{}");
  const op = String(parsed.operationName || "");
  const query = String(parsed.query || "");
  const vars = parsed.variables || {};

  if (
    op === "LmsGetClasses" ||
    op === "LmsGetClassesMinimal" ||
    op === "AdminSearchClasses" ||
    op === "AdminSearchClassesMinimal" ||
    query.includes("classes(")
  ) {
    const searchText = String(vars.text || vars.payload?.filter_textSearch || "")
      .trim()
      .toUpperCase();
    const all = Array.from(state.classesById.values()).filter((c) =>
      searchText ? String(c.name || "").toUpperCase().includes(searchText) : true
    );
    return {
      status: 200,
      json: { data: { classes: { data: all, pagination: { total: all.length } } } },
    };
  }

  if (op === "classesMissAttendOrComment" || op === "classesMissAttendOrCommentMinimal") {
    return {
      status: 200,
      json: { data: { classesMissAttendOrComment: { data: [] } } },
    };
  }

  if (
    op === "GetClassById" ||
    op === "GetClassByIdSafe" ||
    op === "GetClassByIdMinimal" ||
    query.includes("classesById(")
  ) {
    const cls = state.classesById.get(String(vars.id || ""));
    return {
      status: 200,
      json: { data: { classesById: cls || null } },
    };
  }

  if (op === "FindStudentSubmissionByClass" || query.includes("findStudentSubmissionByClass")) {
    return {
      status: 200,
      json: {
        data: {
          findStudentSubmissionByClass: {
            lessons: [],
            students: [],
            submissions: [],
          },
        },
      },
    };
  }

  if (op === "FindStudentLettersByClass" || query.includes("findStudentLettersPagination")) {
    return {
      status: 200,
      json: { data: { findStudentLettersPagination: { data: [] } } },
    };
  }

  if (
    op === "AdminFindWorks" ||
    op === "AdminFindWorksMinimal" ||
    op === "FindAllStudentWorks" ||
    query.includes("findAllStudentWorks")
  ) {
    const classId = String(vars.classId || "").trim();
    const classSessionId = vars.classSessionId ? String(vars.classSessionId).trim() : undefined;
    const studentId = vars.studentId ? String(vars.studentId).trim() : undefined;
    const isMinimal =
      op === "AdminFindWorksMinimal" ||
      (!query.includes("thumbnail") && !query.includes("videoUrls"));
    const mode = state.worksModeByClassId.get(classId) || "ok";

    if (mode === "http500") {
      return {
        status: 500,
        json: {
          errors: [
            {
              message: `Upstream LMS 500 leakCheck=${process.env.ADMIN_LMS_PASSWORD}`,
            },
          ],
        },
      };
    }

    if (mode === "gqlError") {
      return {
        status: 200,
        json: {
          data: null,
          errors: [{ message: "GraphQL findAllStudentWorks timeout" }],
        },
      };
    }

    if (mode === "minimalOnly" && !isMinimal) {
      state.worksQueryLog.push({
        op: op || "full",
        minimal: false,
        classId,
        classSessionId,
        studentId,
        returned: -1,
      });
      return {
        status: 200,
        json: {
          data: null,
          errors: [{ message: 'Cannot query field "videoUrls" on type "StudentWorkData".' }],
        },
      };
    }

    const allWorks = state.worksByClassId.get(classId) || [];
    const matched = allWorks.filter((w) => {
      if (classId && w.classId !== classId) return false;
      if (classSessionId && w.classSessionId !== classSessionId) return false;
      if (studentId && w.studentId !== studentId) return false;
      return true;
    });
    // Enforce exact MindX LMS 20-item hard cap (INCLUDING soft-deleted rows!)
    const sliced = matched.slice(0, HARD_WORKS_CAP);
    const payload = isMinimal ? stripMediaFieldsForMinimal(sliced) : sliced;

    state.worksQueryLog.push({
      op: op || (isMinimal ? "minimal" : "full"),
      minimal: isMinimal,
      classId,
      classSessionId,
      studentId,
      returned: payload.length,
    });

    return {
      status: 200,
      json: { data: { findAllStudentWorks: { data: payload } } },
    };
  }

  return { status: 200, json: { data: {} } };
}

function createMockVmPlaywrightPage(state: MockGqlState): any {
  const jwt = makeJwt(process.env.ADMIN_LMS_USERNAME!);
  return {
    on: () => {},
    off: () => {},
    goto: async () => {},
    reload: async () => {},
    waitForTimeout: async () => {},
    locator: () => ({
      first: () => ({
        isVisible: async () => false,
        count: async () => 0,
        getAttribute: async () => "false",
        click: async () => {},
      }),
    }),
    context: () => ({
      cookies: async () => [
        {
          name: "access_token",
          value: jwt,
          domain: ".lms.mindx.edu.vn",
          path: "/",
        },
      ],
    }),
    evaluate: async (fnOrStr: any, arg?: any) => {
      if (typeof fnOrStr === "string") return undefined;
      const sandbox: Record<string, any> = {
        __name: (f: any) => f,
        fetch: async (_url: string, init?: any) => {
          const res = handleMockGraphql(state, String(init?.body || "{}"));
          return {
            ok: res.status >= 200 && res.status < 300,
            status: res.status,
            json: async () => res.json,
          };
        },
        console,
        Date,
        Map,
        Set,
        Array,
        Object,
        Number,
        String,
        Boolean,
        Math,
        JSON,
        Promise,
        RegExp,
        Error,
      };
      const src = `(${fnOrStr.toString()})(__arg__)`;
      sandbox.__arg__ = arg;
      return await vm.runInNewContext(src, sandbox);
    },
  };
}

async function main() {
  console.log("=== [v3.9.23] TEST ADMIN CENTER AUDIT FIXES (P2.1..P2.4 + LEAF 20-CAP) ===");

  for (const [role, file, email] of [
    ["ADMIN", "lms_token_admin.json", process.env.ADMIN_LMS_USERNAME!],
    ["TEACHER", "lms_token_teacher.json", process.env.LMS_USERNAME!],
  ] as const) {
    fs.writeFileSync(
      path.join(tokenDir, file),
      JSON.stringify({
        role,
        username: email,
        email,
        userId: `uid_${role.toLowerCase()}_3923`,
        firebaseApiKey: "AIzaDummyKey3923",
        idToken: makeJwt(email),
        refreshToken: `refresh_${role.toLowerCase()}_3923`,
        expiresAtMs: Date.now() + 3600_000,
        updatedAt: new Date().toISOString(),
      }),
      "utf8"
    );
  }

  const adminScannerMod = await import("../src/lib/admin-center/admin-lms-scanner");
  const lmsHttpMod = await import("../src/lib/lms/lms-http-client");
  const sqliteMod = await import("../src/lib/db/sqlite");
  const authMod = await import("../src/lib/playwright/auth");
  const lmsHelpersMod = await import("../src/lib/playwright/lms-helpers");
  const browserMod = await import("../src/lib/playwright/browser-manager");
  const uiHelpersMod = await import("../src/components/admin-center/admin-ui-helpers");
  const zaloMod = await import("../src/lib/admin-center/admin-zalo-reminder");
  const React = await import("react");
  const ReactDOMServer = await import("react-dom/server");
  const tabsMod = await import("../src/components/admin-center/AdminTabsContent");

  const {
    computeAdminClassAudits,
    extractSpckScopeFromClassPayload,
    resolveSlotBySessionNumber,
    resolveSingleSpckWorkSession,
    inspectSpckWorkSession,
    isAdminSpckWorkDeleted,
    fetchSingleLmsClassViaAdminApi,
    fetchSingleLmsClassGqlInAdminSession,
    scanAdminCenterClasses,
    buildAdminOverviewResponse,
    resetAdminScanProgressForTest,
  } = adminScannerMod;
  const { setLmsHttpTransportForTest, lmsHttpClient } = lmsHttpMod;
  const { adminCenterRepo, closeDb } = sqliteMod;
  const { authService } = authMod;
  const { LmsHelpers } = lmsHelpersMod;
  const { browserManager } = browserMod;
  const { hasSpckAuditIssue } = uiHelpersMod;
  const { buildInstructorSummariesAndCampusText } = zaloMod;
  const { AdminTabsContent } = tabsMod;

  // Hard guard: NEVER touch real Chromium or Playwright profile
  (browserManager as any).getPage = async () => {
    throw new Error("[Test Isolation Guard] Live browserManager.getPage() blocked");
  };
  (browserManager as any).getContext = async () => {
    throw new Error("[Test Isolation Guard] Live browserManager.getContext() blocked");
  };

  const state: MockGqlState = {
    classesById: new Map(),
    worksByClassId: new Map(),
    worksModeByClassId: new Map(),
    worksQueryLog: [],
  };

  setLmsHttpTransportForTest(async ({ body }) => {
    const res = handleMockGraphql(state, String(body || "{}"));
    return {
      status: res.status,
      headers: { "content-type": "application/json" },
      body: Buffer.from(JSON.stringify(res.json)),
    };
  });

  const mockVmPage = createMockVmPlaywrightPage(state);
  const origWithAdminSession = authService.withAdminLmsSession;
  const origOpenDrawer = LmsHelpers.openClassDrawer;
  const origSwitchTab = LmsHelpers.switchDrawerTab;
  const teachingDeps = buildEmptyTeachingDeps();

  const runViaPlaywrightMulti = async <T>(fn: () => Promise<T>): Promise<T> => {
    LmsHelpers.openClassDrawer = async () => {};
    LmsHelpers.switchDrawerTab = async () => {};
    authService.withAdminLmsSession = async (cb: any) => cb(mockVmPage);
    try {
      return await fn();
    } finally {
      authService.withAdminLmsSession = origWithAdminSession;
      LmsHelpers.openClassDrawer = origOpenDrawer;
      LmsHelpers.switchDrawerTab = origSwitchTab;
    }
  };

  try {
    // =========================================================================
    // [P2.1] First scan fails to read SPCK (NO prevRecord) vs WITH valid prevRecord
    // =========================================================================
    console.log("\n[P2.1] Kiểm tra lỗi đọc SPCK ở lần quét đầu (!prevRecord) & bảo toàn prevRecord...");
    {
      const studentsA = makeStudents("P21A", 7);
      const clsA = buildClassPayload({
        lmsClassId: "lms_p21a",
        classCode: "VT-C4K-P21A",
        students: studentsA,
        occurredCount: 14,
      });
      state.classesById.set(clsA.id, clsA);
      state.worksModeByClassId.set(clsA.id, "http500");

      // Path 1 (Pure-Node): first scan, NO prevRecord
      resetAdminScanProgressForTest();
      const scanA = await scanAdminCenterClasses({
        scope: "SINGLE_CLASS",
        classCode: "VT-C4K-P21A",
        includeMakeup: false,
        teachingDeps: teachingDeps as any,
      });
      assert.strictEqual(scanA.success, false, "[P2.1a] Scan with worksError must not report success=true");
      assert.strictEqual(scanA.status, "PARTIAL", "[P2.1a] Scan with worksError must report PARTIAL");

      const overviewA = buildAdminOverviewResponse({ includeMakeup: false });
      const rowA = overviewA.classes.find((c) => c.classCode === "VT-C4K-P21A")!;
      assert.ok(rowA, "[P2.1a] VT-C4K-P21A must be saved");
      assert.strictEqual(rowA.spckAudit.applicable, true);
      assert.strictEqual(
        rowA.spckAudit.dataUnavailable,
        true,
        "[P2.1a] First scan worksError MUST set spckAudit.dataUnavailable === true"
      );
      assert.ok(
        rowA.spckAudit.dataUnavailableReason && rowA.spckAudit.dataUnavailableReason.length > 0,
        "[P2.1a] dataUnavailableReason must be populated"
      );
      assert.strictEqual(
        rowA.spckAudit.dataUnavailableReason!.includes(process.env.ADMIN_LMS_PASSWORD!),
        false,
        "[P2.1a] dataUnavailableReason MUST redact secrets!"
      );
      assert.strictEqual(rowA.spckAudit.totalMissingUploads, 0, "[P2.1a] Must NOT fabricate 21 missing uploads");
      assert.strictEqual(rowA.spckAudit.totalMissingMediaOrLinks, 0);
      assert.strictEqual(rowA.spckAudit.totalMissingTeacherComments, 0);
      for (const sn of ["12", "13", "14"] as const) {
        assert.strictEqual(rowA.spckAudit.slots[sn].requiredCount, 0);
        assert.strictEqual(rowA.spckAudit.slots[sn].uploadedCount, 0);
        assert.strictEqual(rowA.spckAudit.slots[sn].commentedCount, 0);
        assert.deepStrictEqual(rowA.spckAudit.slots[sn].missingUploadStudents, []);
        assert.deepStrictEqual(rowA.spckAudit.slots[sn].missingImageOrLinkStudents, []);
        assert.deepStrictEqual(rowA.spckAudit.slots[sn].missingTeacherCommentStudents, []);
      }
      assert.strictEqual(
        overviewA.kpis.spckAuditIssuesCount,
        0,
        "[P2.1a] Class with spckAudit.dataUnavailable=true MUST be excluded from spckAuditIssuesCount!"
      );
      assert.strictEqual(
        hasSpckAuditIssue(rowA),
        false,
        "[P2.1a] hasSpckAuditIssue must return false when dataUnavailable=true and B14 eval is complete"
      );
      const zaloA = buildInstructorSummariesAndCampusText([rowA], "205ALHP");
      assert.strictEqual(
        zaloA.campusZaloSummaryText.includes("SPCK còn thiếu"),
        false,
        "[P2.1a] Zalo reminder must NOT fabricate missing SPCK uploads when dataUnavailable=true"
      );

      // Path 3 (Multi-class Playwright VM): first scan, NO prevRecord
      const studentsB = makeStudents("P21B", 7);
      const clsB = buildClassPayload({
        lmsClassId: "lms_p21b",
        classCode: "VT-C4K-P21B",
        students: studentsB,
        occurredCount: 14,
      });
      state.classesById.set(clsB.id, clsB);
      state.worksModeByClassId.set(clsB.id, "gqlError");

      resetAdminScanProgressForTest();
      await runViaPlaywrightMulti(() =>
        scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-P21B",
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        })
      );
      const overviewB = buildAdminOverviewResponse({ includeMakeup: false });
      const rowB = overviewB.classes.find((c) => c.classCode === "VT-C4K-P21B")!;
      assert.strictEqual(rowB.spckAudit.dataUnavailable, true, "[P2.1b] Playwright path must mark dataUnavailable=true");
      assert.strictEqual(rowB.spckAudit.totalMissingUploads, 0);
      assert.strictEqual(overviewB.kpis.spckAuditIssuesCount, 0);

      // P2.1c: WITH valid prevRecord (1 genuine missing upload) -> subsequent worksError preserves last known good metrics!
      const studentsC = makeStudents("P21C", 7);
      const clsC = buildClassPayload({
        lmsClassId: "lms_p21c",
        classCode: "VT-C4K-P21C",
        students: studentsC,
        occurredCount: 14,
      });
      state.classesById.set(clsC.id, clsC);
      state.worksByClassId.set(
        clsC.id,
        buildWorksForSessions({
          lmsClassId: clsC.id,
          students: studentsC,
          sessions: [12, 13, 14],
          missingUploadKey: `14:${studentsC[6].id}`,
        })
      );
      state.worksModeByClassId.set(clsC.id, "ok");

      resetAdminScanProgressForTest();
      const firstGoodC = await scanAdminCenterClasses({
        scope: "SINGLE_CLASS",
        classCode: "VT-C4K-P21C",
        includeMakeup: false,
        teachingDeps: teachingDeps as any,
      });
      assert.strictEqual(firstGoodC.success, true);
      const rowC1 = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-P21C"
      )!;
      assert.strictEqual(rowC1.spckAudit.dataUnavailable, false);
      assert.strictEqual(rowC1.spckAudit.totalMissingUploads, 1);

      // Now inject worksError on 2nd scan -> MUST keep prevRecord's valid 1 missing upload AND record lastError!
      state.worksModeByClassId.set(clsC.id, "gqlError");
      resetAdminScanProgressForTest();
      const secondFailC = await scanAdminCenterClasses({
        scope: "SINGLE_CLASS",
        classCode: "VT-C4K-P21C",
        includeMakeup: false,
        teachingDeps: teachingDeps as any,
      });
      assert.strictEqual(secondFailC.success, false);
      const overviewC2 = buildAdminOverviewResponse({ includeMakeup: false });
      const rowC2 = overviewC2.classes.find((c) => c.classCode === "VT-C4K-P21C")!;
      assert.strictEqual(rowC2.spckAudit.dataUnavailable, false, "[P2.1c] Must preserve last known good spckAuditJson");
      assert.strictEqual(rowC2.spckAudit.totalMissingUploads, 1);
      assert.ok(rowC2.lastError && rowC2.lastError.includes("timeout"), "[P2.1c] Must still record lastError");
      assert.strictEqual(overviewC2.kpis.spckAuditIssuesCount, 1, "[P2.1c] Only P21C (valid prevRecord) counts toward KPI");

      // P2.1d: Recovery on VT-C4K-P21A (previously dataUnavailable=true) -> once works succeed, clears dataUnavailable!
      state.worksByClassId.set(
        clsA.id,
        buildWorksForSessions({
          lmsClassId: clsA.id,
          students: studentsA,
          sessions: [12, 13, 14],
        })
      );
      state.worksModeByClassId.set(clsA.id, "ok");
      resetAdminScanProgressForTest();
      const recoverA = await scanAdminCenterClasses({
        scope: "SINGLE_CLASS",
        classCode: "VT-C4K-P21A",
        includeMakeup: false,
        teachingDeps: teachingDeps as any,
      });
      assert.strictEqual(recoverA.success, true);
      const rowARecovered = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-P21A"
      )!;
      assert.strictEqual(rowARecovered.spckAudit.dataUnavailable, false);
      assert.strictEqual(rowARecovered.spckAudit.slots["14"].uploadedCount, 7);
      assert.strictEqual(rowARecovered.spckAudit.totalMissingUploads, 0);

      // P2.1e: LEGO ROB4 class with worksError directly in computeAdminClassAudits
      const legoCls = buildClassPayload({
        lmsClassId: "lms_lego_p21",
        classCode: "VT-KIND-ROB4B99",
        courseName: "Robotics LEGO ROB4",
        students: makeStudents("LEGO", 5),
        occurredCount: 14,
      });
      const legoAudit = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-KIND-ROB4B99", lmsClassId: legoCls.id },
        classByIdData: legoCls,
        submissionGqlData: null,
        studentWorks: [],
        worksError: "Simulated LEGO works error",
      });
      const legoSpck = JSON.parse(legoAudit.spckAuditJson);
      assert.strictEqual(legoSpck.dataUnavailable, true);
      assert.strictEqual(legoSpck.totalMissingUploads, 0);
    }
    console.log("  -> PASS [P2.1]");

    // =========================================================================
    // [P2.2] Missing Session 14 slot ID in clsPayload.slots (while 12 & 13 exist)
    //        tested across ALL 3 read paths!
    // =========================================================================
    console.log("\n[P2.2] Kiểm tra thiếu ID slot Buổi 14 trên lớp 21 bài qua cả 3 đường đọc...");
    {
      const students22 = makeStudents("P22", 7);
      const clsMissingS14 = buildClassPayload({
        lmsClassId: "lms_p22_missing14",
        classCode: "VT-C4K-P22A",
        students: students22,
        occurredCount: 13,
        omitSlot14: true, // ONLY slots 1..13 present -> slot 14 missing!
      });
      const scope22 = extractSpckScopeFromClassPayload(clsMissingS14);
      assert.strictEqual(scope22.classSessionIds.length, 2, "[P2.2] Should extract slots 12 & 13");
      assert.strictEqual(scope22.studentIds.length, 7);
      assert.strictEqual(
        scope22.sessionScopeIncomplete,
        true,
        "[P2.2] Missing slot 14 MUST set sessionScopeIncomplete === true"
      );

      // Also check blank slot 14 _id
      const clsBlankS14 = buildClassPayload({
        lmsClassId: "lms_p22_blank14",
        classCode: "VT-C4K-P22BLANK",
        students: students22,
        occurredCount: 14,
        blankSlot14Id: true,
      });
      const scopeBlank = extractSpckScopeFromClassPayload(clsBlankS14);
      assert.strictEqual(scopeBlank.classSessionIds.length, 2);
      assert.strictEqual(scopeBlank.sessionScopeIncomplete, true);

      // Seed 21 works (7×B12 + 7×B13 + 7×B14 where item #21 is in Session 14!)
      const works21 = buildWorksForSessions({
        lmsClassId: clsMissingS14.id,
        students: students22,
        sessions: [12, 13, 14],
      });
      assert.strictEqual(works21.length, 21);
      state.classesById.set(clsMissingS14.id, clsMissingS14);
      state.worksByClassId.set(clsMissingS14.id, works21);
      state.worksModeByClassId.set(clsMissingS14.id, "ok");

      // Path 1a: Pure-Node fetchSingleLmsClassViaAdminApi -> MUST find all 21/21!
      const nodeSingle22 = await fetchSingleLmsClassViaAdminApi("VT-C4K-P22A", {
        lmsClassId: clsMissingS14.id,
      });
      assert.strictEqual(
        nodeSingle22.studentWorks.length,
        21,
        `[P2.2 Path 1a] Expected 21/21 works, got ${nodeSingle22.studentWorks.length}`
      );
      assert.ok(
        nodeSingle22.studentWorks.some((w) => w.id === works21[20].id),
        "[P2.2 Path 1a] Must include item #21 in Session 14"
      );

      // Path 1b: Pure-Node scanAdminCenterClasses -> 21/21 audited, 0 missing uploads!
      resetAdminScanProgressForTest();
      const nodeScan22 = await scanAdminCenterClasses({
        scope: "SINGLE_CLASS",
        classCode: "VT-C4K-P22A",
        includeMakeup: false,
        teachingDeps: teachingDeps as any,
      });
      assert.strictEqual(nodeScan22.success, true);
      const row22Node = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-P22A"
      )!;
      assert.strictEqual(row22Node.spckAudit.slots["12"].uploadedCount, 7);
      assert.strictEqual(row22Node.spckAudit.slots["13"].uploadedCount, 7);
      assert.strictEqual(row22Node.spckAudit.slots["14"].uploadedCount, 7);
      assert.strictEqual(row22Node.spckAudit.totalMissingUploads, 0);

      // Path 2: Single-class Playwright fetchSingleLmsClassGqlInAdminSession -> MUST find 21/21!
      LmsHelpers.openClassDrawer = async () => {};
      LmsHelpers.switchDrawerTab = async () => {};
      try {
        const pwSingle22 = await fetchSingleLmsClassGqlInAdminSession(
          mockVmPage,
          "VT-C4K-P22A",
          { lmsClassId: clsMissingS14.id }
        );
        assert.strictEqual(
          pwSingle22.studentWorks.length,
          21,
          `[P2.2 Path 2] Single-class Playwright expected 21/21, got ${pwSingle22.studentWorks.length}`
        );
        assert.ok(pwSingle22.studentWorks.some((w) => w.id === works21[20].id));
      } finally {
        LmsHelpers.openClassDrawer = origOpenDrawer;
        LmsHelpers.switchDrawerTab = origSwitchTab;
      }

      // Path 3: Multi-class Playwright scanAdminCenterClasses -> MUST find 21/21!
      resetAdminScanProgressForTest();
      const pwMultiScan22 = await runViaPlaywrightMulti(() =>
        scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-P22A",
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        })
      );
      assert.strictEqual(pwMultiScan22.success, true);
      const row22Pw = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-P22A"
      )!;
      assert.strictEqual(row22Pw.spckAudit.slots["14"].uploadedCount, 7);
      assert.strictEqual(row22Pw.spckAudit.totalMissingUploads, 0);

      // P2.2d: Fail-closed when sessionScopeIncomplete === true AND studentIds === [] AND raw >= 20 across ALL 3 paths!
      const clsNoStudents = buildClassPayload({
        lmsClassId: "lms_p22_nostu",
        classCode: "VT-C4K-P22NO",
        students: students22,
        occurredCount: 13,
        omitSlot14: true,
        emptyRosterAndAttendance: true,
      });
      state.classesById.set(clsNoStudents.id, clsNoStudents);
      state.worksByClassId.set(
        clsNoStudents.id,
        buildWorksForSessions({
          lmsClassId: clsNoStudents.id,
          students: students22,
          sessions: [12, 13, 14],
        })
      );
      state.worksModeByClassId.set(clsNoStudents.id, "ok");

      // Path 1: rejects with [Truncated]
      await assert.rejects(
        fetchSingleLmsClassViaAdminApi("VT-C4K-P22NO", { lmsClassId: clsNoStudents.id }),
        /Truncated/i,
        "[P2.2d Path 1] Must fail closed when sessionScopeIncomplete && studentIds is empty"
      );
      // Path 2: rejects with [Truncated]
      LmsHelpers.openClassDrawer = async () => {};
      LmsHelpers.switchDrawerTab = async () => {};
      try {
        await assert.rejects(
          fetchSingleLmsClassGqlInAdminSession(mockVmPage, "VT-C4K-P22NO", {
            lmsClassId: clsNoStudents.id,
          }),
          /Truncated/i,
          "[P2.2d Path 2] Single-class Playwright must fail closed when sessionScopeIncomplete && studentIds is empty"
        );
      } finally {
        LmsHelpers.openClassDrawer = origOpenDrawer;
        LmsHelpers.switchDrawerTab = origSwitchTab;
      }
      // Path 3: scan fails closed -> dataUnavailable === true
      resetAdminScanProgressForTest();
      const pwNoStuScan = await runViaPlaywrightMulti(() =>
        scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-P22NO",
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        })
      );
      assert.strictEqual(pwNoStuScan.success, false);
      const rowNoStu = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-P22NO"
      )!;
      assert.strictEqual(rowNoStu.spckAudit.dataUnavailable, true);
      assert.match(rowNoStu.spckAudit.dataUnavailableReason || "", /Truncated/i);

      // P2.2e: Fast-path (< 20 works) with sessionScopeIncomplete === true completes in 1 call!
      const clsFast = buildClassPayload({
        lmsClassId: "lms_p22_fast",
        classCode: "VT-C4K-P22FAST",
        students: students22.slice(0, 4),
        occurredCount: 13,
        omitSlot14: true,
      });
      state.classesById.set(clsFast.id, clsFast);
      state.worksByClassId.set(
        clsFast.id,
        buildWorksForSessions({
          lmsClassId: clsFast.id,
          students: students22.slice(0, 4),
          sessions: [12, 13],
        })
      );
      state.worksModeByClassId.set(clsFast.id, "ok");
      state.worksQueryLog.length = 0;
      const fastRes = await fetchSingleLmsClassViaAdminApi("VT-C4K-P22FAST", {
        lmsClassId: clsFast.id,
      });
      assert.strictEqual(fastRes.studentWorks.length, 8);
      assert.strictEqual(
        state.worksQueryLog.length,
        1,
        `[P2.2e] Fast-path (< 20 works) must execute in 1 call even when sessionScopeIncomplete=true, got ${state.worksQueryLog.length}`
      );

      // P2.2f (Round 1 P2-A regression): Sparse 1-based slots (1..9, 11..13; missing Slot 10 & Slot 14) on 21 works
      // MUST detect 1-based via onePosMatches > zeroPosMatches and fetch all 21/21 across ALL 3 read paths!
      const clsSparse1Based = buildClassPayload({
        lmsClassId: "lms_p22_sparse1",
        classCode: "VT-C4K-P22SP1",
        students: students22,
        occurredCount: 13,
        oneBasedIndex: true,
        omitSlot14: true,
      });
      // Remove Slot 10 (index === 10) -> slots have 1-based indices [1..9, 11, 12, 13] (length 12, maxIdx 13 != length)
      clsSparse1Based.slots = clsSparse1Based.slots.filter((s: any) => Number(s.index) !== 10);
      assert.strictEqual(clsSparse1Based.slots.length, 12);
      const sparseScope = extractSpckScopeFromClassPayload(clsSparse1Based);
      assert.strictEqual(sparseScope.sessionScopeIncomplete, true, "[P2.2f] Sparse 1-based missing S10 & S14 must set sessionScopeIncomplete=true");
      assert.deepStrictEqual(
        sparseScope.classSessionIds.sort(),
        [`${clsSparse1Based.id}_slot_12`, `${clsSparse1Based.id}_slot_13`].sort(),
        "[P2.2f] Must resolve real slots 12 & 13 (never mis-map 11/12/13 -> B12/B13/B14)"
      );

      const worksSparse21 = buildWorksForSessions({
        lmsClassId: clsSparse1Based.id,
        students: students22,
        sessions: [12, 13, 14],
      });
      state.classesById.set(clsSparse1Based.id, clsSparse1Based);
      state.worksByClassId.set(clsSparse1Based.id, worksSparse21);
      state.worksModeByClassId.set(clsSparse1Based.id, "ok");

      // Path 1 (Node):
      const sparseNode = await fetchSingleLmsClassViaAdminApi("VT-C4K-P22SP1", {
        lmsClassId: clsSparse1Based.id,
      });
      assert.strictEqual(sparseNode.studentWorks.length, 21, "[P2.2f Path 1] Expected 21/21 on sparse 1-based slots");

      // Path 2 (Single-class Playwright VM):
      LmsHelpers.openClassDrawer = async () => {};
      LmsHelpers.switchDrawerTab = async () => {};
      try {
        const sparsePwSingle = await fetchSingleLmsClassGqlInAdminSession(
          mockVmPage,
          "VT-C4K-P22SP1",
          { lmsClassId: clsSparse1Based.id }
        );
        assert.strictEqual(
          sparsePwSingle.studentWorks.length,
          21,
          `[P2.2f Path 2] Single-class Playwright expected 21/21 on sparse 1-based slots, got ${sparsePwSingle.studentWorks.length}`
        );
      } finally {
        LmsHelpers.openClassDrawer = origOpenDrawer;
        LmsHelpers.switchDrawerTab = origSwitchTab;
      }

      // Path 3 (Multi-class Playwright VM):
      resetAdminScanProgressForTest();
      const sparsePwMulti = await runViaPlaywrightMulti(() =>
        scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-P22SP1",
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        })
      );
      assert.strictEqual(sparsePwMulti.success, true);
      const rowSparse = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-P22SP1"
      )!;
      assert.strictEqual(rowSparse.spckAudit.slots["12"].uploadedCount, 7, "[P2.2f Path 3] B12 must be 7/7");
      assert.strictEqual(rowSparse.spckAudit.slots["13"].uploadedCount, 7, "[P2.2f Path 3] B13 must be 7/7");
      assert.strictEqual(rowSparse.spckAudit.slots["14"].uploadedCount, 7, "[P2.2f Path 3] B14 must be 7/7");
      assert.strictEqual(rowSparse.spckAudit.totalMissingUploads, 0);
    }
    console.log("  -> PASS [P2.2]");

    // =========================================================================
    // [P2.3] Full query fails, Minimal query succeeds -> 0 false missing-image alerts across ALL 3 paths!
    // =========================================================================
    console.log("\n[P2.3] Kiểm tra fallback Minimal query không báo thiếu ảnh/link giả qua cả 3 đường đọc...");
    {
      const students23 = makeStudents("P23", 7);
      const cls23 = buildClassPayload({
        lmsClassId: "lms_p23_min",
        classCode: "VT-C4K-P23MIN",
        students: students23,
        occurredCount: 14,
      });
      const works23 = buildWorksForSessions({
        lmsClassId: cls23.id,
        students: students23,
        sessions: [12, 13, 14],
        missingCommentKey: `14:${students23[0].id}`, // 1 genuine missing comment!
      });
      state.classesById.set(cls23.id, cls23);
      state.worksByClassId.set(cls23.id, works23);
      state.worksModeByClassId.set(cls23.id, "minimalOnly");

      // Path 1a: fetchSingleLmsClassViaAdminApi
      const nodeSingle23 = await fetchSingleLmsClassViaAdminApi("VT-C4K-P23MIN", {
        lmsClassId: cls23.id,
      });
      assert.strictEqual(nodeSingle23.studentWorks.length, 21);
      assert.strictEqual(nodeSingle23.worksUsedMinimalSchema, true);

      // Path 1b: Pure-Node scanAdminCenterClasses
      resetAdminScanProgressForTest();
      const nodeScan23 = await scanAdminCenterClasses({
        scope: "SINGLE_CLASS",
        classCode: "VT-C4K-P23MIN",
        includeMakeup: false,
        teachingDeps: teachingDeps as any,
      });
      assert.strictEqual(nodeScan23.success, true);
      const row23Node = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-P23MIN"
      )!;
      assert.strictEqual(row23Node.spckAudit.mediaFieldsUnavailable, true, "[P2.3 Path 1] mediaFieldsUnavailable must be true");
      assert.strictEqual(row23Node.spckAudit.dataUnavailable, false);
      assert.strictEqual(row23Node.spckAudit.totalMissingUploads, 0);
      assert.strictEqual(
        row23Node.spckAudit.totalMissingMediaOrLinks,
        0,
        "[P2.3 Path 1] MUST report 0 false missing-media alerts on Minimal schema!"
      );
      assert.strictEqual(
        row23Node.spckAudit.totalMissingTeacherComments,
        1,
        "[P2.3 Path 1] Must STILL detect the 1 genuine missing teacher comment!"
      );

      // Path 2: Single-class Playwright fetchSingleLmsClassGqlInAdminSession
      LmsHelpers.openClassDrawer = async () => {};
      LmsHelpers.switchDrawerTab = async () => {};
      try {
        const pwSingle23 = await fetchSingleLmsClassGqlInAdminSession(
          mockVmPage,
          "VT-C4K-P23MIN",
          { lmsClassId: cls23.id }
        );
        assert.strictEqual(pwSingle23.studentWorks.length, 21);
        assert.strictEqual(
          pwSingle23.worksUsedMinimalSchema,
          true,
          "[P2.3 Path 2] Single-class Playwright must report worksUsedMinimalSchema=true"
        );
      } finally {
        LmsHelpers.openClassDrawer = origOpenDrawer;
        LmsHelpers.switchDrawerTab = origSwitchTab;
      }

      // Path 3: Multi-class Playwright scanAdminCenterClasses
      const cls23Pw = buildClassPayload({
        lmsClassId: "lms_p23_pw",
        classCode: "VT-C4K-P23PW",
        students: students23,
        occurredCount: 14,
      });
      state.classesById.set(cls23Pw.id, cls23Pw);
      state.worksByClassId.set(
        cls23Pw.id,
        buildWorksForSessions({
          lmsClassId: cls23Pw.id,
          students: students23,
          sessions: [12, 13, 14],
          missingCommentKey: `14:${students23[1].id}`,
        })
      );
      state.worksModeByClassId.set(cls23Pw.id, "minimalOnly");

      resetAdminScanProgressForTest();
      const pwMultiScan23 = await runViaPlaywrightMulti(() =>
        scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-P23PW",
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        })
      );
      assert.strictEqual(pwMultiScan23.success, true);
      const row23Pw = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-P23PW"
      )!;
      assert.strictEqual(row23Pw.spckAudit.mediaFieldsUnavailable, true, "[P2.3 Path 3] mediaFieldsUnavailable must be true");
      assert.strictEqual(row23Pw.spckAudit.totalMissingUploads, 0);
      assert.strictEqual(row23Pw.spckAudit.totalMissingMediaOrLinks, 0);
      assert.strictEqual(row23Pw.spckAudit.totalMissingTeacherComments, 1);

      // P2.3d: LEGO class with spckMediaFieldsUnavailable: true
      const legoStudents = makeStudents("LEGO23", 4);
      const legoCls23 = buildClassPayload({
        lmsClassId: "lms_lego_p23",
        classCode: "VT-KIND-ROB4B23",
        courseName: "Robotics LEGO ROB4",
        students: legoStudents,
        occurredCount: 14,
      });
      const legoMinWorks = stripMediaFieldsForMinimal(
        buildWorksForSessions({
          lmsClassId: legoCls23.id,
          students: legoStudents,
          sessions: [14],
        })
      );
      const legoMinAudit = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-KIND-ROB4B23", lmsClassId: legoCls23.id },
        classByIdData: legoCls23,
        submissionGqlData: null,
        studentWorks: legoMinWorks,
        spckMediaFieldsUnavailable: true,
      });
      const legoMinSpck = JSON.parse(legoMinAudit.spckAuditJson);
      assert.strictEqual(legoMinSpck.mediaFieldsUnavailable, true);
      assert.strictEqual(legoMinSpck.totalMissingUploads, 0);
      assert.strictEqual(legoMinSpck.totalMissingMediaOrLinks, 0);
      assert.strictEqual(legoMinSpck.totalMissingTeacherComments, 0);
    }
    console.log("  -> PASS [P2.3]");

    // =========================================================================
    // [P2.4] Swapped Slots 13 & 14 (0-based & 1-based) + Single-Session Work Assignment
    // =========================================================================
    console.log("\n[P2.4] Kiểm tra tráo thứ tự slot 13 & 14 và phân bổ đơn buổi chống đếm trùng...");
    {
      const students24 = makeStudents("P24", 7);

      // P2.4a: 0-based slot.index, slots 13 & 14 swapped in array; 0 works for B13, 7 works for B14
      const clsSwapped0 = buildClassPayload({
        lmsClassId: "lms_p24_swap0",
        classCode: "VT-C4K-P24A",
        students: students24,
        occurredCount: 14,
        swapSlots13And14: true,
      });
      assert.strictEqual(clsSwapped0.slots[12]._id, "lms_p24_swap0_slot_14");
      assert.strictEqual(clsSwapped0.slots[13]._id, "lms_p24_swap0_slot_13");
      assert.strictEqual(resolveSlotBySessionNumber(clsSwapped0.slots, 13)?._id, "lms_p24_swap0_slot_13");
      assert.strictEqual(resolveSlotBySessionNumber(clsSwapped0.slots, 14)?._id, "lms_p24_swap0_slot_14");

      const worksOnly12And14 = buildWorksForSessions({
        lmsClassId: clsSwapped0.id,
        students: students24,
        sessions: [12, 14], // 7 for B12, 0 for B13, 7 for B14!
      });
      const auditSwap0 = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-C4K-P24A", lmsClassId: clsSwapped0.id },
        classByIdData: clsSwapped0,
        submissionGqlData: null,
        studentWorks: worksOnly12And14,
      });
      const spckSwap0 = JSON.parse(auditSwap0.spckAuditJson);
      assert.strictEqual(spckSwap0.slots["12"].uploadedCount, 7);
      assert.strictEqual(
        spckSwap0.slots["13"].uploadedCount,
        0,
        `[P2.4a] Swapped slots 13/14 MUST count 0 for B13 (got ${spckSwap0.slots["13"].uploadedCount})`
      );
      assert.strictEqual(spckSwap0.slots["13"].missingUploadStudents.length, 7);
      assert.strictEqual(
        spckSwap0.slots["14"].uploadedCount,
        7,
        `[P2.4a] Swapped slots 13/14 MUST count 7 for B14 (got ${spckSwap0.slots["14"].uploadedCount})`
      );
      assert.strictEqual(spckSwap0.slots["14"].missingUploadStudents.length, 0);
      assert.strictEqual(
        spckSwap0.session14FinalEval.demoScoredCount,
        7,
        "[P2.4a] Session 14 final eval must resolve slot 14 by official slot.index, not slots[13]!"
      );

      // P2.4b: 1-based slot.index (1..14), slots 13 & 14 swapped in array
      const clsSwapped1 = buildClassPayload({
        lmsClassId: "lms_p24_swap1",
        classCode: "VT-C4K-P24B",
        students: students24,
        occurredCount: 14,
        oneBasedIndex: true,
        swapSlots13And14: true,
      });
      assert.strictEqual(resolveSlotBySessionNumber(clsSwapped1.slots, 13)?._id, "lms_p24_swap1_slot_13");
      assert.strictEqual(resolveSlotBySessionNumber(clsSwapped1.slots, 14)?._id, "lms_p24_swap1_slot_14");
      const auditSwap1 = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-C4K-P24B", lmsClassId: clsSwapped1.id },
        classByIdData: clsSwapped1,
        submissionGqlData: null,
        studentWorks: buildWorksForSessions({
          lmsClassId: clsSwapped1.id,
          students: students24,
          sessions: [12, 14],
        }),
      });
      const spckSwap1 = JSON.parse(auditSwap1.spckAuditJson);
      assert.strictEqual(spckSwap1.slots["13"].uploadedCount, 0, "[P2.4b] 1-based swapped slots must count 0 for B13");
      assert.strictEqual(spckSwap1.slots["14"].uploadedCount, 7, "[P2.4b] 1-based swapped slots must count 7 for B14");

      // P2.4c (v3.9.25 aligned with lms-write-client.ts): Active conflicting work
      // (classSessionId points to B14, classSessionNumber says 13) MUST fail closed ->
      // dataUnavailable=true, 0 uploaded credited, 0 fake missing uploads!
      const slotMap = new Map<string, 12 | 13 | 14>([
        ["lms_p24_swap0_slot_12", 12],
        ["lms_p24_swap0_slot_13", 13],
        ["lms_p24_swap0_slot_14", 14],
      ]);
      const conflictingWork: MockWork = {
        id: "work_conflict_1",
        status: "SUBMITTED",
        studentId: students24[0].id,
        classSessionId: "lms_p24_swap0_slot_14",
        classSessionNumber: 13, // contradicts classSessionId!
        classId: clsSwapped0.id,
        isDeleted: "false",
        latestData: {
          title: "Conflicting Work",
          comment: "OK",
          thumbnail: "https://resources.mindx.edu.vn/t.png",
        },
      };
      const conflictInspection = inspectSpckWorkSession(conflictingWork, slotMap);
      assert.strictEqual(conflictInspection.sessionNumber, null, "[P2.4c] Conflicting work must not resolve to a session");
      assert.match(conflictInspection.conflictReason || "", /Session Conflict/i);
      assert.strictEqual(
        resolveSingleSpckWorkSession(conflictingWork, slotMap),
        null,
        "[P2.4c] resolveSingleSpckWorkSession must return null on conflicting work"
      );
      const auditConflict = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-C4K-P24A", lmsClassId: clsSwapped0.id },
        classByIdData: clsSwapped0,
        submissionGqlData: null,
        studentWorks: [conflictingWork],
      });
      const spckConflict = JSON.parse(auditConflict.spckAuditJson);
      assert.strictEqual(
        spckConflict.dataUnavailable,
        true,
        "[P2.4c] Conflicting active work MUST mark spckAudit.dataUnavailable === true!"
      );
      assert.match(String(spckConflict.dataUnavailableReason || ""), /Session Conflict/i);
      assert.strictEqual(spckConflict.slots["13"].uploadedCount, 0);
      assert.strictEqual(spckConflict.slots["14"].uploadedCount, 0);
      assert.strictEqual(spckConflict.totalMissingUploads, 0);

      // P2.4d: Swapped slots where ONLY sessions 1..13 occurred (B14 is future) -> currentSessionNumber MUST stay 13!
      const clsSwappedS13 = buildClassPayload({
        lmsClassId: "lms_p24_s13",
        classCode: "VT-C4K-P24S13",
        students: students24,
        occurredCount: 13,
        swapSlots13And14: true,
      });
      const auditSwapS13 = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-C4K-P24S13", lmsClassId: clsSwappedS13.id },
        classByIdData: clsSwappedS13,
        submissionGqlData: null,
        studentWorks: [],
      });
      assert.strictEqual(
        auditSwapS13.currentSessionNumber,
        13,
        `[P2.4d] Swapped future slot 14 must NOT inflate currentSessionNumber to 14 (got ${auditSwapS13.currentSessionNumber})`
      );
    }
    console.log("  -> PASS [P2.4]");

    // =========================================================================
    // [CAP20-LEAF] Single student with 20 soft-deleted items + 1 active work in 1 session ->
    //              Fail-closed across ALL 3 Admin Center read paths!
    // =========================================================================
    console.log("\n[CAP20-LEAF] Kiểm tra 1 học viên có 20 soft-deleted + 1 active -> fail-closed trên cả 3 đường đọc...");
    {
      const studentsLeaf = makeStudents("LEAF", 3);
      const clsLeaf = buildClassPayload({
        lmsClassId: "lms_leaf_20",
        classCode: "VT-C4K-LEAF20",
        students: studentsLeaf,
        occurredCount: 14,
      });
      const softDeleted20: MockWork[] = Array.from({ length: 20 }, (_, i) => ({
        id: `work_leaf_del_${i + 1}`,
        status: "DELETED",
        studentId: studentsLeaf[0].id,
        classSessionId: `${clsLeaf.id}_slot_14`,
        classSessionNumber: 14,
        classId: clsLeaf.id,
        isDeleted: "true",
        latestData: {
          title: `Deleted ${i + 1}`,
          comment: "",
        },
      }));
      const activeHiddenWork: MockWork = {
        id: "work_leaf_active_21",
        status: "SUBMITTED",
        studentId: studentsLeaf[0].id,
        classSessionId: `${clsLeaf.id}_slot_14`,
        classSessionNumber: 14,
        classId: clsLeaf.id,
        isDeleted: "false",
        latestData: {
          title: "Hidden Active #21",
          comment: "Tốt",
          thumbnail: "https://resources.mindx.edu.vn/t.png",
        },
      };

      state.classesById.set(clsLeaf.id, clsLeaf);
      state.worksByClassId.set(clsLeaf.id, [...softDeleted20, activeHiddenWork]);
      state.worksModeByClassId.set(clsLeaf.id, "ok");

      // Path 1a: Pure-Node fetchSingleLmsClassViaAdminApi -> MUST reject with [Truncated]
      await assert.rejects(
        fetchSingleLmsClassViaAdminApi("VT-C4K-LEAF20", { lmsClassId: clsLeaf.id }),
        /Truncated/i,
        "[CAP20-LEAF Path 1a] Pure-Node single fetch must fail closed on 20 soft-deleted items for 1 student"
      );

      // Path 1b: Pure-Node scanAdminCenterClasses (no prevRecord) -> dataUnavailable=true, 0 fake missing uploads
      resetAdminScanProgressForTest();
      const leafNodeScan = await scanAdminCenterClasses({
        scope: "SINGLE_CLASS",
        classCode: "VT-C4K-LEAF20",
        includeMakeup: false,
        teachingDeps: teachingDeps as any,
      });
      assert.strictEqual(leafNodeScan.success, false);
      const rowLeafNode = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-LEAF20"
      )!;
      assert.strictEqual(rowLeafNode.spckAudit.dataUnavailable, true);
      assert.match(rowLeafNode.spckAudit.dataUnavailableReason || "", /Truncated/i);
      assert.strictEqual(rowLeafNode.spckAudit.totalMissingUploads, 0);

      // Path 2: Single-class Playwright fetchSingleLmsClassGqlInAdminSession -> MUST reject with [Truncated]
      LmsHelpers.openClassDrawer = async () => {};
      LmsHelpers.switchDrawerTab = async () => {};
      try {
        await assert.rejects(
          fetchSingleLmsClassGqlInAdminSession(mockVmPage, "VT-C4K-LEAF20", {
            lmsClassId: clsLeaf.id,
          }),
          /Truncated/i,
          "[CAP20-LEAF Path 2] Single-class Playwright must fail closed on 20 soft-deleted items for 1 student"
        );
      } finally {
        LmsHelpers.openClassDrawer = origOpenDrawer;
        LmsHelpers.switchDrawerTab = origSwitchTab;
      }

      // Path 3: Multi-class Playwright scanAdminCenterClasses (fresh class, no prevRecord) -> dataUnavailable=true
      const clsLeafPw = buildClassPayload({
        lmsClassId: "lms_leaf_pw20",
        classCode: "VT-C4K-LEAFPW",
        students: studentsLeaf,
        occurredCount: 14,
      });
      state.classesById.set(clsLeafPw.id, clsLeafPw);
      state.worksByClassId.set(
        clsLeafPw.id,
        [...softDeleted20, activeHiddenWork].map((w) => ({
          ...w,
          classId: clsLeafPw.id,
          classSessionId: `${clsLeafPw.id}_slot_14`,
        }))
      );
      state.worksModeByClassId.set(clsLeafPw.id, "ok");

      resetAdminScanProgressForTest();
      const leafPwScan = await runViaPlaywrightMulti(() =>
        scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-LEAFPW",
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        })
      );
      assert.strictEqual(leafPwScan.success, false);
      const rowLeafPw = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-LEAFPW"
      )!;
      assert.strictEqual(rowLeafPw.spckAudit.dataUnavailable, true);
      assert.match(rowLeafPw.spckAudit.dataUnavailableReason || "", /Truncated/i);
      assert.strictEqual(rowLeafPw.spckAudit.totalMissingUploads, 0);
    }
    console.log("  -> PASS [CAP20-LEAF]");

    // =========================================================================
    // [A8] Work #21 in Session 14 missing `classSessionId` (`""`) while ALL 3 slot IDs
    //      (12/13/14) exist (`sessionScopeIncomplete === false`) -> MUST read 21/21 (7/7 B14)
    //      across ALL 3 Admin Center read paths; fail-closed on empty roster or >=20 student!
    // =========================================================================
    console.log("\n[A8] Kiểm tra bài #21 thiếu classSessionId (\"\") khi đủ cả 3 slot 12/13/14 trên cả 3 đường đọc...");
    {
      const studentsA8 = makeStudents("A8", 7);
      const clsA8 = buildClassPayload({
        lmsClassId: "lms_a8_missing_sid",
        classCode: "VT-C4K-A8S14",
        students: studentsA8,
        occurredCount: 14,
      });
      const scopeA8 = extractSpckScopeFromClassPayload(clsA8);
      assert.strictEqual(scopeA8.classSessionIds.length, 3, "[A8] Class must have all 3 valid slot IDs 12/13/14");
      assert.strictEqual(scopeA8.sessionScopeIncomplete, false, "[A8] sessionScopeIncomplete must be false");
      assert.strictEqual(scopeA8.studentIds.length, 7);

      const worksA8 = buildWorksForSessions({
        lmsClassId: clsA8.id,
        students: studentsA8,
        sessions: [12, 13, 14],
      });
      assert.strictEqual(worksA8.length, 21);
      // Clear classSessionId on work #21 (B14) while keeping classSessionNumber: 14 — exact A8 repro!
      const work21 = worksA8[worksA8.length - 1];
      work21.classSessionId = "";
      assert.strictEqual(work21.classSessionNumber, 14);

      state.classesById.set(clsA8.id, clsA8);
      state.worksByClassId.set(clsA8.id, worksA8);
      state.worksModeByClassId.set(clsA8.id, "ok");

      // Direct lmsHttpClient contract check (exact PROBE admin)
      const directA8 = await lmsHttpClient.findAllStudentWorks("ADMIN", clsA8.id, {
        classSessionIds: scopeA8.classSessionIds,
        studentIds: scopeA8.studentIds,
        sessionScopeIncomplete: false,
      });
      assert.strictEqual(directA8.truncated, false, "[A8 direct] truncated must be false");
      assert.strictEqual(directA8.works?.length, 21, `[A8 direct] Expected 21/21 works, got ${directA8.works?.length}`);
      assert.strictEqual(
        directA8.works?.some((w) => w.id === work21.id),
        true,
        "[A8 direct] Work #21 (classSessionId='') MUST be seen!"
      );
      assert.strictEqual(
        directA8.works?.filter((w) => w.classSessionNumber === 14).length,
        7,
        "[A8 direct] Must see all 7 Session 14 works!"
      );

      // Path 1a: Pure-Node fetchSingleLmsClassViaAdminApi
      const nodeSingleA8 = await fetchSingleLmsClassViaAdminApi("VT-C4K-A8S14", {
        lmsClassId: clsA8.id,
      });
      assert.strictEqual(nodeSingleA8.studentWorks.length, 21, "[A8 Path 1a] Expected 21/21 works");
      assert.ok(nodeSingleA8.studentWorks.some((w) => w.id === work21.id));

      // Path 1b: Pure-Node scanAdminCenterClasses -> 7/7 B14, 0 missing uploads!
      resetAdminScanProgressForTest();
      const nodeScanA8 = await scanAdminCenterClasses({
        scope: "SINGLE_CLASS",
        classCode: "VT-C4K-A8S14",
        includeMakeup: false,
        teachingDeps: teachingDeps as any,
      });
      assert.strictEqual(nodeScanA8.success, true);
      const rowA8Node = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-A8S14"
      )!;
      assert.strictEqual(rowA8Node.spckAudit.dataUnavailable, false);
      assert.strictEqual(rowA8Node.spckAudit.slots["12"].uploadedCount, 7);
      assert.strictEqual(rowA8Node.spckAudit.slots["13"].uploadedCount, 7);
      assert.strictEqual(rowA8Node.spckAudit.slots["14"].uploadedCount, 7, "[A8 Path 1b] B14 must be 7/7");
      assert.strictEqual(rowA8Node.spckAudit.totalMissingUploads, 0);

      // Path 2: Single-class Playwright VM fetchSingleLmsClassGqlInAdminSession
      LmsHelpers.openClassDrawer = async () => {};
      LmsHelpers.switchDrawerTab = async () => {};
      try {
        const pwSingleA8 = await fetchSingleLmsClassGqlInAdminSession(
          mockVmPage,
          "VT-C4K-A8S14",
          { lmsClassId: clsA8.id }
        );
        assert.strictEqual(
          pwSingleA8.studentWorks.length,
          21,
          `[A8 Path 2] Single-class Playwright expected 21/21, got ${pwSingleA8.studentWorks.length}`
        );
        assert.ok(pwSingleA8.studentWorks.some((w) => w.id === work21.id));
        assert.strictEqual(
          pwSingleA8.studentWorks.filter((w) => w.classSessionNumber === 14).length,
          7
        );
      } finally {
        LmsHelpers.openClassDrawer = origOpenDrawer;
        LmsHelpers.switchDrawerTab = origSwitchTab;
      }

      // Path 3: Multi-class Playwright VM scanAdminCenterClasses
      const clsA8Pw = buildClassPayload({
        lmsClassId: "lms_a8_pw_missing_sid",
        classCode: "VT-C4K-A8PW14",
        students: studentsA8,
        occurredCount: 14,
      });
      const worksA8Pw = buildWorksForSessions({
        lmsClassId: clsA8Pw.id,
        students: studentsA8,
        sessions: [12, 13, 14],
      });
      worksA8Pw[worksA8Pw.length - 1].classSessionId = "";
      state.classesById.set(clsA8Pw.id, clsA8Pw);
      state.worksByClassId.set(clsA8Pw.id, worksA8Pw);
      state.worksModeByClassId.set(clsA8Pw.id, "ok");

      resetAdminScanProgressForTest();
      const pwScanA8 = await runViaPlaywrightMulti(() =>
        scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-A8PW14",
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        })
      );
      assert.strictEqual(pwScanA8.success, true);
      const rowA8Pw = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-A8PW14"
      )!;
      assert.strictEqual(rowA8Pw.spckAudit.dataUnavailable, false);
      assert.strictEqual(rowA8Pw.spckAudit.slots["12"].uploadedCount, 7);
      assert.strictEqual(rowA8Pw.spckAudit.slots["13"].uploadedCount, 7);
      assert.strictEqual(rowA8Pw.spckAudit.slots["14"].uploadedCount, 7, "[A8 Path 3] B14 must be 7/7");
      assert.strictEqual(rowA8Pw.spckAudit.totalMissingUploads, 0);

      // A8 Fail-Closed #1: ALL 3 slot IDs present (sessionScopeIncomplete=false) BUT studentIds=[] when raw >= 20 ->
      // MUST fail closed across ALL 3 paths (never silently hide missing-classSessionId works via slot-only queries)!
      const clsA8NoStu = buildClassPayload({
        lmsClassId: "lms_a8_nostu_fullslots",
        classCode: "VT-C4K-A8NO",
        students: studentsA8,
        occurredCount: 14,
        emptyRosterAndAttendance: true,
      });
      const worksA8NoStu = buildWorksForSessions({
        lmsClassId: clsA8NoStu.id,
        students: studentsA8,
        sessions: [12, 13, 14],
      });
      worksA8NoStu[worksA8NoStu.length - 1].classSessionId = "";
      state.classesById.set(clsA8NoStu.id, clsA8NoStu);
      state.worksByClassId.set(clsA8NoStu.id, worksA8NoStu);
      state.worksModeByClassId.set(clsA8NoStu.id, "ok");

      await assert.rejects(
        fetchSingleLmsClassViaAdminApi("VT-C4K-A8NO", { lmsClassId: clsA8NoStu.id }),
        /Truncated/i,
        "[A8 Fail-Closed #1 Path 1] Empty studentIds with full 3 slots must still fail closed on >=20"
      );
      LmsHelpers.openClassDrawer = async () => {};
      LmsHelpers.switchDrawerTab = async () => {};
      try {
        await assert.rejects(
          fetchSingleLmsClassGqlInAdminSession(mockVmPage, "VT-C4K-A8NO", {
            lmsClassId: clsA8NoStu.id,
          }),
          /Truncated/i,
          "[A8 Fail-Closed #1 Path 2] Single-class Playwright must fail closed on empty studentIds with >=20"
        );
      } finally {
        LmsHelpers.openClassDrawer = origOpenDrawer;
        LmsHelpers.switchDrawerTab = origSwitchTab;
      }
      resetAdminScanProgressForTest();
      const pwA8NoStu = await runViaPlaywrightMulti(() =>
        scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-A8NO",
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        })
      );
      assert.strictEqual(pwA8NoStu.success, false);
      const rowA8NoStu = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-A8NO"
      )!;
      assert.strictEqual(rowA8NoStu.spckAudit.dataUnavailable, true);
      assert.match(rowA8NoStu.spckAudit.dataUnavailableReason || "", /Truncated/i);
      assert.strictEqual(rowA8NoStu.spckAudit.totalMissingUploads, 0);

      // A8 Fail-Closed #2: Single student hits >=20 across sessions (19 soft-deleted in B13 + 1 active B14 + 1 missing-slotId B14) ->
      // MUST fail closed across ALL 3 paths (never silently narrow by classSessionId and drop missing-slotId work)!
      const studentsA8Cap = makeStudents("A8C", 2);
      const clsA8Cap = buildClassPayload({
        lmsClassId: "lms_a8_stu20cap",
        classCode: "VT-C4K-A8CAP",
        students: studentsA8Cap,
        occurredCount: 14,
      });
      const capWorks: MockWork[] = [
        ...Array.from({ length: 19 }, (_, idx) => ({
          id: `a8cap_del_${idx + 1}`,
          status: "DELETED",
          studentId: studentsA8Cap[0].id,
          classSessionId: `${clsA8Cap.id}_slot_13`,
          classSessionNumber: 13,
          classId: clsA8Cap.id,
          isDeleted: "true" as const,
          latestData: { title: `Del ${idx + 1}`, comment: "" },
        })),
        {
          id: "a8cap_visible_14",
          status: "SUBMITTED",
          studentId: studentsA8Cap[0].id,
          classSessionId: `${clsA8Cap.id}_slot_14`,
          classSessionNumber: 14,
          classId: clsA8Cap.id,
          isDeleted: "false",
          latestData: { title: "Visible 14", comment: "OK", thumbnail: "https://resources.mindx.edu.vn/t.png" },
        },
        {
          id: "a8cap_hidden_14",
          status: "SUBMITTED",
          studentId: studentsA8Cap[0].id,
          classSessionId: "",
          classSessionNumber: 14,
          classId: clsA8Cap.id,
          isDeleted: "false",
          latestData: { title: "Hidden 14", comment: "OK", thumbnail: "https://resources.mindx.edu.vn/t.png" },
        },
      ];
      state.classesById.set(clsA8Cap.id, clsA8Cap);
      state.worksByClassId.set(clsA8Cap.id, capWorks);
      state.worksModeByClassId.set(clsA8Cap.id, "ok");

      await assert.rejects(
        fetchSingleLmsClassViaAdminApi("VT-C4K-A8CAP", { lmsClassId: clsA8Cap.id }),
        /Truncated/i,
        "[A8 Fail-Closed #2 Path 1] Unscoped per-student >=20 must fail closed"
      );
      LmsHelpers.openClassDrawer = async () => {};
      LmsHelpers.switchDrawerTab = async () => {};
      try {
        await assert.rejects(
          fetchSingleLmsClassGqlInAdminSession(mockVmPage, "VT-C4K-A8CAP", {
            lmsClassId: clsA8Cap.id,
          }),
          /Truncated/i,
          "[A8 Fail-Closed #2 Path 2] Single-class Playwright unscoped per-student >=20 must fail closed"
        );
      } finally {
        LmsHelpers.openClassDrawer = origOpenDrawer;
        LmsHelpers.switchDrawerTab = origSwitchTab;
      }
      resetAdminScanProgressForTest();
      const pwA8Cap = await runViaPlaywrightMulti(() =>
        scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-A8CAP",
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        })
      );
      assert.strictEqual(pwA8Cap.success, false);
      const rowA8Cap = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-A8CAP"
      )!;
      assert.strictEqual(rowA8Cap.spckAudit.dataUnavailable, true);
      assert.match(rowA8Cap.spckAudit.dataUnavailableReason || "", /Truncated/i);
      assert.strictEqual(rowA8Cap.spckAudit.totalMissingUploads, 0);
    }
    console.log("  -> PASS [A8]");

    // =========================================================================
    // [A8-V3925] Audit v3.9.24 A8 edge cases across ALL 3 paths (`Node`, `Web`, `Web-batch`):
    //            1) `statusDeleted`: `{ status: "DELETED", isDeleted: null }` must NOT count as active!
    //            2) `idVsNumber`: active conflict -> `dataUnavailable: true`, `totalMissingUploads: 0` (soft-deleted ignored)
    //            3) `incompleteRoster`: unlisted student in initial 20 OR `numberOfStudents > roster` -> fail-closed!
    // =========================================================================
    console.log("\n[A8-V3925] Kiểm tra 3 ca biên A8 (statusDeleted, idVsNumber, incompleteRoster) qua cả 3 đường đọc...");
    {
      // 1) `statusDeleted`: status === "DELETED", isDeleted === null -> excluded from active uploads!
      assert.strictEqual(isAdminSpckWorkDeleted({ status: "DELETED", isDeleted: null }), true);
      assert.strictEqual(isAdminSpckWorkDeleted({ status: "deleted", isDeleted: undefined }), true);
      assert.strictEqual(isAdminSpckWorkDeleted({ status: "SUBMITTED", isDeleted: "true" }), true);
      assert.strictEqual(isAdminSpckWorkDeleted({ status: "SUBMITTED", isDeleted: null }), false);

      const studentsDel = makeStudents("SDEL", 7);
      const clsDel = buildClassPayload({
        lmsClassId: "lms_a8_status_del",
        classCode: "VT-C4K-A8DEL",
        students: studentsDel,
        occurredCount: 14,
      });
      const worksDel: any[] = buildWorksForSessions({
        lmsClassId: clsDel.id,
        students: studentsDel,
        sessions: [12, 13, 14],
      });
      // Mark 21st work (B14, student #7) as status="DELETED", isDeleted=null
      worksDel[worksDel.length - 1].status = "DELETED";
      worksDel[worksDel.length - 1].isDeleted = null;

      state.classesById.set(clsDel.id, clsDel);
      state.worksByClassId.set(clsDel.id, worksDel);
      state.worksModeByClassId.set(clsDel.id, "ok");

      // Path 1 (Node): scanAdminCenterClasses
      resetAdminScanProgressForTest();
      const delScanNode = await scanAdminCenterClasses({
        scope: "SINGLE_CLASS",
        classCode: "VT-C4K-A8DEL",
        includeMakeup: false,
        teachingDeps: teachingDeps as any,
      });
      assert.strictEqual(delScanNode.success, true);
      const rowDelNode = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-A8DEL"
      )!;
      assert.strictEqual(rowDelNode.spckAudit.dataUnavailable, false);
      assert.strictEqual(rowDelNode.spckAudit.slots["14"].uploadedCount, 6, "[statusDeleted Node] B14 must count 6 active, NOT 7!");
      assert.strictEqual(rowDelNode.spckAudit.totalMissingUploads, 1);
      assert.deepStrictEqual(rowDelNode.spckAudit.slots["14"].missingUploadStudents, [studentsDel[6].fullName]);

      // Path 2 (Single-class Web VM): reads 21 raw works -> audit excludes status=DELETED
      LmsHelpers.openClassDrawer = async () => {};
      LmsHelpers.switchDrawerTab = async () => {};
      try {
        const delWebSingle = await fetchSingleLmsClassGqlInAdminSession(
          mockVmPage,
          "VT-C4K-A8DEL",
          { lmsClassId: clsDel.id }
        );
        assert.strictEqual(delWebSingle.studentWorks.length, 21);
        const delAuditWeb = computeAdminClassAudits({
          centerCode: "205ALHP",
          rawClassMeta: { classCode: "VT-C4K-A8DEL", lmsClassId: clsDel.id },
          classByIdData: delWebSingle.classByIdData,
          submissionGqlData: null,
          studentWorks: delWebSingle.studentWorks,
        });
        const delSpckWeb = JSON.parse(delAuditWeb.spckAuditJson);
        assert.strictEqual(delSpckWeb.slots["14"].uploadedCount, 6, "[statusDeleted Web] B14 must count 6!");
        assert.strictEqual(delSpckWeb.totalMissingUploads, 1);
      } finally {
        LmsHelpers.openClassDrawer = origOpenDrawer;
        LmsHelpers.switchDrawerTab = origSwitchTab;
      }

      // Path 3 (Multi-class Web-batch VM):
      resetAdminScanProgressForTest();
      const delScanBatch = await runViaPlaywrightMulti(() =>
        scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-A8DEL",
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        })
      );
      assert.strictEqual(delScanBatch.success, true);
      const rowDelBatch = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-A8DEL"
      )!;
      assert.strictEqual(rowDelBatch.spckAudit.slots["14"].uploadedCount, 6, "[statusDeleted Web-batch] B14 must count 6!");
      assert.strictEqual(rowDelBatch.spckAudit.totalMissingUploads, 1);

      // 2) `idVsNumber`: work #21 has classSessionId=S14 & classSessionNumber=13 -> dataUnavailable=true across ALL 3 paths!
      const studentsIdNum = makeStudents("IDN", 7);
      const clsIdNum = buildClassPayload({
        lmsClassId: "lms_a8_id_vs_num",
        classCode: "VT-C4K-A8IDN",
        students: studentsIdNum,
        occurredCount: 14,
      });
      const worksIdNum = buildWorksForSessions({
        lmsClassId: clsIdNum.id,
        students: studentsIdNum,
        sessions: [12, 13, 14],
      });
      worksIdNum[worksIdNum.length - 1].classSessionNumber = 13; // conflicts with classSessionId (slot 14)!

      state.classesById.set(clsIdNum.id, clsIdNum);
      state.worksByClassId.set(clsIdNum.id, worksIdNum);
      state.worksModeByClassId.set(clsIdNum.id, "ok");

      const kpiBeforeIdNum = buildAdminOverviewResponse({ includeMakeup: false }).kpis.spckAuditIssuesCount;

      // Path 1 (Node):
      resetAdminScanProgressForTest();
      await scanAdminCenterClasses({
        scope: "SINGLE_CLASS",
        classCode: "VT-C4K-A8IDN",
        includeMakeup: false,
        teachingDeps: teachingDeps as any,
      });
      const ovIdNumNode = buildAdminOverviewResponse({ includeMakeup: false });
      const rowIdNumNode = ovIdNumNode.classes.find((c) => c.classCode === "VT-C4K-A8IDN")!;
      assert.strictEqual(rowIdNumNode.spckAudit.dataUnavailable, true, "[idVsNumber Node] MUST mark dataUnavailable=true");
      assert.match(rowIdNumNode.spckAudit.dataUnavailableReason || "", /Session Conflict/i);
      assert.strictEqual(rowIdNumNode.spckAudit.slots["14"].uploadedCount, 0);
      assert.strictEqual(rowIdNumNode.spckAudit.totalMissingUploads, 0);
      assert.strictEqual(ovIdNumNode.kpis.spckAuditIssuesCount, kpiBeforeIdNum, "[idVsNumber] Must NOT inflate spckAuditIssuesCount");

      // Path 2 (Single-class Web VM):
      LmsHelpers.openClassDrawer = async () => {};
      LmsHelpers.switchDrawerTab = async () => {};
      try {
        const idNumWeb = await fetchSingleLmsClassGqlInAdminSession(
          mockVmPage,
          "VT-C4K-A8IDN",
          { lmsClassId: clsIdNum.id }
        );
        const idNumAuditWeb = computeAdminClassAudits({
          centerCode: "205ALHP",
          rawClassMeta: { classCode: "VT-C4K-A8IDN", lmsClassId: clsIdNum.id },
          classByIdData: idNumWeb.classByIdData,
          submissionGqlData: null,
          studentWorks: idNumWeb.studentWorks,
        });
        const idNumSpckWeb = JSON.parse(idNumAuditWeb.spckAuditJson);
        assert.strictEqual(idNumSpckWeb.dataUnavailable, true, "[idVsNumber Web] MUST mark dataUnavailable=true");
        assert.strictEqual(idNumSpckWeb.totalMissingUploads, 0);
      } finally {
        LmsHelpers.openClassDrawer = origOpenDrawer;
        LmsHelpers.switchDrawerTab = origSwitchTab;
      }

      // Path 3 (Multi-class Web-batch VM):
      resetAdminScanProgressForTest();
      await runViaPlaywrightMulti(() =>
        scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-A8IDN",
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        })
      );
      const rowIdNumBatch = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-A8IDN"
      )!;
      assert.strictEqual(rowIdNumBatch.spckAudit.dataUnavailable, true, "[idVsNumber Web-batch] MUST mark dataUnavailable=true");
      assert.strictEqual(rowIdNumBatch.spckAudit.totalMissingUploads, 0);

      // Stale foreign slotId while live slot 14 exists -> ALSO conflict!
      const staleSlotWorks = buildWorksForSessions({
        lmsClassId: clsIdNum.id,
        students: studentsIdNum,
        sessions: [12, 13, 14],
      });
      staleSlotWorks[staleSlotWorks.length - 1].classSessionId = "stale_foreign_slot_14";
      const staleAudit = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-C4K-A8IDN", lmsClassId: clsIdNum.id },
        classByIdData: clsIdNum,
        submissionGqlData: null,
        studentWorks: staleSlotWorks,
      });
      assert.strictEqual(JSON.parse(staleAudit.spckAuditJson).dataUnavailable, true, "[idVsNumber stale slotId] Must fail closed");

      // Soft-deleted conflicting historical work alongside valid active works -> MUST NOT trigger false conflict!
      const worksWithSoftDelConflict: any[] = [
        ...buildWorksForSessions({
          lmsClassId: clsIdNum.id,
          students: studentsIdNum,
          sessions: [12, 13, 14],
        }),
        {
          id: "work_soft_del_conflict",
          status: "DELETED",
          studentId: studentsIdNum[6].id,
          classSessionId: `${clsIdNum.id}_slot_14`,
          classSessionNumber: 13,
          classId: clsIdNum.id,
          isDeleted: null,
          latestData: { title: "Old deleted conflict", comment: "" },
        },
      ];
      const softDelConflictAudit = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-C4K-A8IDN", lmsClassId: clsIdNum.id },
        classByIdData: clsIdNum,
        submissionGqlData: null,
        studentWorks: worksWithSoftDelConflict,
      });
      const softDelConflictSpck = JSON.parse(softDelConflictAudit.spckAuditJson);
      assert.strictEqual(softDelConflictSpck.dataUnavailable, false, "[idVsNumber soft-deleted] Historical deleted conflict must NOT block valid active audit!");
      assert.strictEqual(softDelConflictSpck.slots["14"].uploadedCount, 7);
      assert.strictEqual(softDelConflictSpck.totalMissingUploads, 0);

      // 3A) `incompleteRoster` (exact Kiem_tra_A8.mjs repro): 6 students in payload.students (A7 omitted
      //     from students & attendance), A7 appears in initial 20 works (B12/B13) + work #21 (B14, classSessionId="")
      //     -> ALL 3 paths (`Node`, `Web`, `Web-batch`) MUST fail closed!
      const all7Inc = makeStudents("INC", 7);
      const only6Inc = all7Inc.slice(0, 6);
      const clsInc = buildClassPayload({
        lmsClassId: "lms_a8_inc_roster",
        classCode: "VT-C4K-A8INC",
        students: only6Inc, // A7 omitted from BOTH students and studentAttendance!
        occurredCount: 14,
      });
      const worksInc21 = buildWorksForSessions({
        lmsClassId: clsInc.id,
        students: all7Inc,
        sessions: [12, 13, 14],
      });
      worksInc21[worksInc21.length - 1].classSessionId = ""; // A7's B14 work (#21) has empty classSessionId!
      state.classesById.set(clsInc.id, clsInc);
      state.worksByClassId.set(clsInc.id, worksInc21);
      state.worksModeByClassId.set(clsInc.id, "ok");

      // Direct lmsHttpClient contract check
      const incScope = extractSpckScopeFromClassPayload(clsInc);
      assert.strictEqual(incScope.studentIds.length, 6);
      const incDirect = await lmsHttpClient.findAllStudentWorks("ADMIN", clsInc.id, incScope);
      assert.strictEqual(incDirect.works, null, "[incompleteRoster direct] MUST fail closed with works=null!");
      assert.strictEqual(incDirect.truncated, true);
      assert.match(String(incDirect.error || ""), /Truncated|chưa đầy đủ/i);

      // Path 1a (Node single): rejects with Truncated
      await assert.rejects(
        fetchSingleLmsClassViaAdminApi("VT-C4K-A8INC", { lmsClassId: clsInc.id }),
        /Truncated|chưa đầy đủ/i,
        "[incompleteRoster Path 1a] Must reject on unlisted student in 20-cap!"
      );

      // Path 1b (Node scan): dataUnavailable=true, totalMissingUploads=0
      resetAdminScanProgressForTest();
      const incScanNode = await scanAdminCenterClasses({
        scope: "SINGLE_CLASS",
        classCode: "VT-C4K-A8INC",
        includeMakeup: false,
        teachingDeps: teachingDeps as any,
      });
      assert.strictEqual(incScanNode.success, false);
      const rowIncNode = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-A8INC"
      )!;
      assert.strictEqual(rowIncNode.spckAudit.dataUnavailable, true, "[incompleteRoster Node] MUST set dataUnavailable=true");
      assert.strictEqual(rowIncNode.spckAudit.slots["14"].uploadedCount, 0);
      assert.strictEqual(rowIncNode.spckAudit.totalMissingUploads, 0);

      // Path 2 (Single-class Web VM): rejects with Truncated
      LmsHelpers.openClassDrawer = async () => {};
      LmsHelpers.switchDrawerTab = async () => {};
      try {
        await assert.rejects(
          fetchSingleLmsClassGqlInAdminSession(mockVmPage, "VT-C4K-A8INC", {
            lmsClassId: clsInc.id,
          }),
          /Truncated|chưa đầy đủ/i,
          "[incompleteRoster Path 2 Web] Must fail closed!"
        );
      } finally {
        LmsHelpers.openClassDrawer = origOpenDrawer;
        LmsHelpers.switchDrawerTab = origSwitchTab;
      }

      // Path 3 (Multi-class Web-batch VM): dataUnavailable=true, totalMissingUploads=0
      const clsIncPw = buildClassPayload({
        lmsClassId: "lms_a8_inc_roster_pw",
        classCode: "VT-C4K-A8INCP",
        students: only6Inc,
        occurredCount: 14,
      });
      const worksIncPw = buildWorksForSessions({
        lmsClassId: clsIncPw.id,
        students: all7Inc,
        sessions: [12, 13, 14],
      });
      worksIncPw[worksIncPw.length - 1].classSessionId = "";
      state.classesById.set(clsIncPw.id, clsIncPw);
      state.worksByClassId.set(clsIncPw.id, worksIncPw);
      state.worksModeByClassId.set(clsIncPw.id, "ok");

      resetAdminScanProgressForTest();
      const incScanPw = await runViaPlaywrightMulti(() =>
        scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-A8INCP",
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        })
      );
      assert.strictEqual(incScanPw.success, false);
      const rowIncPw = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-A8INCP"
      )!;
      assert.strictEqual(rowIncPw.spckAudit.dataUnavailable, true, "[incompleteRoster Web-batch] MUST set dataUnavailable=true");
      assert.strictEqual(rowIncPw.spckAudit.totalMissingUploads, 0);

      // 3B) `incompleteRoster` via `numberOfStudents` (missing 7th student NOT in first 20 items, only at #21!)
      const clsCountMismatch: any = buildClassPayload({
        lmsClassId: "lms_a8_count_mis",
        classCode: "VT-C4K-A8CNT",
        students: only6Inc,
        occurredCount: 14,
      });
      clsCountMismatch.numberOfStudents = 7; // authoritative count says 7, roster only returned 6!
      const worksOnly6First20: MockWork[] = [
        ...buildWorksForSessions({
          lmsClassId: clsCountMismatch.id,
          students: only6Inc,
          sessions: [12, 13, 14], // 18 works for A1..A6
        }),
        {
          id: "extra_a1_del1",
          status: "DELETED",
          studentId: only6Inc[0].id,
          classSessionId: `${clsCountMismatch.id}_slot_12`,
          classSessionNumber: 12,
          classId: clsCountMismatch.id,
          isDeleted: "true",
          latestData: { title: "Del1", comment: "" },
        },
        {
          id: "extra_a2_del2",
          status: "DELETED",
          studentId: only6Inc[1].id,
          classSessionId: `${clsCountMismatch.id}_slot_12`,
          classSessionNumber: 12,
          classId: clsCountMismatch.id,
          isDeleted: "true",
          latestData: { title: "Del2", comment: "" },
        },
        // 21st item is A7 (not in first 20 items!)
        {
          id: "hidden_a7_21",
          status: "SUBMITTED",
          studentId: all7Inc[6].id,
          classSessionId: "",
          classSessionNumber: 14,
          classId: clsCountMismatch.id,
          isDeleted: "false",
          latestData: { title: "A7 Hidden", comment: "OK", thumbnail: "https://resources.mindx.edu.vn/t.png" },
        },
      ];
      state.classesById.set(clsCountMismatch.id, clsCountMismatch);
      state.worksByClassId.set(clsCountMismatch.id, worksOnly6First20);
      state.worksModeByClassId.set(clsCountMismatch.id, "ok");

      assert.strictEqual(extractSpckScopeFromClassPayload(clsCountMismatch).expectedMinStudentCount, 7);
      // Path 1 (Node):
      await assert.rejects(
        fetchSingleLmsClassViaAdminApi("VT-C4K-A8CNT", { lmsClassId: clsCountMismatch.id }),
        /Truncated|6\/7/i,
        "[incompleteRoster numberOfStudents Path 1] Must fail closed!"
      );
      // Path 2 (Web):
      LmsHelpers.openClassDrawer = async () => {};
      LmsHelpers.switchDrawerTab = async () => {};
      try {
        await assert.rejects(
          fetchSingleLmsClassGqlInAdminSession(mockVmPage, "VT-C4K-A8CNT", {
            lmsClassId: clsCountMismatch.id,
          }),
          /Truncated|6\/7/i,
          "[incompleteRoster numberOfStudents Path 2] Must fail closed!"
        );
      } finally {
        LmsHelpers.openClassDrawer = origOpenDrawer;
        LmsHelpers.switchDrawerTab = origSwitchTab;
      }
      // Path 3 (Web-batch):
      resetAdminScanProgressForTest();
      const cntScanPw = await runViaPlaywrightMulti(() =>
        scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-A8CNT",
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        })
      );
      assert.strictEqual(cntScanPw.success, false);
      const rowCntPw = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-A8CNT"
      )!;
      assert.strictEqual(rowCntPw.spckAudit.dataUnavailable, true);
      assert.match(rowCntPw.spckAudit.dataUnavailableReason || "", /6\/7|chưa đầy đủ/i);
      assert.strictEqual(rowCntPw.spckAudit.totalMissingUploads, 0);
    }
    console.log("  -> PASS [A8-V3925]");

    // =========================================================================
    // [B7-V3926] Unlisted-student parity across ALL 3 read paths + computeAdminClassAudits:
    //            B7a (`adminSmall`: < 20 active work from unlisted student) + negative guards
    //            B7b (`admin21`: >= 20 without numberOfStudents, #21 unlisted in Session 14)
    // =========================================================================
    console.log("\n[B7-V3926] Kiểm tra B7a (adminSmall < 20) & B7b (admin21 >= 20 không có numberOfStudents) trên cả 3 đường đọc...");
    {
      const all7B7 = makeStudents("B7S", 7);
      const only6B7 = all7B7.slice(0, 6);

      // ── B7a: 6 listed students, 7 active works in S14 (< 20 fast-path) ──
      const clsB7aNode = buildClassPayload({
        lmsClassId: "lms_b7a_small_node",
        classCode: "VT-C4K-B7AN",
        students: only6B7,
        occurredCount: 14,
      });
      const worksB7a7 = buildWorksForSessions({
        lmsClassId: clsB7aNode.id,
        students: all7B7,
        sessions: [14],
      });
      state.classesById.set(clsB7aNode.id, clsB7aNode);
      state.worksByClassId.set(clsB7aNode.id, worksB7a7);
      state.worksModeByClassId.set(clsB7aNode.id, "ok");

      // Direct lmsHttpClient Case 4 (class-wide < 20) & Case 3 (single-session < 20)
      const b7aScope = extractSpckScopeFromClassPayload(clsB7aNode);
      assert.strictEqual(b7aScope.studentIds.length, 6);
      const b7aDirectC4 = await lmsHttpClient.findAllStudentWorks("ADMIN", clsB7aNode.id, b7aScope);
      assert.strictEqual(b7aDirectC4.works, null, "[B7a direct C4] MUST fail closed when active work belongs to unlisted student!");
      assert.strictEqual(b7aDirectC4.truncated, false);
      assert.match(String(b7aDirectC4.error || ""), /Incomplete Roster|ngoài danh sách/i);

      const b7aDirectC3 = await lmsHttpClient.findAllStudentWorks("ADMIN", clsB7aNode.id, {
        classSessionId: `${clsB7aNode.id}_slot_14`,
        studentIds: b7aScope.studentIds,
      });
      assert.strictEqual(b7aDirectC3.works, null, "[B7a direct C3] MUST fail closed when active work belongs to unlisted student!");
      assert.match(String(b7aDirectC3.error || ""), /Incomplete Roster|ngoài danh sách/i);

      // Path 1a (Node single): rejects
      await assert.rejects(
        fetchSingleLmsClassViaAdminApi("VT-C4K-B7AN", { lmsClassId: clsB7aNode.id }),
        /Incomplete Roster|ngoài danh sách/i,
        "[B7a Path 1a Node] Must reject unlisted active student under 20!"
      );

      // Path 1b (Node scan): dataUnavailable=true, totalMissingUploads=0
      resetAdminScanProgressForTest();
      const b7aScanNode = await scanAdminCenterClasses({
        scope: "SINGLE_CLASS",
        classCode: "VT-C4K-B7AN",
        includeMakeup: false,
        teachingDeps: teachingDeps as any,
      });
      assert.strictEqual(b7aScanNode.success, false);
      const rowB7aNode = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-B7AN"
      )!;
      assert.strictEqual(rowB7aNode.spckAudit.dataUnavailable, true, "[B7a Node scan] dataUnavailable must be true");
      assert.strictEqual(rowB7aNode.spckAudit.slots["14"].uploadedCount, 0);
      assert.strictEqual(rowB7aNode.spckAudit.totalMissingUploads, 0);

      // Path 2 (Single-class Playwright VM): rejects
      LmsHelpers.openClassDrawer = async () => {};
      LmsHelpers.switchDrawerTab = async () => {};
      try {
        await assert.rejects(
          fetchSingleLmsClassGqlInAdminSession(mockVmPage, "VT-C4K-B7AN", {
            lmsClassId: clsB7aNode.id,
          }),
          /Incomplete Roster|ngoài danh sách/i,
          "[B7a Path 2 Single Web] Must reject unlisted active student under 20!"
        );
      } finally {
        LmsHelpers.openClassDrawer = origOpenDrawer;
        LmsHelpers.switchDrawerTab = origSwitchTab;
      }

      // Path 3 (Multi-class Playwright VM batch): dataUnavailable=true, totalMissingUploads=0
      const clsB7aPw = buildClassPayload({
        lmsClassId: "lms_b7a_small_pw",
        classCode: "VT-C4K-B7AP",
        students: only6B7,
        occurredCount: 14,
      });
      state.classesById.set(clsB7aPw.id, clsB7aPw);
      state.worksByClassId.set(
        clsB7aPw.id,
        buildWorksForSessions({
          lmsClassId: clsB7aPw.id,
          students: all7B7,
          sessions: [14],
        })
      );
      state.worksModeByClassId.set(clsB7aPw.id, "ok");

      resetAdminScanProgressForTest();
      const b7aScanPw = await runViaPlaywrightMulti(() =>
        scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-B7AP",
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        })
      );
      assert.strictEqual(b7aScanPw.success, false);
      const rowB7aPw = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-B7AP"
      )!;
      assert.strictEqual(rowB7aPw.spckAudit.dataUnavailable, true, "[B7a Batch Web] dataUnavailable must be true");
      assert.strictEqual(rowB7aPw.spckAudit.slots["14"].uploadedCount, 0);
      assert.strictEqual(rowB7aPw.spckAudit.totalMissingUploads, 0);

      // Direct computeAdminClassAudits defense-in-depth (even if works passed without worksError)
      const directB7aAudit = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-C4K-B7AN", lmsClassId: clsB7aNode.id },
        classByIdData: clsB7aNode,
        submissionGqlData: null,
        studentWorks: worksB7a7,
      });
      const directB7aSpck = JSON.parse(directB7aAudit.spckAuditJson);
      assert.strictEqual(directB7aSpck.dataUnavailable, true, "[B7a computeAdminClassAudits] defense-in-depth must set dataUnavailable=true");
      assert.strictEqual(directB7aSpck.totalMissingUploads, 0);
      assert.strictEqual(directB7aSpck.slots["14"].uploadedCount, 0);

      // B7a Negative Guard 1: Soft-deleted works from unlisted 7th student on < 20 MUST NOT trigger false positive!
      const clsB7aSoftDel = buildClassPayload({
        lmsClassId: "lms_b7a_softdel_ok",
        classCode: "VT-C4K-B7ASD",
        students: only6B7,
        occurredCount: 14,
      });
      const worksB7aSoftDel: MockWork[] = [
        ...buildWorksForSessions({
          lmsClassId: clsB7aSoftDel.id,
          students: only6B7,
          sessions: [14],
        }),
        {
          id: "unlisted_deleted_bool",
          status: "SUBMITTED",
          studentId: all7B7[6].id,
          classSessionId: `${clsB7aSoftDel.id}_slot_14`,
          classSessionNumber: 14,
          classId: clsB7aSoftDel.id,
          isDeleted: "true",
          latestData: { title: "Old Deleted", comment: "" },
        },
        {
          id: "unlisted_deleted_status",
          status: "DELETED",
          studentId: "stu_unlisted_old_8",
          classSessionId: `${clsB7aSoftDel.id}_slot_14`,
          classSessionNumber: 14,
          classId: clsB7aSoftDel.id,
          isDeleted: "false",
          latestData: { title: "Old Status Deleted", comment: "" },
        },
      ];
      state.classesById.set(clsB7aSoftDel.id, clsB7aSoftDel);
      state.worksByClassId.set(clsB7aSoftDel.id, worksB7aSoftDel);
      state.worksModeByClassId.set(clsB7aSoftDel.id, "ok");

      const b7aSoftNode = await fetchSingleLmsClassViaAdminApi("VT-C4K-B7ASD", {
        lmsClassId: clsB7aSoftDel.id,
      });
      assert.strictEqual(b7aSoftNode.studentWorks.length, 8, "[B7a Guard SoftDel Node] Must succeed");
      LmsHelpers.openClassDrawer = async () => {};
      LmsHelpers.switchDrawerTab = async () => {};
      try {
        const b7aSoftSingle = await fetchSingleLmsClassGqlInAdminSession(
          mockVmPage,
          "VT-C4K-B7ASD",
          { lmsClassId: clsB7aSoftDel.id }
        );
        assert.strictEqual(b7aSoftSingle.studentWorks.length, 8, "[B7a Guard SoftDel Single] Must succeed");
      } finally {
        LmsHelpers.openClassDrawer = origOpenDrawer;
        LmsHelpers.switchDrawerTab = origSwitchTab;
      }
      resetAdminScanProgressForTest();
      const b7aSoftScanPw = await runViaPlaywrightMulti(() =>
        scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-B7ASD",
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        })
      );
      assert.strictEqual(b7aSoftScanPw.success, true, "[B7a Guard SoftDel Batch] Must succeed");
      const rowB7aSoft = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-B7ASD"
      )!;
      assert.strictEqual(rowB7aSoft.spckAudit.dataUnavailable, false);
      assert.strictEqual(rowB7aSoft.spckAudit.slots["14"].uploadedCount, 6);

      // B7a Negative Guard 2: Former/inactive student (`activeInClass: false`) in cls.students with active work MUST NOT trigger false positive!
      const clsB7aInactive = buildClassPayload({
        lmsClassId: "lms_b7a_inactive_ok",
        classCode: "VT-C4K-B7AIN",
        students: only6B7,
        occurredCount: 14,
      });
      clsB7aInactive.students.push({
        activeInClass: false,
        student: { id: all7B7[6].id, fullName: all7B7[6].fullName },
      });
      const worksB7aInactive = buildWorksForSessions({
        lmsClassId: clsB7aInactive.id,
        students: all7B7,
        sessions: [14],
      });
      state.classesById.set(clsB7aInactive.id, clsB7aInactive);
      state.worksByClassId.set(clsB7aInactive.id, worksB7aInactive);
      state.worksModeByClassId.set(clsB7aInactive.id, "ok");

      const b7aInactNode = await fetchSingleLmsClassViaAdminApi("VT-C4K-B7AIN", {
        lmsClassId: clsB7aInactive.id,
      });
      assert.strictEqual(b7aInactNode.studentWorks.length, 7, "[B7a Guard Inactive Node] Must succeed");
      const b7aInactAudit = JSON.parse(
        computeAdminClassAudits({
          centerCode: "205ALHP",
          rawClassMeta: { classCode: "VT-C4K-B7AIN", lmsClassId: clsB7aInactive.id },
          classByIdData: clsB7aInactive,
          submissionGqlData: null,
          studentWorks: worksB7aInactive,
        }).spckAuditJson
      );
      assert.strictEqual(b7aInactAudit.dataUnavailable, false, "[B7a Guard Inactive] Must not fail closed for known inactive student");
      assert.strictEqual(b7aInactAudit.slots["14"].uploadedCount, 6);

      // ── B7b: 6 listed students, NO numberOfStudents, 20 works from the 6 listed + #21 unlisted in S14 ──
      const clsB7b: any = buildClassPayload({
        lmsClassId: "lms_b7b_admin21",
        classCode: "VT-C4K-B7B21",
        students: only6B7,
        occurredCount: 14,
      });
      delete clsB7b.numberOfStudents;
      const worksB7b21: MockWork[] = [
        ...buildWorksForSessions({
          lmsClassId: clsB7b.id,
          students: only6B7,
          sessions: [12, 13, 14], // 18 works from the 6 listed students
        }),
        {
          id: "b7b_del_1",
          status: "DELETED",
          studentId: only6B7[0].id,
          classSessionId: `${clsB7b.id}_slot_12`,
          classSessionNumber: 12,
          classId: clsB7b.id,
          isDeleted: "true",
          latestData: { title: "Del1", comment: "" },
        },
        {
          id: "b7b_del_2",
          status: "DELETED",
          studentId: only6B7[1].id,
          classSessionId: `${clsB7b.id}_slot_12`,
          classSessionNumber: 12,
          classId: clsB7b.id,
          isDeleted: "true",
          latestData: { title: "Del2", comment: "" },
        },
        // Work #21 (past initial 20-cap!): unlisted 7th student WITH valid S14 classSessionId
        {
          id: "b7b_unlisted_s14_21",
          status: "SUBMITTED",
          studentId: all7B7[6].id,
          classSessionId: `${clsB7b.id}_slot_14`,
          classSessionNumber: 14,
          classId: clsB7b.id,
          isDeleted: "false",
          latestData: {
            title: "Unlisted S14 #21",
            comment: "OK",
            thumbnail: "https://resources.mindx.edu.vn/t.png",
          },
        },
      ];
      state.classesById.set(clsB7b.id, clsB7b);
      state.worksByClassId.set(clsB7b.id, worksB7b21);
      state.worksModeByClassId.set(clsB7b.id, "ok");

      assert.strictEqual(extractSpckScopeFromClassPayload(clsB7b).expectedMinStudentCount, undefined);

      // Path 1a (Node single): rejects with Truncated
      await assert.rejects(
        fetchSingleLmsClassViaAdminApi("VT-C4K-B7B21", { lmsClassId: clsB7b.id }),
        /Truncated|chưa đầy đủ/i,
        "[B7b Path 1a Node] Must reject unlisted #21 in Session 14 without numberOfStudents!"
      );

      // Path 1b (Node scan): dataUnavailable=true, totalMissingUploads=0
      resetAdminScanProgressForTest();
      const b7bScanNode = await scanAdminCenterClasses({
        scope: "SINGLE_CLASS",
        classCode: "VT-C4K-B7B21",
        includeMakeup: false,
        teachingDeps: teachingDeps as any,
      });
      assert.strictEqual(b7bScanNode.success, false);
      const rowB7bNode = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-B7B21"
      )!;
      assert.strictEqual(rowB7bNode.spckAudit.dataUnavailable, true, "[B7b Node scan] dataUnavailable must be true");
      assert.strictEqual(rowB7bNode.spckAudit.totalMissingUploads, 0);

      // Path 2 (Single-class Playwright VM): rejects with Truncated!
      LmsHelpers.openClassDrawer = async () => {};
      LmsHelpers.switchDrawerTab = async () => {};
      try {
        await assert.rejects(
          fetchSingleLmsClassGqlInAdminSession(mockVmPage, "VT-C4K-B7B21", {
            lmsClassId: clsB7b.id,
          }),
          /Truncated|chưa đầy đủ/i,
          "[B7b Path 2 Single Web] Must reject unlisted #21 in Session 14 without numberOfStudents!"
        );
      } finally {
        LmsHelpers.openClassDrawer = origOpenDrawer;
        LmsHelpers.switchDrawerTab = origSwitchTab;
      }

      // Path 3 (Multi-class Playwright VM batch): fresh classCode -> dataUnavailable=true, totalMissingUploads=0!
      const clsB7bPw: any = buildClassPayload({
        lmsClassId: "lms_b7b_admin21_pw",
        classCode: "VT-C4K-B7BPW",
        students: only6B7,
        occurredCount: 14,
      });
      delete clsB7bPw.numberOfStudents;
      const worksB7bPw: MockWork[] = [
        ...buildWorksForSessions({
          lmsClassId: clsB7bPw.id,
          students: only6B7,
          sessions: [12, 13, 14],
        }),
        {
          id: "b7bpw_del_1",
          status: "DELETED",
          studentId: only6B7[0].id,
          classSessionId: `${clsB7bPw.id}_slot_12`,
          classSessionNumber: 12,
          classId: clsB7bPw.id,
          isDeleted: "true",
          latestData: { title: "Del1", comment: "" },
        },
        {
          id: "b7bpw_del_2",
          status: "DELETED",
          studentId: only6B7[1].id,
          classSessionId: `${clsB7bPw.id}_slot_12`,
          classSessionNumber: 12,
          classId: clsB7bPw.id,
          isDeleted: "true",
          latestData: { title: "Del2", comment: "" },
        },
        {
          id: "b7bpw_unlisted_s14_21",
          status: "SUBMITTED",
          studentId: all7B7[6].id,
          classSessionId: `${clsB7bPw.id}_slot_14`,
          classSessionNumber: 14,
          classId: clsB7bPw.id,
          isDeleted: "false",
          latestData: {
            title: "Unlisted S14 PW #21",
            comment: "OK",
            thumbnail: "https://resources.mindx.edu.vn/t.png",
          },
        },
      ];
      state.classesById.set(clsB7bPw.id, clsB7bPw);
      state.worksByClassId.set(clsB7bPw.id, worksB7bPw);
      state.worksModeByClassId.set(clsB7bPw.id, "ok");

      resetAdminScanProgressForTest();
      const b7bScanPw = await runViaPlaywrightMulti(() =>
        scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-B7BPW",
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        })
      );
      assert.strictEqual(b7bScanPw.success, false);
      const rowB7bPw = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-B7BPW"
      )!;
      assert.strictEqual(rowB7bPw.spckAudit.dataUnavailable, true, "[B7b Batch Web] dataUnavailable must be true");
      assert.strictEqual(rowB7bPw.spckAudit.slots["14"].uploadedCount, 0);
      assert.strictEqual(rowB7bPw.spckAudit.totalMissingUploads, 0);

      // B7b Extra Edge: Missing Slot 12 ID (`sessionScopeIncomplete: true`) while Slot 14 still exists -> STILL catches unlisted #21 in Slot 14 on ALL 3 paths!
      const clsB7bIncSlot: any = buildClassPayload({
        lmsClassId: "lms_b7b_incslot",
        classCode: "VT-C4K-B7BIS",
        students: only6B7,
        occurredCount: 14,
      });
      clsB7bIncSlot.slots[11]._id = "";
      clsB7bIncSlot.slots[11].id = "";
      const worksB7bIncSlot: MockWork[] = [
        ...buildWorksForSessions({
          lmsClassId: clsB7bIncSlot.id,
          students: only6B7,
          sessions: [12, 13, 14],
        }),
        {
          id: "b7bis_del_1",
          status: "DELETED",
          studentId: only6B7[0].id,
          classSessionId: `${clsB7bIncSlot.id}_slot_13`,
          classSessionNumber: 13,
          classId: clsB7bIncSlot.id,
          isDeleted: "true",
          latestData: { title: "Del1", comment: "" },
        },
        {
          id: "b7bis_del_2",
          status: "DELETED",
          studentId: only6B7[1].id,
          classSessionId: `${clsB7bIncSlot.id}_slot_13`,
          classSessionNumber: 13,
          classId: clsB7bIncSlot.id,
          isDeleted: "true",
          latestData: { title: "Del2", comment: "" },
        },
        {
          id: "b7bis_unlisted_s14_21",
          status: "SUBMITTED",
          studentId: all7B7[6].id,
          classSessionId: `${clsB7bIncSlot.id}_slot_14`,
          classSessionNumber: 14,
          classId: clsB7bIncSlot.id,
          isDeleted: "false",
          latestData: {
            title: "Unlisted S14 IncSlot #21",
            comment: "OK",
            thumbnail: "https://resources.mindx.edu.vn/t.png",
          },
        },
      ];
      state.classesById.set(clsB7bIncSlot.id, clsB7bIncSlot);
      state.worksByClassId.set(clsB7bIncSlot.id, worksB7bIncSlot);
      state.worksModeByClassId.set(clsB7bIncSlot.id, "ok");

      assert.strictEqual(extractSpckScopeFromClassPayload(clsB7bIncSlot).sessionScopeIncomplete, true);
      await assert.rejects(
        fetchSingleLmsClassViaAdminApi("VT-C4K-B7BIS", { lmsClassId: clsB7bIncSlot.id }),
        /Truncated|chưa đầy đủ/i,
        "[B7b IncSlot Node] Must still catch unlisted #21 in Slot 14 when Slot 12 ID is missing!"
      );
      LmsHelpers.openClassDrawer = async () => {};
      LmsHelpers.switchDrawerTab = async () => {};
      try {
        await assert.rejects(
          fetchSingleLmsClassGqlInAdminSession(mockVmPage, "VT-C4K-B7BIS", {
            lmsClassId: clsB7bIncSlot.id,
          }),
          /Truncated|chưa đầy đủ/i,
          "[B7b IncSlot Single Web] Must still catch unlisted #21 in Slot 14 when Slot 12 ID is missing!"
        );
      } finally {
        LmsHelpers.openClassDrawer = origOpenDrawer;
        LmsHelpers.switchDrawerTab = origSwitchTab;
      }
      resetAdminScanProgressForTest();
      const b7bIncScanPw = await runViaPlaywrightMulti(() =>
        scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-B7BIS",
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        })
      );
      assert.strictEqual(b7bIncScanPw.success, false);
      const rowB7bIncPw = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-B7BIS"
      )!;
      assert.strictEqual(rowB7bIncPw.spckAudit.dataUnavailable, true);
      assert.strictEqual(rowB7bIncPw.spckAudit.totalMissingUploads, 0);
    }
    console.log("  -> PASS [B7-V3926]");

    // =========================================================================
    // [R3-V3927] Audit v3.9.26 R3 Option 2 across ALL 3 read paths:
    //   - R3a (`sameSlot`): 6 active + 14 soft-deleted + #21 unlisted all in S14 -> fail-closed
    //   - R3c (`allActive`): 20 listed + #21 unlisted all active in S14 -> fail-closed
    //   - C2 (`splitSlots`): 6 active S14 + 14 soft-deleted S12 + #21 unlisted valid S14 -> fail-closed
    //   - R3b (`missingId`) + real 7-student class (`VT-C4K-GI34`-shaped): every single slot < 20 ->
    //     remains usable with `rosterCoverageWarning` across all 3 paths (0 false dataUnavailable),
    //     while authoritative `numberOfStudents` suppresses warning & allows verified 20-cap slot!
    // =========================================================================
    console.log("\n[R3-V3927] Kiểm tra R3a (sameSlot), R3c (allActive), C2 (splitSlots) fail-closed & R3b (Option 2 warning badge) trên cả 3 đường đọc...");
    {
      const all7R3 = makeStudents("R3S", 7);
      const only6R3 = all7R3.slice(0, 6);

      // 1) R3a (`sameSlot`), R3c (`allActive`), C2 (`splitSlots`) -> MUST fail closed on ALL 3 read paths!
      for (const variant of ["sameSlot", "allActive", "splitSlots"] as const) {
        const isAllActive = variant === "allActive";
        const code =
          variant === "sameSlot"
            ? "VT-C4K-R3A27"
            : variant === "allActive"
            ? "VT-C4K-R3C27"
            : "VT-C4K-C227";
        const lmsId = `lms_v3927_${variant}`;
        const everyone = isAllActive ? makeStudents("R3E", 21) : all7R3;
        const listed = everyone.slice(0, -1);
        const cls: any = buildClassPayload({
          lmsClassId: lmsId,
          classCode: code,
          students: listed,
          occurredCount: 14,
        });
        delete cls.numberOfStudents;

        const visible = buildWorksForSessions({
          lmsClassId: lmsId,
          students: listed,
          sessions: [14],
        });
        const oldDeleted: MockWork[] = Array.from({ length: 20 - listed.length }, (_, i) => ({
          ...visible[i % listed.length],
          id: `${variant}_old_${i}`,
          isDeleted: "true",
          status: "DELETED",
          classSessionId: `${lmsId}_slot_${variant === "sameSlot" ? 14 : 12}`,
          classSessionNumber: variant === "sameSlot" ? 14 : 12,
        }));
        const unlistedWork = buildWorksForSessions({
          lmsClassId: lmsId,
          students: everyone.slice(-1),
          sessions: [14],
        })[0];
        unlistedWork.id = `${variant}_not_in_roster`;
        const all21Works = [...visible, ...oldDeleted, unlistedWork];
        assert.strictEqual(all21Works.length, 21);

        state.classesById.set(lmsId, cls);
        state.worksByClassId.set(lmsId, all21Works);
        state.worksModeByClassId.set(lmsId, "ok");

        // Path 1a (Node single): rejects with [Truncated]
        await assert.rejects(
          fetchSingleLmsClassViaAdminApi(code, { lmsClassId: lmsId }),
          /Truncated|chưa đầy đủ/i,
          `[R3-V3927 ${variant} Node single] Must reject fail-closed!`
        );

        // Path 1b (Node scan): dataUnavailable=true, totalMissingUploads=0
        resetAdminScanProgressForTest();
        const nodeScan = await scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: code,
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        });
        assert.strictEqual(nodeScan.success, false, `[R3-V3927 ${variant} Node scan] success must be false`);
        const nodeRow = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
          (c) => c.classCode === code
        )!;
        assert.strictEqual(nodeRow.spckAudit.dataUnavailable, true, `[R3-V3927 ${variant} Node] dataUnavailable must be true`);
        assert.strictEqual(nodeRow.spckAudit.totalMissingUploads, 0);
        assert.strictEqual(nodeRow.spckAudit.rosterCoverageWarning, undefined);

        // Path 2 (Single-class Playwright VM): rejects with [Truncated]
        LmsHelpers.openClassDrawer = async () => {};
        LmsHelpers.switchDrawerTab = async () => {};
        try {
          await assert.rejects(
            fetchSingleLmsClassGqlInAdminSession(mockVmPage, code, { lmsClassId: lmsId }),
            /Truncated|chưa đầy đủ/i,
            `[R3-V3927 ${variant} Single Web] Must reject fail-closed!`
          );
        } finally {
          LmsHelpers.openClassDrawer = origOpenDrawer;
          LmsHelpers.switchDrawerTab = origSwitchTab;
        }

        // Path 3 (Multi-class Playwright VM batch): fresh class -> dataUnavailable=true, totalMissingUploads=0
        const pwCode = `${code}P`;
        const pwId = `${lmsId}_pw`;
        const pwCls: any = buildClassPayload({
          lmsClassId: pwId,
          classCode: pwCode,
          students: listed,
          occurredCount: 14,
        });
        delete pwCls.numberOfStudents;
        state.classesById.set(pwId, pwCls);
        state.worksByClassId.set(
          pwId,
          all21Works.map((w) => ({
            ...w,
            classId: pwId,
            classSessionId: String(w.classSessionId || "").replace(lmsId, pwId),
          }))
        );
        state.worksModeByClassId.set(pwId, "ok");

        resetAdminScanProgressForTest();
        const pwScan = await runViaPlaywrightMulti(() =>
          scanAdminCenterClasses({
            scope: "SINGLE_CLASS",
            classCode: pwCode,
            includeMakeup: false,
            teachingDeps: teachingDeps as any,
          })
        );
        assert.strictEqual(pwScan.success, false, `[R3-V3927 ${variant} Batch Web] success must be false`);
        const pwRow = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
          (c) => c.classCode === pwCode
        )!;
        assert.strictEqual(pwRow.spckAudit.dataUnavailable, true, `[R3-V3927 ${variant} Batch Web] dataUnavailable must be true`);
        assert.strictEqual(pwRow.spckAudit.totalMissingUploads, 0);
        assert.strictEqual(pwRow.spckAudit.rosterCoverageWarning, undefined);
      }

      // 2) R3b Option 2 — real 7-student class (`VT-C4K-GI34` shape: 7x3 = 21 works, 7/slot < 20, no numberOfStudents)
      //    MUST stay usable (21/21, 0 missing uploads) AND emit `rosterCoverageWarning` across ALL 3 paths!
      const clsGi34Like: any = buildClassPayload({
        lmsClassId: "lms_v3927_gi34_opt2",
        classCode: "VT-C4K-GI34OPT2",
        students: all7R3,
        occurredCount: 14,
      });
      delete clsGi34Like.numberOfStudents;
      const worksGi34Like = buildWorksForSessions({
        lmsClassId: clsGi34Like.id,
        students: all7R3,
        sessions: [12, 13, 14],
      });
      state.classesById.set(clsGi34Like.id, clsGi34Like);
      state.worksByClassId.set(clsGi34Like.id, worksGi34Like);
      state.worksModeByClassId.set(clsGi34Like.id, "ok");

      const gi34NodeSingle = await fetchSingleLmsClassViaAdminApi("VT-C4K-GI34OPT2", {
        lmsClassId: clsGi34Like.id,
      });
      assert.strictEqual(gi34NodeSingle.studentWorks.length, 21, "[R3b GI34 Node single] Must read 21/21");
      assert.match(
        gi34NodeSingle.worksRosterCoverageWarning || "",
        /vượt mốc 20|tổng sĩ số/i,
        "[R3b GI34 Node single] Must emit rosterCoverageWarning"
      );

      LmsHelpers.openClassDrawer = async () => {};
      LmsHelpers.switchDrawerTab = async () => {};
      try {
        const gi34WebSingle = await fetchSingleLmsClassGqlInAdminSession(
          mockVmPage,
          "VT-C4K-GI34OPT2",
          { lmsClassId: clsGi34Like.id }
        );
        assert.strictEqual(gi34WebSingle.studentWorks.length, 21, "[R3b GI34 Single Web] Must read 21/21");
        assert.match(
          gi34WebSingle.worksRosterCoverageWarning || "",
          /vượt mốc 20|tổng sĩ số/i,
          "[R3b GI34 Single Web] Must emit rosterCoverageWarning"
        );
      } finally {
        LmsHelpers.openClassDrawer = origOpenDrawer;
        LmsHelpers.switchDrawerTab = origSwitchTab;
      }

      resetAdminScanProgressForTest();
      const gi34NodeScan = await scanAdminCenterClasses({
        scope: "SINGLE_CLASS",
        classCode: "VT-C4K-GI34OPT2",
        includeMakeup: false,
        teachingDeps: teachingDeps as any,
      });
      assert.strictEqual(gi34NodeScan.success, true, "[R3b GI34 Node scan] Must succeed");
      const rowGi34Node = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-GI34OPT2"
      )!;
      assert.strictEqual(rowGi34Node.spckAudit.dataUnavailable, false);
      assert.strictEqual(rowGi34Node.spckAudit.slots["14"].uploadedCount, 7);
      assert.strictEqual(rowGi34Node.spckAudit.totalMissingUploads, 0);
      assert.match(
        rowGi34Node.spckAudit.rosterCoverageWarning || "",
        /vượt mốc 20|tổng sĩ số/i,
        "[R3b GI34 Node scan] Must persist rosterCoverageWarning in spckAudit"
      );

      // Batch Web path on fresh GI34-like class
      const clsGi34Pw: any = buildClassPayload({
        lmsClassId: "lms_v3927_gi34_opt2_pw",
        classCode: "VT-C4K-GI34P2",
        students: all7R3,
        occurredCount: 14,
      });
      delete clsGi34Pw.numberOfStudents;
      state.classesById.set(clsGi34Pw.id, clsGi34Pw);
      state.worksByClassId.set(
        clsGi34Pw.id,
        buildWorksForSessions({
          lmsClassId: clsGi34Pw.id,
          students: all7R3,
          sessions: [12, 13, 14],
        })
      );
      state.worksModeByClassId.set(clsGi34Pw.id, "ok");

      resetAdminScanProgressForTest();
      const gi34PwScan = await runViaPlaywrightMulti(() =>
        scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-GI34P2",
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        })
      );
      assert.strictEqual(gi34PwScan.success, true, "[R3b GI34 Batch Web] Must succeed");
      const rowGi34Pw = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-GI34P2"
      )!;
      assert.strictEqual(rowGi34Pw.spckAudit.dataUnavailable, false);
      assert.strictEqual(rowGi34Pw.spckAudit.slots["14"].uploadedCount, 7);
      assert.strictEqual(rowGi34Pw.spckAudit.totalMissingUploads, 0);
      assert.match(
        rowGi34Pw.spckAudit.rosterCoverageWarning || "",
        /vượt mốc 20|tổng sĩ số/i,
        "[R3b GI34 Batch Web] Must persist rosterCoverageWarning in spckAudit"
      );

      // 3) R3b (`missingId` shape: 6 active S14 + 14 soft-deleted S12 + #21 unlisted missing classSessionId):
      //    Option 2 keeps class usable for known 6 students AND emits `rosterCoverageWarning` across all 3 paths!
      const clsR3b: any = buildClassPayload({
        lmsClassId: "lms_v3927_r3b_missid",
        classCode: "VT-C4K-R3B27",
        students: only6R3,
        occurredCount: 14,
      });
      delete clsR3b.numberOfStudents;
      const r3bVisible = buildWorksForSessions({
        lmsClassId: clsR3b.id,
        students: only6R3,
        sessions: [14],
      });
      const r3bOld14: MockWork[] = Array.from({ length: 14 }, (_, i) => ({
        ...r3bVisible[i % 6],
        id: `r3b_old_${i}`,
        isDeleted: "true",
        status: "DELETED",
        classSessionId: `${clsR3b.id}_slot_12`,
        classSessionNumber: 12,
      }));
      const r3bUnlistedMissingId = buildWorksForSessions({
        lmsClassId: clsR3b.id,
        students: all7R3.slice(-1),
        sessions: [14],
      })[0];
      r3bUnlistedMissingId.id = "r3b_unlisted_missing_sid";
      r3bUnlistedMissingId.classSessionId = "";
      state.classesById.set(clsR3b.id, clsR3b);
      state.worksByClassId.set(clsR3b.id, [...r3bVisible, ...r3bOld14, r3bUnlistedMissingId]);
      state.worksModeByClassId.set(clsR3b.id, "ok");

      const r3bNodeSingle = await fetchSingleLmsClassViaAdminApi("VT-C4K-R3B27", {
        lmsClassId: clsR3b.id,
      });
      assert.strictEqual(r3bNodeSingle.studentWorks.length, 20);
      assert.match(r3bNodeSingle.worksRosterCoverageWarning || "", /vượt mốc 20|tổng sĩ số/i);

      resetAdminScanProgressForTest();
      const r3bPwScan = await runViaPlaywrightMulti(() =>
        scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-R3B27",
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        })
      );
      assert.strictEqual(r3bPwScan.success, true);
      const rowR3bPw = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
        (c) => c.classCode === "VT-C4K-R3B27"
      )!;
      assert.strictEqual(rowR3bPw.spckAudit.dataUnavailable, false);
      assert.strictEqual(rowR3bPw.spckAudit.slots["14"].uploadedCount, 6);
      assert.match(rowR3bPw.spckAudit.rosterCoverageWarning || "", /vượt mốc 20|tổng sĩ số/i);

      // 4) Positive authoritative guard: when LMS DOES supply matching `numberOfStudents = 7`,
      //    21-work class succeeds with ZERO `rosterCoverageWarning` across Node & Web!
      const clsAuthOk: any = buildClassPayload({
        lmsClassId: "lms_v3927_auth7_ok",
        classCode: "VT-C4K-AUTH7",
        students: all7R3,
        occurredCount: 14,
      });
      clsAuthOk.numberOfStudents = 7;
      state.classesById.set(clsAuthOk.id, clsAuthOk);
      state.worksByClassId.set(
        clsAuthOk.id,
        buildWorksForSessions({
          lmsClassId: clsAuthOk.id,
          students: all7R3,
          sessions: [12, 13, 14],
        })
      );
      state.worksModeByClassId.set(clsAuthOk.id, "ok");

      const auth7Node = await fetchSingleLmsClassViaAdminApi("VT-C4K-AUTH7", {
        lmsClassId: clsAuthOk.id,
      });
      assert.strictEqual(auth7Node.studentWorks.length, 21);
      assert.strictEqual(auth7Node.worksRosterCoverageWarning, undefined, "[R3-V3927 auth7 Node] Authoritative count must not emit warning");
      LmsHelpers.openClassDrawer = async () => {};
      LmsHelpers.switchDrawerTab = async () => {};
      try {
        const auth7Web = await fetchSingleLmsClassGqlInAdminSession(
          mockVmPage,
          "VT-C4K-AUTH7",
          { lmsClassId: clsAuthOk.id }
        );
        assert.strictEqual(auth7Web.studentWorks.length, 21);
        assert.strictEqual(auth7Web.worksRosterCoverageWarning, undefined, "[R3-V3927 auth7 Web] Authoritative count must not emit warning");
      } finally {
        LmsHelpers.openClassDrawer = origOpenDrawer;
        LmsHelpers.switchDrawerTab = origSwitchTab;
      }
    }
    console.log("  -> PASS [R3-V3927]");

    // =========================================================================
    // [F08-V3928] Audit v3.9.27 Finding #08:
    //   - Single SPCK session reaches 20 distinct raw works AFTER merging when #20 & #21 lack
    //     `classSessionId` (`""`), so `{ classSessionId: slot14 }` returns only 19 (< 20)!
    //     MUST fail closed (`dataUnavailable: true`, `totalMissingUploads: 0`) across ALL 3 paths
    //     for BOTH `sameSlot` (6 active + 14 deleted) AND `allActive` (20 active) AND mixed
    //     `slotId-only + missing-slotId` works.
    //   - Strict Option 2 Non-Regression Matrix: 7, 8, 9, 10, 11, and 12 students across 3 sessions
    //     (21, 24, 27, 30, 33, 36 works — every session 7..12 < 20) MUST remain usable
    //     (`dataUnavailable: false`, `0` missing uploads, `rosterCoverageWarning` present) on ALL 3 paths!
    // =========================================================================
    console.log("\n[F08-V3928] Kiểm tra Finding #08 (#20 & #21 thiếu classSessionId trong cùng Buổi 14) & ma trận 7..12 HS Option 2 trên cả 3 đường đọc...");
    {
      // 1) Finding #08 variants: `sameSlot`, `allActive`, and `slotIdOnlyPlusMissingId`
      for (const variant of ["sameSlot", "allActive", "slotIdOnlyPlusMissingId"] as const) {
        const isAllActive = variant === "allActive";
        const code =
          variant === "sameSlot"
            ? "VT-C4K-F08A"
            : variant === "allActive"
            ? "VT-C4K-F08C"
            : "VT-C4K-F08M";
        const lmsId = `lms_v3928_f08_${variant}`;
        const everyone = isAllActive ? makeStudents("F8E", 21) : makeStudents("F8S", 7);
        const listed = everyone.slice(0, -1);
        const cls: any = buildClassPayload({
          lmsClassId: lmsId,
          classCode: code,
          students: listed,
          occurredCount: 14,
        });
        delete cls.numberOfStudents;

        const visible = buildWorksForSessions({
          lmsClassId: lmsId,
          students: listed,
          sessions: [14],
        });
        const oldDeleted: MockWork[] = Array.from({ length: 20 - listed.length }, (_, i) => ({
          ...visible[i % listed.length],
          id: `f08_${variant}_old_${i}`,
          isDeleted: "true",
          status: "DELETED",
          classSessionId: `${lmsId}_slot_14`,
          classSessionNumber: 14,
        }));
        const unlistedWork = buildWorksForSessions({
          lmsClassId: lmsId,
          students: everyone.slice(-1),
          sessions: [14],
        })[0];
        unlistedWork.id = `f08_${variant}_unlisted_21`;

        const all21: MockWork[] = [...visible, ...oldDeleted, unlistedWork].map((w) => ({ ...w }));
        assert.strictEqual(all21.length, 21);

        // #20 (index 19, listed student) AND #21 (index 20, unlisted student) BOTH lack classSessionId!
        // Thus querying `{ classId, classSessionId: slot14 }` returns only 19 (< 20)!
        all21[19].classSessionId = "";
        all21[19].classSessionNumber = 14;
        all21[20].classSessionId = "";
        all21[20].classSessionNumber = 14;

        if (variant === "slotIdOnlyPlusMissingId") {
          // Items 0..18 carry ONLY `classSessionId: slot14` (omitting `classSessionNumber`),
          // while #20 carries `classSessionId: ""` + `classSessionNumber: 14` -> 19 + 1 = 20!
          for (let i = 0; i < 19; i++) {
            delete (all21[i] as any).classSessionNumber;
          }
        }

        const slot14DirectCount = all21.filter(
          (w) => w.classSessionId === `${lmsId}_slot_14`
        ).length;
        assert.strictEqual(slot14DirectCount, 19, `[F08 ${variant}] Slot 14 query must see only 19 (< 20) items`);

        state.classesById.set(lmsId, cls);
        state.worksByClassId.set(lmsId, all21);
        state.worksModeByClassId.set(lmsId, "ok");

        // Verify `extractSpckScopeFromClassPayload` populates `sessionIdToNumber`
        const scopeF08 = extractSpckScopeFromClassPayload(cls);
        assert.strictEqual(scopeF08.sessionIdToNumber[`${lmsId}_slot_14`], 14);

        // Path 1a (Node single): MUST fail closed with [Truncated] mentioning missing classSessionId!
        await assert.rejects(
          fetchSingleLmsClassViaAdminApi(code, { lmsClassId: lmsId }),
          /Truncated.*thiếu classSessionId/i,
          `[F08 ${variant} Node single] Must fail closed when merged S14 raw count hits 20!`
        );

        // Path 1b (Node scan): dataUnavailable=true, totalMissingUploads=0
        resetAdminScanProgressForTest();
        const nodeScan = await scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: code,
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        });
        assert.strictEqual(nodeScan.success, false, `[F08 ${variant} Node scan] success must be false`);
        const nodeRow = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
          (c) => c.classCode === code
        )!;
        assert.strictEqual(nodeRow.spckAudit.dataUnavailable, true, `[F08 ${variant} Node] dataUnavailable must be true`);
        assert.match(nodeRow.spckAudit.dataUnavailableReason || "", /Truncated.*thiếu classSessionId/i);
        assert.strictEqual(nodeRow.spckAudit.totalMissingUploads, 0);
        assert.strictEqual(nodeRow.spckAudit.rosterCoverageWarning, undefined);

        // Path 2 (Single-class Playwright VM): MUST fail closed!
        LmsHelpers.openClassDrawer = async () => {};
        LmsHelpers.switchDrawerTab = async () => {};
        try {
          await assert.rejects(
            fetchSingleLmsClassGqlInAdminSession(mockVmPage, code, { lmsClassId: lmsId }),
            /Truncated.*thiếu classSessionId/i,
            `[F08 ${variant} Single Web] Must fail closed when merged S14 raw count hits 20!`
          );
        } finally {
          LmsHelpers.openClassDrawer = origOpenDrawer;
          LmsHelpers.switchDrawerTab = origSwitchTab;
        }

        // Path 3 (Multi-class Playwright VM batch): fresh class -> dataUnavailable=true, totalMissingUploads=0!
        const pwCode = `${code}P`;
        const pwId = `${lmsId}_pw`;
        const pwCls: any = buildClassPayload({
          lmsClassId: pwId,
          classCode: pwCode,
          students: listed,
          occurredCount: 14,
        });
        delete pwCls.numberOfStudents;
        state.classesById.set(pwId, pwCls);
        state.worksByClassId.set(
          pwId,
          all21.map((w) => ({
            ...w,
            classId: pwId,
            classSessionId: String(w.classSessionId || "").replace(lmsId, pwId),
          }))
        );
        state.worksModeByClassId.set(pwId, "ok");

        resetAdminScanProgressForTest();
        const pwScan = await runViaPlaywrightMulti(() =>
          scanAdminCenterClasses({
            scope: "SINGLE_CLASS",
            classCode: pwCode,
            includeMakeup: false,
            teachingDeps: teachingDeps as any,
          })
        );
        assert.strictEqual(pwScan.success, false, `[F08 ${variant} Batch Web] success must be false`);
        const pwRow = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
          (c) => c.classCode === pwCode
        )!;
        assert.strictEqual(pwRow.spckAudit.dataUnavailable, true, `[F08 ${variant} Batch Web] dataUnavailable must be true`);
        assert.match(pwRow.spckAudit.dataUnavailableReason || "", /Truncated.*thiếu classSessionId/i);
        assert.strictEqual(pwRow.spckAudit.totalMissingUploads, 0);
        assert.strictEqual(pwRow.spckAudit.rosterCoverageWarning, undefined);
      }

      // 2) Strict Option 2 Non-Regression Matrix: 7, 8, 9, 10, 11, and 12 students across 3 sessions
      //    (21, 24, 27, 30, 33, 36 works — every single session has 7..12 < 20 works)
      for (const nStu of [7, 8, 9, 10, 11, 12] as const) {
        const expectedTotalWorks = nStu * 3;
        const studentsN = makeStudents(`M${nStu}`, nStu);
        const codeNode = `VT-C4K-M${nStu}N`;
        const lmsIdNode = `lms_v3928_matrix_${nStu}_node`;
        const clsN: any = buildClassPayload({
          lmsClassId: lmsIdNode,
          classCode: codeNode,
          students: studentsN,
          occurredCount: 14,
        });
        delete clsN.numberOfStudents;
        const worksN = buildWorksForSessions({
          lmsClassId: lmsIdNode,
          students: studentsN,
          sessions: [12, 13, 14],
        });
        assert.strictEqual(worksN.length, expectedTotalWorks);
        state.classesById.set(lmsIdNode, clsN);
        state.worksByClassId.set(lmsIdNode, worksN);
        state.worksModeByClassId.set(lmsIdNode, "ok");

        // Path 1a (Node single)
        const resNode = await fetchSingleLmsClassViaAdminApi(codeNode, { lmsClassId: lmsIdNode });
        assert.strictEqual(resNode.studentWorks.length, expectedTotalWorks, `[Matrix ${nStu} Node single] Must read ${expectedTotalWorks} works`);
        assert.match(resNode.worksRosterCoverageWarning || "", /vượt mốc 20|tổng sĩ số/i);

        // Path 1b (Node scan)
        resetAdminScanProgressForTest();
        const scanNode = await scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: codeNode,
          includeMakeup: false,
          teachingDeps: teachingDeps as any,
        });
        assert.strictEqual(scanNode.success, true, `[Matrix ${nStu} Node scan] Must succeed`);
        const rowNode = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
          (c) => c.classCode === codeNode
        )!;
        assert.strictEqual(rowNode.spckAudit.dataUnavailable, false, `[Matrix ${nStu} Node] dataUnavailable must be false`);
        assert.strictEqual(rowNode.spckAudit.totalMissingUploads, 0);
        assert.strictEqual(rowNode.spckAudit.slots["12"].uploadedCount, nStu);
        assert.strictEqual(rowNode.spckAudit.slots["13"].uploadedCount, nStu);
        assert.strictEqual(rowNode.spckAudit.slots["14"].uploadedCount, nStu);
        assert.match(rowNode.spckAudit.rosterCoverageWarning || "", /vượt mốc 20|tổng sĩ số/i);

        // Path 2 (Single-class Playwright VM)
        LmsHelpers.openClassDrawer = async () => {};
        LmsHelpers.switchDrawerTab = async () => {};
        try {
          const resWeb = await fetchSingleLmsClassGqlInAdminSession(mockVmPage, codeNode, {
            lmsClassId: lmsIdNode,
          });
          assert.strictEqual(resWeb.studentWorks.length, expectedTotalWorks, `[Matrix ${nStu} Single Web] Must read ${expectedTotalWorks} works`);
          assert.match(resWeb.worksRosterCoverageWarning || "", /vượt mốc 20|tổng sĩ số/i);
        } finally {
          LmsHelpers.openClassDrawer = origOpenDrawer;
          LmsHelpers.switchDrawerTab = origSwitchTab;
        }

        // Path 3 (Multi-class Playwright VM batch)
        const codePw = `VT-C4K-M${nStu}P`;
        const lmsIdPw = `lms_v3928_matrix_${nStu}_pw`;
        const clsNPw: any = buildClassPayload({
          lmsClassId: lmsIdPw,
          classCode: codePw,
          students: studentsN,
          occurredCount: 14,
        });
        delete clsNPw.numberOfStudents;
        state.classesById.set(lmsIdPw, clsNPw);
        state.worksByClassId.set(
          lmsIdPw,
          buildWorksForSessions({
            lmsClassId: lmsIdPw,
            students: studentsN,
            sessions: [12, 13, 14],
          })
        );
        state.worksModeByClassId.set(lmsIdPw, "ok");

        resetAdminScanProgressForTest();
        const scanPw = await runViaPlaywrightMulti(() =>
          scanAdminCenterClasses({
            scope: "SINGLE_CLASS",
            classCode: codePw,
            includeMakeup: false,
            teachingDeps: teachingDeps as any,
          })
        );
        assert.strictEqual(scanPw.success, true, `[Matrix ${nStu} Batch Web] Must succeed`);
        const rowPw = buildAdminOverviewResponse({ includeMakeup: false }).classes.find(
          (c) => c.classCode === codePw
        )!;
        assert.strictEqual(rowPw.spckAudit.dataUnavailable, false, `[Matrix ${nStu} Batch Web] dataUnavailable must be false`);
        assert.strictEqual(rowPw.spckAudit.totalMissingUploads, 0);
        assert.strictEqual(rowPw.spckAudit.slots["12"].uploadedCount, nStu);
        assert.strictEqual(rowPw.spckAudit.slots["13"].uploadedCount, nStu);
        assert.strictEqual(rowPw.spckAudit.slots["14"].uploadedCount, nStu);
        assert.match(rowPw.spckAudit.rosterCoverageWarning || "", /vượt mốc 20|tổng sĩ số/i);
      }
    }
    console.log("  -> PASS [F08-V3928]");

    // =========================================================================
    // [UI-SSR] Verify AdminTabsContent renders "Chưa đủ dữ liệu" & "Ảnh/link: Chưa đọc được"
    // =========================================================================
    console.log("\n[UI-SSR] Kiểm tra hiển thị UI Tab 3 cho trạng thái dataUnavailable, mediaFieldsUnavailable & rosterCoverageWarning...");
    {
      const overviewFinal = buildAdminOverviewResponse({ includeMakeup: false });
      const unavailableRow = overviewFinal.classes.find((c) => c.classCode === "VT-C4K-LEAFPW")!;
      const minimalRow = overviewFinal.classes.find((c) => c.classCode === "VT-C4K-P23MIN")!;
      const gi34Opt2Row = overviewFinal.classes.find((c) => c.classCode === "VT-C4K-GI34OPT2")!;
      assert.ok(unavailableRow && minimalRow && gi34Opt2Row);

      const html = ReactDOMServer.renderToStaticMarkup(
        React.createElement(AdminTabsContent, {
          activeTab: "spck",
          classes: [unavailableRow, minimalRow, gi34Opt2Row],
          instructors: [],
          campusZaloSummaryText: "",
          teachingBaseOrigin: "https://teachingmindx.top",
          syncProgressBySession: true,
          onToggleSyncProgressBySession: () => {},
          busyClassCode: null,
          isBatchActionRunning: false,
          onRescanSingleClass: () => {},
          onSyncSingleBtvn: () => {},
          onSyncBatchBtvn: () => {},
          onProvisionSingleSpckTasks: () => {},
          onProvisionBatchSpckTasks: () => {},
          onCopyText: () => {},
          copiedKey: null,
        })
      );

      assert.ok(
        html.includes('data-testid="admin-spck-unavailable-VT-C4K-LEAFPW"'),
        "[UI-SSR] Must render dataUnavailable badge for VT-C4K-LEAFPW"
      );
      assert.ok(
        html.includes("Chưa đủ dữ liệu"),
        '[UI-SSR] Must render "Chưa đủ dữ liệu" text'
      );
      assert.ok(
        html.includes('data-testid="admin-spck-media-unavailable-VT-C4K-P23MIN"'),
        "[UI-SSR] Must render mediaFieldsUnavailable pill for VT-C4K-P23MIN"
      );
      assert.ok(
        html.includes("Ảnh/link: Chưa đọc được"),
        '[UI-SSR] Must render "Ảnh/link: Chưa đọc được" text'
      );
      assert.ok(
        html.includes('data-testid="admin-spck-roster-warning-VT-C4K-GI34OPT2"'),
        "[UI-SSR] Must render rosterCoverageWarning badge for VT-C4K-GI34OPT2"
      );
      assert.ok(
        html.includes("Vượt 20 bài: Chưa kiểm chứng HV ngoài DS"),
        "[UI-SSR] Must render rosterCoverageWarning badge label"
      );
      assert.strictEqual(
        html.includes('data-testid="admin-spck-roster-warning-VT-C4K-LEAFPW"'),
        false,
        "[UI-SSR] Unavailable card must NOT render rosterCoverageWarning badge"
      );
      // Verify the unavailable card does NOT falsely say "Xem chi tiết đủ 100%"
      const leafSectionStart = html.indexOf("VT-C4K-LEAFPW");
      const minimalSectionStart = html.indexOf("VT-C4K-P23MIN");
      const leafSectionHtml = html.slice(leafSectionStart, minimalSectionStart);
      assert.strictEqual(
        leafSectionHtml.includes("Xem chi tiết đủ 100%"),
        false,
        '[UI-SSR] Unavailable card must NEVER show "Xem chi tiết đủ 100%"!'
      );
      assert.strictEqual(
        leafSectionHtml.includes("Nộp 0/"),
        false,
        "[UI-SSR] Unavailable card must NEVER show fake Nộp 0/N!"
      );

      // Verify clean separation from existing SQLite repo (only our isolated tmpRoot DB was touched)
      assert.ok(adminCenterRepo.listClasses({ centerCode: "205ALHP", includeMakeup: true }).length > 0);
    }
    console.log("  -> PASS [UI-SSR]");

    console.log("\n✅ ALL v3.9.23 ADMIN CENTER AUDIT TESTS PASSED (P2.1, P2.2, P2.3, P2.4, CAP20-LEAF, UI-SSR)!");
  } finally {
    setLmsHttpTransportForTest(null);
    try {
      closeDb();
    } catch {}
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error("❌ TEST FAILED:", err);
  process.exit(1);
});
