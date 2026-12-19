/**
 * MINDX AUTOMATION BOT — ISOLATED REGRESSION SUITE FOR v3.9.53 CODEBASE AUDIT,
 * DEAD CODE DELETION, HELPER UNIFICATION & SECURITY/SCALE HARDENING.
 *
 * 100% hermetically isolated in `os.tmpdir()` — zero writes to real `data/` or `playwright-auth/`.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = process.cwd();

function sha256IfExists(p: string): string | null {
  return fs.existsSync(p)
    ? crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex")
    : null;
}

const PROTECTED_FILES = [
  path.join(ROOT, "data", "mindx_bot.db"),
  path.join(ROOT, "data", "running_classes.json"),
  path.join(ROOT, "data", "config", "lms_class_ids.json"),
  path.join(ROOT, "data", "config", "grading_rubrics.json"),
  path.join(ROOT, "next-env.d.ts"),
];
const PROTECTED_BEFORE = new Map(PROTECTED_FILES.map((p) => [p, sha256IfExists(p)]));

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3953-audit-"));
const tempConfigDir = path.join(tempRoot, "config");
const tempSpckDir = path.join(tempRoot, "spck");
fs.mkdirSync(tempConfigDir, { recursive: true });
fs.mkdirSync(tempSpckDir, { recursive: true });
fs.writeFileSync(path.join(tempRoot, "running_classes.json"), "[]\n", "utf8");
fs.writeFileSync(path.join(tempConfigDir, "lms_class_ids.json"), "{}\n", "utf8");

process.env.MINDX_DATA_DIR = tempRoot;
process.env.MINDX_DB_PATH = path.join(tempRoot, "audit_v3953.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = tempRoot;
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";

async function main() {
  console.log("=== [v3.9.53] CODEBASE AUDIT CLEANUP & HARDENING REGRESSION SUITE ===");

  // -------------------------------------------------------------------------
  // [A01] Unified `isRemoteStudentInactive` handles unaccented/underscore/NFD/English
  // -------------------------------------------------------------------------
  const vmMod: any = await import("../src/lib/utils/vietnamese-match");
  assert.equal(
    typeof vmMod.isRemoteStudentInactive,
    "function",
    "[A01] vietnamese-match must export canonical isRemoteStudentInactive"
  );
  const inactiveCases = [
    "Nghỉ học",
    "nghi hoc",
    "nghi_hoc",
    "bao_luu",
    "chuyen_lop",
    "withdrawn",
    "disabled",
    "deleted",
    "archived",
    "stopped",
    "Nghỉ".normalize("NFD"),
    "Bảo lưu".normalize("NFD"),
  ];
  for (const s of inactiveCases) {
    assert.equal(
      vmMod.isRemoteStudentInactive(s),
      true,
      `[A01] Expected inactive=true for "${s}"`
    );
  }
  for (const active of ["", null, undefined, "ACTIVE", "Đang học", "Studying"]) {
    assert.equal(
      vmMod.isRemoteStudentInactive(active),
      false,
      `[A01] Expected inactive=false for "${String(active)}"`
    );
  }
  for (const relFile of [
    "src/lib/admin-center/admin-lms-scanner.ts",
    "src/lib/admin-center/admin-teaching-actions.ts",
    "src/lib/playwright/teaching-report-card-sync.ts",
  ]) {
    const src = fs.readFileSync(path.join(ROOT, relFile), "utf8");
    assert.equal(
      /function\s+isRemoteStudentInactive\s*\(/.test(src),
      false,
      `[A01] ${relFile} must import shared isRemoteStudentInactive instead of duplicating it`
    );
  }
  console.log("  -> PASS [A01] Unified isRemoteStudentInactive");

  // -------------------------------------------------------------------------
  // [A02] Student Portal: 32-hex (128-bit) token, strict path boundary (403 not 404), timingSafeEqual
  // -------------------------------------------------------------------------
  const { closeDb, getDb, jobLogRepo } = await import("../src/lib/db/sqlite");
  const { studentPortalManager } = await import(
    "../src/lib/student-portal/student-portal-server"
  );
  const db = getDb();
  const testClass = "VT-AUDIT-V3953";
  db.prepare(
    `INSERT OR REPLACE INTO students (studentId, classId, fullName, isActive) VALUES (?, ?, ?, 1)`
  ).run("STU_A1", testClass, "Nguyễn Minh An");

  const portal = await studentPortalManager.startPortal({
    classId: testClass,
    folderPath: path.join(tempSpckDir, testClass),
    autoUploadDrive: false,
    sessionNumber: 12,
  });
  try {
    assert.match(
      portal.sessionToken,
      /^[0-9a-f]{32}$/,
      `[A02] sessionToken must be 32 hex chars (128-bit entropy), got len=${portal.sessionToken.length}`
    );
    const okRes = await fetch(portal.localUrl, { cache: "no-store" });
    assert.equal(okRes.status, 200, "[A02] Exact /s/<token> must return 200");

    const statusRes = await fetch(`${portal.localUrl}/status`, { cache: "no-store" });
    assert.equal(statusRes.status, 200, "[A02] /s/<token>/status must return 200");

    // Prefix oracle regression check: /s/<token>extra MUST return 403, NOT 404!
    const prefixOracleRes = await fetch(`${portal.localUrl}extra`, { cache: "no-store" });
    assert.equal(
      prefixOracleRes.status,
      403,
      `[A02] /s/<token>extra must return 403 (no prefix oracle), got ${prefixOracleRes.status}`
    );

    const wrongRes = await fetch(
      portal.localUrl.replace(portal.sessionToken, "0".repeat(32)),
      { cache: "no-store" }
    );
    assert.equal(wrongRes.status, 403, "[A02] Wrong token must return 403");
  } finally {
    await studentPortalManager.stopPortal();
  }
  const portalSrc = fs.readFileSync(
    path.join(ROOT, "src/lib/student-portal/student-portal-server.ts"),
    "utf8"
  );
  assert.ok(
    portalSrc.includes("timingSafeEqual"),
    "[A02] Student portal must compare session tokens with crypto.timingSafeEqual"
  );
  assert.ok(
    /MAX_CONCURRENT_UPLOADS/.test(portalSrc),
    "[A02] Student portal must bound concurrent uploads to prevent OOM"
  );
  console.log("  -> PASS [A02] Student Portal token boundary, 128-bit entropy & upload cap");

  // -------------------------------------------------------------------------
  // [A03] SequentialTaskQueue bounded taskHistory & unified stop helpers
  // -------------------------------------------------------------------------
  const tqMod: any = await import("../src/lib/queue/task-queue");
  assert.equal(typeof tqMod.getQueueStopEpoch, "function", "[A03] export getQueueStopEpoch");
  assert.equal(
    typeof tqMod.isQueueEmergencyStopped,
    "function",
    "[A03] export isQueueEmergencyStopped"
  );
  assert.equal(typeof tqMod.isQueueStoppedError, "function", "[A03] export isQueueStoppedError");
  assert.equal(tqMod.isQueueStoppedError(new Error("QUEUE_STOPPED: test")), true);
  assert.equal(tqMod.isQueueStoppedError(new Error("normal error")), false);

  const q = tqMod.taskQueue;
  const startCount = q.getStatus().completedCount;
  for (let i = 0; i < 230; i++) {
    await q.enqueue({
      id: `audit-cap-${i}`,
      jobType: "CUSTOM",
      description: `cap test ${i}`,
      execute: async () => i,
    });
  }
  assert.equal(q.getStatus().completedCount, startCount + 230);
  const internalHistoryLen = (q as any).taskHistory.length;
  assert.ok(
    internalHistoryLen <= 200,
    `[A03] taskQueue.taskHistory must be capped <= 200, got ${internalHistoryLen}`
  );
  console.log(`  -> PASS [A03] taskQueue.taskHistory capped at ${internalHistoryLen} & unified helpers`);

  // -------------------------------------------------------------------------
  // [A04] jobLogRepo.add automatic retention pruning (bounded SQLite growth)
  // -------------------------------------------------------------------------
  const insertMany = db.transaction(() => {
    for (let i = 0; i < 2350; i++) {
      jobLogRepo.add({
        jobId: `prune-job-${i}`,
        jobType: "CUSTOM",
        level: "INFO",
        message: `Log entry #${i}`,
      });
    }
  });
  insertMany();
  const totalLogs = (db.prepare(`SELECT COUNT(*) AS n FROM job_logs`).get() as { n: number }).n;
  assert.ok(
    totalLogs <= 2200 && totalLogs >= 1900,
    `[A04] job_logs must auto-prune around 2000 rows, got ${totalLogs}`
  );
  const latest = jobLogRepo.getRecentLogs(1);
  assert.equal(latest[0]?.message, "Log entry #2349", "[A04] Pruning must preserve newest logs");
  console.log(`  -> PASS [A04] job_logs auto-pruned cleanly to ${totalLogs} rows`);

  // -------------------------------------------------------------------------
  // [A05] Unified NFC formatShortZaloName + dead code & dependency removal
  // -------------------------------------------------------------------------
  const cpMod = await import("../src/lib/checkpoint/checkpoint-competency");
  const zaloMod = await import("../src/lib/zalo/zalo-summary");
  const nfdName = "Nguyễn Thành Phong".normalize("NFD");
  assert.equal(
    (cpMod as any).formatShortZaloName(nfdName),
    zaloMod.formatShortZaloName(nfdName),
    "[A05] checkpoint-competency & zalo-summary must share NFC formatShortZaloName"
  );
  assert.equal(
    (cpMod as any).formatShortZaloName(nfdName),
    "Thành Phong".normalize("NFC")
  );

  const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkgJson.dependencies?.xlsx, undefined, "[A05] xlsx must be removed from dependencies");
  assert.equal(pkgJson.devDependencies?.xlsx, undefined, "[A05] xlsx must be removed from devDependencies");
  assert.equal(pkgJson.main, undefined, "[A05] nonexistent main: index.js must be removed");
  assert.equal(
    fs.existsSync(path.join(ROOT, ".agent", "workflows", "team-workflow.md")),
    false,
    "[A05] legacy duplicate .agent/workflows/team-workflow.md must be deleted"
  );
  console.log("  -> PASS [A05] NFC formatShortZaloName, xlsx removed, legacy .agent deleted");

  // -------------------------------------------------------------------------
  // [A06] AdminCenterWorkspace removes hardcoded 'quangda' & gates campus badge
  // -------------------------------------------------------------------------
  const adminUi = fs.readFileSync(
    path.join(ROOT, "src/components/admin-center/AdminCenterWorkspace.tsx"),
    "utf8"
  );
  assert.equal(
    adminUi.includes('"quangda"'),
    false,
    "[A06] AdminCenterWorkspace must not hardcode developer username 'quangda'"
  );

  // -------------------------------------------------------------------------
  // [A07] External fetch timeouts & API route error redaction check
  // -------------------------------------------------------------------------
  const ytSrc = fs.readFileSync(
    path.join(ROOT, "src/lib/local-files/spck-youtube-import.ts"),
    "utf8"
  );
  assert.ok(
    (ytSrc.match(/AbortSignal\.timeout\(/g) || []).length >= 3,
    "[A07] spck-youtube-import must pass AbortSignal.timeout on all 3 fetch calls"
  );
  const gxSrc = fs.readFileSync(path.join(ROOT, "src/lib/gxgames/gxgames-auth.ts"), "utf8");
  assert.ok(
    (gxSrc.match(/AbortSignal\.timeout\(/g) || []).length >= 2,
    "[A07] gxgames-auth profile/studios fetch calls must pass AbortSignal.timeout"
  );

  const apiDir = path.join(ROOT, "src/app/api");
  const unredactedLines: string[] = [];
  function scanApi(dir: string) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) scanApi(full);
      else if (ent.name === "route.ts") {
        const txt = fs.readFileSync(full, "utf8");
        const lines = txt.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          const prevLine = i > 0 ? lines[i - 1] : "";
          const hasRawErrExpr =
            /(?:err|error|itemErr|parseErr|scrapeErr|sessionErr)\s+instanceof\s+Error\s*\?\s*(?:err|error|itemErr|parseErr|scrapeErr|sessionErr)\.message|error\s*:\s*(?:err|error)\.message\b/.test(
              line
            );
          if (
            hasRawErrExpr &&
            !/sanitizeErrorMessage|redactSecrets/.test(line) &&
            !/redactSecrets\s*\(\s*$/.test(prevLine)
          ) {
            unredactedLines.push(`${path.relative(ROOT, full).replace(/\\/g, "/")}:${i + 1}`);
          }
        }
      }
    }
  }
  scanApi(apiDir);
  assert.equal(
    unredactedLines.length,
    0,
    `[A07] Every API route catch error return must redact secrets; remaining: ${unredactedLines.join(", ")}`
  );

  // [P2-1] Ensure lms-homework-grade-writer strips ANSI BEFORE redacting secrets
  const hwWriterSrc = fs.readFileSync(
    path.join(ROOT, "src/lib/lms/lms-homework-grade-writer.ts"),
    "utf8"
  );
  assert.ok(
    /redactErrorMessage\s*\(\s*stripAnsiCodes\s*\(/.test(hwWriterSrc),
    "[A07/P2-1] lms-homework-grade-writer must strip ANSI codes BEFORE calling secret redaction"
  );

  // [P2-3] Ensure StudentPortalManager.readRequestBody ignores trailing data after settlement
  const { EventEmitter } = await import("node:events");
  const fakeReq: any = new EventEmitter();
  fakeReq.complete = false;
  fakeReq.destroy = () => {};
  const activeTimersBefore = new Set<any>();
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  let danglingTimers = 0;
  (globalThis as any).setTimeout = ((fn: any, ms: any, ...args: any[]) => {
    const id = origSetTimeout(fn, ms, ...args);
    if (ms === 45_000) {
      activeTimersBefore.add(id);
      danglingTimers += 1;
    }
    return id;
  }) as any;
  (globalThis as any).clearTimeout = ((id: any) => {
    if (activeTimersBefore.delete(id)) {
      danglingTimers -= 1;
    }
    return origClearTimeout(id);
  }) as any;
  try {
    const readPromise = (studentPortalManager as any).readRequestBody(fakeReq, 100);
    fakeReq.emit("data", Buffer.alloc(120, 65));
    await assert.rejects(readPromise, /vượt quá giới hạn/);
    assert.equal(danglingTimers, 0, "[A07/P2-3] Timer must be cleared on oversized reject");
    // Emit trailing buffered data after settlement — must NOT arm a new 45s timer!
    fakeReq.emit("data", Buffer.alloc(10, 66));
    assert.equal(
      danglingTimers,
      0,
      "[A07/P2-3] Trailing data event after settlement must NOT re-arm idleTimer"
    );
  } finally {
    (globalThis as any).setTimeout = origSetTimeout;
    (globalThis as any).clearTimeout = origClearTimeout;
    for (const id of activeTimersBefore) origClearTimeout(id);
  }
  console.log("  -> PASS [A06/A07] UI fallback, timeouts, 0 unredacted API catches, ANSI order & trailing-data guard");

  closeDb();

  // Verify 100% protected real files SHA-256 unchanged
  for (const [p, before] of PROTECTED_BEFORE.entries()) {
    assert.equal(
      sha256IfExists(p),
      before,
      `[INTEGRITY] Protected real file drifted: ${path.relative(ROOT, p)}`
    );
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log("\n✅ ALL v3.9.53 AUDIT CLEANUP & HARDENING TESTS PASSED!");
}

main().catch((err) => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {}
  console.error("❌ TEST FAILED:", err);
  process.exit(1);
});
