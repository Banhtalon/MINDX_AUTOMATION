import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "mindx-admin-identity-delta-csv-")
);
const tempConfigDir = path.join(tempDir, "config");
const tempTokenDir = path.join(tempDir, "tokens");
const tempRoleDir = path.join(tempDir, "role-state");
fs.mkdirSync(tempConfigDir, { recursive: true });
fs.mkdirSync(tempTokenDir, { recursive: true });
fs.mkdirSync(tempRoleDir, { recursive: true });

process.env.MINDX_DB_PATH = path.join(tempDir, "mindx_tidc_test.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(
  tempDir,
  "running_classes.json"
);
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(
  tempConfigDir,
  "lms_class_ids.json"
);
process.env.MINDX_ROLE_STATE_DIR = tempRoleDir;
process.env.MINDX_LMS_TOKEN_DIR = tempTokenDir;
process.env.ALLOWED_LOCAL_DIRS = tempDir;

// Deterministic dummy credentials (NEVER real secrets)
process.env.ADMIN_LMS_USERNAME = "admin_test@mindx.edu.vn";
process.env.ADMIN_LMS_PASSWORD = "DummyAdminSecret_NoLeak_TIDC_999";
process.env.ADMIN_TEACHING_USERNAME = "admin_teaching_test";
process.env.ADMIN_TEACHING_PASSWORD = "DummyTeachingSecret_NoLeak_TIDC_888";
process.env.ADMIN_CENTER_CODE = "205ALHP";
process.env.ADMIN_LMS_CENTRE_IDS = JSON.stringify(["centre_205alhp"]);
process.env.LMS_API_READ_ENABLED = "true";

