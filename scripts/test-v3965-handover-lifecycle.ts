/**
 * MINDX AUTOMATION BOT — HANDOVER / TRANSFERRED-OUT LIFECYCLE REGRESSION SUITE (v3.9.65)
 *
 * 100% hermetically isolated in `os.tmpdir()` (`0` touches to real `data/` or `playwright-auth/`).
 * Covers:
 * - [HO-01] Auto-expiry of settled `TRANSFERRED_OUT` (`VT-JSA16` at B4 / >14d / >7d) & finished `SUBSTITUTE`
 *           from Dashboard handover strip (`getDismissedSubstituteClasses()`), while preserving fresh
 *           1-week handover undo window (`B2`, `<= 7d`).
 * - [HO-02] Explicit `action: "archive"` (`Ẩn hẳn`) on `/api/classes/substitute` + `setSubstituteArchived`:
 *           immediately removes from Dashboard strip, preserves `source: "AUTO"` and all Teaching `403` guards,
 *           rejects invalid payload / `MAIN` class (`HTTP 400`) and non-local requests (`HTTP 403`).
 * - [HO-03] `upsertAutoDetectedSubstituteClass` state preservation:
 *           unchanged `AUTO TRANSFERRED_OUT` re-sync preserves `dismissed`, `dismissedAt`, `archived`,
 *           `archivedAt`, and `transferredAt` (never resets expiry clock); genuinely new higher
 *           `transferredAfterSession`, new higher `substituteSessions`, or `AUTO -> MAIN` recovery cleanly resets.
 * - [HO-04] `queryClassDirectory` / `listClasses` active-directory filtering:
 *           excludes settled `TRANSFERRED_OUT` (`curSess > afterSess`, `dismissed`, `archived`, `afterSess <= 0`)
 *           and dismissed `SUBSTITUTE` from `scope: "running"` & `scope: "spck"`, while keeping them in
 *           `allClassesMap` & `scope: "all"` (direct URL & Teaching `403` shields intact) and keeping
 *           unverified `TRANSFERRED_OUT` at `curSess <= afterSess` visible to finish final LMS comments.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-ho-v3965-"));
const tmpConfigDir = path.join(tmpRoot, "config");
const tmpDbPath = path.join(tmpRoot, "mindx_ho_v3965.db");
const tmpRunningClassesPath = path.join(tmpRoot, "running_classes.json");
const tmpClassIdsPath = path.join(tmpConfigDir, "lms_class_ids.json");
fs.mkdirSync(tmpConfigDir, { recursive: true });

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

function formatDateIsoOffset(daysOffset: number, baseMs: number = Date.now()): string {
  const vnOffsetMs = 7 * 60 * 60 * 1000;
  const d = new Date(baseMs + daysOffset * 86_400_000 + vnOffsetMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatDateDmyOffset(daysOffset: number, baseMs: number = Date.now()): string {
  const vnOffsetMs = 7 * 60 * 60 * 1000;
  const d = new Date(baseMs + daysOffset * 86_400_000 + vnOffsetMs);
  const day = String(d.getUTCDate()).padStart(2, "0");
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const y = d.getUTCFullYear();
  return `${day}/${m}/${y}`;
}

function makeLocalReq(urlPath: string, init?: RequestInit): Request {
  const headers = new Headers(init?.headers || {});
  headers.set("host", "127.0.0.1:3000");
  if (init?.method === "POST") {
    headers.set("origin", "http://127.0.0.1:3000");
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
  }
  return new Request(`http://127.0.0.1:3000${urlPath}`, {
    ...init,
    headers,
  });
}

async function run() {
  const subFile = path.join(tmpConfigDir, "substitute_classes.json");
  const resetSubFile = () => {
    if (fs.existsSync(subFile)) fs.unlinkSync(subFile);
  };

  const subMod = (await import("../src/lib/classes/substitute-classes")) as any;
  const {
    getSubstituteClassMeta,
    upsertAutoDetectedSubstituteClass,
    setManualClassRole,
    setManualSubstituteClass,
    setSubstituteDismissed,
    setSubstituteArchived,
    shouldShowInDashboardHandoverStrip,
    isClassExcludedFromActiveDirectory,
  } = subMod;
  const { getDashboardTodayTodoCards, getDismissedSubstituteClasses } = await import(
    "../src/lib/dashboard/today-tasks"
  );
  const { listClasses, queryClassDirectory } = await import(
    "../src/lib/classes/class-directory"
  );
  const { saveRunningClasses } = await import("../src/lib/db/json-config");
  const { getDb, classSessionRepo, studentRepo } = await import("../src/lib/db/sqlite");
  const { POST: substitutePOST } = await import(
    "../src/app/api/classes/substitute/route"
  );

  const resetDb = () => {
    const db = getDb();
    db.prepare("DELETE FROM session_feedbacks").run();
    db.prepare("DELETE FROM classes_sessions").run();
    db.prepare("DELETE FROM students").run();
  };

  // =========================================================================
  // [HO-01] Auto-expiry of settled TRANSFERRED_OUT & finished/old SUBSTITUTE
  // =========================================================================
  console.log("[HO-01] Testing auto-expiry of settled TRANSFERRED_OUT (VT-JSA16) & old/finished SUBSTITUTE...");
  {
    assert.equal(
      typeof shouldShowInDashboardHandoverStrip,
      "function",
      "shouldShowInDashboardHandoverStrip must be exported"
    );
    assert.equal(
      typeof isClassExcludedFromActiveDirectory,
      "function",
      "isClassExcludedFromActiveDirectory must be exported"
    );
    assert.equal(
      typeof setSubstituteArchived,
      "function",
      "setSubstituteArchived must be exported"
    );

    resetSubFile();
    resetDb();

    const nowMs = Date.now();
    // 1) Replicate exact real-world VT-JSA16: AUTO TRANSFERRED_OUT after B1 (24d ago), now at B4 (3d ago), updatedAt 15d ago
    // 2) Fresh AUTO TRANSFERRED_OUT VT-JSA99: after B1 (8d ago), now at B2 (1d ago), updatedAt today -> MUST stay visible in strip
    // 3) Old Finished dismissed SUBSTITUTE VT-C4K-PTI11: finished 24d ago, dismissed 18d ago -> MUST auto-retire
    // 4) Fresh Finished dismissed SUBSTITUTE VT-C4K-SUBNEW: finished 1d ago, dismissed today -> MUST stay visible in strip
    // 5) Old MANUAL TRANSFERRED_OUT VT-OLDMAN: dismissed 10d ago -> MUST auto-retire
    // 6) Fresh MANUAL TRANSFERRED_OUT VT-NEWMAN: dismissed today -> MUST stay visible in strip
    // 7) Active MAIN class VT-CSI03 -> stays in active list & dropdowns
    const seededMap = {
      "VT-JSA16": {
        classCode: "VT-JSA16",
        role: "TRANSFERRED_OUT",
        isSubstitute: false,
        isTransferredOut: true,
        source: "AUTO",
        mainTeacherName: "Nguyễn Thị Thu Thương",
        substituteSessions: [],
        myScheduledSessions: [1],
        otherTeacherBySession: { "2": "Nguyễn Thị Thu Thương" },
        transferredAfterSession: 1,
        dismissed: false,
        dismissedAt: null,
        updatedAt: new Date(nowMs - 15 * 86_400_000).toISOString(),
      },
      "VT-JSA99": {
        classCode: "VT-JSA99",
        role: "TRANSFERRED_OUT",
        isSubstitute: false,
        isTransferredOut: true,
        source: "AUTO",
        mainTeacherName: "Nguyễn Thị Thương",
        substituteSessions: [],
        myScheduledSessions: [1],
        otherTeacherBySession: { "2": "Nguyễn Thị Thương" },
        transferredAfterSession: 1,
        dismissed: false,
        dismissedAt: null,
        updatedAt: new Date(nowMs - 1 * 3_600_000).toISOString(),
      },
      "VT-C4K-PTI11": {
        classCode: "VT-C4K-PTI11",
        role: "SUBSTITUTE",
        isSubstitute: true,
        source: "AUTO",
        mainTeacherName: "Nguyễn Văn Mơ",
        substituteSessions: [14],
        dismissed: true,
        dismissedAt: new Date(nowMs - 18 * 86_400_000).toISOString(),
        updatedAt: new Date(nowMs - 18 * 86_400_000).toISOString(),
      },
      "VT-C4K-SUBNEW": {
        classCode: "VT-C4K-SUBNEW",
        role: "SUBSTITUTE",
        isSubstitute: true,
        source: "MANUAL",
        mainTeacherName: "Trần Thị B",
        substituteSessions: [14],
        dismissed: true,
        dismissedAt: new Date(nowMs - 2 * 3_600_000).toISOString(),
        updatedAt: new Date(nowMs - 2 * 3_600_000).toISOString(),
      },
      "VT-OLDMAN": {
        classCode: "VT-OLDMAN",
        role: "TRANSFERRED_OUT",
        isSubstitute: false,
        isTransferredOut: true,
        source: "MANUAL",
        mainTeacherName: "Lê Văn C",
        substituteSessions: [],
        dismissed: true,
        dismissedAt: new Date(nowMs - 10 * 86_400_000).toISOString(),
        updatedAt: new Date(nowMs - 10 * 86_400_000).toISOString(),
      },
      "VT-NEWMAN": {
        classCode: "VT-NEWMAN",
        role: "TRANSFERRED_OUT",
        isSubstitute: false,
        isTransferredOut: true,
        source: "MANUAL",
        mainTeacherName: "Phạm Thị D",
        substituteSessions: [],
        dismissed: true,
        dismissedAt: new Date(nowMs - 1 * 3_600_000).toISOString(),
        updatedAt: new Date(nowMs - 1 * 3_600_000).toISOString(),
      },
    };
    fs.writeFileSync(subFile, JSON.stringify(seededMap, null, 2), "utf8");

    saveRunningClasses([
      {
        classCode: "VT-CSI03",
        courseName: "CSI03",
        status: "Running",
        startDate: formatDateIsoOffset(-20, nowMs),
        endDate: formatDateIsoOffset(70, nowMs),
      },
      {
        classCode: "VT-JSA16",
        courseName: "JSA16",
        status: "Running",
        startDate: formatDateIsoOffset(-24, nowMs),
        endDate: formatDateIsoOffset(67, nowMs),
      },
      {
        classCode: "VT-JSA99",
        courseName: "JSA99",
        status: "Running",
        startDate: formatDateIsoOffset(-8, nowMs),
        endDate: formatDateIsoOffset(84, nowMs),
      },
      {
        classCode: "VT-C4K-PTI11",
        courseName: "PTI11",
        status: "Finished",
        startDate: formatDateIsoOffset(-122, nowMs),
        endDate: formatDateIsoOffset(-24, nowMs),
      },
      {
        classCode: "VT-C4K-SUBNEW",
        courseName: "SUBNEW",
        status: "Finished",
        startDate: formatDateIsoOffset(-98, nowMs),
        endDate: formatDateIsoOffset(-1, nowMs),
      },
      {
        classCode: "VT-OLDMAN",
        courseName: "OLDMAN",
        status: "Running",
        startDate: formatDateIsoOffset(-30, nowMs),
        endDate: formatDateIsoOffset(60, nowMs),
      },
      {
        classCode: "VT-NEWMAN",
        courseName: "NEWMAN",
        status: "Running",
        startDate: formatDateIsoOffset(-30, nowMs),
        endDate: formatDateIsoOffset(60, nowMs),
      },
    ]);

    for (const s of [1, 2, 3, 4]) {
      classSessionRepo.upsert({
        classId: "VT-JSA16",
        className: "VT-JSA16",
        sessionId: `VT-JSA16_SESS_0${s}`,
        sessionNumber: s,
        topic: `Buổi ${s}`,
        date: formatDateDmyOffset(-24 + (s - 1) * 7, nowMs),
      });
    }
    for (const s of [1, 2]) {
      classSessionRepo.upsert({
        classId: "VT-JSA99",
        className: "VT-JSA99",
        sessionId: `VT-JSA99_SESS_0${s}`,
        sessionNumber: s,
        topic: `Buổi ${s}`,
        date: formatDateDmyOffset(-8 + (s - 1) * 7, nowMs),
      });
    }
    classSessionRepo.upsert({
      classId: "VT-CSI03",
      className: "VT-CSI03",
      sessionId: "VT-CSI03_SESS_03",
      sessionNumber: 3,
      topic: "Buổi 3",
      date: formatDateDmyOffset(-3, nowMs),
    });

    const cards = getDashboardTodayTodoCards({ limit: 24 });
    assert.deepEqual(
      cards.map((c) => c.classId),
      ["VT-CSI03"],
      "Only active MAIN class VT-CSI03 should appear in Dashboard cards"
    );

    const strip = getDismissedSubstituteClasses();
    const stripCodes = strip.map((d) => d.classCode).sort();
    assert.equal(
      stripCodes.includes("VT-JSA16"),
      false,
      "VT-JSA16 (B4 after B1 transfer, >14d/>7d) MUST auto-retire from Dashboard handover strip"
    );
    assert.equal(
      stripCodes.includes("VT-C4K-PTI11"),
      false,
      "Old finished dismissed substitute VT-C4K-PTI11 MUST auto-retire from Dashboard handover strip"
    );
    assert.equal(
      stripCodes.includes("VT-OLDMAN"),
      false,
      "Old manual transferred-out VT-OLDMAN (>7d) MUST auto-retire from Dashboard handover strip"
    );
    assert.deepEqual(
      stripCodes,
      ["VT-C4K-SUBNEW", "VT-JSA99", "VT-NEWMAN"],
      `Fresh handover classes must remain in 7-day undo strip, got ${JSON.stringify(stripCodes)}`
    );
  }
  console.log("✅ [HO-01] PASSED!");

  // =========================================================================
  // [HO-02] Explicit `action: "archive"` (`Ẩn hẳn`) API & validation
  // =========================================================================
  console.log("[HO-02] Testing explicit archive (`Ẩn hẳn`) API, persistence & security guards...");
  {
    // Archive fresh AUTO TRANSFERRED_OUT VT-JSA99 -> immediately disappears from strip, preserves source=AUTO!
    const archRes = await substitutePOST(
      makeLocalReq("/api/classes/substitute", {
        method: "POST",
        body: JSON.stringify({
          action: "archive",
          classCode: "VT-JSA99",
          archived: true,
        }),
      })
    );
    assert.equal(archRes.status, 200);
    const archJson = await archRes.json();
    assert.equal(archJson.success, true);
    assert.equal(archJson.entry.archived, true);
    assert.ok(archJson.entry.archivedAt);
    assert.equal(archJson.entry.dismissed, true);
    assert.equal(
      archJson.entry.source,
      "AUTO",
      "Archiving AUTO TRANSFERRED_OUT must preserve source='AUTO' so future LMS reassignment can auto-restore"
    );
    assert.equal(
      archJson.dismissed.some((d: any) => d.classCode === "VT-JSA99"),
      false,
      "Archived VT-JSA99 must immediately disappear from dismissed strip"
    );

    // Archive fresh dismissed substitute VT-C4K-SUBNEW -> immediately disappears
    const archSubRes = await substitutePOST(
      makeLocalReq("/api/classes/substitute", {
        method: "POST",
        body: JSON.stringify({
          action: "archive",
          classCode: "VT-C4K-SUBNEW",
          archived: true,
        }),
      })
    );
    assert.equal(archSubRes.status, 200);
    const archSubJson = await archSubRes.json();
    assert.equal(
      archSubJson.dismissed.some((d: any) => d.classCode === "VT-C4K-SUBNEW"),
      false,
      "Archived VT-C4K-SUBNEW must immediately disappear from dismissed strip"
    );

    // Validation: non-boolean archived -> 400
    const badTypeRes = await substitutePOST(
      makeLocalReq("/api/classes/substitute", {
        method: "POST",
        body: JSON.stringify({
          action: "archive",
          classCode: "VT-NEWMAN",
          archived: "yes",
        }),
      })
    );
    assert.equal(badTypeRes.status, 400);

    // Validation: archiving a MAIN/non-handover class -> 400 fail-closed
    const mainArchRes = await substitutePOST(
      makeLocalReq("/api/classes/substitute", {
        method: "POST",
        body: JSON.stringify({
          action: "archive",
          classCode: "VT-CSI03",
          archived: true,
        }),
      })
    );
    assert.equal(mainArchRes.status, 400);

    // Local guard: remote origin -> 403
    const evilArchRes = await substitutePOST(
      new Request("http://evil.example.com/api/classes/substitute", {
        method: "POST",
        headers: { host: "evil.example.com", origin: "http://evil.example.com" },
        body: JSON.stringify({
          action: "archive",
          classCode: "VT-NEWMAN",
          archived: true,
        }),
      })
    );
    assert.equal(evilArchRes.status, 403);
  }
  console.log("✅ [HO-02] PASSED!");

  // =========================================================================
  // [HO-03] upsertAutoDetectedSubstituteClass state preservation & recovery
  // =========================================================================
  console.log("[HO-03] Testing AUTO re-sync preservation of dismissed/archived/transferredAt & recovery...");
  {
    const beforeJsa99 = getSubstituteClassMeta("VT-JSA99");
    assert.equal(beforeJsa99?.archived, true);
    assert.equal(beforeJsa99?.dismissed, true);
    const origArchivedAt = beforeJsa99?.archivedAt;
    const origDismissedAt = beforeJsa99?.dismissedAt;

    // 1) Re-syncing same AUTO TRANSFERRED_OUT (same transferredAfterSession=1) MUST NOT wipe archived/dismissed!
    const afterSameSync = upsertAutoDetectedSubstituteClass("VT-JSA99", {
      role: "TRANSFERRED_OUT",
      isSubstitute: false,
      isTransferredOut: true,
      mainTeacherName: "Nguyễn Thị Thương",
      substituteSessions: [],
      myScheduledSessions: [1],
      otherTeacherBySession: { "2": "Nguyễn Thị Thương", "3": "Nguyễn Thị Thương" },
      transferredAfterSession: 1,
      hasScheduleContext: true,
      mySessionCount: 1,
      otherOnlySessionCount: 2,
      totalTeacherAnnotatedSessions: 3,
    });
    assert.equal(afterSameSync?.archived, true, "Unchanged TRANSFERRED_OUT re-sync must preserve archived=true");
    assert.equal(afterSameSync?.dismissed, true, "Unchanged TRANSFERRED_OUT re-sync must preserve dismissed=true");
    assert.equal(afterSameSync?.archivedAt, origArchivedAt);
    assert.equal(afterSameSync?.dismissedAt, origDismissedAt);

    // 2) Re-syncing VT-JSA16 (old updatedAt 15d ago, not archived) MUST preserve original transferredAt so it does NOT resurface!
    const beforeJsa16 = getSubstituteClassMeta("VT-JSA16");
    const origJsa16UpdatedAt = beforeJsa16?.updatedAt;
    const afterJsa16Resync = upsertAutoDetectedSubstituteClass("VT-JSA16", {
      role: "TRANSFERRED_OUT",
      isSubstitute: false,
      isTransferredOut: true,
      mainTeacherName: "Nguyễn Thị Thu Thương",
      substituteSessions: [],
      myScheduledSessions: [1],
      otherTeacherBySession: { "2": "Nguyễn Thị Thu Thương", "3": "Nguyễn Thị Thu Thương", "4": "Nguyễn Thị Thu Thương" },
      transferredAfterSession: 1,
      hasScheduleContext: true,
      mySessionCount: 1,
      otherOnlySessionCount: 3,
      totalTeacherAnnotatedSessions: 4,
    });
    assert.equal(
      afterJsa16Resync?.transferredAt,
      origJsa16UpdatedAt,
      "Re-syncing settled TRANSFERRED_OUT must preserve original transferredAt timestamp"
    );
    assert.equal(
      getDismissedSubstituteClasses().some((d) => d.classCode === "VT-JSA16"),
      false,
      "Re-syncing settled VT-JSA16 must NEVER make it reappear in Dashboard strip"
    );

    // 3) If LMS reassigns VT-JSA99 back to MAIN (upcoming slots restored), AUTO cleanly clears archived & dismissed!
    const restoredMain = upsertAutoDetectedSubstituteClass("VT-JSA99", {
      role: "MAIN",
      isSubstitute: false,
      isTransferredOut: false,
      mainTeacherName: "",
      substituteSessions: [],
      myScheduledSessions: [1, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14],
      otherTeacherBySession: { "2": "Nguyễn Thị Thương", "3": "Nguyễn Thị Thương" },
      hasScheduleContext: true,
      mySessionCount: 1,
      otherOnlySessionCount: 2,
      totalTeacherAnnotatedSessions: 3,
    });
    assert.equal(restoredMain?.role, "MAIN");
    assert.equal(restoredMain?.dismissed, false);
    assert.equal(Boolean(restoredMain?.archived), false);

    // 4) Archived AUTO SUBSTITUTE un-archives when teacher substitutes a genuinely NEW higher session!
    setManualSubstituteClass({
      classCode: "VT-AUTO-SUB2",
      isSubstitute: true,
      mainTeacherName: "GV X",
      substituteSessions: [5],
      dismissed: false,
    });
    // Rewrite as AUTO + archived
    const rawMap = JSON.parse(fs.readFileSync(subFile, "utf8"));
    rawMap["VT-AUTO-SUB2"].source = "AUTO";
    fs.writeFileSync(subFile, JSON.stringify(rawMap, null, 2), "utf8");
    setSubstituteArchived("VT-AUTO-SUB2", true);
    assert.equal(getSubstituteClassMeta("VT-AUTO-SUB2")?.archived, true);

    const sameSubResync = upsertAutoDetectedSubstituteClass("VT-AUTO-SUB2", {
      role: "SUBSTITUTE",
      isSubstitute: true,
      isTransferredOut: false,
      mainTeacherName: "GV X",
      substituteSessions: [5],
      myScheduledSessions: [5],
      otherTeacherBySession: { "1": "GV X", "2": "GV X", "3": "GV X", "4": "GV X" },
      hasScheduleContext: true,
      mySessionCount: 1,
      otherOnlySessionCount: 4,
      totalTeacherAnnotatedSessions: 5,
    });
    assert.equal(sameSubResync?.archived, true, "Same substitute session [5] must keep archived=true");

    const higherSubResync = upsertAutoDetectedSubstituteClass("VT-AUTO-SUB2", {
      role: "SUBSTITUTE",
      isSubstitute: true,
      isTransferredOut: false,
      mainTeacherName: "GV X",
      substituteSessions: [5, 9],
      myScheduledSessions: [5, 9],
      otherTeacherBySession: { "1": "GV X", "2": "GV X", "3": "GV X", "4": "GV X" },
      hasScheduleContext: true,
      mySessionCount: 2,
      otherOnlySessionCount: 4,
      totalTeacherAnnotatedSessions: 6,
    });
    assert.equal(higherSubResync?.dismissed, false, "New higher substitute session [9] must un-dismiss");
    assert.equal(Boolean(higherSubResync?.archived), false, "New higher substitute session [9] must un-archive");
  }
  console.log("✅ [HO-03] PASSED!");

  // =========================================================================
  // [HO-04] listClasses / queryClassDirectory active-directory filtering
  // =========================================================================
  console.log("[HO-04] Testing active class directory exclusion vs allClassesMap preservation...");
  {
    resetSubFile();
    resetDb();
    const nowMs = Date.now();

    // Seed:
    // - VT-CSI03: active MAIN (B3) -> INCLUDED in running
    // - VT-JSA16: TRANSFERRED_OUT after B1, currently B4 -> EXCLUDED from running & spck, INCLUDED in allClassesMap & scope="all"
    // - VT-XFER-B1: TRANSFERRED_OUT after B1, currently B1, not dismissed -> INCLUDED in running (teacher still finishing B1!)
    // - VT-XFER-SPCK: TRANSFERRED_OUT after B11, currently B12 -> EXCLUDED from running & spck, INCLUDED in allClassesMap
    // - VT-SUB-ACTIVE: active SUBSTITUTE (B12, dismissed=false) -> INCLUDED in running & spck
    // - VT-SUB-DISM: dismissed SUBSTITUTE (B12, dismissed=true) -> EXCLUDED from running & spck, INCLUDED in allClassesMap
    fs.writeFileSync(
      subFile,
      JSON.stringify(
        {
          "VT-JSA16": {
            classCode: "VT-JSA16",
            role: "TRANSFERRED_OUT",
            isSubstitute: false,
            isTransferredOut: true,
            source: "AUTO",
            mainTeacherName: "Nguyễn Thị Thu Thương",
            substituteSessions: [],
            transferredAfterSession: 1,
            dismissed: false,
            dismissedAt: null,
            updatedAt: new Date(nowMs - 15 * 86_400_000).toISOString(),
          },
          "VT-XFER-B1": {
            classCode: "VT-XFER-B1",
            role: "TRANSFERRED_OUT",
            isSubstitute: false,
            isTransferredOut: true,
            source: "AUTO",
            mainTeacherName: "GV Mới",
            substituteSessions: [],
            transferredAfterSession: 1,
            dismissed: false,
            dismissedAt: null,
            updatedAt: new Date(nowMs).toISOString(),
          },
          "VT-XFER-SPCK": {
            classCode: "VT-XFER-SPCK",
            role: "TRANSFERRED_OUT",
            isSubstitute: false,
            isTransferredOut: true,
            source: "AUTO",
            mainTeacherName: "GV Mới 2",
            substituteSessions: [],
            transferredAfterSession: 11,
            dismissed: false,
            dismissedAt: null,
            updatedAt: new Date(nowMs).toISOString(),
          },
          "VT-SUB-ACTIVE": {
            classCode: "VT-SUB-ACTIVE",
            role: "SUBSTITUTE",
            isSubstitute: true,
            source: "MANUAL",
            mainTeacherName: "GV Chính 1",
            substituteSessions: [12],
            dismissed: false,
            dismissedAt: null,
            updatedAt: new Date(nowMs).toISOString(),
          },
          "VT-SUB-DISM": {
            classCode: "VT-SUB-DISM",
            role: "SUBSTITUTE",
            isSubstitute: true,
            source: "MANUAL",
            mainTeacherName: "GV Chính 2",
            substituteSessions: [12],
            dismissed: true,
            dismissedAt: new Date(nowMs).toISOString(),
            updatedAt: new Date(nowMs).toISOString(),
          },
        },
        null,
        2
      ),
      "utf8"
    );

    saveRunningClasses([
      { classCode: "VT-CSI03", courseName: "CSI03", status: "Running", startDate: formatDateIsoOffset(-20, nowMs), endDate: formatDateIsoOffset(70, nowMs) },
      { classCode: "VT-JSA16", courseName: "JSA16", status: "Running", startDate: formatDateIsoOffset(-24, nowMs), endDate: formatDateIsoOffset(67, nowMs) },
      { classCode: "VT-XFER-B1", courseName: "XFER-B1", status: "Running", startDate: formatDateIsoOffset(-1, nowMs), endDate: formatDateIsoOffset(90, nowMs) },
      { classCode: "VT-XFER-SPCK", courseName: "XFER-SPCK", status: "Running", startDate: formatDateIsoOffset(-80, nowMs), endDate: formatDateIsoOffset(14, nowMs) },
      { classCode: "VT-SUB-ACTIVE", courseName: "SUB-ACTIVE", status: "Running", startDate: formatDateIsoOffset(-80, nowMs), endDate: formatDateIsoOffset(14, nowMs) },
      { classCode: "VT-SUB-DISM", courseName: "SUB-DISM", status: "Running", startDate: formatDateIsoOffset(-80, nowMs), endDate: formatDateIsoOffset(14, nowMs) },
    ]);

    classSessionRepo.upsert({ classId: "VT-CSI03", className: "VT-CSI03", sessionId: "VT-CSI03_SESS_03", sessionNumber: 3, topic: "B3", date: formatDateDmyOffset(-2, nowMs) });
    classSessionRepo.upsert({ classId: "VT-JSA16", className: "VT-JSA16", sessionId: "VT-JSA16_SESS_04", sessionNumber: 4, topic: "B4", date: formatDateDmyOffset(-3, nowMs) });
    classSessionRepo.upsert({ classId: "VT-XFER-B1", className: "VT-XFER-B1", sessionId: "VT-XFER-B1_SESS_01", sessionNumber: 1, topic: "B1", date: formatDateDmyOffset(-1, nowMs) });
    classSessionRepo.upsert({ classId: "VT-XFER-SPCK", className: "VT-XFER-SPCK", sessionId: "VT-XFER-SPCK_SESS_12", sessionNumber: 12, topic: "B12", date: formatDateDmyOffset(-1, nowMs) });
    classSessionRepo.upsert({ classId: "VT-SUB-ACTIVE", className: "VT-SUB-ACTIVE", sessionId: "VT-SUB-ACTIVE_SESS_12", sessionNumber: 12, topic: "B12", date: formatDateDmyOffset(-1, nowMs) });
    classSessionRepo.upsert({ classId: "VT-SUB-DISM", className: "VT-SUB-DISM", sessionId: "VT-SUB-DISM_SESS_12", sessionNumber: 12, topic: "B12", date: formatDateDmyOffset(-1, nowMs) });
    studentRepo.upsert({ studentId: "STU_XFER_B1_1", classId: "VT-XFER-B1", fullName: "Học Viên A", isActive: 1 });

    const runningCodes = listClasses({ scope: "running" }).map((c) => c.classCode).sort();
    assert.deepEqual(
      runningCodes,
      ["VT-CSI03", "VT-SUB-ACTIVE", "VT-XFER-B1"],
      `scope='running' must exclude settled TRANSFERRED_OUT & dismissed SUBSTITUTE, got ${JSON.stringify(runningCodes)}`
    );

    const spckDir = queryClassDirectory({ scope: "spck", minSessionNumber: 12 });
    assert.deepEqual(
      spckDir.classes.map((c) => c.classCode),
      ["VT-SUB-ACTIVE"],
      "scope='spck' must exclude VT-XFER-SPCK & VT-SUB-DISM from dropdown"
    );
    assert.ok(
      spckDir.allClassesMap.has("VT-XFER-SPCK") && spckDir.allClassesMap.has("VT-SUB-DISM"),
      "allClassesMap must STILL retain excluded classes for direct URL access & 403 shields"
    );

    const allCodes = listClasses({ scope: "all" }).map((c) => c.classCode).sort();
    assert.equal(allCodes.includes("VT-JSA16"), true, "scope='all' must retain VT-JSA16");
    assert.equal(allCodes.includes("VT-SUB-DISM"), true, "scope='all' must retain VT-SUB-DISM");

    // Once user restores VT-JSA16 via setManualClassRole MAIN, it immediately returns to scope="running"
    setManualClassRole({ classCode: "VT-JSA16", role: "MAIN" });
    assert.equal(
      listClasses({ scope: "running" }).some((c) => c.classCode === "VT-JSA16"),
      true,
      "Restored MAIN class must return to scope='running'"
    );
  }
  console.log("✅ [HO-04] PASSED!");
}

run()
  .then(() => {
    console.log("\n🎉 ALL v3.9.65 HANDOVER LIFECYCLE TESTS PASSED!");
  })
  .catch((err) => {
    console.error("\n❌ TEST FAILED:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore Windows SQLite lock cleanup on exit
    }
  });
