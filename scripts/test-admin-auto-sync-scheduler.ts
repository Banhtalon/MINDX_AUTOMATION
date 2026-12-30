import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "mindx-admin-auto-sync-2b-")
);
const tempConfigDir = path.join(tempDir, "config");
const tempTokenDir = path.join(tempDir, "tokens");
const tempRoleDir = path.join(tempDir, "role-state");
const tempPwAuthDir = path.join(tempDir, "pw-auth");
fs.mkdirSync(tempConfigDir, { recursive: true });
fs.mkdirSync(tempTokenDir, { recursive: true });
fs.mkdirSync(tempRoleDir, { recursive: true });
fs.mkdirSync(tempPwAuthDir, { recursive: true });

process.env.MINDX_DATA_DIR = tempDir;
process.env.MINDX_DB_PATH = path.join(tempDir, "mindx_auto_sync_test.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempDir, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = tempRoleDir;
process.env.MINDX_LMS_TOKEN_DIR = tempTokenDir;
process.env.MINDX_PLAYWRIGHT_AUTH_DIR = tempPwAuthDir;
process.env.ALLOWED_LOCAL_DIRS = tempDir;
process.env.MINDX_DISABLE_SCHEDULER = "1";

// Deterministic dummy test credentials (0 real secrets)
process.env.ADMIN_LMS_USERNAME = "admin_sched_test@mindx.edu.vn";
process.env.ADMIN_LMS_PASSWORD = "DummyAdminSchedSecret_999";
process.env.ADMIN_TEACHING_USERNAME = "admin_teaching_sched_test";
process.env.ADMIN_TEACHING_PASSWORD = "DummyTeachingSchedSecret_888";
process.env.ADMIN_CENTER_CODE = "205ALHP";
process.env.ADMIN_LMS_CENTRE_IDS = "centre_205alhp";
process.env.MINDX_LMS_API_READ = "true";

// Test SMTP settings to verify safe masking in overview.emailConfigStatus
const RAW_TEST_SMTP_PASS = "abcd efgh ijkl mnop";
const STRIPPED_TEST_SMTP_PASS = "abcdefghijklmnop";
const RAW_TRIAL_EMAIL = "trial.qa@mindx.edu.vn";
const RAW_MGR_EMAIL_1 = "lead.one@mindx.edu.vn";
const RAW_MGR_EMAIL_2 = "lead.two@mindx.edu.vn";
process.env.SMTP_HOST = "smtp.gmail.com";
process.env.SMTP_PORT = "587";
process.env.SMTP_USE_TLS = "starttls";
process.env.SMTP_USERNAME = "bot.sender@mindx.edu.vn";
process.env.SMTP_PASSWORD = RAW_TEST_SMTP_PASS;
process.env.SMTP_FROM = "MindX Bot <bot.sender@mindx.edu.vn>";
process.env.ADMIN_EMAIL_TRIAL_TO = RAW_TRIAL_EMAIL;
process.env.ADMIN_EMAIL_MANAGER_ALLOWLIST = `${RAW_MGR_EMAIL_1}, ${RAW_MGR_EMAIL_2}`;

const REAL_DB_PATH = path.resolve(process.cwd(), "data", "mindx_bot.db");
const realDbExistedBefore = fs.existsSync(REAL_DB_PATH);

function vnMs(ymd: string, hm: string, sec: number = 0): number {
  const [y, m, d] = ymd.split("-").map(Number);
  const [hh, mm] = hm.split(":").map(Number);
  return Date.UTC(y, m - 1, d, hh, mm, sec, 0) - 7 * 60 * 60 * 1000;
}

function sha256Hex(val: string): string {
  return crypto.createHash("sha256").update(val, "utf8").digest("hex");
}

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

function makeFakeAdminTokenFile(tokenDir: string, email: string) {
  const fakeExp = Math.floor(Date.now() / 1000) + 3600;
  const fakeHeader = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const fakePayload = Buffer.from(
    JSON.stringify({ exp: fakeExp, user_id: "admin_uid_sched_1", email })
  ).toString("base64url");
  fs.writeFileSync(
    path.join(tokenDir, "lms_token_admin.json"),
    JSON.stringify({
      role: "ADMIN",
      username: email,
      email,
      userId: "admin_uid_sched_1",
      firebaseApiKey: "AIzaDummyKeyAutoSyncTest",
      idToken: `${fakeHeader}.${fakePayload}.sig`,
      refreshToken: "fake_refresh_token_sched",
      expiresAtMs: fakeExp * 1000,
      updatedAt: new Date().toISOString(),
    }),
    "utf8"
  );
}

function makeHealthySlots(params: {
  classCode: string;
  occurredCount: number;
  students: Array<{ id: string; fullName: string }>;
  teacher: { id: string; fullName: string; username: string };
}) {
  const slots: any[] = [];
  for (let idx = 0; idx < 14; idx++) {
    const sn = idx + 1;
    const occurred = sn <= params.occurredCount;
    const slotDate = occurred
      ? buildPastIsoDate((params.occurredCount - sn) * 7 + 1)
      : buildFutureIsoDate((sn - params.occurredCount) * 7);
    slots.push({
      _id: `slot_${params.classCode}_${sn}`,
      index: idx,
      date: slotDate,
      startTime: slotDate,
      summary: occurred ? `<p>Nội dung buổi ${sn}</p>` : "",
      homework: "",
      teachers: [
        {
          isActive: true,
          role: { name: "Lecturer" },
          teacher: params.teacher,
        },
      ],
      teacherAttendance: occurred
        ? [{ status: "ATTENDED", teacher: params.teacher }]
        : [],
      studentAttendance: params.students.map((stu) => ({
        _id: `sa_${params.classCode}_${sn}_${stu.id}`,
        student: stu,
        status: occurred ? "ATTENDED" : "",
        comment: occurred ? "Con học tích cực và hoàn thành bài." : "",
        commentByAreas:
          occurred && (sn === 5 || sn === 9)
            ? [{ type: "CHECKPOINT", checkpoint: { checkpointScore: 4, practiceScore: 4.5 } }]
            : [],
      })),
    });
  }
  return slots;
}

function makeCodingSubmissions(params: {
  classCode: string;
  students: Array<{ id: string; fullName: string }>;
  sessions: number[];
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
      submissions.push({
        id: `sub_${params.classCode}_${sn}_${stu.id}`,
        lessonId: `les_${params.classCode}_${sn}`,
        studentUid: `uid_${stu.id}`,
        category: "PRACTICE_TASK",
        status: "MARKED",
        score: 85,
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
    resetAdminScanProgressForTest,
    scanAdminCenterClasses,
  } = await import("../src/lib/admin-center/admin-lms-scanner");
  const {
    computeNextAutoSyncSlot,
    evaluateAutoSyncTickOnce,
    getAdminAutoSyncStatus,
    readAdminAutoSyncConfig,
    resetAdminAutoSyncSchedulerForTest,
    resolveAutoSyncConfigPath,
    startAdminAutoSyncScheduler,
    updateAdminAutoSyncConfig,
  } = await import("../src/lib/admin-center/admin-auto-sync-scheduler");
  const {
    getIsoWeekDateRange,
    getPreviousIsoWeek,
    getVietnamIsoWeek,
  } = await import("../src/lib/admin-center/admin-teaching-scraper");
  const {
    lmsHttpClient,
    setLmsHttpTransportForTest,
  } = await import("../src/lib/lms/lms-http-client");
  const { authService } = await import("../src/lib/playwright/auth");
  const instrumentationMod = await import("../src/instrumentation");
  const autoSyncRoute = await import("../src/app/api/admin-center/auto-sync/route");

  const clearTables = () => {
    const db = getDb();
    db.prepare(`DELETE FROM admin_center_classes`).run();
    db.prepare(`DELETE FROM admin_center_scan_snapshots`).run();
    db.prepare(`DELETE FROM admin_center_scan_runs`).run();
    db.prepare(`DELETE FROM admin_teacher_identity_links`).run();
    db.prepare(`DELETE FROM admin_teacher_directory`).run();
    db.prepare(`DELETE FROM admin_scan_locks`).run();
    db.prepare(`DELETE FROM admin_auto_sync_runs`).run();
    db.prepare(`DELETE FROM admin_email_audit_logs`).run();
    db.prepare(`DELETE FROM admin_email_preview_tokens`).run();
  };

  const buildVerifiedBcnbHtml = (rel: string, rowsHtml: string = "") => {
    const curWeek = getVietnamIsoWeek();
    const prevWeek = getPreviousIsoWeek(curWeek.week, curWeek.year)!;
    const isPrev = /[?&]week=/.test(rel);
    const target = isPrev ? prevWeek : curWeek;
    const range = getIsoWeekDateRange(target.year, target.week)!;
    return `<!doctype html><html><body>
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
        <tbody>${isPrev ? "" : rowsHtml}</tbody>
      </table>
    </body></html>`;
  };

  const makeMockTeachingDeps = (params?: {
    classes?: Array<{ code: string; teacher: string; sessionNum: number; students: string[] }>;
    makeupRowsHtml?: string;
  }): any => {
    const classes = params?.classes || [];
    const hocbuHtml = `<html><body><table>
      <thead><tr><th>STT</th><th>Mã lớp</th><th>Học viên</th><th>Buổi</th><th>Giảng viên</th><th>Trạng thái</th></tr></thead>
      <tbody>${params?.makeupRowsHtml || ""}</tbody>
    </table></body></html>`;

    return {
      httpClient: {
        getHtmlPage: async (rel: string) => {
          if (rel.includes("check_nhanxet.php")) {
            return buildVerifiedBcnbHtml(rel);
          }
          if (rel.includes("hocbu.php")) {
            return hocbuHtml;
          }
          return "<table><thead><tr><th>STT</th></tr></thead><tbody></tbody></table>";
        },
      },
      reportCardTransport: {
        getStudents: async (clsCode: string) => {
          const found = classes.find((c) => c.code === String(clsCode || "").trim().toUpperCase());
          return (found?.students || []).map((name, idx) => ({
            id: idx + 1,
            student_name: name,
            status: "active",
          }));
        },
        getExercises: async () => [
          { id: 1, title: "BTVN Buổi 1", session_number: 1 },
          { id: 2, title: "BTVN Buổi 2", session_number: 2 },
        ],
        getScores: async (clsCode: string) => {
          const found = classes.find((c) => c.code === String(clsCode || "").trim().toUpperCase());
          return (found?.students || []).map((name) => ({
            student_name: name,
            scores: { "1": "8.5", "2": "8.5" },
          }));
        },
      },
      projectTransport: {
        getProject: async () => null,
        getTasks: async () => [],
        getTaskProgress: async () => ({}),
      },
    };
  };

  console.log("=== TEST ĐỢT 2B: AUTO-SYNC SCHEDULER + LEASE LOCK FENCING + HTTP-ONLY + OVERVIEW ===");

  // =========================================================================
  // [AS-01] Default OFF, Config Validation, Atomic Persistence & API Route
  // =========================================================================
  console.log("\n[AS-01] Testing default OFF, strict HH:MM validation, atomic JSON persistence & /api/admin-center/auto-sync...");
  clearTables();
  resetAdminAutoSyncSchedulerForTest();

  const cfgPath = resolveAutoSyncConfigPath();
  assert.ok(cfgPath.startsWith(tempDir), `Expected config path inside tempDir, got ${cfgPath}`);
  assert.equal(fs.existsSync(cfgPath), false, "Config file must not exist before first write");

  const defaultStatus = getAdminAutoSyncStatus("205ALHP", vnMs("2026-12-26", "07:30"));
  assert.equal(defaultStatus.config.enabled, false, "Auto-sync MUST default to OFF");
  assert.deepEqual(defaultStatus.config.times, ["08:00", "20:30"]);
  assert.equal(defaultStatus.config.includeMakeupClasses, true);
  assert.equal(defaultStatus.schedulerRunning, false);
  assert.equal(defaultStatus.nextScheduledSlotKey, null);
  assert.equal(defaultStatus.nextScheduledAtIso, null);
  assert.equal(fs.existsSync(cfgPath), false, "Read-only getAdminAutoSyncStatus must NOT create file");

  // Env guard & instrumentation safety
  const startRes = startAdminAutoSyncScheduler();
  assert.equal(startRes.started, false);
  assert.equal(startRes.reason, "DISABLED_BY_ENV");
  await instrumentationMod.register();
  assert.equal(getAdminAutoSyncStatus("205ALHP").schedulerRunning, false);

  // Route GET (local vs forbidden cross-origin)
  const deniedGet = await autoSyncRoute.GET(
    new Request("http://127.0.0.1:3000/api/admin-center/auto-sync", {
      headers: { host: "127.0.0.1:3000", origin: "https://evil.example" },
    })
  );
  assert.equal(deniedGet.status, 403, "Non-local origin must be blocked");

  const okGet = await autoSyncRoute.GET(
    new Request("http://127.0.0.1:3000/api/admin-center/auto-sync?centerCode=205ALHP", {
      headers: { host: "127.0.0.1:3000" },
    })
  );
  assert.equal(okGet.status, 200);
  const okGetJson = await okGet.json();
  assert.equal(okGetJson.success, true);
  assert.equal(okGetJson.status.config.enabled, false);

  // Route POST invalid cases -> HTTP 400
  const invalidPayloads = [
    { enabled: true, times: [], includeMakeupClasses: true },
    { enabled: true, times: ["24:00"], includeMakeupClasses: true },
    { enabled: true, times: ["8:00"], includeMakeupClasses: true },
    { enabled: true, times: ["08:60"], includeMakeupClasses: true },
    { enabled: false, times: ["not-a-time"], includeMakeupClasses: true },
    {
      enabled: true,
      times: ["07:00", "08:00", "09:00", "10:00", "11:00", "12:00", "13:00"],
      includeMakeupClasses: true,
    },
    { enabled: "yes", times: ["08:00"], includeMakeupClasses: true },
    { enabled: true, times: ["08:00"], includeMakeupClasses: "true" },
  ];
  for (const badBody of invalidPayloads) {
    const res = await autoSyncRoute.POST(
      new Request("http://127.0.0.1:3000/api/admin-center/auto-sync", {
        method: "POST",
        headers: {
          host: "127.0.0.1:3000",
          "content-type": "application/json",
        },
        body: JSON.stringify(badBody),
      })
    );
    assert.equal(res.status, 400, `Expected 400 for payload ${JSON.stringify(badBody)}`);
  }

  // Route POST valid -> dedup, sort, persist preferences ONLY
  const okPost = await autoSyncRoute.POST(
    new Request("http://127.0.0.1:3000/api/admin-center/auto-sync", {
      method: "POST",
      headers: {
        host: "127.0.0.1:3000",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        centerCode: "205ALHP",
        enabled: true,
        times: ["20:30", "08:00", "08:00"],
        includeMakeupClasses: false,
      }),
    })
  );
  assert.equal(okPost.status, 200);
  const okPostJson = await okPost.json();
  assert.equal(okPostJson.success, true);
  assert.equal(okPostJson.status.config.enabled, true);
  assert.deepEqual(okPostJson.status.config.times, ["08:00", "20:30"]);
  assert.equal(okPostJson.status.config.includeMakeupClasses, false);
  assert.ok(fs.existsSync(cfgPath), "Config JSON should exist after POST");

  const rawPersisted = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  assert.deepEqual(
    Object.keys(rawPersisted).sort(),
    ["enabled", "includeMakeupClasses", "times", "updatedAt"],
    "JSON file MUST store user preferences ONLY (no run ledger)"
  );

  // Verify Asia/Ho_Chi_Minh next slot calculation (same day + rollover to next day)
  const cfgObj = readAdminAutoSyncConfig();
  const nextBeforeMorning = computeNextAutoSyncSlot(cfgObj, vnMs("2026-12-26", "07:59", 30));
  assert.equal(nextBeforeMorning.nextScheduledSlotKey, "2026-12-26 08:00");
  assert.equal(nextBeforeMorning.nextScheduledAtIso, new Date(vnMs("2026-12-26", "08:00", 0)).toISOString());

  const nextAfterEvening = computeNextAutoSyncSlot(cfgObj, vnMs("2026-12-26", "20:31", 0));
  assert.equal(nextAfterEvening.nextScheduledSlotKey, "2026-12-27 08:00");
  assert.equal(nextAfterEvening.nextScheduledAtIso, new Date(vnMs("2026-12-27", "08:00", 0)).toISOString());
  console.log("  -> PASS [AS-01]");

  // =========================================================================
  // [AS-02] Atomic Slot Dedup Across 2 Concurrent Ticks & Restarts in Same Minute
  // =========================================================================
  console.log("\n[AS-02] Testing atomic slot dedup across 2 concurrent ticks & restart in same minute...");
  clearTables();
  resetAdminAutoSyncSchedulerForTest();
  updateAdminAutoSyncConfig(
    { enabled: true, times: ["08:00", "20:30"], includeMakeupClasses: true },
    { centerCode: "205ALHP", nowMs: vnMs("2026-12-26", "07:00") }
  );

  let runnerCalls = 0;
  let capturedParams: any = null;
  const slowRunner = async (params: any) => {
    runnerCalls += 1;
    capturedParams = params;
    await new Promise((r) => setTimeout(r, 35));
    return {
      success: true,
      runId: "auto_run_dedup_1",
      status: "COMPLETED" as const,
      scannedCount: 5,
    };
  };

  const [tickA, tickB] = await Promise.all([
    evaluateAutoSyncTickOnce({
      centerCode: "205ALHP",
      nowMs: vnMs("2026-12-26", "08:00", 5),
      scanRunner: slowRunner,
      queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
      scanProgressProvider: () => ({ isRunning: false }),
    }),
    evaluateAutoSyncTickOnce({
      centerCode: "205ALHP",
      nowMs: vnMs("2026-12-26", "08:00", 12),
      scanRunner: slowRunner,
      queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
      scanProgressProvider: () => ({ isRunning: false }),
    }),
  ]);

  assert.equal(runnerCalls, 1, "Exactly 1 of 2 concurrent ticks in same minute must run");
  assert.deepEqual([tickA.action, tickB.action].sort(), ["ALREADY_CLAIMED", "COMPLETED"]);
  assert.equal(capturedParams.scope, "ALL");
  assert.equal(capturedParams.isBackgroundAutoSync, true);
  assert.equal(capturedParams.httpOnlyNoPlaywright, true);
  assert.equal(capturedParams.includeMakeup, true);

  // Simulate process restart and fire again in same minute 08:00:48
  resetAdminAutoSyncSchedulerForTest();
  const tickAfterRestart = await evaluateAutoSyncTickOnce({
    centerCode: "205ALHP",
    nowMs: vnMs("2026-12-26", "08:00", 48),
    scanRunner: slowRunner,
    queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
    scanProgressProvider: () => ({ isRunning: false }),
  });
  assert.equal(tickAfterRestart.action, "ALREADY_CLAIMED");
  assert.equal(runnerCalls, 1, "Restart within same minute must NOT re-execute slot");
  const runsAfterDedup = adminCenterRepo.listAutoSyncRuns("205ALHP", 10);
  assert.equal(runsAfterDedup.length, 1);
  assert.equal(runsAfterDedup[0].slotKey, "2026-12-26 08:00");
  assert.equal(runsAfterDedup[0].status, "COMPLETED");
  assert.equal(runsAfterDedup[0].runId, "auto_run_dedup_1");
  console.log("  -> PASS [AS-02]");

  // =========================================================================
  // [AS-03] Missed-Slot Recording After Downtime / Sleep (0 Catch-Up Burst!)
  // =========================================================================
  console.log("\n[AS-03] Testing missed-slot recording after sleep/downtime with 0 catch-up burst...");
  clearTables();
  resetAdminAutoSyncSchedulerForTest();
  updateAdminAutoSyncConfig(
    { enabled: true, times: ["08:00", "20:30"], includeMakeupClasses: true },
    { centerCode: "205ALHP", nowMs: vnMs("2026-12-27", "07:00") }
  );

  let sleepRunnerCalls = 0;
  const countingRunner = async () => {
    sleepRunnerCalls += 1;
    return {
      success: true,
      runId: `auto_run_sleep_${sleepRunnerCalls}`,
      status: "COMPLETED" as const,
      scannedCount: 2,
    };
  };

  // Tick 1 before morning slot -> initializes lastSeenTickMs
  const beforeSleep = await evaluateAutoSyncTickOnce({
    centerCode: "205ALHP",
    nowMs: vnMs("2026-12-27", "07:55", 0),
    scanRunner: countingRunner,
    queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
    scanProgressProvider: () => ({ isRunning: false }),
  });
  assert.equal(beforeSleep.action, "NO_SLOT_DUE");
  assert.equal(sleepRunnerCalls, 0);

  // Machine wakes up late at 21:15 after missing both 08:00 and 20:30 -> 0 catch-up runs!
  const afterSleep = await evaluateAutoSyncTickOnce({
    centerCode: "205ALHP",
    nowMs: vnMs("2026-12-27", "21:15", 0),
    scanRunner: countingRunner,
    queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
    scanProgressProvider: () => ({ isRunning: false }),
  });
  assert.equal(afterSleep.action, "MISSED_ONLY");
  assert.deepEqual(afterSleep.missedSlotKeys, ["2026-12-27 08:00", "2026-12-27 20:30"]);
  assert.equal(sleepRunnerCalls, 0, "MUST perform 0 catch-up runs on missed slots");

  const missedRuns = adminCenterRepo.listAutoSyncRuns("205ALHP", 10);
  assert.equal(missedRuns.length, 2);
  assert.ok(missedRuns.every((r) => r.status === "MISSED"));

  // Next day: wake directly ON 20:30 after sleeping since 07:50 -> 08:00 MISSED, 20:30 runs ONCE
  const wakeOnSecondSlot = await evaluateAutoSyncTickOnce({
    centerCode: "205ALHP",
    nowMs: vnMs("2026-12-28", "20:30", 10),
    lastSeenTickMs: vnMs("2026-12-28", "07:50", 0),
    scanRunner: countingRunner,
    queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
    scanProgressProvider: () => ({ isRunning: false }),
  });
  assert.equal(wakeOnSecondSlot.action, "COMPLETED");
  assert.deepEqual(wakeOnSecondSlot.missedSlotKeys, ["2026-12-28 08:00"]);
  assert.equal(sleepRunnerCalls, 1, "Only current 20:30 slot runs; 08:00 missed without catch-up");

  // P3-2a: Overnight sleep across midnight (2026-12-29 19:00 -> 2026-12-30 07:30) logs yesterday's 20:30 as MISSED (0 catch-up!)
  const overnightSleep = await evaluateAutoSyncTickOnce({
    centerCode: "205ALHP",
    nowMs: vnMs("2026-12-30", "07:30", 0),
    lastSeenTickMs: vnMs("2026-12-29", "19:00", 0),
    scanRunner: countingRunner,
    queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
    scanProgressProvider: () => ({ isRunning: false }),
  });
  assert.equal(overnightSleep.action, "MISSED_ONLY");
  assert.deepEqual(overnightSleep.missedSlotKeys, ["2026-12-29 20:30"]);
  assert.equal(sleepRunnerCalls, 1, "Overnight across-midnight sleep MUST execute 0 catch-up runs");

  // P3-2b: Cold restart overnight (no in-memory lastSeenTickMs; falls back to latest SQLite run up to 48h)
  clearTables();
  resetAdminAutoSyncSchedulerForTest();
  updateAdminAutoSyncConfig(
    { enabled: true, times: ["08:00", "20:30"], includeMakeupClasses: true },
    { centerCode: "205ALHP", nowMs: vnMs("2026-12-29", "07:00") }
  );
  const morningRunBeforeRestart = await evaluateAutoSyncTickOnce({
    centerCode: "205ALHP",
    nowMs: vnMs("2026-12-29", "08:00", 5),
    scanRunner: countingRunner,
    queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
    scanProgressProvider: () => ({ isRunning: false }),
  });
  assert.equal(morningRunBeforeRestart.action, "COMPLETED");
  assert.equal(sleepRunnerCalls, 2);

  // Simulate process stop overnight & reboot next morning at 2026-12-30 09:00
  resetAdminAutoSyncSchedulerForTest();
  const coldRebootNextMorning = await evaluateAutoSyncTickOnce({
    centerCode: "205ALHP",
    nowMs: vnMs("2026-12-30", "09:00", 0),
    scanRunner: countingRunner,
    queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
    scanProgressProvider: () => ({ isRunning: false }),
  });
  assert.equal(coldRebootNextMorning.action, "MISSED_ONLY");
  assert.deepEqual(coldRebootNextMorning.missedSlotKeys, [
    "2026-12-29 20:30",
    "2026-12-30 08:00",
  ]);
  assert.equal(sleepRunnerCalls, 2, "Cold restart overnight MUST record MISSED with 0 catch-up runs");

  // P3-2c: 5-day sleep respects 48h lookback bound (does not flood ancient days, 0 catch-up runs)
  const fiveDayWake = await evaluateAutoSyncTickOnce({
    centerCode: "205ALHP",
    nowMs: vnMs("2027-01-05", "09:00", 0),
    lastSeenTickMs: vnMs("2026-12-31", "19:00", 0),
    scanRunner: countingRunner,
    queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
    scanProgressProvider: () => ({ isRunning: false }),
  });
  assert.equal(fiveDayWake.action, "MISSED_ONLY");
  assert.deepEqual(fiveDayWake.missedSlotKeys, [
    "2027-01-03 20:30",
    "2027-01-04 08:00",
    "2027-01-04 20:30",
    "2027-01-05 08:00",
  ]);
  assert.equal(sleepRunnerCalls, 2);

  // BUG #7a: Cold restart with 0 prior runs in SQLite falls back to cfg.updatedAt -> records missed first slot (0 catch-up!)
  clearTables();
  resetAdminAutoSyncSchedulerForTest();
  updateAdminAutoSyncConfig(
    { enabled: true, times: ["08:00"], includeMakeupClasses: true },
    { centerCode: "205ALHP", nowMs: vnMs("2026-12-30", "07:00") }
  );
  assert.equal(adminCenterRepo.listAutoSyncRuns("205ALHP", 10).length, 0);
  // Simulate cold restart at 09:00 (`lastSeenTickMs` is null, 0 prior runs)
  resetAdminAutoSyncSchedulerForTest();
  const coldFirstMissed = await evaluateAutoSyncTickOnce({
    centerCode: "205ALHP",
    nowMs: vnMs("2026-12-30", "09:00", 0),
    scanRunner: countingRunner,
    queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
    scanProgressProvider: () => ({ isRunning: false }),
  });
  assert.equal(
    coldFirstMissed.action,
    "MISSED_ONLY",
    `BUG #7a: Expected MISSED_ONLY on cold restart after missing first slot, got ${coldFirstMissed.action}`
  );
  assert.deepEqual(coldFirstMissed.missedSlotKeys, ["2026-12-30 08:00"]);
  assert.equal(sleepRunnerCalls, 2, "BUG #7a: Cold restart missed first slot MUST perform 0 catch-up runs");
  const coldFirstRuns = adminCenterRepo.listAutoSyncRuns("205ALHP", 10);
  assert.equal(coldFirstRuns.length, 1);
  assert.equal(coldFirstRuns[0].slotKey, "2026-12-30 08:00");
  assert.equal(coldFirstRuns[0].status, "MISSED");

  // BUG #7b: Enabling at 09:05 with earlier slot 08:00 & 0 prior runs MUST NOT falsely mark 08:00 as MISSED!
  clearTables();
  resetAdminAutoSyncSchedulerForTest();
  updateAdminAutoSyncConfig(
    { enabled: true, times: ["08:00"], includeMakeupClasses: true },
    { centerCode: "205ALHP", nowMs: vnMs("2026-12-30", "09:05") }
  );
  resetAdminAutoSyncSchedulerForTest();
  const enabledAfterSlotTick = await evaluateAutoSyncTickOnce({
    centerCode: "205ALHP",
    nowMs: vnMs("2026-12-30", "09:10", 0),
    scanRunner: countingRunner,
    queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
    scanProgressProvider: () => ({ isRunning: false }),
  });
  assert.equal(enabledAfterSlotTick.action, "NO_SLOT_DUE");
  assert.deepEqual(enabledAfterSlotTick.missedSlotKeys, []);
  assert.equal(adminCenterRepo.listAutoSyncRuns("205ALHP", 10).length, 0);
  assert.equal(sleepRunnerCalls, 2);

  // BUG #7c: Cold restart after 5 days with 0 prior runs still respects 48h MISSED_LOOKBACK_MAX_MS
  clearTables();
  resetAdminAutoSyncSchedulerForTest();
  updateAdminAutoSyncConfig(
    { enabled: true, times: ["08:00"], includeMakeupClasses: true },
    { centerCode: "205ALHP", nowMs: vnMs("2026-12-25", "07:00") }
  );
  resetAdminAutoSyncSchedulerForTest();
  const coldFiveDaysFirst = await evaluateAutoSyncTickOnce({
    centerCode: "205ALHP",
    nowMs: vnMs("2026-12-30", "09:00", 0),
    scanRunner: countingRunner,
    queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
    scanProgressProvider: () => ({ isRunning: false }),
  });
  assert.equal(coldFiveDaysFirst.action, "MISSED_ONLY");
  assert.deepEqual(coldFiveDaysFirst.missedSlotKeys, [
    "2026-12-29 08:00",
    "2026-12-30 08:00",
  ]);
  assert.equal(sleepRunnerCalls, 2);

  // Item #10 (v3.9.69): Editing config mid-tick (adding 08:01 at 08:02 while 08:00 tick is running)
  // MUST NOT overwrite lastSeenTickMs back to 08:00 or falsely record 08:01 as MISSED at 08:03!
  clearTables();
  resetAdminAutoSyncSchedulerForTest();
  updateAdminAutoSyncConfig(
    { enabled: true, times: ["08:00"], includeMakeupClasses: true },
    { centerCode: "205ALHP", nowMs: vnMs("2026-12-30", "07:00") }
  );
  let resolveMidTickStarted!: () => void;
  const midTickStarted = new Promise<void>((r) => {
    resolveMidTickStarted = r;
  });
  let releaseMidTick!: () => void;
  const allowMidTickFinish = new Promise<void>((r) => {
    releaseMidTick = r;
  });
  const midTickPromise = evaluateAutoSyncTickOnce({
    centerCode: "205ALHP",
    nowMs: vnMs("2026-12-30", "08:00", 5),
    scanRunner: async () => {
      resolveMidTickStarted();
      await allowMidTickFinish;
      return { success: true, runId: "auto_run_mid_edit", status: "COMPLETED", scannedCount: 2 };
    },
    queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
    scanProgressProvider: () => ({ isRunning: false }),
  });
  await midTickStarted;
  // User edits config at 08:02:00 adding 08:01 while the 08:00 tick is still in flight!
  updateAdminAutoSyncConfig(
    { enabled: true, times: ["08:00", "08:01"], includeMakeupClasses: true },
    { centerCode: "205ALHP", nowMs: vnMs("2026-12-30", "08:02", 0) }
  );
  releaseMidTick();
  const midTickFinished = await midTickPromise;
  assert.equal(midTickFinished.action, "COMPLETED");

  // Next tick at 08:03:00 MUST NOT falsely mark 08:01 as MISSED!
  const afterMidEditTick = await evaluateAutoSyncTickOnce({
    centerCode: "205ALHP",
    nowMs: vnMs("2026-12-30", "08:03", 0),
    scanRunner: countingRunner,
    queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
    scanProgressProvider: () => ({ isRunning: false }),
  });
  assert.equal(
    afterMidEditTick.action,
    "NO_SLOT_DUE",
    `Item #10: Editing config mid-tick must NOT cause 08:01 to be falsely marked MISSED (got ${afterMidEditTick.action}, missed=${JSON.stringify(afterMidEditTick.missedSlotKeys)})`
  );
  assert.deepEqual(afterMidEditTick.missedSlotKeys, []);
  const runsAfterMidEdit = adminCenterRepo.listAutoSyncRuns("205ALHP", 10);
  assert.equal(
    runsAfterMidEdit.some((r) => r.slotKey === "2026-12-30 08:01" && r.status === "MISSED"),
    false,
    "Item #10: 08:01 must NEVER be persisted as MISSED after mid-tick config edit"
  );
  console.log("  -> PASS [AS-03]");

  // =========================================================================
  // [AS-04] Skip When Queue Busy / Stopped / Progress Running / Active SQLite Lock
  // =========================================================================
  console.log("\n[AS-04] Testing skip guards (QUEUE_BUSY, QUEUE_STOPPED, SCAN_LOCKED) & fail-fast scan lock...");
  clearTables();
  resetAdminAutoSyncSchedulerForTest();
  updateAdminAutoSyncConfig(
    { enabled: true, times: ["08:00", "09:00", "10:00", "11:00"], includeMakeupClasses: true },
    { centerCode: "205ALHP", nowMs: vnMs("2026-12-29", "07:00") }
  );

  let guardRunnerCalls = 0;
  const guardRunner = async () => {
    guardRunnerCalls += 1;
    return { success: true, runId: "should_not_run", status: "COMPLETED" as const, scannedCount: 0 };
  };

  // 4a. QUEUE_BUSY
  const skipBusy = await evaluateAutoSyncTickOnce({
    centerCode: "205ALHP",
    nowMs: vnMs("2026-12-29", "08:00", 5),
    lastSeenTickMs: null,
    scanRunner: guardRunner,
    queueStatusProvider: () => ({ isRunning: true, isStopped: false, pendingCount: 1 }),
    scanProgressProvider: () => ({ isRunning: false }),
  });
  assert.equal(skipBusy.action, "SKIPPED");
  assert.equal(skipBusy.skippedReason, "QUEUE_BUSY");

  // 4b. QUEUE_STOPPED
  const skipStopped = await evaluateAutoSyncTickOnce({
    centerCode: "205ALHP",
    nowMs: vnMs("2026-12-29", "09:00", 5),
    lastSeenTickMs: null,
    scanRunner: guardRunner,
    queueStatusProvider: () => ({ isRunning: false, isStopped: true, pendingCount: 0 }),
    scanProgressProvider: () => ({ isRunning: false }),
  });
  assert.equal(skipStopped.action, "SKIPPED");
  assert.equal(skipStopped.skippedReason, "QUEUE_STOPPED");

  // 4c. In-memory scanProgress running
  const skipProgress = await evaluateAutoSyncTickOnce({
    centerCode: "205ALHP",
    nowMs: vnMs("2026-12-29", "10:00", 5),
    lastSeenTickMs: null,
    scanRunner: guardRunner,
    queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
    scanProgressProvider: () => ({ isRunning: true }),
  });
  assert.equal(skipProgress.action, "SKIPPED");
  assert.equal(skipProgress.skippedReason, "SCAN_LOCKED");

  // 4d. Active SQLite lease lock held by another process
  const externalLock = adminCenterRepo.acquireAdminScanLock({
    centerCode: "205ALHP",
    ownerId: "external_proc_owner_1",
    ownerPid: 77777,
    mode: "MANUAL",
    leaseMs: 120_000,
    nowIso: new Date(vnMs("2026-12-29", "10:59", 30)).toISOString(),
  });
  assert.equal(externalLock.acquired, true);

  const competingScanMs = vnMs("2026-12-29", "11:00", 5);
  const skipDbLock = await evaluateAutoSyncTickOnce({
    centerCode: "205ALHP",
    nowMs: competingScanMs,
    lastSeenTickMs: null,
    scanRunner: guardRunner,
    queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
    scanProgressProvider: () => ({ isRunning: false }),
  });
  assert.equal(skipDbLock.action, "SKIPPED");
  assert.equal(skipDbLock.skippedReason, "SCAN_LOCKED");
  assert.equal(guardRunnerCalls, 0, "Zero scans may run while queue busy/stopped or lock held");

  const skippedRows = adminCenterRepo.listAutoSyncRuns("205ALHP", 10);
  assert.equal(skippedRows.length, 4);
  assert.ok(skippedRows.every((r) => r.status === "SKIPPED_LOCKED"));
  assert.deepEqual(
    skippedRows.map((r) => r.reason).sort(),
    ["QUEUE_BUSY", "QUEUE_STOPPED", "SCAN_LOCKED", "SCAN_LOCKED"]
  );

  // 4e. Direct scanAdminCenterClasses fails fast with 0 DB writes when external lease lock active
  const liveLockNow = adminCenterRepo.acquireAdminScanLock({
    centerCode: "205ALHP",
    ownerId: "live_other_proc",
    ownerPid: 88888,
    mode: "MANUAL",
    leaseMs: 120_000,
    nowIso: new Date(competingScanMs).toISOString(),
  });
  assert.equal(liveLockNow.acquired, false, "The competing scan starts inside the simulated lease");
  // Release the simulated lock before testing the real clock.
  if (externalLock.acquired) {
    adminCenterRepo.releaseAdminScanLock({
      lockKey: externalLock.lockKey,
      ownerId: externalLock.ownerId,
      fencingToken: externalLock.fencingToken,
    });
  }
  const activeNowLock = adminCenterRepo.acquireAdminScanLock({
    centerCode: "205ALHP",
    ownerId: "live_other_proc_now",
    ownerPid: 88888,
    mode: "MANUAL",
    leaseMs: 120_000,
  });
  assert.equal(activeNowLock.acquired, true);
  const scanRunsBeforeLockedAttempt = getDb()
    .prepare(`SELECT COUNT(*) AS cnt FROM admin_center_scan_runs`)
    .get() as { cnt: number };

  await assert.rejects(
    async () => {
      await scanAdminCenterClasses({
        scope: "ALL",
        centerCode: "205ALHP",
      });
    },
    (err: any) => {
      const m = String(err?.message || "");
      return m.includes("SCAN_LOCK_HELD") && m.includes("đang chạy") && m.includes("giữ khóa");
    }
  );
  const scanRunsAfterLockedAttempt = getDb()
    .prepare(`SELECT COUNT(*) AS cnt FROM admin_center_scan_runs`)
    .get() as { cnt: number };
  assert.equal(
    scanRunsAfterLockedAttempt.cnt,
    scanRunsBeforeLockedAttempt.cnt,
    "Fail-fast lock rejection must write 0 rows to admin_center_scan_runs"
  );
  if (activeNowLock.acquired) {
    adminCenterRepo.releaseAdminScanLock({
      lockKey: activeNowLock.lockKey,
      ownerId: activeNowLock.ownerId,
      fencingToken: activeNowLock.fencingToken,
    });
  }
  console.log("  -> PASS [AS-04]");

  // =========================================================================
  // [AS-05] SQLite Lease Lock Fencing Token Rejects Stale Process DB Writes (0 Stale Writes!)
  // =========================================================================
  console.log("\n[AS-05] Testing SQLite lease lock fencing token across CLASS_UPSERT, TEACHER_DIRECTORY & SNAPSHOT_COMMIT...");
  clearTables();
  resetAdminScanProgressForTest();

  const fenceTeacher = { id: "t_fence_1", fullName: "Nguyễn Văn Fence", username: "fence_gv" };
  const fenceStudents = [{ id: "stu_f1", fullName: "Trần Minh A" }];
  const fenceClassMeta = {
    lmsClassId: "cls_fence_01",
    classCode: "VT-C4K-FENCE01",
    courseName: "STALE_OVERWRITE_COURSE",
    status: "RUNNING",
    startDate: buildPastIsoDate(30),
    endDate: buildFutureIsoDate(60),
    mainTeacher: fenceTeacher.fullName,
    assistantTeacher: "",
  };
  const fenceBundle = {
    discoveredClasses: [fenceClassMeta],
    perClass: new Map([
      [
        fenceClassMeta.classCode,
        {
          classByIdData: {
            id: fenceClassMeta.lmsClassId,
            name: fenceClassMeta.classCode,
            status: "RUNNING",
            startDate: fenceClassMeta.startDate,
            endDate: fenceClassMeta.endDate,
            course: { id: "c_f1", name: "STALE_OVERWRITE_COURSE" },
            teachers: [
              { isActive: true, role: { name: "Lecturer" }, teacher: fenceTeacher },
            ],
            students: fenceStudents.map((s) => ({ activeInClass: true, student: s })),
            slots: makeHealthySlots({
              classCode: fenceClassMeta.classCode,
              occurredCount: 2,
              students: fenceStudents,
              teacher: fenceTeacher,
            }),
          },
          submissionGqlData: makeCodingSubmissions({
            classCode: fenceClassMeta.classCode,
            students: fenceStudents,
            sessions: [1, 2],
          }),
          studentWorks: [],
          studentLetters: [],
        },
      ],
    ]),
    stoppedEarly: false,
    discoveryComplete: true,
    expectedTotal: 1,
    resolvedCentreIds: ["centre_205alhp"],
  };
  const fenceDirOverride = {
    teachers: [
      {
        id: fenceTeacher.id,
        username: fenceTeacher.username,
        fullName: fenceTeacher.fullName,
        workEmail: "fence.new@mindx.edu.vn",
        isActive: true,
      },
    ],
    directoryComplete: true,
    pagesFetched: 1,
  };
  const fenceTeachingDeps = makeMockTeachingDeps({
    classes: [
      {
        code: fenceClassMeta.classCode,
        teacher: fenceTeacher.fullName,
        sessionNum: 2,
        students: fenceStudents.map((s) => s.fullName),
      },
    ],
  });

  // Pre-seed safe baseline class & teacher directory
  adminCenterRepo.upsertClass({
    classCode: fenceClassMeta.classCode,
    centerCode: "205ALHP",
    lmsClassId: fenceClassMeta.lmsClassId,
    courseName: "ORIGINAL_SAFE_COURSE",
    blockType: "CODING",
    isMakeupClass: 0,
    status: "RUNNING",
    startDate: fenceClassMeta.startDate,
    endDate: fenceClassMeta.endDate,
    currentSessionNumber: 1,
    currentSessionDate: "",
    timeSlot: "",
    mainTeacher: "ORIGINAL_SAFE_TEACHER",
    assistantTeacher: "",
    specialEvent: "",
    activeStudentCount: 1,
    teachingStudentCount: 1,
    weeklyOpsJson: "{}",
    btvnSummaryJson: "{}",
    spckAuditJson: "{}",
    spckTasksJson: "{}",
    earlyWarningsJson: "[]",
    lmsReportCardSnapshotJson: "{}",
    btvnSyncStatus: "IDLE",
    btvnSyncedAt: null,
    btvnLastError: null,
    spckTasksSyncStatus: "IDLE",
    spckTasksSyncedAt: null,
    spckTasksLastError: null,
    lastScannedAt: new Date().toISOString(),
    lastError: null,
  });
  adminCenterRepo.replaceTeacherDirectory(
    "205ALHP",
    "orig_dir_run",
    [
      {
        id: "t_orig_safe",
        username: "orig_safe",
        fullName: "Original Safe Teacher",
        workEmail: "orig.safe@mindx.edu.vn",
        isActive: true,
      },
    ],
    { directoryComplete: true }
  );

  const simulateProcessBTakeover = async (
    staleLockKey: string,
    staleToken: number,
    newOwnerId: string
  ) => {
    // Force stale lease expired in SQLite (simulating OS sleep/GC pause) then Process B acquires lock!
    const pastIso = new Date(Date.now() - 5_000).toISOString();
    getDb()
      .prepare(`UPDATE admin_scan_locks SET leaseExpiresAt = ? WHERE lockKey = ?`)
      .run(pastIso, staleLockKey);
    const procBLock = adminCenterRepo.acquireAdminScanLock({
      centerCode: "205ALHP",
      ownerId: newOwnerId,
      ownerPid: 54321,
      mode: "MANUAL",
      leaseMs: 120_000,
    });
    assert.equal(procBLock.acquired, true, "Process B must cleanly take over expired lease");
    assert.ok(
      procBLock.fencingToken > staleToken,
      "Process B fencingToken MUST be strictly monotonic > staleToken"
    );
    return procBLock;
  };

  // 5a. Takeover right before CLASS_UPSERT -> 0 stale class/directory/snapshot writes
  let procBLockA: any = null;
  const resFenceClass = await scanAdminCenterClasses({
    scope: "ALL",
    centerCode: "205ALHP",
    lmsBundleOverride: fenceBundle,
    lmsDirectoryOverride: fenceDirOverride,
    teachingDeps: fenceTeachingDeps,
    onLockWriteBoundaryForTest: async (stage, ctx) => {
      if (stage === "CLASS_UPSERT" && !procBLockA) {
        procBLockA = await simulateProcessBTakeover(
          ctx.lockKey,
          ctx.fencingToken,
          "proc_B_takeover_class"
        );
      }
    },
  });
  assert.equal(resFenceClass.success, false);
  assert.equal(resFenceClass.status, "FAILED");
  assert.ok(resFenceClass.error?.includes("SCAN_LOCK_LOST"), `Expected SCAN_LOCK_LOST, got ${resFenceClass.error}`);
  assert.equal(
    adminCenterRepo.findClass(fenceClassMeta.classCode)?.courseName,
    "ORIGINAL_SAFE_COURSE",
    "Stale process MUST perform 0 class overwrites after lease takeover"
  );
  assert.equal(
    adminCenterRepo.listTeacherDirectory("205ALHP")[0]?.lmsTeacherId,
    "t_orig_safe",
    "Stale process MUST NOT overwrite teacher directory"
  );
  assert.equal(
    adminCenterRepo.listScanSnapshots("205ALHP").length,
    0,
    "Stale process MUST NOT commit snapshot"
  );
  assert.equal(
    adminCenterRepo.assertAdminScanLockOwner({
      lockKey: procBLockA.lockKey,
      ownerId: procBLockA.ownerId,
      fencingToken: procBLockA.fencingToken,
    }),
    true,
    "Stale process finally MUST NOT release Process B's lock!"
  );
  adminCenterRepo.releaseAdminScanLock({
    lockKey: procBLockA.lockKey,
    ownerId: procBLockA.ownerId,
    fencingToken: procBLockA.fencingToken,
  });

  // 5b. Takeover right before TEACHER_DIRECTORY -> 0 stale directory/snapshot writes
  let procBLockB: any = null;
  const resFenceDir = await scanAdminCenterClasses({
    scope: "ALL",
    centerCode: "205ALHP",
    lmsBundleOverride: fenceBundle,
    lmsDirectoryOverride: fenceDirOverride,
    teachingDeps: fenceTeachingDeps,
    onLockWriteBoundaryForTest: async (stage, ctx) => {
      if (stage === "TEACHER_DIRECTORY" && !procBLockB) {
        procBLockB = await simulateProcessBTakeover(
          ctx.lockKey,
          ctx.fencingToken,
          "proc_B_takeover_dir"
        );
      }
    },
  });
  assert.equal(resFenceDir.success, false);
  assert.ok(resFenceDir.error?.includes("SCAN_LOCK_LOST"));
  assert.equal(
    adminCenterRepo.listTeacherDirectory("205ALHP")[0]?.lmsTeacherId,
    "t_orig_safe",
    "Stale process MUST perform 0 directory writes after takeover"
  );
  assert.equal(adminCenterRepo.listScanSnapshots("205ALHP").length, 0);
  assert.equal(
    adminCenterRepo.assertAdminScanLockOwner({
      lockKey: procBLockB.lockKey,
      ownerId: procBLockB.ownerId,
      fencingToken: procBLockB.fencingToken,
    }),
    true
  );
  adminCenterRepo.releaseAdminScanLock({
    lockKey: procBLockB.lockKey,
    ownerId: procBLockB.ownerId,
    fencingToken: procBLockB.fencingToken,
  });

  // 5c. Takeover right before SNAPSHOT_COMMIT -> 0 stale snapshot writes
  let procBLockC: any = null;
  const resFenceSnap = await scanAdminCenterClasses({
    scope: "ALL",
    centerCode: "205ALHP",
    lmsBundleOverride: fenceBundle,
    lmsDirectoryOverride: fenceDirOverride,
    teachingDeps: fenceTeachingDeps,
    onLockWriteBoundaryForTest: async (stage, ctx) => {
      if (stage === "SNAPSHOT_COMMIT" && !procBLockC) {
        procBLockC = await simulateProcessBTakeover(
          ctx.lockKey,
          ctx.fencingToken,
          "proc_B_takeover_snap"
        );
      }
    },
  });
  assert.equal(resFenceSnap.success, false);
  assert.ok(resFenceSnap.error?.includes("SCAN_LOCK_LOST"));
  assert.equal(
    adminCenterRepo.listScanSnapshots("205ALHP").length,
    0,
    "Stale process MUST perform 0 snapshot writes after takeover"
  );
  assert.equal(
    adminCenterRepo.assertAdminScanLockOwner({
      lockKey: procBLockC.lockKey,
      ownerId: procBLockC.ownerId,
      fencingToken: procBLockC.fencingToken,
    }),
    true
  );
  adminCenterRepo.releaseAdminScanLock({
    lockKey: procBLockC.lockKey,
    ownerId: procBLockC.ownerId,
    fencingToken: procBLockC.fencingToken,
  });
  console.log("  -> PASS [AS-05]");

  // =========================================================================
  // [AS-06] 100% HTTP-Only Propagation (0 Playwright Calls on Missing/Expired Session & Pagination Error)
  // =========================================================================
  console.log("\n[AS-06] Testing 100% httpOnlyNoPlaywright (missing session, mid-run expiry, pagination error -> 0 Playwright)...");
  clearTables();
  resetAdminScanProgressForTest();

  let playwrightWithAdminCalls = 0;
  let playwrightEnsureAuthCalls = 0;
  let bootstrapViaPlaywrightCalls = 0;

  const origWithAdmin = authService.withAdminLmsSession.bind(authService);
  const origEnsureAuth = authService.ensureAuthenticated.bind(authService);
  const origBootstrap = lmsHttpClient.bootstrapFirebaseTokenViaPlaywright.bind(lmsHttpClient);

  (authService as any).withAdminLmsSession = async () => {
    playwrightWithAdminCalls += 1;
    throw new Error("FORBIDDEN_PLAYWRIGHT_LAUNCH_IN_HTTP_ONLY_MODE");
  };
  (authService as any).ensureAuthenticated = async () => {
    playwrightEnsureAuthCalls += 1;
    throw new Error("FORBIDDEN_PLAYWRIGHT_ENSURE_AUTH_IN_HTTP_ONLY_MODE");
  };
  (lmsHttpClient as any).bootstrapFirebaseTokenViaPlaywright = async () => {
    bootstrapViaPlaywrightCalls += 1;
    throw new Error("FORBIDDEN_PLAYWRIGHT_BOOTSTRAP_IN_HTTP_ONLY_MODE");
  };

  try {
    // 6a. Missing session token on disk (also with empty ADMIN_LMS_CENTRE_IDS so resolveAdminNodeCentreIds runs!)
    const prevCentreEnv = process.env.ADMIN_LMS_CENTRE_IDS;
    const prevCenterEnv = process.env.ADMIN_CENTER_CODE;
    process.env.ADMIN_CENTER_CODE = "CUSTOMNOID";
    delete process.env.ADMIN_LMS_CENTRE_IDS;
    const tokenFilePath = path.join(tempTokenDir, "lms_token_admin.json");
    if (fs.existsSync(tokenFilePath)) fs.unlinkSync(tokenFilePath);

    const missingSessRes = await scanAdminCenterClasses({
      scope: "ALL",
      centerCode: "CUSTOMNOID",
      isBackgroundAutoSync: true,
      httpOnlyNoPlaywright: true,
      teachingDeps: makeMockTeachingDeps(),
    });
    assert.equal(missingSessRes.success, false);
    assert.equal(missingSessRes.status, "FAILED");
    assert.ok(
      missingSessRes.error?.includes("HTTP_ONLY_SESSION_REQUIRED"),
      `Expected HTTP_ONLY_SESSION_REQUIRED, got: ${missingSessRes.error}`
    );
    assert.equal(playwrightWithAdminCalls, 0);
    assert.equal(playwrightEnsureAuthCalls, 0);
    assert.equal(bootstrapViaPlaywrightCalls, 0);

    // Restore center env
    process.env.ADMIN_CENTER_CODE = prevCenterEnv;
    process.env.ADMIN_LMS_CENTRE_IDS = prevCentreEnv;

    // 6b. Mid-run expired session (listClasses succeeds, then getClassById returns 401 & refresh fails permanently)
    makeFakeAdminTokenFile(tempTokenDir, process.env.ADMIN_LMS_USERNAME!);
    let midRunTransportStep = 0;
    setLmsHttpTransportForTest(async ({ url, body }) => {
      if (String(url || "").includes("securetoken.googleapis.com")) {
        return {
          status: 400,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({ error: { message: "INVALID_REFRESH_TOKEN" } })
          ),
        };
      }
      const parsedBody = body ? JSON.parse(String(body)) : {};
      const queryText = String(parsedBody?.query || "");
      const op = String(parsedBody?.operationName || "");
      if (op.includes("GetClasses") || queryText.includes("classes(")) {
        midRunTransportStep += 1;
        const isFinished = JSON.stringify(parsedBody?.variables || {}).includes("FINISHED");
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: {
                classes: {
                  data: isFinished
                    ? []
                    : [
                        {
                          id: "cls_midexp_1",
                          name: "VT-C4K-MIDEXP01",
                          status: "RUNNING",
                          startDate: buildPastIsoDate(15),
                          endDate: buildFutureIsoDate(60),
                          course: { id: "c1", name: "Code" },
                          teachers: [],
                        },
                      ],
                  pagination: { total: isFinished ? 0 : 1 },
                },
              },
            })
          ),
        };
      }
      // Mid-run expiry on getClassById
      return {
        status: 401,
        headers: { "content-type": "application/json" },
        body: Buffer.from(JSON.stringify({ errors: [{ message: "TOKEN_EXPIRED" }] })),
      };
    });

    const midExpRes = await scanAdminCenterClasses({
      scope: "ALL",
      centerCode: "205ALHP",
      isBackgroundAutoSync: true,
      httpOnlyNoPlaywright: true,
      teachingDeps: makeMockTeachingDeps(),
    });
    assert.ok(midRunTransportStep >= 1, "listClasses must have succeeded before mid-run expiry");
    assert.equal(midExpRes.success, false);
    assert.equal(midExpRes.status, "FAILED");
    assert.ok(
      midExpRes.error?.includes("HTTP_ONLY_SESSION_REQUIRED"),
      `Expected HTTP_ONLY_SESSION_REQUIRED on mid-run expiry, got: ${midExpRes.error}`
    );
    assert.equal(playwrightWithAdminCalls, 0);
    assert.equal(playwrightEnsureAuthCalls, 0);
    assert.equal(bootstrapViaPlaywrightCalls, 0);

    // 6c. Pagination error in httpOnlyNoPlaywright -> fails cleanly, 0 Playwright calls!
    makeFakeAdminTokenFile(tempTokenDir, process.env.ADMIN_LMS_USERNAME!);
    setLmsHttpTransportForTest(async ({ body }) => {
      const parsedBody = body ? JSON.parse(String(body)) : {};
      const queryText = String(parsedBody?.query || "");
      const vars = parsedBody?.variables || {};
      const pageIdx = Number(vars?.payload?.pageIndex ?? vars?.pageIndex ?? 0);
      if (queryText.includes("classes(") && pageIdx === 0) {
        // Claim total=250 but return 0 items on page 0 -> pagination completeness failure
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: {
                classes: {
                  data: [],
                  pagination: { total: 250 },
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
            errors: [{ message: "Pagination gateway error on page 2" }],
          })
        ),
      };
    });

    const pagErrRes = await scanAdminCenterClasses({
      scope: "ALL",
      centerCode: "205ALHP",
      isBackgroundAutoSync: true,
      httpOnlyNoPlaywright: true,
      teachingDeps: makeMockTeachingDeps(),
    });
    assert.equal(pagErrRes.success, false);
    assert.notEqual(pagErrRes.status, "COMPLETED");
    assert.equal(playwrightWithAdminCalls, 0);
    assert.equal(playwrightEnsureAuthCalls, 0);
    assert.equal(bootstrapViaPlaywrightCalls, 0);

    // 6d. fetchTeachersDirectory mid-run expiry under httpOnlyNoPlaywright -> 0 Playwright, cached directory preserved, directoryComplete=false!
    adminCenterRepo.replaceTeacherDirectory(
      "205ALHP",
      "cached_before_dir_exp",
      [
        {
          id: "t_cached_keep",
          username: "cached_keep",
          fullName: "Cached Teacher Keep",
          workEmail: "cached.keep@mindx.edu.vn",
          isActive: true,
        },
      ],
      { directoryComplete: true }
    );
    makeFakeAdminTokenFile(tempTokenDir, process.env.ADMIN_LMS_USERNAME!);
    const dirExpTeacher = { id: "t_cached_keep", fullName: "Cached Teacher Keep", username: "cached_keep" };
    const dirExpStudents = [{ id: "stu_de1", fullName: "Học Viên DirExp" }];
    const dirExpClassPayload = {
      id: "cls_direxp_1",
      name: "VT-C4K-DIREXP01",
      status: "RUNNING",
      startDate: buildPastIsoDate(15),
      endDate: buildFutureIsoDate(60),
      course: { id: "c_de", name: "Coding DirExp" },
      teachers: [{ isActive: true, role: { name: "Lecturer" }, teacher: dirExpTeacher }],
      students: dirExpStudents.map((s) => ({ activeInClass: true, student: s })),
      slots: makeHealthySlots({
        classCode: "VT-C4K-DIREXP01",
        occurredCount: 2,
        students: dirExpStudents,
        teacher: dirExpTeacher,
      }),
    };
    let dirTeachersQueryHit = false;
    setLmsHttpTransportForTest(async ({ url, body }) => {
      if (String(url || "").includes("securetoken.googleapis.com")) {
        return {
          status: 400,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ error: { message: "INVALID_REFRESH_TOKEN" } })),
        };
      }
      const parsedBody = body ? JSON.parse(String(body)) : {};
      const op = String(parsedBody?.operationName || "");
      const queryText = String(parsedBody?.query || "");
      if (op.includes("GetClasses") || queryText.includes("classes(")) {
        const isFinished = JSON.stringify(parsedBody?.variables || {}).includes("FINISHED");
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: {
                classes: {
                  data: isFinished ? [] : [dirExpClassPayload],
                  pagination: { total: isFinished ? 0 : 1 },
                },
              },
            })
          ),
        };
      }
      if (op === "GetClassById" || op === "GetClassByIdSafe" || queryText.includes("classesById")) {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ data: { classesById: dirExpClassPayload } })),
        };
      }
      if (op === "FindStudentSubmissionByClass" || queryText.includes("findStudentSubmissionByClass")) {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: {
                findStudentSubmissionByClass: makeCodingSubmissions({
                  classCode: "VT-C4K-DIREXP01",
                  students: dirExpStudents,
                  sessions: [1, 2],
                }),
              },
            })
          ),
        };
      }
      // Directory query (`teachers(...)`) hits expired session
      dirTeachersQueryHit = true;
      return {
        status: 401,
        headers: { "content-type": "application/json" },
        body: Buffer.from(JSON.stringify({ errors: [{ message: "TOKEN_EXPIRED" }] })),
      };
    });

    const dirExpRes = await scanAdminCenterClasses({
      scope: "ALL",
      centerCode: "205ALHP",
      isBackgroundAutoSync: true,
      httpOnlyNoPlaywright: true,
      teachingDeps: makeMockTeachingDeps({
        classes: [
          {
            code: "VT-C4K-DIREXP01",
            teacher: dirExpTeacher.fullName,
            sessionNum: 2,
            students: dirExpStudents.map((s) => s.fullName),
          },
        ],
      }),
    });
    assert.equal(dirTeachersQueryHit, true, "fetchTeachersDirectory must have been invoked");
    assert.equal(playwrightWithAdminCalls, 0);
    assert.equal(playwrightEnsureAuthCalls, 0);
    assert.equal(bootstrapViaPlaywrightCalls, 0);
    assert.equal(
      adminCenterRepo.listTeacherDirectory("205ALHP")[0]?.lmsTeacherId,
      "t_cached_keep",
      "Expired directory query MUST NOT wipe cached teacher directory"
    );
    assert.equal(
      dirExpRes.overview.directoryStatus?.directoryComplete,
      false,
      "Directory failure must mark directoryComplete=false so email remains fail-closed"
    );
    assert.ok(
      dirExpRes.overview.directoryStatus?.error?.includes("HTTP_ONLY_SESSION_REQUIRED"),
      `Expected HTTP_ONLY_SESSION_REQUIRED in directoryStatus.error, got: ${dirExpRes.overview.directoryStatus?.error}`
    );

    // 6e. evaluateAutoSyncTickOnce with hasSessionCheck returning false -> FAILED without running scan
    updateAdminAutoSyncConfig(
      { enabled: true, times: ["14:00"], includeMakeupClasses: true },
      { centerCode: "205ALHP", nowMs: vnMs("2026-12-29", "13:00") }
    );
    let sessGuardScanCalls = 0;
    const sessFailTick = await evaluateAutoSyncTickOnce({
      centerCode: "205ALHP",
      nowMs: vnMs("2026-12-29", "14:00", 5),
      lastSeenTickMs: null,
      queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
      scanProgressProvider: () => ({ isRunning: false }),
      hasSessionCheck: async () => ({ ok: false, reason: "HTTP_ONLY_SESSION_REQUIRED" }),
      scanRunner: async () => {
        sessGuardScanCalls += 1;
        return { success: true, runId: "never", status: "COMPLETED", scannedCount: 0 };
      },
    });
    assert.equal(sessFailTick.action, "FAILED");
    assert.equal(sessFailTick.error, "HTTP_ONLY_SESSION_REQUIRED");
    assert.equal(sessGuardScanCalls, 0);
  } finally {
    setLmsHttpTransportForTest(null);
    (authService as any).withAdminLmsSession = origWithAdmin;
    (authService as any).ensureAuthenticated = origEnsureAuth;
    (lmsHttpClient as any).bootstrapFirebaseTokenViaPlaywright = origBootstrap;
  }
  console.log("  -> PASS [AS-06]");

  // =========================================================================
  // [AS-07] Background Clean ALL Scan -> COMPLETED + Snapshot WITHOUT Pruning & Hide -HB Preserves MAKEUP_DEBT
  // =========================================================================
  console.log("\n[AS-07] Testing background clean ALL scan (COMPLETED + snapshot, 0 pruning) & hiding -HB preserves regular MAKEUP_DEBT...");
  clearTables();
  resetAdminScanProgressForTest();
  resetAdminAutoSyncSchedulerForTest();

  // Seed legacy class that MUST NOT be pruned during background auto-sync
  adminCenterRepo.upsertClass({
    classCode: "VT-C4K-LEGACY99",
    centerCode: "205ALHP",
    lmsClassId: "cls_legacy_99",
    courseName: "Legacy Class Must Not Be Pruned",
    blockType: "CODING",
    isMakeupClass: 0,
    status: "RUNNING",
    startDate: buildPastIsoDate(40),
    endDate: buildFutureIsoDate(20),
    currentSessionNumber: 4,
    currentSessionDate: "",
    timeSlot: "",
    mainTeacher: "GV Legacy",
    assistantTeacher: "",
    specialEvent: "",
    activeStudentCount: 5,
    teachingStudentCount: 5,
    weeklyOpsJson: "{}",
    btvnSummaryJson: "{}",
    spckAuditJson: "{}",
    spckTasksJson: "{}",
    earlyWarningsJson: "[]",
    lmsReportCardSnapshotJson: "{}",
    btvnSyncStatus: "IDLE",
    btvnSyncedAt: null,
    btvnLastError: null,
    spckTasksSyncStatus: "IDLE",
    spckTasksSyncedAt: null,
    spckTasksLastError: null,
    lastScannedAt: new Date().toISOString(),
    lastError: null,
  });

  const teacherA = { id: "t_reg_a", fullName: "Trần Hà", username: "tranha" };
  const teacherB = { id: "t_reg_b", fullName: "Trần Hạ", username: "tranha2" };
  const studentsReg = [{ id: "stu_r1", fullName: "Lê Minh An" }];
  const studentsHb = [{ id: "stu_hb1", fullName: "Phạm Gia Bảo" }];

  const regClass = {
    lmsClassId: "cls_reg_01",
    classCode: "VT-C4K-REG01",
    courseName: "Coding Regular",
    status: "RUNNING",
    startDate: buildPastIsoDate(20),
    endDate: buildFutureIsoDate(50),
    mainTeacher: teacherA.fullName,
    assistantTeacher: "",
  };
  const hbClass = {
    lmsClassId: "cls_hb_01",
    classCode: "VT-C4K-REG01-HB",
    courseName: "Coding Makeup",
    status: "RUNNING",
    startDate: buildPastIsoDate(10),
    endDate: buildFutureIsoDate(20),
    mainTeacher: teacherB.fullName,
    assistantTeacher: "",
  };

  const bgBundle = {
    discoveredClasses: [regClass, hbClass],
    perClass: new Map([
      [
        regClass.classCode,
        {
          classByIdData: {
            id: regClass.lmsClassId,
            name: regClass.classCode,
            status: "RUNNING",
            startDate: regClass.startDate,
            endDate: regClass.endDate,
            course: { id: "c_reg", name: regClass.courseName },
            teachers: [{ isActive: true, role: { name: "Lecturer" }, teacher: teacherA }],
            students: studentsReg.map((s) => ({ activeInClass: true, student: s })),
            slots: makeHealthySlots({
              classCode: regClass.classCode,
              occurredCount: 2,
              students: studentsReg,
              teacher: teacherA,
            }),
          },
          submissionGqlData: makeCodingSubmissions({
            classCode: regClass.classCode,
            students: studentsReg,
            sessions: [1, 2],
          }),
          studentWorks: [],
          studentLetters: [],
        },
      ],
      [
        hbClass.classCode,
        {
          classByIdData: {
            id: hbClass.lmsClassId,
            name: hbClass.classCode,
            status: "RUNNING",
            startDate: hbClass.startDate,
            endDate: hbClass.endDate,
            course: { id: "c_hb", name: hbClass.courseName },
            teachers: [{ isActive: true, role: { name: "Lecturer" }, teacher: teacherB }],
            students: studentsHb.map((s) => ({ activeInClass: true, student: s })),
            slots: makeHealthySlots({
              classCode: hbClass.classCode,
              occurredCount: 2,
              students: studentsHb,
              teacher: teacherB,
            }),
          },
          submissionGqlData: makeCodingSubmissions({
            classCode: hbClass.classCode,
            students: studentsHb,
            sessions: [1, 2],
          }),
          studentWorks: [],
          studentLetters: [],
        },
      ],
    ]),
    stoppedEarly: false,
    discoveryComplete: true,
    expectedTotal: 2,
    resolvedCentreIds: ["centre_205alhp"],
  };
  const bgDirOverride = {
    teachers: [
      {
        id: teacherA.id,
        username: teacherA.username,
        fullName: teacherA.fullName,
        workEmail: "tran.ha@mindx.edu.vn",
        isActive: true,
      },
      {
        id: teacherB.id,
        username: teacherB.username,
        fullName: teacherB.fullName,
        workEmail: "tran.ha2@mindx.edu.vn",
        isActive: true,
      },
    ],
    directoryComplete: true,
    pagesFetched: 1,
  };
  const bgTeachingDeps = makeMockTeachingDeps({
    classes: [
      {
        code: regClass.classCode,
        teacher: teacherA.fullName,
        sessionNum: 2,
        students: studentsReg.map((s) => s.fullName),
      },
      {
        code: hbClass.classCode,
        teacher: teacherB.fullName,
        sessionNum: 2,
        students: studentsHb.map((s) => s.fullName),
      },
    ],
    makeupRowsHtml: `<tr>
      <td>1</td>
      <td>${regClass.classCode}</td>
      <td>Lê Minh An</td>
      <td>Buổi 1</td>
      <td>${teacherA.fullName}</td>
      <td>Chưa học bù</td>
    </tr>`,
  });

  updateAdminAutoSyncConfig(
    { enabled: true, times: ["08:00"], includeMakeupClasses: true },
    { centerCode: "205ALHP", nowMs: vnMs("2026-12-30", "07:00") }
  );

  const bgTickRes = await evaluateAutoSyncTickOnce({
    centerCode: "205ALHP",
    nowMs: vnMs("2026-12-30", "08:00", 5),
    lastSeenTickMs: null,
    queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
    scanProgressProvider: () => ({ isRunning: false }),
    scanRunner: async (params) => {
      return await scanAdminCenterClasses({
        ...params,
        lmsBundleOverride: bgBundle,
        lmsDirectoryOverride: bgDirOverride,
        teachingDeps: bgTeachingDeps,
      });
    },
  });

  assert.equal(bgTickRes.action, "COMPLETED", `Expected COMPLETED, got ${JSON.stringify(bgTickRes)}`);
  assert.ok(bgTickRes.runId, "runId must be persisted");

  const snapshotsAfterBg = adminCenterRepo.listScanSnapshots("205ALHP");
  assert.equal(snapshotsAfterBg.length, 1, "Clean background ALL scan MUST create immutable snapshot");
  assert.ok(
    adminCenterRepo.findClass("VT-C4K-LEGACY99"),
    "Background auto-sync MUST NEVER prune legacy classes!"
  );

  // Verify view filtering: hiding -HB hides VT-C4K-REG01-HB while preserving MAKEUP_DEBT on VT-C4K-REG01!
  const overviewWithHb = buildAdminOverviewResponse({ centerCode: "205ALHP", includeMakeup: true });
  assert.ok(overviewWithHb.classes.some((c) => c.classCode === "VT-C4K-REG01-HB"));
  assert.ok(overviewWithHb.classes.some((c) => c.classCode === "VT-C4K-REG01"));

  const overviewHideHb = buildAdminOverviewResponse({ centerCode: "205ALHP", includeMakeup: false });
  assert.equal(
    overviewHideHb.classes.some((c) => c.classCode === "VT-C4K-REG01-HB"),
    false,
    "Hiding -HB must omit -HB classes from view"
  );
  const regDto = overviewHideHb.classes.find((c) => c.classCode === "VT-C4K-REG01");
  assert.ok(regDto, "Regular class VT-C4K-REG01 must remain visible");
  assert.ok(
    regDto!.earlyWarnings.some((w) => w.type === "MAKEUP_DEBT"),
    "Hiding -HB MUST preserve regular-class MAKEUP_DEBT!"
  );
  assert.equal(overviewHideHb.kpis.makeupDebtClassesCount, 1);
  console.log("  -> PASS [AS-07]");

  // =========================================================================
  // [AS-08] Đợt 2B Overview Wiring (emailConfigStatus, autoSyncStatus, unresolvedEmailAudits, instructor 24h & unresolved flags — 0 Leaks)
  // =========================================================================
  console.log("\n[AS-08] Testing Đợt 2B buildAdminOverviewResponse wiring & zero secret/raw-email leakage...");
  const snapId = snapshotsAfterBg[0].snapshotId;
  const nowIso = new Date().toISOString();

  // Seed 1 SENT_SMTP official teacher reminder (< 24h) for teacherA (`id:t_reg_a`)
  const resSentA = adminCenterRepo.reserveEmailSendIntent({
    auditUuid: "audit_sent_teacher_a",
    kind: "TEACHER_SINGLE",
    centerCode: "205ALHP",
    snapshotId: snapId,
    targetKey: `id:${teacherA.id}`,
    recipientSha256: sha256Hex("tran.ha@mindx.edu.vn"),
    previewDigest: sha256Hex("preview_a"),
    contentSha256: sha256Hex("content_a"),
    mode: "official",
    issueCount: 1,
    nowIso,
  });
  assert.equal(resSentA.ok, true);
  adminCenterRepo.finalizeEmailSendAudit({
    auditUuid: "audit_sent_teacher_a",
    deliveryStatus: "SENT_SMTP",
    acceptedCount: 1,
    rejectedCount: 0,
    nowIso,
  });

  // Seed 1 unresolved UNKNOWN teacher audit for teacherB (`id:t_reg_b`)
  const resUnkB = adminCenterRepo.reserveEmailSendIntent({
    auditUuid: "audit_unknown_teacher_b",
    kind: "TEACHER_BATCH",
    batchUuid: "batch_uuid_1",
    centerCode: "205ALHP",
    snapshotId: snapId,
    targetKey: `id:${teacherB.id}`,
    recipientSha256: sha256Hex("tran.ha2@mindx.edu.vn"),
    previewDigest: sha256Hex("preview_b"),
    contentSha256: sha256Hex("content_b"),
    mode: "official",
    issueCount: 2,
    nowIso,
  });
  assert.equal(resUnkB.ok, true);
  adminCenterRepo.finalizeEmailSendAudit({
    auditUuid: "audit_unknown_teacher_b",
    deliveryStatus: "UNKNOWN",
    acceptedCount: 0,
    rejectedCount: 0,
    errorMessage: `Socket timeout while connecting to tran.ha2@mindx.edu.vn with ${RAW_TEST_SMTP_PASS}`,
    nowIso,
  });

  // Seed 1 unresolved SENDING manager audit
  const resSendMgr = adminCenterRepo.reserveEmailSendIntent({
    auditUuid: "audit_sending_mgr_1",
    kind: "MANAGER_REPORT",
    centerCode: "205ALHP",
    snapshotId: snapId,
    targetKey: "manager:official",
    recipientSha256: sha256Hex(RAW_MGR_EMAIL_1),
    previewDigest: sha256Hex("preview_mgr"),
    contentSha256: sha256Hex("content_mgr"),
    csvSha256: sha256Hex("csv_mgr"),
    mode: "official",
    issueCount: 3,
    nowIso,
  });
  assert.equal(resSendMgr.ok, true);

  const overview2b = buildAdminOverviewResponse({ centerCode: "205ALHP", includeMakeup: true });

  // Verify emailConfigStatus (strictly safe masked fields)
  assert.ok(overview2b.emailConfigStatus, "emailConfigStatus must be populated");
  assert.equal(overview2b.emailConfigStatus!.hasSmtpConfig, true);
  assert.equal(overview2b.emailConfigStatus!.smtpPort, 587);
  assert.equal(overview2b.emailConfigStatus!.smtpTlsMode, "starttls");
  assert.equal(overview2b.emailConfigStatus!.hasTrialEmail, true);
  assert.equal(overview2b.emailConfigStatus!.managerAllowlistCount, 2);
  assert.equal(overview2b.emailConfigStatus!.managerAllowlistMasked.length, 2);
  assert.ok(overview2b.emailConfigStatus!.smtpHostMasked.includes("***"));
  assert.ok(overview2b.emailConfigStatus!.trialEmailMasked.includes("***"));
  assert.equal(overview2b.emailConfigStatus!.outboundDispatchGuardLocked, true);

  // Verify autoSyncStatus
  assert.ok(overview2b.autoSyncStatus, "autoSyncStatus must be populated");
  assert.equal(overview2b.autoSyncStatus!.centerCode, "205ALHP");
  assert.equal(overview2b.autoSyncStatus!.config.enabled, true);
  assert.equal(overview2b.autoSyncStatus!.activeLock, null);
  assert.ok(overview2b.autoSyncStatus!.recentRuns.length >= 1);

  // Verify unresolvedEmailAudits
  assert.ok(Array.isArray(overview2b.unresolvedEmailAudits));
  assert.equal(overview2b.unresolvedEmailAudits!.length, 2);
  assert.deepEqual(
    overview2b.unresolvedEmailAudits!.map((a) => a.auditUuid).sort(),
    ["audit_sending_mgr_1", "audit_unknown_teacher_b"]
  );

  // Verify per-instructor 24h & unresolved flags
  const instA = overview2b.instructors.find((i) => i.lmsTeacherId === teacherA.id);
  const instB = overview2b.instructors.find((i) => i.lmsTeacherId === teacherB.id);
  assert.ok(instA, "Teacher A must appear in overview instructors");
  assert.ok(instB, "Teacher B must appear in overview instructors");
  assert.equal(instA!.recentlyReminded24h, true);
  assert.ok(instA!.lastRemindedAt, "Teacher A must have lastRemindedAt populated");
  assert.equal(instA!.hasUnresolvedEmailAudit, false);
  assert.equal(instA!.unresolvedEmailAuditUuid, null);

  assert.equal(instB!.recentlyReminded24h, false);
  assert.equal(instB!.lastRemindedAt, null);
  assert.equal(instB!.hasUnresolvedEmailAudit, true);
  assert.equal(instB!.unresolvedEmailAuditUuid, "audit_unknown_teacher_b");
  assert.equal(
    (overview2b.emailConfigStatus as any)?.outboundDispatchGuardStatus,
    "MISSING",
    "emailConfigStatus must expose outboundDispatchGuardStatus for P1-1 UI init/unlock banner"
  );

  // P2-2 Regression: Teacher A's verified workEmail receives an unresolved MANAGER_REPORT audit
  // (different kind & targetKey="manager:trial", matching strictly by recipientSha256!)
  const resMgrOnTeacherA = adminCenterRepo.reserveEmailSendIntent({
    auditUuid: "audit_mgr_matches_teacher_a",
    kind: "MANAGER_REPORT",
    centerCode: "205ALHP",
    snapshotId: snapId,
    targetKey: "manager:trial",
    recipientSha256: sha256Hex("tran.ha@mindx.edu.vn"),
    previewDigest: sha256Hex("preview_mgr_teacher_a"),
    contentSha256: sha256Hex("content_mgr_teacher_a"),
    csvSha256: sha256Hex("csv_mgr_teacher_a"),
    mode: "trial",
    issueCount: 2,
    nowIso,
  });
  assert.equal(resMgrOnTeacherA.ok, true);

  const overviewP22 = buildAdminOverviewResponse({ centerCode: "205ALHP", includeMakeup: true });
  const instAAfterMgrAudit = overviewP22.instructors.find((i) => i.lmsTeacherId === teacherA.id);
  assert.ok(instAAfterMgrAudit, "Teacher A must appear in overview after MANAGER_REPORT audit");
  assert.equal(
    instAAfterMgrAudit!.hasUnresolvedEmailAudit,
    true,
    "P2-2: Unresolved MANAGER_REPORT audit matching teacher's recipientSha256 MUST mark hasUnresolvedEmailAudit=true"
  );
  assert.equal(
    instAAfterMgrAudit!.unresolvedEmailAuditUuid,
    "audit_mgr_matches_teacher_a"
  );

  // Strict 0-leak audit across entire serialized overview JSON
  const overviewJson = JSON.stringify(overviewP22);
  for (const forbidden of [
    RAW_TEST_SMTP_PASS,
    STRIPPED_TEST_SMTP_PASS,
    RAW_TRIAL_EMAIL,
    RAW_MGR_EMAIL_1,
    RAW_MGR_EMAIL_2,
    "bot.sender@mindx.edu.vn",
    "tran.ha@mindx.edu.vn",
    "tran.ha2@mindx.edu.vn",
    process.env.ADMIN_LMS_PASSWORD!,
    process.env.ADMIN_TEACHING_PASSWORD!,
  ]) {
    assert.equal(
      overviewJson.includes(forbidden),
      false,
      `Overview JSON MUST NOT leak sensitive value: ${forbidden}`
    );
  }
  console.log("  -> PASS [AS-08]");

  // =========================================================================
  // [AS-09] Item #11 (v3.9.69): Stale RUNNING auto-sync row crash recovery & active scan lock protection
  // =========================================================================
  console.log("\n[AS-09] Testing stale RUNNING auto-sync crash recovery & active scan lock protection...");
  clearTables();
  resetAdminAutoSyncSchedulerForTest();
  updateAdminAutoSyncConfig(
    { enabled: true, times: ["08:04", "20:30"], includeMakeupClasses: true },
    { centerCode: "205ALHP", nowMs: vnMs("2026-12-30", "07:00") }
  );

  // (11a) Crash right after claiming 08:04 as RUNNING (no active scan lock) -> getAdminAutoSyncStatus recovers it to FAILED!
  const crashedClaimA = adminCenterRepo.tryClaimAutoSyncSlot({
    centerCode: "205ALHP",
    slotKey: "2026-12-30 08:04",
    includeMakeupClasses: true,
    status: "RUNNING",
    reason: "SCHEDULED_AUTO_SYNC_STARTED",
    nowIso: new Date(vnMs("2026-12-30", "08:04", 2)).toISOString(),
  });
  assert.equal(crashedClaimA.claimed, true);

  const statusAfterCrash = getAdminAutoSyncStatus("205ALHP", vnMs("2026-12-30", "13:30", 0));
  const recoveredRowA = statusAfterCrash.recentRuns.find(
    (r) => r.slotKey === "2026-12-30 08:04"
  );
  assert.ok(recoveredRowA, "Expected 08:04 row in recentRuns");
  assert.equal(
    recoveredRowA!.status,
    "FAILED",
    `Item #11a: Stale RUNNING row without active lock MUST recover to FAILED, got ${recoveredRowA!.status}`
  );
  assert.equal(recoveredRowA!.reason, "INTERRUPTED_BEFORE_COMPLETION");

  // (11b) Crash recovery via evaluateAutoSyncTickOnce at 13:30 (0 catch-up scan!)
  const crashedClaimB = adminCenterRepo.tryClaimAutoSyncSlot({
    centerCode: "205ALHP",
    slotKey: "2026-12-30 08:15",
    includeMakeupClasses: true,
    status: "RUNNING",
    reason: "SCHEDULED_AUTO_SYNC_STARTED",
    nowIso: new Date(vnMs("2026-12-30", "08:15", 2)).toISOString(),
  });
  assert.equal(crashedClaimB.claimed, true);

  let catchupRunnerCalls = 0;
  const tickAfterCrash = await evaluateAutoSyncTickOnce({
    centerCode: "205ALHP",
    nowMs: vnMs("2026-12-30", "13:30", 0),
    lastSeenTickMs: null,
    scanRunner: async () => {
      catchupRunnerCalls += 1;
      return { success: true, runId: "should_never_run", status: "COMPLETED", scannedCount: 0 };
    },
    queueStatusProvider: () => ({ isRunning: false, isStopped: false, pendingCount: 0 }),
    scanProgressProvider: () => ({ isRunning: false }),
  });
  assert.equal(tickAfterCrash.action, "NO_SLOT_DUE");
  assert.equal(catchupRunnerCalls, 0, "Item #11b: Crash recovery MUST execute 0 catch-up runs");
  const recoveredRowB = adminCenterRepo
    .listAutoSyncRuns("205ALHP", 10)
    .find((r) => r.slotKey === "2026-12-30 08:15");
  assert.equal(recoveredRowB?.status, "FAILED");
  assert.equal(recoveredRowB?.reason, "INTERRUPTED_BEFORE_COMPLETION");

  // (11c) Active admin_scan_locks lease protects a live RUNNING row from premature recovery!
  const liveClaim = adminCenterRepo.tryClaimAutoSyncSlot({
    centerCode: "205ALHP",
    slotKey: "2026-12-30 09:00",
    includeMakeupClasses: true,
    status: "RUNNING",
    reason: "SCHEDULED_AUTO_SYNC_STARTED",
    nowIso: new Date(vnMs("2026-12-30", "09:00", 2)).toISOString(),
  });
  assert.equal(liveClaim.claimed, true);
  const liveLease = adminCenterRepo.acquireAdminScanLock({
    centerCode: "205ALHP",
    ownerId: "live_auto_sync_proc",
    ownerPid: process.pid,
    mode: "SCHEDULED",
    leaseMs: 120_000,
    nowIso: new Date(vnMs("2026-12-30", "09:00", 2)).toISOString(),
  });
  assert.equal(liveLease.acquired, true);

  const statusWhileLocked = getAdminAutoSyncStatus("205ALHP", vnMs("2026-12-30", "09:00", 30));
  const liveRowWhileLocked = statusWhileLocked.recentRuns.find(
    (r) => r.slotKey === "2026-12-30 09:00"
  );
  assert.equal(
    liveRowWhileLocked?.status,
    "RUNNING",
    "Item #11c: Active admin_scan_locks lease MUST protect live RUNNING row"
  );

  // Release lock -> subsequent status check recovers the now-orphaned RUNNING row!
  if (liveLease.acquired) {
    adminCenterRepo.releaseAdminScanLock({
      lockKey: liveLease.lockKey,
      ownerId: liveLease.ownerId,
      fencingToken: liveLease.fencingToken,
    });
  }
  const statusAfterUnlock = getAdminAutoSyncStatus("205ALHP", vnMs("2026-12-30", "09:05", 0));
  const recoveredLiveRow = statusAfterUnlock.recentRuns.find(
    (r) => r.slotKey === "2026-12-30 09:00"
  );
  assert.equal(recoveredLiveRow?.status, "FAILED");
  assert.equal(recoveredLiveRow?.reason, "INTERRUPTED_BEFORE_COMPLETION");
  console.log("  -> PASS [AS-09]");

  closeDb();
  assert.equal(
    fs.existsSync(REAL_DB_PATH),
    realDbExistedBefore,
    "Real data/mindx_bot.db must NEVER be created or touched by isolated tests"
  );
  console.log("\n✅ ALL ĐỢT 2B AUTO-SYNC SCHEDULER, LEASE FENCING, HTTP-ONLY & OVERVIEW TESTS PASSED (9/9)!");
}

main()
  .catch((err) => {
    console.error("❌ TEST FAILED:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  });