function fmtDmy(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

function buildPastIsoDate(daysAgo: number): string {
  return new Date(Date.now() - daysAgo * 86_400_000).toISOString();
}

function buildFutureIsoDate(daysAhead: number): string {
  return new Date(Date.now() + daysAhead * 86_400_000).toISOString();
}

function makeSlots(params: {
  classCode: string;
  occurredCount: number;
  students: Array<{ id: string; fullName: string }>;
  mainTeacher?: { id?: string; fullName: string; username?: string; role?: string };
  slotOverrides?: Record<
    number,
    {
      summary?: string;
      teachers?: any[];
      teacherAttendance?: any[];
      studentAttendance?: any[];
      missingCommentStudentIds?: string[];
      missingCpScoreStudentIds?: string[];
    }
  >;
}) {
  const slots: any[] = [];
  for (let idx = 0; idx < 14; idx++) {
    const sn = idx + 1;
    const occurred = sn <= params.occurredCount;
    const ov = params.slotOverrides?.[sn] || {};
    const slotDate = occurred
      ? buildPastIsoDate((params.occurredCount - sn) * 7 + 1)
      : buildFutureIsoDate((sn - params.occurredCount) * 7);

    const defaultTeachers = params.mainTeacher
      ? [
          {
            isActive: true,
            role: { name: params.mainTeacher.role || "Lecturer" },
            teacher: {
              id: params.mainTeacher.id || "",
              fullName: params.mainTeacher.fullName,
              username: params.mainTeacher.username || "",
            },
          },
        ]
      : [];

    const studentAttendance =
      ov.studentAttendance ||
      params.students.map((stu) => {
        if (!occurred) {
          return {
            _id: `sa_${params.classCode}_${sn}_${stu.id}`,
            student: stu,
            status: "",
            comment: "",
            commentByAreas: [],
          };
        }
        const missComment = (ov.missingCommentStudentIds || []).includes(stu.id);
        const missCp = (ov.missingCpScoreStudentIds || []).includes(stu.id);
        const commentByAreas: any[] = [];
        if (sn === 5 || sn === 9) {
          if (!missCp) {
            commentByAreas.push({
              type: "CHECKPOINT",
              checkpoint: { checkpointScore: 4, practiceScore: 4.5 },
            });
          }
        }
        return {
          _id: `sa_${params.classCode}_${sn}_${stu.id}`,
          student: stu,
          status: "ATTENDED",
          comment: missComment ? "" : "Con học tập trung và hoàn thành tốt bài học.",
          commentByAreas,
        };
      });

    slots.push({
      _id: `slot_${params.classCode}_${sn}`,
      index: idx,
      date: slotDate,
      startTime: slotDate,
      summary:
        ov.summary !== undefined
          ? ov.summary
          : occurred
          ? `<p>Tổng kết buổi ${sn}</p>`
          : "",
      homework: "",
      teachers: ov.teachers ?? defaultTeachers,
      teacherAttendance: ov.teacherAttendance ?? [],
      studentAttendance,
    });
  }
  return slots;
}

function makeCodingSubmissions(params: {
  classCode: string;
  students: Array<{ id: string; fullName: string }>;
  sessions: number[];
  scoreByStudentSession?: Record<string, number | null>;
}) {
  const lessons = params.sessions.map((sn) => ({
    id: `les_${params.classCode}_${sn}`,
    name: `Buổi ${sn} Thực hành`,
    type: "REVIEW_AND_PRACTICE",
    displayOrder: sn,
    isActive: true,
  }));
  const students = params.students.map((s) => ({
    id: s.id,
    studentUid: `uid_${s.id}`,
    displayName: s.fullName,
  }));
  const submissions: any[] = [];
  for (const sn of params.sessions) {
    for (const stu of params.students) {
      const key = `${stu.id}:${sn}`;
      const score =
        params.scoreByStudentSession && key in params.scoreByStudentSession
          ? params.scoreByStudentSession[key]
          : 80;
      if (score === null) continue;
      submissions.push({
        id: `sub_${params.classCode}_${sn}_${stu.id}`,
        lessonId: `les_${params.classCode}_${sn}`,
        studentUid: `uid_${stu.id}`,
        category: "PRACTICE_TASK",
        status: "MARKED",
        score,
        totalScore: 100,
        submittedCount: 1,
        submittedAt: buildPastIsoDate(2),
      });
    }
  }
  return { lessons, students, submissions };
}

async function main() {
  const { adminCenterRepo, closeDb, getDb } = await import("../src/lib/db/sqlite");
  const {
    buildAdminOverviewResponse,
    computeAdminClassAudits,
    resetAdminScanProgressForTest,
    scanAdminCenterClasses,
  } = await import("../src/lib/admin-center/admin-lms-scanner");
  const { buildInstructorSummariesAndCampusText } = await import(
    "../src/lib/admin-center/admin-zalo-reminder"
  );
  const { syncAdminClassBtvnToTeaching } = await import(
    "../src/lib/admin-center/admin-teaching-actions"
  );
  const {
    getIsoWeekDateRange,
    getPreviousIsoWeek,
    getVietnamIsoWeek,
  } = await import("../src/lib/admin-center/admin-teaching-scraper");
  const {
    setLmsHttpTransportForTest,
  } = await import("../src/lib/lms/lms-http-client");
  const scanRoute = await import("../src/app/api/admin-center/scan/route");
  const teacherLinksRoute = await import(
    "../src/app/api/admin-center/teacher-links/route"
  );
  const exportCsvRoute = await import(
    "../src/app/api/admin-center/export-csv/route"
  );

  // Seed dummy ADMIN JWT in isolated tempTokenDir so pure-Node HTTP client never touches Playwright auth
  const fakeExp = Math.floor(Date.now() / 1000) + 3600;
  const fakeHeader = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const fakePayload = Buffer.from(
    JSON.stringify({ exp: fakeExp, user_id: "admin_uid_1", email: process.env.ADMIN_LMS_USERNAME })
  ).toString("base64url");
  fs.writeFileSync(
    path.join(tempTokenDir, "lms_token_admin.json"),
    JSON.stringify({
      role: "ADMIN",
      username: process.env.ADMIN_LMS_USERNAME,
      email: process.env.ADMIN_LMS_USERNAME,
      userId: "admin_uid_1",
      firebaseApiKey: "AIzaDummyKeyTIDC",
      idToken: `${fakeHeader}.${fakePayload}.sig`,
      refreshToken: "fake_refresh_token",
      expiresAtMs: fakeExp * 1000,
      updatedAt: new Date().toISOString(),
    }),
    "utf8"
  );

  const clearAdminTables = () => {
    const db = getDb();
    db.prepare(`DELETE FROM admin_center_classes`).run();
    db.prepare(`DELETE FROM admin_center_scan_snapshots`).run();
    db.prepare(`DELETE FROM admin_center_scan_runs`).run();
    db.prepare(`DELETE FROM admin_teacher_identity_links`).run();
    db.prepare(`DELETE FROM admin_teacher_directory`).run();
  };

  const buildVerifiedBcnbHtml = (params: {
    rel: string;
    rowsHtml?: string;
    corruptWeek?: boolean;
  }): string => {
    const curWk = getVietnamIsoWeek();
    const prevWk = getPreviousIsoWeek(curWk.week, curWk.year)!;
    const isPrev = /[?&]week=/.test(params.rel);
    const target = isPrev ? prevWk : curWk;
    const range = getIsoWeekDateRange(target.year, target.week)!;
    if (params.corruptWeek) {
      return `<table><thead><tr><th>STT</th></tr></thead><tbody></tbody></table>`;
    }
    return `
      <header class="cs-topbar"><div class="cs-brand-sub">Tuần ${target.week} (${fmtDmy(range.mondayIso)} - ${fmtDmy(range.sundayIso)})</div></header>
      <input id="week-input" value="${target.week}"><input id="year-input" value="${target.year}">
      <script>const selectedWeek = ${target.week}; const selectedYear = ${target.year};</script>
      <table>
        <thead>
          <tr>
            <th><input type="checkbox" id="selectAllClasses"></th>
            <th>#</th>
            <th>Mã lớp / Khối</th>
            <th>Buổi</th>
            <th>Giảng viên &amp; Trợ giảng</th>
            <th>ĐD LMS</th>
            <th>Deadline Zalo</th>
            <th>NX Zalo</th>
            <th>Deadline LMS</th>
            <th>NX LMS</th>
            <th>Mô tả vấn đề (QC)</th>
            <th>Ghi chú Giảng viên</th>
            <th>Tình trạng</th>
            <th>Thao tác</th>
          </tr>
        </thead>
        <tbody>${isPrev ? "" : params.rowsHtml || ""}</tbody>
      </table>
    `;
  };

  const makeLocalReq = (url: string, init?: RequestInit): Request =>
    new Request(url, {
      ...init,
      headers: {
        host: "127.0.0.1:3000",
        origin: "http://127.0.0.1:3000",
        ...(init?.headers || {}),
      },
    });

  console.log("=== TEST ADMIN CENTER v2.2 (B1..B6 + 3-TIER IDENTITY + SNAPSHOT/DELTA/CSV) ===");

  try {
    // =========================================================================
    // [TIDC-01] B1 Scope Validation, Duplicate Class-ID Conflict, Reconciliation & Permission Separation
    // =========================================================================
    console.log("\n[TIDC-01] Testing B1 scope validation, duplicate class-ID fail-closed, reconciliation & background pruning guard...");
    {
      clearAdminTables();
      resetAdminScanProgressForTest();

      // 1a. API route rejects non-empty classCode when scope !== SINGLE_CLASS (HTTP 400)
      const badScopeRes = await scanRoute.POST(
        makeLocalReq("http://127.0.0.1:3000/api/admin-center/scan", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ scope: "ALL", classCode: "VT-C4K-JSB17" }),
        })
      );
      assert.equal(badScopeRes.status, 400, "API scan must reject ALL + classCode with HTTP 400");

      await assert.rejects(
        () =>
          scanAdminCenterClasses({
            scope: "ALL",
            classCode: "VT-C4K-JSB17",
          }),
        /không hợp lệ/i,
        "scanAdminCenterClasses must reject non-empty classCode when scope !== SINGLE_CLASS"
      );

      // 1b. Duplicate classCode -> >=2 distinct LMS classIds across Page 0 and Page 1 (pure-Node HTTP path!)
      const existingClassRecord = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-DUP01", lmsClassId: "lms_dup_old", status: "Running", mainTeacher: "GV Gốc" },
        classByIdData: {
          id: "lms_dup_old",
          name: "VT-DUP01",
          status: "Running",
          students: [{ activeInClass: true, student: { id: "s1", fullName: "Học Viên A" } }],
          slots: makeSlots({
            classCode: "VT-DUP01",
            occurredCount: 4,
            students: [{ id: "s1", fullName: "Học Viên A" }],
          }),
        },
        submissionGqlData: null,
        studentWorks: [],
      });
      adminCenterRepo.upsertClass(existingClassRecord);
      const oldStaleRecord = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-STALE99", lmsClassId: "lms_stale99", status: "Running", mainTeacher: "GV Cũ" },
        classByIdData: {
          id: "lms_stale99",
          name: "VT-STALE99",
          status: "Running",
          students: [{ activeInClass: true, student: { id: "s2", fullName: "Học Viên B" } }],
          slots: makeSlots({
            classCode: "VT-STALE99",
            occurredCount: 4,
            students: [{ id: "s2", fullName: "Học Viên B" }],
          }),
        },
        submissionGqlData: null,
        studentWorks: [],
      });
      adminCenterRepo.upsertClass(oldStaleRecord);

      const cleanClassPayload = {
        id: "lms_clean01",
        name: "VT-CLEAN01",
        status: "RUNNING",
        startDate: "2026-09-01",
        endDate: "2027-01-30",
        course: { id: "c1", name: "JS Basic" },
        teachers: [
          {
            isActive: true,
            role: { name: "Teaching Staff" },
            teacher: { id: "t_an", fullName: "Nguyễn Minh An", username: "an_nm" },
          },
        ],
        students: [{ activeInClass: true, student: { id: "st_c1", fullName: "Phạm Gia Huy" } }],
        slots: makeSlots({
          classCode: "VT-CLEAN01",
          occurredCount: 5,
          students: [{ id: "st_c1", fullName: "Phạm Gia Huy" }],
          mainTeacher: { id: "t_an", fullName: "Nguyễn Minh An", username: "an_nm", role: "Teaching Staff" },
        }),
      };

      setLmsHttpTransportForTest(async ({ body }) => {
        const parsed = JSON.parse(String(body || "{}"));
        const op = String(parsed.operationName || "");
        const vars = parsed.variables || {};
        if (op === "LmsGetClasses" || op === "LmsGetClassesMinimal") {
          const statuses: string[] = vars?.payload?.status_in || [];
          const pageIndex = Number(vars?.payload?.pageIndex || 0);
          if (statuses.includes("FINISHED")) {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(JSON.stringify({ data: { classes: { data: [], pagination: { total: 0 } } } })),
            };
          }
          if (pageIndex === 0) {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(
                JSON.stringify({
                  data: {
                    classes: {
                      data: [
                        { id: "lms_dup_1", name: "VT-DUP01", status: "RUNNING" },
                        cleanClassPayload,
                      ],
                      pagination: { total: 3 },
                    },
                  },
                })
              ),
            };
          }
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: Buffer.from(
              JSON.stringify({
                data: {
                  classes: {
                    data: [{ id: "lms_dup_2", name: "VT-DUP01", status: "RUNNING" }],
                    pagination: { total: 3 },
                  },
                },
              })
            ),
          };
        }
        if (op === "GetClassById" || op === "GetClassByIdSafe") {
          if (vars.id === "lms_clean01") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(JSON.stringify({ data: { classesById: cleanClassPayload } })),
            };
          }
        }
        if (op === "FindStudentSubmissionByClass") {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: Buffer.from(
              JSON.stringify({
                data: { findStudentSubmissionByClass: { lessons: [], students: [], submissions: [] } },
              })
            ),
          };
        }
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ data: {} })),
        };
      });

      const verifiedEmptyTeachingDeps = {
        httpClient: {
          getHtmlPage: async (rel: string) =>
            rel.includes("check_nhanxet.php")
              ? buildVerifiedBcnbHtml({ rel })
              : "<table><thead><tr><th>STT</th></tr></thead><tbody></tbody></table>",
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

      const dupRes = await scanAdminCenterClasses({
        scope: "ALL",
        centerCode: "205ALHP",
        httpOnlyNoPlaywright: true,
        teachingDeps: verifiedEmptyTeachingDeps as any,
      });
      assert.notEqual(dupRes.status, "COMPLETED", "Duplicate classCode->2 IDs must NOT complete");
      assert.equal(dupRes.success, false);
      assert.ok(
        (dupRes.warnings || []).some((w) => w.includes("DUPLICATE_CLASS_CODE_ID_CONFLICT")),
        "Duplicate ID conflict warning must be reported"
      );
      assert.equal(
        adminCenterRepo.findClass("VT-DUP01")?.lmsClassId,
        "lms_dup_old",
        "Conflicted VT-DUP01 row must NOT be overwritten"
      );
      assert.ok(
        adminCenterRepo.findClass("VT-STALE99"),
        "Stale class must NOT be pruned on conflicted scan"
      );
      assert.equal(
        adminCenterRepo.getLatestScanSnapshot("205ALHP"),
        undefined,
        "Conflicted scan must create 0 snapshots"
      );

      // 1c. Missing perClass entry in discoveredClasses -> NOT silently dropped, NOT COMPLETED, 0 snapshot, 0 prune
      resetAdminScanProgressForTest();
      const missingPerRes = await scanAdminCenterClasses({
        scope: "ALL",
        centerCode: "205ALHP",
        teachingDeps: verifiedEmptyTeachingDeps as any,
        lmsBundleOverride: {
          discoveredClasses: [
            {
              lmsClassId: "lms_clean01",
              classCode: "VT-CLEAN01",
              courseName: "JS Basic",
              status: "RUNNING",
              startDate: "2026-09-01",
              endDate: "2027-01-30",
              mainTeacher: "Nguyễn Minh An",
              assistantTeacher: "",
            },
            {
              lmsClassId: "lms_missing02",
              classCode: "VT-MISSING02",
              courseName: "JS Basic",
              status: "RUNNING",
              startDate: "2026-09-01",
              endDate: "2027-01-30",
              mainTeacher: "GV Khác",
              assistantTeacher: "",
            },
          ],
          perClass: new Map([
            [
              "VT-CLEAN01",
              {
                classByIdData: cleanClassPayload,
                submissionGqlData: { lessons: [], students: [], submissions: [] },
                studentWorks: [],
              },
            ],
          ]),
          stoppedEarly: false,
          discoveryComplete: true,
        },
      });
      assert.equal(missingPerRes.status, "PARTIAL", "Missing perClass must force PARTIAL, never COMPLETED");
      assert.ok(
        missingPerRes.failedClasses.some((f) => f.classCode === "VT-MISSING02"),
        "Missing perClass class must appear in failedClasses"
      );
      assert.ok(adminCenterRepo.findClass("VT-STALE99"), "Must NOT prune when perClass is missing");
      assert.equal(adminCenterRepo.getLatestScanSnapshot("205ALHP"), undefined);

      // 1d. Empty 0-class discovery -> FAILED, 0 snapshot, 0 prune
      resetAdminScanProgressForTest();
      const emptyRes = await scanAdminCenterClasses({
        scope: "ALL",
        centerCode: "205ALHP",
        teachingDeps: verifiedEmptyTeachingDeps as any,
        lmsBundleOverride: {
          discoveredClasses: [],
          perClass: new Map(),
          stoppedEarly: false,
          discoveryComplete: true,
        },
      });
      assert.equal(emptyRes.status, "FAILED", "0-class discovery must FAIL, never COMPLETED");
      assert.ok(adminCenterRepo.findClass("VT-STALE99"), "0-class discovery must NEVER prune");
      assert.equal(adminCenterRepo.getLatestScanSnapshot("205ALHP"), undefined);

      // 1e. Background auto-sync (isBackgroundAutoSync=true): COMPLETED + creates snapshot + NEVER prunes!
      resetAdminScanProgressForTest();
      const bgRes = await scanAdminCenterClasses({
        scope: "ALL",
        centerCode: "205ALHP",
        isBackgroundAutoSync: true,
        httpOnlyNoPlaywright: true,
        teachingDeps: verifiedEmptyTeachingDeps as any,
        lmsBundleOverride: {
          discoveredClasses: [
            {
              lmsClassId: "lms_clean01",
              classCode: "VT-CLEAN01",
              courseName: "JS Basic",
              status: "RUNNING",
              startDate: "2026-09-01",
              endDate: "2027-01-30",
              mainTeacher: "Nguyễn Minh An",
              assistantTeacher: "",
            },
          ],
          perClass: new Map([
            [
              "VT-CLEAN01",
              {
                classByIdData: cleanClassPayload,
                submissionGqlData: { lessons: [], students: [], submissions: [] },
                studentWorks: [],
              },
            ],
          ]),
          stoppedEarly: false,
          discoveryComplete: true,
        },
      });
      assert.equal(bgRes.status, "COMPLETED");
      assert.ok(
        adminCenterRepo.getLatestScanSnapshot("205ALHP"),
        "Clean background ALL scan MUST create immutable snapshot"
      );
      assert.ok(
        adminCenterRepo.findClass("VT-STALE99"),
        "Background auto-sync MUST NEVER prune existing classes!"
      );

      // 1f. Manual clean ALL scan: COMPLETED + creates snapshot + DOES prune stale class!
      resetAdminScanProgressForTest();
      const manualRes = await scanAdminCenterClasses({
        scope: "ALL",
        centerCode: "205ALHP",
        isBackgroundAutoSync: false,
        teachingDeps: verifiedEmptyTeachingDeps as any,
        lmsBundleOverride: {
          discoveredClasses: [
            {
              lmsClassId: "lms_clean01",
              classCode: "VT-CLEAN01",
              courseName: "JS Basic",
              status: "RUNNING",
              startDate: "2026-09-01",
              endDate: "2027-01-30",
              mainTeacher: "Nguyễn Minh An",
              assistantTeacher: "",
            },
          ],
          perClass: new Map([
            [
              "VT-CLEAN01",
              {
                classByIdData: cleanClassPayload,
                submissionGqlData: { lessons: [], students: [], submissions: [] },
                studentWorks: [],
              },
            ],
          ]),
          stoppedEarly: false,
          discoveryComplete: true,
        },
      });
      assert.equal(manualRes.status, "COMPLETED");
      assert.equal(
        adminCenterRepo.findClass("VT-STALE99"),
        undefined,
        "Manual clean ALL scan MUST prune VT-STALE99"
      );
      assert.equal(
        adminCenterRepo.findClass("VT-CLEAN01")?.mainTeacher,
        "Nguyễn Minh An",
        "B3: Teaching Staff must stay mainTeacher"
      );
      assert.equal(
        adminCenterRepo.findClass("VT-CLEAN01")?.assistantTeacher,
        "",
        "B3: Teaching Staff must NEVER be classified as assistantTeacher"
      );
    }
    console.log("  -> PASS [TIDC-01]");

    // =========================================================================
    // [TIDC-02] B2 Per-Channel Option B & Unverified Preservation (ALL + TEACHING_ONLY)
    // =========================================================================
    console.log("\n[TIDC-02] Testing B2 per-channel Option B & unverified BCNB preservation in ALL and TEACHING_ONLY...");
    {
      clearAdminTables();
      resetAdminScanProgressForTest();

      const stu = [{ id: "b2_s1", fullName: "Lê Minh Khôi" }];
      const evalDateIso = buildPastIsoDate(1).slice(0, 10);
      const [ey, em, ed] = evalDateIso.split("-");
      const pastEpoch = Math.floor((Date.now() - 6 * 3600 * 1000) / 1000);
      const futureEpoch = Math.floor((Date.now() + 24 * 3600 * 1000) / 1000);

      const b2ClassPayload = {
        id: "lms_b2",
        name: "VT-C4K-B201",
        status: "RUNNING",
        course: { name: "JS Basic" },
        teachers: [
          {
            isActive: true,
            role: { name: "Teaching Staff" },
            teacher: { id: "t_b2", fullName: "Nguyễn Minh An", username: "an_nm" },
          },
        ],
        students: stu.map((s) => ({ activeInClass: true, student: s })),
        slots: makeSlots({
          classCode: "VT-C4K-B201",
          occurredCount: 4,
          students: stu,
          mainTeacher: { id: "t_b2", fullName: "Nguyễn Minh An", username: "an_nm", role: "Teaching Staff" },
        }),
      };

      const v2RowHtml = `
        <tr data-class-code="vt-c4k-b201" data-main-instructor="Nguyễn Minh An" data-ast-instructor="Không có" data-session-num="4" data-status="incomplete" data-block="Coding" data-zalo-late="1" data-lms-late="0">
          <td><input type="checkbox" class="email-class-checkbox"></td>
          <td>1</td>
          <td><a class="cnx-class-link">VT-C4K-B201</a></td>
          <td><div>B4</div><div class="cnx-sub-meta">${ed}/${em}/${ey}</div></td>
          <td>Nguyễn Minh An</td>
          <td>1/1</td>
          <td><div class="cnx-deadline-val" data-deadline="${pastEpoch}">20:00 ${ed}/${em}/${ey}</div></td>
          <td><input type="checkbox" class="zalo-checkbox"></td>
          <td><div class="cnx-deadline-val" data-deadline="${futureEpoch}">20:00 31/12/2026</div></td>
          <td><input type="checkbox" class="lms-checkbox"></td>
          <td data-note-type="checker" data-current-note="&quot;&quot;">+ Ghi chú QC</td>
          <td data-note-type="teacher" data-current-note="&quot;&quot;">+ GV giải trình</td>
          <td>Zalo trễ</td>
          <td></td>
        </tr>
      `;

      const verifiedDeps = {
        httpClient: {
          getHtmlPage: async (rel: string) =>
            rel.includes("check_nhanxet.php")
              ? buildVerifiedBcnbHtml({ rel, rowsHtml: v2RowHtml })
              : "<table><thead><tr><th>STT</th></tr></thead><tbody></tbody></table>",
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

      const scanVerified = await scanAdminCenterClasses({
        scope: "ALL",
        centerCode: "205ALHP",
        teachingDeps: verifiedDeps as any,
        lmsBundleOverride: {
          discoveredClasses: [
            {
              lmsClassId: "lms_b2",
              classCode: "VT-C4K-B201",
              courseName: "JS Basic",
              status: "RUNNING",
              startDate: "",
              endDate: "",
              mainTeacher: "Nguyễn Minh An",
              assistantTeacher: "",
            },
          ],
          perClass: new Map([
            [
              "VT-C4K-B201",
              {
                classByIdData: b2ClassPayload,
                submissionGqlData: { lessons: [], students: [], submissions: [] },
                studentWorks: [],
              },
            ],
          ]),
          stoppedEarly: false,
          discoveryComplete: true,
        },
      });
      assert.equal(scanVerified.status, "COMPLETED");
      const rowB2 = scanVerified.overview.classes.find((c) => c.classCode === "VT-C4K-B201")!;
      assert.equal(rowB2.weeklyOps.bcnbWeekVerified, true);
      assert.ok(rowB2.weeklyOps.bcnbVerifiedAt, "bcnbVerifiedAt must be recorded");
      assert.equal(rowB2.weeklyOps.zaloChannelState, "OVERDUE");
      assert.equal(rowB2.weeklyOps.isZaloLateOrMissing, true);
      assert.equal(rowB2.weeklyOps.lmsChannelState, "IN_WINDOW");
      assert.equal(rowB2.weeklyOps.isLmsLateOrMissing, false);
      assert.equal(scanVerified.overview.kpis.zaloOverdueIssuesCount, 1);
      assert.equal(scanVerified.overview.kpis.lmsOverdueIssuesCount, 0);
      assert.ok(
        scanVerified.overview.instructors[0].zaloReminderText.includes("NX Zalo (Teaching)"),
        "Zalo reminder must use explicit NX Zalo (Teaching) label"
      );
      assert.ok(
        !scanVerified.overview.instructors[0].zaloReminderText.includes("NX LMS (Teaching)"),
        "LMS IN_WINDOW must NOT appear as overdue reminder"
      );

      const savedVerifiedAt = rowB2.weeklyOps.bcnbVerifiedAt;
      const savedZaloStatus = rowB2.weeklyOps.zaloStatus;

      // Corrupt BCNB week proof in TEACHING_ONLY -> preserve prior status & timestamp, mark UNVERIFIED, 0 reminders!
      const corruptDeps = {
        ...verifiedDeps,
        httpClient: {
          getHtmlPage: async (rel: string) =>
            rel.includes("check_nhanxet.php")
              ? buildVerifiedBcnbHtml({ rel, corruptWeek: true })
              : "<table><thead><tr><th>STT</th></tr></thead><tbody></tbody></table>",
        },
      };
      resetAdminScanProgressForTest();
      const teachingOnlyUnverified = await scanAdminCenterClasses({
        scope: "TEACHING_ONLY",
        centerCode: "205ALHP",
        teachingDeps: corruptDeps as any,
      });
      assert.notEqual(teachingOnlyUnverified.status, "COMPLETED");
      const rowAfterTeachingOnly = teachingOnlyUnverified.overview.classes.find(
        (c) => c.classCode === "VT-C4K-B201"
      )!;
      assert.equal(rowAfterTeachingOnly.weeklyOps.bcnbWeekVerified, false);
      assert.equal(rowAfterTeachingOnly.weeklyOps.bcnbVerifiedAt, savedVerifiedAt);
      assert.equal(rowAfterTeachingOnly.weeklyOps.zaloStatus, savedZaloStatus);
      assert.equal(rowAfterTeachingOnly.weeklyOps.zaloChannelState, "UNVERIFIED");
      assert.equal(rowAfterTeachingOnly.weeklyOps.lmsChannelState, "UNVERIFIED");
      assert.equal(rowAfterTeachingOnly.weeklyOps.isZaloLateOrMissing, false);
      assert.equal(rowAfterTeachingOnly.weeklyOps.isLmsLateOrMissing, false);
      assert.equal(teachingOnlyUnverified.overview.kpis.zaloOverdueIssuesCount, 0);
      assert.equal(teachingOnlyUnverified.overview.kpis.unverifiedBcnbClassesCount, 1);
    }
    console.log("  -> PASS [TIDC-02]");

    // =========================================================================
    // [TIDC-03 & TIDC-04] B3 TA Strict Filter + B4 4-State teacherAttendance & Tone-Preserving Identity
    // =========================================================================
    console.log("\n[TIDC-03 & TIDC-04] Testing B3 Teaching Staff, B4 4-state teacherAttendance & Trần Hà !== Trần Hạ...");
    {
      clearAdminTables();
      const stu = [{ id: "b4_s1", fullName: "Học Viên Một" }];

      // Seed complete teacher directory with BOTH "Trần Hà" and "Trần Hạ" + GV A/B/C
      adminCenterRepo.replaceTeacherDirectory(
        "205ALHP",
        "dir_b4",
        [
          {
            lmsTeacherId: "t_tran_ha1",
            fullName: "Trần Hà",
            username: "tranha1",
            workEmail: "ha1@mindx.edu.vn",
            isActive: true,
          },
          {
            lmsTeacherId: "t_tran_ha2",
            fullName: "Trần Hạ",
            username: "tranha2",
            workEmail: "ha2@mindx.edu.vn",
            isActive: true,
          },
          {
            lmsTeacherId: "t_gva",
            fullName: "Nguyễn Văn A",
            username: "gva",
            workEmail: "gva@mindx.edu.vn",
            isActive: true,
          },
          {
            lmsTeacherId: "t_gvb",
            fullName: "Lê Văn B",
            username: "gvb",
            workEmail: "gvb@mindx.edu.vn",
            isActive: true,
          },
        ],
        { directoryComplete: true }
      );

      // Case 1: ABSENT A + PRESENT B -> selects B (PRESENT)
      const recAbsentPlusPresent = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-B4-01", lmsClassId: "lms_b4_01", status: "Running" },
        classByIdData: {
          id: "lms_b4_01",
          name: "VT-B4-01",
          status: "Running",
          teachers: [
            { isActive: true, role: { name: "Teaching Staff" }, teacher: { id: "t_gva", fullName: "Nguyễn Văn A", username: "gva" } },
            { isActive: true, role: { name: "Teaching Assistant" }, teacher: { id: "t_ta", fullName: "Trợ Giảng X", username: "tax" } },
          ],
          students: stu.map((s) => ({ activeInClass: true, student: s })),
          slots: makeSlots({
            classCode: "VT-B4-01",
            occurredCount: 4,
            students: stu,
            mainTeacher: { id: "t_gva", fullName: "Nguyễn Văn A", username: "gva", role: "Teaching Staff" },
            slotOverrides: {
              4: {
                summary: "",
                teacherAttendance: [
                  { status: "ABSENT", teacher: { id: "t_gva", fullName: "Nguyễn Văn A", username: "gva" } },
                  { status: "PRESENT", teacher: { id: "t_gvb", fullName: "Lê Văn B", username: "gvb" } },
                ],
              },
            },
          }),
        },
        submissionGqlData: null,
        studentWorks: [],
      });
      assert.equal(recAbsentPlusPresent.mainTeacher, "Nguyễn Văn A");
      assert.equal(recAbsentPlusPresent.assistantTeacher, "Trợ Giảng X");
      const w1 = JSON.parse(recAbsentPlusPresent.weeklyOpsJson);
      assert.equal(w1.evaluatedSessionTeacher, "Lê Văn B");
      assert.equal(w1.evaluatedSessionTeacherPresence, "PRESENT");
      assert.equal(w1.evaluatedSessionTeacherRole, "SUBSTITUTE");
      assert.equal(w1.isSessionTeacherDifferent, true);

      // Case 2: ONLY ABSENT A -> presence = ABSENT, blocks email!
      const recOnlyAbsent = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-B4-02", lmsClassId: "lms_b4_02", status: "Running" },
        classByIdData: {
          id: "lms_b4_02",
          name: "VT-B4-02",
          status: "Running",
          teachers: [
            { isActive: true, role: { name: "Lecturer" }, teacher: { id: "t_gva", fullName: "Nguyễn Văn A", username: "gva" } },
          ],
          students: stu.map((s) => ({ activeInClass: true, student: s })),
          slots: makeSlots({
            classCode: "VT-B4-02",
            occurredCount: 3,
            students: stu,
            mainTeacher: { id: "t_gva", fullName: "Nguyễn Văn A", username: "gva" },
            slotOverrides: {
              3: {
                summary: "",
                teacherAttendance: [
                  { status: "ABSENT", teacher: { id: "t_gva", fullName: "Nguyễn Văn A", username: "gva" } },
                ],
              },
            },
          }),
        },
        submissionGqlData: null,
        studentWorks: [],
      });
      const w2 = JSON.parse(recOnlyAbsent.weeklyOpsJson);
      assert.equal(w2.evaluatedSessionTeacherPresence, "ABSENT");

      // Case 3: Omitted status -> keeps display candidate + presence = MISSING_STATUS (blocks email!)
      const recMissingStatus = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-B4-03", lmsClassId: "lms_b4_03", status: "Running" },
        classByIdData: {
          id: "lms_b4_03",
          name: "VT-B4-03",
          status: "Running",
          teachers: [
            { isActive: true, role: { name: "Lecturer" }, teacher: { id: "t_gva", fullName: "Nguyễn Văn A", username: "gva" } },
          ],
          students: stu.map((s) => ({ activeInClass: true, student: s })),
          slots: makeSlots({
            classCode: "VT-B4-03",
            occurredCount: 3,
            students: stu,
            mainTeacher: { id: "t_gva", fullName: "Nguyễn Văn A", username: "gva" },
            slotOverrides: {
              3: {
                summary: "",
                teacherAttendance: [
                  { teacher: { id: "t_gvb", fullName: "Lê Văn B", username: "gvb" } },
                ],
              },
            },
          }),
        },
        submissionGqlData: null,
        studentWorks: [],
      });
      const w3 = JSON.parse(recMissingStatus.weeklyOpsJson);
      assert.equal(w3.evaluatedSessionTeacher, "Lê Văn B");
      assert.equal(w3.evaluatedSessionTeacherPresence, "MISSING_STATUS");

      // Case 4: >= 2 distinct non-TA PRESENT -> MULTI_TEACHER (CONFLICT_REVIEW, blocks email!)
      const recMulti = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-B4-04", lmsClassId: "lms_b4_04", status: "Running" },
        classByIdData: {
          id: "lms_b4_04",
          name: "VT-B4-04",
          status: "Running",
          teachers: [
            { isActive: true, role: { name: "Lecturer" }, teacher: { id: "t_gva", fullName: "Nguyễn Văn A", username: "gva" } },
          ],
          students: stu.map((s) => ({ activeInClass: true, student: s })),
          slots: makeSlots({
            classCode: "VT-B4-04",
            occurredCount: 3,
            students: stu,
            mainTeacher: { id: "t_gva", fullName: "Nguyễn Văn A", username: "gva" },
            slotOverrides: {
              3: {
                summary: "",
                teacherAttendance: [
                  { status: "PRESENT", teacher: { id: "t_gva", fullName: "Nguyễn Văn A", username: "gva" } },
                  { status: "PRESENT", teacher: { id: "t_gvb", fullName: "Lê Văn B", username: "gvb" } },
                ],
              },
            },
          }),
        },
        submissionGqlData: null,
        studentWorks: [],
      });
      const w4 = JSON.parse(recMulti.weeklyOpsJson);
      assert.equal(w4.evaluatedSessionTeacherPresence, "MULTI_TEACHER");
      assert.equal(w4.evaluatedSessionTeacherRole, "MULTI_TEACHER");
      assert.deepEqual(w4.evaluatedSessionTeacherCandidates, ["Nguyễn Văn A", "Lê Văn B"]);

      // Case 5: Tone-preserving identity: "Trần Hà" !== "Trần Hạ" (substitute + separate instructor buckets!)
      const recTone = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-TONE01", lmsClassId: "lms_tone01", status: "Running" },
        classByIdData: {
          id: "lms_tone01",
          name: "VT-TONE01",
          status: "Running",
          teachers: [
            { isActive: true, role: { name: "Lecturer" }, teacher: { fullName: "Trần Hà" } },
          ],
          students: stu.map((s) => ({ activeInClass: true, student: s })),
          slots: makeSlots({
            classCode: "VT-TONE01",
            occurredCount: 3,
            students: stu,
            mainTeacher: { fullName: "Trần Hà" },
            slotOverrides: {
              3: {
                summary: "",
                teacherAttendance: [
                  { status: "PRESENT", teacher: { fullName: "Trần Hạ" } },
                ],
              },
            },
          }),
        },
        submissionGqlData: null,
        studentWorks: [],
      });
      const wTone = JSON.parse(recTone.weeklyOpsJson);
      assert.equal(recTone.mainTeacher, "Trần Hà");
      assert.equal(wTone.evaluatedSessionTeacher, "Trần Hạ");
      assert.equal(
        wTone.isSessionTeacherDifferent,
        true,
        "Trần Hà and Trần Hạ MUST be treated as different teachers!"
      );

      // Verify overview 3-tier identity blocks ABSENT, MISSING_STATUS, MULTI_TEACHER & separates Trần Hà / Trần Hạ
      adminCenterRepo.upsertClass(recOnlyAbsent);
      adminCenterRepo.upsertClass(recMissingStatus);
      adminCenterRepo.upsertClass(recMulti);
      adminCenterRepo.upsertClass(recTone);
      const ovB4 = buildAdminOverviewResponse({ centerCode: "205ALHP", includeMakeup: true });
      const instTranHa1 = ovB4.instructors.find((i) => i.instructorName === "Trần Hà");
      const instTranHa2 = ovB4.instructors.find((i) => i.instructorName === "Trần Hạ");
      assert.ok(instTranHa1 && instTranHa2, "Trần Hà and Trần Hạ must stay in 2 separate instructor buckets");
      assert.notEqual(instTranHa1.teacherKey, instTranHa2.teacherKey);
      const instMulti = ovB4.instructors.find((i) => i.teacherKey?.startsWith("multi:"));
      assert.ok(instMulti, "MULTI_TEACHER must create a dedicated conflict bucket");
      assert.equal(instMulti.identityStatus, "CONFLICT_REVIEW");
      assert.equal(instMulti.canSendEmail, false);
      const instA = ovB4.instructors.find((i) => i.lmsTeacherId === "t_gva");
      assert.ok(instA);
      assert.equal(instA.canSendEmail, false, "ABSENT teacher must have canSendEmail=false");
      assert.equal(instA.emailBlockedReason, "TEACHER_PRESENCE_ABSENT");
      const instB = ovB4.instructors.find((i) => i.lmsTeacherId === "t_gvb");
      assert.ok(instB);
      assert.equal(instB.canSendEmail, false, "MISSING_STATUS teacher must have canSendEmail=false");
      assert.equal(instB.emailBlockedReason, "TEACHER_PRESENCE_MISSING_STATUS");
    }
    console.log("  -> PASS [TIDC-03 & TIDC-04]");

    // =========================================================================
    // [TIDC-05] B5 Checkpoint Origin Session & Responsible Teacher Routing
    // =========================================================================
    console.log("\n[TIDC-05] Testing B5 Checkpoint origin-session responsible teacher routing...");
    {
      clearAdminTables();
      const stu = [{ id: "cp_s1", fullName: "Nguyễn Bảo Nam" }];

      // Scenario A: Session 5 CP1 taught by Main Teacher A (missing CP1 score); Session 6 taught by Substitute B (missing summary)
      const recCpA = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-C4K-CP01", lmsClassId: "lms_cp01", status: "Running" },
        classByIdData: {
          id: "lms_cp01",
          name: "VT-C4K-CP01",
          status: "Running",
          teachers: [
            { isActive: true, role: { name: "Lecturer" }, teacher: { id: "t_a", fullName: "GV Chính An", username: "gva" } },
          ],
          students: stu.map((s) => ({ activeInClass: true, student: s })),
          slots: makeSlots({
            classCode: "VT-C4K-CP01",
            occurredCount: 6,
            students: stu,
            mainTeacher: { id: "t_a", fullName: "GV Chính An", username: "gva" },
            slotOverrides: {
              5: {
                missingCpScoreStudentIds: ["cp_s1"],
                teacherAttendance: [
                  { status: "PRESENT", teacher: { id: "t_a", fullName: "GV Chính An", username: "gva" } },
                ],
              },
              6: {
                summary: "",
                teacherAttendance: [
                  { status: "PRESENT", teacher: { id: "t_b", fullName: "GV Dạy Thay Bình", username: "gvb" } },
                ],
              },
            },
          }),
        },
        submissionGqlData: null,
        studentWorks: [],
      });

      const wCpA = JSON.parse(recCpA.weeklyOpsJson);
      assert.equal(wCpA.evaluatedSessionNumber, 6);
      assert.equal(wCpA.evaluatedSessionTeacher, "GV Dạy Thay Bình");
      assert.ok(wCpA.checkpointAlert);
      assert.equal(wCpA.checkpointAlert.sessionNumber, 5);
      assert.equal(wCpA.checkpointAlert.responsibleTeacherName, "GV Chính An");
      assert.equal(wCpA.checkpointAlert.responsibleTeacherId, "t_a");
      assert.equal(wCpA.checkpointAlert.responsibleTeacherRole, "MAIN");
      assert.ok(
        !wCpA.checkpointAlert.sanitizedMessage.includes("Nguyễn Bảo Nam"),
        "sanitizedMessage must contain 0 student PII"
      );

      adminCenterRepo.upsertClass(recCpA);
      const ovCpA = buildAdminOverviewResponse({ centerCode: "205ALHP", includeMakeup: true });
      const instAn = ovCpA.instructors.find((i) => i.instructorName === "GV Chính An")!;
      const instBinh = ovCpA.instructors.find((i) => i.instructorName === "GV Dạy Thay Bình")!;
      assert.ok(
        instAn.zaloReminderText.includes("Check-point 1"),
        "GV Chính An (origin CP1 teacher) MUST receive Session 5 Checkpoint reminder"
      );
      assert.ok(
        !instBinh.zaloReminderText.includes("Check-point 1"),
        "GV Dạy Thay Bình (Session 6 substitute) MUST NEVER receive Session 5 Checkpoint reminder!"
      );
      assert.ok(
        instBinh.zaloReminderText.includes("Thiếu tổng kết buổi 6"),
        "GV Dạy Thay Bình must still receive Session 6 summary reminder"
      );

      // Scenario B: Session 5 CP1 taught by Substitute C (missing CP1 score), Session 6 taught by Main Teacher A (clean)
      clearAdminTables();
      const recCpB = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-C4K-CP02", lmsClassId: "lms_cp02", status: "Running" },
        classByIdData: {
          id: "lms_cp02",
          name: "VT-C4K-CP02",
          status: "Running",
          teachers: [
            { isActive: true, role: { name: "Lecturer" }, teacher: { id: "t_a", fullName: "GV Chính An", username: "gva" } },
          ],
          students: stu.map((s) => ({ activeInClass: true, student: s })),
          slots: makeSlots({
            classCode: "VT-C4K-CP02",
            occurredCount: 6,
            students: stu,
            mainTeacher: { id: "t_a", fullName: "GV Chính An", username: "gva" },
            slotOverrides: {
              5: {
                missingCpScoreStudentIds: ["cp_s1"],
                teacherAttendance: [
                  { status: "PRESENT", teacher: { id: "t_c", fullName: "GV Dạy Thay Cường", username: "gvc" } },
                ],
              },
              6: {
                teacherAttendance: [
                  { status: "PRESENT", teacher: { id: "t_a", fullName: "GV Chính An", username: "gva" } },
                ],
              },
            },
          }),
        },
        submissionGqlData: null,
        studentWorks: [],
      });
      adminCenterRepo.upsertClass(recCpB);
      const ovCpB = buildAdminOverviewResponse({ centerCode: "205ALHP", includeMakeup: true });
      const instAnB = ovCpB.instructors.find((i) => i.instructorName === "GV Chính An")!;
      const instCuong = ovCpB.instructors.find((i) => i.instructorName === "GV Dạy Thay Cường")!;
      assert.ok(instCuong, "Substitute CP1 teacher C must appear in instructors");
      assert.ok(
        instCuong.zaloReminderText.includes("Check-point 1"),
        "GV Dạy Thay Cường must receive Session 5 Checkpoint reminder"
      );
      assert.ok(
        !instAnB.zaloReminderText.includes("Check-point 1"),
        "GV Chính An must NOT be blamed for Session 5 CP1 taught by Substitute C"
      );
    }
    console.log("  -> PASS [TIDC-05]");

    // =========================================================================
    // [TIDC-06] B6 BTVN Comparison, <B7 EARLY_MONITOR, Simultaneous Mismatch+Unmatched & Tone Sync Guard
    // =========================================================================
    console.log("\n[TIDC-06] Testing B6 BTVN EARLY_MONITOR, simultaneous mismatch+unmatched, strict VERIFIED gate & tone sync guard...");
    {
      clearAdminTables();
      const stu2 = [
        { id: "st1", fullName: "Trần Hà" },
        { id: "st2", fullName: "Phạm Gia Huy" },
      ];

      // 6a. Coding B3 with missing cells ONLY (0 mismatch, 0 unmatched) -> EARLY_MONITOR, IDLE (NEVER VERIFIED!)
      const b3Early = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-C4K-B3E", lmsClassId: "lms_b3e", status: "Running", mainTeacher: "GV A" },
        classByIdData: {
          id: "lms_b3e",
          name: "VT-C4K-B3E",
          status: "Running",
          students: stu2.map((s) => ({ activeInClass: true, student: s })),
          slots: makeSlots({ classCode: "VT-C4K-B3E", occurredCount: 3, students: stu2 }),
        },
        submissionGqlData: makeCodingSubmissions({ classCode: "VT-C4K-B3E", students: stu2, sessions: [1, 2] }),
        studentWorks: [],
        teachingDetail: {
          classCode: "VT-C4K-B3E",
          students: [
            { id: 1, student_name: "Trần Hà", class_code: "VT-C4K-B3E", status: "Đang học" },
            { id: 2, student_name: "Phạm Gia Huy", class_code: "VT-C4K-B3E", status: "Đang học" },
          ],
          exercises: [],
          scores: [],
          project: null,
          tasks: [],
          taskProgress: {},
        },
      });
      const btvnEarly = JSON.parse(b3Early.btvnSummaryJson);
      assert.equal(btvnEarly.syncSeverity, "EARLY_MONITOR");
      assert.equal(btvnEarly.isOutOfSyncWithTeaching, false);
      assert.equal(btvnEarly.missingCells, 4);
      assert.equal(btvnEarly.mismatchedCells, 0);
      assert.equal(btvnEarly.unmatchedStudents, 0);
      assert.equal(b3Early.btvnSyncStatus, "IDLE", "EARLY_MONITOR must NEVER be VERIFIED or OUT_OF_SYNC");

      // 6b. Coding B3 with simultaneous missing cell + mismatched 1/5 cell + unmatched student ("Trần Hà" vs Teaching "Trần Hạ")
      const b3Mixed = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-C4K-B3M", lmsClassId: "lms_b3m", status: "Running", mainTeacher: "GV A" },
        classByIdData: {
          id: "lms_b3m",
          name: "VT-C4K-B3M",
          status: "Running",
          students: stu2.map((s) => ({ activeInClass: true, student: s })),
          slots: makeSlots({ classCode: "VT-C4K-B3M", occurredCount: 3, students: stu2 }),
        },
        submissionGqlData: makeCodingSubmissions({ classCode: "VT-C4K-B3M", students: stu2, sessions: [1, 2] }),
        studentWorks: [],
        teachingDetail: {
          classCode: "VT-C4K-B3M",
          students: [
            // Tone mismatch: Trần Hạ != Trần Hà -> unmatched!
            { id: 10, student_name: "Trần Hạ", class_code: "VT-C4K-B3M", status: "Đang học" },
            { id: 20, student_name: "Phạm Gia Huy", class_code: "VT-C4K-B3M", status: "Đang học" },
          ],
          exercises: [
            { id: 1, session_number: 1, exercise_type: "btvn", exercise_form: "practice", exercise_title: "B1", max_score: 5 },
          ],
          scores: [
            // LMS has 80/100 (=4/5), Teaching has 1/5 -> MISMATCH on B1! B2 missing!
            { student_id: 20, class_code: "VT-C4K-B3M", session_number: 1, exercise_type: "btvn", exercise_form: "practice", raw_score: 1, normalized_score: 1, max_score: 5 },
          ],
          project: null,
          tasks: [],
          taskProgress: {},
        },
      });
      const btvnMixed = JSON.parse(b3Mixed.btvnSummaryJson);
      assert.equal(btvnMixed.syncSeverity, "OUT_OF_SYNC", "Confirmed mismatch at B3 MUST be OUT_OF_SYNC");
      assert.equal(btvnMixed.isOutOfSyncWithTeaching, true);
      assert.equal(btvnMixed.mismatchedCells, 1);
      assert.equal(btvnMixed.missingCells, 1);
      assert.equal(btvnMixed.unmatchedStudents, 1, "Trần Hà vs Trần Hạ must count as unmatched");
      assert.equal(btvnMixed.hasInsufficientData, true);
      assert.equal(b3Mixed.btvnSyncStatus, "OUT_OF_SYNC");

      // 6c. Coding B12 with 100% matched matched-student + 1 unmatched student -> INSUFFICIENT_DATA, NEVER VERIFIED!
      const b12Unmatched = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-C4K-B12U", lmsClassId: "lms_b12u", status: "Running", mainTeacher: "GV A" },
        classByIdData: {
          id: "lms_b12u",
          name: "VT-C4K-B12U",
          status: "Running",
          students: stu2.map((s) => ({ activeInClass: true, student: s })),
          slots: makeSlots({ classCode: "VT-C4K-B12U", occurredCount: 12, students: stu2 }),
        },
        submissionGqlData: makeCodingSubmissions({ classCode: "VT-C4K-B12U", students: stu2, sessions: [1] }),
        studentWorks: [],
        teachingDetail: {
          classCode: "VT-C4K-B12U",
          students: [
            { id: 20, student_name: "Phạm Gia Huy", class_code: "VT-C4K-B12U", status: "Đang học" },
          ],
          exercises: [
            { id: 1, session_number: 1, exercise_type: "btvn", exercise_form: "practice", exercise_title: "B1", max_score: 5 },
          ],
          scores: [
            { student_id: 20, class_code: "VT-C4K-B12U", session_number: 1, exercise_type: "btvn", exercise_form: "practice", raw_score: 4, normalized_score: 4, max_score: 5 },
          ],
          project: null,
          tasks: [],
          taskProgress: {},
        },
      });
      const btvnUnmatched = JSON.parse(b12Unmatched.btvnSummaryJson);
      assert.equal(btvnUnmatched.syncSeverity, "INSUFFICIENT_DATA");
      assert.equal(btvnUnmatched.unmatchedStudents, 1);
      assert.equal(b12Unmatched.btvnSyncStatus, "NEEDS_ATTENTION", "Roster mismatch must NEVER mark VERIFIED");

      // 6d. Coding B12 with 100% full match -> NONE + VERIFIED
      const b12Full = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-C4K-B12F", lmsClassId: "lms_b12f", status: "Running", mainTeacher: "GV A" },
        classByIdData: {
          id: "lms_b12f",
          name: "VT-C4K-B12F",
          status: "Running",
          students: stu2.map((s) => ({ activeInClass: true, student: s })),
          slots: makeSlots({ classCode: "VT-C4K-B12F", occurredCount: 12, students: stu2 }),
        },
        submissionGqlData: makeCodingSubmissions({ classCode: "VT-C4K-B12F", students: stu2, sessions: [1] }),
        studentWorks: [],
        teachingDetail: {
          classCode: "VT-C4K-B12F",
          students: [
            { id: 10, student_name: "Trần Hà", class_code: "VT-C4K-B12F", status: "Đang học" },
            { id: 20, student_name: "Phạm Gia Huy", class_code: "VT-C4K-B12F", status: "Đang học" },
          ],
          exercises: [
            { id: 1, session_number: 1, exercise_type: "btvn", exercise_form: "practice", exercise_title: "B1", max_score: 5 },
          ],
          scores: [
            { student_id: 10, class_code: "VT-C4K-B12F", session_number: 1, exercise_type: "btvn", exercise_form: "practice", raw_score: 4, normalized_score: 4, max_score: 5 },
            { student_id: 20, class_code: "VT-C4K-B12F", session_number: 1, exercise_type: "btvn", exercise_form: "practice", raw_score: 4, normalized_score: 4, max_score: 5 },
          ],
          project: null,
          tasks: [],
          taskProgress: {},
        },
      });
      assert.equal(b12Full.btvnSyncStatus, "VERIFIED");
      assert.equal(JSON.parse(b12Full.btvnSummaryJson).syncSeverity, "NONE");

      // 6e. syncAdminClassBtvnToTeaching tone guard: LMS "Trần Hà" must NEVER write scores to Teaching "Trần Hạ"!
      adminCenterRepo.upsertClass(b3Mixed);
      const savedScoreStudentIds: number[] = [];
      const remoteExercises: any[] = [];
      const remoteScores: any[] = [];
      const syncOut = await syncAdminClassBtvnToTeaching("VT-C4K-B3M", {
        transport: {
          getStudents: async () => [
            { id: 10, student_name: "Trần Hạ", class_code: "VT-C4K-B3M", status: "Đang học" },
            { id: 20, student_name: "Phạm Gia Huy", class_code: "VT-C4K-B3M", status: "Đang học" },
          ],
          getExercises: async () => remoteExercises,
          getScores: async () => remoteScores,
          addMultiExercise: async (p) => {
            for (const sn of p.sessions) {
              for (const form of p.exerciseForms) {
                remoteExercises.push({
                  id: remoteExercises.length + 1,
                  session_number: sn,
                  exercise_type: p.exerciseType,
                  exercise_form: form,
                  exercise_title: p.exerciseTitle || `B${sn}`,
                  max_score: p.maxScore,
                });
              }
            }
            return { success: true };
          },
          saveScores: async (scores) => {
            for (const sc of scores) {
              savedScoreStudentIds.push(sc.student_id);
              const ex = remoteExercises.find(
                (e) =>
                  e.session_number === sc.session_number &&
                  e.exercise_form === sc.exercise_form
              );
              const maxScore = Number(ex?.max_score || 100);
              remoteScores.push({
                student_id: sc.student_id,
                class_code: sc.class_code,
                session_number: sc.session_number,
                exercise_type: sc.exercise_type,
                exercise_form: sc.exercise_form,
                raw_score: sc.raw_score,
                normalized_score: Number(((sc.raw_score / maxScore) * 5).toFixed(2)),
                max_score: maxScore,
              });
            }
            return { success: true };
          },
        },
      });
      assert.equal(syncOut.success, true, `Expected syncOut.success=true, got error=${syncOut.error}`);
      assert.equal(
        syncOut.status,
        "NEEDS_ATTENTION",
        "P2-3: BTVN sync with unmatched student MUST return NEEDS_ATTENTION, never VERIFIED!"
      );
      assert.equal(
        adminCenterRepo.findClass("VT-C4K-B3M")?.btvnSyncStatus,
        "NEEDS_ATTENTION",
        "P2-3: DB btvnSyncStatus must persist NEEDS_ATTENTION when unmatched students exist"
      );
      assert.equal(syncOut.matchedCount, 1);
      assert.ok(
        !savedScoreStudentIds.includes(10),
        "Tone guard MUST block writing Trần Hà's scores onto Trần Hạ (ID=10)!"
      );
      assert.deepEqual(syncOut.unmatchedStudentNames, ["Trần Hà"]);
      assert.ok(syncOut.error && syncOut.error.includes("Trần Hà"));
    }
    console.log("  -> PASS [TIDC-06]");

    // =========================================================================
    // [TIDC-07] 3-Tier Teacher Identity, Teacher Directory Sync, Tier-3 Confirmation & Auto-Invalidation
    // =========================================================================
    console.log("\n[TIDC-07] Testing 3-tier identity, teacher-links API confirmation, auto-invalidation & incomplete directory guard...");
    {
      clearAdminTables();
      resetAdminScanProgressForTest();

      const stu = [{ id: "id_s1", fullName: "Võ Hoàng Minh" }];
      const tier1Class = {
        id: "lms_t1",
        name: "VT-C4K-T1",
        status: "RUNNING",
        teachers: [
          { isActive: true, role: { name: "Lecturer" }, teacher: { id: "tid_1", fullName: "Nguyễn Minh An", username: "an_nm" } },
        ],
        students: stu.map((s) => ({ activeInClass: true, student: s })),
        slots: makeSlots({
          classCode: "VT-C4K-T1",
          occurredCount: 4,
          students: stu,
          mainTeacher: { id: "tid_1", fullName: "Nguyễn Minh An", username: "an_nm" },
          slotOverrides: { 4: { summary: "" } },
        }),
      };
      // Tier 3 name-only class (no ID, no username)
      const tier3Class = {
        id: "lms_t3",
        name: "VT-C4K-T3",
        status: "RUNNING",
        teachers: [],
        students: stu.map((s) => ({ activeInClass: true, student: s })),
        slots: makeSlots({
          classCode: "VT-C4K-T3",
          occurredCount: 4,
          students: stu,
          slotOverrides: { 4: { summary: "" } },
        }),
      };
      // Shared email conflict class
      const sharedEmailClass = {
        id: "lms_shared",
        name: "VT-C4K-SH1",
        status: "RUNNING",
        teachers: [
          { isActive: true, role: { name: "Lecturer" }, teacher: { id: "tid_sh1", fullName: "Lê Chia Sẻ", username: "sh1" } },
        ],
        students: stu.map((s) => ({ activeInClass: true, student: s })),
        slots: makeSlots({
          classCode: "VT-C4K-SH1",
          occurredCount: 4,
          students: stu,
          mainTeacher: { id: "tid_sh1", fullName: "Lê Chia Sẻ", username: "sh1" },
          slotOverrides: { 4: { summary: "" } },
        }),
      };

      const verifiedEmptyDeps = {
        httpClient: {
          getHtmlPage: async (rel: string) =>
            rel.includes("check_nhanxet.php")
              ? buildVerifiedBcnbHtml({ rel })
              : "<table><thead><tr><th>STT</th></tr></thead><tbody></tbody></table>",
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

      const idBundle = {
        discoveredClasses: [
          { lmsClassId: "lms_t1", classCode: "VT-C4K-T1", courseName: "JSB", status: "RUNNING", startDate: "", endDate: "", mainTeacher: "Nguyễn Minh An", assistantTeacher: "" },
          { lmsClassId: "lms_t3", classCode: "VT-C4K-T3", courseName: "JSB", status: "RUNNING", startDate: "", endDate: "", mainTeacher: "Phạm Thị Hoa", assistantTeacher: "" },
          { lmsClassId: "lms_shared", classCode: "VT-C4K-SH1", courseName: "JSB", status: "RUNNING", startDate: "", endDate: "", mainTeacher: "Lê Chia Sẻ", assistantTeacher: "" },
        ],
        perClass: new Map([
          ["VT-C4K-T1", { classByIdData: tier1Class, submissionGqlData: { lessons: [], students: [], submissions: [] }, studentWorks: [] }],
          ["VT-C4K-T3", { classByIdData: tier3Class, submissionGqlData: { lessons: [], students: [], submissions: [] }, studentWorks: [] }],
          ["VT-C4K-SH1", { classByIdData: sharedEmailClass, submissionGqlData: { lessons: [], students: [], submissions: [] }, studentWorks: [] }],
        ]),
        stoppedEarly: false,
        discoveryComplete: true,
      };

      const scanDirFull = await scanAdminCenterClasses({
        scope: "ALL",
        centerCode: "205ALHP",
        teachingDeps: verifiedEmptyDeps as any,
        lmsBundleOverride: idBundle,
        lmsDirectoryOverride: {
          directoryComplete: true,
          pagesFetched: 1,
          teachers: [
            { id: "tid_1", fullName: "Nguyễn Minh An", username: "an_nm", workEmail: "an.nm@mindx.edu.vn", isActive: true },
            { id: "tid_3", fullName: "Phạm Thị Hoa", username: "hoapt", workEmail: "hoa.pt@mindx.edu.vn", isActive: true },
            { id: "tid_sh1", fullName: "Lê Chia Sẻ", username: "sh1", workEmail: "shared@mindx.edu.vn", isActive: true },
            { id: "tid_sh2", fullName: "Lê Trùng Email", username: "sh2", workEmail: "shared@mindx.edu.vn", isActive: true },
          ],
        },
      });
      assert.equal(scanDirFull.status, "COMPLETED");
      assert.equal(scanDirFull.overview.directoryStatus?.directoryComplete, true);
      assert.equal(scanDirFull.overview.directoryStatus?.activeTeachers, 4);

      // Verify NO raw workEmail appears anywhere in overview JSON!
      const ovJson = JSON.stringify(scanDirFull.overview);
      assert.ok(!ovJson.includes("an.nm@mindx.edu.vn"), "Raw workEmail MUST NEVER leak into overview JSON");
      assert.ok(!ovJson.includes("hoa.pt@mindx.edu.vn"), "Raw workEmail MUST NEVER leak into overview JSON");

      const i1 = scanDirFull.overview.instructors.find((i) => i.lmsTeacherId === "tid_1")!;
      assert.equal(i1.identityStatus, "VERIFIED_ID");
      assert.equal(i1.canSendEmail, true);
      assert.ok(i1.workEmailMasked?.includes("***@mindx.edu.vn"));

      const i3 = scanDirFull.overview.instructors.find((i) => i.instructorName === "Phạm Thị Hoa")!;
      assert.equal(i3.identityStatus, "NEEDS_FIRST_CONFIRM");
      assert.equal(i3.canSendEmail, false);
      assert.deepEqual(i3.candidateTeacherIds, ["tid_3"]);

      const iSh = scanDirFull.overview.instructors.find((i) => i.instructorName === "Lê Chia Sẻ")!;
      assert.equal(iSh.identityStatus, "CONFLICT_REVIEW");
      assert.equal(iSh.canSendEmail, false);

      // Confirm Tier-3 link via POST /api/admin-center/teacher-links
      const confirmRes = await teacherLinksRoute.POST(
        makeLocalReq("http://127.0.0.1:3000/api/admin-center/teacher-links", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            centerCode: "205ALHP",
            exactNameTones: i3.exactNameTones,
            lmsTeacherId: "tid_3",
          }),
        })
      );
      assert.equal(confirmRes.status, 200);
      const ovAfterConfirm = buildAdminOverviewResponse({ centerCode: "205ALHP", includeMakeup: true });
      const i3Confirmed = ovAfterConfirm.instructors.find((i) => i.instructorName === "Phạm Thị Hoa")!;
      assert.equal(i3Confirmed.identityStatus, "VERIFIED_LINKED_NAME");
      assert.equal(i3Confirmed.canSendEmail, true);
      assert.equal(i3Confirmed.lmsTeacherId, "tid_3");

      // Directory resync with incomplete directory -> preserves directory rows, forces PARTIAL, keeps snapshot & blocks email!
      resetAdminScanProgressForTest();
      const snapIdBeforeIncompleteTidc07 =
        adminCenterRepo.getLatestScanSnapshot("205ALHP")?.snapshotId;
      assert.ok(snapIdBeforeIncompleteTidc07);
      const scanDirIncomplete = await scanAdminCenterClasses({
        scope: "ALL",
        centerCode: "205ALHP",
        teachingDeps: verifiedEmptyDeps as any,
        lmsBundleOverride: idBundle,
        lmsDirectoryOverride: {
          directoryComplete: false,
          pagesFetched: 1,
          teachers: [],
          error: "Truncated page 2",
        },
      });
      assert.equal(scanDirIncomplete.status, "PARTIAL");
      assert.equal(
        adminCenterRepo.getLatestScanSnapshot("205ALHP")?.snapshotId,
        snapIdBeforeIncompleteTidc07,
        "Incomplete directory must NOT create a new snapshot"
      );
      assert.equal(scanDirIncomplete.overview.directoryStatus?.directoryComplete, false);
      assert.equal(
        adminCenterRepo.listTeacherDirectory("205ALHP").length,
        4,
        "Incomplete directory must NOT wipe previously persisted directory rows"
      );
      const i1Blocked = scanDirIncomplete.overview.instructors.find((i) => i.lmsTeacherId === "tid_1")!;
      assert.equal(i1Blocked.canSendEmail, false);
      assert.equal(i1Blocked.emailBlockedReason, "DIRECTORY_INCOMPLETE");

      // Directory resync where duplicate active "Phạm Thị Hoa" appears -> auto-invalidates Tier-3 link!
      resetAdminScanProgressForTest();
      const scanDirDup = await scanAdminCenterClasses({
        scope: "ALL",
        centerCode: "205ALHP",
        teachingDeps: verifiedEmptyDeps as any,
        lmsBundleOverride: idBundle,
        lmsDirectoryOverride: {
          directoryComplete: true,
          pagesFetched: 1,
          teachers: [
            { id: "tid_1", fullName: "Nguyễn Minh An", username: "an_nm", workEmail: "an.nm@mindx.edu.vn", isActive: true },
            { id: "tid_3", fullName: "Phạm Thị Hoa", username: "hoapt1", workEmail: "hoa1@mindx.edu.vn", isActive: true },
            { id: "tid_3_dup", fullName: "Phạm Thị Hoa", username: "hoapt2", workEmail: "hoa2@mindx.edu.vn", isActive: true },
          ],
        },
      });
      const i3AfterAutoInv = scanDirDup.overview.instructors.find((i) => i.instructorName === "Phạm Thị Hoa")!;
      assert.equal(i3AfterAutoInv.identityStatus, "CONFLICT_REVIEW");
      assert.equal(i3AfterAutoInv.canSendEmail, false);
      const linksList = adminCenterRepo.listTeacherIdentityLinks("205ALHP");
      assert.equal(linksList[0].status, "INVALIDATED");
      assert.equal(linksList[0].invalidatedReason, "DUPLICATE_ACTIVE_NAME_IN_DIRECTORY");
    }
    console.log("  -> PASS [TIDC-07]");

    // =========================================================================
    // [TIDC-08] Immutable Snapshots, Apples-to-Apples Delta, Stale Banner, View Filter & Formula-Safe 0-PII CSV
    // =========================================================================
    console.log("\n[TIDC-08] Testing Snapshot -> Delta (▼/▲), stale mutation flag, view-filter MAKEUP_DEBT preservation & 0-PII CSV export...");
    {
      clearAdminTables();
      resetAdminScanProgressForTest();

      const secretStudentName = "Nguyễn Đặc Biệt PII";
      const stu = [{ id: "d_s1", fullName: secretStudentName }];

      const buildDeltaBundle = (summaryFixed: boolean) => ({
        discoveredClasses: [
          {
            lmsClassId: "lms_d1",
            classCode: "VT-C4K-D01",
            courseName: "=SUM(1+1) JSB",
            status: "RUNNING",
            startDate: "",
            endDate: "",
            mainTeacher: "Nguyễn Minh An",
            assistantTeacher: "",
          },
          {
            lmsClassId: "lms_d1_hb",
            classCode: "VT-C4K-D01-HB",
            courseName: "JSB Makeup",
            status: "RUNNING",
            startDate: "",
            endDate: "",
            mainTeacher: "Nguyễn Minh An",
            assistantTeacher: "",
          },
        ],
        perClass: new Map([
          [
            "VT-C4K-D01",
            {
              classByIdData: {
                id: "lms_d1",
                name: "VT-C4K-D01",
                status: "RUNNING",
                course: { name: "=SUM(1+1) JSB" },
                teachers: [
                  { isActive: true, role: { name: "Lecturer" }, teacher: { id: "tid_an", fullName: "Nguyễn Minh An", username: "an_nm" } },
                ],
                students: stu.map((s) => ({ activeInClass: true, student: s })),
                slots: makeSlots({
                  classCode: "VT-C4K-D01",
                  occurredCount: 5,
                  students: stu,
                  mainTeacher: { id: "tid_an", fullName: "Nguyễn Minh An", username: "an_nm" },
                  slotOverrides: {
                    5: {
                      summary: summaryFixed ? "<p>Tổng kết B5 đầy đủ</p>" : "",
                      missingCpScoreStudentIds: ["d_s1"],
                    },
                  },
                }),
              },
              submissionGqlData: { lessons: [], students: [], submissions: [] },
              studentWorks: [],
            },
          ],
          [
            "VT-C4K-D01-HB",
            {
              classByIdData: {
                id: "lms_d1_hb",
                name: "VT-C4K-D01-HB",
                status: "RUNNING",
                teachers: [
                  { isActive: true, role: { name: "Lecturer" }, teacher: { id: "tid_an", fullName: "Nguyễn Minh An", username: "an_nm" } },
                ],
                students: stu.map((s) => ({ activeInClass: true, student: s })),
                slots: makeSlots({
                  classCode: "VT-C4K-D01-HB",
                  occurredCount: 4,
                  students: stu,
                  mainTeacher: { id: "tid_an", fullName: "Nguyễn Minh An", username: "an_nm" },
                }),
              },
              submissionGqlData: { lessons: [], students: [], submissions: [] },
              studentWorks: [],
            },
          ],
        ]),
        stoppedEarly: false,
        discoveryComplete: true,
      });

      const hocBuHtml = `
        <table><thead><tr><th>STT</th><th>Mã lớp</th><th>Học viên</th><th>Buổi</th><th>Giảng viên</th><th>Trạng thái</th></tr></thead>
        <tbody><tr><td>1</td><td>VT-C4K-D01</td><td>${secretStudentName}</td><td>Buổi 3</td><td>Nguyễn Minh An</td><td>Chưa học bù</td></tr></tbody></table>
      `;
      const deltaDeps = {
        httpClient: {
          getHtmlPage: async (rel: string) => {
            if (rel.includes("check_nhanxet.php")) return buildVerifiedBcnbHtml({ rel });
            if (rel.includes("hocbu.php")) return hocBuHtml;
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

      const dirOverride = {
        directoryComplete: true,
        pagesFetched: 1,
        teachers: [
          { id: "tid_an", fullName: "Nguyễn Minh An", username: "an_nm", workEmail: "an@mindx.edu.vn", isActive: true },
        ],
      };

      // Scan 1: SUMMARY missing + CHECKPOINT missing + MAKEUP_DEBT
      const s1 = await scanAdminCenterClasses({
        scope: "ALL",
        centerCode: "205ALHP",
        includeMakeup: true,
        teachingDeps: deltaDeps as any,
        lmsBundleOverride: buildDeltaBundle(false),
        lmsDirectoryOverride: dirOverride,
      });
      assert.equal(s1.status, "COMPLETED");
      assert.ok(s1.overview.latestSnapshot, "Scan 1 must persist snapshot S1");
      assert.equal(s1.overview.deltaReport, null, "First snapshot has no previous snapshot for Delta");
      assert.equal(s1.overview.snapshotStaleAfterMutation, false);

      // Scan 2: SUMMARY resolved!
      resetAdminScanProgressForTest();
      const s2 = await scanAdminCenterClasses({
        scope: "ALL",
        centerCode: "205ALHP",
        includeMakeup: true,
        teachingDeps: deltaDeps as any,
        lmsBundleOverride: buildDeltaBundle(true),
        lmsDirectoryOverride: dirOverride,
      });
      assert.equal(s2.status, "COMPLETED");
      assert.ok(s2.overview.deltaReport, "Scan 2 must produce apples-to-apples Delta report");
      assert.equal(s2.overview.deltaReport!.resolvedIssuesCount, 1, "Exactly 1 SUMMARY issue resolved");
      assert.equal(s2.overview.deltaReport!.newIssuesCount, 0);
      assert.equal(s2.overview.deltaReport!.netIssueDelta, -1);

      const instAnS2 = s2.overview.instructors.find((i) => i.lmsTeacherId === "tid_an")!;
      const instDelta = s2.overview.deltaReport!.byInstructor.find(
        (d) => d.teacherKey === instAnS2.teacherKey
      );
      assert.ok(instDelta, "Per-instructor Delta must join 1-to-1 via teacherKey");
      assert.equal(instDelta!.resolvedIssuesCount, 1);
      assert.equal(instDelta!.netIssueDelta, -1);

      // View filter includeMakeup=false hides -HB class while preserving MAKEUP_DEBT on regular class & keeping Delta!
      const ovHideHb = buildAdminOverviewResponse({ centerCode: "205ALHP", includeMakeup: false });
      assert.equal(ovHideHb.classes.length, 1);
      assert.equal(ovHideHb.classes[0].classCode, "VT-C4K-D01");
      assert.ok(
        ovHideHb.classes[0].earlyWarnings.some((w) => w.type === "MAKEUP_DEBT"),
        "Hiding -HB classes in view MUST preserve MAKEUP_DEBT on regular classes"
      );
      assert.ok(ovHideHb.deltaReport, "View filter toggle must preserve locked snapshot Delta");

      // CSV Export: UTF-8 BOM (EF BB BF), formula-safe, 0 student PII, 0 raw email, 0 secrets!
      const csvRes = await exportCsvRoute.GET(
        makeLocalReq("http://127.0.0.1:3000/api/admin-center/export-csv?centerCode=205ALHP")
      );
      assert.equal(csvRes.status, 200);
      assert.equal(csvRes.headers.get("content-type"), "text/csv; charset=utf-8");
      assert.ok(csvRes.headers.get("content-disposition")?.includes("attachment;"));
      const csvBytes = new Uint8Array(await csvRes.arrayBuffer());
      assert.equal(csvBytes[0], 0xef, "CSV raw byte 0 must be UTF-8 BOM 0xEF");
      assert.equal(csvBytes[1], 0xbb, "CSV raw byte 1 must be UTF-8 BOM 0xBB");
      assert.equal(csvBytes[2], 0xbf, "CSV raw byte 2 must be UTF-8 BOM 0xBF");
      const csvText = Buffer.from(csvBytes.slice(3)).toString("utf8");
      assert.ok(
        !csvText.includes(secretStudentName),
        "CSV MUST contain ZERO student PII!"
      );
      assert.ok(
        !csvText.includes("an@mindx.edu.vn"),
        "CSV MUST contain ZERO raw teacher email!"
      );
      assert.ok(
        !csvText.includes("DummyAdminSecret"),
        "CSV MUST contain ZERO secrets!"
      );
      assert.ok(
        !csvText.includes(",=SUM(1+1)"),
        "CSV must neutralize leading = formula injection!"
      );

      // Mutation after snapshot sets snapshotStaleAfterMutation === true
      getDb()
        .prepare(
          `UPDATE admin_center_classes SET updatedAt = datetime('now', 'localtime', '+5 seconds') WHERE classCode = ?`
        )
        .run("VT-C4K-D01");
      const ovStale = buildAdminOverviewResponse({ centerCode: "205ALHP", includeMakeup: true });
      assert.equal(
        ovStale.snapshotStaleAfterMutation,
        true,
        "Mutating a class after latestSnapshot.createdAt MUST set snapshotStaleAfterMutation=true"
      );

      // Scan with different scanIncludeMakeup=false -> Delta MUST NOT falsely compare against scanIncludeMakeup=true!
      resetAdminScanProgressForTest();
      const s3ExcludeHb = await scanAdminCenterClasses({
        scope: "ALL",
        centerCode: "205ALHP",
        includeMakeup: false,
        teachingDeps: deltaDeps as any,
        lmsBundleOverride: buildDeltaBundle(true),
        lmsDirectoryOverride: dirOverride,
      });
      assert.equal(s3ExcludeHb.status, "COMPLETED");
      assert.equal(
        s3ExcludeHb.overview.deltaReport,
        null,
        "Delta MUST NOT compare scanIncludeMakeup=false snapshot against scanIncludeMakeup=true snapshot"
      );
      assert.ok(
        adminCenterRepo.findClass("VT-C4K-D01-HB"),
        "Scanning with includeMakeup=false must NOT prune existing -HB classes!"
      );
    }
    console.log("  -> PASS [TIDC-08]");

    // =========================================================================
    // [TIDC-09] Audit Gate #1 Fixes Regression (P1-1, P2-2b, P2-4, P2-7, P2-8, P2-9, P3)
    // =========================================================================
    console.log("\n[TIDC-09] Testing audit fixes P1-1, P2-2b, P2-4, P2-7, P2-8, P2-9 & P3 polish...");
    {
      const { lmsHttpClient } = await import("../src/lib/lms/lms-http-client");
      const verifiedEmptyDeps = {
        httpClient: {
          getHtmlPage: async (rel: string) =>
            rel.includes("check_nhanxet.php")
              ? buildVerifiedBcnbHtml({ rel })
              : "<table><thead><tr><th>STT</th></tr></thead><tbody></tbody></table>",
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

      // 9a. P1-1: httpOnlyNoPlaywright=true MUST forward noPlaywrightBootstrap=true to findAllStudentWorks (B12+)
      clearAdminTables();
      resetAdminScanProgressForTest();
      const b12Stu = [{ id: "p11_s1", fullName: "Học Viên B12" }];
      const b12Payload = {
        id: "lms_p11_b12",
        name: "VT-C4K-P11",
        status: "RUNNING",
        course: { name: "JS Basic" },
        teachers: [
          {
            isActive: true,
            role: { name: "Lecturer" },
            teacher: { id: "t_p11", fullName: "GV P11", username: "gvp11" },
          },
        ],
        students: b12Stu.map((s) => ({ activeInClass: true, student: s })),
        slots: makeSlots({
          classCode: "VT-C4K-P11",
          occurredCount: 12,
          students: b12Stu,
          mainTeacher: { id: "t_p11", fullName: "GV P11", username: "gvp11" },
        }),
      };

      const seenWorksBootstrapFlags: Array<boolean | undefined> = [];
      const origFindAllWorks = lmsHttpClient.findAllStudentWorks.bind(lmsHttpClient);
      (lmsHttpClient as any).findAllStudentWorks = async (
        role: any,
        classId: string,
        opts?: any
      ) => {
        seenWorksBootstrapFlags.push(opts?.noPlaywrightBootstrap);
        return origFindAllWorks(role, classId, opts);
      };
      try {
        setLmsHttpTransportForTest(async ({ body }) => {
          const parsed = JSON.parse(String(body || "{}"));
          const op = String(parsed.operationName || "");
          const vars = parsed.variables || {};
          if (op === "LmsGetClasses" || op === "LmsGetClassesMinimal") {
            const statuses: string[] = vars?.payload?.status_in || [];
            if (statuses.includes("FINISHED")) {
              return {
                status: 200,
                headers: { "content-type": "application/json" },
                body: Buffer.from(
                  JSON.stringify({ data: { classes: { data: [], pagination: { total: 0 } } } })
                ),
              };
            }
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(
                JSON.stringify({
                  data: { classes: { data: [b12Payload], pagination: { total: 1 } } },
                })
              ),
            };
          }
          if (op === "GetClassById" || op === "GetClassByIdSafe") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(JSON.stringify({ data: { classesById: b12Payload } })),
            };
          }
          if (op === "FindStudentSubmissionByClass") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(
                JSON.stringify({
                  data: { findStudentSubmissionByClass: { lessons: [], students: [], submissions: [] } },
                })
              ),
            };
          }
          if (op === "AdminFindWorks" || op === "AdminFindWorksMinimal") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(JSON.stringify({ data: { findAllStudentWorks: { data: [] } } })),
            };
          }
          if (op === "FindStudentLettersByClass") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(
                JSON.stringify({ data: { findStudentLettersPagination: { data: [] } } })
              ),
            };
          }
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: Buffer.from(JSON.stringify({ data: {} })),
          };
        });

        await scanAdminCenterClasses({
          scope: "ALL",
          centerCode: "205ALHP",
          httpOnlyNoPlaywright: true,
          teachingDeps: verifiedEmptyDeps as any,
          lmsDirectoryOverride: {
            directoryComplete: true,
            pagesFetched: 1,
            teachers: [
              { id: "t_p11", fullName: "GV P11", username: "gvp11", workEmail: "p11@mindx.edu.vn", isActive: true },
            ],
          },
        });
        assert.ok(
          seenWorksBootstrapFlags.length >= 1 &&
            seenWorksBootstrapFlags.every((f) => f === true),
          `P1-1: findAllStudentWorks MUST receive noPlaywrightBootstrap=true (got ${JSON.stringify(seenWorksBootstrapFlags)})`
        );
      } finally {
        (lmsHttpClient as any).findAllStudentWorks = origFindAllWorks;
        setLmsHttpTransportForTest(null);
      }

      // 9b. P2-2b: Legacy checkpointAlert WITHOUT sanitizedMessage must NEVER leak raw student PII
      clearAdminTables();
      const legacyStu = [{ id: "p22_s1", fullName: "Nguyễn Văn Nam" }];
      const legacyRec = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-C4K-JSB98", lmsClassId: "lms_jsb98", status: "Running", mainTeacher: "GV A" },
        classByIdData: {
          id: "lms_jsb98",
          name: "VT-C4K-JSB98",
          status: "Running",
          teachers: [
            { isActive: true, role: { name: "Lecturer" }, teacher: { id: "t1", fullName: "GV A", username: "gva" } },
          ],
          students: legacyStu.map((s) => ({ activeInClass: true, student: s })),
          slots: makeSlots({
            classCode: "VT-C4K-JSB98",
            occurredCount: 5,
            students: legacyStu,
            mainTeacher: { id: "t1", fullName: "GV A", username: "gva" },
            slotOverrides: { 5: { missingCpScoreStudentIds: ["p22_s1"] } },
          }),
        },
        submissionGqlData: null,
        studentWorks: [],
      });
      // Simulate a pre-upgrade DB row where sanitizedMessage does NOT exist on checkpointAlert
      const rawLegacyWeekly = JSON.parse(legacyRec.weeklyOpsJson);
      delete rawLegacyWeekly.checkpointAlert.sanitizedMessage;
      legacyRec.weeklyOpsJson = JSON.stringify(rawLegacyWeekly);
      adminCenterRepo.upsertClass(legacyRec);
      const ovLegacy = buildAdminOverviewResponse({ centerCode: "205ALHP", includeMakeup: true });
      assert.ok(
        ovLegacy.instructors[0].zaloReminderText.includes("Buổi 5 (CP1): còn 1 HV thiếu điểm Check-point 1"),
        `P2-2b: must synthesize safe count-only Checkpoint reminder, got: ${ovLegacy.instructors[0].zaloReminderText}`
      );
      assert.ok(
        !ovLegacy.instructors[0].zaloReminderText.includes("Nguyễn Văn Nam"),
        "P2-2b: legacy checkpointAlert without sanitizedMessage MUST NEVER leak student name into teacher reminder!"
      );
      assert.ok(
        !ovLegacy.campusZaloSummaryText.includes("Nguyễn Văn Nam"),
        "P2-2b: legacy checkpointAlert without sanitizedMessage MUST NEVER leak student name into campus summary!"
      );

      // 9c. P2-4: Homonym Checkpoint (owner t1 "Trần Hà", S5 CP substitute t9 "Trần Hà") -> 2 buckets, CP routes ONLY to t9!
      clearAdminTables();
      const homStu = [{ id: "p24_s1", fullName: "Học Viên Homonym" }];
      const homRec = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-C4K-JSB97", lmsClassId: "lms_jsb97", status: "Running" },
        classByIdData: {
          id: "lms_jsb97",
          name: "VT-C4K-JSB97",
          status: "Running",
          teachers: [
            { isActive: true, role: { name: "Lecturer" }, teacher: { id: "t1", fullName: "Trần Hà", username: "ha_owner" } },
          ],
          students: homStu.map((s) => ({ activeInClass: true, student: s })),
          slots: makeSlots({
            classCode: "VT-C4K-JSB97",
            occurredCount: 6,
            students: homStu,
            mainTeacher: { id: "t1", fullName: "Trần Hà", username: "ha_owner" },
            slotOverrides: {
              5: {
                missingCpScoreStudentIds: ["p24_s1"],
                teacherAttendance: [
                  { status: "PRESENT", teacher: { id: "t9", fullName: "Trần Hà", username: "ha_sub" } },
                ],
              },
              6: {
                teacherAttendance: [
                  { status: "PRESENT", teacher: { id: "t1", fullName: "Trần Hà", username: "ha_owner" } },
                ],
              },
            },
          }),
        },
        submissionGqlData: null,
        studentWorks: [],
      });
      adminCenterRepo.upsertClass(homRec);
      const ovHom = buildAdminOverviewResponse({ centerCode: "205ALHP", includeMakeup: true });
      const bktT1 = ovHom.instructors.find((i) => i.lmsTeacherId === "t1");
      const bktT9 = ovHom.instructors.find((i) => i.lmsTeacherId === "t9");
      assert.ok(bktT1 && bktT9, "P2-4: Homonym teachers t1 and t9 MUST stay in 2 separate buckets!");
      assert.ok(
        bktT9!.zaloReminderText.includes("Check-point 1"),
        "P2-4: S5 CP substitute t9 MUST receive Session 5 Checkpoint reminder"
      );
      assert.ok(
        !bktT1!.zaloReminderText.includes("Check-point 1"),
        "P2-4: Owner t1 MUST NOT receive S5 Checkpoint taught by homonym t9!"
      );

      // 9d. P2-7: SINGLE_CLASS multi-page duplicate classCode -> ID beyond page 0 (page 0 has 50 rows incl. lms_A, page 1 has lms_B)
      clearAdminTables();
      resetAdminScanProgressForTest();
      const cachedP27 = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-C4K-P27", lmsClassId: "lms_p27_cached", status: "Running", mainTeacher: "GV Gốc" },
        classByIdData: {
          id: "lms_p27_cached",
          name: "VT-C4K-P27",
          status: "Running",
          students: [{ activeInClass: true, student: { id: "s1", fullName: "HV P27" } }],
          slots: makeSlots({
            classCode: "VT-C4K-P27",
            occurredCount: 4,
            students: [{ id: "s1", fullName: "HV P27" }],
          }),
        },
        submissionGqlData: null,
        studentWorks: [],
      });
      adminCenterRepo.upsertClass(cachedP27);

      setLmsHttpTransportForTest(async ({ body }) => {
        const parsed = JSON.parse(String(body || "{}"));
        const op = String(parsed.operationName || "");
        const vars = parsed.variables || {};
        if (op === "LmsGetClasses" || op === "LmsGetClassesMinimal") {
          const pageIndex = Number(vars?.payload?.pageIndex || 0);
          if (pageIndex === 0) {
            const filler = Array.from({ length: 49 }, (_, k) => ({
              id: `lms_other_${k}`,
              name: `VT-C4K-P27-OTHER-${k}`,
              status: "RUNNING",
            }));
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(
                JSON.stringify({
                  data: {
                    classes: {
                      data: [{ id: "lms_p27_A", name: "VT-C4K-P27", status: "RUNNING" }, ...filler],
                      pagination: { total: 55 },
                    },
                  },
                })
              ),
            };
          }
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: Buffer.from(
              JSON.stringify({
                data: {
                  classes: {
                    data: [{ id: "lms_p27_B", name: "VT-C4K-P27", status: "RUNNING" }],
                    pagination: { total: 55 },
                  },
                },
              })
            ),
          };
        }
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ data: {} })),
        };
      });
      try {
        const p27Res = await scanAdminCenterClasses({
          scope: "SINGLE_CLASS",
          classCode: "VT-C4K-P27",
          centerCode: "205ALHP",
          httpOnlyNoPlaywright: true,
          teachingDeps: verifiedEmptyDeps as any,
        });
        assert.notEqual(p27Res.status, "COMPLETED", "P2-7: multi-page duplicate must fail closed!");
        assert.equal(p27Res.success, false);
        assert.ok(
          String(p27Res.error || "").includes("DUPLICATE_CLASS_CODE_ID_CONFLICT"),
          `P2-7: expected DUPLICATE_CLASS_CODE_ID_CONFLICT error, got: ${p27Res.error}`
        );
        assert.equal(
          adminCenterRepo.findClass("VT-C4K-P27")?.lmsClassId,
          "lms_p27_cached",
          "P2-7: cached DB row must remain untouched on multi-page duplicate conflict"
        );
      } finally {
        setLmsHttpTransportForTest(null);
      }

      // 9e. P2-8: Atomic prune rollback on snapshot failure + NO eager PENDING delete during isBackgroundAutoSync
      clearAdminTables();
      resetAdminScanProgressForTest();
      const staleRowP28 = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-STALE-P28", lmsClassId: "lms_stale_p28", status: "Running", mainTeacher: "GV Cũ" },
        classByIdData: {
          id: "lms_stale_p28",
          name: "VT-STALE-P28",
          status: "Running",
          students: [{ activeInClass: true, student: { id: "s1", fullName: "HV Stale" } }],
          slots: makeSlots({ classCode: "VT-STALE-P28", occurredCount: 4, students: [{ id: "s1", fullName: "HV Stale" }] }),
        },
        submissionGqlData: null,
        studentWorks: [],
      });
      const pendingRowP28 = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-PEND-P28", lmsClassId: "lms_pend_p28", status: "Running", mainTeacher: "GV Pending" },
        classByIdData: {
          id: "lms_pend_p28",
          name: "VT-PEND-P28",
          status: "Running",
          students: [{ activeInClass: true, student: { id: "s2", fullName: "HV Pending" } }],
          slots: makeSlots({ classCode: "VT-PEND-P28", occurredCount: 2, students: [{ id: "s2", fullName: "HV Pending" }] }),
        },
        submissionGqlData: null,
        studentWorks: [],
      });
      adminCenterRepo.upsertClass(staleRowP28);
      adminCenterRepo.upsertClass(pendingRowP28);

      const activePayloadP28 = {
        id: "lms_act_p28",
        name: "VT-ACT-P28",
        status: "RUNNING",
        students: [{ activeInClass: true, student: { id: "s3", fullName: "HV Active" } }],
        slots: makeSlots({ classCode: "VT-ACT-P28", occurredCount: 4, students: [{ id: "s3", fullName: "HV Active" }] }),
      };
      const pendingLmsPayloadP28 = {
        id: "lms_pend_p28",
        name: "VT-PEND-P28",
        status: "PENDING",
        students: [{ activeInClass: true, student: { id: "s2", fullName: "HV Pending" } }],
        slots: makeSlots({ classCode: "VT-PEND-P28", occurredCount: 0, students: [{ id: "s2", fullName: "HV Pending" }] }),
      };

      // (i) Background auto-sync MUST NOT eagerly delete VT-PEND-P28 or prune VT-STALE-P28!
      const bgP28Res = await scanAdminCenterClasses({
        scope: "ALL",
        centerCode: "205ALHP",
        isBackgroundAutoSync: true,
        teachingDeps: verifiedEmptyDeps as any,
        lmsBundleOverride: {
          discoveredClasses: [
            { lmsClassId: "lms_act_p28", classCode: "VT-ACT-P28", courseName: "JSB", status: "RUNNING", startDate: "", endDate: "", mainTeacher: "GV A", assistantTeacher: "" },
            { lmsClassId: "lms_pend_p28", classCode: "VT-PEND-P28", courseName: "JSB", status: "PENDING", startDate: "", endDate: "", mainTeacher: "GV Pending", assistantTeacher: "" },
          ],
          perClass: new Map([
            ["VT-ACT-P28", { classByIdData: activePayloadP28, submissionGqlData: { lessons: [], students: [], submissions: [] }, studentWorks: [] }],
            ["VT-PEND-P28", { classByIdData: pendingLmsPayloadP28, submissionGqlData: { lessons: [], students: [], submissions: [] }, studentWorks: [] }],
          ]),
          stoppedEarly: false,
          discoveryComplete: true,
        },
        lmsDirectoryOverride: {
          directoryComplete: true,
          pagesFetched: 1,
          teachers: [{ id: "t_a", fullName: "GV A", username: "gva", workEmail: "a@mindx.edu.vn", isActive: true }],
        },
      });
      assert.equal(bgP28Res.status, "COMPLETED");
      assert.ok(adminCenterRepo.findClass("VT-STALE-P28"), "P2-8: background sync must NOT prune stale classes");
      assert.ok(
        adminCenterRepo.findClass("VT-PEND-P28"),
        "P2-8: background sync must NOT eagerly delete cached PENDING rows mid-loop!"
      );

      // (ii) Manual ALL scan where saveScanSnapshotWithRunCompletion throws -> 0 rows pruned!
      resetAdminScanProgressForTest();
      const origSaveSnap = adminCenterRepo.saveScanSnapshotWithRunCompletion.bind(adminCenterRepo);
      (adminCenterRepo as any).saveScanSnapshotWithRunCompletion = () => {
        throw new Error("Simulated snapshot constraint failure");
      };
      try {
        const failSnapRes = await scanAdminCenterClasses({
          scope: "ALL",
          centerCode: "205ALHP",
          isBackgroundAutoSync: false,
          teachingDeps: verifiedEmptyDeps as any,
          lmsBundleOverride: {
            discoveredClasses: [
              { lmsClassId: "lms_act_p28", classCode: "VT-ACT-P28", courseName: "JSB", status: "RUNNING", startDate: "", endDate: "", mainTeacher: "GV A", assistantTeacher: "" },
            ],
            perClass: new Map([
              ["VT-ACT-P28", { classByIdData: activePayloadP28, submissionGqlData: { lessons: [], students: [], submissions: [] }, studentWorks: [] }],
            ]),
            stoppedEarly: false,
            discoveryComplete: true,
          },
          lmsDirectoryOverride: {
            directoryComplete: true,
            pagesFetched: 1,
            teachers: [{ id: "t_a", fullName: "GV A", username: "gva", workEmail: "a@mindx.edu.vn", isActive: true }],
          },
        });
        assert.equal(failSnapRes.status, "FAILED");
        assert.ok(
          adminCenterRepo.findClass("VT-STALE-P28"),
          "P2-8: When snapshot commit fails, VT-STALE-P28 MUST NOT have been pruned!"
        );
      } finally {
        (adminCenterRepo as any).saveScanSnapshotWithRunCompletion = origSaveSnap;
      }

      // 9f. P2-9: Empty directoryComplete=true MUST NOT wipe cached directory & must emit warning!
      resetAdminScanProgressForTest();
      assert.equal(adminCenterRepo.listTeacherDirectory("205ALHP").length, 1);
      const emptyDirRes = await scanAdminCenterClasses({
        scope: "ALL",
        centerCode: "205ALHP",
        isBackgroundAutoSync: false,
        teachingDeps: verifiedEmptyDeps as any,
        lmsBundleOverride: {
          discoveredClasses: [
            { lmsClassId: "lms_act_p28", classCode: "VT-ACT-P28", courseName: "JSB", status: "RUNNING", startDate: "", endDate: "", mainTeacher: "GV A", assistantTeacher: "" },
          ],
          perClass: new Map([
            ["VT-ACT-P28", { classByIdData: activePayloadP28, submissionGqlData: { lessons: [], students: [], submissions: [] }, studentWorks: [] }],
          ]),
          stoppedEarly: false,
          discoveryComplete: true,
        },
        lmsDirectoryOverride: {
          directoryComplete: true,
          pagesFetched: 1,
          teachers: [],
        },
      });
      assert.equal(
        adminCenterRepo.listTeacherDirectory("205ALHP").length,
        1,
        "P2-9: Empty teachers list MUST NEVER wipe cached admin_teacher_directory!"
      );
      assert.equal(emptyDirRes.overview.directoryStatus?.directoryComplete, false);
      assert.notEqual(emptyDirRes.status, "COMPLETED");

      // 9f-2 (BUG #6): Incomplete teacher directory (`directoryComplete=false`, 0 teachers + error)
      // when classes succeed 100% MUST mark run PARTIAL (never COMPLETED), keep latest snapshot UNCHANGED,
      // preserve cached teacher directory, and NEVER prune classes!
      resetAdminScanProgressForTest();
      const baselineSnapBeforeBug6 = adminCenterRepo.getLatestScanSnapshot("205ALHP");
      assert.ok(baselineSnapBeforeBug6, "Precondition: valid previous snapshot baseline exists");
      const snapCountBeforeBug6 = adminCenterRepo.listScanSnapshots("205ALHP").length;
      assert.ok(
        adminCenterRepo.findClass("VT-STALE-P28"),
        "Precondition: VT-STALE-P28 exists before incomplete-directory scan"
      );

      const incompleteDirBug6Res = await scanAdminCenterClasses({
        scope: "ALL",
        centerCode: "205ALHP",
        isBackgroundAutoSync: false,
        teachingDeps: verifiedEmptyDeps as any,
        lmsBundleOverride: {
          discoveredClasses: [
            { lmsClassId: "lms_act_p28", classCode: "VT-ACT-P28", courseName: "JSB", status: "RUNNING", startDate: "", endDate: "", mainTeacher: "GV A", assistantTeacher: "" },
          ],
          perClass: new Map([
            ["VT-ACT-P28", { classByIdData: activePayloadP28, submissionGqlData: { lessons: [], students: [], submissions: [] }, studentWorks: [] }],
          ]),
          stoppedEarly: false,
          discoveryComplete: true,
        },
        lmsDirectoryOverride: {
          teachers: [],
          directoryComplete: false,
          pagesFetched: 0,
          error: "LMS_TEACHER_DIRECTORY_503_TRUNCATED",
        },
      });
      assert.equal(
        incompleteDirBug6Res.status,
        "PARTIAL",
        `BUG #6: directoryComplete=false MUST force PARTIAL (not COMPLETED), got ${incompleteDirBug6Res.status}`
      );
      assert.equal(incompleteDirBug6Res.success, false);
      assert.ok(
        (incompleteDirBug6Res.warnings || []).some((w) =>
          w.includes("LMS_TEACHER_DIRECTORY_503_TRUNCATED")
        ),
        "BUG #6: directoryComplete=false error MUST be pushed into runWarnings"
      );
      assert.equal(
        adminCenterRepo.getLatestScanSnapshot("205ALHP")?.snapshotId,
        baselineSnapBeforeBug6.snapshotId,
        "BUG #6: directoryComplete=false MUST NOT create a new snapshot (previous baseline stays intact)"
      );
      assert.equal(
        adminCenterRepo.listScanSnapshots("205ALHP").length,
        snapCountBeforeBug6,
        "BUG #6: snapshot count must remain unchanged when directoryComplete=false"
      );
      assert.equal(
        adminCenterRepo.listTeacherDirectory("205ALHP").length,
        1,
        "BUG #6: cached teacher directory must remain intact"
      );
      assert.equal(incompleteDirBug6Res.overview.directoryStatus?.directoryComplete, false);
      assert.ok(
        adminCenterRepo.findClass("VT-STALE-P28"),
        "BUG #6: directoryComplete=false MUST NOT prune existing classes"
      );

      // 9g. P3 polish: NFD "Có mặt" -> PRESENT, id+username same-teacher dedup != MULTI_TEACHER, 0-row TEACHING_ONLY -> PARTIAL
      const p3Rec = computeAdminClassAudits({
        centerCode: "205ALHP",
        rawClassMeta: { classCode: "VT-P3-01", lmsClassId: "lms_p3_01", status: "Running" },
        classByIdData: {
          id: "lms_p3_01",
          name: "VT-P3-01",
          status: "Running",
          teachers: [
            { isActive: true, role: { name: "Lecturer" }, teacher: { id: "t_p3", fullName: "Nguyễn Văn P3", username: "gvp3" } },
          ],
          students: [{ activeInClass: true, student: { id: "s1", fullName: "HV P3" } }],
          slots: makeSlots({
            classCode: "VT-P3-01",
            occurredCount: 3,
            students: [{ id: "s1", fullName: "HV P3" }],
            mainTeacher: { id: "t_p3", fullName: "Nguyễn Văn P3", username: "gvp3" },
            slotOverrides: {
              3: {
                teacherAttendance: [
                  { status: "Có mặt".normalize("NFD"), teacher: { id: "t_p3", fullName: "Nguyễn Văn P3" } },
                  { status: "PRESENT", teacher: { username: "gvp3", fullName: "Nguyễn Văn P3" } },
                ],
              },
            },
          }),
        },
        submissionGqlData: null,
        studentWorks: [],
      });
      const wP3 = JSON.parse(p3Rec.weeklyOpsJson);
      assert.equal(
        wP3.evaluatedSessionTeacherPresence,
        "PRESENT",
        "P3: NFD 'Có mặt' + id/username duplicate for same teacher must resolve to single PRESENT, not MULTI_TEACHER"
      );

      clearAdminTables();
      resetAdminScanProgressForTest();
      const emptyTeachingOnly = await scanAdminCenterClasses({
        scope: "TEACHING_ONLY",
        centerCode: "205ALHP",
        teachingDeps: verifiedEmptyDeps as any,
      });
      assert.equal(
        emptyTeachingOnly.status,
        "PARTIAL",
        "P3: TEACHING_ONLY on 0 classes must return PARTIAL with warning, not silently COMPLETED"
      );
      assert.ok((emptyTeachingOnly.warnings || []).length > 0);
    }
    console.log("  -> PASS [TIDC-09]");

    // =========================================================================
    // [TIDC-10] Item #1 (v3.9.69): Unique class ID counting & repeated/intra-page duplicate fail-closed
    // =========================================================================
    console.log("\n[TIDC-10] Testing unique class ID pagination counting & repeated/intra-page duplicate fail-closed...");
    {
      clearAdminTables();
      resetAdminScanProgressForTest();

      const pagEmptyTeachingDeps = {
        httpClient: {
          getHtmlPage: async (rel: string) =>
            rel.includes("check_nhanxet.php")
              ? buildVerifiedBcnbHtml({ rel })
              : "<table><thead><tr><th>STT</th></tr></thead><tbody></tbody></table>",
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

      const pagTeacher = { id: "t_pag_1", fullName: "GV Pag", username: "gvpag" };
      const pagStu = [{ id: "st_pag_1", fullName: "HV Pag 1" }];
      const pagClassA = {
        id: "lms_pag_a",
        name: "VT-PAG-A",
        status: "RUNNING",
        startDate: "2026-09-01",
        endDate: "2027-02-01",
        course: { id: "c_pag", name: "JS Basic" },
        teachers: [{ isActive: true, role: { name: "Lecturer" }, teacher: pagTeacher }],
        students: pagStu.map((s) => ({ activeInClass: true, student: s })),
        slots: makeSlots({
          classCode: "VT-PAG-A",
          occurredCount: 4,
          students: pagStu,
          mainTeacher: pagTeacher,
        }),
      };
      const pagClassB = {
        id: "lms_pag_b",
        name: "VT-PAG-B",
        status: "RUNNING",
        startDate: "2026-09-01",
        endDate: "2027-02-01",
        course: { id: "c_pag", name: "JS Basic" },
        teachers: [{ isActive: true, role: { name: "Lecturer" }, teacher: pagTeacher }],
        students: pagStu.map((s) => ({ activeInClass: true, student: s })),
        slots: makeSlots({
          classCode: "VT-PAG-B",
          occurredCount: 4,
          students: pagStu,
          mainTeacher: pagTeacher,
        }),
      };
      const pagDirTeachers = [
        {
          id: pagTeacher.id,
          fullName: pagTeacher.fullName,
          username: pagTeacher.username,
          email: "gvpag@mindx.edu.vn",
          isActive: true,
        },
      ];

      // Seed baseline COMPLETED scan with BOTH VT-PAG-A and VT-PAG-B + valid snapshot
      const baselinePagScan = await scanAdminCenterClasses({
        scope: "ALL",
        centerCode: "205ALHP",
        isBackgroundAutoSync: false,
        teachingDeps: pagEmptyTeachingDeps as any,
        lmsBundleOverride: {
          discoveredClasses: [
            { lmsClassId: pagClassA.id, classCode: "VT-PAG-A", courseName: "JS Basic", status: "RUNNING", startDate: "", endDate: "", mainTeacher: pagTeacher.fullName, assistantTeacher: "" },
            { lmsClassId: pagClassB.id, classCode: "VT-PAG-B", courseName: "JS Basic", status: "RUNNING", startDate: "", endDate: "", mainTeacher: pagTeacher.fullName, assistantTeacher: "" },
          ],
          perClass: new Map([
            ["VT-PAG-A", { classByIdData: pagClassA, submissionGqlData: { lessons: [], students: [], submissions: [] }, studentWorks: [] }],
            ["VT-PAG-B", { classByIdData: pagClassB, submissionGqlData: { lessons: [], students: [], submissions: [] }, studentWorks: [] }],
          ]),
          stoppedEarly: false,
          discoveryComplete: true,
        },
        lmsDirectoryOverride: {
          directoryComplete: true,
          pagesFetched: 1,
          teachers: [{ id: pagTeacher.id, fullName: pagTeacher.fullName, username: pagTeacher.username, workEmail: "gvpag@mindx.edu.vn", isActive: true }],
        },
      });
      assert.equal(baselinePagScan.status, "COMPLETED");
      const baselinePagSnapId = adminCenterRepo.getLatestScanSnapshot("205ALHP")?.snapshotId;
      assert.ok(baselinePagSnapId, "Baseline snapshot must exist before pagination fault tests");
      const baselinePagSnapCount = adminCenterRepo.listScanSnapshots("205ALHP").length;
      assert.ok(adminCenterRepo.findClass("VT-PAG-B"), "Precondition: VT-PAG-B exists");

      // Positive control: clean 2-page unique discovery MUST return COMPLETED (proving transport mock is valid!)
      const runPagControl = async () => {
        resetAdminScanProgressForTest();
        setLmsHttpTransportForTest(async ({ body }) => {
          const parsed = JSON.parse(String(body || "{}"));
          const op = String(parsed.operationName || "");
          const vars = parsed.variables || {};
          if (op === "LmsGetClasses" || op === "LmsGetClassesMinimal") {
            const statuses: string[] = vars?.payload?.status_in || [];
            const pageIdx = Number(vars?.payload?.pageIndex || 0);
            if (statuses.includes("FINISHED")) {
              return {
                status: 200,
                headers: { "content-type": "application/json" },
                body: Buffer.from(JSON.stringify({ data: { classes: { data: [], pagination: { total: 0 } } } })),
              };
            }
            const pageData = pageIdx === 0 ? [pagClassA] : pageIdx === 1 ? [pagClassB] : [];
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(
                JSON.stringify({ data: { classes: { data: pageData, pagination: { total: 2 } } } })
              ),
            };
          }
          if (op === "GetClassById" || op === "GetClassByIdSafe") {
            const target = vars.id === pagClassB.id ? pagClassB : pagClassA;
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(JSON.stringify({ data: { classesById: target } })),
            };
          }
          if (op === "FindStudentSubmissionByClass") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(
                JSON.stringify({ data: { findStudentSubmissionByClass: { lessons: [], students: [], submissions: [] } } })
              ),
            };
          }
          if (op === "AdminFindWorks" || op === "AdminFindWorksMinimal") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(JSON.stringify({ data: { findAllStudentWorks: { data: [] } } })),
            };
          }
          if (op === "FindStudentLettersByClass") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(JSON.stringify({ data: { findStudentLettersPagination: { data: [] } } })),
            };
          }
          if (op === "LmsTeachersDirectory") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(
                JSON.stringify({ data: { teachers: { data: pagDirTeachers, pagination: { total: 1 } } } })
              ),
            };
          }
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: Buffer.from(JSON.stringify({ data: {} })),
          };
        });
        try {
          const ctrlRes = await scanAdminCenterClasses({
            scope: "ALL",
            centerCode: "205ALHP",
            isBackgroundAutoSync: false,
            httpOnlyNoPlaywright: true,
            teachingDeps: pagEmptyTeachingDeps as any,
          });
          assert.equal(
            ctrlRes.status,
            "COMPLETED",
            `Item #1 positive control MUST succeed COMPLETED, got ${ctrlRes.status} (error=${ctrlRes.error}, warnings=${JSON.stringify(ctrlRes.warnings)}, failed=${JSON.stringify(ctrlRes.failedClasses)})`
          );
        } finally {
          setLmsHttpTransportForTest(null);
        }
      };
      await runPagControl();
      const baselinePagSnapIdAfterCtrl = adminCenterRepo.getLatestScanSnapshot("205ALHP")?.snapshotId;
      assert.ok(baselinePagSnapIdAfterCtrl);
      const baselinePagSnapCountAfterCtrl = adminCenterRepo.listScanSnapshots("205ALHP").length;

      const runPagFaultScenario = async (
        label: string,
        runningPages: Array<{ data: any[]; total: number | null }>
      ) => {
        resetAdminScanProgressForTest();
        setLmsHttpTransportForTest(async ({ body }) => {
          const parsed = JSON.parse(String(body || "{}"));
          const op = String(parsed.operationName || "");
          const vars = parsed.variables || {};
          if (op === "LmsGetClasses" || op === "LmsGetClassesMinimal") {
            const statuses: string[] = vars?.payload?.status_in || [];
            const pageIdx = Number(vars?.payload?.pageIndex || 0);
            if (statuses.includes("FINISHED")) {
              return {
                status: 200,
                headers: { "content-type": "application/json" },
                body: Buffer.from(JSON.stringify({ data: { classes: { data: [], pagination: { total: 0 } } } })),
              };
            }
            const page = runningPages[pageIdx] || { data: [], total: runningPages[0]?.total ?? 0 };
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(
                JSON.stringify({
                  data: {
                    classes: {
                      data: page.data,
                      ...(page.total !== null ? { pagination: { total: page.total } } : {}),
                    },
                  },
                })
              ),
            };
          }
          if (op === "GetClassById" || op === "GetClassByIdSafe") {
            const target = vars.id === pagClassB.id ? pagClassB : pagClassA;
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(JSON.stringify({ data: { classesById: target } })),
            };
          }
          if (op === "FindStudentSubmissionByClass") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(
                JSON.stringify({ data: { findStudentSubmissionByClass: { lessons: [], students: [], submissions: [] } } })
              ),
            };
          }
          if (op === "AdminFindWorks" || op === "AdminFindWorksMinimal") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(JSON.stringify({ data: { findAllStudentWorks: { data: [] } } })),
            };
          }
          if (op === "FindStudentLettersByClass") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(JSON.stringify({ data: { findStudentLettersPagination: { data: [] } } })),
            };
          }
          if (op === "LmsTeachersDirectory") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(
                JSON.stringify({ data: { teachers: { data: pagDirTeachers, pagination: { total: 1 } } } })
              ),
            };
          }
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: Buffer.from(JSON.stringify({ data: {} })),
          };
        });

        try {
          const res = await scanAdminCenterClasses({
            scope: "ALL",
            centerCode: "205ALHP",
            isBackgroundAutoSync: false,
            httpOnlyNoPlaywright: true,
            teachingDeps: pagEmptyTeachingDeps as any,
          });
          assert.equal(
            res.status,
            "PARTIAL",
            `Item #1 [${label}]: MUST fail-closed to PARTIAL (not COMPLETED), got ${res.status}`
          );
          assert.equal(res.success, false, `Item #1 [${label}]: success must be false`);
          assert.equal(
            adminCenterRepo.getLatestScanSnapshot("205ALHP")?.snapshotId,
            baselinePagSnapIdAfterCtrl,
            `Item #1 [${label}]: prior snapshot MUST remain unchanged`
          );
          assert.equal(
            adminCenterRepo.listScanSnapshots("205ALHP").length,
            baselinePagSnapCountAfterCtrl,
            `Item #1 [${label}]: 0 new snapshots may be created`
          );
          assert.ok(
            adminCenterRepo.findClass("VT-PAG-B"),
            `Item #1 [${label}]: pre-existing class VT-PAG-B MUST NOT be pruned!`
          );
        } finally {
          setLmsHttpTransportForTest(null);
        }
      };

      // (a) 2-page repeated class A (total: 2, page 0 = [A], page 1 = [A])
      await runPagFaultScenario("2-page-repeated-A", [
        { data: [pagClassA], total: 2 },
        { data: [pagClassA], total: 2 },
      ]);

      // (b) Single-page intra-duplicate (total: 2, page 0 = [A, A], page 1 = [])
      await runPagFaultScenario("single-page-intra-dup", [
        { data: [pagClassA, pagClassA], total: 2 },
        { data: [], total: 2 },
      ]);

      // (c) Partial overlap missing total (total: 3, page 0 = [A, B], page 1 = [B, B])
      await runPagFaultScenario("partial-overlap-missing-total", [
        { data: [pagClassA, pagClassB], total: 3 },
        { data: [pagClassB, pagClassB], total: 3 },
      ]);

      // (d) Missing class id on page -> fail-closed
      await runPagFaultScenario("missing-id-on-page", [
        { data: [pagClassA, { id: "", name: "VT-NO-ID", status: "RUNNING" }], total: 2 },
      ]);
    }
    console.log("  -> PASS [TIDC-10]");

    console.log(
      "\n✅ ALL ADMIN TEACHER IDENTITY, B1..B6, SNAPSHOT, DELTA, CSV & AUDIT-FIX TESTS PASSED (10/10)!"
    );
  } finally {
    setLmsHttpTransportForTest(null);
    closeDb();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
