/**
 * ISOLATED REGRESSION SUITE — Pack 1 P2-05 (v3.9.47):
 * Outer LMS Business-Flow Callers (Teacher Read, BTVN Lookup, Submissions, LMS Write Gate,
 * Admin Center Full Scan & Admin Center Single-Class / BTVN Actions)
 *
 * 100% isolated inside `os.tmpdir()` (zero reads/writes to live `data/` or `playwright-auth/`):
 * - [T1] `ClassSyncer.fetchRunningClasses` + `syncClass` + `fetchClassDatesFromLms` + `resolveLmsClassId`:
 *        Firebase Direct Auth `429`, `503`, `ECONNRESET` -> `1` Direct Auth call, `0` bootstrap, `0` Playwright;
 *        Positive control: normal GraphQL query error (with valid token) STILL triggers Playwright fallback (`1`).
 * - [T2] `ScoreScraper.scrapeClassScores` + `tryFastPureApiScrapeClassScores` + `lookupPreviousSessionUnsubmittedBtvn`:
 *        Firebase Direct Auth `429` & `503` -> `1` Direct Auth call, `0` Playwright;
 *        Firebase Refresh `503` -> `tryFastPureApiScrapeClassScores` returns `{ handled: true, transientAuthError }`,
 *        `lookupPreviousSessionUnsubmittedBtvn` throws `BtvnLookupError` (`503`, `LMS_TRANSIENT_AUTH_ERROR`)
 *        with `0` `taskQueue.enqueue` and `0` Playwright;
 *        Positive control: normal GraphQL query error STILL falls back to Playwright (`1`).
 * - [T3] `SubmissionDownloader.downloadLessonSubmissions` (`forceScrapeMatrix: false`) & `isRecoverableLmsApiWriteError`:
 *        `isRecoverableLmsApiWriteError` returns `false` on real transient Direct Auth (`429`/`503`),
 *        transient Refresh (`503`), and permanent `[Auth Error]`; returns `true` on normal GraphQL errors.
 *        `downloadLessonSubmissions` rethrows/surfaces transient auth error with `0` Playwright.
 * - [T4] Admin Center Full Scan (`scanAdminCenterClasses` in `admin-lms-scanner.ts`):
 *        Firebase Direct Auth `429` & `503` (and permanent auth failure) -> `1` Direct Auth call,
 *        `0` `withAdminLmsSession` Playwright calls;
 *        Positive control: normal GraphQL query error (with valid ADMIN token) STILL triggers Playwright (`1`).
 * - [T5] Admin Center BTVN / Single-Class Action (`syncAdminClassBtvnToTeaching` in `admin-teaching-actions.ts`):
 *        Firebase Direct Auth `429` & `503` (and permanent auth failure) -> `1` Direct Auth call,
 *        `0` `withAdminLmsSession` Playwright calls;
 *        Positive control: normal GraphQL query error (with valid ADMIN token) STILL triggers Playwright (`1`).
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-p205-outer-v3947-"));
const configDir = path.join(tmpRoot, "config");
const tokenDir = path.join(tmpRoot, "tokens");
const roleStateDir = path.join(tmpRoot, "role-state");
const debugShotDir = path.join(tmpRoot, "debug-shots");
fs.mkdirSync(configDir, { recursive: true });
fs.mkdirSync(tokenDir, { recursive: true });
fs.mkdirSync(roleStateDir, { recursive: true });
fs.mkdirSync(debugShotDir, { recursive: true });

(process.env as Record<string, string | undefined>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = path.join(tmpRoot, "mindx_p205_test.db");
process.env.MINDX_CONFIG_DIR = configDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tmpRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(configDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = roleStateDir;
process.env.MINDX_LMS_TOKEN_DIR = tokenDir;
process.env.MINDX_DEBUG_SCREENSHOT_DIR = debugShotDir;
process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
process.env.MINDX_LMS_API_READ = "true";
process.env.MINDX_LMS_DIRECT_AUTH = "true";
process.env.MINDX_ALLOW_TEST_HOSTS = "1";
process.env.MINDX_FIREBASE_API_KEY = "AIzaSyTestP205DirectAuthKey0000000000";
process.env.LMS_USERNAME = "teacher.p205@mindx.net.vn";
process.env.LMS_PASSWORD = "TeacherP205SecretPassword!";
process.env.ADMIN_LMS_USERNAME = "admin.p205@mindx.com.vn";
process.env.ADMIN_LMS_PASSWORD = "AdminP205SecretPassword!";
process.env.ADMIN_CENTER_CODE = "205ALHP";
process.env.ADMIN_TEACHING_USERNAME = "admin.teaching.p205";
process.env.ADMIN_TEACHING_PASSWORD = "AdminTeachingP205Secret!";
process.env.TEACHING_USERNAME = "admin.teaching.p205";
process.env.TEACHING_PASSWORD = "AdminTeachingP205Secret!";
// Ensure dynamic centre lookup (`resolveAdminNodeCentreIds`) is exercised too when unset
delete process.env.ADMIN_LMS_CENTRE_IDS;

function makeUnsignedJwt(payload: Record<string, unknown>): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.randomBytes(12).toString("base64url");
  return `${headerB64}.${payloadB64}.${sig}`;
}

function writeTokenFile(
  filePath: string,
  overrides: Partial<{
    role: "TEACHER" | "ADMIN";
    username: string;
    email: string;
    userId: string;
    firebaseApiKey: string;
    idToken: string;
    refreshToken: string;
    expiresAtMs: number;
  }> = {}
) {
  const role = overrides.role ?? "TEACHER";
  const defaultEmail =
    role === "ADMIN" ? "admin.p205@mindx.com.vn" : "teacher.p205@mindx.net.vn";
  const email = overrides.email ?? defaultEmail;
  const username = overrides.username ?? defaultEmail;
  const userId = overrides.userId ?? (role === "ADMIN" ? "uid_admin_p205" : "uid_teacher_p205");
  const expiresAtMs = overrides.expiresAtMs ?? Date.now() + 3600_000;
  const idToken =
    overrides.idToken ??
    makeUnsignedJwt({
      email,
      user_id: userId,
      exp: Math.floor(expiresAtMs / 1000),
    });

  fs.writeFileSync(
    filePath,
    JSON.stringify(
      {
        role,
        username,
        email,
        userId,
        firebaseApiKey:
          overrides.firebaseApiKey !== undefined
            ? overrides.firebaseApiKey
            : "AIzaSyTestP205DirectAuthKey0000000000",
        idToken,
        refreshToken:
          overrides.refreshToken !== undefined ? overrides.refreshToken : `refresh_${role.toLowerCase()}_p205`,
        expiresAtMs,
        updatedAt: new Date().toISOString(),
      },
      null,
      2
    ),
    "utf8"
  );
}

function makeOfflineTeachingDeps() {
  return {
    httpClient: {
      getHtmlPage: async (rel: string) => {
        if (rel.includes("index.php")) {
          return `<div class="regular-class" data-class-code="VT-C4K-P205A" data-instructor="GV Test" data-session-number="4" data-time="18:00-20:00">VT-C4K-P205A Buổi 4</div>`;
        }
        return "<table><thead><tr><th>STT</th></tr></thead><tbody></tbody></table>";
      },
    },
    reportCardTransport: {
      getStudents: async () => [],
      getExercises: async () => [],
      getScores: async () => [],
    },
    projectTransport: {
      getProject: async () => null,
      getTasks: async () => [],
      getTaskProgress: async () => ({}),
    },
  };
}

async function main() {
  const lmsHttpMod = await import("../src/lib/lms/lms-http-client");
  const lmsWriteMod = await import("../src/lib/lms/lms-write-client");
  const authMod = await import("../src/lib/playwright/auth");
  const browserMod = await import("../src/lib/playwright/browser-manager");
  const syncMod = await import("../src/lib/playwright/sync-class");
  const scoreMod = await import("../src/lib/playwright/scrape-scores");
  const btvnMod = await import("../src/lib/homework/lms-btvn-lookup");
  const downloadMod = await import("../src/lib/playwright/download-submissions");
  const gradeWorkerMod = await import("../src/lib/playwright/grade-worker");
  const saveCommentsMod = await import("../src/lib/playwright/save-comments");
  const adminScannerMod = await import("../src/lib/admin-center/admin-lms-scanner");
  const adminActionsMod = await import("../src/lib/admin-center/admin-teaching-actions");
  const queueMod = await import("../src/lib/queue/task-queue");
  const sqliteMod = await import("../src/lib/db/sqlite");
  const jsonCfgMod = await import("../src/lib/db/json-config");

  const {
    isLmsAuthFailureError,
    isLmsTransientAuthError,
    invalidateCachedLmsToken,
    lmsHttpClient,
    resetLmsAuthCoordinatorForTest,
    resolveLmsTokenFilePath,
    setLmsBootstrapHandlerForTest,
    setLmsDirectAuthEnabledForTest,
    setLmsHttpTransportForTest,
  } = lmsHttpMod;
  const { isRecoverableLmsApiWriteError } = lmsWriteMod;
  const { AuthService, authService } = authMod;
  const { BrowserManager } = browserMod;
  const { ClassSyncer } = syncMod;
  const { ScoreScraper } = scoreMod;
  const { BtvnLookupError, lookupPreviousSessionUnsubmittedBtvn } = btvnMod;
  const { SubmissionDownloader } = downloadMod;
  const { HomeworkGradeWorker } = gradeWorkerMod;
  const { CommentSaver } = saveCommentsMod;
  const { scanAdminCenterClasses } = adminScannerMod;
  const { syncAdminClassBtvnToTeaching } = adminActionsMod;
  const { taskQueue } = queueMod;
  const {
    calculateSha256,
    classSessionRepo,
    computeHomeworkContentHash,
    homeworkSubmissionRepo,
    sessionFeedbackRepo,
    studentRepo,
    closeDb,
  } = sqliteMod;

  const teacherTokenPath = resolveLmsTokenFilePath("TEACHER");
  const adminTokenPath = resolveLmsTokenFilePath("ADMIN");

  const bmInstance = BrowserManager.getInstance() as any;
  const origGetPage = bmInstance.getPage.bind(bmInstance);
  const origEnsureAuth = authService.ensureAuthenticated.bind(authService);
  const origProtoWithAdmin = AuthService.prototype.withAdminLmsSession;
  const origQueueEnqueue = taskQueue.enqueue.bind(taskQueue);

  let teacherPlaywrightCalls = 0;
  let ensureAuthCalls = 0;
  let adminPlaywrightCalls = 0;
  let bootstrapCalls = 0;
  let directAuthCalls = 0;
  let refreshCalls = 0;

  const resetCounters = () => {
    teacherPlaywrightCalls = 0;
    ensureAuthCalls = 0;
    adminPlaywrightCalls = 0;
    bootstrapCalls = 0;
    directAuthCalls = 0;
    refreshCalls = 0;
  };

  const installTransientDirectAuthTransport = (mode: "429" | "503" | "ECONNRESET" | "AUTH_FAIL") => {
    setLmsDirectAuthEnabledForTest(true);
    setLmsBootstrapHandlerForTest(async () => {
      bootstrapCalls++;
      throw new Error("BOOTSTRAP_SHOULD_NOT_BE_CALLED_ON_TRANSIENT_OR_DEFINITIVE_DIRECT_AUTH");
    });
    setLmsHttpTransportForTest(async ({ url, body }) => {
      if (url.includes("accounts:signInWithPassword")) {
        directAuthCalls++;
        if (mode === "ECONNRESET") {
          const netErr: any = new Error("read ECONNRESET");
          netErr.code = "ECONNRESET";
          throw netErr;
        }
        if (mode === "429") {
          return {
            status: 429,
            headers: { "content-type": "application/json" },
            body: Buffer.from(JSON.stringify({ error: { code: 429, message: "RESOURCE_EXHAUSTED" } })),
          };
        }
        if (mode === "503") {
          return {
            status: 503,
            headers: { "content-type": "application/json" },
            body: Buffer.from(JSON.stringify({ error: { code: 503, message: "SERVICE_UNAVAILABLE" } })),
          };
        }
        return {
          status: 400,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ error: { code: 400, message: "INVALID_LOGIN_CREDENTIALS" } })),
        };
      }
      if (String(body || "").includes("loginWithUsername") && mode === "AUTH_FAIL") {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({ errors: [{ message: "INVALID_LOGIN_CREDENTIALS" }] })
          ),
        };
      }
      if (url.includes("securetoken.googleapis.com")) {
        refreshCalls++;
        return {
          status: 503,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ error: { code: 503, message: "SERVICE_UNAVAILABLE" } })),
        };
      }
      return {
        status: 500,
        headers: { "content-type": "application/json" },
        body: Buffer.from(JSON.stringify({ errors: [{ message: "Unexpected non-auth request" }] })),
      };
    });
  };

  // Spy Teacher Playwright + AuthService.prototype.withAdminLmsSession (preserving prototype identity!)
  bmInstance.getPage = async () => {
    teacherPlaywrightCalls++;
    throw new Error("MOCK_TEACHER_PLAYWRIGHT_FALLBACK_TRIGGERED");
  };
  (authService as any).ensureAuthenticated = async () => {
    ensureAuthCalls++;
    throw new Error("MOCK_ENSURE_AUTH_TRIGGERED");
  };
  AuthService.prototype.withAdminLmsSession = async function () {
    adminPlaywrightCalls++;
    throw new Error("MOCK_ADMIN_PLAYWRIGHT_FALLBACK_TRIGGERED");
  };

  try {
    assert.strictEqual(
      authService.withAdminLmsSession,
      AuthService.prototype.withAdminLmsSession,
      "Admin spy phải giữ nguyên đẳng thức authService.withAdminLmsSession === AuthService.prototype.withAdminLmsSession để đi qua nhánh pure-Node Admin API"
    );

    console.log("=== [v3.9.47] BẮT ĐẦU KIỂM THỬ PACK 1 P2-05 (OUTER CALLERS & ADMIN NO-PLAYWRIGHT FALLBACK) ===");

    // =========================================================================
    // [T1] ClassSyncer: fetchRunningClasses (429, 503, ECONNRESET + positive control)
    //      & syncClass / fetchClassDatesFromLms / resolveLmsClassId (503)
    // =========================================================================
    for (const mode of ["429", "503", "ECONNRESET"] as const) {
      resetLmsAuthCoordinatorForTest();
      invalidateCachedLmsToken("TEACHER");
      resetCounters();
      installTransientDirectAuthTransport(mode);

      const runRes = await ClassSyncer.fetchRunningClasses({ persistToConfig: false });
      assert.equal(runRes.success, false, `fetchRunningClasses (${mode}) phải trả success=false`);
      assert.equal(directAuthCalls, 1, `fetchRunningClasses (${mode}) chỉ được gọi Direct Auth đúng 1 lần`);
      assert.equal(bootstrapCalls, 0, `fetchRunningClasses (${mode}) phải có 0 lần bootstrap`);
      assert.equal(teacherPlaywrightCalls, 0, `fetchRunningClasses (${mode}) phải có 0 lần gọi Playwright`);
      assert.equal(ensureAuthCalls, 0, `fetchRunningClasses (${mode}) phải có 0 lần gọi ensureAuthenticated`);
    }

    // Remaining 3 ClassSyncer methods on Direct Auth 503 -> 1 Direct Auth each, 0 Playwright
    for (const [label, fn] of [
      ["syncClass", () => ClassSyncer.syncClass("VT-C4K-P205SYNC")],
      ["fetchClassDatesFromLms", () => ClassSyncer.fetchClassDatesFromLms("VT-C4K-P205DATES")],
      ["resolveLmsClassId", () => ClassSyncer.resolveLmsClassId("VT-C4K-P205ID", { persistToConfig: false })],
    ] as const) {
      resetLmsAuthCoordinatorForTest();
      invalidateCachedLmsToken("TEACHER");
      resetCounters();
      installTransientDirectAuthTransport("503");

      const res: any = await fn();
      assert.equal(res.success, false, `${label} (503) phải trả success=false`);
      assert.equal(directAuthCalls, 1, `${label} (503) chỉ được gọi Direct Auth đúng 1 lần`);
      assert.equal(bootstrapCalls, 0, `${label} (503) phải có 0 lần bootstrap`);
      assert.equal(teacherPlaywrightCalls, 0, `${label} (503) phải có 0 lần gọi Playwright`);
    }

    // Positive control for ClassSyncer.fetchRunningClasses: valid token + normal GraphQL query error STILL falls back to Playwright!
    resetLmsAuthCoordinatorForTest();
    writeTokenFile(teacherTokenPath, { role: "TEACHER", expiresAtMs: Date.now() + 3600_000 });
    resetCounters();
    setLmsHttpTransportForTest(async () => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: Buffer.from(
        JSON.stringify({ errors: [{ message: "Cannot query field classes on type Query" }] })
      ),
    }));
    await assert.rejects(
      () => ClassSyncer.fetchRunningClasses({ persistToConfig: false }),
      /MOCK_TEACHER_PLAYWRIGHT_FALLBACK_TRIGGERED/
    );
    assert.equal(
      teacherPlaywrightCalls,
      1,
      "Positive control: lỗi GraphQL dữ liệu bình thường trên fetchRunningClasses VẪN phải fallback Playwright (1 lần)"
    );
    console.log("  ✅ [T1] PASS: ClassSyncer (429/503/ECONNRESET -> 1 Direct Auth & 0 Playwright; normal GQL -> Playwright fallback)");

    // =========================================================================
    // [T2] ScoreScraper.scrapeClassScores + tryFastPureApiScrapeClassScores + lms-btvn-lookup
    // =========================================================================
    for (const mode of ["429", "503"] as const) {
      resetLmsAuthCoordinatorForTest();
      invalidateCachedLmsToken("TEACHER");
      resetCounters();
      installTransientDirectAuthTransport(mode);

      const scRes = await ScoreScraper.scrapeClassScores("VT-C4K-P205SC");
      assert.equal(scRes.success, false, `scrapeClassScores (${mode}) phải trả success=false`);
      assert.equal(
        scRes.isTransientAuthError,
        true,
        `scrapeClassScores (${mode}) phải gắn cờ isTransientAuthError=true`
      );
      assert.equal(directAuthCalls, 1, `scrapeClassScores (${mode}) chỉ được gọi Direct Auth 1 lần`);
      assert.equal(bootstrapCalls, 0, `scrapeClassScores (${mode}) phải có 0 lần bootstrap`);
      assert.equal(teacherPlaywrightCalls, 0, `scrapeClassScores (${mode}) phải có 0 lần gọi Playwright`);
    }

    // Positive control for ScoreScraper.scrapeClassScores: valid token + normal GraphQL error STILL falls back to Playwright!
    resetLmsAuthCoordinatorForTest();
    writeTokenFile(teacherTokenPath, { role: "TEACHER", expiresAtMs: Date.now() + 3600_000 });
    resetCounters();
    setLmsHttpTransportForTest(async () => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: Buffer.from(
        JSON.stringify({ errors: [{ message: "GraphQL data query schema error" }] })
      ),
    }));
    const scFallbackRes = await ScoreScraper.scrapeClassScores("VT-C4K-P205SCNET");
    assert.equal(scFallbackRes.success, false);
    assert.ok(
      scFallbackRes.error?.includes("MOCK_TEACHER_PLAYWRIGHT_FALLBACK_TRIGGERED"),
      `Expected Playwright fallback error, got: ${scFallbackRes.error}`
    );
    assert.equal(
      teacherPlaywrightCalls,
      1,
      "Positive control: lỗi GraphQL dữ liệu bình thường trên ScoreScraper VẪN phải fallback Playwright (1 lần)"
    );

    // Seed active student for lms-btvn-lookup tests
    const btvnClass = "VT-CSA-P205BTVN";
    const btvnLmsId = "66f300000000000000002051";
    jsonCfgMod.saveLmsClassIdMapping(btvnClass, btvnLmsId);
    studentRepo.upsert({
      studentId: "STU_P205_1",
      classId: btvnClass,
      fullName: "Nguyễn Minh An",
      isActive: 1,
    });

    // T2b: Expired token + refreshToken -> Firebase securetoken returns 503
    // -> tryFastPureApiScrapeClassScores returns { handled: true, transientAuthError }
    // -> lookupPreviousSessionUnsubmittedBtvn throws BtvnLookupError(503, LMS_TRANSIENT_AUTH_ERROR) with 0 queue & 0 Playwright!
    resetLmsAuthCoordinatorForTest();
    writeTokenFile(teacherTokenPath, { role: "TEACHER", expiresAtMs: Date.now() - 60_000 });
    resetCounters();
    installTransientDirectAuthTransport("503");

    const fastTransient = await ScoreScraper.tryFastPureApiScrapeClassScores(btvnClass);
    assert.equal(fastTransient.handled, true);
    assert.ok(
      fastTransient.transientAuthError,
      `tryFastPureApiScrapeClassScores phải trả transientAuthError khi refresh 503, thực tế: ${JSON.stringify(fastTransient)}`
    );
    assert.equal(teacherPlaywrightCalls, 0);
    assert.equal(bootstrapCalls, 0);

    let btvnQueueCalls = 0;
    (taskQueue as any).enqueue = async (job: any) => {
      btvnQueueCalls++;
      return await origQueueEnqueue(job);
    };

    try {
      resetLmsAuthCoordinatorForTest();
      writeTokenFile(teacherTokenPath, { role: "TEACHER", expiresAtMs: Date.now() - 60_000 });
      resetCounters();
      btvnQueueCalls = 0;
      installTransientDirectAuthTransport("503");

      await assert.rejects(
        () =>
          lookupPreviousSessionUnsubmittedBtvn({
            classId: btvnClass,
            sessionNumber: 2,
            forceLiveScrape: true,
          }),
        (err: any) =>
          err instanceof BtvnLookupError &&
          err.statusCode === 503 &&
          err.code === "LMS_TRANSIENT_AUTH_ERROR"
      );
      assert.equal(btvnQueueCalls, 0, "Fast path transient auth error phải bỏ qua hoàn toàn taskQueue.enqueue (0 lần)");
      assert.equal(teacherPlaywrightCalls, 0, "Fast path transient auth error phải có 0 lần Playwright");

      // T2c: Missing token (fast path returns handled:false) -> taskQueue calls ScoreScraper.scrapeClassScores
      // -> Direct Auth 429 -> 0 Playwright & BtvnLookupError(503, LMS_TRANSIENT_AUTH_ERROR) at L824!
      resetLmsAuthCoordinatorForTest();
      invalidateCachedLmsToken("TEACHER");
      resetCounters();
      btvnQueueCalls = 0;
      installTransientDirectAuthTransport("429");

      await assert.rejects(
        () =>
          lookupPreviousSessionUnsubmittedBtvn({
            classId: btvnClass,
            sessionNumber: 2,
            forceLiveScrape: true,
          }),
        (err: any) =>
          err instanceof BtvnLookupError &&
          err.statusCode === 503 &&
          err.code === "LMS_TRANSIENT_AUTH_ERROR"
      );
      assert.equal(btvnQueueCalls, 1, "Khi không có cached token, luồng live enqueue 1 lần");
      assert.equal(directAuthCalls, 1, "Luồng live BTVN gặp 429 chỉ được gọi Direct Auth đúng 1 lần");
      assert.equal(teacherPlaywrightCalls, 0, "Luồng live BTVN gặp 429 phải có 0 lần Playwright");
    } finally {
      (taskQueue as any).enqueue = origQueueEnqueue;
    }
    console.log("  ✅ [T2] PASS: ScoreScraper & lms-btvn-lookup chặn Playwright khi 429/503, ném 503 LMS_TRANSIENT_AUTH_ERROR, giữ fallback lỗi GQL");

    // =========================================================================
    // [T3] isRecoverableLmsApiWriteError & download-submissions.ts quickErr catch
    // =========================================================================
    for (const mode of ["429", "503"] as const) {
      resetLmsAuthCoordinatorForTest();
      invalidateCachedLmsToken("TEACHER");
      resetCounters();
      installTransientDirectAuthTransport(mode);

      let capturedErr: unknown = null;
      try {
        await lmsHttpClient.getValidTokenRecord("TEACHER");
      } catch (e) {
        capturedErr = e;
      }
      assert.ok(capturedErr, `Phải bắt được lỗi Direct Auth ${mode}`);
      assert.equal(
        isLmsTransientAuthError(capturedErr),
        true,
        `Lỗi Direct Auth ${mode} phải được nhận diện bởi isLmsTransientAuthError`
      );
      assert.equal(
        isRecoverableLmsApiWriteError(capturedErr),
        false,
        `isRecoverableLmsApiWriteError phải trả false cho lỗi Direct Auth ${mode}`
      );
    }

    // Real transient Refresh 503 error -> isRecoverableLmsApiWriteError === false
    resetLmsAuthCoordinatorForTest();
    writeTokenFile(teacherTokenPath, { role: "TEACHER", expiresAtMs: Date.now() - 60_000 });
    resetCounters();
    installTransientDirectAuthTransport("503");
    let capturedRefreshErr: unknown = null;
    try {
      await lmsHttpClient.getValidTokenRecord("TEACHER");
    } catch (e) {
      capturedRefreshErr = e;
    }
    assert.ok(capturedRefreshErr, "Phải bắt được lỗi Refresh 503");
    assert.equal(isLmsTransientAuthError(capturedRefreshErr), true);
    assert.equal(isRecoverableLmsApiWriteError(capturedRefreshErr), false);

    // Permanent [Auth Error] -> isRecoverableLmsApiWriteError === false
    const permAuthErr = new Error("[Auth Error] Sai tài khoản hoặc mật khẩu LMS (INVALID_LOGIN_CREDENTIALS).");
    assert.equal(isLmsAuthFailureError(permAuthErr), true);
    assert.equal(isRecoverableLmsApiWriteError(permAuthErr), false);

    // Normal GraphQL data/schema error -> isRecoverableLmsApiWriteError === true!
    assert.equal(isRecoverableLmsApiWriteError(new Error("GraphQL validation error: Cannot query field")), true);
    assert.equal(isRecoverableLmsApiWriteError(new Error("LMS GraphQL HTTP 502 Bad Gateway")), true);

    // download-submissions.ts L425 quickErr rethrow on Direct Auth 429 (forceScrapeMatrix: false)
    const dlClass = "VT-CSA-P205DL";
    const dlLmsId = "66f300000000000000002052";
    jsonCfgMod.saveLmsClassIdMapping(dlClass, dlLmsId);
    resetLmsAuthCoordinatorForTest();
    invalidateCachedLmsToken("TEACHER");
    resetCounters();
    installTransientDirectAuthTransport("429");

    const dlRes = await SubmissionDownloader.downloadLessonSubmissions({
      classId: dlClass,
      classCode: dlClass,
      sessionId: `${dlClass}_SESS_01`,
      sessionNumber: 1,
      forceScrapeMatrix: false,
    });
    assert.equal(dlRes.success, false);
    assert.ok(
      dlRes.error && !dlRes.error.includes("Không tìm thấy dữ liệu cột bài tập"),
      `downloadLessonSubmissions (L425) phải rethrow lỗi transient auth thật thay vì nuốt lỗi, thực tế: ${dlRes.error}`
    );
    assert.equal(directAuthCalls, 1);
    assert.equal(teacherPlaywrightCalls, 0);
    console.log("  ✅ [T3] PASS: isRecoverableLmsApiWriteError & download-submissions.ts chặn fallback trên auth/transient auth");

    // =========================================================================
    // [T4] Admin Center Full Scan (`scanAdminCenterClasses` in `admin-lms-scanner.ts`)
    // =========================================================================
    const teachingDeps = makeOfflineTeachingDeps();

    for (const mode of ["429", "503", "AUTH_FAIL"] as const) {
      resetLmsAuthCoordinatorForTest();
      invalidateCachedLmsToken("ADMIN");
      resetCounters();
      installTransientDirectAuthTransport(mode);

      const scanRes = await scanAdminCenterClasses({
        scope: "ALL",
        centerCode: "205ALHP",
        includeMakeup: false,
        teachingDeps: teachingDeps as any,
      });
      assert.equal(scanRes.success, false, `Admin scan (${mode}) phải trả success=false`);
      assert.equal(scanRes.status, "FAILED", `Admin scan (${mode}) phải có status=FAILED`);
      assert.equal(directAuthCalls, 1, `Admin scan (${mode}) chỉ được gọi Direct Auth đúng 1 lần (không bị resolveAdminNodeCentreIds nuốt lỗi!)`);
      assert.equal(bootstrapCalls, 0, `Admin scan (${mode}) phải có 0 lần bootstrap`);
      assert.equal(adminPlaywrightCalls, 0, `Admin scan (${mode}) phải có 0 lần gọi withAdminLmsSession (Playwright)`);
      assert.equal(teacherPlaywrightCalls, 0, `Admin scan (${mode}) phải có 0 lần gọi BrowserManager.getPage`);
    }

    // Positive control for Admin Center Full Scan: valid ADMIN token + normal GraphQL query error STILL falls back to Playwright!
    resetLmsAuthCoordinatorForTest();
    writeTokenFile(adminTokenPath, { role: "ADMIN", expiresAtMs: Date.now() + 3600_000 });
    resetCounters();
    setLmsHttpTransportForTest(async ({ body }) => {
      const parsed = JSON.parse(String(body || "{}"));
      if (parsed.operationName === "teacherByUserId") {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: { teacherByUserId: { id: "t_admin", mainCentre: { id: "ctr_205", name: "205ALHP" } } },
            })
          ),
        };
      }
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: Buffer.from(
          JSON.stringify({ errors: [{ message: "Cannot query field classes on type Query" }] })
        ),
      };
    });
    const scanFallbackRes = await scanAdminCenterClasses({
      scope: "ALL",
      centerCode: "205ALHP",
      includeMakeup: false,
      teachingDeps: teachingDeps as any,
    });
    assert.equal(scanFallbackRes.success, false);
    assert.ok(
      scanFallbackRes.error?.includes("MOCK_ADMIN_PLAYWRIGHT_FALLBACK_TRIGGERED"),
      `Positive control Admin scan phải lùi về withAdminLmsSession, thực tế: ${scanFallbackRes.error}`
    );
    assert.equal(
      adminPlaywrightCalls,
      1,
      "Positive control: lỗi GraphQL dữ liệu bình thường trên Admin scan VẪN phải fallback Playwright (1 lần)"
    );
    console.log("  ✅ [T4] PASS: Admin Center Full Scan (429/503/AUTH_FAIL -> 1 Direct Auth & 0 Playwright; normal GQL -> Playwright fallback)");

    // =========================================================================
    // [T5] Admin Center BTVN / Single-Class Action (`syncAdminClassBtvnToTeaching`)
    // =========================================================================
    for (const mode of ["429", "503", "AUTH_FAIL"] as const) {
      resetLmsAuthCoordinatorForTest();
      invalidateCachedLmsToken("ADMIN");
      resetCounters();
      installTransientDirectAuthTransport(mode);

      const actRes = await syncAdminClassBtvnToTeaching("VT-C4K-P205A", {
        refreshFromLms: true,
        teachingDeps: teachingDeps as any,
      });
      assert.equal(actRes.success, false, `Admin BTVN sync (${mode}) phải trả success=false`);
      assert.equal(actRes.status, "FAILED", `Admin BTVN sync (${mode}) phải có status=FAILED`);
      assert.equal(directAuthCalls, 1, `Admin BTVN sync (${mode}) chỉ được gọi Direct Auth đúng 1 lần`);
      assert.equal(bootstrapCalls, 0, `Admin BTVN sync (${mode}) phải có 0 lần bootstrap`);
      assert.equal(adminPlaywrightCalls, 0, `Admin BTVN sync (${mode}) phải có 0 lần gọi withAdminLmsSession (Playwright)`);
      assert.equal(teacherPlaywrightCalls, 0, `Admin BTVN sync (${mode}) phải có 0 lần gọi BrowserManager.getPage`);
    }

    // Positive control for Admin Center BTVN / Single-Class Action: valid ADMIN token + normal GraphQL query error STILL falls back to Playwright!
    resetLmsAuthCoordinatorForTest();
    writeTokenFile(adminTokenPath, { role: "ADMIN", expiresAtMs: Date.now() + 3600_000 });
    resetCounters();
    setLmsHttpTransportForTest(async ({ body }) => {
      const parsed = JSON.parse(String(body || "{}"));
      if (parsed.operationName === "teacherByUserId") {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: { teacherByUserId: { id: "t_admin", mainCentre: { id: "ctr_205", name: "205ALHP" } } },
            })
          ),
        };
      }
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: Buffer.from(
          JSON.stringify({ errors: [{ message: "Cannot query field classesById" }] })
        ),
      };
    });
    const actFallbackRes = await syncAdminClassBtvnToTeaching("VT-C4K-P205A", {
      refreshFromLms: true,
      teachingDeps: teachingDeps as any,
    });
    assert.equal(actFallbackRes.success, false);
    assert.ok(
      actFallbackRes.error?.includes("MOCK_ADMIN_PLAYWRIGHT_FALLBACK_TRIGGERED"),
      `Positive control Admin BTVN sync phải lùi về withAdminLmsSession, thực tế: ${actFallbackRes.error}`
    );
    assert.equal(
      adminPlaywrightCalls,
      1,
      "Positive control: lỗi GraphQL dữ liệu bình thường trên Admin BTVN sync VẪN phải fallback Playwright (1 lần)"
    );
    console.log("  ✅ [T5] PASS: Admin Center BTVN / Single-Class Action (429/503/AUTH_FAIL -> 1 Direct Auth & 0 Playwright; normal GQL -> Playwright fallback)");

    // =========================================================================
    // [T6] HomeworkGradeWorker.saveApprovedGrades (MINDX_LMS_API_WRITE=true)
    //      Direct Auth 429 & Refresh 503 -> 1 auth/refresh call, 0 Playwright!
    //      Positive control: normal GraphQL error STILL falls back to Playwright!
    // =========================================================================
    const prevApiWriteEnv = process.env.MINDX_LMS_API_WRITE;
    process.env.MINDX_LMS_API_WRITE = "true";
    try {
      const gwClass = "VT-CSA-P205GW";
      const gwLmsId = "66f300000000000000002061";
      const gwSessionId = `${gwClass}_SESS_01`;
      const gwSubId = "SUB_P205_GW_1";
      jsonCfgMod.saveLmsClassIdMapping(gwClass, gwLmsId);
      studentRepo.upsert({
        studentId: "STU_GW_1",
        classId: gwClass,
        fullName: "Lê Hoàng Nam",
        isActive: 1,
      });
      const gwBaseRecord = {
        classId: gwClass,
        sessionId: gwSessionId,
        studentId: "STU_GW_1",
        submissionId: gwSubId,
        originalFileName: "hw1.py",
        fileHash: "sha256_hw1_p205",
        parseStatus: "PARSED" as const,
        decision: "GRADE" as const,
        calculatedScore: 90,
        teacherOverrideScore: null,
        criteriaGradesJson: "[]",
        feedbackHtml: "<p>Làm bài tốt!</p>",
        lmsSubmittedCount: 1,
        lmsSubmittedAt: "2026-10-05T10:00:00.000Z",
        lmsAttachmentsFingerprint: "fp_hw1_p205",
        lmsSubmissionStatus: "SUBMITTED",
      };
      const gwContentHash = computeHomeworkContentHash(gwBaseRecord);
      homeworkSubmissionRepo.upsert({
        ...gwBaseRecord,
        contentHash: gwContentHash,
        status: "APPROVED",
      });

      // T6a: Direct Auth 429 (without markedByOverride -> exercises L1139; and with markedByOverride -> exercises L410/L1161)
      for (const withMarkedBy of [false, true]) {
        resetLmsAuthCoordinatorForTest();
        invalidateCachedLmsToken("TEACHER");
        resetCounters();
        installTransientDirectAuthTransport("429");

        await assert.rejects(
          () =>
            HomeworkGradeWorker.saveApprovedGrades({
              classId: gwClass,
              classCode: gwClass,
              sessionId: gwSessionId,
              sessionNumber: 1,
              submissionIds: [gwSubId],
              ...(withMarkedBy ? { markedByOverride: "uid_teacher_p205" } : {}),
            } as any),
          (err: unknown) => isLmsTransientAuthError(err)
        );
        assert.equal(
          directAuthCalls,
          1,
          `HomeworkGradeWorker Direct Auth 429 (markedByOverride=${withMarkedBy}) chỉ được gọi Direct Auth đúng 1 lần (không nhân 4x!)`
        );
        assert.equal(bootstrapCalls, 0);
        assert.equal(
          teacherPlaywrightCalls,
          0,
          `HomeworkGradeWorker Direct Auth 429 (markedByOverride=${withMarkedBy}) tuyệt đối 0 lần mở Playwright`
        );
      }

      // T6b: Expired token + Firebase Refresh 503 -> 1 refresh call, 0 Playwright!
      for (const withMarkedBy of [false, true]) {
        resetLmsAuthCoordinatorForTest();
        writeTokenFile(teacherTokenPath, { role: "TEACHER", expiresAtMs: Date.now() - 60_000 });
        resetCounters();
        installTransientDirectAuthTransport("503");

        await assert.rejects(
          () =>
            HomeworkGradeWorker.saveApprovedGrades({
              classId: gwClass,
              classCode: gwClass,
              sessionId: gwSessionId,
              sessionNumber: 1,
              submissionIds: [gwSubId],
              ...(withMarkedBy ? { markedByOverride: "uid_teacher_p205" } : {}),
            } as any),
          (err: unknown) => isLmsTransientAuthError(err)
        );
        assert.equal(
          refreshCalls,
          1,
          `HomeworkGradeWorker Refresh 503 (markedByOverride=${withMarkedBy}) chỉ được gọi securetoken đúng 1 lần`
        );
        assert.equal(bootstrapCalls, 0);
        assert.equal(
          teacherPlaywrightCalls,
          0,
          `HomeworkGradeWorker Refresh 503 (markedByOverride=${withMarkedBy}) tuyệt đối 0 lần mở Playwright`
        );
      }

      // T6c: Positive control — valid token + normal GraphQL query error STILL falls back to Playwright (1 call)!
      resetLmsAuthCoordinatorForTest();
      writeTokenFile(teacherTokenPath, { role: "TEACHER", expiresAtMs: Date.now() + 3600_000 });
      resetCounters();
      setLmsHttpTransportForTest(async () => ({
        status: 200,
        headers: { "content-type": "application/json" },
        body: Buffer.from(
          JSON.stringify({ errors: [{ message: "Cannot query field findStudentSubmissionByClass" }] })
        ),
      }));
      await assert.rejects(
        () =>
          HomeworkGradeWorker.saveApprovedGrades({
            classId: gwClass,
            classCode: gwClass,
            sessionId: gwSessionId,
            submissionIds: [gwSubId],
          }),
        /MOCK_TEACHER_PLAYWRIGHT_FALLBACK_TRIGGERED/
      );
      assert.equal(
        teacherPlaywrightCalls,
        1,
        "Positive control: lỗi GraphQL dữ liệu bình thường trên HomeworkGradeWorker VẪN phải fallback Playwright (1 lần)"
      );
      console.log("  ✅ [T6] PASS: HomeworkGradeWorker.saveApprovedGrades (429/503 -> 1 auth/refresh call & 0 Playwright; normal GQL -> Playwright fallback)");

      // =========================================================================
      // [T7] CommentSaver.saveComments (cached lmsClassId, MINDX_LMS_API_WRITE=true)
      //      Direct Auth 429 & Refresh 503 & AUTH_FAIL -> 1 call (NO 3x fetchClassWriteContext amplification!), 0 Playwright!
      //      Positive control: normal GraphQL error STILL falls back to Playwright!
      // =========================================================================
      const csClass = "VT-CSA-P205CS";
      const csLmsId = "66f300000000000000002071";
      const csSessionId = `${csClass}_SESS_01`;
      jsonCfgMod.saveLmsClassIdMapping(csClass, csLmsId);
      classSessionRepo.upsert({
        sessionId: csSessionId,
        classId: csClass,
        className: csClass,
        sessionNumber: 1,
        date: "2026-10-05",
        topic: "Buổi 1: Làm quen",
      });
      studentRepo.upsert({
        studentId: "STU_CS_1",
        classId: csClass,
        fullName: "Phạm Gia Huy",
        isActive: 1,
      });
      const csFinalText =
        "- **Điểm mạnh của học viên:** Nắm bài nhanh.\n- **Điểm cần cải thiện:** Chú ý trình bày code gọn hơn.\n- **Lời khuyên:** Luyện tập thêm ở nhà.";
      sessionFeedbackRepo.upsert({
        classId: csClass,
        sessionId: csSessionId,
        studentId: "STU_CS_1",
        attendanceStatus: "PRESENT",
        finalText: csFinalText,
        contentHash: calculateSha256(csFinalText),
        status: "APPROVED",
      });

      for (const mode of ["429", "503", "AUTH_FAIL"] as const) {
        resetLmsAuthCoordinatorForTest();
        invalidateCachedLmsToken("TEACHER");
        resetCounters();
        installTransientDirectAuthTransport(mode);

        await assert.rejects(
          () =>
            CommentSaver.saveComments({
              classId: csClass,
              classCode: csClass,
              sessionId: csSessionId,
            }),
          (err: unknown) =>
            mode === "AUTH_FAIL"
              ? isLmsAuthFailureError(err)
              : isLmsTransientAuthError(err)
        );
        assert.equal(
          directAuthCalls,
          1,
          `CommentSaver.saveComments (${mode}, cached lmsClassId) chỉ được gọi Direct Auth đúng 1 lần (không nhân 3x qua fetchClassWriteContext!)`
        );
        assert.equal(bootstrapCalls, 0);
        assert.equal(
          teacherPlaywrightCalls,
          0,
          `CommentSaver.saveComments (${mode}) tuyệt đối 0 lần mở Playwright`
        );
      }

      // Expired token + Refresh 503 -> 1 refresh call, 0 Playwright!
      resetLmsAuthCoordinatorForTest();
      writeTokenFile(teacherTokenPath, { role: "TEACHER", expiresAtMs: Date.now() - 60_000 });
      resetCounters();
      installTransientDirectAuthTransport("503");

      await assert.rejects(
        () =>
          CommentSaver.saveComments({
            classId: csClass,
            classCode: csClass,
            sessionId: csSessionId,
          }),
        (err: unknown) => isLmsTransientAuthError(err)
      );
      assert.equal(refreshCalls, 1, "CommentSaver.saveComments (Refresh 503) chỉ được gọi securetoken đúng 1 lần");
      assert.equal(bootstrapCalls, 0);
      assert.equal(teacherPlaywrightCalls, 0);

      // Positive control — valid token + normal GraphQL query error STILL falls back to Playwright (1 call)!
      resetLmsAuthCoordinatorForTest();
      writeTokenFile(teacherTokenPath, { role: "TEACHER", expiresAtMs: Date.now() + 3600_000 });
      resetCounters();
      setLmsHttpTransportForTest(async () => ({
        status: 200,
        headers: { "content-type": "application/json" },
        body: Buffer.from(
          JSON.stringify({ errors: [{ message: "Cannot query field classesById on type Query" }] })
        ),
      }));
      await assert.rejects(
        () =>
          CommentSaver.saveComments({
            classId: csClass,
            classCode: csClass,
            sessionId: csSessionId,
          }),
        /MOCK_TEACHER_PLAYWRIGHT_FALLBACK_TRIGGERED/
      );
      assert.equal(
        teacherPlaywrightCalls,
        1,
        "Positive control: lỗi GraphQL dữ liệu bình thường trên CommentSaver VẪN phải fallback Playwright (1 lần)"
      );
      console.log("  ✅ [T7] PASS: CommentSaver.saveComments (cached lmsClassId 429/503/AUTH_FAIL -> 1 call & 0 Playwright; normal GQL -> Playwright fallback)");
    } finally {
      if (prevApiWriteEnv === undefined) delete process.env.MINDX_LMS_API_WRITE;
      else process.env.MINDX_LMS_API_WRITE = prevApiWriteEnv;
    }

    console.log("\n✅ TẤT CẢ 7/7 NHÓM KIỂM THỬ PACK 1 P2-05 (v3.9.47) ĐỀU PASS 100%!");
  } finally {
    bmInstance.getPage = origGetPage;
    (authService as any).ensureAuthenticated = origEnsureAuth;
    AuthService.prototype.withAdminLmsSession = origProtoWithAdmin;
    (taskQueue as any).enqueue = origQueueEnqueue;
    setLmsHttpTransportForTest(null);
    setLmsBootstrapHandlerForTest(null);
    setLmsDirectAuthEnabledForTest(null);
    resetLmsAuthCoordinatorForTest();
    try {
      closeDb();
    } catch {}
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    } catch {}
  }
}

main().catch((err) => {
  console.error("❌ TEST FAILED:", err);
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  } catch {}
  process.exit(1);
});
