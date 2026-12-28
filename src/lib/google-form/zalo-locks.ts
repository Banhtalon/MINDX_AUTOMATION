import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveActiveDataDir } from "@/lib/db/sqlite-backup";
import { assertPathAllowed, isPathAllowed } from "@/lib/security/path-allowlist";

// Zalo recorded names and class codes, not LMS IDs. Keep the one-time import
// separate from verified MindX submissions. A namesake is held for review too.
export function zaloLockKey(formId: string, period: string, classCode: string, name: string) {
  const canonical = (s: string) => s.normalize("NFC").trim().replace(/\s+/g, " ").toUpperCase();
  return createHash("sha256")
    .update(JSON.stringify([formId, period, canonical(classCode), canonical(name)]))
    .digest("hex");
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isDefaultProductionDataDir(dataDirOverride?: string): boolean {
  return (
    !dataDirOverride?.trim() &&
    !process.env.MINDX_DATA_DIR?.trim() &&
    !process.env.MINDX_DB_PATH?.trim()
  );
}

export function zaloLockFile(dataDirOverride?: string) {
  const dataDir = resolveActiveDataDir(
    dataDirOverride ? { dataDir: dataDirOverride } : undefined
  );
  const candidate = path.join(dataDir, "config", "google-form-zalo-locks.json");
  if (isDefaultProductionDataDir(dataDirOverride) || isPathAllowed(dataDir)) {
    return assertPathAllowed(candidate);
  }
  return path.resolve(candidate);
}

export function readZaloLocks(dataDirOverride?: string): Set<string> {
  const dataDir = resolveActiveDataDir(
    dataDirOverride ? { dataDir: dataDirOverride } : undefined
  );
  const configDir = path.join(dataDir, "config");
  const file = zaloLockFile(dataDirOverride);

  try {
    const configStat = fs.lstatSync(configDir);
    if (configStat.isSymbolicLink() || !configStat.isDirectory()) {
      throw new Error("Invalid lock path");
    }
  } catch (err: any) {
    if (err?.code === "ENOENT") return new Set();
    throw err;
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(file);
  } catch (err: any) {
    if (err?.code === "ENOENT") return new Set();
    throw err;
  }

  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error("Invalid lock path");
  }

  const realFile = fs.realpathSync(file);
  const realParent = fs.realpathSync(path.dirname(file));
  const realConfigDir = fs.realpathSync(configDir);
  const realDataDir = fs.realpathSync(dataDir);

  const normRealFileDir = normalizePathForCompare(path.dirname(realFile));
  const normRealParent = normalizePathForCompare(realParent);
  const normRealConfigDir = normalizePathForCompare(realConfigDir);
  const normRealDataDir = normalizePathForCompare(realDataDir);
  const sep = process.platform === "win32" ? "\\" : "/";

  if (
    normRealFileDir !== normRealParent ||
    normRealFileDir !== normRealConfigDir ||
    !normRealConfigDir.startsWith(normRealDataDir + sep)
  ) {
    throw new Error("Invalid lock path");
  }

  if (isDefaultProductionDataDir(dataDirOverride) || isPathAllowed(dataDir)) {
    assertPathAllowed(realFile);
  }

  const keys: unknown = JSON.parse(fs.readFileSync(realFile, "utf8"));
  if (!Array.isArray(keys) || !keys.every(k => typeof k === "string" && /^[a-f0-9]{64}$/.test(k))) {
    throw new Error("Invalid Zalo locks");
  }
  return new Set(keys);
}
