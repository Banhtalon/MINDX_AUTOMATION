/**
 * MINDX AUTOMATION BOT — SUBSTITUTE CLASS (`Lớp Dạy Thay`) VERIFICATION SUITE (v3.9.3)
 *
 * 100% hermetically isolated in `os.tmpdir()` (`MINDX_DB_PATH`, `MINDX_CONFIG_DIR`,
 * `MINDX_RUNNING_CLASSES_PATH`, `MINDX_LMS_CLASS_IDS_PATH`, `ALLOWED_LOCAL_DIRS`).
 * Cleans up all temporary files, E2E dist folders, and child processes in `finally`.
 *
 * Covers:
 * - [SUB-01]: `detectSubstituteFromLmsSlots`, persistence CRUD, manual override preservation,
 *             auto un-dismiss on new higher substitute session, and `ClassSyncer.persistSyncedClassData`.
 * - [SUB-02]: `queryClassDirectory({ scope: "spck" })` inclusion of unsynced Finished/near-end Running
 *             substitute classes and exclusion of early-course Running classes.
 * - [SUB-03]: Dashboard `today-tasks.ts` LMS-only steps (B14, B12/13, B11, Checkpoint B5/B4),
 *             pinned substitute session after class progresses, dismissed exclusion & restore list,
 *             and 3-task 100%-weight Teaching project compatibility (`hasClassUpdatedTeachingProgressForSession`).
 * - [SUB-04]: Batch guards & API contracts (`report-card-batch-sync`, `/api/teaching-projects/progress`,
 *             `/api/classes/substitute`, `/api/spck/list`, `/api/dashboard/scan-weekly-tasks`,
 *             `inspectClassDemoDayState`).
 * - [SUB-05]: Live Chromium UI verification (isolated Next.js dev server on `:3095`, Light & Dark mode
 *             at `1280×800`, 0 console/page errors, WCAG AA contrast >= 4.5 on new substitute elements,
 *             dismiss/restore round-trip, `/final-project` lock-on & toggle & anti-loop error guard,
 *             plus `/demo-day`, `/session-comments`, `/classroom-manager` smoke checks).
 */

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { chromium } from "playwright";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-sub-v393-"));
const tmpConfigDir = path.join(tmpRoot, "config");
const tmpTokenDir = path.join(tmpRoot, "tokens");
const tmpRoleStateDir = path.join(tmpRoot, "role-state");
const tmpDbPath = path.join(tmpRoot, "mindx_sub_v393.db");
const tmpRunningClassesPath = path.join(tmpRoot, "running_classes.json");
const tmpClassIdsPath = path.join(tmpConfigDir, "lms_class_ids.json");
fs.mkdirSync(tmpConfigDir, { recursive: true });
fs.mkdirSync(tmpTokenDir, { recursive: true });
fs.mkdirSync(tmpRoleStateDir, { recursive: true });

