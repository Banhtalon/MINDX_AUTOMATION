/**
 * MINDX AUTOMATION BOT — ISOLATED REGRESSION SUITE FOR v3.9.53 CODEBASE AUDIT,
 * DEAD CODE DELETION, HELPER UNIFICATION & SECURITY/SCALE HARDENING.
 *
 * 100% hermetically isolated in `os.tmpdir()` — zero writes to real `data/` or `playwright-auth/`.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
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
  // [A02] Student Portal: 32-hex (128-bit) token, strict path boundary (403 not 404),
  //       timingSafeEqual, and Option B bounded wait-queue concurrency
  // -------------------------------------------------------------------------
  const { closeDb, getDb, jobLogRepo } = await import("../src/lib/db/sqlite");
  const { resolveDefaultDemoSheetUrlForClass } = await import(
    "../src/lib/local-files/spck-demo-score-reader"
  );
  const { getClassDemoSheetMeta } = await import("../src/lib/spck/spck-list-helpers");
  const { studentPortalManager } = await import(
    "../src/lib/student-portal/student-portal-server"
  );
  const db = getDb();
  const testClass = "VT-AUDIT-V3953";
  for (let i = 1; i <= 30; i++) {
    const num = String(i).padStart(2, "0");
    db.prepare(
      `INSERT OR REPLACE INTO students (studentId, classId, fullName, isActive) VALUES (?, ?, ?, 1)`
    ).run(`STU_A${num}`, testClass, `Nguyễn Minh An ${num}`);
  }

  const buildUploadBody = (studentId: string, fileName: string, content: string): string =>
    JSON.stringify({
      studentId,
      projectTitle: `Game ${studentId}`,
      replaceExisting: true,
      files: [
        {
          relativePath: fileName,
          base64Data: Buffer.from(content, "utf8").toString("base64"),
        },
      ],
    });

  const waitUntil = async (
    pred: () => boolean,
    timeoutMs: number,
    label: string
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for: ${label}`);
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  type RawUploadHandle = {
    req: http.ClientRequest;
    finish: () => void;
    abort: () => void;
    responsePromise: Promise<{ status: number; body: string } | { closed: true; error: string }>;
  };

  const startRawUpload = (
    port: number,
    token: string,
    bodyStr: string,
    holdBody: boolean
  ): RawUploadHandle => {
    const bodyBuf = Buffer.from(bodyStr, "utf8");
    const splitAt = Math.min(16, Math.max(1, bodyBuf.length - 1));
    let reqRef!: http.ClientRequest;
    const responsePromise = new Promise<
      { status: number; body: string } | { closed: true; error: string }
    >((resolve) => {
      let settled = false;
      const done = (v: { status: number; body: string } | { closed: true; error: string }) => {
        if (settled) return;
        settled = true;
        resolve(v);
      };
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: `/s/${token}/upload`,
          method: "POST",
          agent: false,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(bodyBuf.length),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            done({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8") })
          );
          res.on("close", () => {
            if (!settled) {
              done({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8") });
            }
          });
        }
      );
      req.on("error", (err) => done({ closed: true, error: err.message }));
      reqRef = req;
      if (holdBody) {
        req.write(bodyBuf.subarray(0, splitAt));
      } else {
        req.end(bodyBuf);
      }
    });
    return {
      req: reqRef,
      finish: () => {
        if (holdBody && !reqRef.destroyed && !reqRef.writableEnded) {
          reqRef.end(bodyBuf.subarray(splitAt));
        }
      },
      abort: () => {
        try {
          reqRef.destroy();
        } catch {}
      },
      responsePromise,
    };
  };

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

    // [A02b-1] 8 simultaneous uploads (> 4 active cap) all succeed with HTTP 200 & intact disk files
    const burst8 = await Promise.all(
      Array.from({ length: 8 }, async (_, idx) => {
        const num = String(idx + 1).padStart(2, "0");
        const studentId = `STU_A${num}`;
        const fileName = `burst_${num}.py`;
        const content = `print("hello_burst_${num}")\n`;
        const res = await fetch(`${portal.localUrl}/upload`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: buildUploadBody(studentId, fileName, content),
        });
        const json = (await res.json()) as { success: boolean; error?: string };
        return { num, fileName, content, status: res.status, json };
      })
    );
    for (const item of burst8) {
      assert.equal(
        item.status,
        200,
        `[A02b-1] Simultaneous upload #${item.num} must return HTTP 200, got ${item.status} (${item.json.error || ""})`
      );
      assert.equal(item.json.success, true, `[A02b-1] Upload #${item.num} must succeed`);
      const diskPath = path.join(portal.rootFolderPath, `Nguyễn Minh An ${item.num}`, item.fileName);
      assert.ok(fs.existsSync(diskPath), `[A02b-1] File must exist on disk: ${diskPath}`);
      assert.equal(
        fs.readFileSync(diskPath, "utf8"),
        item.content,
        `[A02b-1] File content mismatch for #${item.num}`
      );
    }

    // Instrument wait (60s) & idle (45s) timers across Option B queue edge-case tests
    const waitTimers = new Map<any, () => void>();
    const idleTimers = new Set<any>();
    const origSetTimeoutA02 = globalThis.setTimeout;
    const origClearTimeoutA02 = globalThis.clearTimeout;
    (globalThis as any).setTimeout = ((fn: any, ms: any, ...args: any[]) => {
      const id = origSetTimeoutA02(fn, ms, ...args);
      if (ms === 60_000) waitTimers.set(id, () => fn(...args));
      if (ms === 45_000) idleTimers.add(id);
      return id;
    }) as any;
    (globalThis as any).clearTimeout = ((id: any) => {
      waitTimers.delete(id);
      idleTimers.delete(id);
      return origClearTimeoutA02(id);
    }) as any;

    try {
      const mgrAny = studentPortalManager as any;

      // [A02b-2] Client disconnecting while queued frees queue slot immediately & does not stall later uploads
      const held4A = Array.from({ length: 4 }, (_, idx) => {
        const num = String(idx + 1).padStart(2, "0");
        return startRawUpload(
          portal.port,
          portal.sessionToken,
          buildUploadBody(`STU_A${num}`, `held_a_${num}.py`, `print("held_a_${num}")`),
          true
        );
      });
      await waitUntil(() => mgrAny.activeUploadCount === 4, 5000, "4 active uploads (disconnect test)");

      const qDrop = startRawUpload(
        portal.port,
        portal.sessionToken,
        buildUploadBody("STU_A05", "dropped_05.py", `print("dropped")`),
        false
      );
      const qKeep = startRawUpload(
        portal.port,
        portal.sessionToken,
        buildUploadBody("STU_A06", "kept_06.py", `print("kept_after_disconnect")`),
        false
      );
      await waitUntil(() => mgrAny.uploadWaitQueue.length === 2, 5000, "2 queued uploads");
      assert.equal(waitTimers.size, 2, "[A02b-2] 2 queued uploads should arm 2 wait timers");

      qDrop.abort();
      await qDrop.responsePromise;
      await waitUntil(() => mgrAny.uploadWaitQueue.length === 1, 5000, "disconnected waiter removed");
      assert.equal(
        waitTimers.size,
        1,
        "[A02b-2] Disconnecting while queued must immediately clear its wait timer"
      );

      for (const h of held4A) h.finish();
      const settledA = await Promise.all([...held4A.map((h) => h.responsePromise), qKeep.responsePromise]);
      for (const r of settledA) {
        assert.ok("status" in r && r.status === 200, `[A02b-2] Expected HTTP 200, got ${JSON.stringify(r)}`);
      }
      const keptDiskPath = path.join(portal.rootFolderPath, "Nguyễn Minh An 06", "kept_06.py");
      assert.equal(
        fs.readFileSync(keptDiskPath, "utf8"),
        `print("kept_after_disconnect")`,
        "[A02b-2] Later queued upload must complete cleanly after earlier queued disconnect"
      );
      await waitUntil(
        () => mgrAny.activeUploadCount === 0 && mgrAny.uploadWaitQueue.length === 0,
        5000,
        "slot/queue drained after disconnect test"
      );
      assert.equal(waitTimers.size, 0, "[A02b-2] Zero wait timers may remain after drain");
      assert.equal(idleTimers.size, 0, "[A02b-2] Zero idle timers may remain after drain");

      // [A02b-3] Exceeding active (4) + queue (24) capacity -> 29th request immediately returns HTTP 503
      const held4B = Array.from({ length: 4 }, (_, idx) => {
        const num = String(idx + 1).padStart(2, "0");
        return startRawUpload(
          portal.port,
          portal.sessionToken,
          buildUploadBody(`STU_A${num}`, `cap_active_${num}.py`, `print("cap_active_${num}")`),
          true
        );
      });
      await waitUntil(() => mgrAny.activeUploadCount === 4, 5000, "4 active uploads (capacity test)");

      const queued24 = Array.from({ length: 24 }, (_, idx) => {
        const num = String(idx + 5).padStart(2, "0");
        return startRawUpload(
          portal.port,
          portal.sessionToken,
          buildUploadBody(`STU_A${num}`, `cap_queued_${num}.py`, `print("cap_queued_${num}")`),
          false
        );
      });
      await waitUntil(() => mgrAny.uploadWaitQueue.length === 24, 5000, "24 queued uploads");

      const overflow29 = await fetch(`${portal.localUrl}/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: buildUploadBody("STU_A29", "overflow_29.py", `print("overflow")`),
      });
      assert.equal(
        overflow29.status,
        503,
        `[A02b-3] 29th simultaneous upload (> 4 active + 24 queued) must return 503, got ${overflow29.status}`
      );
      const overflowJson = (await overflow29.json()) as { success: boolean; error?: string };
      assert.equal(overflowJson.success, false, "[A02b-3] 503 overflow body must set success=false");
      assert.ok(
        Boolean(overflowJson.error && overflowJson.error.length > 10),
        "[A02b-3] 503 overflow body must provide clear Vietnamese retry guidance"
      );

      for (const h of held4B) h.finish();
      const settled28 = await Promise.all([
        ...held4B.map((h) => h.responsePromise),
        ...queued24.map((q) => q.responsePromise),
      ]);
      for (let i = 0; i < settled28.length; i++) {
        const r = settled28[i];
        assert.ok(
          "status" in r && r.status === 200,
          `[A02b-3] Capacity upload #${i + 1}/28 must succeed with 200, got ${JSON.stringify(r)}`
        );
      }
      await waitUntil(
        () => mgrAny.activeUploadCount === 0 && mgrAny.uploadWaitQueue.length === 0,
        5000,
        "slot/queue drained after capacity test"
      );
      assert.equal(waitTimers.size, 0, "[A02b-3] Zero wait timers after 28-upload wave");
      assert.equal(idleTimers.size, 0, "[A02b-3] Zero idle timers after 28-upload wave");

      // [A02b-3b] Queued waiter exceeding 60s wait timeout receives HTTP 503 & frees queue slot cleanly
      const held4T = Array.from({ length: 4 }, (_, idx) => {
        const num = String(idx + 1).padStart(2, "0");
        return startRawUpload(
          portal.port,
          portal.sessionToken,
          buildUploadBody(`STU_A${num}`, `timeout_active_${num}.py`, `print("timeout_active_${num}")`),
          true
        );
      });
      await waitUntil(() => mgrAny.activeUploadCount === 4, 5000, "4 active uploads (wait timeout test)");

      const qTimeout = startRawUpload(
        portal.port,
        portal.sessionToken,
        buildUploadBody("STU_A05", "timeout_queued_05.py", `print("timeout_queued")`),
        false
      );
      await waitUntil(() => mgrAny.uploadWaitQueue.length === 1 && waitTimers.size === 1, 5000, "1 queued waiter for timeout test");
      const [[timeoutTimerId, fireWaitTimeout]] = Array.from(waitTimers.entries());
      origClearTimeoutA02(timeoutTimerId);
      fireWaitTimeout();

      const timeoutRes = await qTimeout.responsePromise;
      assert.ok(
        "status" in timeoutRes && timeoutRes.status === 503,
        `[A02b-3b] Timed-out queued upload must return HTTP 503, got ${JSON.stringify(timeoutRes)}`
      );
      const timeoutJson = JSON.parse(timeoutRes.body) as { success: boolean; error?: string };
      assert.equal(timeoutJson.success, false, "[A02b-3b] 503 timeout response must set success=false");
      assert.ok(
        /60 giây|quá thời gian/i.test(timeoutJson.error || ""),
        `[A02b-3b] 503 timeout response must explain wait timeout in Vietnamese, got: ${timeoutJson.error}`
      );
      assert.equal(mgrAny.uploadWaitQueue.length, 0, "[A02b-3b] Timed-out waiter must be removed from queue");
      assert.equal(waitTimers.size, 0, "[A02b-3b] Timed-out waiter timer must be cleared");

      for (const h of held4T) h.finish();
      const settledT = await Promise.all(held4T.map((h) => h.responsePromise));
      for (const r of settledT) {
        assert.ok("status" in r && r.status === 200, `[A02b-3b] Active uploads must still succeed, got ${JSON.stringify(r)}`);
      }
      await waitUntil(
        () => mgrAny.activeUploadCount === 0 && mgrAny.uploadWaitQueue.length === 0,
        5000,
        "slot/queue drained after wait timeout test"
      );
      assert.equal(idleTimers.size, 0, "[A02b-3b] Zero idle timers after wait timeout test");

      // [A02b-4] stopPortal() while requests are queued cleanly terminates waiters with zero leaked timers
      const held4C = Array.from({ length: 4 }, (_, idx) => {
        const num = String(idx + 1).padStart(2, "0");
        return startRawUpload(
          portal.port,
          portal.sessionToken,
          buildUploadBody(`STU_A${num}`, `stop_active_${num}.py`, `print("stop_active_${num}")`),
          true
        );
      });
      await waitUntil(() => mgrAny.activeUploadCount === 4, 5000, "4 active uploads (stopPortal test)");

      const queued3Stop = Array.from({ length: 3 }, (_, idx) => {
        const num = String(idx + 5).padStart(2, "0");
        return startRawUpload(
          portal.port,
          portal.sessionToken,
          buildUploadBody(`STU_A${num}`, `stop_queued_${num}.py`, `print("stop_queued_${num}")`),
          false
        );
      });
      await waitUntil(() => mgrAny.uploadWaitQueue.length === 3, 5000, "3 queued uploads (stopPortal test)");
      assert.equal(waitTimers.size, 3, "[A02b-4] Expected 3 active wait timers before stopPortal()");
      assert.equal(idleTimers.size, 4, "[A02b-4] Expected 4 active idle timers before stopPortal()");

      await studentPortalManager.stopPortal();
      const stoppedQueuedResults = await Promise.race([
        Promise.all(queued3Stop.map((q) => q.responsePromise)),
        new Promise<never>((_, reject) =>
          origSetTimeoutA02(() => reject(new Error("[A02b-4] Queued waiters hung after stopPortal()")), 3000)
        ),
      ]);
      await Promise.race([
        Promise.all(held4C.map((h) => h.responsePromise)),
        new Promise<never>((_, reject) =>
          origSetTimeoutA02(() => reject(new Error("[A02b-4] Active uploads hung after stopPortal()")), 3000)
        ),
      ]);
      for (const r of stoppedQueuedResults) {
        if ("status" in r) {
          assert.equal(
            r.status,
            503,
            `[A02b-4] Queued waiter terminated by stopPortal() must receive 503 if HTTP response arrived, got ${r.status}`
          );
        }
      }
      assert.equal(mgrAny.uploadWaitQueue.length, 0, "[A02b-4] uploadWaitQueue must be empty after stopPortal()");
      assert.equal(mgrAny.activeUploadCount, 0, "[A02b-4] activeUploadCount must be 0 after stopPortal()");
      assert.equal(waitTimers.size, 0, "[A02b-4] Zero wait timers may leak after stopPortal()");
      assert.equal(idleTimers.size, 0, "[A02b-4] Zero idle timers may leak after stopPortal()");
    } finally {
      (globalThis as any).setTimeout = origSetTimeoutA02;
      (globalThis as any).clearTimeout = origClearTimeoutA02;
      for (const id of waitTimers.keys()) origClearTimeoutA02(id);
      for (const id of idleTimers) origClearTimeoutA02(id);
    }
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
    /MAX_CONCURRENT_UPLOADS/.test(portalSrc) &&
      /MAX_QUEUED_UPLOADS/.test(portalSrc) &&
      /UPLOAD_QUEUE_WAIT_TIMEOUT_MS/.test(portalSrc),
    "[A02] Student portal must bound concurrent uploads with Option B FIFO wait-queue"
  );
  console.log(
    "  -> PASS [A02] Student Portal token boundary, 128-bit entropy & Option B wait-queue (8 burst, disconnect, 29th->503, stopPortal drain)"
  );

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
  // [A04] jobLogRepo.add append-only regression guard (0 rows pruned; Demo Sheet URLs preserved)
  // -------------------------------------------------------------------------
  const demoGuardClass = "VT-C4K-DEMO-GUARD";
  const expectedDemoSheetUrl =
    "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit#gid=0";
  jobLogRepo.add({
    jobId: "demo-sheet-guard-1",
    jobType: "SPCK_DEMO_SHEET",
    classId: demoGuardClass,
    level: "SUCCESS",
    message: `Đã tạo Google Sheet chấm Demo cho lớp ${demoGuardClass}: ${expectedDemoSheetUrl}`,
  });
  const insertMany = db.transaction(() => {
    for (let i = 0; i < 2350; i++) {
      jobLogRepo.add({
        jobId: `sync-class-${i}`,
        jobType: "SYNC_CLASS",
        classId: demoGuardClass,
        level: "INFO",
        message: `Sync log entry #${i}`,
      });
    }
  });
  insertMany();
  const totalLogs = (db.prepare(`SELECT COUNT(*) AS n FROM job_logs`).get() as { n: number }).n;
  assert.ok(
    totalLogs >= 2351,
    `[A04] job_logs must remain append-only (0 rows pruned, expected >= 2351), got ${totalLogs}`
  );
  assert.equal(
    resolveDefaultDemoSheetUrlForClass(demoGuardClass),
    expectedDemoSheetUrl,
    "[A04] resolveDefaultDemoSheetUrlForClass must preserve historical SPCK_DEMO_SHEET URL after 2,350 SYNC_CLASS inserts"
  );
  assert.equal(
    getClassDemoSheetMeta(demoGuardClass)?.latestDemoSheetUrl,
    expectedDemoSheetUrl,
    "[A04] getClassDemoSheetMeta must preserve historical SPCK_DEMO_SHEET URL after 2,350 SYNC_CLASS inserts"
  );
  const latest = jobLogRepo.getRecentLogs(1);
  assert.equal(latest[0]?.message, "Sync log entry #2349", "[A04] Latest log entry must match");
  console.log(`  -> PASS [A04] job_logs append-only (${totalLogs} rows preserved, Demo Sheet URL intact)`);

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
