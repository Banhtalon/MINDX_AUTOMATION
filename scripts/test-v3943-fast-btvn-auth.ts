/**
 * ISOLATED REGRESSION & VERIFICATION SUITE — v3.9.43 (Item 5: Fast Pure-API BTVN & No Double LMS Auth Loop)
 *
 * 100% isolated inside `os.tmpdir()` (zero reads/writes to live `data/mindx_bot.db`, `data/`, or `playwright-auth/`):
 * - [T1] `isLmsAuthFailureError`, `hasCachedOrRefreshableToken`, and `noPlaywrightBootstrap` guard
 * - [T2] `ScoreScraper.scrapeClassScores` stops immediately on `[Auth Error]` (0 Playwright fallback / 0 double login)
 * - [T3] `ClassSyncer` (`syncClass`, `fetchRunningClasses`, `fetchClassDatesFromLms`, `resolveLmsClassId`)
 *        stops immediately on `[Auth Error]` (0 Playwright double login), while preserving fallback on non-auth errors
 * - [T4] `ScoreScraper.fetchScorePayloadsViaApi` parallelizes `GetClassById` + `FindStudentSubmissionByClass`
 *        when `lmsClassId` is cached (and after `findClassByCode`), handles stale cache fallback, skips submissions
 *        for Robotics, and strictly rejects classId/classCode mismatches
 * - [T5] `ScoreScraper.tryFastPureApiScrapeClassScores` succeeds with 0 Playwright calls on valid/refreshable token,
 *        returns `{ handled: false }` cleanly (0 Playwright calls) when token is missing or revoked, and surfaces
 *        `{ handled: true, authError }` on explicit auth mismatch
 * - [T6] `authService.ensureAuthenticated` -> `login` skips redundant pre-auth check, detects CAPTCHA early,
 *        saves debug screenshot on timeout (and tolerates mock pages lacking `screenshot`), and redacts URL query/secrets
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3943-fast-btvn-auth-"));
const tokenDir = path.join(tmpRoot, "tokens");
const configDir = path.join(tmpRoot, "config");
const roleStateDir = path.join(tmpRoot, "role-state");
const debugShotDir = path.join(tmpRoot, "debug-shots");
fs.mkdirSync(tokenDir, { recursive: true });
fs.mkdirSync(configDir, { recursive: true });
fs.mkdirSync(roleStateDir, { recursive: true });
fs.mkdirSync(debugShotDir, { recursive: true });

(process.env as Record<string, string | undefined>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = path.join(tmpRoot, "mindx_v3943_test.db");
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tmpRoot, "running_classes.json");
process.env.MINDX_CONFIG_DIR = configDir;
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(configDir, "lms_class_ids.json");
process.env.MINDX_LMS_TOKEN_DIR = tokenDir;
process.env.MINDX_ROLE_STATE_DIR = roleStateDir;
process.env.MINDX_DEBUG_SCREENSHOT_DIR = debugShotDir;
process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
process.env.MINDX_LMS_API_READ = "true";
process.env.MINDX_ALLOW_TEST_HOSTS = "1";
process.env.LMS_USERNAME = "teacher.v3943";
process.env.LMS_PASSWORD = "SuperSecretV3943Password!";
process.env.ADMIN_LMS_USERNAME = "admin.v3943";
process.env.ADMIN_LMS_PASSWORD = "AdminSecretV3943Password!";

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
  const nowSec = Math.floor(Date.now() / 1000);
  const email = overrides.email ?? "teacher.v3943@mindx.edu.vn";
  const expiresAtMs = overrides.expiresAtMs ?? Date.now() + 3600_000;
  const idToken =
    overrides.idToken ??
    makeUnsignedJwt({
      email,
      user_id: overrides.userId ?? "uid_v3943_t1",
      exp: Math.floor(expiresAtMs / 1000),
    });
  fs.writeFileSync(
    filePath,
    JSON.stringify(
      {
        role: overrides.role ?? "TEACHER",
        username: overrides.username ?? "teacher.v3943",
        email,
        userId: overrides.userId ?? "uid_v3943_t1",
        firebaseApiKey:
          overrides.firebaseApiKey !== undefined
            ? overrides.firebaseApiKey
            : "AIzaSyTestFirebaseKeyV39430000000000",
        idToken,
        refreshToken:
          overrides.refreshToken !== undefined ? overrides.refreshToken : "refresh_v3943_valid",
        expiresAtMs,
        updatedAt: new Date().toISOString(),
      },
      null,
      2
    ),
    "utf8"
  );
}

function makeMockClassPayload(classCode: string, lmsClassId: string) {
  return {
    id: lmsClassId,
    name: classCode,
    status: "RUNNING",
    startDate: "2026-10-01T00:00:00.000Z",
    endDate: "2027-01-20T00:00:00.000Z",
    course: { id: "CRS_1", name: "Computer Science Advance", shortName: "CSA" },
    centre: { id: "CTR_1", name: "Vung Tau", shortName: "VT" },
    students: [
      { activeInClass: true, student: { id: "CRM_S1", fullName: "Nguyễn Minh An" } },
      { activeInClass: true, student: { id: "CRM_S2", fullName: "Trần Gia Bảo" } },
    ],
    slots: [
      {
        _id: "SLOT_01",
        index: 0,
        date: "2026-10-01T00:00:00.000Z",
        startTime: "18:00",
        endTime: "20:00",
        studentAttendance: [
          {
            status: "PRESENT",
            comment: "",
            commentByAreas: [],
            student: { id: "CRM_S1", fullName: "Nguyễn Minh An" },
          },
        ],
      },
    ],
  };
}

function makeMockSubmissionPayload(classCode: string, lmsClassId: string) {
  return {
    classId: lmsClassId,
    classCode,
    lessons: [{ id: "LES_1", name: "Homework 1", type: "REVIEW_AND_PRACTICE", displayOrder: 1 }],
    students: [
      { id: "CRM_S1", studentUid: "UID_S1", displayName: "Nguyễn Minh An" },
      { id: "CRM_S2", studentUid: "UID_S2", displayName: "Trần Gia Bảo" },
    ],
    submissions: [
      {
        id: "SUB_S1_1",
        classId: lmsClassId,
        lessonId: "LES_1",
        studentUid: "UID_S1",
        category: "PRACTICE_TASK1",
        status: "MARKED",
        score: 90,
        submittedAt: "2026-10-05T10:00:00.000Z",
        content: { attachments: ["1700000000000_hw1.py"] },
      },
    ],
  };
}

function createFakeLoginPage(options: {
  initialUrl: string;
  bodyText?: string;
  includeScreenshot?: boolean;
  onScreenshot?: (path: string) => void;
}) {
  let currentUrl = options.initialUrl;
  let fillCalls = 0;
  let submitClicks = 0;
  const fakeLocator = (selector: string) => ({
    first: () => ({
      isVisible: async () => {
        if (selector.includes("password") || selector.includes('type="password"')) return true;
        if (selector.includes("recaptcha") || selector.includes("hcaptcha") || selector.includes("turnstile")) {
          return false;
        }
        return false;
      },
      waitFor: async () => {},
      click: async () => {
        if (selector.includes("submit") || selector.includes("Đăng nhập") || selector.includes("Login")) {
          submitClicks++;
        }
      },
      fill: async () => {
        fillCalls++;
      },
      inputValue: async () => "filled",
      pressSequentially: async () => {},
    }),
  });

  const page: any = {
    url: () => currentUrl,
    goto: async (url: string) => {
      if (url.includes("lms.mindx.edu.vn")) {
        // Simulate LMS always redirecting back to SSO login
        currentUrl = options.initialUrl;
      } else {
        currentUrl = url;
      }
    },
    waitForTimeout: async () => {},
    locator: fakeLocator,
    evaluate: async (fnOrStr: any) => {
      if (typeof fnOrStr === "string") return undefined;
      const src = String(fnOrStr);
      if (src.includes("innerText")) {
        return options.bodyText ?? "Đăng nhập MindX SSO";
      }
      return {};
    },
    context: () => ({
      cookies: async () => [],
      clearCookies: async () => {},
      addCookies: async () => {},
    }),
    on: () => {},
    off: () => {},
    __stats: () => ({ fillCalls, submitClicks }),
  };

  if (options.includeScreenshot !== false) {
    page.screenshot = async (opts: { path: string }) => {
      if (options.onScreenshot) options.onScreenshot(opts.path);
      fs.mkdirSync(path.dirname(opts.path), { recursive: true });
      fs.writeFileSync(opts.path, Buffer.from("FAKE_PNG_BYTES"));
    };
  }
  return page;
}

async function main() {
  const lmsHttpMod = await import("../src/lib/lms/lms-http-client");
  const authMod = await import("../src/lib/playwright/auth");
  const scoreMod = await import("../src/lib/playwright/scrape-scores");
  const syncMod = await import("../src/lib/playwright/sync-class");
  const browserMod = await import("../src/lib/playwright/browser-manager");
  const sqliteMod = await import("../src/lib/db/sqlite");
  const jsonCfgMod = await import("../src/lib/db/json-config");

  const {
    isLmsAuthFailureError,
    isLmsTokenBootstrapRequiredError,
    invalidateCachedLmsToken,
    lmsHttpClient,
    resolveLmsTokenFilePath,
    setLmsBootstrapHandlerForTest,
    setLmsHttpTransportForTest,
  } = lmsHttpMod;
  const { authService } = authMod;
  const { ScoreScraper } = scoreMod;
  const { ClassSyncer } = syncMod;
  const { BrowserManager } = browserMod;
  const { jobLogRepo, closeDb } = sqliteMod;

  const bmInstance = BrowserManager.getInstance() as any;
  const origGetPage = bmInstance.getPage.bind(bmInstance);
  const origEnsureAuth = authService.ensureAuthenticated.bind(authService);
  const origCheckAuthStatus = authService.checkAuthStatus.bind(authService);
  const origLogin = authService.login.bind(authService);

  const teacherTokenPath = resolveLmsTokenFilePath("TEACHER");
  let browserGetPageCalls = 0;
  let ensureAuthCalls = 0;

  try {
    console.log("=== [v3.9.43] BẮT ĐẦU KIỂM THỬ FAST PURE-API BTVN & CHỐNG DOUBLE AUTH LOOP ===");

    // =========================================================================
    // [T1] isLmsAuthFailureError, hasCachedOrRefreshableToken & noPlaywrightBootstrap
    // =========================================================================
    assert.equal(isLmsAuthFailureError(new Error("[Auth Error] Không thể xác thực LMS (TEACHER): ...")), true);
    assert.equal(isLmsAuthFailureError(new Error("[Auth Role Mismatch] Phiên LMS không khớp")), true);
    assert.equal(isLmsAuthFailureError(new Error("[Auth Restore Error] Khôi phục thất bại")), true);
    assert.equal(isLmsAuthFailureError(new Error("Tài khoản bị khóa USER_DISABLED")), true);
    assert.equal(isLmsAuthFailureError(new Error("Yêu cầu MFA_REQUIRED")), true);
    assert.equal(isLmsAuthFailureError(new Error("Yêu cầu CAPTCHA_REQUIRED")), true);
    assert.equal(isLmsAuthFailureError(new Error("wrongLoginCredentials")), true);
    assert.equal(isLmsAuthFailureError(new Error("Chưa cấu hình tài khoản hoặc mật khẩu LMS")), true);
    assert.equal(
      isLmsAuthFailureError(new Error("Đã gửi form đăng nhập LMS nhưng chưa phát hiện phiên thành công")),
      true
    );
    assert.equal(isLmsAuthFailureError(new Error("Lỗi đăng nhập LMS (URL: base.mindx.edu.vn/login)")), true);

    assert.equal(isLmsAuthFailureError(new Error("QUEUE_STOPPED: Dừng khẩn cấp")), false);
    assert.equal(
      isLmsAuthFailureError(new Error("[Token Bootstrap Required] Chưa có token trên đĩa")),
      false
    );
    assert.equal(
      isLmsTokenBootstrapRequiredError(new Error("[Token Bootstrap Required] Chưa có token")),
      true
    );
    assert.equal(isLmsAuthFailureError(new Error("SIMULATED_NETWORK_TIMEOUT")), false);
    assert.equal(isLmsAuthFailureError(new Error("LMS GraphQL HTTP 500")), false);
    assert.equal(isLmsAuthFailureError(null), false);

    // hasCachedOrRefreshableToken checks (pure local, 0 network, 0 Playwright)
    invalidateCachedLmsToken("TEACHER");
    assert.equal(lmsHttpClient.hasCachedOrRefreshableToken("TEACHER"), false, "Thiếu file -> false");

    writeTokenFile(teacherTokenPath, {
      email: "wrong.other@mindx.edu.vn",
      username: "wrong.other",
      expiresAtMs: Date.now() + 3600_000,
    });
    assert.equal(
      lmsHttpClient.hasCachedOrRefreshableToken("TEACHER"),
      false,
      "Lệch username -> false"
    );

    writeTokenFile(teacherTokenPath, {
      expiresAtMs: Date.now() - 60_000,
      refreshToken: "",
      firebaseApiKey: "",
    });
    assert.equal(
      lmsHttpClient.hasCachedOrRefreshableToken("TEACHER"),
      false,
      "Hết hạn và không có refreshToken -> false"
    );

    writeTokenFile(teacherTokenPath, {
      expiresAtMs: Date.now() + 3600_000,
      refreshToken: "",
      firebaseApiKey: "",
    });
    assert.equal(
      lmsHttpClient.hasCachedOrRefreshableToken("TEACHER"),
      true,
      "Còn hạn hợp lệ -> true"
    );

    writeTokenFile(teacherTokenPath, {
      expiresAtMs: Date.now() - 60_000,
      refreshToken: "refresh_ok",
      firebaseApiKey: "AIzaSyValidKey1234567890",
    });
    assert.equal(
      lmsHttpClient.hasCachedOrRefreshableToken("TEACHER"),
      true,
      "Hết hạn nhưng có refreshToken + firebaseApiKey -> true"
    );

    // noPlaywrightBootstrap MUST NEVER call bootstrap handler or Playwright
    let t1BootstrapCalls = 0;
    setLmsBootstrapHandlerForTest(async () => {
      t1BootstrapCalls++;
      throw new Error("SHOULD_NEVER_BOOTSTRAP");
    });
    invalidateCachedLmsToken("TEACHER");
    await assert.rejects(
      () => lmsHttpClient.getValidTokenRecord("TEACHER", { noPlaywrightBootstrap: true }),
      /\[Token Bootstrap Required\]/
    );
    assert.equal(t1BootstrapCalls, 0, "noPlaywrightBootstrap phải có 0 lần bootstrap khi thiếu token");

    // Valid token locally -> LMS 401 -> refresh fails HTTP 400 -> throws [Token Bootstrap Required] with 0 bootstrap calls
    writeTokenFile(teacherTokenPath, { expiresAtMs: Date.now() + 3600_000 });
    setLmsHttpTransportForTest(async ({ url }) => {
      if (url.includes("securetoken.googleapis.com")) {
        return {
          status: 400,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ error: { message: "INVALID_REFRESH_TOKEN" } })),
        };
      }
      return {
        status: 401,
        headers: { "content-type": "application/json" },
        body: Buffer.from(JSON.stringify({ errors: [{ message: "JWT expired" }] })),
      };
    });
    await assert.rejects(
      () =>
        lmsHttpClient.gql({
          role: "TEACHER",
          query: "query { ping }",
          noPlaywrightBootstrap: true,
        }),
      /\[Token Bootstrap Required\]/
    );
    assert.equal(t1BootstrapCalls, 0, "gql(noPlaywrightBootstrap) sau 401+refresh lỗi không được gọi bootstrap");
    console.log("  ✅ [T1] PASS: isLmsAuthFailureError, hasCachedOrRefreshableToken & noPlaywrightBootstrap");

    // =========================================================================
    // [T2] ScoreScraper.scrapeClassScores stops immediately on [Auth Error] (0 Playwright fallback)
    // =========================================================================
    invalidateCachedLmsToken("TEACHER");
    browserGetPageCalls = 0;
    ensureAuthCalls = 0;
    let t2BootstrapCalls = 0;

    bmInstance.getPage = async () => {
      browserGetPageCalls++;
      throw new Error("MOCK_PLAYWRIGHT_FALLBACK_TRIGGERED");
    };
    (authService as any).ensureAuthenticated = async () => {
      ensureAuthCalls++;
      throw new Error("SECOND_LOGIN_ATTEMPT_SHOULD_NOT_HAPPEN");
    };
    setLmsBootstrapHandlerForTest(async () => {
      t2BootstrapCalls++;
      throw new Error(
        "[Auth Error] Không thể xác thực LMS (TEACHER): Đã gửi form đăng nhập LMS nhưng chưa phát hiện phiên thành công (URL: base.mindx.edu.vn/login)."
      );
    });

    const t2Res = await ScoreScraper.scrapeClassScores("VT-C4K-AUTH01");
    assert.equal(t2Res.success, false);
    assert.ok(t2Res.error?.includes("[Auth Error]"), `Expected [Auth Error], got: ${t2Res.error}`);
    assert.equal(t2BootstrapCalls, 1, "Chỉ được thử bootstrap đúng 1 lần");
    assert.equal(
      browserGetPageCalls,
      0,
      "ScoreScraper tuyệt đối KHÔNG được lùi về Playwright khi gặp [Auth Error]"
    );
    assert.equal(
      ensureAuthCalls,
      0,
      "ScoreScraper tuyệt đối KHÔNG được gọi ensureAuthenticated lần 2 khi gặp [Auth Error]"
    );
    const t2Logs = jobLogRepo.getRecentLogs(20).filter((l) => l.classId === "VT-C4K-AUTH01");
    assert.ok(
      t2Logs.some((l) => l.level === "ERROR" && l.message.includes("[Auth Error]")),
      "Phải ghi nhật ký mức ERROR cho lỗi [Auth Error]"
    );
    assert.ok(
      !t2Logs.some((l) => l.message.includes("Chuyển sang Playwright dự phòng")),
      "Không được ghi log WARN chuyển sang Playwright dự phòng khi gặp [Auth Error]"
    );

    // Control check: non-auth API network error STILL falls back to Playwright
    writeTokenFile(teacherTokenPath, { expiresAtMs: Date.now() + 3600_000 });
    setLmsHttpTransportForTest(async () => {
      throw new Error("SIMULATED_NETWORK_TIMEOUT");
    });
    const beforeNonAuthScoreCalls = browserGetPageCalls;
    const t2NonAuthRes = await ScoreScraper.scrapeClassScores("VT-C4K-NET01");
    assert.equal(t2NonAuthRes.success, false);
    assert.equal(
      browserGetPageCalls,
      beforeNonAuthScoreCalls + 1,
      "Lỗi mạng không phải Auth vẫn phải cho phép lùi về Playwright dự phòng"
    );
    console.log("  ✅ [T2] PASS: ScoreScraper dừng ngay trên [Auth Error] (0 double-login), giữ fallback cho lỗi mạng");

    // =========================================================================
    // [T3] ClassSyncer stops immediately on [Auth Error] (0 Playwright double-login)
    // =========================================================================
    invalidateCachedLmsToken("TEACHER");
    browserGetPageCalls = 0;
    ensureAuthCalls = 0;
    let t3BootstrapCalls = 0;
    setLmsBootstrapHandlerForTest(async () => {
      t3BootstrapCalls++;
      throw new Error(
        "[Auth Error] Không thể xác thực LMS (TEACHER): Sai tài khoản hoặc mật khẩu đăng nhập LMS (wrongLoginCredentials)."
      );
    });

    const syncAuthRes = await ClassSyncer.syncClass("VT-C4K-SYNCAUTH");
    assert.equal(syncAuthRes.success, false);
    assert.ok(syncAuthRes.error?.includes("[Auth Error]"));

    const runningAuthRes = await ClassSyncer.fetchRunningClasses({ persistToConfig: false });
    assert.equal(runningAuthRes.success, false);
    assert.ok(runningAuthRes.error?.includes("[Auth Error]"));

    const datesAuthRes = await ClassSyncer.fetchClassDatesFromLms("VT-C4K-SYNCAUTH");
    assert.equal(datesAuthRes.success, false);
    assert.ok(datesAuthRes.error?.includes("[Auth Error]"));

    const resolveIdAuthRes = await ClassSyncer.resolveLmsClassId("VT-C4K-SYNCAUTH", {
      persistToConfig: false,
    });
    assert.equal(resolveIdAuthRes.success, false);
    assert.ok(resolveIdAuthRes.error?.includes("[Auth Error]"));

    assert.equal(t3BootstrapCalls, 4, "Mỗi lời gọi chỉ thử bootstrap đúng 1 lần");
    assert.equal(
      browserGetPageCalls,
      0,
      "Cả 4 luồng ClassSyncer đều phải có 0 lần fallback Playwright khi gặp [Auth Error]"
    );
    assert.equal(
      ensureAuthCalls,
      0,
      "Cả 4 luồng ClassSyncer đều phải có 0 lần gọi ensureAuthenticated lần 2"
    );

    // Control check: non-auth error on syncClass still falls back to Playwright
    writeTokenFile(teacherTokenPath, { expiresAtMs: Date.now() + 3600_000 });
    setLmsHttpTransportForTest(async () => {
      throw new Error("SIMULATED_GRAPHQL_DOWN");
    });
    await assert.rejects(
      () => ClassSyncer.syncClass("VT-C4K-SYNCNET"),
      /MOCK_PLAYWRIGHT_FALLBACK_TRIGGERED/
    );
    assert.equal(browserGetPageCalls, 1, "Lỗi non-auth trên syncClass vẫn fallback Playwright bình thường");
    console.log("  ✅ [T3] PASS: ClassSyncer (syncClass/fetchRunningClasses/dates/resolveId) chặn 100% double-login");

    // =========================================================================
    // [T4] Parallel fetchScorePayloadsViaApi + Stale Cache Fallback + Robotics + Mismatch Guards
    // =========================================================================
    writeTokenFile(teacherTokenPath, { expiresAtMs: Date.now() + 3600_000 });
    browserGetPageCalls = 0;

    const parClassCode = "VT-CSA-PAR01";
    const parLmsId = "66f300000000000000000001";
    jsonCfgMod.saveLmsClassIdMapping(parClassCode, parLmsId);

    let inFlight = 0;
    let maxConcurrent = 0;
    let getClassCalls = 0;
    let submissionCalls = 0;

    setLmsHttpTransportForTest(async ({ body }) => {
      const req = JSON.parse(String(body || "{}"));
      const op = req.operationName;
      if (op === "GetClassById" || op === "FindStudentSubmissionByClass") {
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        await new Promise((r) => setTimeout(r, 45));
        inFlight--;
      }
      if (op === "GetClassById") {
        getClassCalls++;
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: { classesById: makeMockClassPayload(parClassCode, parLmsId) },
            })
          ),
        };
      }
      if (op === "FindStudentSubmissionByClass") {
        submissionCalls++;
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: {
                findStudentSubmissionByClass: makeMockSubmissionPayload(parClassCode, parLmsId),
              },
            })
          ),
        };
      }
      return { status: 404, headers: {}, body: Buffer.alloc(0) };
    });

    const parRes = await ScoreScraper.scrapeClassScores(parClassCode, { apiOnly: true });
    assert.equal(parRes.success, true, `Parallel scrape failed: ${parRes.error}`);
    assert.equal(maxConcurrent, 2, "GetClassById và FindStudentSubmissionByClass PHẢI chạy song song (maxConcurrent === 2)");
    assert.equal(getClassCalls, 1);
    assert.equal(submissionCalls, 1);
    assert.equal(parRes.rows[0].cells["LES_1"].score, 90);
    assert.equal(browserGetPageCalls, 0);

    // Sub-case T4b: Robotics class skips FindStudentSubmissionByClass completely
    const robCode = "VT-ROB-PAR02";
    const robLmsId = "66f300000000000000000002";
    jsonCfgMod.saveLmsClassIdMapping(robCode, robLmsId);
    getClassCalls = 0;
    submissionCalls = 0;
    setLmsHttpTransportForTest(async ({ body }) => {
      const req = JSON.parse(String(body || "{}"));
      if (req.operationName === "GetClassById") {
        getClassCalls++;
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: { classesById: makeMockClassPayload(robCode, robLmsId) },
            })
          ),
        };
      }
      if (req.operationName === "FindStudentSubmissionByClass") {
        submissionCalls++;
      }
      return { status: 404, headers: {}, body: Buffer.alloc(0) };
    });
    const robRes = await ScoreScraper.scrapeClassScores(robCode, { apiOnly: true });
    assert.equal(robRes.success, true, `Robotics scrape failed: ${robRes.error}`);
    assert.equal(getClassCalls, 1);
    assert.equal(submissionCalls, 0, "Lớp Robotics không được gọi FindStudentSubmissionByClass");

    // Sub-case T4c: Stale cached lmsClassId -> discards BOTH stale payloads & falls back to findClassByCode -> parallel fetch real class
    const staleCode = "VT-CSA-STALE03";
    const wrongCachedId = "66f300000000000000000099";
    const realResolvedId = "66f300000000000000000003";
    jsonCfgMod.saveLmsClassIdMapping(staleCode, wrongCachedId);
    inFlight = 0;
    maxConcurrent = 0;
    let findByCodeCalls = 0;

    setLmsHttpTransportForTest(async ({ body }) => {
      const req = JSON.parse(String(body || "{}"));
      const op = req.operationName;
      if (op === "LmsGetClasses") {
        findByCodeCalls++;
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: {
                classes: {
                  data: [{ id: realResolvedId, name: staleCode, status: "RUNNING" }],
                  pagination: { total: 1 },
                },
              },
            })
          ),
        };
      }
      if (op === "GetClassById") {
        const reqId = req.variables?.id;
        if (reqId === realResolvedId) {
          inFlight++;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          await new Promise((r) => setTimeout(r, 40));
          inFlight--;
        }
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: {
                classesById:
                  reqId === wrongCachedId
                    ? makeMockClassPayload("VT-CSA-OTHER99", wrongCachedId)
                    : makeMockClassPayload(staleCode, realResolvedId),
              },
            })
          ),
        };
      }
      if (op === "FindStudentSubmissionByClass") {
        const reqId = req.variables?.payload?.classId;
        if (reqId === realResolvedId) {
          inFlight++;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          await new Promise((r) => setTimeout(r, 40));
          inFlight--;
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: Buffer.from(
              JSON.stringify({
                data: {
                  findStudentSubmissionByClass: makeMockSubmissionPayload(staleCode, realResolvedId),
                },
              })
            ),
          };
        }
        // Stale cached id returns OTHER class's submissions (must be discarded!)
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: {
                findStudentSubmissionByClass: makeMockSubmissionPayload("VT-CSA-OTHER99", wrongCachedId),
              },
            })
          ),
        };
      }
      return { status: 404, headers: {}, body: Buffer.alloc(0) };
    });

    const staleRes = await ScoreScraper.scrapeClassScores(staleCode, { apiOnly: true });
    assert.equal(staleRes.success, true, `Stale fallback failed: ${staleRes.error}`);
    assert.equal(staleRes.lmsClassId, realResolvedId);
    assert.equal(findByCodeCalls, 1, "Phải tự tra findClassByCode khi lmsClassId đệm bị lệch lớp");
    assert.equal(maxConcurrent, 2, "Sau khi findClassByCode tìm được ID thật cũng phải tải song song");

    // Sub-case T4d: Strict mismatch rejection when FindStudentSubmissionByClass returns a submission from another class
    const mismatchCode = "VT-CSA-MISMATCH04";
    const mismatchId = "66f300000000000000000004";
    jsonCfgMod.saveLmsClassIdMapping(mismatchCode, mismatchId);
    setLmsHttpTransportForTest(async ({ body }) => {
      const req = JSON.parse(String(body || "{}"));
      if (req.operationName === "GetClassById") {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: { classesById: makeMockClassPayload(mismatchCode, mismatchId) },
            })
          ),
        };
      }
      if (req.operationName === "FindStudentSubmissionByClass") {
        const badSub = makeMockSubmissionPayload(mismatchCode, mismatchId);
        badSub.submissions[0].classId = "66f300000000000000009999";
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: { findStudentSubmissionByClass: badSub },
            })
          ),
        };
      }
      return { status: 404, headers: {}, body: Buffer.alloc(0) };
    });

    const mismatchRes = await ScoreScraper.scrapeClassScores(mismatchCode, { apiOnly: true });
    assert.equal(mismatchRes.success, false, "Bắt buộc từ chối bài nộp có classId lệch lớp");
    assert.ok(
      mismatchRes.error?.includes("thuộc lớp khác"),
      `Expected mismatch error, got: ${mismatchRes.error}`
    );
    console.log("  ✅ [T4] PASS: Parallel GetClassById+Submissions, stale cache fallback, Robotics skip & mismatch guard");

    // =========================================================================
    // [T5] ScoreScraper.tryFastPureApiScrapeClassScores
    // =========================================================================
    const fastCode = "VT-CSA-FAST05";
    const fastLmsId = "66f300000000000000000005";
    jsonCfgMod.saveLmsClassIdMapping(fastCode, fastLmsId);
    browserGetPageCalls = 0;
    let fastBootstrapCalls = 0;
    let fastHttpCalls = 0;

    setLmsBootstrapHandlerForTest(async () => {
      fastBootstrapCalls++;
      throw new Error("FAST_PATH_MUST_NEVER_BOOTSTRAP");
    });

    // 5a: Missing token -> { handled: false } with 0 Playwright, 0 bootstrap, 0 HTTP!
    invalidateCachedLmsToken("TEACHER");
    setLmsHttpTransportForTest(async () => {
      fastHttpCalls++;
      return { status: 500, headers: {}, body: Buffer.alloc(0) };
    });
    const noTokRes = await ScoreScraper.tryFastPureApiScrapeClassScores(fastCode);
    assert.equal(noTokRes.handled, false);
    assert.equal(browserGetPageCalls, 0);
    assert.equal(fastBootstrapCalls, 0);
    assert.equal(fastHttpCalls, 0, "Thiếu token phải trả { handled: false } ngay với 0 HTTP calls");

    // 5b: Valid cached token -> { handled: true, result } with 0 Playwright & 0 bootstrap
    writeTokenFile(teacherTokenPath, { expiresAtMs: Date.now() + 3600_000 });
    setLmsHttpTransportForTest(async ({ body }) => {
      fastHttpCalls++;
      const req = JSON.parse(String(body || "{}"));
      if (req.operationName === "GetClassById") {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: { classesById: makeMockClassPayload(fastCode, fastLmsId) },
            })
          ),
        };
      }
      if (req.operationName === "FindStudentSubmissionByClass") {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: {
                findStudentSubmissionByClass: makeMockSubmissionPayload(fastCode, fastLmsId),
              },
            })
          ),
        };
      }
      return { status: 404, headers: {}, body: Buffer.alloc(0) };
    });
    const fastOk = await ScoreScraper.tryFastPureApiScrapeClassScores(fastCode);
    assert.equal(fastOk.handled, true);
    assert.equal(fastOk.authError, undefined);
    assert.equal(fastOk.result?.success, true);
    assert.equal(fastOk.result?.rows[0]?.cells["LES_1"]?.score, 90);
    assert.equal(browserGetPageCalls, 0);
    assert.equal(fastBootstrapCalls, 0);

    // 5c: Expired token + valid refreshToken -> auto-refreshes via pure Node HTTPS & succeeds!
    const refreshedJwt = makeUnsignedJwt({
      email: "teacher.v3943@mindx.edu.vn",
      user_id: "uid_v3943_t1",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    writeTokenFile(teacherTokenPath, { expiresAtMs: Date.now() - 60_000 });
    let fastRefreshCalls = 0;
    setLmsHttpTransportForTest(async ({ url, body }) => {
      if (url.includes("securetoken.googleapis.com")) {
        fastRefreshCalls++;
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              id_token: refreshedJwt,
              refresh_token: "refresh_v3943_new",
              expires_in: "3600",
              user_id: "uid_v3943_t1",
            })
          ),
        };
      }
      const req = JSON.parse(String(body || "{}"));
      if (req.operationName === "GetClassById") {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: { classesById: makeMockClassPayload(fastCode, fastLmsId) },
            })
          ),
        };
      }
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: Buffer.from(
          JSON.stringify({
            data: { findStudentSubmissionByClass: makeMockSubmissionPayload(fastCode, fastLmsId) },
          })
        ),
      };
    });
    const fastRefreshed = await ScoreScraper.tryFastPureApiScrapeClassScores(fastCode);
    assert.equal(fastRefreshed.handled, true);
    assert.equal(fastRefreshed.result?.success, true);
    assert.equal(fastRefreshCalls, 1, "Refresh song song phải được gộp đúng 1 lần gọi securetoken");
    assert.equal(browserGetPageCalls, 0);
    assert.equal(fastBootstrapCalls, 0);

    // 5d: Expired token + revoked refreshToken (HTTP 400) -> { handled: false } with 0 Playwright!
    writeTokenFile(teacherTokenPath, { expiresAtMs: Date.now() - 60_000 });
    setLmsHttpTransportForTest(async ({ url }) => {
      if (url.includes("securetoken.googleapis.com")) {
        return {
          status: 400,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ error: { message: "TOKEN_EXPIRED" } })),
        };
      }
      return { status: 401, headers: {}, body: Buffer.alloc(0) };
    });
    const revokedRes = await ScoreScraper.tryFastPureApiScrapeClassScores(fastCode);
    assert.equal(revokedRes.handled, false, "Refresh token bị thu hồi phải trả { handled: false } để xếp hàng Playwright");
    assert.equal(browserGetPageCalls, 0);
    assert.equal(fastBootstrapCalls, 0);

    // 5e: Refresh returns [Auth Role Mismatch] -> { handled: true, authError } with 0 Playwright!
    writeTokenFile(teacherTokenPath, { expiresAtMs: Date.now() - 60_000 });
    const wrongAdminJwt = makeUnsignedJwt({
      email: "admin.v3943@mindx.edu.vn",
      user_id: "uid_admin",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    setLmsHttpTransportForTest(async ({ url }) => {
      if (url.includes("securetoken.googleapis.com")) {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              id_token: wrongAdminJwt,
              refresh_token: "refresh_wrong",
              expires_in: "3600",
            })
          ),
        };
      }
      return { status: 200, headers: {}, body: Buffer.alloc(0) };
    });
    const roleMismatchFast = await ScoreScraper.tryFastPureApiScrapeClassScores(fastCode);
    assert.equal(roleMismatchFast.handled, true);
    assert.ok(
      roleMismatchFast.authError?.includes("[Auth Role Mismatch]"),
      `Expected authError with [Auth Role Mismatch], got: ${JSON.stringify(roleMismatchFast)}`
    );
    assert.equal(browserGetPageCalls, 0);
    assert.equal(fastBootstrapCalls, 0);

    // 5f: MINDX_LMS_API_READ=false -> { handled: false } immediately
    writeTokenFile(teacherTokenPath, { expiresAtMs: Date.now() + 3600_000 });
    process.env.MINDX_LMS_API_READ = "false";
    const disabledApiFast = await ScoreScraper.tryFastPureApiScrapeClassScores(fastCode);
    assert.equal(disabledApiFast.handled, false);
    assert.equal(browserGetPageCalls, 0);
    process.env.MINDX_LMS_API_READ = "true";
    console.log("  ✅ [T5] PASS: tryFastPureApiScrapeClassScores (ready, refresh, missing, revoked, authError, disabled)");

    // =========================================================================
    // [T6] authService.ensureAuthenticated -> login: no duplicate pre-auth check,
    //      CAPTCHA fast fail, debug screenshot on timeout, and redacted URL
    // =========================================================================
    (authService as any).ensureAuthenticated = origEnsureAuth;
    let screenshotSavedPath = "";
    const fakeTimeoutPage = createFakeLoginPage({
      initialUrl: "https://base.mindx.edu.vn/login?callbackUrl=https%3A%2F%2Flms.mindx.edu.vn&secret=LeakToken999",
      bodyText: "MindX SSO Login",
      includeScreenshot: true,
      onScreenshot: (p) => {
        screenshotSavedPath = p;
      },
    });
    bmInstance.getPage = async () => fakeTimeoutPage;

    let checkAuthCalls = 0;
    const seenLoginOpts: any[] = [];
    (authService as any).checkAuthStatus = async (...args: any[]) => {
      checkAuthCalls++;
      return await (origCheckAuthStatus as any)(...args);
    };
    (authService as any).login = async (...args: any[]) => {
      seenLoginOpts.push(args[1]);
      return await (origLogin as any)(...args);
    };

    let authFailMsg = "";
    try {
      await authService.ensureAuthenticated("LMS", { role: "TEACHER" });
      assert.fail("ensureAuthenticated phải ném lỗi khi đăng nhập timeout");
    } catch (err: any) {
      authFailMsg = String(err?.message || err);
    }

    assert.equal(
      seenLoginOpts[0]?.skipPreAuthCheck,
      true,
      "ensureAuthenticated PHẢI truyền skipPreAuthCheck: true vào login()"
    );
    // 1 initial check in ensureAuthenticated + 10 loop checks in login() = 11 (NO duplicate L700 pre-check!)
    assert.equal(
      checkAuthCalls,
      11,
      `Kỳ vọng đúng 11 lần checkAuthStatus (1 ban đầu + 10 vòng chờ, KHÔNG lặp tiền kiểm tra L700), thực tế: ${checkAuthCalls}`
    );
    assert.ok(
      screenshotSavedPath.endsWith("debug_auth_LMS_failed.png") && fs.existsSync(screenshotSavedPath),
      `Phải lưu ảnh debug_auth_LMS_failed.png khi login timeout (actual: ${screenshotSavedPath})`
    );
    assert.ok(
      authFailMsg.includes("base.mindx.edu.vn/login"),
      `Thông báo lỗi phải gồm host/path để gỡ lỗi nhanh: ${authFailMsg}`
    );
    assert.ok(
      !authFailMsg.includes("LeakToken999") && !authFailMsg.includes("SuperSecretV3943Password!"),
      `Thông báo lỗi không được rò query token hay mật khẩu: ${authFailMsg}`
    );

    // 6b: Mock page WITHOUT `.screenshot` must still fail cleanly without TypeError
    const fakeNoShotPage = createFakeLoginPage({
      initialUrl: "https://base.mindx.edu.vn/login",
      bodyText: "MindX SSO Login",
      includeScreenshot: false,
    });
    bmInstance.getPage = async () => fakeNoShotPage;
    await assert.rejects(
      () => authService.ensureAuthenticated("LMS", { role: "TEACHER" }),
      /Đã gửi form đăng nhập LMS nhưng chưa phát hiện phiên thành công \(URL: base\.mindx\.edu\.vn\/login\)/
    );

    // 6c: Visible CAPTCHA prompt fails immediately on fast check (0 post-submit loop retries!)
    checkAuthCalls = 0;
    const fakeCaptchaPage = createFakeLoginPage({
      initialUrl: "https://base.mindx.edu.vn/login",
      bodyText: "Please verify you are human before continuing",
      includeScreenshot: false,
    });
    bmInstance.getPage = async () => fakeCaptchaPage;
    let captchaErrMsg = "";
    try {
      await authService.ensureAuthenticated("LMS", { role: "TEACHER" });
      assert.fail("CAPTCHA page phải dừng ngay lập tức");
    } catch (err: any) {
      captchaErrMsg = String(err?.message || err);
    }
    assert.ok(captchaErrMsg.includes("CAPTCHA_REQUIRED"), `Expected CAPTCHA_REQUIRED, got: ${captchaErrMsg}`);
    assert.equal(isLmsAuthFailureError(new Error(captchaErrMsg)), true);
    assert.equal(
      checkAuthCalls,
      1,
      `Phát hiện CAPTCHA phải thoát ngay sau fast check (checkAuthCalls === 1, thực tế: ${checkAuthCalls})`
    );
    console.log("  ✅ [T6] PASS: authService bỏ tiền kiểm tra lặp, lưu ảnh debug, che URL query & thoát nhanh CAPTCHA");

    // -------------------------------------------------------------------------
    // [T7] v3.9.45: LMS /admin/dashboard MUI v5 detection (zero-height wrapper + visible nth child)
    // -------------------------------------------------------------------------
    console.log("[T7] Kiểm tra nhận diện LMS /admin/dashboard khi phần tử đầu có height=0 và MUI v5 shell hiển thị...");
    const { SELECTORS } = await import("../src/lib/playwright/selectors");
    assert.ok(
      SELECTORS.auth.lms.loggedInIndicator.includes(".MuiDrawer-paper") &&
        SELECTORS.auth.lms.loggedInIndicator.includes(".MuiAppBar-root") &&
        SELECTORS.auth.lms.loggedInIndicator.includes(".MuiAvatar-root") &&
        SELECTORS.auth.lms.loggedInIndicator.includes(".MuiSimpleTreeView-root"),
      "SELECTORS.auth.lms.loggedInIndicator phải bao gồm các thành phần hiển thị thật của MUI v5 LMS"
    );

    const teacherJwt = makeUnsignedJwt({ email: "teacher.v3943@mindx.net.vn", exp: Math.floor(Date.now() / 1000) + 3600 });
    const makeDashboardMockPage = (opts: { visibleSecondPwd?: boolean }) => ({
      url: () => "https://lms.mindx.edu.vn/admin/dashboard",
      goto: async () => {},
      waitForTimeout: async () => {},
      evaluate: async () => ({ localStorage: {}, domIdentityHint: "" }),
      context: () => ({
        cookies: async () => [{ name: "session", value: teacherJwt, domain: ".mindx.edu.vn" }],
      }),
      locator: (selector: string) => {
        if (selector.includes("password")) {
          if (opts.visibleSecondPwd) {
            return {
              first: () => ({ isVisible: async () => false }),
              count: async () => 2,
              nth: (i: number) => ({ isVisible: async () => i === 1 }),
            };
          }
          return {
            first: () => ({ isVisible: async () => false }),
            count: async () => 0,
            nth: () => ({ isVisible: async () => false }),
          };
        }
        // Simulate zero-height hidden match at index 0 + visible .MuiDrawer-paper at index 1
        const matchesMuiV5 =
          selector.includes(".MuiDrawer-paper") ||
          selector.includes(".MuiAppBar-root") ||
          selector.includes(".MuiAvatar-root") ||
          selector.includes('[role="tree"]');
        return {
          first: () => ({ isVisible: async () => false }),
          count: async () => (matchesMuiV5 ? 2 : 0),
          nth: (i: number) => ({ isVisible: async () => matchesMuiV5 && i === 1 }),
        };
      },
    });

    (authService as any).checkAuthStatus = origCheckAuthStatus;
    bmInstance.getPage = async () => makeDashboardMockPage({ visibleSecondPwd: false });
    const dashboardStatus = await authService.checkAuthStatus("LMS", {
      role: "TEACHER",
      skipNavigation: true,
      maxPollAttempts: 2,
    });
    assert.equal(
      dashboardStatus.isAuthenticated,
      true,
      "LMS /admin/dashboard với MUI v5 shell hiển thị ở phần tử thứ 2 phải xác thực thành công"
    );
    assert.equal(dashboardStatus.detectedIdentity, "teacher.v3943@mindx.net.vn");

    // Negative control: hidden first password input + visible second password input MUST fail auth
    bmInstance.getPage = async () => makeDashboardMockPage({ visibleSecondPwd: true });
    const pwdConflictStatus = await authService.checkAuthStatus("LMS", {
      role: "TEACHER",
      skipNavigation: true,
      maxPollAttempts: 2,
    });
    assert.equal(
      pwdConflictStatus.isAuthenticated,
      false,
      "Trang có ô mật khẩu hiển thị ở phần tử thứ 2 phải luôn trả về isAuthenticated: false"
    );
    console.log("  ✅ [T7] PASS: Nhận diện chuẩn MUI v5 /admin/dashboard & duyệt mọi phần tử hiển thị không bị kẹt height=0");

    console.log("\n✅ TẤT CẢ 7/7 NHÓM KIỂM THỬ v3.9.43+v3.9.45 (FAST PURE-API BTVN & LMS AUTH) ĐỀU PASS 100%!");
  } finally {
    bmInstance.getPage = origGetPage;
    (authService as any).ensureAuthenticated = origEnsureAuth;
    (authService as any).checkAuthStatus = origCheckAuthStatus;
    (authService as any).login = origLogin;
    setLmsHttpTransportForTest(null);
    setLmsBootstrapHandlerForTest(null);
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
