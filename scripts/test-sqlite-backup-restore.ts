/**
 * ISOLATED TEST SUITE — Đợt 0:
 * SQLite Online Hot Backup, Read-Only Pre-Migration Backup, Isolated Restore Drill,
 * Outbound Dispatch Guard (Fail-Closed), BrowserManager Env Overrides, & /api/system/db-backup Route.
 *
 * 100% isolated inside os.tmpdir() — NEVER touches live data/, ./playwright-auth, or ./temp_submissions.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

const REPO_ROOT = process.cwd();

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function sha256OrNull(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  return sha256File(filePath);
}

function listDirSnapshot(dirPath: string): string[] {
  if (!fs.existsSync(dirPath)) return [];
  return fs.readdirSync(dirPath).sort();
}

function snapshotEnv(keys: string[]): Record<string, string | undefined> {
  const snap: Record<string, string | undefined> = {};
  for (const k of keys) snap[k] = process.env[k];
  return snap;
}

function restoreEnv(snap: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(snap)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

async function main() {
  console.log("=== [Đợt 0] SQLITE BACKUP, RESTORE DRILL, GUARD & ENV ISOLATION SUITE ===");

  const envKeys = [
    "MINDX_DATA_DIR",
    "MINDX_DB_PATH",
    "ALLOWED_LOCAL_DIRS",
    "MINDX_PLAYWRIGHT_AUTH_DIR",
    "MINDX_TEMP_SUBMISSIONS_DIR",
    "NODE_ENV",
  ];
  const origEnv = snapshotEnv(envKeys);

  // Snapshot real workspace state BEFORE any imports or writes
  const realDbPath = path.resolve(REPO_ROOT, "data", "mindx_bot.db");
  const realBackupsDir = path.resolve(REPO_ROOT, "data", "backups");
  const realGuardPath = path.resolve(REPO_ROOT, "data", "config", "outbound_dispatch_guard.json");
  const realPlaywrightAuthDir = path.resolve(REPO_ROOT, "playwright-auth");
  const realTempSubsDir = path.resolve(REPO_ROOT, "temp_submissions");

  const realDbBefore = sha256OrNull(realDbPath);
  const realGuardBefore = sha256OrNull(realGuardPath);
  const realBackupsBefore = listDirSnapshot(realBackupsDir);
  const realPwAuthBefore = listDirSnapshot(realPlaywrightAuthDir);
  const realTempSubsBefore = listDirSnapshot(realTempSubsDir);

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-phase0-sqlite-backup-"));
  const tempDataDir = path.join(tempRoot, "data");
  const tempDbPath = path.join(tempDataDir, "mindx_bot.db");
  const tempPwAuthDir = path.join(tempRoot, "playwright-auth");
  const tempSubsDir = path.join(tempRoot, "temp_submissions");
  fs.mkdirSync(tempDataDir, { recursive: true });

  // Configure 100% isolated environment BEFORE importing app modules
  process.env.MINDX_DATA_DIR = tempDataDir;
  process.env.MINDX_DB_PATH = tempDbPath;
  process.env.ALLOWED_LOCAL_DIRS = tempRoot;
  process.env.MINDX_PLAYWRIGHT_AUTH_DIR = tempPwAuthDir;
  process.env.MINDX_TEMP_SUBMISSIONS_DIR = tempSubsDir;

  const backupMod = await import("../src/lib/db/sqlite-backup");
  const browserMod = await import("../src/lib/playwright/browser-manager");
  const apiRouteMod = await import("../src/app/api/system/db-backup/route");

  try {
    // -------------------------------------------------------------------------
    // [T01] BrowserManager env override isolation & security guards
    // -------------------------------------------------------------------------
    console.log("-> [T01] Testing BrowserManager MINDX_PLAYWRIGHT_AUTH_DIR & MINDX_TEMP_SUBMISSIONS_DIR...");
    assert.equal(
      path.resolve(browserMod.resolvePlaywrightAuthDir()),
      path.resolve(tempPwAuthDir),
      "MINDX_PLAYWRIGHT_AUTH_DIR override must resolve to isolated temp dir"
    );
    assert.equal(
      path.resolve(browserMod.resolveTempSubmissionsDir()),
      path.resolve(tempSubsDir),
      "MINDX_TEMP_SUBMISSIONS_DIR override must resolve to isolated temp dir"
    );
    assert.equal(
      path.resolve(browserMod.browserManager.getProfileDir()),
      path.resolve(tempPwAuthDir)
    );
    assert.equal(
      path.resolve(browserMod.browserManager.getDownloadDir()),
      path.resolve(tempSubsDir)
    );

    // Unset falls back identically to ./playwright-auth and ./temp_submissions
    delete process.env.MINDX_PLAYWRIGHT_AUTH_DIR;
    delete process.env.MINDX_TEMP_SUBMISSIONS_DIR;
    assert.equal(
      path.resolve(browserMod.resolvePlaywrightAuthDir()),
      path.resolve(REPO_ROOT, "playwright-auth")
    );
    assert.equal(
      path.resolve(browserMod.resolveTempSubmissionsDir()),
      path.resolve(REPO_ROOT, "temp_submissions")
    );

    // Reject bare os.tmpdir(), /etc, null bytes, and dangling symlinks
    process.env.MINDX_PLAYWRIGHT_AUTH_DIR = os.tmpdir();
    assert.throws(() => browserMod.resolvePlaywrightAuthDir(), /Security Exception/);

    process.env.MINDX_PLAYWRIGHT_AUTH_DIR = "/etc/passwd";
    assert.throws(() => browserMod.resolvePlaywrightAuthDir(), /Security Exception/);

    process.env.MINDX_TEMP_SUBMISSIONS_DIR = "/var/mindx-disallowed-dir";
    assert.throws(() => browserMod.resolveTempSubmissionsDir(), /Security Exception/);

    const liveSymlinkEscape = path.join(tempRoot, "live-etc-link");
    const isWin32 = process.platform === "win32";
    const winOutsideDir = process.env.SystemRoot || "C:\\Windows";
    if (isWin32) {
      fs.symlinkSync(winOutsideDir, liveSymlinkEscape, "junction");
    } else {
      fs.symlinkSync("/etc", liveSymlinkEscape);
    }
    try {
      process.env.MINDX_TEMP_SUBMISSIONS_DIR = liveSymlinkEscape;
      assert.throws(() => browserMod.resolveTempSubmissionsDir(), /Security Exception/);
    } finally {
      if (isWin32) {
        fs.rmdirSync(liveSymlinkEscape);
      } else {
        fs.unlinkSync(liveSymlinkEscape);
      }
    }

    const danglingBrowserLink = path.join(tempRoot, "dangling-pw-link");
    if (isWin32) {
      // On non-elevated Windows, test dangling link rejection via a real dangling directory junction
      // (creating a junction requires no Administrator privilege; fall back gracefully only on EPERM).
      let danglingLinkCreated = false;
      let danglingIsJunction = false;
      try {
        fs.symlinkSync("/etc/nonexistent-mindx-target", danglingBrowserLink);
        danglingLinkCreated = true;
      } catch (err: any) {
        if (err?.code !== "EPERM") throw err;
        const ephemeralTarget = path.join(tempRoot, "ephemeral-dangling-target");
        fs.mkdirSync(ephemeralTarget);
        try {
          fs.symlinkSync(ephemeralTarget, danglingBrowserLink, "junction");
          danglingLinkCreated = true;
          danglingIsJunction = true;
        } catch (jErr: any) {
          if (jErr?.code !== "EPERM") throw jErr;
        } finally {
          fs.rmdirSync(ephemeralTarget);
        }
      }
      if (danglingLinkCreated) {
        try {
          process.env.MINDX_PLAYWRIGHT_AUTH_DIR = danglingBrowserLink;
          assert.throws(() => browserMod.resolvePlaywrightAuthDir(), /Security Exception/);
        } finally {
          if (danglingIsJunction) {
            fs.rmdirSync(danglingBrowserLink);
          } else {
            fs.unlinkSync(danglingBrowserLink);
          }
        }
      }
    } else {
      fs.symlinkSync("/etc/nonexistent-mindx-target", danglingBrowserLink);
      try {
        process.env.MINDX_PLAYWRIGHT_AUTH_DIR = danglingBrowserLink;
        assert.throws(() => browserMod.resolvePlaywrightAuthDir(), /Security Exception/);
      } finally {
        fs.unlinkSync(danglingBrowserLink);
      }
    }

    // Restore isolated overrides
    process.env.MINDX_PLAYWRIGHT_AUTH_DIR = tempPwAuthDir;
    process.env.MINDX_TEMP_SUBMISSIONS_DIR = tempSubsDir;
    console.log("   [PASS] [T01] BrowserManager env overrides & fail-closed guards verified.");

    // -------------------------------------------------------------------------
    // [T02] Read-only pre-migration backup NEVER creates missing file or runs getDb()
    // -------------------------------------------------------------------------
    console.log("-> [T02] Testing backupDatabaseReadOnlyPreMigration on missing & legacy DBs...");
    const missingDbPath = path.join(tempRoot, "never_existed.db");
    const preMigDir = path.join(tempRoot, "pre-mig-backups");
    await assert.rejects(
      () => backupMod.backupDatabaseReadOnlyPreMigration(missingDbPath, preMigDir),
      /Không tìm thấy|ENOENT/i
    );
    assert.equal(
      fs.existsSync(missingDbPath),
      false,
      "backupDatabaseReadOnlyPreMigration must NEVER create missing DB file"
    );

    // Create a minimal legacy DB with only 1 custom table (not app schema) and verify
    // backupDatabaseReadOnlyPreMigration does NOT add app tables (proving getDb() was NEVER called!)
    const legacyDbPath = path.join(tempRoot, "legacy_v1.db");
    const legacyWriter = new Database(legacyDbPath);
    legacyWriter.exec(`
      CREATE TABLE legacy_only (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
      INSERT INTO legacy_only (label) VALUES ('before-migration');
    `);
    legacyWriter.close();
    const legacyShaBefore = sha256File(legacyDbPath);

    const preMigRes = await backupMod.backupDatabaseReadOnlyPreMigration(legacyDbPath, preMigDir);
    assert.equal(preMigRes.metadata.backupKind, "READONLY_PRE_MIGRATION");
    assert.deepEqual(Object.keys(preMigRes.metadata.tables), ["legacy_only"]);
    assert.equal(preMigRes.metadata.tables.legacy_only, 1);
    assert.equal(preMigRes.metadata.totalRows, 1);
    assert.equal(
      sha256File(legacyDbPath),
      legacyShaBefore,
      "Read-only pre-migration backup must NOT modify source DB bytes or run migrations"
    );

    // P2-10c: Quiescent WAL-mode DB (closed cleanly -> -wal and -shm ABSENT on disk)
    // backupDatabaseReadOnlyPreMigration MUST NOT create absent -wal/-shm sidecars!
    const quiescentWalPath = path.join(tempRoot, "quiescent_wal.db");
    const qWalWriter = new Database(quiescentWalPath);
    qWalWriter.pragma("journal_mode = WAL");
    qWalWriter.exec(`
      CREATE TABLE wal_items (id INTEGER PRIMARY KEY, val TEXT NOT NULL);
      INSERT INTO wal_items (val) VALUES ('quiescent-row-1');
    `);
    qWalWriter.close();
    assert.equal(fs.existsSync(`${quiescentWalPath}-wal`), false, "Precondition: -wal absent");
    assert.equal(fs.existsSync(`${quiescentWalPath}-shm`), false, "Precondition: -shm absent");
    const qWalShaBefore = sha256File(quiescentWalPath);

    const qWalPreMig = await backupMod.backupDatabaseReadOnlyPreMigration(quiescentWalPath, preMigDir);
    assert.equal(qWalPreMig.metadata.tables.wal_items, 1);
    assert.equal(
      fs.existsSync(`${quiescentWalPath}-wal`),
      false,
      "P2-10c: Pre-migration RO backup MUST NOT create absent -wal sidecar"
    );
    assert.equal(
      fs.existsSync(`${quiescentWalPath}-shm`),
      false,
      "P2-10c: Pre-migration RO backup MUST NOT create absent -shm sidecar"
    );
    assert.equal(sha256File(quiescentWalPath), qWalShaBefore);

    // Also verify readDbOutboundWatermarksReadOnly does NOT create absent -wal/-shm sidecars!
    const qWatermarks = backupMod.readDbOutboundWatermarksReadOnly({ dbPath: quiescentWalPath });
    assert.equal(qWatermarks.emailAuditMaxId, 0);
    assert.equal(fs.existsSync(`${quiescentWalPath}-wal`), false);
    assert.equal(fs.existsSync(`${quiescentWalPath}-shm`), false);

    // P2-10c part 2: When -wal DOES exist (active WAL writer with uncommitted checkpoint),
    // backupDatabaseReadOnlyPreMigration still captures all WAL rows cleanly!
    const activeWalWriter = new Database(quiescentWalPath);
    activeWalWriter.pragma("wal_autocheckpoint = 0");
    activeWalWriter.prepare("INSERT INTO wal_items (val) VALUES (?)").run("active-wal-row-2");
    assert.equal(fs.existsSync(`${quiescentWalPath}-wal`), true);
    const activeWalPreMig = await backupMod.backupDatabaseReadOnlyPreMigration(
      quiescentWalPath,
      preMigDir
    );
    assert.equal(
      activeWalPreMig.metadata.tables.wal_items,
      2,
      "P2-10c: Active WAL pre-migration backup must capture uncommitted WAL row"
    );
    activeWalWriter.close();
    console.log(
      "   [PASS] [T02] Read-only pre-migration backup verified (0 file creation, 0 migration, 0 absent WAL sidecars, active WAL captured)."
    );

    // -------------------------------------------------------------------------
    // [T03] WAL uncommitted checkpoint: raw copy sees 0 new rows while online .backup() sees 1 new row
    // -------------------------------------------------------------------------
    console.log("-> [T03] Testing WAL uncommitted checkpoint (PRAGMA wal_autocheckpoint=0)...");
    const liveDb = new Database(tempDbPath);
    liveDb.pragma("journal_mode = WAL");
    liveDb.pragma("foreign_keys = ON");
    liveDb.pragma("wal_autocheckpoint = 0");
    liveDb.exec(`
      CREATE TABLE parents (
        id INTEGER PRIMARY KEY,
        code TEXT NOT NULL UNIQUE
      );
      CREATE TABLE children (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER NOT NULL REFERENCES parents(id),
        note TEXT NOT NULL
      );
      INSERT INTO parents (id, code) VALUES (1, 'VT-C4K-TEST01');
    `);
    // Force baseline checkpoint so main .db has 1 parent & 0 children
    liveDb.pragma("wal_checkpoint(TRUNCATE)");

    // Insert 1 new child row ONLY into WAL (uncheckpointed because wal_autocheckpoint=0)
    liveDb.prepare("INSERT INTO children (parent_id, note) VALUES (?, ?)").run(1, "wal-only-row");

    // Confirm raw file copy of main .db misses the WAL row (sees 0 rows in children)
    const rawCopyPath = path.join(tempRoot, "raw_copy_without_wal.db");
    fs.copyFileSync(tempDbPath, rawCopyPath);
    const rawCopyDb = new Database(rawCopyPath, { readonly: true, fileMustExist: true });
    const rawChildCount = (
      rawCopyDb.prepare("SELECT COUNT(*) AS cnt FROM children").get() as { cnt: number }
    ).cnt;
    rawCopyDb.close();
    assert.equal(
      rawChildCount,
      0,
      "Raw file copy without WAL must see 0 uncommitted-checkpoint rows"
    );

    // Online hot backup MUST capture the 1 new row from WAL!
    const walBackup = await backupMod.createHotSqliteBackup({ label: "wal-test" });
    assert.equal(walBackup.metadata.integrityCheck, "ok");
    assert.equal(walBackup.metadata.foreignKeyViolations, 0);
    assert.equal(walBackup.metadata.tables.parents, 1);
    assert.equal(walBackup.metadata.tables.children, 1, "Online .backup() must see 1 WAL row");
    assert.equal(walBackup.metadata.totalRows, 2);

    // Post-write isolation: mutate live DB AFTER backup -> backup file must remain unchanged
    const backupShaAfterCreate = sha256File(walBackup.backupPath);
    liveDb.prepare("INSERT INTO children (parent_id, note) VALUES (?, ?)").run(1, "post-backup-row");
    assert.equal(
      sha256File(walBackup.backupPath),
      backupShaAfterCreate,
      "Post-backup live writes must not mutate previously published backup"
    );
    const verifyWalBackupDb = new Database(walBackup.backupPath, {
      readonly: true,
      fileMustExist: true,
    });
    const postWriteBackupChildCount = (
      verifyWalBackupDb.prepare("SELECT COUNT(*) AS cnt FROM children").get() as { cnt: number }
    ).cnt;
    verifyWalBackupDb.close();
    assert.equal(postWriteBackupChildCount, 1, "Earlier backup must still have 1 child row");
    console.log("   [PASS] [T03] WAL hot backup & post-write isolation verified.");

    // -------------------------------------------------------------------------
    // [T04] Two concurrent same-second backups never collide
    // -------------------------------------------------------------------------
    console.log("-> [T04] Testing two concurrent same-second hot backups...");
    const [concA, concB] = await Promise.all([
      backupMod.createHotSqliteBackup({ label: "conc" }),
      backupMod.createHotSqliteBackup({ label: "conc" }),
    ]);
    assert.notEqual(concA.fileName, concB.fileName, "Concurrent backups must get unique filenames");
    assert.equal(fs.existsSync(concA.backupPath), true);
    assert.equal(fs.existsSync(concA.metaPath), true);
    assert.equal(fs.existsSync(concB.backupPath), true);
    assert.equal(fs.existsSync(concB.metaPath), true);
    assert.equal(concA.metadata.tables.children, 2);
    assert.equal(concB.metadata.tables.children, 2);
    console.log("   [PASS] [T04] Concurrent same-second backups verified.");

    // -------------------------------------------------------------------------
    // [T05] Restore drill verifies row counts & integrity without touching live DB
    // -------------------------------------------------------------------------
    console.log("-> [T05] Testing isolated restore drill without touching live DB...");
    liveDb.pragma("wal_checkpoint(TRUNCATE)");
    liveDb.close();

    const liveShaBeforeDrill = sha256File(tempDbPath);
    const liveMtimeBeforeDrill = fs.statSync(tempDbPath).mtimeMs;
    const drillOk = await backupMod.runSqliteRestoreDrill(concA.fileName);
    assert.equal(drillOk.ok, true, `Expected restore drill PASS, got: ${drillOk.error}`);
    assert.equal(drillOk.sha256, concA.metadata.sha256);
    assert.equal(drillOk.integrityCheck, "ok");
    assert.equal(drillOk.foreignKeyViolations, 0);
    assert.equal(drillOk.tableCount, 2);
    assert.equal(drillOk.totalRows, 3);
    assert.equal(drillOk.tables?.parents, 1);
    assert.equal(drillOk.tables?.children, 2);
    assert.equal(drillOk.drillTempDirCleaned, true);
    assert.equal(sha256File(tempDbPath), liveShaBeforeDrill, "Restore drill must NEVER modify live DB");
    assert.equal(fs.statSync(tempDbPath).mtimeMs, liveMtimeBeforeDrill);
    console.log("   [PASS] [T05] Isolated restore drill verified (0 touches on live DB).");

    // -------------------------------------------------------------------------
    // [T06] Path traversal, symlink, tampered SHA-256, missing/corrupt meta & corrupt DB rejection
    // -------------------------------------------------------------------------
    console.log("-> [T06] Testing path traversal, symlink, tampered SHA-256, missing/corrupt meta & corrupt DB...");
    const backupDir = backupMod.resolveBackupDir();

    // 6a. Path traversal & invalid names
    for (const badName of [
      "../mindx_bot.db",
      "..\\mindx_bot.db",
      "sub/evil.db",
      "bad\0name.db",
      ".hidden.db",
      "incomplete.db.tmp",
      "",
    ]) {
      const res = await backupMod.runSqliteRestoreDrill(badName);
      assert.equal(res.ok, false, `Path '${badName}' must be rejected`);
      assert.equal(res.errorCode, "INVALID_FILENAME");
    }

    // 6b. Symlink / junction rejection on .db and .meta.json
    const outsideTarget = path.join(tempRoot, "outside_secret.db");
    fs.copyFileSync(concA.backupPath, outsideTarget);
    const symDbName = "symlink_attack.db";
    const symDbPath = path.join(backupDir, symDbName);
    let symLinkCreated = false;
    let symLinkIsJunction = false;
    try {
      fs.symlinkSync(outsideTarget, symDbPath);
      symLinkCreated = true;
    } catch (err: any) {
      if (process.platform !== "win32" || err?.code !== "EPERM") {
        throw err;
      }
      // On non-elevated Windows, file symlinks throw EPERM — test real directory junction rejection instead!
      try {
        fs.symlinkSync(winOutsideDir, symDbPath, "junction");
        symLinkCreated = true;
        symLinkIsJunction = true;
      } catch (jErr: any) {
        if (jErr?.code !== "EPERM") throw jErr;
      }
    }

    // listSqliteBackups must also skip symlinks/junctions & incomplete .tmp files
    fs.writeFileSync(path.join(backupDir, ".tmp-inprogress.db.tmp"), "partial");
    fs.writeFileSync(path.join(backupDir, "partial_artifact.db.tmp"), "partial");
    try {
      if (symLinkCreated) {
        fs.copyFileSync(concA.metaPath, path.join(backupDir, `${symDbName}.meta.json`));
        const symRes = await backupMod.runSqliteRestoreDrill(symDbName);
        assert.equal(symRes.ok, false);
        assert.equal(symRes.errorCode, "SYMLINK_REJECTED");
      }
      const listedWithNoise = backupMod.listSqliteBackups();
      assert.equal(
        listedWithNoise.some((e) => e.fileName === symDbName || e.fileName.endsWith(".tmp")),
        false,
        "listSqliteBackups must skip symlinks and .tmp files"
      );
    } finally {
      if (symLinkCreated) {
        if (symLinkIsJunction) {
          fs.rmdirSync(symDbPath);
        } else {
          fs.unlinkSync(symDbPath);
        }
      }
      const symMetaPath = path.join(backupDir, `${symDbName}.meta.json`);
      if (fs.existsSync(symMetaPath)) {
        fs.unlinkSync(symMetaPath);
      }
    }

    // 6c. Missing metadata
    const missingMetaName = "missing_meta_case.db";
    fs.copyFileSync(concA.backupPath, path.join(backupDir, missingMetaName));
    const missingMetaEntry = backupMod
      .listSqliteBackups()
      .find((e) => e.fileName === missingMetaName);
    assert.ok(missingMetaEntry);
    assert.equal(missingMetaEntry.metaStatus, "MISSING");
    assert.equal(missingMetaEntry.valid, false);
    const missingMetaDrill = await backupMod.runSqliteRestoreDrill(missingMetaName);
    assert.equal(missingMetaDrill.ok, false);
    assert.equal(missingMetaDrill.errorCode, "META_MISSING");
    fs.unlinkSync(path.join(backupDir, missingMetaName));

    // 6d. Corrupted metadata JSON
    const corruptMetaName = "corrupt_meta_case.db";
    fs.copyFileSync(concA.backupPath, path.join(backupDir, corruptMetaName));
    fs.writeFileSync(path.join(backupDir, `${corruptMetaName}.meta.json`), "{not-json", "utf8");
    const corruptMetaEntry = backupMod
      .listSqliteBackups()
      .find((e) => e.fileName === corruptMetaName);
    assert.ok(corruptMetaEntry);
    assert.equal(corruptMetaEntry.metaStatus, "CORRUPT");
    assert.equal(corruptMetaEntry.valid, false);
    const corruptMetaDrill = await backupMod.runSqliteRestoreDrill(corruptMetaName);
    assert.equal(corruptMetaDrill.ok, false);
    assert.equal(corruptMetaDrill.errorCode, "META_CORRUPT");
    fs.unlinkSync(path.join(backupDir, corruptMetaName));
    fs.unlinkSync(path.join(backupDir, `${corruptMetaName}.meta.json`));

    // 6e. Tampered backup file (SHA-256 mismatch)
    const tamperedName = "tampered_sha_case.db";
    const tamperedDbPath = path.join(backupDir, tamperedName);
    fs.copyFileSync(concA.backupPath, tamperedDbPath);
    const tamperedMeta = { ...concA.metadata, fileName: tamperedName };
    fs.writeFileSync(
      path.join(backupDir, `${tamperedName}.meta.json`),
      JSON.stringify(tamperedMeta, null, 2),
      "utf8"
    );
    // Flip 1 byte in the middle of the backup file (keeping same size!)
    const buf = fs.readFileSync(tamperedDbPath);
    buf[buf.length - 1] = buf[buf.length - 1] ^ 0xff;
    fs.writeFileSync(tamperedDbPath, buf);
    const tamperedDrill = await backupMod.runSqliteRestoreDrill(tamperedName);
    assert.equal(tamperedDrill.ok, false);
    assert.equal(tamperedDrill.errorCode, "SHA256_MISMATCH");
    fs.unlinkSync(tamperedDbPath);
    fs.unlinkSync(path.join(backupDir, `${tamperedName}.meta.json`));

    // 6f. Corrupt non-SQLite DB even with matching forged SHA-256 -> INTEGRITY_FAILED
    const corruptSqlName = "corrupt_sqlite_forged_sha.db";
    const corruptSqlPath = path.join(backupDir, corruptSqlName);
    const garbage = Buffer.from("THIS IS NOT A VALID SQLITE DATABASE FILE AT ALL!!!");
    fs.writeFileSync(corruptSqlPath, garbage);
    const forgedMeta = {
      ...concA.metadata,
      fileName: corruptSqlName,
      sizeBytes: garbage.length,
      sha256: crypto.createHash("sha256").update(garbage).digest("hex"),
    };
    fs.writeFileSync(
      path.join(backupDir, `${corruptSqlName}.meta.json`),
      JSON.stringify(forgedMeta, null, 2),
      "utf8"
    );
    const forgedDrill = await backupMod.runSqliteRestoreDrill(corruptSqlName);
    assert.equal(forgedDrill.ok, false);
    assert.equal(forgedDrill.errorCode, "INTEGRITY_FAILED");
    fs.unlinkSync(corruptSqlPath);
    fs.unlinkSync(path.join(backupDir, `${corruptSqlName}.meta.json`));

    // 6g. Metadata row-count mismatch (forged meta claiming wrong row count) -> SCHEMA_OR_ROWCOUNT_MISMATCH
    const rowMismatchName = "rowcount_mismatch_case.db";
    const rowMismatchPath = path.join(backupDir, rowMismatchName);
    fs.copyFileSync(concA.backupPath, rowMismatchPath);
    const badRowMeta = {
      ...concA.metadata,
      fileName: rowMismatchName,
      tables: { parents: 1, children: 99 },
      totalRows: 100,
    };
    fs.writeFileSync(
      path.join(backupDir, `${rowMismatchName}.meta.json`),
      JSON.stringify(badRowMeta, null, 2),
      "utf8"
    );
    const rowMismatchDrill = await backupMod.runSqliteRestoreDrill(rowMismatchName);
    assert.equal(rowMismatchDrill.ok, false);
    assert.equal(rowMismatchDrill.errorCode, "SCHEMA_OR_ROWCOUNT_MISMATCH");
    fs.unlinkSync(rowMismatchPath);
    fs.unlinkSync(path.join(backupDir, `${rowMismatchName}.meta.json`));
    console.log("   [PASS] [T06] Path traversal, symlink, checksum, metadata, integrity & rowcount checks verified.");

    // -------------------------------------------------------------------------
    // [T07] Retention pruning ONLY after valid publish (failed FK/corrupt backup must NOT prune!)
    // -------------------------------------------------------------------------
    console.log("-> [T07] Testing retention pruning only after valid publish...");
    // Currently we have 3 valid backups (walBackup, concA, concB).
    // Create a 4th valid backup with keep=2 -> should prune down to 2 valid backups.
    const keptLatest = await backupMod.createHotSqliteBackup({ keep: 2, label: "retain" });
    assert.equal(keptLatest.prunedFiles.length, 2, "Should prune 2 oldest backups when keep=2");
    const afterPrune = backupMod.listSqliteBackups();
    assert.equal(afterPrune.length, 2, "Exactly 2 backups must remain after keep=2 prune");
    assert.equal(
      afterPrune.some((b) => b.fileName === keptLatest.fileName),
      true,
      "Newly published backup must be preserved"
    );

    // Now test a DB with a foreign key violation -> backup MUST fail AND must NOT prune existing 2 backups!
    const badFkDbPath = path.join(tempRoot, "bad_fk.db");
    const badFkDb = new Database(badFkDbPath);
    badFkDb.pragma("foreign_keys = OFF");
    badFkDb.exec(`
      CREATE TABLE p (id INTEGER PRIMARY KEY);
      CREATE TABLE c (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p(id));
      INSERT INTO c (id, pid) VALUES (1, 999);
    `);
    badFkDb.close();

    await assert.rejects(
      () => backupMod.createHotSqliteBackup({ dbPath: badFkDbPath, backupDir, keep: 1 }),
      /foreign_key_check/i,
      "Backup of DB with FK violations must fail before publish"
    );
    const afterFailedBackup = backupMod.listSqliteBackups();
    assert.equal(
      afterFailedBackup.length,
      2,
      "Failed backup MUST NOT prune existing valid backups!"
    );

    // Also test corrupt source DB file -> fails before publish & does NOT prune existing backups
    const corruptSourcePath = path.join(tempRoot, "corrupt_source.db");
    fs.writeFileSync(corruptSourcePath, "not-a-sqlite-db-file", "utf8");
    await assert.rejects(
      () => backupMod.createHotSqliteBackup({ dbPath: corruptSourcePath, backupDir, keep: 1 }),
      /not a database|integrity_check|SQLITE_NOTADB/i
    );
    assert.equal(
      backupMod.listSqliteBackups().length,
      2,
      "Corrupt source backup MUST NOT prune existing valid backups!"
    );

    // P2-10a: Invalid/corrupt `.db` files MUST NEVER count toward `keep` or evict valid backups!
    const validBeforeCorruptNoise = backupMod.listSqliteBackups().filter((b) => b.valid);
    assert.equal(validBeforeCorruptNoise.length, 2);
    const plantedInvalidNames = [
      "zzz_corrupt_noise_1.db",
      "zzz_corrupt_noise_2.db",
      "zzz_corrupt_noise_3.db",
    ];
    for (const invName of plantedInvalidNames) {
      fs.writeFileSync(path.join(backupDir, invName), "CORRUPT_NOT_SQLITE", "utf8");
      fs.writeFileSync(path.join(backupDir, `${invName}.meta.json`), "{broken-meta", "utf8");
    }
    const thirdValidWithNoise = await backupMod.createHotSqliteBackup({ keep: 3, label: "keep-valid" });
    const validAfterNoise = backupMod.listSqliteBackups().filter((b) => b.valid);
    assert.equal(
      validAfterNoise.length,
      3,
      `P2-10a: Must retain all 3 valid backups despite 3 corrupt .db files, got ${validAfterNoise.length}`
    );
    assert.equal(
      thirdValidWithNoise.prunedFiles.length,
      0,
      "P2-10a: Must not evict any valid backup when valid count == keep"
    );
    for (const invName of plantedInvalidNames) {
      fs.unlinkSync(path.join(backupDir, invName));
      fs.unlinkSync(path.join(backupDir, `${invName}.meta.json`));
    }

    // P2-10b: Concurrent same-second backup+prune serialized via mutex (6 parallel calls with keep=2)
    const mutexBackupDir = path.join(tempRoot, "mutex-backups");
    const parallelResults = await Promise.all(
      Array.from({ length: 6 }, (_, idx) =>
        backupMod.createHotSqliteBackup({
          backupDir: mutexBackupDir,
          keep: 2,
          label: `p${idx + 1}`,
        })
      )
    );
    const uniqueNames = new Set(parallelResults.map((r) => r.fileName));
    assert.equal(uniqueNames.size, 6, "P2-10b: All 6 parallel calls must produce unique filenames");
    const remainingMutexBackups = backupMod.listSqliteBackups({ backupDir: mutexBackupDir });
    assert.equal(
      remainingMutexBackups.filter((b) => b.valid).length,
      2,
      "P2-10b: Serialized mutex must leave exactly keep=2 valid backups on disk"
    );
    const remainingNames = new Set(remainingMutexBackups.map((b) => b.fileName));
    assert.equal(
      remainingNames.has(parallelResults[4].fileName) &&
        remainingNames.has(parallelResults[5].fileName),
      true,
      "P2-10b: Serialized mutex must retain the exact 2 newest published backups"
    );
    const strayTmpInMutex = fs
      .readdirSync(mutexBackupDir)
      .filter((f) => f.endsWith(".tmp") || f.startsWith(".tmp-"));
    assert.equal(strayTmpInMutex.length, 0, "P2-10b: Zero stray .tmp files after concurrent backups");
    console.log(
      "   [PASS] [T07] Retention pruning verified (valid-only retention, fail-safe publish, concurrent mutex)."
    );

    // -------------------------------------------------------------------------
    // [T08] outbound_dispatch_guard.json fail-closed protection (P2-11a & P2-11b)
    // -------------------------------------------------------------------------
    console.log("-> [T08] Testing outbound_dispatch_guard.json fail-closed protection...");
    // 8a. Missing guard file -> fail-closed on BOTH assert AND recordOutboundDispatchWatermark (P2-11a)!
    const missingRead = backupMod.readOutboundDispatchGuard();
    assert.equal(missingRead.status, "MISSING");
    assert.throws(
      () => backupMod.assertOutboundDispatchAllowed({ emailAuditMaxId: 0, emailAuditCount: 0 }),
      (err: unknown) =>
        err instanceof backupMod.OutboundDispatchLockedError && err.status === "MISSING"
    );
    assert.throws(
      () =>
        backupMod.recordOutboundDispatchWatermark({
          emailAuditMaxId: 1,
          emailAuditCount: 1,
        }),
      (err: unknown) =>
        err instanceof backupMod.OutboundDispatchLockedError && err.status === "MISSING",
      "P2-11a: recordOutboundDispatchWatermark must fail closed when guard file is MISSING"
    );
    assert.equal(
      backupMod.readOutboundDispatchGuard().status,
      "MISSING",
      "P2-11a: Failed record on missing guard must NOT silently create guard file"
    );

    // 8b. Explicit initialization -> succeeds once, rejects duplicate init, enables monotonic record
    const initialized = backupMod.initializeOutboundDispatchGuard({
      initializedBy: "operator-setup",
      confirmInitialized: true,
      watermarks: { emailAuditMaxId: 0, emailAuditCount: 0 },
    });
    assert.equal(initialized.locked, false);
    assert.equal(initialized.reconciledBy, "operator-setup");
    assert.throws(
      () =>
        backupMod.initializeOutboundDispatchGuard({
          initializedBy: "operator-setup-2",
          confirmInitialized: true,
        }),
      /đã tồn tại/i
    );

    const recorded = backupMod.recordOutboundDispatchWatermark({
      emailAuditMaxId: 12,
      emailAuditCount: 12,
      emailLastDispatchedAt: "2026-12-26T04:00:00.000Z",
      formSubmissionMaxId: 5,
      formSubmissionCount: 5,
      formLastSubmittedAt: "2026-12-26T04:10:00.000Z",
    });
    assert.equal(recorded.locked, false);
    assert.equal(recorded.watermarks.emailAuditMaxId, 12);
    assert.equal(recorded.watermarks.formSubmissionMaxId, 5);

    const allowedState = backupMod.assertOutboundDispatchAllowed({
      emailAuditMaxId: 12,
      emailAuditCount: 12,
      formSubmissionMaxId: 5,
      formSubmissionCount: 5,
    });
    assert.equal(allowedState.locked, false);

    // Monotonicity: stale writer trying to lower watermark must NOT reduce guard watermark
    const monoState = backupMod.recordOutboundDispatchWatermark({
      emailAuditMaxId: 3,
      emailAuditCount: 3,
    });
    assert.equal(monoState.watermarks.emailAuditMaxId, 12);
    assert.equal(monoState.watermarks.emailAuditCount, 12);

    // 8c. DB watermark lagging behind guard (simulating restored older DB!) -> FAIL CLOSED!
    assert.throws(
      () =>
        backupMod.assertOutboundDispatchAllowed({
          emailAuditMaxId: 10,
          emailAuditCount: 10,
          formSubmissionMaxId: 5,
          formSubmissionCount: 5,
        }),
      (err: unknown) =>
        err instanceof backupMod.OutboundDispatchLockedError && err.status === "WATERMARK_LAG"
    );

    // 8d. Restore lock active -> FAIL CLOSED even if DB watermarks match!
    const locked = backupMod.lockOutboundDispatchForRestore({
      reason: "Khôi phục từ bản sao lưu cũ",
      restoredFromBackup: keptLatest.fileName,
    });
    assert.equal(locked.locked, true);
    assert.throws(
      () =>
        backupMod.assertOutboundDispatchAllowed({
          emailAuditMaxId: 12,
          emailAuditCount: 12,
          formSubmissionMaxId: 5,
          formSubmissionCount: 5,
        }),
      (err: unknown) =>
        err instanceof backupMod.OutboundDispatchLockedError && err.status === "LOCKED"
    );

    // 8e. P2-11b: Reject silent watermark regression (12 -> 10) during reconcileAndUnlockOutboundDispatch!
    assert.throws(
      () =>
        backupMod.reconcileAndUnlockOutboundDispatch({
          reconciledBy: "operator-test",
          confirmReconciled: true,
          watermarks: {
            emailAuditMaxId: 10,
            emailAuditCount: 10,
            formSubmissionMaxId: 5,
            formSubmissionCount: 5,
          },
        }),
      (err: unknown) =>
        err instanceof backupMod.OutboundDispatchLockedError && err.status === "WATERMARK_LAG",
      "P2-11b: Silent watermark regression on unlock must be rejected"
    );
    // Guard must STILL be locked with high-water mark 12 preserved!
    const stillLocked = backupMod.readOutboundDispatchGuard();
    assert.equal(stillLocked.state?.locked, true);
    assert.equal(stillLocked.state?.watermarks.emailAuditMaxId, 12);

    // Partial reset flags (missing confirmDbWatermarkReconciliation / reason) must also fail!
    assert.throws(
      () =>
        backupMod.reconcileAndUnlockOutboundDispatch({
          reconciledBy: "operator-test",
          confirmReconciled: true,
          allowWatermarkRegressionReset: true,
          watermarks: { emailAuditMaxId: 10, emailAuditCount: 10 },
        }),
      (err: unknown) =>
        err instanceof backupMod.OutboundDispatchLockedError && err.status === "WATERMARK_LAG"
    );

    // Even with explicit reset flags, cannot reset BELOW actual live DB audit table rows!
    const liveAuditDbPath = path.join(tempRoot, "live_audit_guard_check.db");
    const liveAuditDb = new Database(liveAuditDbPath);
    liveAuditDb.exec(`
      CREATE TABLE admin_email_audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT);
      INSERT INTO admin_email_audit_logs (status) VALUES ('SENT'),('SENT'),('SENT'),('SENT'),('SENT'),('SENT'),('SENT'),('SENT'),('SENT'),('SENT'),('SENT');
    `);
    liveAuditDb.close();
    assert.throws(
      () =>
        backupMod.reconcileAndUnlockOutboundDispatch(
          {
            reconciledBy: "operator-test",
            confirmReconciled: true,
            allowWatermarkRegressionReset: true,
            confirmDbWatermarkReconciliation: true,
            regressionResetReason: "Attempt below live DB",
            watermarks: { emailAuditMaxId: 10, emailAuditCount: 10 },
          },
          { dbPath: liveAuditDbPath, dataDir: tempDataDir }
        ),
      (err: unknown) =>
        err instanceof backupMod.OutboundDispatchLockedError && err.status === "WATERMARK_LAG",
      "P2-11b: Explicit reset below actual live DB rows must be rejected"
    );

    // Explicit reset WITH full confirmation when restored DB genuinely matches (<= target) succeeds!
    const unlockedWithExplicitReset = backupMod.reconcileAndUnlockOutboundDispatch({
      reconciledBy: "operator-test",
      confirmReconciled: true,
      allowWatermarkRegressionReset: true,
      confirmDbWatermarkReconciliation: true,
      regressionResetReason: "Verified post-restore DB watermarks manually",
      watermarks: {
        emailAuditMaxId: 10,
        emailAuditCount: 10,
        formSubmissionMaxId: 5,
        formSubmissionCount: 5,
      },
    });
    assert.equal(unlockedWithExplicitReset.locked, false);
    assert.equal(unlockedWithExplicitReset.reconciledBy, "operator-test");
    assert.equal(unlockedWithExplicitReset.watermarks.emailAuditMaxId, 10);
    assert.equal(unlockedWithExplicitReset.watermarks.formSubmissionMaxId, 5);
    backupMod.assertOutboundDispatchAllowed({
      emailAuditMaxId: 10,
      emailAuditCount: 10,
      formSubmissionMaxId: 5,
      formSubmissionCount: 5,
    });

    // Normal monotonic unlock preserves omitted fields (formSubmissionMaxId stays 5, never drops to 0!)
    backupMod.lockOutboundDispatchForRestore({ reason: "Routine maintenance lock" });
    const unlockedMonotonic = backupMod.reconcileAndUnlockOutboundDispatch({
      reconciledBy: "operator-mono",
      confirmReconciled: true,
      watermarks: { emailAuditMaxId: 11, emailAuditCount: 11 },
    });
    assert.equal(unlockedMonotonic.locked, false);
    assert.equal(unlockedMonotonic.watermarks.emailAuditMaxId, 11);
    assert.equal(
      unlockedMonotonic.watermarks.formSubmissionMaxId,
      5,
      "P2-11b: Normal unlock must preserve existing high-water marks on omitted fields"
    );

    // 8f. Corrupted guard file -> FAIL CLOSED on assert AND refuses silent overwrite on recordWatermark!
    const guardFilePath = backupMod.resolveOutboundDispatchGuardPath();
    fs.writeFileSync(guardFilePath, "{corrupt json!!!", "utf8");
    assert.equal(backupMod.readOutboundDispatchGuard().status, "CORRUPT");
    assert.throws(
      () =>
        backupMod.assertOutboundDispatchAllowed({
          emailAuditMaxId: 11,
          emailAuditCount: 11,
          formSubmissionMaxId: 5,
          formSubmissionCount: 5,
        }),
      (err: unknown) =>
        err instanceof backupMod.OutboundDispatchLockedError && err.status === "CORRUPT"
    );
    assert.throws(
      () => backupMod.recordOutboundDispatchWatermark({ emailAuditMaxId: 15, emailAuditCount: 15 }),
      (err: unknown) =>
        err instanceof backupMod.OutboundDispatchLockedError && err.status === "CORRUPT"
    );
    console.log("   [PASS] [T08] outbound_dispatch_guard.json fail-closed invariants (P2-11a & P2-11b) verified.");

    // -------------------------------------------------------------------------
    // [T09] /api/system/db-backup route security, exports & end-to-end handlers
    // -------------------------------------------------------------------------
    console.log("-> [T09] Testing /api/system/db-backup route exports, local-only guard, CREATE & RESTORE_DRILL...");
    const routeExports = Object.keys(apiRouteMod).sort();
    assert.deepEqual(
      routeExports,
      ["GET", "POST", "dynamic"],
      `Route must ONLY export standard Next.js route symbols, got: ${routeExports.join(", ")}`
    );

    // Non-local request -> 403
    const remoteReq = new Request("http://evil.example.com/api/system/db-backup", {
      method: "POST",
      headers: { host: "evil.example.com", "content-type": "application/json" },
      body: JSON.stringify({ action: "CREATE" }),
    });
    const remoteRes = await apiRouteMod.POST(remoteReq);
    assert.equal(remoteRes.status, 403);

    // Local GET
    const getReq = new Request("http://127.0.0.1:3000/api/system/db-backup", {
      method: "GET",
      headers: { host: "127.0.0.1:3000" },
    });
    const getRes = await apiRouteMod.GET(getReq);
    assert.equal(getRes.status, 200);
    const getJson = await getRes.json();
    assert.equal(getJson.success, true);
    assert.equal(getJson.dbExists, true);
    assert.equal(getJson.guard.status, "CORRUPT");

    // Local POST invalid body -> 400
    const badBodyReq = new Request("http://127.0.0.1:3000/api/system/db-backup", {
      method: "POST",
      headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
      body: "[]",
    });
    assert.equal((await apiRouteMod.POST(badBodyReq)).status, 400);

    // Local POST CREATE -> 200
    const createReq = new Request("http://127.0.0.1:3000/api/system/db-backup", {
      method: "POST",
      headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
      body: JSON.stringify({ action: "CREATE", keep: 7 }),
    });
    const createRes = await apiRouteMod.POST(createReq);
    assert.equal(createRes.status, 200);
    const createJson = await createRes.json();
    assert.equal(createJson.success, true);
    assert.ok(createJson.backup?.fileName);

    // Local POST RESTORE_DRILL -> 200
    const drillReq = new Request("http://127.0.0.1:3000/api/system/db-backup", {
      method: "POST",
      headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
      body: JSON.stringify({ action: "RESTORE_DRILL", fileName: createJson.backup.fileName }),
    });
    const drillRes = await apiRouteMod.POST(drillReq);
    assert.equal(drillRes.status, 200);
    const drillJson = await drillRes.json();
    assert.equal(drillJson.success, true);
    assert.equal(drillJson.drill.ok, true);

    // Local POST RESTORE_DRILL path traversal -> 400
    const travReq = new Request("http://127.0.0.1:3000/api/system/db-backup", {
      method: "POST",
      headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
      body: JSON.stringify({ action: "RESTORE_DRILL", fileName: "../mindx_bot.db" }),
    });
    assert.equal((await apiRouteMod.POST(travReq)).status, 400);
    console.log("   [PASS] [T09] /api/system/db-backup API route verified.");

    // -------------------------------------------------------------------------
    // [T10] Zero drift on live workspace directories/files
    // -------------------------------------------------------------------------
    assert.equal(sha256OrNull(realDbPath), realDbBefore, "Real data/mindx_bot.db must be untouched");
    assert.equal(sha256OrNull(realGuardPath), realGuardBefore, "Real outbound_dispatch_guard.json must be untouched");
    assert.deepEqual(listDirSnapshot(realBackupsDir), realBackupsBefore, "Real data/backups must be untouched");
    assert.deepEqual(listDirSnapshot(realPlaywrightAuthDir), realPwAuthBefore, "Real playwright-auth must be untouched");
    assert.deepEqual(listDirSnapshot(realTempSubsDir), realTempSubsBefore, "Real temp_submissions must be untouched");

    console.log("\n✅ ALL ĐỢT 0 TESTS PASSED (10/10) — 0 REAL-DATA DRIFT!");
  } finally {
    restoreEnv(origEnv);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("\n❌ ĐỢT 0 TEST SUITE FAILED:", err);
  process.exit(1);
});
