import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveActiveDataDir } from "@/lib/db/sqlite-backup";
import { assertPathAllowed } from "@/lib/security/path-allowlist";

// Zalo recorded names and class codes, not LMS IDs. Keep the one-time import
// separate from verified MindX submissions. A namesake is held for review too.
export function zaloLockKey(formId: string, period: string, classCode: string, name: string) {
  const canonical = (s: string) => s.normalize("NFC").trim().replace(/\s+/g, " ").toUpperCase();
  return createHash("sha256")
    .update(JSON.stringify([formId, period, canonical(classCode), canonical(name)]))
    .digest("hex");
}

export function zaloLockFile() {
  return assertPathAllowed(path.join(resolveActiveDataDir(), "config", "google-form-zalo-locks.json"));
}

export function readZaloLocks(): Set<string> {
  const file = zaloLockFile();
  if (!fs.existsSync(file)) return new Set();
  if (assertPathAllowed(fs.realpathSync(file)) !== file) throw new Error("Invalid lock path");
  const keys: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(keys) || !keys.every(k => typeof k === "string" && /^[a-f0-9]{64}$/.test(k))) {
    throw new Error("Invalid Zalo locks");
  }
  return new Set(keys);
}