// Copy read-only config fixtures (`courses_syllabus.json`, `quick_tags.json`) into temp config dir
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
process.env.MINDX_ROLE_STATE_DIR = tmpRoleStateDir;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatDateIsoOffset(daysOffset: number): string {
  const d = new Date(Date.now() + daysOffset * 86_400_000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatDateDmyOffset(daysOffset: number): string {
  const d = new Date(Date.now() + daysOffset * 86_400_000);
  const day = String(d.getDate()).padStart(2, "0");
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const y = d.getFullYear();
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

function makeNextLocalReq(urlPath: string, init?: RequestInit): NextRequest {
  return new NextRequest(`http://127.0.0.1:3000${urlPath}`, {
    method: init?.method || "POST",
    body: init?.body,
    headers: {
      host: "127.0.0.1:3000",
      origin: "http://127.0.0.1:3000",
      "content-type": "application/json",
      ...((init?.headers as Record<string, string>) || {}),
    },
  });
}

function makeSlot(
  zeroBasedIndex: number,
  teachers: Array<{ username: string; fullName: string; role?: string; isActive?: boolean }>
) {
  return {
    index: zeroBasedIndex,
    teachers: teachers.map((t) => ({
      isActive: t.isActive ?? true,
      role: t.role ? { name: t.role } : { name: "Lecturer" },
      teacher: {
        username: t.username,
        fullName: t.fullName,
      },
    })),
    teacherAttendance: teachers
      .filter((t) => t.isActive !== false)
      .map((t) => ({
        status: "PRESENT",
        teacher: {
          username: t.username,
          fullName: t.fullName,
        },
      })),
  };
}

async function main() {
  console.log("===================================================================");
  console.log("🧪 MINDX AUTOMATION BOT — v3.9.3 SUBSTITUTE CLASS VERIFICATION");
  console.log("===================================================================");

  const {
    detectSubstituteFromLmsSlots,
    getSubstituteClassesMap,
    getSubstituteClassMeta,
    upsertAutoDetectedSubstituteClass,
    setManualSubstituteClass,
    setSubstituteDismissed,
    resolveSubstituteConfigDir,
  } = await import("../src/lib/classes/substitute-classes");
  const { queryClassDirectory } = await import("../src/lib/classes/class-directory");
  const {
    buildClassTodayTodoCard,
    getDashboardTodayTodoCards,
    getDismissedSubstituteClasses,
    hasClassUpdatedTeachingProgressForSession,
  } = await import("../src/lib/dashboard/today-tasks");
  const {
    classSessionRepo,
    closeDb,
    getDb,
    session14EvalRepo,
    sessionFeedbackRepo,
    spckSessionRepo,
    spckUploadRepo,
    studentRepo,
    teachingProjectRepo,
  } = await import("../src/lib/db/sqlite");
  const { saveRunningClasses } = await import("../src/lib/db/json-config");
  const { ClassSyncer } = await import("../src/lib/playwright/sync-class");
  const {
    discoverRunningClassesForBatchSync,
    runBatchReportCardSync,
    syncSingleClassReportCardFlow,
  } = await import("../src/lib/report-card/report-card-batch-sync");
  const { TeachingProjectService } = await import(
    "../src/lib/playwright/teaching-project-service"
  );
  const { inspectClassDemoDayState } = await import(
    "../src/lib/demo-day/demo-day-inspector"
  );
  const {
    GET: substituteGET,
    POST: substitutePOST,
  } = await import("../src/app/api/classes/substitute/route");
  const { GET: spckListGET } = await import("../src/app/api/spck/list/route");
  const { GET: weeklyScanGET } = await import(
    "../src/app/api/dashboard/scan-weekly-tasks/route"
  );
  const { POST: teachingProgressPOST } = await import(
    "../src/app/api/teaching-projects/progress/route"
  );

  // Confirm isolation config dir is strictly inside tmpRoot
  assert.equal(
    path.resolve(resolveSubstituteConfigDir()),
    path.resolve(tmpConfigDir),
    "resolveSubstituteConfigDir must point strictly to tmpConfigDir"
  );

  // =========================================================================
  // [SUB-01] detectSubstituteFromLmsSlots & CRUD persistence rules
  // =========================================================================
  console.log("\n[SUB-01] Testing detectSubstituteFromLmsSlots & CRUD persistence...");
  {
    const mainTeacher = { username: "monv@mindx.net.vn", fullName: "Nguyễn Văn Mơ", role: "Lecturer" };
    const me = { username: "quangda@mindx.net.vn", fullName: "Dương Anh Quang", role: "Lecturer" };
    const ta = { username: "ta01@mindx.net.vn", fullName: "Trợ Giảng A", role: "TA" };

    // 1) Real PTI11 pattern: 13 slots other teacher + 1 slot quangda on Session 14
    const pti11Slots = [];
    for (let i = 0; i < 13; i++) {
      pti11Slots.push(makeSlot(i, [mainTeacher]));
    }
    pti11Slots.push(makeSlot(13, [me]));
    const pti11Det = detectSubstituteFromLmsSlots({
      slots: pti11Slots,
      currentTeacherUsername: "quangda@mindx.net.vn",
    });
    assert.equal(pti11Det.isSubstitute, true, "PTI11 pattern must be detected as substitute");
    assert.equal(pti11Det.mainTeacherName, "Nguyễn Văn Mơ");
    assert.deepEqual(pti11Det.substituteSessions, [14]);
    assert.equal(pti11Det.mySessionCount, 1);
    assert.equal(pti11Det.otherOnlySessionCount, 13);

    // Also test PTI11 real gap (Sessions 1-8, 10-13 Nguyễn Văn Mơ, Session 9 empty, Session 14 quangda)
    const pti11GapSlots = [];
    for (let i = 0; i < 13; i++) {
      if (i === 8) {
        pti11GapSlots.push({ index: 8, teachers: [], teacherAttendance: [] });
      } else {
        pti11GapSlots.push(makeSlot(i, [mainTeacher, ta]));
      }
    }
    pti11GapSlots.push(makeSlot(13, [me]));
    const pti11GapDet = detectSubstituteFromLmsSlots({
      slots: pti11GapSlots,
      currentTeacherUsername: "QUANGDA",
    });
    assert.equal(pti11GapDet.isSubstitute, true);
    assert.equal(pti11GapDet.mainTeacherName, "Nguyễn Văn Mơ", "Must rank main Lecturer ahead of TA");
    assert.deepEqual(pti11GapDet.substituteSessions, [14]);

    // 2) Mid-course substitute: Sessions 1-11 other teacher + Session 12 quangda, Sessions 13-14 empty
    const midSlots = [];
    for (let i = 0; i < 11; i++) midSlots.push(makeSlot(i, [mainTeacher]));
    midSlots.push(makeSlot(11, [me]));
    midSlots.push({ index: 12, teachers: [], teacherAttendance: [] });
    midSlots.push({ index: 13, teachers: [], teacherAttendance: [] });
    const midDet = detectSubstituteFromLmsSlots({
      slots: midSlots,
      currentTeacherUsername: "quangda",
    });
    assert.equal(midDet.isSubstitute, true, "Mid-course substitute B12 must be detected");
    assert.equal(midDet.mainTeacherName, "Nguyễn Văn Mơ");
    assert.deepEqual(midDet.substituteSessions, [12]);

    // 3) Pre-class substitute: Sessions 1-11 other teacher, quangda 0 slots yet
    const preSlots = [];
    for (let i = 0; i < 11; i++) preSlots.push(makeSlot(i, [mainTeacher]));
    const preDet = detectSubstituteFromLmsSlots({
      slots: preSlots,
      currentTeacherUsername: "quangda",
    });
    assert.equal(preDet.isSubstitute, true, "Pre-class substitute with 0 own slots must be detected");
    assert.equal(preDet.mainTeacherName, "Nguyễn Văn Mơ");
    assert.deepEqual(preDet.substituteSessions, []);

    // 4) Own class with TA: quangda on all 14 sessions + TA on all 14 sessions -> false
    const ownWithTaSlots = [];
    for (let i = 0; i < 14; i++) ownWithTaSlots.push(makeSlot(i, [me, ta]));
    const ownWithTaDet = detectSubstituteFromLmsSlots({
      slots: ownWithTaSlots,
      currentTeacherUsername: "quangda@mindx.net.vn",
    });
    assert.equal(ownWithTaDet.isSubstitute, false, "Own class with TA must NEVER false-positive");
    assert.equal(ownWithTaDet.otherOnlySessionCount, 0);

    // 5) Brand-new own class Session 1: quangda on Session 1 -> false
    const brandNewDet = detectSubstituteFromLmsSlots({
      slots: [makeSlot(0, [me])],
      currentTeacherUsername: "quangda",
    });
    assert.equal(brandNewDet.isSubstitute, false, "Brand-new own class S1 must NOT be substitute");

    // 6) Empty / 0 annotations / empty username -> false
    assert.equal(
      detectSubstituteFromLmsSlots({ slots: [], currentTeacherUsername: "quangda" }).isSubstitute,
      false
    );
    assert.equal(
      detectSubstituteFromLmsSlots({ slots: pti11Slots, currentTeacherUsername: "" }).isSubstitute,
      false
    );

    // 7) Persistence: MANUAL override preserved across auto-detections; new higher session un-dismisses AUTO
    const autoCreated = upsertAutoDetectedSubstituteClass("VT-C4K-SUBAUTO", midDet);
    assert.ok(autoCreated && autoCreated.source === "AUTO" && autoCreated.isSubstitute === true);
    assert.deepEqual(autoCreated.substituteSessions, [12]);

    // Dismiss AUTO entry
    const dismissedAuto = setSubstituteDismissed("VT-C4K-SUBAUTO", true);
    assert.equal(dismissedAuto.dismissed, true);
    assert.equal(dismissedAuto.source, "AUTO");

    // Re-detecting same session [12] preserves dismissed: true
    const redetectSame = upsertAutoDetectedSubstituteClass("VT-C4K-SUBAUTO", midDet);
    assert.equal(redetectSame?.dismissed, true, "Re-detecting same session must keep dismissed=true");

    // Detecting NEW higher session [12, 14] auto un-dismisses AUTO entry
    const higherDet = {
      ...midDet,
      substituteSessions: [12, 14],
      mySessionCount: 2,
    };
    const undismissed = upsertAutoDetectedSubstituteClass("VT-C4K-SUBAUTO", higherDet);
    assert.equal(undismissed?.dismissed, false, "New higher substitute session must auto un-dismiss AUTO entry");
    assert.deepEqual(undismissed?.substituteSessions, [12, 14]);

    // Manual override (isSubstitute: false) preserved across subsequent auto-detections
    setManualSubstituteClass({
      classCode: "VT-C4K-MANOVR",
      isSubstitute: false,
    });
    const afterAutoOnManual = upsertAutoDetectedSubstituteClass("VT-C4K-MANOVR", pti11Det);
    assert.equal(afterAutoOnManual?.source, "MANUAL");
    assert.equal(afterAutoOnManual?.isSubstitute, false, "MANUAL isSubstitute=false must be preserved");

    // Manual override (isSubstitute: true, dismissed: true, substituteSessions: [12]) preserved
    setManualSubstituteClass({
      classCode: "VT-C4K-MANSUB",
      isSubstitute: true,
      substituteSessions: [12],
      dismissed: true,
    });
    const afterHigherOnManual = upsertAutoDetectedSubstituteClass("VT-C4K-MANSUB", higherDet);
    assert.equal(afterHigherOnManual?.source, "MANUAL");
    assert.equal(afterHigherOnManual?.dismissed, true, "MANUAL dismissed must be preserved");
    assert.deepEqual(afterHigherOnManual?.substituteSessions, [12], "MANUAL substituteSessions preserved");
    assert.equal(afterHigherOnManual?.mainTeacherName, "Nguyễn Văn Mơ", "Empty mainTeacherName refreshed from auto");

    // Clean up test entries from substitute_classes.json by resetting file
    const subFile = path.join(tmpConfigDir, "substitute_classes.json");
    assert.ok(fs.existsSync(subFile), "substitute_classes.json must be written inside tmpConfigDir");
    fs.unlinkSync(subFile);

    // 8) Verify ClassSyncer.persistSyncedClassData auto-runs substitute detection safely
    //    A08: Isolate MINDX_CONFIG_DIR into its own temp directory inside tmpRoot so
    //    teacher_verified_classes.json written under quangda@mindx.net.vn NEVER leaks into SUB-04/SUB-05.
    const sub01SyncConfigDir = path.join(tmpRoot, "sub01-sync-config");
    fs.mkdirSync(sub01SyncConfigDir, { recursive: true });
    const prevEnvUser = process.env.LMS_USERNAME;
    const prevTeachingUser = process.env.TEACHING_USERNAME;
    const prevMindxUser = process.env.MINDX_USERNAME;
    const prevConfigDir = process.env.MINDX_CONFIG_DIR;
    const prevLmsClassIdsPath = process.env.MINDX_LMS_CLASS_IDS_PATH;
    try {
      process.env.MINDX_CONFIG_DIR = sub01SyncConfigDir;
      process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(sub01SyncConfigDir, "lms_class_ids.json");
      process.env.LMS_USERNAME = "quangda@mindx.net.vn";
      delete process.env.TEACHING_USERNAME;
      delete process.env.MINDX_USERNAME;
      (ClassSyncer as any).persistSyncedClassData({
        jobId: "test_sub_sync_v393",
        classId: "VT-C4K-SYNCSUB",
        classCode: "VT-C4K-SYNCSUB",
        sessions: [
          {
            classId: "VT-C4K-SYNCSUB",
            className: "VT-C4K-SYNCSUB",
            sessionId: "VT-C4K-SYNCSUB_SESS_14",
            sessionNumber: 14,
            topic: "Buổi 14",
            date: formatDateDmyOffset(0),
          },
        ],
        students: [
          {
            studentId: "STU_SYNCSUB_01",
            classId: "VT-C4K-SYNCSUB",
            fullName: "Nguyễn Bảo Nam",
            isActive: 1,
          },
        ],
        latestActiveSessionId: "VT-C4K-SYNCSUB_SESS_14",
        classByIdGqlData: {
          id: "66aabbccddeeff0011223344",
          name: "VT-C4K-SYNCSUB",
          slots: pti11Slots,
          teachers: [],
        },
        shouldSyncCompletion: false,
        preferLmsVerified: false,
      });
      const persisted = getSubstituteClassMeta("VT-C4K-SYNCSUB");
      assert.ok(persisted && persisted.isSubstitute === true, "ClassSyncer must auto-persist substitute detection");
      assert.equal(persisted.mainTeacherName, "Nguyễn Văn Mơ");
      assert.deepEqual(persisted.substituteSessions, [14]);
      assert.equal(
        fs.existsSync(path.join(tmpConfigDir, "teacher_verified_classes.json")),
        false,
        "[A08] SUB-01 sync must NOT leak teacher_verified_classes.json into shared tmpConfigDir"
      );
    } finally {
      if (prevEnvUser === undefined) delete process.env.LMS_USERNAME;
      else process.env.LMS_USERNAME = prevEnvUser;
      if (prevTeachingUser === undefined) delete process.env.TEACHING_USERNAME;
      else process.env.TEACHING_USERNAME = prevTeachingUser;
      if (prevMindxUser === undefined) delete process.env.MINDX_USERNAME;
      else process.env.MINDX_USERNAME = prevMindxUser;
      if (prevConfigDir === undefined) delete process.env.MINDX_CONFIG_DIR;
      else process.env.MINDX_CONFIG_DIR = prevConfigDir;
      if (prevLmsClassIdsPath === undefined) delete process.env.MINDX_LMS_CLASS_IDS_PATH;
      else process.env.MINDX_LMS_CLASS_IDS_PATH = prevLmsClassIdsPath;
      fs.rmSync(sub01SyncConfigDir, { recursive: true, force: true });
    }
    if (fs.existsSync(subFile)) fs.unlinkSync(subFile);
  }
  console.log("✅ [SUB-01] PASSED!");

  // =========================================================================
  // [SUB-02] queryClassDirectory({ scope: "spck" })
  // =========================================================================
  console.log("\n[SUB-02] Testing queryClassDirectory({ scope: 'spck' }) for unsynced substitute classes...");
  {
    const subFile = path.join(tmpConfigDir, "substitute_classes.json");
    if (fs.existsSync(subFile)) fs.unlinkSync(subFile);

    setManualSubstituteClass({
      classCode: "VT-C4K-PTI11",
      isSubstitute: true,
      mainTeacherName: "Nguyễn Văn Mơ",
      substituteSessions: [14],
    });
    setManualSubstituteClass({
      classCode: "VT-C4K-NEAREND",
      isSubstitute: true,
      mainTeacherName: "Trần Thị B",
      substituteSessions: [],
    });

    saveRunningClasses([
      {
        classCode: "VT-C4K-PTI11",
        courseName: "PTI11 — Python Intensive",
        status: "Finished",
        startDate: formatDateIsoOffset(-98),
        endDate: formatDateIsoOffset(-1), // yesterday
      },
      {
        classCode: "VT-C4K-NEAREND",
        courseName: "PTA19 — Python Advance",
        status: "Running",
        startDate: formatDateIsoOffset(-80),
        endDate: formatDateIsoOffset(10), // 10 days from now -> estimated session 12
      },
      {
        classCode: "VT-C4K-EARLY01",
        courseName: "PTB20 — Python Basic",
        status: "Running",
        startDate: formatDateIsoOffset(-5),
        endDate: formatDateIsoOffset(85), // 85 days from now -> early course
      },
    ]);

    const { classes: spckClasses } = queryClassDirectory({ scope: "spck" });
    const pti11 = spckClasses.find((c) => c.classCode === "VT-C4K-PTI11");
    assert.ok(pti11, "Unsynced Finished substitute class VT-C4K-PTI11 must be included in scope='spck'");
    assert.equal(pti11.needsSync, true);
    assert.equal(pti11.currentSessionNumber, 14);
    assert.equal(pti11.isSubstitute, true);
    assert.equal(pti11.substituteMainTeacher, "Nguyễn Văn Mơ");

    const nearEnd = spckClasses.find((c) => c.classCode === "VT-C4K-NEAREND");
    assert.ok(nearEnd, "Unsynced Running near-end class (endDate +10d) must be included in scope='spck'");
    assert.equal(nearEnd.needsSync, true);
    assert.ok(
      nearEnd.currentSessionNumber >= 12,
      `Near-end class must estimate currentSessionNumber >= 12, got ${nearEnd.currentSessionNumber}`
    );

    const early = spckClasses.find((c) => c.classCode === "VT-C4K-EARLY01");
    assert.equal(early, undefined, "Unsynced early-course Running class (+85d) must NOT be in scope='spck'");
  }
  console.log("✅ [SUB-02] PASSED!");

  // =========================================================================
  // [SUB-03] Dashboard today-tasks.ts + Teaching 3-task 100%-weight compatibility
  // =========================================================================
  console.log("\n[SUB-03] Testing Dashboard LMS-only steps, session pinning, dismiss & 3-task compatibility...");
  {
    // 1) Pure builder tests: B14, B12/B13, B11, Checkpoint B5
    const subB14 = buildClassTodayTodoCard({
      classId: "VT-C4K-PTI11",
      currentSessionNumber: 14,
      isSubstitute: true,
      substituteMainTeacher: "Nguyễn Văn Mơ",
      spckSessionVerified: { 14: true },
      session14EvalVerified: true,
      reportCardVerified: false,
      teachingProgressPercent: 0,
      teachingSessionProgressUpdated: false,
    });
    assert.equal(subB14.steps.length, 2, "Substitute B14 must have ONLY 2 LMS steps");
    assert.ok(subB14.steps[0].label.includes("Nộp SPCK"));
    assert.ok(subB14.steps[1].label.includes("Đánh giá"));
    assert.equal(
      subB14.steps.some((s) => s.label.includes("Phiếu điểm") || s.label.includes("Tiến độ")),
      false,
      "Substitute B14 must NOT include Phiếu điểm or Tiến độ"
    );
    assert.equal(subB14.allDone, true, "Substitute B14 must be allDone when 2 LMS steps done");

    // Normal B14 still has all 4 steps
    const normalB14 = buildClassTodayTodoCard({
      classId: "VT-C4K-GI34",
      currentSessionNumber: 14,
      isSubstitute: false,
      spckSessionVerified: { 14: true },
      session14EvalVerified: true,
      reportCardVerified: false,
      teachingProgressPercent: 0,
      teachingSessionProgressUpdated: false,
    });
    assert.equal(normalB14.steps.length, 4, "Normal B14 must retain all 4 steps");
    assert.equal(normalB14.allDone, false);

    // Substitute B12 & B13: ONLY 2 LMS steps (Nhận xét + Nộp SPCK)
    for (const sess of [12, 13] as const) {
      const subSpck = buildClassTodayTodoCard({
        classId: "VT-C4K-SUBSPCK",
        currentSessionNumber: sess,
        isSubstitute: true,
        sessionCommentVerified: true,
        spckSessionVerified: { [sess]: true },
        teachingSessionProgressUpdated: false,
      });
      assert.equal(subSpck.steps.length, 2, `Substitute B${sess} must have ONLY 2 LMS steps`);
      assert.ok(subSpck.steps[0].label.includes(`Nhận xét buổi ${sess}`));
      assert.ok(subSpck.steps[1].label.includes(`Nộp SPCK Buổi ${sess}`));
      assert.equal(subSpck.allDone, true);
    }

    // Substitute Checkpoint B5: ONLY 1 LMS step (Nhận xét)
    const subCp5 = buildClassTodayTodoCard({
      classId: "VT-C4K-SUBCP",
      currentSessionNumber: 5,
      isCheckpointOverride: true,
      isSubstitute: true,
      sessionCommentVerified: true,
      reportCardVerified: false,
    });
    assert.equal(subCp5.steps.length, 1, "Substitute Checkpoint B5 must have ONLY 1 LMS step");
    assert.ok(subCp5.steps[0].label.includes("Nhận xét buổi 5"));
    assert.equal(subCp5.steps.some((s) => s.label.includes("Phiếu điểm")), false);
    assert.equal(subCp5.allDone, true);

    // 2) Session pinning: after substituting B12, class moves to B13 -> Dashboard stays pinned to B12 (allDone: true)
    const pinCode = "VT-C4K-PIN12";
    const pinStuId = "STU_PIN12_01";
    studentRepo.upsert({
      studentId: pinStuId,
      classId: pinCode,
      fullName: "Lê Minh Khôi",
      isActive: 1,
    });
    for (let s = 1; s <= 13; s++) {
      classSessionRepo.upsert({
        classId: pinCode,
        className: pinCode,
        sessionId: `${pinCode}_SESS_${String(s).padStart(2, "0")}`,
        sessionNumber: s,
        topic: `Buổi ${s}`,
        date: formatDateDmyOffset(-(13 - s) * 7), // B13 is today, B12 was 7 days ago
      });
    }
    sessionFeedbackRepo.upsert({
      classId: pinCode,
      sessionId: `${pinCode}_SESS_12`,
      studentId: pinStuId,
      attendanceStatus: "PRESENT",
      quickTagsJson: JSON.stringify(["Tiếp thu tốt"]),
      teacherNote: "Hoàn thành tốt buổi 12",
      finalText: "- **Điểm mạnh của học viên:** Tốt.\n- **Điểm cần cải thiện:** Không.\n- **Lời khuyên:** Tiếp tục phát huy.",
      status: "VERIFIED",
      contentHash: "hash_pin12",
    });
    spckSessionRepo.getOrInitSessionDraft(pinCode, pinStuId, 12, "Lê Minh Khôi");
    getDb()
      .prepare(
        `UPDATE spck_session_submissions
         SET draftStatus = 'VERIFIED', lastAttemptStatus = 'VERIFIED',
             lastVerifiedHash = 'spck_pin12_hash', lastVerifiedAt = datetime('now', 'localtime')
         WHERE classId = ? AND studentId = ? AND sessionNumber = 12`
      )
      .run(pinCode, pinStuId);
    setManualSubstituteClass({
      classCode: pinCode,
      isSubstitute: true,
      mainTeacherName: "Phạm Thị C",
      substituteSessions: [12],
    });

    // Also create a dismissed substitute class
    const dismCode = "VT-C4K-DISM14";
    setManualSubstituteClass({
      classCode: dismCode,
      isSubstitute: true,
      mainTeacherName: "Hoàng Văn D",
      substituteSessions: [14],
      dismissed: true,
    });

    saveRunningClasses([
      {
        classCode: pinCode,
        courseName: "PTA18 — Python Advance",
        status: "Running",
        startDate: formatDateIsoOffset(-91),
        endDate: formatDateIsoOffset(7),
      },
      {
        classCode: dismCode,
        courseName: "PTI09 — Python Intensive",
        status: "Finished",
        startDate: formatDateIsoOffset(-98),
        endDate: formatDateIsoOffset(-1),
      },
    ]);

    const cards = getDashboardTodayTodoCards({ limit: 24 });
    const pinCard = cards.find((c) => c.classId === pinCode);
    assert.ok(pinCard, "Pinned substitute class must appear in Dashboard cards");
    assert.equal(pinCard.currentSessionNumber, 12, "Dashboard must stay pinned to B12 even after class reaches B13");
    assert.equal(pinCard.steps.length, 2);
    assert.equal(pinCard.allDone, true, "Pinned B12 (comment + SPCK verified) must be allDone=true without nagging B13");

    assert.equal(
      cards.find((c) => c.classId === dismCode),
      undefined,
      "Dismissed substitute class must be excluded from active cards"
    );
    const dismissedList = getDismissedSubstituteClasses();
    const dismItem = dismissedList.find((d) => d.classCode === dismCode);
    assert.ok(dismItem, "Dismissed substitute class must appear in getDismissedSubstituteClasses()");
    assert.equal(dismItem.mainTeacherName, "Hoàng Văn D");
    assert.deepEqual(dismItem.substituteSessions, [14]);

    // 3) Normal (non-substitute) class with 3 Teaching tasks totalling 100% weight (40+30+30)
    const threeTaskClass = "VT-C4K-TP3TASK";
    const tasks3 = [
      { slotIndex: 1, taskId: 101, taskName: "Khởi tạo & ý tưởng", description: "", weightPercent: 40, deadline: "2026-11-10", assignedStudentIds: [501, 502] },
      { slotIndex: 2, taskId: 102, taskName: "Phát triển tính năng", description: "", weightPercent: 30, deadline: "2026-11-17", assignedStudentIds: [501, 502] },
      { slotIndex: 3, taskId: 103, taskName: "Hoàn thiện & Demo", description: "", weightPercent: 30, deadline: "2026-11-24", assignedStudentIds: [501, 502] },
      { slotIndex: 4, taskId: null, taskName: "", description: "", weightPercent: 0, deadline: "", assignedStudentIds: [] },
      { slotIndex: 5, taskId: null, taskName: "", description: "", weightPercent: 0, deadline: "", assignedStudentIds: [] },
    ];
    teachingProjectRepo.saveDraft({
      classId: threeTaskClass,
      projectName: "SPCK 3 Task",
      startDate: "2026-11-01",
      endDate: "2026-11-24",
      tasks: tasks3,
      students: [
        { id: 501, studentName: "Nguyễn A", classCode: threeTaskClass, status: "Active" },
        { id: 502, studentName: "Trần B", classCode: threeTaskClass, status: "Active" },
      ],
      progress: {
        "101_501": 100,
        "101_502": 100,
        "102_501": 100,
        "102_502": 100,
        "103_501": 100,
        "103_502": 100,
      },
    });
    const rec3 = teachingProjectRepo.findOne(threeTaskClass)!;
    assert.equal(
      hasClassUpdatedTeachingProgressForSession({
        sessionNumber: 14,
        tasksJson: rec3.tasksJson,
        progressJson: rec3.progressJson,
        studentsJson: rec3.studentsJson,
      }),
      true,
      "3-task 100%-weight (40+30+30) project with all 3 tasks >0% must pass Session 14 check"
    );
    assert.equal(
      hasClassUpdatedTeachingProgressForSession({
        sessionNumber: 14,
        tasksJson: rec3.tasksJson,
        progressJson: JSON.stringify({ "101_501": 100, "102_501": 100, "103_501": 0 }),
        studentsJson: rec3.studentsJson,
      }),
      false,
      "3-task 100%-weight project with task #3 still 0% must NOT pass Session 14 check"
    );
  }
  console.log("✅ [SUB-03] PASSED!");

  // =========================================================================
  // [SUB-04] Batch guards & API contracts
  // =========================================================================
  console.log("\n[SUB-04] Testing batch guards & API contracts...");
  {
    const subFile = path.join(tmpConfigDir, "substitute_classes.json");
    if (fs.existsSync(subFile)) fs.unlinkSync(subFile);

    setManualSubstituteClass({
      classCode: "VT-C4K-PTI11",
      isSubstitute: true,
      mainTeacherName: "Nguyễn Văn Mơ",
      substituteSessions: [14],
    });
    saveRunningClasses([
      {
        classCode: "VT-C4K-GI34",
        courseName: "GI34 — Game Intensive",
        status: "Running",
        startDate: formatDateIsoOffset(-80),
        endDate: formatDateIsoOffset(10),
      },
      {
        classCode: "VT-C4K-PTI11",
        courseName: "PTI11 — Python Intensive",
        status: "Finished",
        startDate: formatDateIsoOffset(-98),
        endDate: formatDateIsoOffset(-1),
      },
    ]);

    // 1) report-card-batch-sync skips substitute classes automatically
    const discoveredRes = await discoverRunningClassesForBatchSync({
      refreshFromLms: false,
      allowSyntheticForTest: false,
    });
    assert.equal(discoveredRes.success, true);
    const discoveredCodes = discoveredRes.classes.map((c) => c.classCode);
    assert.ok(
      discoveredCodes.includes("VT-C4K-GI34"),
      "Normal class must be discovered for batch report-card sync"
    );
    assert.equal(
      discoveredCodes.includes("VT-C4K-PTI11"),
      false,
      "Substitute class VT-C4K-PTI11 must be skipped by discoverRunningClassesForBatchSync"
    );

    const singleSkip = await syncSingleClassReportCardFlow("VT-C4K-PTI11");
    assert.equal(singleSkip.success, true);
    assert.equal(singleSkip.outcome, "SKIPPED_UNCHANGED", "syncSingleClassReportCardFlow must skip substitute class");

    const batchSkip = await runBatchReportCardSync({ classCodes: ["VT-C4K-PTI11"] });
    assert.equal(batchSkip.totalClasses, 0, "runBatchReportCardSync must skip substitute class even when passed explicitly");

    // 2) /api/teaching-projects/progress:
    //    (a) Bug A3: rejects substitute class with HTTP 403 BEFORE mutating Teaching
    //    (b) Bug A5: 3-task 100%-weight project scales proportionally (S11=1/3, S12=2/3, S13=2/3, S14=3/3 — NOT 3/3 at S12!)
    const origUpdateTaskProgress = TeachingProjectService.updateTaskProgressOnTeaching;
    const capturedUpdates: any[] = [];
    try {
      (TeachingProjectService as any).updateTaskProgressOnTeaching = async (
        code: string,
        updates: any[]
      ) => {
        capturedUpdates.push({ code, updates });
        return { success: true, updatedCount: updates.length, progress: {} };
      };

      // (a) Substitute class guard (milestoneTaskCount & direct updates MUST both fail closed with 403)
      for (const payload of [
        { classCode: "VT-C4K-PTI11", milestoneTaskCount: 5 },
        {
          classCode: "VT-C4K-PTI11",
          updates: [{ taskId: 101, studentId: 501, progressPercent: 100 }],
        },
      ]) {
        const resSubBlock = await teachingProgressPOST(
          makeNextLocalReq("/api/teaching-projects/progress", {
            method: "POST",
            body: JSON.stringify(payload),
          })
        );
        const jsonSubBlock = await resSubBlock.json();
        assert.equal(
          resSubBlock.status,
          403,
          `[A3] Substitute class must be blocked with HTTP 403, got ${resSubBlock.status}: ${JSON.stringify(jsonSubBlock)}`
        );
        assert.equal(jsonSubBlock.success, false);
        assert.match(String(jsonSubBlock.error || ""), /Lớp dạy thay.*MindX LMS/i);
        assert.equal(
          capturedUpdates.length,
          0,
          "[A3] TeachingProjectService.updateTaskProgressOnTeaching must NOT be called for substitute class"
        );
      }

      // (b) Proportional scaling on 3-task 100%-weight project (40 + 30 + 30)
      // Reset stored progress to {} so allowDecrease=false reflects each milestone cleanly
      const rec3ForScale = teachingProjectRepo.findOne("VT-C4K-TP3TASK")!;
      teachingProjectRepo.saveDraft({
        classId: "VT-C4K-TP3TASK",
        projectName: rec3ForScale.projectName,
        startDate: rec3ForScale.startDate,
        endDate: rec3ForScale.endDate,
        tasks: JSON.parse(rec3ForScale.tasksJson),
        students: JSON.parse(rec3ForScale.studentsJson),
        progress: {},
      });

      const scaleCases: Array<{
        label: string;
        sessionNumber: number;
        milestoneTaskCount: number;
        expectedTaskIds: number[];
        expectedEffectiveCount: number;
        passesSessions: number[];
        failsSessions: number[];
      }> = [
        {
          label: "S11 (1/3)",
          sessionNumber: 11,
          milestoneTaskCount: 1,
          expectedTaskIds: [101],
          expectedEffectiveCount: 1,
          passesSessions: [11],
          failsSessions: [12, 13, 14],
        },
        {
          label: "S12 (2/3 — NOT 3/3!)",
          sessionNumber: 12,
          milestoneTaskCount: 3,
          expectedTaskIds: [101, 102],
          expectedEffectiveCount: 2,
          passesSessions: [11, 12, 13],
          failsSessions: [14],
        },
        {
          label: "S13 (2/3 — NOT 3/3!)",
          sessionNumber: 13,
          milestoneTaskCount: 4,
          expectedTaskIds: [101, 102],
          expectedEffectiveCount: 2,
          passesSessions: [11, 12, 13],
          failsSessions: [14],
        },
        {
          label: "S14 (3/3 — 100%)",
          sessionNumber: 14,
          milestoneTaskCount: 5,
          expectedTaskIds: [101, 102, 103],
          expectedEffectiveCount: 3,
          passesSessions: [11, 12, 13, 14],
          failsSessions: [],
        },
      ];

      for (const sc of scaleCases) {
        capturedUpdates.length = 0;
        const resScale = await teachingProgressPOST(
          makeNextLocalReq("/api/teaching-projects/progress", {
            method: "POST",
            body: JSON.stringify({
              classCode: "VT-C4K-TP3TASK",
              milestoneTaskCount: sc.milestoneTaskCount,
            }),
          })
        );
        const jsonScale = await resScale.json();
        assert.equal(
          resScale.status,
          200,
          `[A5] ${sc.label}: Expected HTTP 200, got ${resScale.status}: ${JSON.stringify(jsonScale)}`
        );
        assert.equal(jsonScale.success, true);
        assert.equal(
          jsonScale.effectiveMilestoneCount,
          sc.expectedEffectiveCount,
          `[A5] ${sc.label}: effectiveMilestoneCount mismatch`
        );
        assert.equal(jsonScale.totalTaskCount, 3, `[A5] ${sc.label}: totalTaskCount must be 3`);
        assert.equal(capturedUpdates.length, 1);
        const updatedTaskIds = Array.from(
          new Set(capturedUpdates[0].updates.map((u: any) => u.taskId))
        ).sort();
        assert.deepEqual(
          updatedTaskIds,
          sc.expectedTaskIds,
          `[A5] ${sc.label}: updated taskIds must be ${JSON.stringify(sc.expectedTaskIds)}, got ${JSON.stringify(updatedTaskIds)}`
        );
        assert.equal(
          capturedUpdates[0].updates.length,
          sc.expectedTaskIds.length * 2,
          `[A5] ${sc.label}: expected ${sc.expectedTaskIds.length} tasks × 2 students updates`
        );

        // Cross-check exact alignment with today-tasks.ts hasClassUpdatedTeachingProgressForSession
        const simProgress: Record<string, number> = {};
        for (const u of capturedUpdates[0].updates) {
          simProgress[`${u.taskId}_${u.studentId}`] = u.progressPercent;
        }
        for (const passSess of sc.passesSessions) {
          assert.equal(
            hasClassUpdatedTeachingProgressForSession({
              sessionNumber: passSess,
              tasksJson: rec3ForScale.tasksJson,
              progressJson: JSON.stringify(simProgress),
              studentsJson: rec3ForScale.studentsJson,
            }),
            true,
            `[A5] ${sc.label}: today-tasks check must PASS for session ${passSess}`
          );
        }
        for (const failSess of sc.failsSessions) {
          assert.equal(
            hasClassUpdatedTeachingProgressForSession({
              sessionNumber: failSess,
              tasksJson: rec3ForScale.tasksJson,
              progressJson: JSON.stringify(simProgress),
              studentsJson: rec3ForScale.studentsJson,
            }),
            false,
            `[A5] ${sc.label}: today-tasks check must remain FALSE for session ${failSess}`
          );
        }
      }

      // Reset to 0% on 3-task project (milestoneTaskCount: 0, resetOthers: true, allowDecrease: true)
      capturedUpdates.length = 0;
      const resReset0 = await teachingProgressPOST(
        makeNextLocalReq("/api/teaching-projects/progress", {
          method: "POST",
          body: JSON.stringify({
            classCode: "VT-C4K-TP3TASK",
            milestoneTaskCount: 0,
            resetOthers: true,
            allowDecrease: true,
          }),
        })
      );
      const jsonReset0 = await resReset0.json();
      assert.equal(resReset0.status, 200);
      assert.equal(jsonReset0.effectiveMilestoneCount, 0);
      assert.equal(jsonReset0.totalTaskCount, 3);
      assert.equal(
        capturedUpdates[0].updates.every((u: any) => u.progressPercent === 0),
        true,
        "[A5] milestoneTaskCount=0 reset must set all 3 tasks to 0%"
      );

      // Broken partial-weight project (weight 40% < 99, slot #3 missing taskId) must STILL return 400
      const partialClass = "VT-C4K-TPPART";
      teachingProjectRepo.saveDraft({
        classId: partialClass,
        projectName: "Partial",
        startDate: "2026-11-01",
        endDate: "2026-11-24",
        tasks: [
          { slotIndex: 1, taskId: 201, taskName: "T1", description: "", weightPercent: 20, deadline: "2026-11-10", assignedStudentIds: [601] },
          { slotIndex: 2, taskId: 202, taskName: "T2", description: "", weightPercent: 20, deadline: "2026-11-17", assignedStudentIds: [601] },
          { slotIndex: 3, taskId: null, taskName: "T3", description: "", weightPercent: 20, deadline: "2026-11-24", assignedStudentIds: [601] },
          { slotIndex: 4, taskId: null, taskName: "T4", description: "", weightPercent: 20, deadline: "2026-11-24", assignedStudentIds: [601] },
          { slotIndex: 5, taskId: null, taskName: "T5", description: "", weightPercent: 20, deadline: "2026-11-24", assignedStudentIds: [601] },
        ],
        students: [{ id: 601, studentName: "HV 1", classCode: partialClass, status: "Active" }],
        progress: {},
      });
      const resPartial = await teachingProgressPOST(
        makeNextLocalReq("/api/teaching-projects/progress", {
          method: "POST",
          body: JSON.stringify({ classCode: partialClass, milestoneTaskCount: 5 }),
        })
      );
      assert.equal(resPartial.status, 400, "Partial-weight (<99%) project with missing taskId must still return HTTP 400");
    } finally {
      (TeachingProjectService as any).updateTaskProgressOnTeaching = origUpdateTaskProgress;
    }

    // 3) /api/classes/substitute security, validation & actions
    const evilReq = new Request("http://evil.example.com/api/classes/substitute", {
      headers: { host: "evil.example.com", origin: "http://evil.example.com" },
    });
    const evilRes = await substituteGET(evilReq);
    assert.equal(evilRes.status, 403, "Non-local request to /api/classes/substitute must be rejected with 403");

    const invalidCodeRes = await substitutePOST(
      makeLocalReq("/api/classes/substitute", {
        method: "POST",
        body: JSON.stringify({ action: "set_substitute", classCode: "../etc/passwd", isSubstitute: true }),
      })
    );
    assert.equal(invalidCodeRes.status, 400, "Invalid classCode must return HTTP 400");

    const getSubRes = await substituteGET(makeLocalReq("/api/classes/substitute"));
    assert.equal(getSubRes.status, 200);
    const getSubJson = await getSubRes.json();
    assert.equal(getSubJson.success, true);
    assert.equal(getSubJson.substitutes["VT-C4K-PTI11"]?.isSubstitute, true);

    const setRes = await substitutePOST(
      makeLocalReq("/api/classes/substitute", {
        method: "POST",
        body: JSON.stringify({
          action: "set_substitute",
          classCode: "VT-C4K-PTI11",
          isSubstitute: true,
          substituteSessions: [14],
          mainTeacherName: "Nguyễn Văn Mơ",
        }),
      })
    );
    assert.equal(setRes.status, 200);
    const setJson = await setRes.json();
    assert.equal(setJson.success, true);
    assert.equal(setJson.entry.source, "MANUAL");
    assert.ok(Array.isArray(setJson.cards));
    assert.ok(Array.isArray(setJson.dismissed));

    const dismRes = await substitutePOST(
      makeLocalReq("/api/classes/substitute", {
        method: "POST",
        body: JSON.stringify({ action: "dismiss", classCode: "VT-C4K-PTI11", dismissed: true }),
      })
    );
    const dismJson = await dismRes.json();
    assert.equal(dismRes.status, 200);
    assert.equal(dismJson.entry.dismissed, true);
    assert.equal(dismJson.cards.some((c: any) => c.classId === "VT-C4K-PTI11"), false);
    assert.equal(dismJson.dismissed.some((d: any) => d.classCode === "VT-C4K-PTI11"), true);

    // Verify GET /api/dashboard/scan-weekly-tasks also returns dismissedSubstitutes
    const weeklyRes = await weeklyScanGET(makeLocalReq("/api/dashboard/scan-weekly-tasks"));
    const weeklyJson = await weeklyRes.json();
    assert.equal(weeklyRes.status, 200);
    assert.equal(weeklyJson.dismissedSubstitutes.some((d: any) => d.classCode === "VT-C4K-PTI11"), true);

    // Restore PTI11
    const restoreRes = await substitutePOST(
      makeLocalReq("/api/classes/substitute", {
        method: "POST",
        body: JSON.stringify({ action: "dismiss", classCode: "VT-C4K-PTI11", dismissed: false }),
      })
    );
    const restoreJson = await restoreRes.json();
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreJson.entry.dismissed, false);

    // 4) /api/spck/list?classId=VT-C4K-PTI11&sessionNumber=14 (EVEN WHEN UNSYNCED!)
    const spckRes = await spckListGET(
      makeLocalReq("/api/spck/list?classId=VT-C4K-PTI11&sessionNumber=14")
    );
    assert.equal(spckRes.status, 200);
    const spckJson = await spckRes.json();
    assert.equal(spckJson.success, true);
    assert.equal(
      spckJson.selectedClassId,
      "VT-C4K-PTI11",
      "SPCK list must NEVER fall back to GI34 when VT-C4K-PTI11 is requested"
    );
    assert.equal(spckJson.selectedSessionNumber, 14);
    assert.equal(
      spckJson.classes.some((c: any) => c.classId === "VT-C4K-PTI11"),
      true,
      "VT-C4K-PTI11 must be present in returned classes dropdown"
    );
    assert.equal(spckJson.selectedClassMeta?.isSubstitute, true);
    assert.equal(spckJson.selectedClassMeta?.substituteMainTeacher, "Nguyễn Văn Mơ");
    assert.equal(spckJson.selectedClassMeta?.needsSync, true);

    // 5) inspectClassDemoDayState on unsynced VT-C4K-PTI11 does NOT throw 404
    const demoState = await inspectClassDemoDayState("VT-C4K-PTI11");
    assert.equal(demoState.classId, "VT-C4K-PTI11");
    assert.equal(demoState.needsSync, true);
    assert.equal(demoState.isSubstitute, true);
    assert.equal(demoState.substituteMainTeacher, "Nguyễn Văn Mơ");

    // 6) ensure_synced fast-path when class already has sessions & students in SQLite
    studentRepo.upsert({
      studentId: "STU_PTI11_01",
      classId: "VT-C4K-PTI11",
      fullName: "Nguyễn Hải Đăng",
      isActive: 1,
    });
    classSessionRepo.upsert({
      classId: "VT-C4K-PTI11",
      className: "VT-C4K-PTI11",
      sessionId: "VT-C4K-PTI11_SESS_14",
      sessionNumber: 14,
      topic: "Buổi 14: Demo Day & Bảo vệ Sản phẩm cuối khóa",
      date: formatDateDmyOffset(-1),
    });
    const ensureRes = await substitutePOST(
      makeLocalReq("/api/classes/substitute", {
        method: "POST",
        body: JSON.stringify({ action: "ensure_synced", classCode: "VT-C4K-PTI11" }),
      })
    );
    const ensureJson = await ensureRes.json();
    assert.equal(ensureRes.status, 200);
    assert.equal(ensureJson.success, true);
    assert.equal(ensureJson.alreadySynced, true);
    assert.equal(ensureJson.sessionsCount, 1);
    assert.equal(ensureJson.studentsCount, 1);
    assert.equal(ensureJson.substituteMeta?.isSubstitute, true);
  }
  console.log("✅ [SUB-04] PASSED!");

  // =========================================================================
  // [SUB-05] Live Chromium UI Verification (Light & Dark, 1280×800, 0 errors)
  // =========================================================================
  console.log("\n[SUB-05] Starting isolated Next.js dev server (:3095) & live Chromium UI verification...");
  {
    // Seed clean realistic workspace state for UI tests:
    // - VT-C4K-GI34 (Normal Running class at Session 13, synced)
    // - VT-C4K-PTI11 (Substitute Finished class at Session 14, synced, mainTeacher: Nguyễn Văn Mơ)
    // - VT-C4K-PTI99 (Unsynced Substitute class for anti-loop auto-sync error test)
    const db = getDb();
    db.prepare("DELETE FROM session_feedbacks").run();
    db.prepare("DELETE FROM spck_session_submissions").run();
    db.prepare("DELETE FROM spck_uploads").run();
    db.prepare("DELETE FROM spck_session14_evaluations").run();
    db.prepare("DELETE FROM classes_sessions").run();
    db.prepare("DELETE FROM students").run();

    const subFile = path.join(tmpConfigDir, "substitute_classes.json");
    if (fs.existsSync(subFile)) fs.unlinkSync(subFile);

    setManualSubstituteClass({
      classCode: "VT-C4K-PTI11",
      isSubstitute: true,
      mainTeacherName: "Nguyễn Văn Mơ",
      substituteSessions: [14],
      dismissed: false,
    });
    setManualSubstituteClass({
      classCode: "VT-C4K-PTI99",
      isSubstitute: true,
      mainTeacherName: "Lê Văn E",
      substituteSessions: [14],
      dismissed: true, // keep out of Dashboard screenshots, test directly via URL
    });
    setManualSubstituteClass({
      classCode: "VT-C4K-SUBDONE",
      isSubstitute: true,
      mainTeacherName: "Trần Thị F",
      substituteSessions: [14],
      dismissed: true, // keep out of Dashboard screenshots, test SubmitBar handoff directly via URL
    });

    saveRunningClasses([
      {
        classCode: "VT-C4K-GI34",
        courseName: "GI34 — Game Intensive",
        status: "Running",
        startDate: formatDateIsoOffset(-84),
        endDate: formatDateIsoOffset(7),
      },
      {
        classCode: "VT-C4K-GI12",
        courseName: "GI12 — Game Intensive",
        status: "Running",
        startDate: formatDateIsoOffset(-77),
        endDate: formatDateIsoOffset(14),
      },
      {
        classCode: "VT-C4K-PTI11",
        courseName: "PTI11 — Python Intensive",
        status: "Finished",
        startDate: formatDateIsoOffset(-98),
        endDate: formatDateIsoOffset(-1),
      },
      {
        classCode: "VT-C4K-PTI99",
        courseName: "PTI99 — Python Intensive",
        status: "Finished",
        startDate: formatDateIsoOffset(-98),
        endDate: formatDateIsoOffset(-1),
      },
      {
        classCode: "VT-C4K-SUBDONE",
        courseName: "PTI12 — Python Intensive",
        status: "Finished",
        startDate: formatDateIsoOffset(-98),
        endDate: formatDateIsoOffset(-1),
      },
    ]);

    for (const [idx, name] of ["Nguyễn Hải Đăng", "Trần Gia Huy", "Lê Bảo Ngọc"].entries()) {
      studentRepo.upsert({
        studentId: `STU_PTI11_0${idx + 1}`,
        classId: "VT-C4K-PTI11",
        fullName: name,
        isActive: 1,
      });
    }
    for (let s = 1; s <= 14; s++) {
      classSessionRepo.upsert({
        classId: "VT-C4K-PTI11",
        className: "VT-C4K-PTI11",
        sessionId: `VT-C4K-PTI11_SESS_${String(s).padStart(2, "0")}`,
        sessionNumber: s,
        topic: s === 14 ? "Buổi 14: Demo Day & Bảo vệ Sản phẩm" : `Buổi ${s}: Lập trình Python`,
        date: formatDateDmyOffset(-(14 - s) * 7 - 1),
      });
    }

    for (const [idx, name] of ["Phạm Minh Quân", "Vũ Thảo Vy"].entries()) {
      studentRepo.upsert({
        studentId: `STU_GI34_0${idx + 1}`,
        classId: "VT-C4K-GI34",
        fullName: name,
        isActive: 1,
      });
    }
    for (let s = 1; s <= 14; s++) {
      classSessionRepo.upsert({
        classId: "VT-C4K-GI34",
        className: "VT-C4K-GI34",
        sessionId: `VT-C4K-GI34_SESS_${String(s).padStart(2, "0")}`,
        sessionNumber: s,
        topic: `Buổi ${s}: Lập trình Game`,
        date: formatDateDmyOffset(-(13 - s) * 7),
      });
    }

    // Bug A4 fixture: VT-C4K-GI12 currently at Session 12 (today = S12, S13/S14 in future)
    const gi12StuFolder = path.join(tmpRoot, "VT-C4K-GI12", "Nguyen Gia Minh");
    fs.mkdirSync(gi12StuFolder, { recursive: true });
    fs.writeFileSync(path.join(gi12StuFolder, "main.py"), "print('gi12')\n", "utf8");
    studentRepo.upsert({
      studentId: "STU_GI12_01",
      classId: "VT-C4K-GI12",
      fullName: "Nguyễn Gia Minh",
      isActive: 1,
    });
    for (let s = 1; s <= 14; s++) {
      classSessionRepo.upsert({
        classId: "VT-C4K-GI12",
        className: "VT-C4K-GI12",
        sessionId: `VT-C4K-GI12_SESS_${String(s).padStart(2, "0")}`,
        sessionNumber: s,
        topic: `Buổi ${s}: Lập trình Game S12`,
        date: formatDateDmyOffset(-(12 - s) * 7),
      });
    }
    spckUploadRepo.upsert({
      classId: "VT-C4K-GI12",
      studentId: "STU_GI12_01",
      localFolderPath: gi12StuFolder,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Game Đua Xe - Nguyễn Gia Minh",
      teacherComment: "Nhận xét đúng Buổi 12 của GI12.",
      status: "WAITING_APPROVAL",
    });
    spckSessionRepo.getOrInitSessionDraft("VT-C4K-GI12", "STU_GI12_01", 12, "Nguyễn Gia Minh");

    // Bug A3 fixture: VT-C4K-SUBDONE substitute class with all students VERIFIED on LMS for Session 14 (SPCK + Eval)
    const subDoneStuFolder = path.join(tmpRoot, "VT-C4K-SUBDONE", "Hoang Minh Chau");
    fs.mkdirSync(subDoneStuFolder, { recursive: true });
    fs.writeFileSync(path.join(subDoneStuFolder, "app.py"), "print('subdone')\n", "utf8");
    studentRepo.upsert({
      studentId: "STU_SUBDONE_01",
      classId: "VT-C4K-SUBDONE",
      fullName: "Hoàng Minh Châu",
      isActive: 1,
    });
    for (let s = 1; s <= 14; s++) {
      classSessionRepo.upsert({
        classId: "VT-C4K-SUBDONE",
        className: "VT-C4K-SUBDONE",
        sessionId: `VT-C4K-SUBDONE_SESS_${String(s).padStart(2, "0")}`,
        sessionNumber: s,
        topic: s === 14 ? "Buổi 14: Demo Day" : `Buổi ${s}: Python`,
        date: formatDateDmyOffset(-(14 - s) * 7 - 1),
      });
    }
    spckUploadRepo.upsert({
      classId: "VT-C4K-SUBDONE",
      studentId: "STU_SUBDONE_01",
      localFolderPath: subDoneStuFolder,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Ứng Dụng Quản Lý Chi Tiêu - Hoàng Minh Châu",
      teacherComment: "Sản phẩm hoàn thiện tốt, giao diện rõ ràng.",
      status: "VERIFIED",
    });
    const subDoneUpload = spckUploadRepo.findOne("VT-C4K-SUBDONE", "STU_SUBDONE_01")!;
    spckSessionRepo.markSessionVerifiedFromUpload(
      "VT-C4K-SUBDONE",
      "STU_SUBDONE_01",
      14,
      subDoneUpload,
      new Date().toISOString(),
      "lms_work_subdone_01"
    );
    session14EvalRepo.saveDraft({
      classId: "VT-C4K-SUBDONE",
      studentId: "STU_SUBDONE_01",
      demoScores: {
        algorithm: 1.4,
        creativity: 0.9,
        communication: 0.45,
        problemSolving: 0.9,
        computerSkills: 0.95,
      },
      competencyScores: {
        knowledgeInClass: 4,
        knowledgeSelfStudy: 4,
        skillCommunication: 4,
        skillComputerUse: 4,
        skillProblemSolving: 4,
        skillCreativity: 4,
        skillComputational: 4,
        attitudeHomework: 4,
        attitudeInClass: 4,
      },
      learnedFromMindx: "Con đã hoàn thành tốt khóa học Python.",
      suggestionsFromMindx: "Tiếp tục rèn luyện thêm kỹ năng trình bày.",
      futureDirection: "Định hướng lên khóa tiếp theo.",
      awardRanking: "Giải Nhất",
    });
    db.prepare(
      `UPDATE spck_session14_evaluations
       SET status = 'VERIFIED', verifiedAt = datetime('now', 'localtime')
       WHERE classId = ? AND studentId = ?`
    ).run("VT-C4K-SUBDONE", "STU_SUBDONE_01");

    // Keep session14 eval draft empty for PTI11 so PTI11 shows clearly in "Cần xử lý" with 2 LMS pills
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
        ["./node_modules/next/dist/bin/next", "dev", "-H", "127.0.0.1", "-p", String(testPort)],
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
            MINDX_ROLE_STATE_DIR: tmpRoleStateDir,
            LMS_USERNAME: process.env.LMS_USERNAME ?? "",
            TEACHING_USERNAME: process.env.TEACHING_USERNAME ?? "",
            MINDX_USERNAME: process.env.MINDX_USERNAME ?? "",
            NEXT_TELEMETRY_DISABLED: "1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      nextServer.stdout?.on("data", (d) => serverLogs.push(String(d)));
      nextServer.stderr?.on("data", (d) => serverLogs.push(String(d)));

      await waitForHttpReady(`${baseUrl}/`, 90000);

      browser = await chromium.launch({ headless: true });
      const screenshotDir = process.env.MINDX_V393_SCREENSHOT_DIR || "";
      if (screenshotDir) {
        fs.mkdirSync(screenshotDir, { recursive: true });
      }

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
          const contrastRatio = (a: { r: number; g: number; b: number }, b: { r: number; g: number; b: number }) => {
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
            // Adversarial pre-seed: last class was GI34; opening PTI11 URL must NEVER jump back to GI34!
            if (!localStorage.getItem("mindx_last_class_code")) {
              localStorage.setItem("mindx_last_class_code", "VT-C4K-GI34");
            }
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

        // 1) Dashboard `/`
        await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded", timeout: 45000 });
        await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await page.waitForSelector('[data-testid="substitute-badge-VT-C4K-PTI11"]', { timeout: 20000 });
        await page.waitForTimeout(400);

        const dashOverflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth
        );
        assert.ok(dashOverflow <= 1, `[${theme}] Dashboard horizontal overflow: ${dashOverflow}px`);

        const badgeText = await page.locator('[data-testid="substitute-badge-VT-C4K-PTI11"]').textContent();
        assert.ok(badgeText?.includes("Dạy thay"), `[${theme}] Badge must display '🔁 Dạy thay'`);

        // Verify PTI11 row has ONLY 2 LMS pills (Nộp SPCK, Đánh giá) and NO Phiếu điểm / Tiến độ
        const ptiRowInfo = await page.evaluate(() => {
          const badge = document.querySelector('[data-testid="substitute-badge-VT-C4K-PTI11"]');
          const cardRow = badge?.closest("div.flex.flex-col") || badge?.parentElement?.parentElement?.parentElement?.parentElement;
          const text = cardRow?.textContent || "";
          return { text };
        });
        assert.ok(ptiRowInfo.text.includes("Nộp SPCK"), `[${theme}] PTI11 row must include 'Nộp SPCK'`);
        assert.ok(ptiRowInfo.text.includes("Đánh giá"), `[${theme}] PTI11 row must include 'Đánh giá'`);
        assert.equal(
          ptiRowInfo.text.includes("Phiếu điểm"),
          false,
          `[${theme}] Substitute PTI11 row must NOT show 'Phiếu điểm'`
        );
        assert.equal(
          ptiRowInfo.text.includes("Tiến độ 100%"),
          false,
          `[${theme}] Substitute PTI11 row must NOT show 'Tiến độ 100%'`
        );

        // Contrast check on badge in both Light & Dark mode
        const badgeContrast = await measureContrastOnSelector(
          page,
          '[data-testid="substitute-badge-VT-C4K-PTI11"]'
        );
        assert.ok(
          badgeContrast.found && badgeContrast.ratio >= 4.5,
          `[${theme}] substitute-badge contrast must be >= 4.5, got ${badgeContrast.ratio} (fg=${badgeContrast.fg}, bg=${badgeContrast.bg})`
        );

        // Screenshot #1 (Light mode Dashboard)
        if (theme === "light" && screenshotDir) {
          await page.screenshot({
            path: path.join(screenshotDir, "v393-dashboard-substitute.png"),
            fullPage: false,
          });
        }

        // Click `✓ Bàn giao` -> moves to collapsible `🔁 Lớp dạy thay đã bàn giao (2)` (PTI11 + PTI99) -> Khôi phục restores PTI11!
        await page.locator('[data-testid="dismiss-sub-VT-C4K-PTI11"]').click();
        await page.waitForSelector('[data-testid="dismissed-substitutes-details"]', { timeout: 15000 });
        await page.waitForFunction(
          () => !document.querySelector('[data-testid="substitute-badge-VT-C4K-PTI11"]'),
          { timeout: 15000 }
        );
        await page.locator('[data-testid="dismissed-substitutes-details"] summary').click();
        await page.waitForSelector('[data-testid="restore-sub-VT-C4K-PTI11"]', { timeout: 10000 });
        await page.locator('[data-testid="restore-sub-VT-C4K-PTI11"]').click();
        await page.waitForSelector('[data-testid="substitute-badge-VT-C4K-PTI11"]', { timeout: 15000 });
        console.log(`  ✓ [${theme.toUpperCase()}] Dashboard / badge (CR=${badgeContrast.ratio}), 2 LMS pills & Bàn giao/Khôi phục PASS`);

        // 2) `/final-project?classId=VT-C4K-PTI11&sessionNumber=14`
        await page.goto(`${baseUrl}/final-project?classId=VT-C4K-PTI11&sessionNumber=14`, {
          waitUntil: "domcontentloaded",
          timeout: 45000,
        });
        await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await page.waitForSelector('[data-testid="spck-substitute-banner"]', { timeout: 25000 });
        await page.waitForSelector('[data-testid="spck-step3-lms-only-badge"]', { timeout: 15000 });
        await page.waitForTimeout(500);

        const fpOverflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth
        );
        assert.ok(fpOverflow <= 1, `[${theme}] /final-project horizontal overflow: ${fpOverflow}px`);

        // Must stay locked on VT-C4K-PTI11 (NEVER jump to GI34!)
        const selectedClassVal = await page.evaluate(() => {
          const sel = document.querySelector("select") as HTMLSelectElement | null;
          return sel?.value || "";
        });
        assert.equal(
          selectedClassVal,
          "VT-C4K-PTI11",
          `[${theme}] /final-project must stay locked on VT-C4K-PTI11, got '${selectedClassVal}'`
        );

        const bannerText = await page.locator('[data-testid="spck-substitute-banner"]').textContent();
        assert.ok(bannerText?.includes("Dạy thay"), `[${theme}] Banner must mention Dạy thay`);
        assert.ok(bannerText?.includes("Nguyễn Văn Mơ"), `[${theme}] Banner must mention main teacher`);
        assert.ok(bannerText?.includes("Chỉ làm trên LMS"), `[${theme}] Banner must mention Chỉ làm trên LMS`);

        const step3Title = await page
          .locator('[data-testid="spck-main-step3-submit"]')
          .getAttribute("title");
        assert.equal(
          step3Title,
          "Đẩy LMS B14 (Chế độ Dạy thay)",
          `[${theme}] Step 3 tooltip must show LMS-only substitute mode, got '${step3Title}'`
        );
        assert.equal(
          await page.locator('[data-testid="spck-submitbar-step3-submit"]').count(),
          0,
          `[${theme}] [A3] Duplicate bottom spck-submitbar-step3-submit must be removed`
        );
        const lmsOnlyBadgeText = await page
          .locator('[data-testid="spck-step3-lms-only-badge"]')
          .textContent();
        assert.ok(
          lmsOnlyBadgeText?.includes("Chỉ LMS"),
          `[${theme}] Step 3 badge must display 'Chỉ LMS'`
        );

        const fpBannerContrast = await measureContrastOnSelector(
          page,
          '[data-testid="spck-substitute-banner"] span'
        );
        assert.ok(
          fpBannerContrast.found && fpBannerContrast.ratio >= 4.5,
          `[${theme}] spck-substitute-banner contrast must be >= 4.5, got ${fpBannerContrast.ratio}`
        );

        // Screenshot #2 (Light mode /final-project)
        if (theme === "light" && screenshotDir) {
          await page.screenshot({
            path: path.join(screenshotDir, "v393-final-project-substitute.png"),
            fullPage: false,
          });
        }

        // Toggle substitute mode off & back on
        if (theme === "light") {
          await page.locator('[data-testid="spck-toggle-substitute-btn"]').click();
          await page.waitForFunction(
            () => !document.querySelector('[data-testid="spck-substitute-banner"]'),
            { timeout: 15000 }
          );
          await page.locator('[data-testid="spck-toggle-substitute-btn"]').click();
          await page.waitForSelector('[data-testid="spck-substitute-banner"]', { timeout: 15000 });
        }
        console.log(`  ✓ [${theme.toUpperCase()}] /final-project locked on VT-C4K-PTI11 (CR=${fpBannerContrast.ratio}) & LMS-only Step 3 PASS`);

        // 2b) Bug A4 regression: from /final-project?classId=VT-C4K-PTI11&sessionNumber=14,
        // switching to VT-C4K-GI12 (currently at S12) via ClassPicker MUST resolve S12 cleanly and clear stale URL query!
        if (theme === "light") {
          const selectLoc = page.locator("select").first();
          await selectLoc.selectOption("VT-C4K-GI12");
          await page.waitForFunction(
            () => {
              const h2 = document.querySelector(".spck-clean-sticky-submit h2");
              return Boolean(h2 && h2.textContent?.includes("Buổi 12"));
            },
            { timeout: 20000 }
          );
          const switchedSearch = await page.evaluate(() => window.location.search);
          assert.equal(
            switchedSearch.includes("VT-C4K-PTI11") || switchedSearch.includes("sessionNumber=14"),
            false,
            `[A4] window.location.search must clear stale PTI11/S14 query after class switch, got '${switchedSearch}'`
          );
          const gi12PageText = await page.evaluate(() => document.body.innerText);
          assert.ok(
            gi12PageText.includes("Game Đua Xe - Nguyễn Gia Minh"),
            "[A4] Switched class VT-C4K-GI12 must render its S12 student project record cleanly"
          );
          // Reload must stay on VT-C4K-GI12 at Session 12 (never jump back to stale PTI11/S14)
          await page.reload({ waitUntil: "domcontentloaded", timeout: 45000 });
          await page.waitForFunction(
            () => {
              const sel = document.querySelector("select") as HTMLSelectElement | null;
              const h2 = document.querySelector(".spck-clean-sticky-submit h2");
              return sel?.value === "VT-C4K-GI12" && Boolean(h2 && h2.textContent?.includes("Buổi 12"));
            },
            { timeout: 20000 }
          );
          console.log("  ✓ [LIGHT] [A4] Cross-class switch (PTI11 S14 → GI12 S12) & reload isolation PASS");
        }

        // 2c) Bug A3 regression: VERIFIED substitute class VT-C4K-SUBDONE hides SubmitBar Teaching handoff strip
        //     and shows LMS-only completion badge + 2-step LMS grid ([1/2], [2/2]) without [3/4]/[4/4]
        await page.goto(`${baseUrl}/final-project?classId=VT-C4K-SUBDONE&sessionNumber=14`, {
          waitUntil: "domcontentloaded",
          timeout: 45000,
        });
        await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await page.waitForSelector('[data-testid="s6-substitute-lms-only-complete-banner"]', {
          timeout: 25000,
        });
        assert.equal(
          await page.locator('[data-testid="s6-post-spck-suggestion-banner"]').count(),
          0,
          `[${theme}] [A3] Substitute class must NEVER render Teaching handoff banner`
        );
        assert.equal(
          await page.locator('[data-testid="s6-push-teaching-progress-btn"]').count(),
          0,
          `[${theme}] [A3] Substitute class must NEVER render Teaching progress push button`
        );
        assert.equal(
          await page.locator('[data-testid="s6-open-report-card-link"]').count(),
          0,
          `[${theme}] [A3] Substitute class must NEVER render Teaching Report Card link`
        );
        const subCompleteText = await page
          .locator('[data-testid="s6-substitute-lms-only-complete-banner"]')
          .textContent();
        assert.ok(
          subCompleteText?.includes("Lớp Dạy Thay") && subCompleteText?.includes("MindX LMS"),
          `[${theme}] [A3] Substitute completion badge text mismatch: '${subCompleteText}'`
        );
        const subCompleteContrast = await measureContrastOnSelector(
          page,
          '[data-testid="s6-substitute-lms-only-complete-banner"]'
        );
        assert.ok(
          subCompleteContrast.found && subCompleteContrast.ratio >= 4.5,
          `[${theme}] [A3] s6-substitute-lms-only-complete-banner contrast must be >= 4.5, got ${subCompleteContrast.ratio}`
        );

        if (theme === "light") {
          // Verify Step 3 click on verified substitute S14 shows ONLY [1/2] & [2/2] (NO [3/4] / [4/4], 0 Teaching API calls)
          const forbiddenTeachingCalls: string[] = [];
          await page.route("**/api/teaching-projects/**", async (route) => {
            forbiddenTeachingCalls.push(route.request().url());
            await route.fulfill({
              status: 403,
              contentType: "application/json",
              body: JSON.stringify({ success: false, error: "Blocked in test" }),
            });
          });
          await page.route("**/api/report-card/**", async (route) => {
            forbiddenTeachingCalls.push(route.request().url());
            await route.fulfill({
              status: 403,
              contentType: "application/json",
              body: JSON.stringify({ success: false, error: "Blocked in test" }),
            });
          });
          await page.locator('[data-testid="spck-main-step3-submit"]').click();
          await page.waitForSelector('[data-testid="s14-combo-steps-grid"]', { timeout: 15000 });
          const gridText = await page.locator('[data-testid="s14-combo-steps-grid"]').textContent();
          assert.ok(
            gridText?.includes("[1/2]") && gridText?.includes("[2/2]"),
            `[A3] Substitute S14 step grid must display [1/2] and [2/2], got: ${gridText}`
          );
          assert.equal(
            Boolean(
              gridText?.includes("[3/4]") ||
                gridText?.includes("[4/4]") ||
                gridText?.includes("Tiến độ dự án Teaching") ||
                gridText?.includes("Phiếu điểm cuối khóa Teaching")
            ),
            false,
            `[A3] Substitute S14 step grid must NOT show Teaching steps [3/4] or [4/4], got: ${gridText}`
          );
          assert.deepEqual(
            forbiddenTeachingCalls,
            [],
            `[A3] Substitute S14 Step 3 must make 0 Teaching API calls, got: ${JSON.stringify(forbiddenTeachingCalls)}`
          );
          await page.unroute("**/api/teaching-projects/**");
          await page.unroute("**/api/report-card/**");

          // Verify toggling substitute mode OFF re-enables normal Teaching handoff strip, then toggle back ON hides it
          await page.locator('[data-testid="spck-toggle-substitute-btn"]').click();
          await page.waitForSelector('[data-testid="s6-post-spck-suggestion-banner"]', {
            timeout: 15000,
          });
          await page.locator('[data-testid="spck-toggle-substitute-btn"]').click();
          await page.waitForSelector('[data-testid="s6-substitute-lms-only-complete-banner"]', {
            timeout: 15000,
          });
          assert.equal(
            await page.locator('[data-testid="s6-post-spck-suggestion-banner"]').count(),
            0,
            "[A3] Re-enabling substitute mode must immediately hide Teaching handoff strip"
          );
        }
        console.log(`  ✓ [${theme.toUpperCase()}] [A3] SubmitBar LMS-only badge (CR=${subCompleteContrast.ratio}) & 2-step S14 grid PASS`);

        // 3) Smoke checks on /demo-day, /session-comments, /classroom-manager for substitute badge & 0 errors
        await page.goto(`${baseUrl}/demo-day?classId=VT-C4K-PTI11`, {
          waitUntil: "domcontentloaded",
          timeout: 45000,
        });
        await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await page.waitForSelector('[data-testid="dd-substitute-badge"]', { timeout: 20000 });

        await page.goto(`${baseUrl}/classroom-manager?classId=VT-C4K-PTI11&sessionNumber=14`, {
          waitUntil: "domcontentloaded",
          timeout: 45000,
        });
        await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await page.waitForSelector('[data-testid="cm-substitute-badge"]', { timeout: 20000 });

        await page.goto(`${baseUrl}/session-comments?classId=VT-C4K-PTI11`, {
          waitUntil: "domcontentloaded",
          timeout: 45000,
        });
        await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await page.waitForSelector('[data-testid="sc-substitute-badge"]', { timeout: 20000 });
        await page.waitForSelector('[data-testid="sc-toggle-substitute-btn"]', { timeout: 10000 });
        console.log(`  ✓ [${theme.toUpperCase()}] /demo-day, /classroom-manager, /session-comments badges PASS`);

        // 4) Anti-loop auto-sync error test (Light mode): opening unsynced VT-C4K-PTI99 when ensure_synced fails (502)
        // must call ensure_synced AT MOST ONCE and never infinite-loop!
        if (theme === "light") {
          let ensureSyncedCalls = 0;
          await page.route("**/api/classes/substitute", async (route) => {
            const postData = route.request().postData() || "";
            if (postData.includes("ensure_synced")) {
              ensureSyncedCalls += 1;
              await route.fulfill({
                status: 502,
                contentType: "application/json",
                body: JSON.stringify({
                  success: false,
                  synced: false,
                  classCode: "VT-C4K-PTI99",
                  error: "Simulated LMS offline error for loop guard test",
                }),
              });
              return;
            }
            await route.continue();
          });

          await page.goto(`${baseUrl}/final-project?classId=VT-C4K-PTI99&sessionNumber=14`, {
            waitUntil: "domcontentloaded",
            timeout: 45000,
          });
          await page.waitForSelector("text=Simulated LMS offline error for loop guard test", {
            timeout: 20000,
          });
          await page.waitForTimeout(1500);
          assert.equal(
            ensureSyncedCalls,
            1,
            `Auto-sync on /final-project must fire AT MOST ONCE on error (no infinite loop), got ${ensureSyncedCalls}`
          );
          await page.unroute("**/api/classes/substitute");
          console.log("  ✓ [LIGHT] Anti-loop auto-sync error guard (calls=1) PASS");

          // 5) [A5 / F01-F02] Live /teaching-projects UI check:
          //    - 3-task 100% project (40+30+30, padded to 5 slots with taskId: null) enables milestone buttons,
          //      hides warning badge, renders dynamic "cả 3 việc" label, renders 3 slider cards, and executes POST.
          //    - Incomplete <99% project (20+20, missing slots) remains gated (disabled buttons, warning badge, 0 sliders).
          const capturedProgressPayloads: Array<Record<string, unknown>> = [];
          await page.route("**/api/teaching-projects**", async (route) => {
            const urlObj = new URL(route.request().url());
            if (urlObj.pathname === "/api/teaching-projects/progress" && route.request().method() === "POST") {
              const body = JSON.parse(route.request().postData() || "{}");
              capturedProgressPayloads.push(body);
              await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                  success: true,
                  updatedCount: 4,
                  effectiveMilestoneCount: 2,
                  totalTaskCount: 3,
                  progress: {
                    "101_501": 100,
                    "101_502": 100,
                    "102_501": 100,
                    "102_502": 100,
                  },
                }),
              });
              return;
            }
            if (urlObj.pathname === "/api/teaching-projects" && route.request().method() === "GET") {
              const reqClassCode = (urlObj.searchParams.get("classCode") || "").trim().toUpperCase();
              const mockClasses = [
                {
                  classCode: "VT-C4K-TP3UI",
                  courseName: "Game Intensive",
                  status: "Running",
                  startDate: "2026-09-01",
                  endDate: "2026-12-01",
                  currentSessionNumber: 12,
                },
                {
                  classCode: "VT-C4K-TPPARTUI",
                  courseName: "Game Intensive",
                  status: "Running",
                  startDate: "2026-09-01",
                  endDate: "2026-12-01",
                  currentSessionNumber: 12,
                },
              ];
              if (!reqClassCode) {
                await route.fulfill({
                  status: 200,
                  contentType: "application/json",
                  body: JSON.stringify({ success: true, classes: mockClasses }),
                });
                return;
              }
              if (reqClassCode === "VT-C4K-TP3UI") {
                const tasks3 = [
                  { slotIndex: 1, taskId: 101, taskName: "Việc 1 (40%)", description: "", weightPercent: 40, deadline: "2026-11-10", assignedStudentIds: [501, 502] },
                  { slotIndex: 2, taskId: 102, taskName: "Việc 2 (30%)", description: "", weightPercent: 30, deadline: "2026-11-17", assignedStudentIds: [501, 502] },
                  { slotIndex: 3, taskId: 103, taskName: "Việc 3 (30%)", description: "", weightPercent: 30, deadline: "2026-11-24", assignedStudentIds: [501, 502] },
                  { slotIndex: 4, taskId: null, taskName: "Padded 4", description: "", weightPercent: 0, deadline: "2026-11-24", assignedStudentIds: [501, 502] },
                  { slotIndex: 5, taskId: null, taskName: "Padded 5", description: "", weightPercent: 0, deadline: "2026-11-24", assignedStudentIds: [501, 502] },
                ];
                await route.fulfill({
                  status: 200,
                  contentType: "application/json",
                  body: JSON.stringify({
                    success: true,
                    hasRemoteProject: true,
                    remoteTaskCount: 3,
                    currentSessionNumber: 12,
                    courseName: "Game Intensive",
                    classes: mockClasses,
                    record: {
                      classId: "VT-C4K-TP3UI",
                      teachingProjectId: 901,
                      projectName: "SPCK - TP3UI",
                      startDate: "2026-09-01",
                      endDate: "2026-12-01",
                      description: "Dự án 3 công việc 100%",
                      tasksJson: JSON.stringify(tasks3),
                      studentsJson: JSON.stringify([
                        { id: 501, studentName: "HV A", classCode: "VT-C4K-TP3UI", status: "Active" },
                        { id: 502, studentName: "HV B", classCode: "VT-C4K-TP3UI", status: "Active" },
                      ]),
                      progressJson: "{}",
                      draftVersion: 1,
                      status: "VERIFIED",
                      contentHash: "a".repeat(64),
                      verifiedAt: "2026-11-25T10:00:00.000Z",
                      verifiedSnapshotJson: null,
                      errorMessage: null,
                      updatedAt: "2026-11-25T10:00:00.000Z",
                    },
                    tasks: tasks3,
                    students: [
                      { id: 501, studentName: "HV A", classCode: "VT-C4K-TP3UI", status: "Active" },
                      { id: 502, studentName: "HV B", classCode: "VT-C4K-TP3UI", status: "Active" },
                    ],
                    progress: {},
                  }),
                });
                return;
              }
              if (reqClassCode === "VT-C4K-TPPARTUI") {
                const tasksPart = [
                  { slotIndex: 1, taskId: 201, taskName: "Việc 1 (20%)", description: "", weightPercent: 20, deadline: "2026-11-10", assignedStudentIds: [601] },
                  { slotIndex: 2, taskId: 202, taskName: "Việc 2 (20%)", description: "", weightPercent: 20, deadline: "2026-11-17", assignedStudentIds: [601] },
                  { slotIndex: 3, taskId: null, taskName: "Thiếu 3", description: "", weightPercent: 20, deadline: "2026-11-24", assignedStudentIds: [601] },
                  { slotIndex: 4, taskId: null, taskName: "Thiếu 4", description: "", weightPercent: 20, deadline: "2026-11-24", assignedStudentIds: [601] },
                  { slotIndex: 5, taskId: null, taskName: "Thiếu 5", description: "", weightPercent: 20, deadline: "2026-11-24", assignedStudentIds: [601] },
                ];
                await route.fulfill({
                  status: 200,
                  contentType: "application/json",
                  body: JSON.stringify({
                    success: true,
                    hasRemoteProject: true,
                    remoteTaskCount: 2,
                    currentSessionNumber: 12,
                    courseName: "Game Intensive",
                    classes: mockClasses,
                    record: {
                      classId: "VT-C4K-TPPARTUI",
                      teachingProjectId: 902,
                      projectName: "SPCK - TPPARTUI",
                      startDate: "2026-09-01",
                      endDate: "2026-12-01",
                      description: "Dự án thiếu task 40%",
                      tasksJson: JSON.stringify(tasksPart),
                      studentsJson: JSON.stringify([
                        { id: 601, studentName: "HV C", classCode: "VT-C4K-TPPARTUI", status: "Active" },
                      ]),
                      progressJson: "{}",
                      draftVersion: 1,
                      status: "DRAFT",
                      contentHash: "",
                      verifiedAt: null,
                      verifiedSnapshotJson: null,
                      errorMessage: null,
                      updatedAt: "2026-11-25T10:00:00.000Z",
                    },
                    tasks: tasksPart,
                    students: [
                      { id: 601, studentName: "HV C", classCode: "VT-C4K-TPPARTUI", status: "Active" },
                    ],
                    progress: {},
                  }),
                });
                return;
              }
            }
            await route.continue();
          });

          // (a) 3-task 100% project must enable progress controls + dynamic "cả 3 việc" + 3 sliders
          await page.goto(`${baseUrl}/teaching-projects?classId=VT-C4K-TP3UI`, {
            waitUntil: "domcontentloaded",
            timeout: 45000,
          });
          await page.waitForFunction(
            () => {
              const el = document.querySelector<HTMLInputElement>('input[placeholder="VD: SPCK - GA38"]');
              return el?.value === "SPCK - TP3UI";
            },
            { timeout: 20000 }
          );
          assert.equal(
            await page.locator("text=⚠ Cần Duyệt & Đẩy ở mục 2 trước").count(),
            0,
            "[A5/F01] 3-task 100% project must NOT show missing-remote-task warning badge"
          );
          const quickBtn3 = page.locator('button:has-text("Buổi 12 → 60%")');
          assert.equal(
            await quickBtn3.isDisabled(),
            false,
            "[A5/F01] 3-task 100% project 1-click milestone button must be ENABLED"
          );
          await page.locator('button:has-text("Nâng cao")').click();
          const btn100Three = page.locator('button:has-text("🏆 Hoàn thành 100% cả 3 việc (Buổi 14)")');
          assert.equal(
            await btn100Three.count(),
            1,
            "[A5/F02] Buổi 14 button must dynamically render 'cả 3 việc'"
          );
          assert.equal(
            await btn100Three.isDisabled(),
            false,
            "[A5/F01] Buổi 14 manual milestone button must be ENABLED for 3-task 100% project"
          );
          assert.equal(
            await page.locator('button:has-text("🏆 Hoàn thành 100% cả 5 việc (Buổi 14)")').count(),
            0,
            "[A5/F02] Hardcoded 'cả 5 việc' label must NOT appear on 3-task project"
          );
          assert.equal(
            await page.locator('button:has-text("✓ Cả lớp Xong 100%")').count(),
            3,
            "[A5/F01] Slider grid must render ONLY the 3 valid remote tasks (not 5 with null IDs)"
          );
          await quickBtn3.click();
          await page.waitForSelector("text=Hoàn thành 2/3 phần công việc (70%)", { timeout: 15000 });
          assert.equal(capturedProgressPayloads.length, 1);
          assert.equal(capturedProgressPayloads[0].classCode, "VT-C4K-TP3UI");
          assert.equal(capturedProgressPayloads[0].milestoneTaskCount, 3);

          // (b) Incomplete <99% project must remain gated (warning visible, buttons disabled, 0 sliders)
          await page.goto(`${baseUrl}/teaching-projects?classId=VT-C4K-TPPARTUI`, {
            waitUntil: "domcontentloaded",
            timeout: 45000,
          });
          await page.waitForFunction(
            () => {
              const el = document.querySelector<HTMLInputElement>('input[placeholder="VD: SPCK - GA38"]');
              return el?.value === "SPCK - TPPARTUI";
            },
            { timeout: 20000 }
          );
          assert.equal(
            await page.locator("text=⚠ Cần Duyệt & Đẩy ở mục 2 trước").count(),
            1,
            "[A5/F01] Incomplete <99% project must STILL show warning badge"
          );
          assert.equal(
            await page.locator('button:has-text("Buổi 12 → 60%")').isDisabled(),
            true,
            "[A5/F01] Incomplete <99% project 1-click button must stay DISABLED"
          );
          await page.locator('button:has-text("Nâng cao")').click();
          assert.equal(
            await page.locator('button:has-text("🏆 Hoàn thành 100% cả 2 việc (Buổi 14)")').isDisabled(),
            true,
            "[A5/F01] Incomplete <99% project manual buttons must stay DISABLED"
          );
          assert.equal(
            await page.locator('button:has-text("✓ Cả lớp Xong 100%")').count(),
            0,
            "[A5/F01] Incomplete <99% project must hide slider grid"
          );
          await page.unroute("**/api/teaching-projects**");
          console.log("  ✓ [LIGHT] [A5/F01-F02] /teaching-projects 3-task 100% UI + incomplete <99% gate PASS");
        }

        await context.close();
      }

      assert.deepEqual(consoleErrors, [], `Found console.error: ${consoleErrors.join(" | ")}`);
      assert.deepEqual(pageErrors, [], `Found pageerror: ${pageErrors.join(" | ")}`);
    } catch (err) {
      if (serverLogs.length > 0) {
        console.error("\n--- NEXT DEV SERVER LOGS (LAST 25 LINES) ---");
        console.error(serverLogs.join("").split(/\r?\n/).slice(-25).join("\n"));
      }
      throw err;
    } finally {
      if (browser) await browser.close().catch(() => {});
      killProcessTree(nextServer);
      try {
        if (origNextEnvDts !== null) {
          fs.writeFileSync(nextEnvPath, origNextEnvDts);
        }
        fs.rmSync(e2eDistAbs, { recursive: true, force: true });
        fs.rmSync(e2eTsconfigAbs, { force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  }
  console.log("✅ [SUB-05] PASSED!");

  console.log("\n🎉 ALL v3.9.3 SUBSTITUTE CLASS VERIFICATION TESTS ([SUB-01]..[SUB-05]) PASSED 100%!");
}

main()
  .catch((err) => {
    console.error("❌ v3.9.3 SUBSTITUTE CLASS TEST FAILED:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      const { closeDb } = await import("../src/lib/db/sqlite");
      closeDb();
    } catch {
      // ignore
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });
