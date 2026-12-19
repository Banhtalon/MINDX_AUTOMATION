/**
 * ISOLATED REGRESSION TEST SUITE — v3.9.52
 * Data-Dir Isolation (MINDX_DATA_DIR / MINDX_DB_PATH) & Dashboard Orphan Undated Class Guard
 *
 * Strictly isolated inside os.tmpdir() — NEVER writes to live data/ or playwright-auth/.
 * Verifies:
 *  [T01] sqlite.ts: resolveConfiguredDbPath() honors MINDX_DB_PATH > MINDX_DATA_DIR > default,
 *        fails closed when MINDX_DATA_DIR is outside ALLOWED_LOCAL_DIRS, isolates getDb() writes,
 *        and re-binds cleanly when env target changes mid-process.
 *  [T02] json-config.ts, lms-class-id-store.ts, lms-http-client.ts, lms-write-client.ts,
 *        path-allowlist.ts: all honor MINDX_DATA_DIR (and MINDX_DB_PATH for running_classes.json)
 *        with zero touches to real data/ or playwright-auth/.
 *  [T03] class-directory.ts & today-tasks.ts: hides orphan undated DB-only classes (e.g. leaked
 *        VT-ROB-ADV01 / VT-ROB-R2A5) from scope='running', scope='spck', and Dashboard cards when
 *        running_classes.json is populated, while preserving unsynced real Running classes,
 *        substitute classes, dated DB classes, empty-cache fallback, and scope='all'.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = process.cwd();
const REAL_DB = path.resolve(REPO_ROOT, "data", "mindx_bot.db");
const REAL_RUNNING = path.resolve(REPO_ROOT, "data", "running_classes.json");
const REAL_BROWSED = path.resolve(REPO_ROOT, "data", "config", "teacher_browsed_dirs.json");

function sha256OrNull(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function formatDmy(date: Date): string {
  const dd = String(date.getDate()).padStart(2, "0");
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const yyyy = date.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

function snapshotEnv(keys: string[]): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const k of keys) out[k] = process.env[k];
  return out;
}

function restoreEnv(snap: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(snap)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

async function main() {
  console.log("=== [v3.9.52] DATA-DIR ISOLATION & ORPHAN CLASS GUARD SUITE ===");

  const envKeys = [
    "MINDX_DB_PATH",
    "MINDX_DATA_DIR",
    "MINDX_CONFIG_DIR",
    "MINDX_RUNNING_CLASSES_PATH",
    "MINDX_LMS_TOKEN_DIR",
    "MINDX_ROLE_STATE_DIR",
    "MINDX_LMS_API_READ",
    "MINDX_LMS_API_WRITE",
    "ALLOWED_LOCAL_DIRS",
    "NODE_ENV",
  ];
  const origEnv = snapshotEnv(envKeys);

  const realDbBefore = sha256OrNull(REAL_DB);
  const realRunningBefore = sha256OrNull(REAL_RUNNING);
  const realBrowsedBefore = sha256OrNull(REAL_BROWSED);

  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3952-iso-"));
  const tempDataA = path.join(tempBase, "dataA");
  const tempDataB = path.join(tempBase, "dataB");
  const tempOutside = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3952-outside-"));
  fs.mkdirSync(tempDataA, { recursive: true });
  fs.mkdirSync(tempDataB, { recursive: true });

  // Always isolate first before importing modules
  process.env.MINDX_DATA_DIR = tempDataA;
  delete process.env.MINDX_DB_PATH;
  delete process.env.MINDX_CONFIG_DIR;
  delete process.env.MINDX_RUNNING_CLASSES_PATH;
  delete process.env.MINDX_LMS_TOKEN_DIR;
  delete process.env.MINDX_ROLE_STATE_DIR;
  delete process.env.MINDX_LMS_API_READ;
  delete process.env.MINDX_LMS_API_WRITE;
  process.env.ALLOWED_LOCAL_DIRS = tempBase;

  const sqliteMod = await import("../src/lib/db/sqlite");
  const jsonConfigMod = await import("../src/lib/db/json-config");
  const lmsClassIdStoreMod = await import("../src/lib/lms/lms-class-id-store");
  const lmsHttpMod = await import("../src/lib/lms/lms-http-client");
  const lmsWriteMod = await import("../src/lib/lms/lms-write-client");
  const allowlistMod = await import("../src/lib/security/path-allowlist");
  const classDirMod = await import("../src/lib/classes/class-directory");
  const todayTasksMod = await import("../src/lib/dashboard/today-tasks");
  const subClassesMod = await import("../src/lib/classes/substitute-classes");
  const authMod = await import("../src/lib/playwright/auth");
  const spckScannerMod = await import("../src/lib/local-files/spck-scanner");
  const saveCommentsMod = await import("../src/lib/playwright/save-comments");

  try {
    // -------------------------------------------------------------------------
    // [T01] sqlite.ts MINDX_DATA_DIR resolution, fail-closed allowlist, mid-process switch
    // -------------------------------------------------------------------------
    console.log("-> [T01] Testing sqlite.ts resolveConfiguredDbPath & getDb isolation...");
    assert.equal(
      typeof (sqliteMod as any).resolveConfiguredDbPath,
      "function",
      "sqlite.ts must export resolveConfiguredDbPath()"
    );

    // 1a. MINDX_DATA_DIR alone (no MINDX_DB_PATH) must resolve inside tempDataA
    const expectedDbA = path.resolve(tempDataA, "mindx_bot.db");
    const resolvedA = (sqliteMod as any).resolveConfiguredDbPath();
    assert.equal(
      path.resolve(resolvedA).toLowerCase(),
      expectedDbA.toLowerCase(),
      `resolveConfiguredDbPath() with MINDX_DATA_DIR must resolve to ${expectedDbA}, got ${resolvedA}`
    );

    // Writing via getDb() must create DB in tempDataA, NEVER in real data/
    sqliteMod.closeDb();
    const dbA = sqliteMod.getDb();
    sqliteMod.classSessionRepo.upsert({
      sessionId: "VT-ROB-ISOA_SESS_01",
      classId: "VT-ROB-ISOA",
      className: "VT-ROB-ISOA",
      sessionNumber: 1,
      date: formatDmy(new Date()),
      topic: "Iso A",
    });
    assert.equal(fs.existsSync(expectedDbA), true, "Isolated DB file must be created inside MINDX_DATA_DIR");
    assert.ok(dbA.prepare("SELECT 1 FROM classes_sessions WHERE classId = 'VT-ROB-ISOA'").get());

    // 1b. Switching MINDX_DATA_DIR mid-process without closeDb() must switch DB handle safely
    process.env.MINDX_DATA_DIR = tempDataB;
    const expectedDbB = path.resolve(tempDataB, "mindx_bot.db");
    assert.equal(
      path.resolve((sqliteMod as any).resolveConfiguredDbPath()).toLowerCase(),
      expectedDbB.toLowerCase()
    );
    const dbB = sqliteMod.getDb();
    const rowInB = dbB.prepare("SELECT 1 FROM classes_sessions WHERE classId = 'VT-ROB-ISOA'").get();
    assert.equal(rowInB, undefined, "Switching MINDX_DATA_DIR mid-process must open fresh DB in tempDataB");
    assert.equal(fs.existsSync(expectedDbB), true, "tempDataB DB must exist");

    // 1c. Priority: MINDX_DB_PATH overrides MINDX_DATA_DIR
    const explicitDbPath = path.join(tempBase, "explicit_override.db");
    process.env.MINDX_DB_PATH = explicitDbPath;
    assert.equal(
      path.resolve((sqliteMod as any).resolveConfiguredDbPath()).toLowerCase(),
      path.resolve(explicitDbPath).toLowerCase(),
      "MINDX_DB_PATH must take priority over MINDX_DATA_DIR"
    );
    delete process.env.MINDX_DB_PATH;

    // 1d. Fail-closed: MINDX_DATA_DIR outside ALLOWED_LOCAL_DIRS MUST throw [Security Exception]
    // and NEVER silently fall back to real data/mindx_bot.db!
    sqliteMod.closeDb();
    process.env.MINDX_DATA_DIR = tempOutside;
    assert.throws(
      () => (sqliteMod as any).resolveConfiguredDbPath(),
      /Security Exception/,
      "MINDX_DATA_DIR outside ALLOWED_LOCAL_DIRS must fail closed with Security Exception"
    );
    assert.throws(
      () => sqliteMod.getDb(),
      /Security Exception/,
      "getDb() with disallowed MINDX_DATA_DIR must fail closed instead of opening real data/mindx_bot.db"
    );

    // 1e. [P3-3] Failed switch to an allowlisted directory collision (SQLITE_CANTOPEN) keeps prior db handle open
    process.env.MINDX_DATA_DIR = tempDataA;
    sqliteMod.closeDb();
    const activeDbBeforeCollision = sqliteMod.getDb();
    assert.equal(activeDbBeforeCollision.open, true);
    const collisionDir = path.join(tempBase, "collision_case");
    fs.mkdirSync(path.join(collisionDir, "mindx_bot.db"), { recursive: true });
    process.env.MINDX_DATA_DIR = collisionDir;
    assert.throws(
      () => sqliteMod.getDb(),
      /CANTOPEN|unable to open/i,
      "Directory collision on target mindx_bot.db must throw"
    );
    assert.equal(
      activeDbBeforeCollision.open,
      true,
      "P3-3: Failed DB open during switch must preserve prior active DB handle open"
    );

    // Restore to tempDataA
    process.env.MINDX_DATA_DIR = tempDataA;
    sqliteMod.closeDb();
    console.log("   [PASS] [T01] sqlite.ts isolation, fail-closed allowlist & rollback safety verified.");

    // -------------------------------------------------------------------------
    // [T02] json-config, lms-class-id-store, lms-http-client, lms-write-client, path-allowlist
    // -------------------------------------------------------------------------
    console.log("-> [T02] Testing MINDX_DATA_DIR & MINDX_DB_PATH isolation across all companion stores...");
    assert.equal(
      typeof (jsonConfigMod as any).resolveRunningClassesFilePath,
      "function",
      "json-config.ts must export resolveRunningClassesFilePath()"
    );

    // 2a. MINDX_DATA_DIR alone isolates running_classes.json into tempDataA
    const rcPathA = (jsonConfigMod as any).resolveRunningClassesFilePath();
    assert.equal(
      path.resolve(rcPathA).toLowerCase(),
      path.resolve(tempDataA, "running_classes.json").toLowerCase(),
      `resolveRunningClassesFilePath() with MINDX_DATA_DIR must point to tempDataA, got ${rcPathA}`
    );
    jsonConfigMod.saveRunningClasses([
      {
        classCode: "VT-ROB-ISOA",
        courseName: "Robotics Iso A",
        status: "Running",
        lmsClassId: "668e2f99e71f90e7630d1111",
      },
    ]);
    assert.equal(fs.existsSync(path.join(tempDataA, "running_classes.json")), true);
    assert.equal(jsonConfigMod.getRunningClasses().length, 1);

    // 2b. MINDX_DB_PATH alone (without MINDX_DATA_DIR / MINDX_RUNNING_CLASSES_PATH) isolates running_classes.json beside DB
    delete process.env.MINDX_DATA_DIR;
    process.env.MINDX_DB_PATH = path.join(tempDataB, "only_db.db");
    const rcPathFromDb = (jsonConfigMod as any).resolveRunningClassesFilePath();
    assert.equal(
      path.resolve(rcPathFromDb).toLowerCase(),
      path.resolve(tempDataB, "running_classes.json").toLowerCase(),
      `resolveRunningClassesFilePath() with MINDX_DB_PATH must isolate beside DB, got ${rcPathFromDb}`
    );

    // 2c. MINDX_RUNNING_CLASSES_PATH takes highest priority
    const customRcPath = path.join(tempBase, "custom_running.json");
    process.env.MINDX_RUNNING_CLASSES_PATH = customRcPath;
    assert.equal(
      path.resolve((jsonConfigMod as any).resolveRunningClassesFilePath()).toLowerCase(),
      path.resolve(customRcPath).toLowerCase()
    );
    delete process.env.MINDX_RUNNING_CLASSES_PATH;
    delete process.env.MINDX_DB_PATH;
    process.env.MINDX_DATA_DIR = tempDataA;

    // 2d. lms-class-id-store reads report_cards from isolated MINDX_DATA_DIR DB (not real DB)
    sqliteMod.closeDb();
    const dbForIds = sqliteMod.getDb();
    dbForIds
      .prepare(
        `INSERT OR REPLACE INTO class_report_cards (classId, classCode, status, lmsSnapshotJson)
         VALUES (?, ?, 'READY', ?)`
      )
      .run(
        "VT-ROB-ISOSNAP",
        "VT-ROB-ISOSNAP",
        JSON.stringify({ lmsClassId: "668e2f99e71f90e7630d9999" })
      );
    const resolvedIds = lmsClassIdStoreMod.resolveKnownLmsClassIdsMap();
    assert.equal(
      resolvedIds["VT-ROB-ISOSNAP"],
      "668e2f99e71f90e7630d9999",
      "lms-class-id-store must resolve snapshot IDs from MINDX_DATA_DIR DB"
    );
    // Must NOT leak real classes from production DB/config
    assert.equal(
      resolvedIds["VT-ROB-ARMI13"],
      undefined,
      "lms-class-id-store must NOT read real data/config or real data/mindx_bot.db under MINDX_DATA_DIR"
    );

    // 2e. lms-http-client & lms-write-client respect MINDX_DATA_DIR isolation
    const tokenDir = lmsHttpMod.resolveLmsTokenDir();
    assert.ok(
      !path.resolve(tokenDir).toLowerCase().startsWith(path.resolve(REPO_ROOT, "playwright-auth").toLowerCase()),
      `resolveLmsTokenDir() must NOT point to real playwright-auth when MINDX_DATA_DIR is set, got ${tokenDir}`
    );
    assert.equal(
      lmsHttpMod.isLmsApiReadEnabled(),
      false,
      "isLmsApiReadEnabled() must default to false when MINDX_DATA_DIR is set"
    );
    assert.equal(
      lmsWriteMod.isLmsApiWriteEnabled(),
      false,
      "isLmsApiWriteEnabled() must default to false when MINDX_DATA_DIR is set"
    );

    // 2f. registerTeacherSelectedDirectory must NOT persist to real teacher_browsed_dirs.json when MINDX_DATA_DIR is set
    const browseTarget = path.join(tempBase, "teacher_pick_dir");
    fs.mkdirSync(browseTarget, { recursive: true });
    allowlistMod.registerTeacherSelectedDirectory(browseTarget);
    assert.equal(
      sha256OrNull(REAL_BROWSED),
      realBrowsedBefore,
      "registerTeacherSelectedDirectory must NOT modify real data/config/teacher_browsed_dirs.json under MINDX_DATA_DIR"
    );

    // 2g. [P2-2] auth.resolveRoleStateFilePath() must isolate under MINDX_DATA_DIR & MINDX_DB_PATH
    const realAuthDirNorm = path.resolve(REPO_ROOT, "playwright-auth").toLowerCase();
    const roleStatePathDataDir = authMod.resolveRoleStateFilePath();
    assert.ok(
      !path.resolve(roleStatePathDataDir).toLowerCase().startsWith(realAuthDirNorm),
      `P2-2: resolveRoleStateFilePath() must NOT point to real playwright-auth under MINDX_DATA_DIR, got ${roleStatePathDataDir}`
    );
    delete process.env.MINDX_DATA_DIR;
    process.env.MINDX_DB_PATH = path.join(tempDataB, "only_db.db");
    const roleStatePathDbOnly = authMod.resolveRoleStateFilePath();
    assert.ok(
      !path.resolve(roleStatePathDbOnly).toLowerCase().startsWith(realAuthDirNorm),
      `P2-2: resolveRoleStateFilePath() must NOT point to real playwright-auth under MINDX_DB_PATH, got ${roleStatePathDbOnly}`
    );
    delete process.env.MINDX_DB_PATH;
    process.env.MINDX_DATA_DIR = tempDataA;

    // 2h. [P2-3 & P3-2] spck-scanner & companion modules honor MINDX_DATA_DIR; save-comments trims whitespace
    const spckFolder = spckScannerMod.resolveDefaultSpckClassFolder("VT-ROB-PROBE99", {
      createIfMissing: false,
    });
    assert.ok(
      path.resolve(spckFolder).toLowerCase().startsWith(path.resolve(tempDataA, "spck_root").toLowerCase()),
      `P2-3: resolveDefaultSpckClassFolder under MINDX_DATA_DIR must resolve inside tempDataA/spck_root, got ${spckFolder}`
    );
    assert.ok(
      typeof saveCommentsMod.resolveDebugScreenshotPath === "function",
      "save-comments.ts must export resolveDebugScreenshotPath"
    );
    process.env.MINDX_DATA_DIR = "   ";
    const whitespaceShotPath = saveCommentsMod.resolveDebugScreenshotPath("debug_save_comment_error.png");
    assert.equal(
      path.resolve(whitespaceShotPath).toLowerCase(),
      path.resolve(REPO_ROOT, "data", "debug_save_comment_error.png").toLowerCase(),
      `P3-2: whitespace-only MINDX_DATA_DIR must fall back to data/, got ${whitespaceShotPath}`
    );
    process.env.MINDX_DATA_DIR = tempDataA;

    // Verify all P2-3 / P3-1 companion files check MINDX_DATA_DIR & sep boundary
    for (const rel of [
      "src/lib/local-files/spck-scanner.ts",
      "src/lib/playwright/spck-drive-uploader.ts",
      "src/lib/playwright/spck-uploader.ts",
      "src/lib/github/spck-web-deployer.ts",
      "src/lib/local-files/spck-demo-score-reader.ts",
      "src/lib/config.ts",
      "src/lib/lms/lms-write-client.ts",
    ]) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      assert.ok(src.includes("MINDX_DATA_DIR"), `P2-3: ${rel} must honor MINDX_DATA_DIR`);
    }
    const writeClientSrc = fs.readFileSync(path.join(REPO_ROOT, "src/lib/lms/lms-write-client.ts"), "utf8");
    assert.ok(
      writeClientSrc.includes("tmpRootNorm + path.sep"),
      "P3-1: lms-write-client resolveSpckStagingDir must enforce path.sep boundary"
    );
    console.log("   [PASS] [T02] All companion stores & P2-2/P2-3/P3-1/P3-2 guards isolated cleanly.");

    // -------------------------------------------------------------------------
    // [T03] class-directory.ts & today-tasks.ts orphan undated DB-only class guard
    // -------------------------------------------------------------------------
    console.log("-> [T03] Testing orphan undated DB-only class guard on Dashboard & class-directory...");
    const tempDirC = path.join(tempBase, "dataC");
    fs.mkdirSync(tempDirC, { recursive: true });
    sqliteMod.closeDb();
    process.env.MINDX_DATA_DIR = tempDirC;
    delete process.env.MINDX_DB_PATH;
    delete process.env.MINDX_RUNNING_CLASSES_PATH;

    const today = new Date();
    const yesterday = new Date(today.getTime() - 1 * 24 * 60 * 60 * 1000);
    const fiveDaysAgo = new Date(today.getTime() - 5 * 24 * 60 * 60 * 1000);
    const start60DaysAgo = new Date(today.getTime() - 60 * 24 * 60 * 60 * 1000);

    // Running classes cache from LMS: 2 active + 1 recently finished
    jsonConfigMod.saveRunningClasses([
      {
        classCode: "VT-ROB-ARMI13",
        courseName: "Robotics Arm Intensive",
        status: "Running",
        startDate: formatDmy(start60DaysAgo),
        endDate: formatDmy(new Date(today.getTime() + 30 * 24 * 60 * 60 * 1000)),
      },
      {
        classCode: "VT-ROB-NEW01",
        courseName: "Brand New Unsynced Robotics",
        status: "Running",
        startDate: formatDmy(today),
        endDate: formatDmy(new Date(today.getTime() + 90 * 24 * 60 * 60 * 1000)),
      },
      {
        classCode: "VT-C4K-GI34",
        courseName: "Game Creator Intensive",
        status: "Finished",
        startDate: formatDmy(start60DaysAgo),
        endDate: formatDmy(fiveDaysAgo),
      },
    ]);

    // Seed real synced class VT-ROB-ARMI13
    for (let s = 1; s <= 14; s++) {
      sqliteMod.classSessionRepo.upsert({
        sessionId: `VT-ROB-ARMI13_SESS_${String(s).padStart(2, "0")}`,
        classId: "VT-ROB-ARMI13",
        className: "Robotics Arm Intensive",
        sessionNumber: s,
        date: s <= 8 ? formatDmy(s === 8 ? today : fiveDaysAgo) : "",
        topic: `Buổi ${s}`,
      });
    }

    // Seed legitimate dated DB-only class (not in running_classes.json, but synced with real dates)
    for (let s = 1; s <= 14; s++) {
      sqliteMod.classSessionRepo.upsert({
        sessionId: `VT-C4K-DATED01_SESS_${String(s).padStart(2, "0")}`,
        classId: "VT-C4K-DATED01",
        className: "Dated Synced Class",
        sessionNumber: s,
        date: s === 6 ? formatDmy(yesterday) : "",
        topic: `Buổi ${s}`,
      });
    }

    // Seed legitimate manual substitute class (absent from running_classes.json, undated)
    sqliteMod.classSessionRepo.upsert({
      sessionId: "VT-ROB-SUB01_SESS_04",
      classId: "VT-ROB-SUB01",
      className: "Substitute Robotics",
      sessionNumber: 4,
      date: "",
      topic: "Checkpoint 1",
    });
    subClassesMod.setManualSubstituteClass({
      classCode: "VT-ROB-SUB01",
      isSubstitute: true,
      mainTeacherName: "GV Chính",
      substituteSessions: [4],
    });

    // Seed the exact leaked orphan undated DB-only classes (NOT in running_classes.json, NOT substitute, date: "")
    for (const orphanCode of ["VT-ROB-ADV01", "VT-ROB-ADV02", "VT-ROB-R2A5"]) {
      sqliteMod.classSessionRepo.upsert({
        sessionId: `${orphanCode}_SESS_08`,
        classId: orphanCode,
        className: orphanCode,
        sessionNumber: 8,
        date: "",
        topic: "CP",
      });
      sqliteMod.studentRepo.upsert({
        studentId: `57000000000000000000_${orphanCode}`,
        classId: orphanCode,
        fullName: `STUDENT_${orphanCode}`,
        isActive: 1,
      });
    }

    const runningCodes = classDirMod.listClasses({ scope: "running" }).map((c) => c.classCode);
    const spckCodes = classDirMod.listClasses({ scope: "spck" }).map((c) => c.classCode);
    const allCodes = classDirMod.listClasses({ scope: "all" }).map((c) => c.classCode);
    const dashboardCodes = todayTasksMod
      .getDashboardTodayTodoCards({ limit: 24 })
      .map((c) => c.classId);

    for (const orphanCode of ["VT-ROB-ADV01", "VT-ROB-ADV02", "VT-ROB-R2A5"]) {
      assert.equal(
        runningCodes.includes(orphanCode),
        false,
        `Orphan undated DB-only class ${orphanCode} must be excluded from scope='running'`
      );
      assert.equal(
        spckCodes.includes(orphanCode),
        false,
        `Orphan undated DB-only class ${orphanCode} must be excluded from scope='spck'`
      );
      assert.equal(
        dashboardCodes.includes(orphanCode),
        false,
        `Orphan undated DB-only class ${orphanCode} must NOT appear on Dashboard`
      );
      assert.equal(
        allCodes.includes(orphanCode),
        true,
        `scope='all' should still expose ${orphanCode} for diagnostics`
      );
    }

    // Legitimate classes MUST still be preserved
    for (const validCode of ["VT-ROB-ARMI13", "VT-ROB-NEW01", "VT-C4K-GI34", "VT-C4K-DATED01", "VT-ROB-SUB01"]) {
      assert.equal(
        runningCodes.includes(validCode),
        true,
        `Legitimate class ${validCode} must remain in scope='running' (got: ${runningCodes.join(", ")})`
      );
    }
    assert.equal(
      dashboardCodes.includes("VT-ROB-NEW01"),
      true,
      "Unsynced real Running class VT-ROB-NEW01 from running_classes.json must stay on Dashboard"
    );
    assert.equal(
      dashboardCodes.includes("VT-ROB-SUB01"),
      true,
      "Manual substitute class VT-ROB-SUB01 must stay on Dashboard"
    );

    // Fallback when running_classes.json is completely empty: DB classes still show
    jsonConfigMod.saveRunningClasses([]);
    const fallbackCodes = classDirMod.listClasses({ scope: "running" }).map((c) => c.classCode);
    assert.equal(
      fallbackCodes.includes("VT-ROB-ARMI13"),
      true,
      "Empty running_classes.json fallback must keep DB classes"
    );

    // [P2-1] Synthetic-only running_classes.json must NOT suppress real undated DB classes
    jsonConfigMod.saveRunningClasses([
      { classCode: "TEST-ONLY-01", courseName: "Synthetic 1", status: "Running" },
      { classCode: "AUDIT-99", courseName: "Synthetic 2", status: "Running" },
    ]);
    sqliteMod.classSessionRepo.upsert({
      sessionId: "VT-ROB-UNDATEDREAL_SESS_01",
      classId: "VT-ROB-UNDATEDREAL",
      className: "Undated Real Class",
      sessionNumber: 1,
      date: "",
      topic: "Intro",
    });
    const synthOnlyFallbackCodes = classDirMod
      .listClasses({ scope: "running" })
      .map((c) => c.classCode);
    assert.equal(
      synthOnlyFallbackCodes.includes("VT-ROB-UNDATEDREAL"),
      true,
      `P2-1: Synthetic-only running_classes.json must NOT suppress undated DB classes (got: ${synthOnlyFallbackCodes.join(", ")})`
    );
    console.log("   [PASS] [T03] Orphan undated DB-only class guard, P2-1 synthetic-only fallback & non-regression cases verified.");

    // Final real-data zero-drift assertion
    assert.equal(sha256OrNull(REAL_DB), realDbBefore, "Real data/mindx_bot.db must be 100% untouched");
    assert.equal(sha256OrNull(REAL_RUNNING), realRunningBefore, "Real data/running_classes.json must be 100% untouched");
    assert.equal(sha256OrNull(REAL_BROWSED), realBrowsedBefore, "Real teacher_browsed_dirs.json must be 100% untouched");

    console.log("\n✅ ALL [v3.9.52] DATA ISOLATION & ORPHAN CLASS GUARD TESTS PASSED!");
  } finally {
    sqliteMod.closeDb();
    restoreEnv(origEnv);
    fs.rmSync(tempBase, { recursive: true, force: true });
    fs.rmSync(tempOutside, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("❌ TEST FAILED:", err);
  process.exit(1);
});
