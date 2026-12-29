/**
 * Audit Wave 1 Regression Suite (#05 & #06) — Strictly isolated in `os.tmpdir()`.
 *
 * Covers:
 * - [W1-05A] `SequentialTaskQueue` + `isSaveCommentsSessionRunning` at queue depths 49, 50, and 51
 *            trailing tasks behind a blocked running task: keeps SQLite `SAVING` via
 *            `GET /api/session-comments/list` even after `SAVE_COMMENTS` ages out of `getStatus().tasks` (`slice(-50)`),
 *            while preserving the 50-item UI cap and strict single-threaded FIFO order.
 * - [W1-05B] Once queued `SAVE_COMMENTS` finishes, `clearQueue()` runs, or `stopQueue()` runs,
 *            `isSaveCommentsSessionRunning` returns `false` and `GET /api/session-comments/list`
 *            recovers orphaned `SAVING` -> `FAILED`.
 * - [W1-05C] Legacy mock fallback: if `hasActiveOrQueuedTask` is absent on `taskQueue`,
 *            `isSaveCommentsSessionRunning` safely falls back to `getStatus()`.
 * - [W1-06]  `runCoreIsolatedTestSuites` fail-closed contract:
 *            empty temp dir (`0/7` -> FAIL naming all missing suites),
 *            partial temp dir (`6/7` -> FAIL naming the missing suite),
 *            full passing temp dir (`7/7` -> PASS),
 *            full temp dir with 1 failing script (`7/7` -> FAIL naming failing script),
 *            and empty suites array (`[]` -> FAIL).
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const isolatedTempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-w1-queue-gate-"));
const isolatedDataDir = path.join(isolatedTempRoot, "data");
const isolatedConfigDir = path.join(isolatedDataDir, "config");
fs.mkdirSync(isolatedConfigDir, { recursive: true });

const origAllowedLocalDirs = process.env.ALLOWED_LOCAL_DIRS;
process.env.MINDX_DISABLE_SCHEDULER = "1";
process.env.MINDX_DATA_DIR = isolatedDataDir;
process.env.MINDX_DB_PATH = path.join(isolatedDataDir, "mindx_bot.db");
process.env.MINDX_CONFIG_DIR = isolatedConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(isolatedDataDir, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(isolatedConfigDir, "lms_class_ids.json");
// Self-allowlist ONLY this test's isolatedTempRoot (never broad system dirs like C:\Users)
// so running with NO .env and NO pre-configured ALLOWED_LOCAL_DIRS works deterministically.
process.env.ALLOWED_LOCAL_DIRS = isolatedTempRoot;

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function createDeferred<T = void>() {
  let resolve!: (val: T | PromiseLike<T>) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function writeSuiteScripts(
  rootDir: string,
  suites: readonly string[],
  failingSuite?: string
): void {
  for (const rel of suites) {
    const fullPath = path.join(rootDir, rel);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    if (failingSuite && rel === failingSuite) {
      fs.writeFileSync(
        fullPath,
        `console.error("DELIBERATE_SUITE_FAIL_${path.basename(rel)}");\nprocess.exit(1);\n`,
        "utf8"
      );
    } else {
      fs.writeFileSync(
        fullPath,
        `console.log("PASS_${path.basename(rel)}");\nprocess.exit(0);\n`,
        "utf8"
      );
    }
  }
}

async function main() {
  console.log("=== Audit Wave 1 Regression Suite (#05 Queue Depth & #06 GATE-02C Fail-Closed) ===");

  let closeDbFn: (() => void) | null = null;
  let cleanupQueueFn: (() => void) | null = null;

  try {
    const {
      classSessionRepo,
      closeDb,
      sessionFeedbackRepo,
      studentRepo,
    } = await import("@/lib/db/sqlite");
    closeDbFn = closeDb;
    const {
      isSaveCommentsSessionRunning,
      markSaveCommentsSessionRunning,
      taskQueue,
    } = await import("@/lib/queue/task-queue");
    const { GET: listSessionCommentsGet } = await import(
      "@/app/api/session-comments/list/route"
    );
    const { CORE_ISOLATED_TEST_SUITES, runCoreIsolatedTestSuites } = await import(
      "./release-gate-verify"
    );

    const classId = "VT-C4K-W1Q05";
    const sessionId = `${classId}_SESS_04`;
    cleanupQueueFn = () => {
      markSaveCommentsSessionRunning(classId, sessionId, false);
      taskQueue.clearQueue();
      taskQueue.resumeQueue();
    };
  const studentId = "STU_W1_05_01";
  const commentText =
    "- **Điểm mạnh của học viên:** Con nắm bài nhanh.\n\n- **Điểm cần cải thiện:** Cần kiểm tra kỹ trước khi chạy.\n\n- **Lời khuyên:** Tiếp tục phát huy.";
  const commentHash = sha256(commentText);

  const callListRoute = async () => {
    const req = new Request(
      `http://127.0.0.1:3000/api/session-comments/list?classId=${encodeURIComponent(
        classId
      )}&sessionId=${encodeURIComponent(sessionId)}`,
      {
        method: "GET",
        headers: { host: "127.0.0.1:3000" },
      }
    );
    const res = await listSessionCommentsGet(req);
    assert.equal(res.status, 200, "GET /api/session-comments/list must return HTTP 200");
    const json: any = await res.json();
    return json.data.feedbacks.find((f: any) => f.studentId === studentId);
  };

  const resetRowToSaving = () => {
    sessionFeedbackRepo.upsert({
      classId,
      sessionId,
      studentId,
      attendanceStatus: "PRESENT",
      quickTagsJson: "[]",
      teacherNote: "",
      strengths: "",
      improvements: "",
      actionPlan: "",
      finalText: commentText,
      contentHash: commentHash,
      status: "SAVING",
    });
  };

    let passed = 0;

    studentRepo.upsert({
      studentId,
      classId,
      fullName: "Nguyễn Test Queue",
      isActive: 1,
    });
    classSessionRepo.upsert({
      classId,
      className: classId,
      sessionId,
      sessionNumber: 4,
      date: "28/12/2026",
      topic: "Kiểm thử hàng đợi tuần tự",
    });

    // =========================================================================
    // [W1-05A] Queue depths 49, 50, and 51 behind a blocked running task
    // =========================================================================
    console.log("[W1-05A] Testing #05 at queue depths 49, 50, and 51 behind a blocked running task...");
    taskQueue.resumeQueue();
    resetRowToSaving();

    const blockerGate = createDeferred<void>();
    const blockerStarted = createDeferred<void>();
    const saveGate = createDeferred<void>();
    const saveStarted = createDeferred<void>();
    const executionOrder: string[] = [];
    let concurrentActive = 0;
    let maxConcurrent = 0;

    const trackRun = async (label: string, fn: () => Promise<void>) => {
      concurrentActive++;
      if (concurrentActive > maxConcurrent) maxConcurrent = concurrentActive;
      executionOrder.push(label);
      try {
        await fn();
      } finally {
        concurrentActive--;
      }
    };

    const blockerPromise = taskQueue.enqueue({
      id: "w1-blocker-1",
      jobType: "CUSTOM",
      description: "Blocker task holding queue head",
      execute: () =>
        trackRun("blocker", async () => {
          blockerStarted.resolve();
          await blockerGate.promise;
        }),
    });
    await blockerStarted.promise;

    const savePromise = taskQueue.enqueue({
      id: "w1-save-comments-1",
      jobType: "SAVE_COMMENTS",
      description: "Save comments waiting behind blocker",
      classId,
      sessionId,
      execute: () =>
        trackRun("save_comments", async () => {
          saveStarted.resolve();
          await saveGate.promise;
        }),
    });

    const trailingPromises: Promise<unknown>[] = [];
    const enqueueTrailing = (idx: number) => {
      trailingPromises.push(
        taskQueue.enqueue({
          id: `w1-pad-${idx}`,
          jobType: "CUSTOM",
          description: `Trailing padding task #${idx}`,
          execute: () => trackRun(`pad-${idx}`, async () => {}),
        })
      );
    };

    // Depth 49 trailing tasks after SAVE_COMMENTS
    for (let i = 1; i <= 49; i++) enqueueTrailing(i);
    assert.equal(taskQueue.getStatus().tasks.length, 50, "getStatus().tasks must remain capped at 50");
    assert.equal(
      isSaveCommentsSessionRunning(classId, sessionId),
      true,
      "[depth=49] isSaveCommentsSessionRunning(classId, sessionId) must be true"
    );
    assert.equal(
      isSaveCommentsSessionRunning(classId),
      true,
      "[depth=49] isSaveCommentsSessionRunning(classId) must be true"
    );
    assert.equal(
      isSaveCommentsSessionRunning("OTHER-CLASS", sessionId),
      false,
      "[depth=49] unrelated class must return false"
    );
    assert.equal((await callListRoute())?.status, "SAVING", "[depth=49] list route must preserve SAVING");
    assert.equal(
      sessionFeedbackRepo.findOne(classId, sessionId, studentId)?.status,
      "SAVING",
      "[depth=49] SQLite row must remain SAVING"
    );

    // Depth 50 trailing tasks after SAVE_COMMENTS -> SAVE_COMMENTS drops out of getStatus().tasks (slice(-50))!
    enqueueTrailing(50);
    const statusAt50 = taskQueue.getStatus();
    assert.equal(statusAt50.tasks.length, 50, "[depth=50] getStatus().tasks UI cap must stay 50");
    assert.equal(
      statusAt50.tasks.some((t) => t.id === "w1-save-comments-1"),
      false,
      "[depth=50] sanity check: SAVE_COMMENTS has indeed aged out of getStatus().tasks.slice(-50)"
    );
    assert.equal(
      isSaveCommentsSessionRunning(classId, sessionId),
      true,
      "[depth=50] isSaveCommentsSessionRunning MUST STILL be true when queued SAVE_COMMENTS falls outside slice(-50)!"
    );
    assert.equal(
      isSaveCommentsSessionRunning(classId),
      true,
      "[depth=50] class-only check MUST STILL be true!"
    );
    assert.equal(
      (await callListRoute())?.status,
      "SAVING",
      "[depth=50] list route MUST NOT falsely downgrade SAVING -> FAILED!"
    );
    assert.equal(
      sessionFeedbackRepo.findOne(classId, sessionId, studentId)?.status,
      "SAVING",
      "[depth=50] SQLite row MUST stay SAVING!"
    );

    // Depth 51 trailing tasks after SAVE_COMMENTS
    enqueueTrailing(51);
    const statusAt51 = taskQueue.getStatus();
    assert.equal(statusAt51.tasks.length, 50, "[depth=51] getStatus().tasks UI cap must stay 50");
    assert.equal(statusAt51.pendingCount, 52, "[depth=51] pendingCount must equal 1 SAVE_COMMENTS + 51 trailing");
    assert.equal(
      isSaveCommentsSessionRunning(classId, sessionId),
      true,
      "[depth=51] isSaveCommentsSessionRunning MUST STILL be true!"
    );
    assert.equal(
      (await callListRoute())?.status,
      "SAVING",
      "[depth=51] list route MUST preserve SAVING!"
    );
    assert.equal(
      sessionFeedbackRepo.findOne(classId, sessionId, studentId)?.status,
      "SAVING",
      "[depth=51] SQLite row MUST stay SAVING!"
    );

    // Verify direct queue inspection sees running + all 52 queued tasks
    assert.equal(
      typeof (taskQueue as any).hasActiveOrQueuedTask,
      "function",
      "SequentialTaskQueue must expose hasActiveOrQueuedTask"
    );
    assert.equal(
      taskQueue.hasActiveOrQueuedTask((t) => t.id === "w1-blocker-1" && t.status === "RUNNING"),
      true,
      "hasActiveOrQueuedTask must inspect currentRunningTask"
    );
    assert.equal(
      taskQueue.hasActiveOrQueuedTask((t) => t.id === "w1-save-comments-1" && t.status === "PENDING"),
      true,
      "hasActiveOrQueuedTask must inspect the entire pending queue"
    );

    // Unblock head -> SAVE_COMMENTS transitions to RUNNING next (strict FIFO!)
    blockerGate.resolve();
    await blockerPromise;
    await saveStarted.promise;

    assert.equal(
      isSaveCommentsSessionRunning(classId, sessionId),
      true,
      "[running] isSaveCommentsSessionRunning must be true while SAVE_COMMENTS is executing"
    );
    assert.equal((await callListRoute())?.status, "SAVING", "[running] list route must preserve SAVING");

    // Release SAVE_COMMENTS and let entire queue drain
    saveGate.resolve();
    await savePromise;
    await Promise.all(trailingPromises);

    assert.equal(maxConcurrent, 1, "SequentialTaskQueue MUST maintain strict single-threaded execution (maxConcurrent=1)");
    assert.equal(executionOrder[0], "blocker", "FIFO order[0] must be blocker");
    assert.equal(executionOrder[1], "save_comments", "FIFO order[1] must be save_comments");
    assert.equal(executionOrder[2], "pad-1", "FIFO order[2] must be pad-1");
    assert.equal(executionOrder[52], "pad-51", "FIFO order[52] must be pad-51");

    // After queue completes, no active/queued task remains -> orphaned SAVING recovers to FAILED!
    assert.equal(
      isSaveCommentsSessionRunning(classId, sessionId),
      false,
      "[completed] isSaveCommentsSessionRunning must be false after queue completes"
    );
    const healedAfterComplete = await callListRoute();
    assert.equal(
      healedAfterComplete?.status,
      "FAILED",
      "[completed] orphaned SAVING must auto-recover to FAILED after completion"
    );
    assert.equal(
      sessionFeedbackRepo.findOne(classId, sessionId, studentId)?.status,
      "FAILED",
      "[completed] SQLite row must recover to FAILED"
    );
    passed++;
    console.log("  PASS  [W1-05A] Depths 49/50/51 preserve SAVING, strict FIFO & recovery after drain");

    // =========================================================================
    // [W1-05B] clearQueue() and stopQueue() drop pending SAVE_COMMENTS -> false + recovery
    // =========================================================================
    console.log("[W1-05B] Testing clearQueue() and stopQueue() cancellation + recovery...");
    for (const mode of ["clear", "stop"] as const) {
      taskQueue.resumeQueue();
      resetRowToSaving();

      const gate = createDeferred<void>();
      const started = createDeferred<void>();
      const headProm = taskQueue.enqueue({
        id: `w1-${mode}-blocker`,
        jobType: "CUSTOM",
        description: `Blocker for ${mode} test`,
        execute: async () => {
          started.resolve();
          await gate.promise;
        },
      });
      await started.promise;

      const pendingSaveProm = taskQueue.enqueue({
        id: `w1-${mode}-save`,
        jobType: "SAVE_COMMENTS",
        description: `Queued SAVE_COMMENTS for ${mode} test`,
        classId,
        sessionId,
        execute: async () => {},
      });
      const padProms: Promise<unknown>[] = [];
      for (let i = 1; i <= 51; i++) {
        padProms.push(
          taskQueue
            .enqueue({
              id: `w1-${mode}-pad-${i}`,
              jobType: "CUSTOM",
              description: `Pad ${mode} #${i}`,
              execute: async () => {},
            })
            .catch(() => {})
        );
      }

      assert.equal(
        isSaveCommentsSessionRunning(classId, sessionId),
        true,
        `[${mode}] must be true before ${mode}Queue()`
      );

      if (mode === "clear") {
        taskQueue.clearQueue();
      } else {
        taskQueue.stopQueue();
      }

      await assert.rejects(() => pendingSaveProm, /TASK_CANCELLED/);
      await Promise.all(padProms);

      assert.equal(
        isSaveCommentsSessionRunning(classId, sessionId),
        false,
        `[${mode}] must immediately be false after ${mode}Queue()`
      );
      const healed = await callListRoute();
      assert.equal(
        healed?.status,
        "FAILED",
        `[${mode}] orphaned SAVING must recover to FAILED after ${mode}Queue()`
      );
      assert.equal(
        sessionFeedbackRepo.findOne(classId, sessionId, studentId)?.status,
        "FAILED",
        `[${mode}] SQLite row must recover to FAILED`
      );

      gate.resolve();
      await headProm;
      if (mode === "stop") {
        taskQueue.resumeQueue();
      }
    }
    passed++;
    console.log("  PASS  [W1-05B] clearQueue() & stopQueue() clear queued SAVE_COMMENTS -> false & recover FAILED");

    // =========================================================================
    // [W1-05C] Legacy mock fallback when hasActiveOrQueuedTask is unavailable
    // =========================================================================
    console.log("[W1-05C] Testing legacy fallback when hasActiveOrQueuedTask is missing...");
    const origHasActive = (taskQueue as any).hasActiveOrQueuedTask;
    const origGetStatus = (taskQueue as any).getStatus;
    try {
      (taskQueue as any).hasActiveOrQueuedTask = undefined;
      (taskQueue as any).getStatus = () => ({
        isRunning: false,
        isStopped: false,
        stopEpoch: 0,
        currentTask: null,
        pendingCount: 1,
        completedCount: 0,
        failedCount: 0,
        tasks: [
          {
            id: "legacy-save",
            jobType: "SAVE_COMMENTS",
            description: "legacy mock",
            status: "PENDING",
            classId,
            sessionId,
            createdAt: new Date().toISOString(),
          },
        ],
      });
      assert.equal(
        isSaveCommentsSessionRunning(classId, sessionId),
        true,
        "[W1-05C] legacy fallback via getStatus() must detect pending SAVE_COMMENTS"
      );
      (taskQueue as any).getStatus = () => ({
        isRunning: false,
        isStopped: false,
        stopEpoch: 0,
        currentTask: null,
        pendingCount: 0,
        completedCount: 0,
        failedCount: 0,
        tasks: [],
      });
      assert.equal(
        isSaveCommentsSessionRunning(classId, sessionId),
        false,
        "[W1-05C] legacy fallback must return false when no matching task exists"
      );
    } finally {
      (taskQueue as any).hasActiveOrQueuedTask = origHasActive;
      (taskQueue as any).getStatus = origGetStatus;
    }
    passed++;
    console.log("  PASS  [W1-05C] Legacy getStatus() fallback works cleanly");

    // =========================================================================
    // [W1-06] GATE-02C runCoreIsolatedTestSuites fail-closed on missing suites
    // =========================================================================
    console.log("[W1-06] Testing #06 runCoreIsolatedTestSuites fail-closed semantics...");
    const totalSuites = CORE_ISOLATED_TEST_SUITES.length;
    assert.equal(totalSuites, 7, "Sanity: CORE_ISOLATED_TEST_SUITES currently has 7 required suites");

    // 1. Empty temp dir (0/7) -> FAIL naming every missing suite
    const emptyRepoDir = path.join(isolatedTempRoot, "gate02c-empty");
    fs.mkdirSync(emptyRepoDir, { recursive: true });
    const resEmpty = await runCoreIsolatedTestSuites(emptyRepoDir);
    assert.equal(resEmpty.id, "GATE-02C");
    assert.equal(
      resEmpty.status,
      "FAIL",
      `Empty repo (0/${totalSuites}) MUST FAIL, got ${resEmpty.status}: ${resEmpty.detail}`
    );
    for (const suite of CORE_ISOLATED_TEST_SUITES) {
      assert.ok(
        resEmpty.detail.includes(path.basename(suite)),
        `0/${totalSuites} FAIL detail must name missing suite ${path.basename(suite)}: ${resEmpty.detail}`
      );
    }

    // 2. Partial temp dir (6/7) -> FAIL naming the exact missing suite
    const partialRepoDir = path.join(isolatedTempRoot, "gate02c-partial");
    fs.mkdirSync(partialRepoDir, { recursive: true });
    const missingSuite = CORE_ISOLATED_TEST_SUITES[totalSuites - 1];
    writeSuiteScripts(partialRepoDir, CORE_ISOLATED_TEST_SUITES.slice(0, totalSuites - 1));
    const resPartial = await runCoreIsolatedTestSuites(partialRepoDir);
    assert.equal(
      resPartial.status,
      "FAIL",
      `Partial repo (6/${totalSuites}) MUST FAIL, got ${resPartial.status}: ${resPartial.detail}`
    );
    assert.ok(
      resPartial.detail.includes(path.basename(missingSuite)),
      `6/${totalSuites} FAIL detail must name missing suite ${path.basename(missingSuite)}: ${resPartial.detail}`
    );
    assert.ok(
      resPartial.detail.includes(`/${totalSuites}`),
      `6/${totalSuites} FAIL detail must report denominator /${totalSuites}: ${resPartial.detail}`
    );

    // 3. Full passing temp dir (7/7) -> PASS
    const fullPassDir = path.join(isolatedTempRoot, "gate02c-full-pass");
    fs.mkdirSync(fullPassDir, { recursive: true });
    writeSuiteScripts(fullPassDir, CORE_ISOLATED_TEST_SUITES);
    const resFullPass = await runCoreIsolatedTestSuites(fullPassDir);
    assert.equal(
      resFullPass.status,
      "PASS",
      `Full passing repo (7/${totalSuites}) MUST PASS, got ${resFullPass.status}: ${resFullPass.detail}`
    );
    assert.ok(
      resFullPass.detail.includes(`${totalSuites}/${totalSuites}`),
      `7/${totalSuites} PASS detail must report ${totalSuites}/${totalSuites}: ${resFullPass.detail}`
    );

    // 4. Full temp dir with 1 failing script -> FAIL naming failing script
    const fullFailDir = path.join(isolatedTempRoot, "gate02c-full-fail");
    fs.mkdirSync(fullFailDir, { recursive: true });
    const failingSuite = CORE_ISOLATED_TEST_SUITES[2];
    writeSuiteScripts(fullFailDir, CORE_ISOLATED_TEST_SUITES, failingSuite);
    const resFullFail = await runCoreIsolatedTestSuites(fullFailDir);
    assert.equal(
      resFullFail.status,
      "FAIL",
      `Repo with 1 failing suite MUST FAIL, got ${resFullFail.status}: ${resFullFail.detail}`
    );
    assert.ok(
      resFullFail.detail.includes(path.basename(failingSuite)),
      `Failing suite detail must name ${path.basename(failingSuite)}: ${resFullFail.detail}`
    );
    assert.ok(
      resFullFail.detail.includes(`1/${totalSuites}`),
      `Failing suite detail must use denominator /${totalSuites}: ${resFullFail.detail}`
    );

    // 5. Empty suites list -> FAIL (never fail-open PASS)
    const resNoSuites = await runCoreIsolatedTestSuites(fullPassDir, []);
    assert.equal(
      resNoSuites.status,
      "FAIL",
      `Empty suites list MUST FAIL, got ${resNoSuites.status}: ${resNoSuites.detail}`
    );

    passed++;
    console.log("  PASS  [W1-06] runCoreIsolatedTestSuites fail-closed on 0/7, 6/7, 1-failing, [] & PASS on 7/7");

    console.log(`\n✅ PASS ${passed}/4 Audit Wave 1 Queue & Gate tests.`);
  } finally {
    try {
      cleanupQueueFn?.();
    } catch {}
    try {
      closeDbFn?.();
    } catch {}
    if (origAllowedLocalDirs === undefined) {
      delete process.env.ALLOWED_LOCAL_DIRS;
    } else {
      process.env.ALLOWED_LOCAL_DIRS = origAllowedLocalDirs;
    }
    try {
      fs.rmSync(isolatedTempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // Non-fatal on Windows transient EPERM/EBUSY during temp cleanup
    }
  }
}

main().catch((err) => {
  console.error("❌ AUDIT WAVE 1 QUEUE/GATE TEST FAILED:", err);
  process.exit(1);
});
