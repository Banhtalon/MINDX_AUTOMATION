/**
 * MINDX AUTOMATION BOT — TEACHER ROTATION & OPTION 1 VERIFICATION SUITE (v3.9.7)
 *
 * 100% hermetically isolated in `os.tmpdir()` (`MINDX_DB_PATH`, `MINDX_CONFIG_DIR`,
 * `MINDX_RUNNING_CLASSES_PATH`, `MINDX_LMS_CLASS_IDS_PATH`, `MINDX_LMS_TOKEN_DIR`, `ALLOWED_LOCAL_DIRS`).
 * Cleans up all temporary files, E2E dist folders, and child processes in `finally`.
 *
 * Covers:
 * - [ROT-01]: Mid-course handover TO Owner (`VT-C4K-GI38`, `VT-C4K-PTI13`, late B10..14 handover),
 *             `AUTO` self-heal (`SUBSTITUTE -> MAIN`), `otherTeacherBySession` population,
 *             and Branch B `myScheduledSessions` non-leakage safeguard.
 * - [ROT-02]: `TRANSFERRED_OUT` (`VT-JSA16`), mid-course Running `SUBSTITUTE` (other B1..4, mine B5),
 *             `fetchMyTeacherScheduleSlotMap` `upcomingSlotIdsByClassCode` UTC+7 split,
 *             Dashboard auto-hide once past B1 or B1 verified, `report-card-batch-sync` guards,
 *             and `TRANSFERRED_OUT` restore to `MAIN` via `/api/classes/substitute`.
 * - [ROT-03]: Option 1 on `MAIN` class with 1-session substitute (`VT-JSA15` B5 CP1,
 *             `VT-C4K-PTI13` B1 regular, `VT-C4K-GI34` B13 SPCK): per-session LMS steps marked
 *             `coveredByOtherTeacher: true, isDone: true` with clickable self-upload `href` kept intact,
 *             Teaching steps still required, and verified session metadata (`actualLmsVerified`).
 * - [ROT-04]: True `SUBSTITUTE` (`VT-C4K-PTI11` B14) preservation + `action: "set_role"` 3-role
 *             API switch (`MAIN` / `SUBSTITUTE` / `TRANSFERRED_OUT`), `MANUAL` preservation
 *             across subsequent `AUTO` syncs, validation (`400`) & local guard (`403`).
 * - [ROT-05]: Admin Center rotation (`computeAdminClassAudits`) & per-session Zalo routing
 *             (`buildInstructorSummariesAndCampusText`): stale `clsData.teachers` overridden by
 *             future active slot teachers, `evaluatedSessionTeacher` & `isSessionTeacherDifferent`,
 *             B14 sub preserves real `mainTeacher`, `[Dạy thay Buổi N]` split vs owner tasks,
 *             and zero regression for unchanged teachers.
 * - [ROT-06]: Live Chromium UI verification (`:3095`, `--webpack`, Light & Dark at `1280×800`,
 *             0 console/page errors, 0 horizontal overflow, WCAG AA contrast >= 4.5):
 *             Dashboard `other-teacher-badge-*`, clickable self-upload pills, `dismissed-substitutes-details`
 *             with `transferred-out-badge-*`, `role-menu-btn-*` 3-role popover + restore,
 *             and `/admin-center` Tab 1 `admin-session-teacher-*` badge.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { chromium } from "playwright";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-rot-v397-"));
const tmpConfigDir = path.join(tmpRoot, "config");
const tmpTokenDir = path.join(tmpRoot, "lms-tokens");
const tmpDbPath = path.join(tmpRoot, "mindx_rot_v397.db");
const tmpRunningClassesPath = path.join(tmpRoot, "running_classes.json");
const tmpClassIdsPath = path.join(tmpConfigDir, "lms_class_ids.json");
fs.mkdirSync(tmpConfigDir, { recursive: true });
fs.mkdirSync(tmpTokenDir, { recursive: true });

const realConfigDir = path.join(process.cwd(), "data", "config");
for (const cfgFile of ["courses_syllabus.json", "quick_tags.json"]) {
  const srcPath = path.join(realConfigDir, cfgFile);
  if (fs.existsSync(srcPath)) {
    fs.copyFileSync(srcPath, path.join(tmpConfigDir, cfgFile));
  }
}

process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
process.env.MINDX_DB_PATH = tmpDbPath;
process.env.MINDX_CONFIG_DIR = tmpConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = tmpRunningClassesPath;
process.env.MINDX_LMS_CLASS_IDS_PATH = tmpClassIdsPath;
process.env.MINDX_LMS_TOKEN_DIR = tmpTokenDir;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatDateIsoOffset(daysOffset: number, baseMs: number = Date.now()): string {
  const vnOffsetMs = 7 * 60 * 60 * 1000;
  const d = new Date(baseMs + daysOffset * 86_400_000 + vnOffsetMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatSlotUtcMidnightForVnOffset(daysOffset: number, baseMs: number = Date.now()): string {
  // MindX LMS stores VN YYYY-MM-DD at 17:00 UTC of previous calendar day (= 00:00+07:00)
  const ymd = formatDateIsoOffset(daysOffset, baseMs);
  return new Date(`${ymd}T00:00:00+07:00`).toISOString();
}

function formatDateDmyOffset(daysOffset: number, baseMs: number = Date.now()): string {
  const vnOffsetMs = 7 * 60 * 60 * 1000;
  const d = new Date(baseMs + daysOffset * 86_400_000 + vnOffsetMs);
  const day = String(d.getUTCDate()).padStart(2, "0");
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const y = d.getUTCFullYear();
  return `${day}/${m}/${y}`;
}

async function waitForHttpReady(url: string, timeoutMs = 90000): Promise<void> {
  const start = Date.now();
  let lastErr = "";
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastErr = `HTTP ${res.status}`;
    } catch (err: unknown) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await sleep(400);
  }
  throw new Error(`Timeout waiting for test Next.js server at ${url}: ${lastErr}`);
}

function killProcessTree(proc: ChildProcess | null) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/F", "/T", "/PID", String(proc.pid)], {
        stdio: "ignore",
      });
    } else {
      proc.kill("SIGKILL");
    }
  } catch {
    // ignore cleanup error
  }
}

function makeLocalReq(urlPath: string, init?: RequestInit): Request {
  return new Request(`http://127.0.0.1:3000${urlPath}`, {
    ...init,
    headers: {
      host: "127.0.0.1:3000",
      origin: "http://127.0.0.1:3000",
      "content-type": "application/json",
      ...(init?.headers || {}),
    },
  });
}

function makeLocalNextReq(
  urlPath: string,
  init?: { method?: string; body?: string; headers?: Record<string, string> }
): NextRequest {
  return new NextRequest(`http://127.0.0.1:3000${urlPath}`, {
    method: init?.method || "GET",
    body: init?.body,
    headers: {
      host: "127.0.0.1:3000",
      origin: "http://127.0.0.1:3000",
      "content-type": "application/json",
      ...(init?.headers || {}),
    },
  });
}

function makeSlot(params: {
  sessionNumber: number;
  slotId?: string;
  date: string;
  teacherUsername?: string;
  teacherFullName?: string;
  slotTeachers?: Array<{
    isActive?: boolean;
    roleName?: string;
    username: string;
    fullName: string;
  }>;
  summary?: string;
  students?: Array<{ id: string; fullName: string; comment?: string; status?: string }>;
}) {
  const sn = params.sessionNumber;
  return {
    _id: params.slotId || `slot_${sn}`,
    index: sn - 1,
    date: params.date,
    startTime: "18:00",
    endTime: "20:00",
    summary: params.summary ?? (params.teacherUsername ? `Buổi ${sn}` : ""),
    homework: params.summary ? `BTVN ${sn}` : "",
    teachers: (params.slotTeachers || []).map((t) => ({
      isActive: t.isActive !== false,
      role: { name: t.roleName || "Teacher" },
      teacher: { id: `t_${t.username}`, username: t.username, fullName: t.fullName },
    })),
    teacherAttendance: params.teacherUsername
      ? [
          {
            _id: `ta_${sn}`,
            status: "ATTENDED",
            teacher: {
              id: `t_${params.teacherUsername}`,
              username: params.teacherUsername,
              fullName: params.teacherFullName || params.teacherUsername,
            },
          },
        ]
      : [],
    studentAttendance: (params.students || []).map((st, idx) => ({
      _id: `sa_${sn}_${idx}`,
      status: st.status ?? "ATTENDED",
      comment: st.comment ?? "",
      student: { id: st.id, fullName: st.fullName },
    })),
  };
}

function makeDummyUnsignedJwt(email: string, expSec: number): string {
  const h = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify({ email, exp: expSec })).toString("base64url");
  return `${h}.${p}.sig`;
}

async function runTests() {
  console.log("=== [test-teacher-rotation-v397] Isolated dir:", tmpRoot, "===");

  const subMod = await import("../src/lib/classes/substitute-classes");
  const lmsHttpMod = await import("../src/lib/lms/lms-http-client");
  const todayMod = await import("../src/lib/dashboard/today-tasks");
  const batchSyncMod = await import("../src/lib/report-card/report-card-batch-sync");
  const subApiMod = await import("../src/app/api/classes/substitute/route");
  const teachingProgressApiMod = await import("../src/app/api/teaching-projects/progress/route");
  const teachingSyncApiMod = await import("../src/app/api/teaching-projects/sync/route");
  const spckListApiMod = await import("../src/app/api/spck/list/route");
  const sqliteMod = await import("../src/lib/db/sqlite");
  const jsonConfigMod = await import("../src/lib/db/json-config");
  const adminScannerMod = await import("../src/lib/admin-center/admin-lms-scanner");
  const adminZaloMod = await import("../src/lib/admin-center/admin-zalo-reminder");

  const {
    detectSubstituteFromLmsSlots,
    upsertAutoDetectedSubstituteClass,
    getSubstituteClassMeta,
    setManualClassRole,
    setSubstituteDismissed,
    shouldHideTransferredOutClassFromDashboard,
  } = subMod;
  const {
    lmsHttpClient,
    setLmsHttpTransportForTest,
    resetTeacherScheduleCacheForTest,
  } = lmsHttpMod;
  const {
    buildClassTodayTodoCard,
    getDashboardTodayTodoCards,
    getDismissedSubstituteClasses,
  } = todayMod;
  const {
    discoverRunningClassesForBatchSync,
    syncSingleClassReportCardFlow,
    runBatchReportCardSync,
  } = batchSyncMod;
  const { POST: substitutePOST } = subApiMod;
  const { POST: teachingProgressPOST } = teachingProgressApiMod;
  const { POST: teachingSyncPOST } = teachingSyncApiMod;
  const { GET: spckListGET } = spckListApiMod;
  const {
    adminCenterRepo,
    classSessionRepo,
    closeDb,
    getDb,
    sessionFeedbackRepo,
    spckSessionRepo,
    studentRepo,
    teachingProjectRepo,
  } = sqliteMod;
  const { saveRunningClasses } = jsonConfigMod;
  const { computeAdminClassAudits, mapAdminClassRecordToDto } = adminScannerMod;
  const { buildInstructorSummariesAndCampusText } = adminZaloMod;

  const subFile = path.join(tmpConfigDir, "substitute_classes.json");
  const resetSubFile = () => {
    if (fs.existsSync(subFile)) fs.unlinkSync(subFile);
  };

  // Fixed VN noon reference timestamp for deterministic date comparisons
  const fixedNowMs = Date.parse("2026-12-06T12:00:00+07:00");

  // =========================================================================
  // [ROT-01] Mid-course handover TO Owner + AUTO self-heal + Branch B guard
  // =========================================================================
  console.log("\n[ROT-01] Testing mid-course handover TO Owner, self-heal & Branch B...");
  {
    resetSubFile();

    // 1) VT-C4K-GI38 / VT-C4K-PTI13 pattern: B1 taught by other teacher, B2..14 scheduled for quangda
    const pti13Slots = Array.from({ length: 14 }, (_, i) => {
      const sn = i + 1;
      return makeSlot({
        sessionNumber: sn,
        slotId: `pti13_slot_${sn}`,
        date: formatSlotUtcMidnightForVnOffset((sn - 1) * 7 - 2, fixedNowMs),
        ...(sn === 1
          ? { teacherUsername: "anhnkp", teacherFullName: "Nguyễn Khánh Phụng Anh" }
          : {}),
      });
    });
    const detPti13 = detectSubstituteFromLmsSlots({
      slots: pti13Slots,
      classTeachers: [],
      currentTeacherUsername: "quangda@mindx.net.vn",
      myScheduledSlotIds: pti13Slots.slice(1).map((s) => s._id),
      classStatus: "RUNNING",
      nowMs: fixedNowMs,
    });
    assert.equal(detPti13.role, "MAIN", "VT-C4K-PTI13 [2..14] must classify as MAIN");
    assert.equal(detPti13.isSubstitute, false);
    assert.equal(detPti13.isTransferredOut, false);
    assert.deepEqual(
      detPti13.myScheduledSessions,
      [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]
    );
    assert.equal(
      detPti13.otherTeacherBySession["1"],
      "Nguyễn Khánh Phụng Anh",
      "otherTeacherBySession['1'] must preserve session 1 teacher name"
    );

    // Seed stale buggy AUTO SUBSTITUTE entry (like v3.9.6 live data) -> must self-heal to MAIN
    fs.writeFileSync(
      subFile,
      JSON.stringify(
        {
          "VT-C4K-PTI13": {
            classCode: "VT-C4K-PTI13",
            isSubstitute: true,
            source: "AUTO",
            mainTeacherName: "Nguyễn Khánh Phụng Anh",
            substituteSessions: [],
            dismissed: true,
            dismissedAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        },
        null,
        2
      ),
      "utf8"
    );
    const healedPti13 = upsertAutoDetectedSubstituteClass("VT-C4K-PTI13", detPti13);
    assert.ok(healedPti13);
    assert.equal(healedPti13.role, "MAIN");
    assert.equal(healedPti13.isSubstitute, false, "Stale AUTO SUBSTITUTE must self-heal to MAIN");
    assert.equal(healedPti13.dismissed, false);
    assert.equal(healedPti13.otherTeacherBySession?.["1"], "Nguyễn Khánh Phụng Anh");

    // 2) Late mid-course handover TO Owner: other teacher B1..9 (past), quangda B10..14 (upcoming)
    const lateHandoverSlots = Array.from({ length: 14 }, (_, i) => {
      const sn = i + 1;
      const daysOff = (sn - 10) * 7 + 1; // B1..9 past, B10..14 upcoming
      return makeSlot({
        sessionNumber: sn,
        slotId: `late_slot_${sn}`,
        date: formatSlotUtcMidnightForVnOffset(daysOff, fixedNowMs),
        ...(sn <= 9
          ? { teacherUsername: "trangdtt1", teacherFullName: "Đỗ Thị Thùy Trang" }
          : {}),
      });
    });
    const detLateHandover = detectSubstituteFromLmsSlots({
      slots: lateHandoverSlots,
      currentTeacherUsername: "quangda",
      myScheduledSlotIds: lateHandoverSlots.slice(9).map((s) => s._id),
      classStatus: "RUNNING",
      nowMs: fixedNowMs,
    });
    assert.equal(
      detLateHandover.role,
      "MAIN",
      "Teacher holding all remaining upcoming sessions [10..14] must classify as MAIN"
    );
    assert.equal(detLateHandover.otherTeacherBySession["9"], "Đỗ Thị Thùy Trang");

    // 3) Branch B safety: no schedule context + past attended [1..4] -> myScheduledSessions MUST stay []
    const legacySlots = Array.from({ length: 14 }, (_, i) => {
      const sn = i + 1;
      return makeSlot({
        sessionNumber: sn,
        slotId: `leg_slot_${sn}`,
        date: formatSlotUtcMidnightForVnOffset((sn - 5) * 7, fixedNowMs),
        ...(sn <= 4
          ? { teacherUsername: "quangda", teacherFullName: "Dương Anh Quang" }
          : {}),
      });
    });
    const detBranchB = detectSubstituteFromLmsSlots({
      slots: legacySlots,
      currentTeacherUsername: "quangda",
      nowMs: fixedNowMs,
    });
    assert.equal(detBranchB.hasScheduleContext, false);
    assert.equal(detBranchB.role, "MAIN");
    assert.deepEqual(
      detBranchB.myScheduledSessions,
      [],
      "Branch B without schedule context MUST NOT populate myScheduledSessions from past attendance"
    );

    resetSubFile();
  }
  console.log("✅ [ROT-01] PASSED!");

  // =========================================================================
  // [ROT-02] TRANSFERRED_OUT (`VT-JSA16`), Mid-course Substitute, Schedule Map & Guards
  // =========================================================================
  console.log("\n[ROT-02] Testing TRANSFERRED_OUT, mid-course Running substitute & schedule split...");
  {
    resetSubFile();

    // 1) VT-JSA16: Owner taught B1 (yesterday), upcoming B2..14 have 0 slots for Owner
    const jsa16Slots = Array.from({ length: 14 }, (_, i) => {
      const sn = i + 1;
      return makeSlot({
        sessionNumber: sn,
        slotId: `jsa16_slot_${sn}`,
        date: formatSlotUtcMidnightForVnOffset((sn - 1) * 7 - 1, fixedNowMs),
        ...(sn === 1
          ? { teacherUsername: "quangda", teacherFullName: "Dương Anh Quang" }
          : {}),
      });
    });
    const detJsa16 = detectSubstituteFromLmsSlots({
      slots: jsa16Slots,
      classTeachers: [
        {
          isActive: true,
          role: { name: "Teacher" },
          teacher: { username: "thuongntt", fullName: "Nguyễn Thị Thương" },
        },
      ],
      currentTeacherUsername: "quangda@mindx.net.vn",
      myScheduledSlotIds: ["jsa16_slot_1"],
      classStatus: "RUNNING",
      nowMs: fixedNowMs,
    });
    assert.equal(detJsa16.role, "TRANSFERRED_OUT");
    assert.equal(detJsa16.isTransferredOut, true);
    assert.equal(detJsa16.isSubstitute, false);
    assert.equal(detJsa16.transferredAfterSession, 1);
    assert.equal(detJsa16.mainTeacherName, "Nguyễn Thị Thương");

    const persistedJsa16 = upsertAutoDetectedSubstituteClass("VT-JSA16", detJsa16)!;
    assert.ok(persistedJsa16);
    assert.equal(persistedJsa16.role, "TRANSFERRED_OUT");
    assert.equal(persistedJsa16.transferredAfterSession, 1);

    // Hide behavior on B1 unverified vs B1 verified vs B2+
    assert.equal(
      shouldHideTransferredOutClassFromDashboard({
        entry: persistedJsa16,
        currentSessionNumber: 1,
        lastTaughtSessionVerified: false,
      }),
      false,
      "At B1 before B1 feedback verified, transferred-out class stays visible to finish LMS B1"
    );
    assert.equal(
      shouldHideTransferredOutClassFromDashboard({
        entry: persistedJsa16,
        currentSessionNumber: 1,
        lastTaughtSessionVerified: true,
      }),
      true,
      "Once B1 feedback verified, transferred-out class auto-hides"
    );
    assert.equal(
      shouldHideTransferredOutClassFromDashboard({
        entry: persistedJsa16,
        currentSessionNumber: 2,
        lastTaughtSessionVerified: false,
      }),
      true,
      "Once class advances past transferredAfterSession (B2), transferred-out class auto-hides"
    );

    // Dashboard & batch sync integration for VT-JSA16 (on B2)
    saveRunningClasses([
      {
        classCode: "VT-JSA16",
        courseName: "JSA16 — Web Advance",
        status: "Running",
        startDate: formatDateIsoOffset(-8, fixedNowMs),
        endDate: formatDateIsoOffset(84, fixedNowMs),
      },
      {
        classCode: "VT-NORMAL-01",
        courseName: "PTA01 — Python",
        status: "Running",
        startDate: formatDateIsoOffset(-30, fixedNowMs),
        endDate: formatDateIsoOffset(60, fixedNowMs),
      },
    ]);
    studentRepo.upsert({
      studentId: "STU_JSA16_01",
      classId: "VT-JSA16",
      fullName: "Phạm Minh Đức",
      isActive: 1,
    });
    classSessionRepo.upsert({
      classId: "VT-JSA16",
      className: "VT-JSA16",
      sessionId: "VT-JSA16_SESS_01",
      sessionNumber: 1,
      topic: "Buổi 1",
      date: formatDateDmyOffset(-8),
    });
    classSessionRepo.upsert({
      classId: "VT-JSA16",
      className: "VT-JSA16",
      sessionId: "VT-JSA16_SESS_02",
      sessionNumber: 2,
      topic: "Buổi 2",
      date: formatDateDmyOffset(-1),
    });

    const dashCards = getDashboardTodayTodoCards({ limit: 24 });
    assert.equal(
      dashCards.some((c) => c.classId === "VT-JSA16"),
      false,
      "VT-JSA16 at B2 must be hidden from active Dashboard cards"
    );
    const hiddenItems = getDismissedSubstituteClasses();
    const hiddenJsa16 = hiddenItems.find((d) => d.classCode === "VT-JSA16");
    assert.ok(hiddenJsa16, "VT-JSA16 must appear in bottom restore drawer");
    assert.equal(hiddenJsa16.role, "TRANSFERRED_OUT");
    assert.equal(hiddenJsa16.transferredAfterSession, 1);

    // Block in all report-card-batch-sync guards
    const disc = await discoverRunningClassesForBatchSync({
      refreshFromLms: false,
      allowSyntheticForTest: false,
    });
    assert.equal(
      disc.classes.some((c) => c.classCode === "VT-JSA16"),
      false,
      "VT-JSA16 TRANSFERRED_OUT must be excluded from batch report-card discovery"
    );
    const singleGuard = await syncSingleClassReportCardFlow("VT-JSA16");
    assert.equal(singleGuard.success, true);
    assert.equal(singleGuard.outcome, "SKIPPED_UNCHANGED");
    assert.match(String(singleGuard.message || ""), /chuyển cho giáo viên khác/i);
    const batchGuard = await runBatchReportCardSync({ classCodes: ["VT-JSA16"] });
    assert.equal(batchGuard.totalClasses, 0);

    // [P2-01] Complete Teaching shield for TRANSFERRED_OUT classes:
    // POST /api/teaching-projects/progress & /sync -> HTTP 403; GET /api/spck/list -> isTransferredOut: true
    const tpProgressBlockedRes = await teachingProgressPOST(
      makeLocalNextReq("/api/teaching-projects/progress", {
        method: "POST",
        body: JSON.stringify({
          classCode: "VT-JSA16",
          milestoneTaskCount: 3,
        }),
      })
    );
    assert.equal(
      tpProgressBlockedRes.status,
      403,
      "[P2-01] POST /api/teaching-projects/progress must return 403 for TRANSFERRED_OUT class"
    );
    const tpProgressBlockedJson = await tpProgressBlockedRes.json();
    assert.equal(tpProgressBlockedJson.success, false);
    assert.match(String(tpProgressBlockedJson.error || ""), /chuyển giao sang giáo viên khác/i);

    const tpSyncBlockedRes = await teachingSyncPOST(
      makeLocalNextReq("/api/teaching-projects/sync", {
        method: "POST",
        body: JSON.stringify({
          classCode: "VT-JSA16",
          expectedVersion: 1,
        }),
      })
    );
    assert.equal(
      tpSyncBlockedRes.status,
      403,
      "[P2-01] POST /api/teaching-projects/sync must return 403 for TRANSFERRED_OUT class"
    );
    const tpSyncBlockedJson = await tpSyncBlockedRes.json();
    assert.equal(tpSyncBlockedJson.success, false);
    assert.match(String(tpSyncBlockedJson.error || ""), /chuyển giao sang giáo viên khác/i);

    const spckListOutRes = await spckListGET(
      makeLocalReq("/api/spck/list?classId=VT-JSA16&sessionNumber=12")
    );
    assert.equal(spckListOutRes.status, 200);
    const spckListOutJson = await spckListOutRes.json();
    assert.equal(
      spckListOutJson.selectedClassMeta?.isTransferredOut,
      true,
      "[P2-01] GET /api/spck/list must expose selectedClassMeta.isTransferredOut=true for TRANSFERRED_OUT class"
    );
    assert.equal(spckListOutJson.selectedClassMeta?.isSubstitute, false);

    // Restore VT-JSA16 -> transitions cleanly to MANUAL MAIN
    const restoreRes = await substitutePOST(
      makeLocalReq("/api/classes/substitute", {
        method: "POST",
        body: JSON.stringify({
          action: "dismiss",
          classCode: "VT-JSA16",
          dismissed: false,
        }),
      })
    );
    const restoreJson = await restoreRes.json();
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreJson.entry.role, "MAIN");
    assert.equal(restoreJson.entry.source, "MANUAL");
    assert.equal(restoreJson.entry.dismissed, false);

    const spckListRestoredRes = await spckListGET(
      makeLocalReq("/api/spck/list?classId=VT-JSA16&sessionNumber=12")
    );
    assert.equal(spckListRestoredRes.status, 200);
    const spckListRestoredJson = await spckListRestoredRes.json();
    assert.equal(
      spckListRestoredJson.selectedClassMeta?.isTransferredOut,
      false,
      "[P2-01] Restored MAIN class must expose selectedClassMeta.isTransferredOut=false"
    );

    // 2) Mid-course cover in a Running class: another teacher taught B1..4, Owner subbed B5, upcoming B6..14 empty
    const midSubSlots = Array.from({ length: 14 }, (_, i) => {
      const sn = i + 1;
      const daysOff = (sn - 6) * 7 + 2; // B1..5 past, B6..14 upcoming
      return makeSlot({
        sessionNumber: sn,
        slotId: `midsub_slot_${sn}`,
        date: formatSlotUtcMidnightForVnOffset(daysOff, fixedNowMs),
        ...(sn <= 4
          ? { teacherUsername: "trangdtt1", teacherFullName: "Đỗ Thị Thùy Trang" }
          : sn === 5
          ? { teacherUsername: "quangda", teacherFullName: "Dương Anh Quang" }
          : {}),
      });
    });
    const detMidSub = detectSubstituteFromLmsSlots({
      slots: midSubSlots,
      currentTeacherUsername: "quangda",
      myScheduledSlotIds: ["midsub_slot_5"],
      classStatus: "RUNNING",
      nowMs: fixedNowMs,
    });
    assert.equal(
      detMidSub.role,
      "SUBSTITUTE",
      "Covering 1 session mid-course (B1..4 other teacher, B5 quangda, B6..14 upcoming) must classify as SUBSTITUTE"
    );
    assert.deepEqual(detMidSub.substituteSessions, [5]);
    assert.equal(detMidSub.mainTeacherName, "Đỗ Thị Thùy Trang");

    // 3) Mocked fetchMyTeacherScheduleSlotMap splits past vs upcoming slots (UTC+7 safe)
    const prevLmsUser = process.env.LMS_USERNAME;
    try {
      process.env.LMS_USERNAME = "quangda@mindx.net.vn";
      const futureExp = Math.floor(Date.now() / 1000) + 3600;
      fs.writeFileSync(
        path.join(tmpTokenDir, "lms_token_teacher.json"),
        JSON.stringify({
          role: "TEACHER",
          username: "quangda",
          email: "quangda@mindx.net.vn",
          userId: "user_quangda",
          firebaseApiKey: "dummy-key",
          idToken: makeDummyUnsignedJwt("quangda@mindx.net.vn", futureExp),
          refreshToken: "dummy-refresh",
          expiresAtMs: Date.now() + 3600_000,
          updatedAt: new Date().toISOString(),
        }),
        "utf8"
      );

      resetTeacherScheduleCacheForTest();
      setLmsHttpTransportForTest(async ({ body }) => {
        const parsed = JSON.parse(String(body || "{}"));
        if (parsed.operationName === "teacherByUserId") {
          return {
            status: 200,
            headers: {},
            body: Buffer.from(
              JSON.stringify({
                data: {
                  teacherByUserId: {
                    id: "teacher_quangda",
                    username: "quangda",
                    fullName: "Dương Anh Quang",
                    email: "quangda@mindx.net.vn",
                  },
                },
              })
            ),
          };
        }
        if (parsed.operationName === "FindTeacherSchedule") {
          return {
            status: 200,
            headers: {},
            body: Buffer.from(
              JSON.stringify({
                data: {
                  findTeacherSchedule: {
                    data: [
                      {
                        id: "sch_1",
                        date: formatSlotUtcMidnightForVnOffset(-7), // past B1 for VT-JSA16
                        classSite: {
                          slotId: "jsa16_slot_1",
                          class: { id: "c1", name: "VT-JSA16" },
                        },
                      },
                      {
                        id: "sch_2",
                        date: formatSlotUtcMidnightForVnOffset(3), // upcoming B2 for VT-C4K-GI38
                        classSite: {
                          slotId: "gi38_slot_2",
                          class: { id: "c2", name: "VT-C4K-GI38" },
                        },
                      },
                    ],
                  },
                },
              })
            ),
          };
        }
        return { status: 404, headers: {}, body: Buffer.from("{}") };
      });

      const schedMap = await lmsHttpClient.fetchMyTeacherScheduleSlotMap({
        forceRefresh: true,
      });
      assert.ok(schedMap, "fetchMyTeacherScheduleSlotMap must return parsed result");
      assert.equal(schedMap.slotIdsByClassCode.get("VT-JSA16")?.has("jsa16_slot_1"), true);
      assert.equal(
        Boolean(schedMap.upcomingSlotIdsByClassCode.get("VT-JSA16")?.size),
        false,
        "Past VT-JSA16 B1 slot must NOT be in upcomingSlotIdsByClassCode"
      );
      assert.equal(
        schedMap.upcomingSlotIdsByClassCode.get("VT-C4K-GI38")?.has("gi38_slot_2"),
        true,
        "Future VT-C4K-GI38 B2 slot MUST be in upcomingSlotIdsByClassCode"
      );
    } finally {
      setLmsHttpTransportForTest(null);
      resetTeacherScheduleCacheForTest();
      if (prevLmsUser === undefined) delete process.env.LMS_USERNAME;
      else process.env.LMS_USERNAME = prevLmsUser;
    }

    resetSubFile();
  }
  console.log("✅ [ROT-02] PASSED!");

  // =========================================================================
  // [ROT-03] Option 1 on MAIN class with 1-session substitute (clickable self-upload)
  // =========================================================================
  console.log("\n[ROT-03] Testing Option 1 covered-session logic & clickable self-upload URLs...");
  {
    // 1) VT-JSA15 at B5 (Checkpoint 1): B5 covered by Đỗ Thị Thùy Trang
    //    -> ① Nhận xét B5 marked isDone:true, coveredByOtherTeacher:true, href preserved
    //    -> ② Phiếu điểm Checkpoint still owned by Main teacher (isDone:false, allDone:false)
    const jsa15Card = buildClassTodayTodoCard({
      classId: "VT-JSA15",
      currentSessionNumber: 5,
      teacherRole: "MAIN",
      isCurrentSessionCoveredByOther: true,
      currentSessionOtherTeacher: "Đỗ Thị Thùy Trang",
      sessionCommentVerified: false,
      reportCardVerified: false,
    });
    assert.equal(jsa15Card.steps.length, 2);
    assert.equal(jsa15Card.steps[0].isDone, true, "Covered LMS comment step must count as done");
    assert.equal(jsa15Card.steps[0].coveredByOtherTeacher, true);
    assert.equal(jsa15Card.steps[0].coveredByTeacherName, "Đỗ Thị Thùy Trang");
    assert.equal(jsa15Card.steps[0].actualLmsVerified, false);
    assert.equal(
      jsa15Card.steps[0].href,
      "/session-comments?classId=VT-JSA15&sessionNumber=5",
      "Self-upload /session-comments href MUST stay intact"
    );
    assert.equal(jsa15Card.steps[1].isDone, false, "Teaching Report Card remains Main teacher task");
    assert.equal(jsa15Card.allDone, false, "Card still pending until Report Card synced");
    assert.equal(jsa15Card.primaryHref, "/homework-grader?classId=VT-JSA15");

    // 2) VT-C4K-PTI13 at B1 (regular non-CP): B1 covered by Nguyễn Khánh Phụng Anh
    const pti13Card = buildClassTodayTodoCard({
      classId: "VT-C4K-PTI13",
      currentSessionNumber: 1,
      teacherRole: "MAIN",
      isCurrentSessionCoveredByOther: true,
      currentSessionOtherTeacher: "Nguyễn Khánh Phụng Anh",
      sessionCommentVerified: false,
    });
    assert.equal(pti13Card.steps.length, 1);
    assert.equal(pti13Card.steps[0].isDone, true);
    assert.equal(pti13Card.steps[0].coveredByOtherTeacher, true);
    assert.equal(pti13Card.allDone, true, "Regular covered session moves card out of red pending");
    assert.equal(
      pti13Card.steps[0].href,
      "/session-comments?classId=VT-C4K-PTI13&sessionNumber=1"
    );

    // 3) VT-C4K-GI34 at B13 (SPCK): B13 covered by Nguyễn Đức Hải & Nguyễn Khánh Phụng Anh
    const gi34Card = buildClassTodayTodoCard({
      classId: "VT-C4K-GI34",
      currentSessionNumber: 13,
      teacherRole: "MAIN",
      isCurrentSessionCoveredByOther: true,
      currentSessionOtherTeacher: "Nguyễn Đức Hải & Nguyễn Khánh Phụng Anh",
      sessionCommentVerified: false,
      spckSessionVerified: { 13: false },
      teachingSessionProgressUpdated: false,
    });
    assert.equal(gi34Card.steps.length, 3);
    assert.equal(gi34Card.steps[0].isDone, true);
    assert.equal(gi34Card.steps[0].coveredByOtherTeacher, true);
    assert.equal(gi34Card.steps[1].isDone, true);
    assert.equal(gi34Card.steps[1].coveredByOtherTeacher, true);
    assert.equal(gi34Card.steps[1].href, "/final-project?classId=VT-C4K-GI34&sessionNumber=13");
    assert.equal(gi34Card.steps[2].isDone, false, "Teaching progress 80% remains Main teacher task");
    assert.equal(gi34Card.allDone, false);

    // 4) Covered session where Owner DID self-upload & verify on LMS -> actualLmsVerified: true
    const selfDoneCard = buildClassTodayTodoCard({
      classId: "VT-C4K-PTI13",
      currentSessionNumber: 1,
      teacherRole: "MAIN",
      isCurrentSessionCoveredByOther: true,
      currentSessionOtherTeacher: "Nguyễn Khánh Phụng Anh",
      sessionCommentVerified: true,
    });
    assert.equal(selfDoneCard.steps[0].actualLmsVerified, true);
    assert.equal(selfDoneCard.steps[0].isDone, true);
    assert.match(selfDoneCard.steps[0].statusText, /Nguyễn Khánh Phụng Anh/);
  }
  console.log("✅ [ROT-03] PASSED!");

  // =========================================================================
  // [ROT-04] True SUBSTITUTE + /api/classes/substitute action: "set_role"
  // =========================================================================
  console.log("\n[ROT-04] Testing true SUBSTITUTE (PTI11) & 3-role set_role API...");
  {
    resetSubFile();

    // True substitute: VT-C4K-PTI11 (FINISHED), B1..13 Nguyễn Văn Mơ, B14 quangda
    const pti11Slots = Array.from({ length: 14 }, (_, i) => {
      const sn = i + 1;
      return makeSlot({
        sessionNumber: sn,
        slotId: `pti11_slot_${sn}`,
        date: formatSlotUtcMidnightForVnOffset((sn - 15) * 7, fixedNowMs),
        ...(sn <= 13
          ? { teacherUsername: "monv1", teacherFullName: "Nguyễn Văn Mơ" }
          : { teacherUsername: "quangda", teacherFullName: "Dương Anh Quang" }),
      });
    });
    const detPti11 = detectSubstituteFromLmsSlots({
      slots: pti11Slots,
      currentTeacherUsername: "quangda",
      myScheduledSlotIds: ["pti11_slot_14"],
      classStatus: "FINISHED",
      nowMs: fixedNowMs,
    });
    assert.equal(detPti11.role, "SUBSTITUTE");
    assert.equal(detPti11.isSubstitute, true);
    assert.equal(detPti11.mainTeacherName, "Nguyễn Văn Mơ");
    assert.deepEqual(detPti11.substituteSessions, [14]);

    // 3-role switch via POST /api/classes/substitute
    const rSub = await substitutePOST(
      makeLocalReq("/api/classes/substitute", {
        method: "POST",
        body: JSON.stringify({
          action: "set_role",
          classCode: "VT-TEST-ROLE",
          role: "SUBSTITUTE",
          mainTeacherName: "GV Mơ",
          substituteSessions: [6],
        }),
      })
    );
    assert.equal(rSub.status, 200);
    const jSub = await rSub.json();
    assert.equal(jSub.entry.role, "SUBSTITUTE");
    assert.equal(jSub.entry.source, "MANUAL");

    // Subsequent AUTO MAIN sync MUST NOT overwrite MANUAL SUBSTITUTE override
    const autoMainDet = detectSubstituteFromLmsSlots({
      slots: pti11Slots,
      currentTeacherUsername: "monv1",
      myScheduledSlotIds: pti11Slots.slice(0, 13).map((s) => s._id),
      classStatus: "RUNNING",
      nowMs: fixedNowMs,
    });
    const afterAuto = upsertAutoDetectedSubstituteClass("VT-TEST-ROLE", autoMainDet)!;
    assert.equal(afterAuto.source, "MANUAL");
    assert.equal(afterAuto.role, "SUBSTITUTE", "MANUAL override must survive AUTO re-sync");

    const rOut = await substitutePOST(
      makeLocalReq("/api/classes/substitute", {
        method: "POST",
        body: JSON.stringify({
          action: "set_role",
          classCode: "VT-TEST-ROLE",
          role: "TRANSFERRED_OUT",
        }),
      })
    );
    assert.equal(rOut.status, 200);
    assert.equal((await rOut.json()).entry.role, "TRANSFERRED_OUT");

    const rMain = await substitutePOST(
      makeLocalReq("/api/classes/substitute", {
        method: "POST",
        body: JSON.stringify({
          action: "set_role",
          classCode: "VT-TEST-ROLE",
          role: "MAIN",
        }),
      })
    );
    assert.equal(rMain.status, 200);
    assert.equal((await rMain.json()).entry.role, "MAIN");

    // Validation & local-guard
    const badRole = await substitutePOST(
      makeLocalReq("/api/classes/substitute", {
        method: "POST",
        body: JSON.stringify({
          action: "set_role",
          classCode: "VT-TEST-ROLE",
          role: "ADMIN_HACK",
        }),
      })
    );
    assert.equal(badRole.status, 400);

    const evilReq = new Request("http://evil.example.com/api/classes/substitute", {
      method: "POST",
      headers: { host: "evil.example.com", origin: "http://evil.example.com" },
      body: JSON.stringify({ action: "set_role", classCode: "VT-TEST-ROLE", role: "MAIN" }),
    });
    const evilRes = await substitutePOST(evilReq);
    assert.equal(evilRes.status, 403);

    resetSubFile();
  }
  console.log("✅ [ROT-04] PASSED!");

  // =========================================================================
  // [ROT-05] Admin Center rotation detection & per-session Zalo routing
  // =========================================================================
  console.log("\n[ROT-05] Testing Admin Center teacher rotation & per-session Zalo routing...");
  {
    const stuList = [
      { id: "stu_1", fullName: "Nguyễn Minh Anh" },
      { id: "stu_2", fullName: "Trần Gia Bảo" },
    ];
    const makeAuditSlots = (opts: {
      evalSess: number;
      evalTeacher: { username: string; fullName: string };
      futureTeacher?: { username: string; fullName: string };
      missingCommentOnSecondStudent?: boolean;
      status?: string;
    }) => {
      return Array.from({ length: 14 }, (_, i) => {
        const sn = i + 1;
        const isPastOrEval = sn <= opts.evalSess;
        const daysOff = (sn - opts.evalSess) * 7 - 1;
        const slotTeacher =
          !isPastOrEval && opts.futureTeacher
            ? [
                {
                  isActive: true,
                  roleName: "Teacher",
                  username: opts.futureTeacher.username,
                  fullName: opts.futureTeacher.fullName,
                },
              ]
            : [];
        return makeSlot({
          sessionNumber: sn,
          slotId: `aud_slot_${sn}`,
          date: formatSlotUtcMidnightForVnOffset(daysOff, fixedNowMs),
          ...(sn === opts.evalSess
            ? {
                teacherUsername: opts.evalTeacher.username,
                teacherFullName: opts.evalTeacher.fullName,
                summary: `Buổi ${sn}`,
                students: stuList.map((st, idx) => ({
                  id: st.id,
                  fullName: st.fullName,
                  status: "ATTENDED",
                  comment:
                    opts.missingCommentOnSecondStudent && idx === 1
                      ? ""
                      : "Con học tốt",
                })),
              }
            : sn < opts.evalSess
            ? {
                teacherUsername: opts.evalTeacher.username,
                teacherFullName: opts.evalTeacher.fullName,
                summary: `Buổi ${sn}`,
                students: stuList.map((st) => ({
                  id: st.id,
                  fullName: st.fullName,
                  status: "ATTENDED",
                  comment: "Đủ nhận xét",
                })),
              }
            : {
                slotTeachers: slotTeacher,
              }),
        });
      });
    };

    const lessons14 = Array.from({ length: 14 }, (_, i) => ({
      id: `less_${i + 1}`,
      sessionNumber: i + 1,
      name: `Buổi ${i + 1}`,
      subjectId: "subj_jsa",
    }));

    // Scenario A: Rotated class where stale clsData.teachers has GV A, future slots B6..14 have GV B, eval B5 taught by GV A
    const audRotated = computeAdminClassAudits({
      centerCode: "205ALHP",
      nowMs: fixedNowMs,
      rawClassMeta: {
        classCode: "VT-JSA16",
        lmsClassId: "lms_jsa16",
        status: "RUNNING",
        courseName: "JSA16",
        mainTeacher: "Dương Anh Quang",
      },
      classByIdData: {
        id: "lms_jsa16",
        name: "VT-JSA16",
        status: "RUNNING",
        teachers: [
          {
            isActive: true,
            role: { name: "Teacher" },
            teacher: { username: "quangda", fullName: "Dương Anh Quang" },
          },
        ],
        students: stuList.map((s) => ({ activeInClass: true, student: s })),
        slots: makeAuditSlots({
          evalSess: 5,
          evalTeacher: { username: "quangda", fullName: "Dương Anh Quang" },
          futureTeacher: { username: "thuongntt", fullName: "Nguyễn Thị Thương" },
          missingCommentOnSecondStudent: true,
        }),
      },
      submissionGqlData: {
        lessons: lessons14,
        students: stuList.map((s) => ({
          id: s.id,
          studentUid: s.id,
          displayName: s.fullName,
          lessonIds: lessons14.slice(0, 5).map((l) => l.id),
        })),
        submissions: [
          // Session 4 homework ungraded -> owner issue!
          {
            id: "sub_jsa16_s4",
            lessonId: "less_4",
            studentUid: "stu_1",
            category: "PRACTICE",
            status: "SUBMITTED",
          },
        ],
      },
      studentWorks: [],
    });
    const weeklyRot = JSON.parse(audRotated.weeklyOpsJson);
    assert.equal(
      audRotated.mainTeacher,
      "Nguyễn Thị Thương",
      "Future active slot teacher (GV B) must override stale clsData.teachers (GV A)"
    );
    assert.equal(weeklyRot.evaluatedSessionTeacher, "Dương Anh Quang");
    assert.equal(weeklyRot.isSessionTeacherDifferent, true);

    // Scenario B: Finished class at B14 with 1-session substitute on B14 -> mainTeacher stays GV A, B14 sub gets weekly reminder
    const audFinSub = computeAdminClassAudits({
      centerCode: "205ALHP",
      nowMs: fixedNowMs,
      rawClassMeta: {
        classCode: "VT-C4K-PTI11",
        lmsClassId: "lms_pti11",
        status: "FINISHED",
        courseName: "PTI11",
      },
      classByIdData: {
        id: "lms_pti11",
        name: "VT-C4K-PTI11",
        status: "FINISHED",
        teachers: [
          {
            isActive: true,
            role: { name: "Teacher" },
            teacher: { username: "monv1", fullName: "Nguyễn Văn Mơ" },
          },
        ],
        students: stuList.map((s) => ({ activeInClass: true, student: s })),
        slots: makeAuditSlots({
          evalSess: 14,
          evalTeacher: { username: "quangda", fullName: "Dương Anh Quang" },
          missingCommentOnSecondStudent: true,
        }),
      },
      submissionGqlData: { lessons: lessons14, students: [], submissions: [] },
      studentWorks: [],
    });
    const weeklyFinSub = JSON.parse(audFinSub.weeklyOpsJson);
    assert.equal(
      audFinSub.mainTeacher,
      "Nguyễn Văn Mơ",
      "Finished class with 1-session B14 sub must keep mainTeacher from clsData.teachers"
    );
    assert.equal(weeklyFinSub.evaluatedSessionTeacher, "Dương Anh Quang");
    assert.equal(weeklyFinSub.isSessionTeacherDifferent, true);

    // Scenario C: Unchanged regular class (B3 taught by GV Chính)
    const audUnchanged = computeAdminClassAudits({
      centerCode: "205ALHP",
      nowMs: fixedNowMs,
      rawClassMeta: {
        classCode: "VT-CSI03",
        lmsClassId: "lms_csi03",
        status: "RUNNING",
        courseName: "CSI03",
      },
      classByIdData: {
        id: "lms_csi03",
        name: "VT-CSI03",
        status: "RUNNING",
        teachers: [
          {
            isActive: true,
            role: { name: "Teacher" },
            teacher: { username: "anhnkp", fullName: "Nguyễn Khánh Phụng Anh" },
          },
        ],
        students: stuList.map((s) => ({ activeInClass: true, student: s })),
        slots: makeAuditSlots({
          evalSess: 3,
          evalTeacher: { username: "anhnkp", fullName: "Nguyễn Khánh Phụng Anh" },
          futureTeacher: { username: "anhnkp", fullName: "Nguyễn Khánh Phụng Anh" },
          missingCommentOnSecondStudent: true,
        }),
      },
      submissionGqlData: { lessons: lessons14, students: [], submissions: [] },
      studentWorks: [],
    });
    const weeklyUnch = JSON.parse(audUnchanged.weeklyOpsJson);
    assert.equal(audUnchanged.mainTeacher, "Nguyễn Khánh Phụng Anh");
    assert.equal(Boolean(weeklyUnch.isSessionTeacherDifferent), false);

    // Verify Zalo routing split
    const dtoRotated = mapAdminClassRecordToDto({ ...audRotated, updatedAt: new Date().toISOString() });
    const dtoUnchanged = mapAdminClassRecordToDto({ ...audUnchanged, updatedAt: new Date().toISOString() });
    const { instructors, campusZaloSummaryText } = buildInstructorSummariesAndCampusText(
      [dtoRotated, dtoUnchanged],
      "205ALHP"
    );

    const instQuang = instructors.find((i) => i.instructorName === "Dương Anh Quang");
    const instThuong = instructors.find((i) => i.instructorName === "Nguyễn Thị Thương");
    const instPhungAnh = instructors.find((i) => i.instructorName === "Nguyễn Khánh Phụng Anh");
    assert.ok(instQuang && instThuong && instPhungAnh);
    assert.match(
      instQuang.zaloReminderText,
      /VT-JSA16 \[Dạy thay Buổi 5\].*Thiếu nhận xét LMS/,
      "Substitute teacher Zalo reminder must carry [Dạy thay Buổi 5] weekly session item"
    );
    assert.equal(
      instQuang.zaloReminderText.includes("BTVN"),
      false,
      "Substitute teacher must NOT receive class owner BTVN reminder"
    );
    assert.match(
      instThuong.zaloReminderText,
      /VT-JSA16 \(Buổi 5\).*BTVN chờ chấm/,
      "Main teacher Zalo reminder must carry BTVN owner item"
    );
    assert.equal(
      instThuong.zaloReminderText.includes("Thiếu nhận xét LMS"),
      false,
      "Main teacher must NOT receive weekly session item covered by another teacher"
    );
    assert.match(
      instPhungAnh.zaloReminderText,
      /VT-CSI03 \(Buổi 3\): Thiếu nhận xét LMS/,
      "Unchanged class must use standard (Buổi N) format"
    );
    assert.match(campusZaloSummaryText, /VT-JSA16 \[Dạy thay Buổi 5\]/);

    // [P3-02] Order-independent instructor.classCodes when a teacher's owned class appears
    // before vs after a completed 1-off subbed session (weeklyItems.length === 0)
    const audCompletedSub = computeAdminClassAudits({
      centerCode: "205ALHP",
      nowMs: fixedNowMs,
      rawClassMeta: {
        classCode: "VT-JSA19",
        lmsClassId: "lms_jsa19",
        status: "RUNNING",
        courseName: "JSA19",
      },
      classByIdData: {
        id: "lms_jsa19",
        name: "VT-JSA19",
        status: "RUNNING",
        teachers: [
          {
            isActive: true,
            role: { name: "Teacher" },
            teacher: { username: "thuongntt", fullName: "Nguyễn Thị Thương" },
          },
        ],
        students: stuList.map((s) => ({ activeInClass: true, student: s })),
        slots: makeAuditSlots({
          evalSess: 4,
          evalTeacher: { username: "anhnkp", fullName: "Nguyễn Khánh Phụng Anh" },
          futureTeacher: { username: "thuongntt", fullName: "Nguyễn Thị Thương" },
          missingCommentOnSecondStudent: false,
        }),
      },
      submissionGqlData: { lessons: lessons14, students: [], submissions: [] },
      studentWorks: [],
    });
    const dtoCompletedSub = mapAdminClassRecordToDto({
      ...audCompletedSub,
      updatedAt: new Date().toISOString(),
    });
    assert.equal(dtoCompletedSub.mainTeacher, "Nguyễn Thị Thương");
    assert.equal(dtoCompletedSub.weeklyOps.isSessionTeacherDifferent, true);
    assert.equal(dtoCompletedSub.weeklyOps.evaluatedSessionTeacher, "Nguyễn Khánh Phụng Anh");
    assert.deepEqual(dtoCompletedSub.weeklyOps.missingCommentStudentNames, []);

    const orderOwnedFirst = buildInstructorSummariesAndCampusText(
      [dtoUnchanged, dtoCompletedSub],
      "205ALHP"
    );
    const orderSubFirst = buildInstructorSummariesAndCampusText(
      [dtoCompletedSub, dtoUnchanged],
      "205ALHP"
    );
    const instA = orderOwnedFirst.instructors.find(
      (i) => i.instructorName === "Nguyễn Khánh Phụng Anh"
    );
    const instB = orderSubFirst.instructors.find(
      (i) => i.instructorName === "Nguyễn Khánh Phụng Anh"
    );
    assert.ok(instA && instB);
    assert.equal(instA.totalClasses, 1);
    assert.equal(instB.totalClasses, 1);
    assert.deepEqual(
      instA.classCodes,
      ["VT-CSI03"],
      "[P3-02] Completed 1-off subbed session must NOT be appended to owned-first classCodes (N+1 mismatch)"
    );
    assert.deepEqual(
      instB.classCodes,
      ["VT-CSI03"],
      "[P3-02] classCodes must be identical regardless of input iteration order"
    );
    assert.equal(instA.zaloReminderText, instB.zaloReminderText);
    assert.equal(instA.missingWeeklyOpsClasses, instB.missingWeeklyOpsClasses);
  }
  console.log("✅ [ROT-05] PASSED!");

  // =========================================================================
  // [ROT-06] Live Chromium UI Verification (:3095, --webpack, Light & Dark)
  // =========================================================================
  console.log("\n[ROT-06] Starting isolated Next.js dev server (:3095, --webpack) & Chromium UI verification...");
  {
    const db = getDb();
    db.prepare("DELETE FROM session_feedbacks").run();
    db.prepare("DELETE FROM spck_session_submissions").run();
    db.prepare("DELETE FROM spck_uploads").run();
    db.prepare("DELETE FROM spck_session14_evaluations").run();
    db.prepare("DELETE FROM classes_sessions").run();
    db.prepare("DELETE FROM students").run();
    db.prepare("DELETE FROM class_report_cards").run();
    db.prepare("DELETE FROM teaching_final_projects").run();
    resetSubFile();

    // Seed:
    // 1) VT-JSA15 (MAIN, at B5 Checkpoint 1, B5 covered by Đỗ Thị Thùy Trang) -> Pending because Report Card not synced, step 1 sky-blue clickable!
    // 2) VT-C4K-PTI13 (MAIN, at B1 regular, B1 covered by Nguyễn Khánh Phụng Anh) -> Done group with clickable sky-blue pill!
    // 3) VT-JSA16 (TRANSFERRED_OUT after B1, currently B2) -> Hidden into bottom drawer (`dismissed-substitutes-details`)!
    // 4) Admin Center row VT-JSA15 with isSessionTeacherDifferent=true, evaluatedSessionTeacher="Đỗ Thị Thùy Trang"
    setManualClassRole({
      classCode: "VT-JSA15",
      role: "MAIN",
    });
    // Patch otherTeacherBySession directly into substitute_classes.json for VT-JSA15 & VT-C4K-PTI13 & VT-JSA16
    const seededSubMap = {
      "VT-JSA15": {
        classCode: "VT-JSA15",
        role: "MAIN",
        isSubstitute: false,
        source: "AUTO",
        substituteSessions: [],
        myScheduledSessions: [1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14],
        otherTeacherBySession: { "5": "Đỗ Thị Thùy Trang" },
        dismissed: false,
        dismissedAt: null,
        updatedAt: new Date().toISOString(),
      },
      "VT-C4K-PTI13": {
        classCode: "VT-C4K-PTI13",
        role: "MAIN",
        isSubstitute: false,
        source: "AUTO",
        substituteSessions: [],
        myScheduledSessions: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14],
        otherTeacherBySession: { "1": "Nguyễn Khánh Phụng Anh" },
        dismissed: false,
        dismissedAt: null,
        updatedAt: new Date().toISOString(),
      },
      "VT-JSA16": {
        classCode: "VT-JSA16",
        role: "TRANSFERRED_OUT",
        isSubstitute: false,
        isTransferredOut: true,
        source: "AUTO",
        mainTeacherName: "Nguyễn Thị Thương",
        substituteSessions: [],
        myScheduledSessions: [1],
        transferredAfterSession: 1,
        dismissed: false,
        dismissedAt: null,
        updatedAt: new Date().toISOString(),
      },
    };
    fs.writeFileSync(subFile, JSON.stringify(seededSubMap, null, 2), "utf8");

    saveRunningClasses([
      {
        classCode: "VT-JSA15",
        courseName: "JSA15 — Web Advance",
        status: "Running",
        startDate: formatDateIsoOffset(-28),
        endDate: formatDateIsoOffset(63),
      },
      {
        classCode: "VT-C4K-PTI13",
        courseName: "PTI13 — Python Intensive",
        status: "Running",
        startDate: formatDateIsoOffset(-2),
        endDate: formatDateIsoOffset(89),
      },
      {
        classCode: "VT-JSA16",
        courseName: "JSA16 — Web Advance",
        status: "Running",
        startDate: formatDateIsoOffset(-8),
        endDate: formatDateIsoOffset(84),
      },
    ]);

    studentRepo.upsert({
      studentId: "STU_JSA15_01",
      classId: "VT-JSA15",
      fullName: "Lê Minh An",
      isActive: 1,
    });
    for (let s = 1; s <= 5; s++) {
      classSessionRepo.upsert({
        classId: "VT-JSA15",
        className: "VT-JSA15",
        sessionId: `VT-JSA15_SESS_${String(s).padStart(2, "0")}`,
        sessionNumber: s,
        topic: `Buổi ${s}`,
        date: formatDateDmyOffset((s - 5) * 7),
      });
    }

    studentRepo.upsert({
      studentId: "STU_PTI13_01",
      classId: "VT-C4K-PTI13",
      fullName: "Trần Quốc Bảo",
      isActive: 1,
    });
    classSessionRepo.upsert({
      classId: "VT-C4K-PTI13",
      className: "VT-C4K-PTI13",
      sessionId: "VT-C4K-PTI13_SESS_01",
      sessionNumber: 1,
      topic: "Buổi 1",
      date: formatDateDmyOffset(0),
    });

    studentRepo.upsert({
      studentId: "STU_JSA16_01",
      classId: "VT-JSA16",
      fullName: "Phạm Minh Đức",
      isActive: 1,
    });
    classSessionRepo.upsert({
      classId: "VT-JSA16",
      className: "VT-JSA16",
      sessionId: "VT-JSA16_SESS_01",
      sessionNumber: 1,
      topic: "Buổi 1",
      date: formatDateDmyOffset(-8),
    });
    classSessionRepo.upsert({
      classId: "VT-JSA16",
      className: "VT-JSA16",
      sessionId: "VT-JSA16_SESS_02",
      sessionNumber: 2,
      topic: "Buổi 2",
      date: formatDateDmyOffset(-1),
    });

    // Seed Admin Center row for VT-JSA15
    adminCenterRepo.upsertClass({
      classCode: "VT-JSA15",
      centerCode: "205ALHP",
      lmsClassId: "lms_jsa15_rot",
      courseName: "JSA15",
      blockType: "CODING",
      isMakeupClass: 0,
      status: "Running",
      startDate: formatDateIsoOffset(-28),
      endDate: formatDateIsoOffset(63),
      currentSessionNumber: 5,
      currentSessionDate: formatDateIsoOffset(0),
      timeSlot: "14:00 - 16:00",
      mainTeacher: "Dương Anh Quang",
      assistantTeacher: "",
      specialEvent: "CP1",
      activeStudentCount: 5,
      teachingStudentCount: 5,
      weeklyOpsJson: JSON.stringify({
        evaluatedSessionNumber: 5,
        evaluatedSessionDate: formatDateIsoOffset(0),
        attendanceStatus: "COMPLETED",
        presentCount: 5,
        absentCount: 0,
        unmarkedCount: 0,
        hasSummaryAndHomework: true,
        commentedPresentCount: 4,
        missingCommentStudentNames: ["Lê Minh An"],
        zaloStatus: "OK",
        zaloDeadline: "",
        isZaloLateOrMissing: false,
        lmsCheckStatus: "OK",
        lmsDeadline: "",
        isLmsLateOrMissing: false,
        checkIssueNote: "",
        checkpointAlert: null,
        evaluatedSessionTeacher: "Đỗ Thị Thùy Trang",
        isSessionTeacherDifferent: true,
      }),
      btvnSummaryJson: JSON.stringify({
        applicable: true,
        latestHomeworkSessionNumber: 4,
        submittedCount: 5,
        expectedCount: 5,
        submissionRatePercent: 100,
        lowSubmissionWarning: false,
        ungradedCellsCount: 0,
        ungradedSessions: [],
        gradedCellsCount: 5,
        redoCellsCount: 0,
        notSubmittedCellsCount: 0,
        teachingDeclaredBtvnSessions: [],
        teachingScoredCellsCount: 0,
        isOutOfSyncWithTeaching: false,
      }),
      spckAuditJson: JSON.stringify({
        applicable: false,
        slots: {},
        session14FinalEval: {
          applicable: false,
          requiredCount: 0,
          demoScoredCount: 0,
          competencyCompleteCount: 0,
          mindx3PartCommentCount: 0,
          missingEvalStudents: [],
        },
        totalMissingUploads: 0,
        totalMissingMediaOrLinks: 0,
        totalMissingTeacherComments: 0,
      }),
      spckTasksJson: JSON.stringify({
        eligibleGt9: false,
        hasProject: false,
        projectId: null,
        projectName: "",
        startDate: "",
        endDate: "",
        taskCount: 0,
        taskStatus: "NOT_ELIGIBLE",
        totalWeightPercent: 0,
        assignedStudentCount: 0,
        lastSyncedAt: null,
      }),
      earlyWarningsJson: "[]",
      lmsReportCardSnapshotJson: "{}",
      btvnSyncStatus: "IDLE",
      btvnSyncedAt: "",
      btvnLastError: "",
      spckTasksSyncStatus: "IDLE",
      spckTasksSyncedAt: "",
      spckTasksLastError: "",
      lastScannedAt: new Date().toISOString(),
      lastError: "",
    });
    closeDb();

    const testPort = 3095;
    const e2eDistRel = `.next/e2e-test-${testPort}`;
    const e2eDistAbs = path.join(process.cwd(), e2eDistRel);
    const e2eTsconfigRel = `.next/e2e-tsconfig-${testPort}.json`;
    const e2eTsconfigAbs = path.join(process.cwd(), e2eTsconfigRel);
    const nextEnvPath = path.join(process.cwd(), "next-env.d.ts");
    const origNextEnvDts = fs.existsSync(nextEnvPath) ? fs.readFileSync(nextEnvPath) : null;

    let nextServer: ChildProcess | null = null;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
    const serverLogs: string[] = [];

    try {
      fs.rmSync(e2eDistAbs, { recursive: true, force: true });
      fs.mkdirSync(e2eDistAbs, { recursive: true });
      const rootTsconfig = JSON.parse(
        fs.readFileSync(path.join(process.cwd(), "tsconfig.json"), "utf8")
      );
      rootTsconfig.compilerOptions = {
        ...(rootTsconfig.compilerOptions || {}),
        paths: { "@/*": ["../src/*"] },
      };
      fs.writeFileSync(e2eTsconfigAbs, JSON.stringify(rootTsconfig, null, 2), "utf8");

      const baseUrl = `http://127.0.0.1:${testPort}`;
      nextServer = spawn(
        process.execPath,
        [
          "./node_modules/next/dist/bin/next",
          "dev",
          "--webpack",
          "-H",
          "127.0.0.1",
          "-p",
          String(testPort),
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            MINDX_NEXT_DIST_DIR: e2eDistRel,
            MINDX_NEXT_TSCONFIG_PATH: e2eTsconfigRel,
            ALLOWED_LOCAL_DIRS: tmpRoot,
            MINDX_ALLOWED_EXTRA_PATHS: tmpRoot,
            MINDX_DB_PATH: tmpDbPath,
            MINDX_CONFIG_DIR: tmpConfigDir,
            MINDX_RUNNING_CLASSES_PATH: tmpRunningClassesPath,
            MINDX_LMS_CLASS_IDS_PATH: tmpClassIdsPath,
            MINDX_LMS_TOKEN_DIR: tmpTokenDir,
            NEXT_TELEMETRY_DISABLED: "1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      nextServer.stdout?.on("data", (d) => serverLogs.push(String(d)));
      nextServer.stderr?.on("data", (d) => serverLogs.push(String(d)));

      await waitForHttpReady(`${baseUrl}/`, 90000);
      browser = await chromium.launch({ headless: true });

      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];

      const measureContrastOnSelector = async (
        page: Awaited<ReturnType<Awaited<ReturnType<typeof chromium.launch>>["newPage"]>>,
        selector: string
      ) => {
        return page.evaluate((sel) => {
          const el = document.querySelector(sel) as HTMLElement | null;
          if (!el) return { found: false, ratio: 0, fg: "", bg: "" };
          const canvas = document.createElement("canvas");
          canvas.width = 1;
          canvas.height = 1;
          const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
          const parseRgba = (str: string) => {
            if (!str || str === "transparent") return null;
            ctx.clearRect(0, 0, 1, 1);
            ctx.fillStyle = str;
            ctx.fillRect(0, 0, 1, 1);
            const d = ctx.getImageData(0, 0, 1, 1).data;
            return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
          };
          const relLum = (c: { r: number; g: number; b: number }) => {
            const lin = [c.r, c.g, c.b].map((v) => {
              const s = v / 255;
              return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
            });
            return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
          };
          const contrastRatio = (
            a: { r: number; g: number; b: number },
            b: { r: number; g: number; b: number }
          ) => {
            const l1 = relLum(a);
            const l2 = relLum(b);
            return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
          };
          const getEffectiveBg = (node: Element | null) => {
            let cur: Element | null = node;
            while (cur) {
              const cs = getComputedStyle(cur);
              const bg = parseRgba(cs.backgroundColor);
              if (bg && bg.a > 0.85) return bg;
              cur = cur.parentElement;
            }
            return { r: 255, g: 255, b: 255, a: 1 };
          };
          const cs = getComputedStyle(el);
          const fg = parseRgba(cs.color)!;
          const bg = getEffectiveBg(el);
          return {
            found: true,
            ratio: Number(contrastRatio(fg, bg).toFixed(2)),
            fg: cs.color,
            bg: cs.backgroundColor,
          };
        }, selector);
      };

      for (const theme of ["light", "dark"] as const) {
        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await context.addInitScript("globalThis.__name = globalThis.__name || ((x) => x);");
        await context.addInitScript((t) => {
          try {
            localStorage.setItem("mindx_ui_theme", t);
          } catch {}
        }, theme);
        const page = await context.newPage();
        page.on("console", (msg) => {
          if (msg.type() === "error") {
            const text = msg.text();
            if (!text.includes("net::ERR_ABORTED") && !text.includes("Failed to load resource")) {
              consoleErrors.push(`[${theme}] ${text}`);
            }
          }
        });
        page.on("pageerror", (err) => {
          pageErrors.push(`[${theme}] ${err.message}`);
        });

        // 1) Dashboard `/` — [P3-01] waitUntil:"load" + wait for React hydration before clicking interactive controls
        await page.goto(`${baseUrl}/`, { waitUntil: "load", timeout: 45000 });
        await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await page.waitForSelector('[data-testid="other-teacher-badge-VT-JSA15"]', {
          timeout: 25000,
        });
        await page.waitForFunction(
          () => {
            const btn = document.querySelector('[data-testid="role-menu-btn-VT-JSA15"]');
            return Boolean(
              btn &&
                Object.keys(btn).some(
                  (k) => k.startsWith("__reactProps$") || k.startsWith("__reactFiber$")
                )
            );
          },
          { timeout: 25000 }
        );
        await page.waitForTimeout(200);

        const dashOverflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth
        );
        assert.ok(dashOverflow <= 1, `[${theme}] Dashboard overflow: ${dashOverflow}px`);

        const badgeLoc = page.locator('[data-testid="other-teacher-badge-VT-JSA15"]');
        const badgeText = await badgeLoc.textContent();
        const badgeTitle = await badgeLoc.getAttribute("title");
        assert.ok(
          badgeText?.includes("B5") &&
            badgeText?.includes("Thùy Trang") &&
            !badgeText?.includes("Đỗ Thị Thùy Trang"),
          `[${theme}] other-teacher-badge-VT-JSA15 must show shortened 2-word name, got: ${badgeText}`
        );
        assert.ok(
          badgeTitle?.includes("Đỗ Thị Thùy Trang"),
          `[${theme}] other-teacher-badge-VT-JSA15 title tooltip must preserve full teacher name, got: ${badgeTitle}`
        );

        const badgeContrast = await measureContrastOnSelector(
          page,
          '[data-testid="other-teacher-badge-VT-JSA15"]'
        );
        assert.ok(
          badgeContrast.found && badgeContrast.ratio >= 4.5,
          `[${theme}] other-teacher-badge contrast >= 4.5 expected, got ${badgeContrast.ratio}`
        );

        const pendingHeaderContrast = await measureContrastOnSelector(
          page,
          '[data-testid="pending-table-header"]'
        );
        assert.ok(
          pendingHeaderContrast.found && pendingHeaderContrast.ratio >= 4.5,
          `[${theme}] pending-table-header contrast >= 4.5 expected, got ${pendingHeaderContrast.ratio}`
        );

        // Self-upload pill stays clickable (<a href=...>) and navigates cleanly!
        const step1Href = await page
          .locator('[data-testid="task-pill-VT-JSA15-1"]')
          .getAttribute("href");
        assert.equal(step1Href, "/session-comments?classId=VT-JSA15&sessionNumber=5");
        const pillContrast = await measureContrastOnSelector(
          page,
          '[data-testid="task-pill-VT-JSA15-1"]'
        );
        assert.ok(
          pillContrast.found && pillContrast.ratio >= 4.5,
          `[${theme}] covered sky-blue pill contrast >= 4.5 expected, got ${pillContrast.ratio}`
        );

        // Verify VT-JSA16 is inside dismissed-substitutes-details drawer with shortened mainTeacherName + full tooltip + Archive/Restore WCAG AA contrast
        await page.locator('[data-testid="dismissed-substitutes-details"] summary').click();
        await page.waitForSelector('[data-testid="transferred-out-badge-VT-JSA16"]', {
          timeout: 10000,
        });
        await page.waitForSelector('[data-testid="archive-sub-VT-JSA16"]', {
          timeout: 10000,
        });
        const archiveBtnContrast = await measureContrastOnSelector(
          page,
          '[data-testid="archive-sub-VT-JSA16"]'
        );
        assert.ok(
          archiveBtnContrast.found && archiveBtnContrast.ratio >= 4.5,
          `[${theme}] archive-sub-VT-JSA16 contrast >= 4.5 expected, got ${archiveBtnContrast.ratio}`
        );
        const restoreBtnContrast = await measureContrastOnSelector(
          page,
          '[data-testid="restore-sub-VT-JSA16"]'
        );
        assert.ok(
          restoreBtnContrast.found && restoreBtnContrast.ratio >= 4.5,
          `[${theme}] restore-sub-VT-JSA16 contrast >= 4.5 expected, got ${restoreBtnContrast.ratio}`
        );
        const dismissedMainTeacherInfo = await page.evaluate(() => {
          const details = document.querySelector('[data-testid="dismissed-substitutes-details"]');
          const spans = Array.from(details?.querySelectorAll("span") || []);
          const target = spans.find((s) => (s.textContent || "").includes("GV chính:"));
          return {
            text: target?.textContent?.trim() || "",
            title: target?.getAttribute("title") || "",
          };
        });
        assert.ok(
          dismissedMainTeacherInfo.text.includes("Thị Thương") &&
            !dismissedMainTeacherInfo.text.includes("Nguyễn Thị Thương"),
          `[${theme}] dismissed bar must show shortened 2-word mainTeacherName, got: ${dismissedMainTeacherInfo.text}`
        );
        assert.ok(
          dismissedMainTeacherInfo.title.includes("Nguyễn Thị Thương"),
          `[${theme}] dismissed bar tooltip must preserve full mainTeacherName, got: ${dismissedMainTeacherInfo.title}`
        );

        // Verify Done section has VT-C4K-PTI13 with shortened 2-word teacher name + full tooltip & aligned columns
        await page.getByText(/Danh sách lớp đã xong/i).click();
        await page.waitForSelector('[data-testid="other-teacher-badge-VT-C4K-PTI13"]', {
          timeout: 10000,
        });
        const doneBadgeLoc = page.locator('[data-testid="other-teacher-badge-VT-C4K-PTI13"]');
        const doneBadgeText = await doneBadgeLoc.textContent();
        const doneBadgeTitle = await doneBadgeLoc.getAttribute("title");
        assert.ok(
          doneBadgeText?.includes("B1") &&
            doneBadgeText?.includes("Phụng Anh") &&
            !doneBadgeText?.includes("Nguyễn Khánh Phụng Anh"),
          `[${theme}] other-teacher-badge-VT-C4K-PTI13 must show shortened 2-word name, got: ${doneBadgeText}`
        );
        assert.ok(
          doneBadgeTitle?.includes("Nguyễn Khánh Phụng Anh"),
          `[${theme}] other-teacher-badge-VT-C4K-PTI13 title tooltip must preserve full teacher name, got: ${doneBadgeTitle}`
        );

        const doneHeaderContrast = await measureContrastOnSelector(
          page,
          '[data-testid="done-table-header"]'
        );
        assert.ok(
          doneHeaderContrast.found && doneHeaderContrast.ratio >= 4.5,
          `[${theme}] done-table-header contrast >= 4.5 expected, got ${doneHeaderContrast.ratio}`
        );

        // Verify crisp tabular column alignment (header <-> data row AND Pending <-> Done) at 1280×800
        const colAlign = await page.evaluate(() => {
          const leftOf = (sel: string) => {
            const el = document.querySelector(sel);
            return el ? Math.round(el.getBoundingClientRect().left) : null;
          };
          const pendingHeaderCells = Array.from(
            document.querySelectorAll('[data-testid="pending-table-header"] > span')
          ).map((el) => Math.round(el.getBoundingClientRect().left));
          const doneHeaderCells = Array.from(
            document.querySelectorAll('[data-testid="done-table-header"] > span')
          ).map((el) => Math.round(el.getBoundingClientRect().left));
          return {
            pendingHeaderCells,
            doneHeaderCells,
            pendingSessionLeft: leftOf('[data-testid="session-badge-VT-JSA15"]'),
            doneSessionLeft: leftOf('[data-testid="session-badge-VT-C4K-PTI13"]'),
            pendingDateLeft: leftOf('[data-testid="session-date-VT-JSA15"]'),
            doneDateLeft: leftOf('[data-testid="session-date-VT-C4K-PTI13"]'),
            pendingTeacherLeft: leftOf('[data-testid="other-teacher-badge-VT-JSA15"]'),
            doneTeacherLeft: leftOf('[data-testid="other-teacher-badge-VT-C4K-PTI13"]'),
            pendingTaskLeft: leftOf('[data-testid="task-cell-VT-JSA15"]'),
            doneTaskLeft: leftOf('[data-testid="task-cell-VT-C4K-PTI13"]'),
            pendingActionLeft: leftOf('[data-testid="action-cell-VT-JSA15"]'),
            doneActionLeft: leftOf('[data-testid="action-cell-VT-C4K-PTI13"]'),
          };
        });
        assert.equal(colAlign.pendingHeaderCells.length, 7, `[${theme}] Pending header must have 7 columns`);
        assert.equal(colAlign.doneHeaderCells.length, 7, `[${theme}] Done header must have 7 columns`);
        assert.ok(
          colAlign.pendingSessionLeft !== null &&
            colAlign.doneSessionLeft !== null &&
            Math.abs(colAlign.pendingSessionLeft - colAlign.doneSessionLeft) <= 2 &&
            Math.abs(colAlign.pendingSessionLeft - colAlign.pendingHeaderCells[2]) <= 2,
          `[${theme}] Buổi column misaligned: ${JSON.stringify(colAlign)}`
        );
        assert.ok(
          colAlign.pendingDateLeft !== null &&
            colAlign.doneDateLeft !== null &&
            Math.abs(colAlign.pendingDateLeft - colAlign.doneDateLeft) <= 2 &&
            Math.abs(colAlign.pendingDateLeft - colAlign.pendingHeaderCells[3]) <= 2,
          `[${theme}] Ngày column misaligned: ${JSON.stringify(colAlign)}`
        );
        assert.ok(
          colAlign.pendingTeacherLeft !== null &&
            colAlign.doneTeacherLeft !== null &&
            Math.abs(colAlign.pendingTeacherLeft - colAlign.doneTeacherLeft) <= 2 &&
            Math.abs(colAlign.pendingTeacherLeft - colAlign.pendingHeaderCells[4]) <= 2,
          `[${theme}] GV đứng lớp column misaligned: ${JSON.stringify(colAlign)}`
        );
        assert.ok(
          colAlign.pendingTaskLeft !== null &&
            colAlign.doneTaskLeft !== null &&
            Math.abs(colAlign.pendingTaskLeft - colAlign.doneTaskLeft) <= 2 &&
            Math.abs(colAlign.pendingTaskLeft - colAlign.pendingHeaderCells[5]) <= 2,
          `[${theme}] Công việc column misaligned: ${JSON.stringify(colAlign)}`
        );
        assert.ok(
          colAlign.pendingActionLeft !== null &&
            Math.abs(colAlign.pendingActionLeft - colAlign.pendingHeaderCells[6]) <= 2,
          `[${theme}] Pending Thao tác column misaligned: ${JSON.stringify(colAlign)}`
        );
        assert.ok(
          colAlign.doneActionLeft !== null &&
            Math.abs(colAlign.doneActionLeft - colAlign.doneHeaderCells[6]) <= 2,
          `[${theme}] Done Thao tác column misaligned: ${JSON.stringify(colAlign)}`
        );

        // In Light theme, exercise full 3-role popover switching + click self-upload navigation
        if (theme === "light") {
          await page.locator('[data-testid="role-menu-btn-VT-JSA15"]').click();
          await page.waitForSelector('[data-testid="role-menu-popover-VT-JSA15"]', {
            timeout: 5000,
          });
          await page.locator('[data-testid="role-opt-sub-VT-JSA15"]').click();
          await page.waitForSelector('[data-testid="substitute-badge-VT-JSA15"]', {
            timeout: 10000,
          });

          await page.locator('[data-testid="role-menu-btn-VT-JSA15"]').click();
          await page.waitForSelector('[data-testid="role-opt-out-VT-JSA15"]', {
            timeout: 5000,
          });
          await page.locator('[data-testid="role-opt-out-VT-JSA15"]').click();
          await page.waitForFunction(
            () => !document.querySelector('[data-testid="substitute-badge-VT-JSA15"]'),
            { timeout: 10000 }
          );
          await page.waitForSelector('[data-testid="restore-sub-VT-JSA15"]', {
            timeout: 10000,
          });
          await page.locator('[data-testid="restore-sub-VT-JSA15"]').click();
          await page.waitForSelector('[data-testid="task-pill-VT-JSA15-1"]', {
            timeout: 10000,
          });
          // Verify clicking covered sky-blue self-upload pill actually navigates to /session-comments
          await page.locator('[data-testid="task-pill-VT-JSA15-1"]').click();
          await page.waitForURL("**/session-comments?classId=VT-JSA15&sessionNumber=5", {
            timeout: 15000,
          });
        } else {
          // In Dark theme (second pass), verify clicking `Ẩn hẳn` permanently hides VT-JSA16 & clears empty strip
          await page.locator('[data-testid="archive-sub-VT-JSA16"]').click();
          await page.waitForFunction(
            () => !document.querySelector('[data-testid="dismissed-substitutes-details"]'),
            { timeout: 10000 }
          );
        }

        // 2) `/admin-center` Tab 1 badge check — [P3-01] waitUntil:"load" + hydration wait
        await page.goto(`${baseUrl}/admin-center`, {
          waitUntil: "load",
          timeout: 45000,
        });
        await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await page.waitForSelector('[data-testid="admin-session-teacher-VT-JSA15"]', {
          timeout: 25000,
        });
        await page.waitForFunction(
          () => {
            const el = document.querySelector('[data-testid="admin-session-teacher-VT-JSA15"]');
            return Boolean(
              el &&
                Object.keys(el).some(
                  (k) => k.startsWith("__reactProps$") || k.startsWith("__reactFiber$")
                )
            );
          },
          { timeout: 25000 }
        );
        const adminBadgeText = await page
          .locator('[data-testid="admin-session-teacher-VT-JSA15"]')
          .textContent();
        assert.ok(
          adminBadgeText?.includes("B5") && adminBadgeText?.includes("Đỗ Thị Thùy Trang"),
          `[${theme}] Admin Tab 1 session teacher badge mismatch: ${adminBadgeText}`
        );
        const adminBadgeContrast = await measureContrastOnSelector(
          page,
          '[data-testid="admin-session-teacher-VT-JSA15"]'
        );
        assert.ok(
          adminBadgeContrast.found && adminBadgeContrast.ratio >= 4.5,
          `[${theme}] admin-session-teacher contrast >= 4.5 expected, got ${adminBadgeContrast.ratio}`
        );

        await context.close();
        console.log(
          `  ✓ [${theme.toUpperCase()}] Dashboard (badge CR=${badgeContrast.ratio}, pill CR=${pillContrast.ratio}) & Admin Tab 1 (CR=${adminBadgeContrast.ratio}) PASS`
        );
      }

      assert.deepEqual(
        consoleErrors,
        [],
        `Console errors occurred: ${consoleErrors.join(" | ")}`
      );
      assert.deepEqual(pageErrors, [], `Page errors occurred: ${pageErrors.join(" | ")}`);
    } catch (err) {
      if (serverLogs.length > 0) {
        console.error("=== Next.js test server logs tail ===");
        console.error(serverLogs.slice(-30).join(""));
      }
      throw err;
    } finally {
      if (browser) {
        await browser.close().catch(() => {});
      }
      killProcessTree(nextServer);
      await sleep(300);
      fs.rmSync(e2eDistAbs, { recursive: true, force: true });
      fs.rmSync(e2eTsconfigAbs, { force: true });
      if (origNextEnvDts !== null) {
        fs.writeFileSync(nextEnvPath, origNextEnvDts);
      }
    }
  }
  console.log("✅ [ROT-06] PASSED!");
  console.log("\n🎉 ALL [test-teacher-rotation-v397] TESTS PASSED!");
}

runTests()
  .catch((err) => {
    console.error("❌ TEST FAILED:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup error
    }
  });
