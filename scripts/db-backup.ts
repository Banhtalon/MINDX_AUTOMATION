/**
 * CLI utility for WAL-safe SQLite Online Hot Backup, Read-Only Pre-Migration Backup,
 * and Isolated Restore Drill.
 *
 * Usage:
 *   npx tsx scripts/db-backup.ts --create [--keep 7] [--label manual] [--json]
 *   npx tsx scripts/db-backup.ts --drill [fileName] [--json]
 *   npx tsx scripts/db-backup.ts --readonly-pre-migration [--source <path>] [--dest <dir>] [--label pre-upgrade] [--json]
 *   npx tsx scripts/db-backup.ts --list [--json]
 */

import {
  backupDatabaseReadOnlyPreMigration,
  checkOutboundDispatchGuard,
  createHotSqliteBackup,
  listSqliteBackups,
  resolveActiveDbPath,
  resolveBackupDir,
  runSqliteRestoreDrill,
} from "../src/lib/db/sqlite-backup";

function parseArgs(argv: string[]) {
  let mode: "create" | "drill" | "readonly-pre-migration" | "list" | null = null;
  let keep: number | undefined;
  let label: string | undefined;
  let fileName: string | undefined;
  let sourcePath: string | undefined;
  let destDir: string | undefined;
  let jsonOutput = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--create") {
      mode = "create";
    } else if (arg === "--drill") {
      mode = "drill";
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        fileName = next;
        i += 1;
      }
    } else if (arg === "--readonly-pre-migration") {
      mode = "readonly-pre-migration";
    } else if (arg === "--list") {
      mode = "list";
    } else if (arg === "--json") {
      jsonOutput = true;
    } else if (arg === "--keep") {
      const next = argv[i + 1];
      if (!next || !/^\d+$/.test(next)) {
        throw new Error("Flag --keep requires a positive integer.");
      }
      keep = Number(next);
      i += 1;
    } else if (arg === "--label") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Flag --label requires a value.");
      }
      label = next;
      i += 1;
    } else if (arg === "--file") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Flag --file requires a backup filename.");
      }
      fileName = next;
      i += 1;
    } else if (arg === "--source") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Flag --source requires a database path.");
      }
      sourcePath = next;
      i += 1;
    } else if (arg === "--dest") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Flag --dest requires a destination directory.");
      }
      destDir = next;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { mode, keep, label, fileName, sourcePath, destDir, jsonOutput };
}

function printUsage(): void {
  console.error(
    [
      "Usage:",
      "  npx tsx scripts/db-backup.ts --create [--keep <1..30>] [--label <name>] [--json]",
      "  npx tsx scripts/db-backup.ts --drill [fileName] [--json]",
      "  npx tsx scripts/db-backup.ts --readonly-pre-migration [--source <path>] [--dest <dir>] [--label <name>] [--json]",
      "  npx tsx scripts/db-backup.ts --list [--json]",
    ].join("\n")
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.mode) {
    printUsage();
    process.exit(1);
  }

  if (args.mode === "create") {
    const result = await createHotSqliteBackup({
      keep: args.keep,
      label: args.label,
    });
    if (args.jsonOutput) {
      console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    } else {
      console.log(
        `[OK] Hot backup created: ${result.fileName} (${result.metadata.sizeBytes} bytes, ${result.metadata.tableCount} tables, ${result.metadata.totalRows} rows, sha256=${result.metadata.sha256})`
      );
      if (result.prunedFiles.length > 0) {
        console.log(`[INFO] Pruned ${result.prunedFiles.length} older backup(s): ${result.prunedFiles.join(", ")}`);
      }
    }
    return;
  }

  if (args.mode === "readonly-pre-migration") {
    const resolvedSource = args.sourcePath || resolveActiveDbPath();
    const resolvedDest = args.destDir || resolveBackupDir();
    const result = await backupDatabaseReadOnlyPreMigration(resolvedSource, resolvedDest, {
      label: args.label || "pre-migration",
      keep: args.keep,
      prune: false,
    });
    if (args.jsonOutput) {
      console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    } else {
      console.log(
        `[OK] Read-only pre-migration backup created: ${result.fileName} -> ${result.backupPath} (${result.metadata.sizeBytes} bytes, ${result.metadata.tableCount} tables, ${result.metadata.totalRows} rows, sha256=${result.metadata.sha256})`
      );
    }
    return;
  }

  if (args.mode === "drill") {
    let targetFile = args.fileName;
    if (!targetFile) {
      const latestValid = listSqliteBackups().find((b) => b.valid);
      if (!latestValid) {
        throw new Error("No valid SQLite backup found to run restore drill.");
      }
      targetFile = latestValid.fileName;
    }
    const drill = await runSqliteRestoreDrill(targetFile);
    if (args.jsonOutput) {
      console.log(JSON.stringify(drill, null, 2));
    } else if (drill.ok) {
      console.log(
        `[PASS] Restore drill verified: ${drill.fileName} (sha256=${drill.sha256}, integrity=${drill.integrityCheck}, fkViolations=${drill.foreignKeyViolations}, tables=${drill.tableCount}, rows=${drill.totalRows})`
      );
    } else {
      console.error(
        `[FAIL] Restore drill failed (${drill.errorCode || "DRILL_ERROR"}): ${drill.error}`
      );
    }
    if (!drill.ok) {
      process.exit(1);
    }
    return;
  }

  if (args.mode === "list") {
    const backups = listSqliteBackups();
    const guard = checkOutboundDispatchGuard();
    if (args.jsonOutput) {
      console.log(JSON.stringify({ backups, guard }, null, 2));
    } else {
      console.log(`Found ${backups.length} backup(s):`);
      for (const b of backups) {
        console.log(
          `  - ${b.fileName} | status=${b.metaStatus} | size=${b.sizeBytes} | rows=${b.metadata?.totalRows ?? "?"} | sha256=${b.metadata?.sha256?.slice(0, 12) ?? "?"}`
        );
      }
      console.log(`Outbound dispatch guard: status=${guard.status} allowed=${guard.allowed}`);
    }
  }
}

main().catch((err) => {
  console.error("[db-backup] Error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
