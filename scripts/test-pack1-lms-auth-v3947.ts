/**
 * ISOLATED REGRESSION & VERIFICATION SUITE — PACK 1 (LMS Auth, Single-Flight Lock, Direct Auth & Read-Only Keep-Alive)
 *
 * 100% isolated inside `os.tmpdir()` (zero reads/writes to live `data/mindx_bot.db`, `data/`, or `playwright-auth/`):
 * - [P1-A] 3-way error classification (401/token-expired vs 403 permission vs 5xx/429 transient) + 403 never wipes token
 * - [P1-B] Firebase `securetoken` permanent vs transient error classification (429/5xx/unknown-403/network never wipes token)
 * - [P1-C] Coordinated single-flight per-role lock + generation/epoch anti-stale-overwrite + zero deadlock
 * - [P1-D] Direct Auth API (`loginViaDirectAuthApi`): API key resolution order, email/username/bare-fallback,
 *          JWT + live LMS role verification (Teacher & Admin without `roles` claim), fail-fast vs protocol fallback & kill switch
 * - [P1-E] Read-only HTTP Keep-Alive (`useKeepAlive: true` + real loopback TCP reuse) vs strict Mutation safety
 *          (`agent: false`, `maxTransportAttempts = 1`, zero retry on network/timeout/5xx/429/403/ambiguous responses)
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-pack1-lms-auth-v3947-"));
const tokenDir = path.join(tmpRoot, "tokens");
const roleStateDir = path.join(tmpRoot, "role-state");
const configDir = path.join(tmpRoot, "config");
fs.mkdirSync(tokenDir, { recursive: true });
fs.mkdirSync(roleStateDir, { recursive: true });
fs.mkdirSync(configDir, { recursive: true });

(process.env as Record<string, string | undefined>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = path.join(tmpRoot, "mindx_pack1_test.db");
process.env.MINDX_CONFIG_DIR = configDir;
process.env.MINDX_LMS_TOKEN_DIR = tokenDir;
process.env.MINDX_ROLE_STATE_DIR = roleStateDir;
process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
process.env.MINDX_LMS_API_READ = "true";
process.env.MINDX_ALLOW_TEST_HOSTS = "1";
delete process.env.MINDX_FIREBASE_API_KEY;
delete process.env.MINDX_LMS_DIRECT_AUTH;
process.env.LMS_USERNAME = "teacher.pack1@mindx.edu.vn";
process.env.LMS_PASSWORD = "Pack1TeacherSecret#2026!";
process.env.ADMIN_LMS_USERNAME = "admin.pack1@mindx.edu.vn";
process.env.ADMIN_LMS_PASSWORD = "Pack1AdminSecret#2026!";
process.env.ADMIN_LMS_CENTRE_IDS = "644346f794300678908f79bc";

function makeUnsignedJwt(payload: Record<string, unknown>): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.randomBytes(12).toString("base64url");
  return `${headerB64}.${payloadB64}.${sig}`;
}

function makeJsonResp(status: number, bodyObj: unknown) {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: Buffer.from(JSON.stringify(bodyObj)),
  };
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
  const defaultEmail = role === "ADMIN" ? "admin.pack1@mindx.edu.vn" : "teacher.pack1@mindx.edu.vn";
  const defaultUser = role === "ADMIN" ? "admin.pack1@mindx.edu.vn" : "teacher.pack1@mindx.edu.vn";
  const email = overrides.email ?? defaultEmail;
  const expiresAtMs = overrides.expiresAtMs ?? Date.now() + 3600_000;
  const idToken =
    overrides.idToken ??
    makeUnsignedJwt({
      email,
      user_id: overrides.userId ?? (role === "ADMIN" ? "uid_admin_p1" : "uid_teacher_p1"),
      exp: Math.floor(expiresAtMs / 1000),
      ...(role === "TEACHER" ? { roles: ["TEACHER"] } : {}),
    });
  const payload = {
    role,
    username: overrides.username ?? defaultUser,
    email,
    userId: overrides.userId ?? (role === "ADMIN" ? "uid_admin_p1" : "uid_teacher_p1"),
    firebaseApiKey:
      overrides.firebaseApiKey !== undefined
        ? overrides.firebaseApiKey
        : "AIzaSyPack1UnitTestFirebaseKey0000001",
    idToken,
    refreshToken:
      overrides.refreshToken !== undefined ? overrides.refreshToken : "refresh_pack1_v1",
    expiresAtMs,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), "utf8");
  return payload;
}

async function main() {
  const lmsHttpMod = await import("../src/lib/lms/lms-http-client");
  const {
    classifyLmsHttpResponseError,
    clearPublicFirebaseApiKeyCacheForTest,
    DEFAULT_MINDX_BASE_API_URL,
    destroyMindxKeepAliveAgentsForTest,
    extractFirebaseApiKeyFromBundleText,
    extractFirebaseErrorCode,
    extractNormalizedJwtRoles,
    fetchMindxResourceBuffer,
    fetchMindxResourceJson,
    fetchPublicMindxFirebaseApiKey,
    getLmsTokenEpochForTest,
    invalidateCachedLmsToken,
    isDefinitePreExecAuthRejection,
    isFirebaseApiKeyErrorCode,
    isLmsAuthFailureError,
    isLmsTokenBootstrapRequiredError,
    isLmsTransientAuthError,
    isOpaqueJwtRoleId,
    isPermanentFirebaseRefreshError,
    isTransientLmsNetworkError,
    lmsHttpClient,
    mindxNodeHttpRequest,
    resetLmsAuthCoordinatorForTest,
    resolveLmsTokenDir,
    resolveLmsTokenFilePath,
    setLmsBootstrapHandlerForTest,
    setLmsDirectAuthEnabledForTest,
    setLmsHttpTransportForTest,
    validateJwtRoleClaimsForRole,
  } = lmsHttpMod;

  const teacherTokenPath = resolveLmsTokenFilePath("TEACHER");
  const adminTokenPath = resolveLmsTokenFilePath("ADMIN");

  try {
    console.log("=== [v3.9.47] BẮT ĐẦU KIỂM THỬ PACK 1 (LMS AUTH, LOCK, DIRECT AUTH & KEEP-ALIVE) ===");

    // =========================================================================
    // [P1-A] 3-Way Error Classification & 403 Permission Never Deletes Cached Token
    // =========================================================================
    assert.equal(classifyLmsHttpResponseError(200, { data: { ok: true } }), "NONE");
    assert.equal(classifyLmsHttpResponseError(401, null), "TOKEN_EXPIRED_OR_INVALID");
    assert.equal(
      classifyLmsHttpResponseError(200, {
        errors: [{ message: "Unauthorized", extensions: { code: "UNAUTHENTICATED" } }],
      }),
      "TOKEN_EXPIRED_OR_INVALID"
    );
    assert.equal(
      classifyLmsHttpResponseError(200, {
        errors: [{ message: "Token expired", extensions: { code: "TOKEN_EXPIRED" } }],
      }),
      "TOKEN_EXPIRED_OR_INVALID"
    );
    assert.equal(
      classifyLmsHttpResponseError(200, {
        errors: [{ message: "Invalid token", extensions: { code: "INVALID_TOKEN" } }],
      }),
      "TOKEN_EXPIRED_OR_INVALID"
    );
    assert.equal(
      classifyLmsHttpResponseError(200, {
        errors: [{ message: "Failed to build auth user" }],
      }),
      "TOKEN_EXPIRED_OR_INVALID"
    );
    assert.equal(
      classifyLmsHttpResponseError(403, {
        message: "Firebase ID token has expired",
      }),
      "TOKEN_EXPIRED_OR_INVALID"
    );
    assert.equal(
      classifyLmsHttpResponseError(403, {
        errors: [{ message: "ID token has been revoked", extensions: { code: "ID_TOKEN_EXPIRED" } }],
      }),
      "TOKEN_EXPIRED_OR_INVALID"
    );
    // Pure permission 403 / GraphQL FORBIDDEN
    assert.equal(classifyLmsHttpResponseError(403, null), "PERMISSION_FORBIDDEN");
    assert.equal(classifyLmsHttpResponseError(403, {}), "PERMISSION_FORBIDDEN");
    assert.equal(
      classifyLmsHttpResponseError(403, { message: "Forbidden resource" }),
      "PERMISSION_FORBIDDEN"
    );
    assert.equal(
      classifyLmsHttpResponseError(403, {
        errors: [{ message: "Bạn không có quyền truy cập", extensions: { code: "FORBIDDEN" } }],
      }),
      "PERMISSION_FORBIDDEN"
    );
    assert.equal(
      classifyLmsHttpResponseError(200, {
        errors: [{ message: "Forbidden", extensions: { code: "FORBIDDEN" } }],
      }),
      "PERMISSION_FORBIDDEN"
    );
    // Transient 429 / 5xx
    assert.equal(classifyLmsHttpResponseError(429, { message: "Too many requests" }), "TRANSIENT_NETWORK");
    assert.equal(classifyLmsHttpResponseError(500, { message: "Internal error" }), "TRANSIENT_NETWORK");
    assert.equal(classifyLmsHttpResponseError(502, null), "TRANSIENT_NETWORK");
    assert.equal(classifyLmsHttpResponseError(503, null), "TRANSIENT_NETWORK");

    // End-to-end 403 permission check (REST 403, GraphQL 403, HTML 403): NEVER refreshes, NEVER launches Playwright, NEVER deletes token!
    resetLmsAuthCoordinatorForTest();
    setLmsDirectAuthEnabledForTest(false);
    const seedFor403 = writeTokenFile(teacherTokenPath);
    const seedRawBefore403 = fs.readFileSync(teacherTokenPath, "utf8");
    let refreshCallsA = 0;
    let bootCallsA = 0;
    setLmsBootstrapHandlerForTest(async () => {
      bootCallsA++;
      throw new Error("SHOULD_NOT_BOOTSTRAP_ON_403_PERMISSION");
    });

    for (const [label, mockResp] of [
      ["REST 403 JSON", makeJsonResp(403, { message: "Forbidden" })],
      [
        "GraphQL 403 FORBIDDEN",
        makeJsonResp(403, {
          data: null,
          errors: [{ message: "Permission denied", extensions: { code: "FORBIDDEN" } }],
        }),
      ],
      [
        "HTML 403",
        { status: 403, headers: { "content-type": "text/html" }, body: Buffer.from("<html>403 Forbidden</html>") },
      ],
    ] as const) {
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("securetoken.googleapis.com")) {
          refreshCallsA++;
          return makeJsonResp(200, { id_token: "unexpected" });
        }
        return mockResp;
      });
      await assert.rejects(
        () => lmsHttpClient.gql({ role: "TEACHER", query: "query { secretAdminStuff }" }),
        (err: any) => err?.httpStatus === 403
      );
      assert.equal(refreshCallsA, 0, `${label}: 403 phân quyền không được gọi refresh`);
      assert.equal(bootCallsA, 0, `${label}: 403 phân quyền không được gọi Playwright`);
      assert.equal(
        fs.existsSync(teacherTokenPath),
        true,
        `${label}: 403 phân quyền tuyệt đối KHÔNG được xóa file token trên đĩa`
      );
      assert.equal(
        fs.readFileSync(teacherTokenPath, "utf8"),
        seedRawBefore403,
        `${label}: File token trên đĩa phải giữ nguyên 100%`
      );
    }

    // End-to-end 401 & GraphQL UNAUTHENTICATED / TOKEN_EXPIRED -> refreshes & succeeds WITHOUT Playwright!
    const refreshedJwtA = makeUnsignedJwt({
      email: "teacher.pack1@mindx.edu.vn",
      user_id: "uid_teacher_p1",
      exp: Math.floor(Date.now() / 1000) + 7200,
      roles: ["TEACHER"],
    });
    for (const [label, authFailResp] of [
      ["HTTP 401", makeJsonResp(401, { message: "Unauthorized" })],
      [
        "GraphQL 200 UNAUTHENTICATED",
        makeJsonResp(200, {
          data: null,
          errors: [{ message: "Unauthenticated", extensions: { code: "UNAUTHENTICATED" } }],
        }),
      ],
      [
        "GraphQL 200 TOKEN_EXPIRED",
        makeJsonResp(200, {
          data: null,
          errors: [{ message: "ID token expired", extensions: { code: "TOKEN_EXPIRED" } }],
        }),
      ],
      [
        "HTTP 403 explicit token expired",
        makeJsonResp(403, { message: "Firebase ID token has expired" }),
      ],
    ] as const) {
      resetLmsAuthCoordinatorForTest();
      writeTokenFile(teacherTokenPath, { idToken: seedFor403.idToken });
      let localRefreshes = 0;
      setLmsHttpTransportForTest(async ({ url, headers }) => {
        if (url.includes("securetoken.googleapis.com")) {
          localRefreshes++;
          return makeJsonResp(200, {
            id_token: refreshedJwtA,
            refresh_token: "refresh_pack1_v2",
            expires_in: "7200",
            user_id: "uid_teacher_p1",
          });
        }
        if (headers.authorization !== refreshedJwtA) {
          return authFailResp;
        }
        return makeJsonResp(200, { data: { ping: label } });
      });
      const okRes = await lmsHttpClient.gql<any>({ role: "TEACHER", query: "query { ping }" });
      assert.equal(okRes.data?.ping, label);
      assert.equal(localRefreshes, 1, `${label}: phải tự refresh đúng 1 lần`);
      assert.equal(bootCallsA, 0, `${label}: refresh thành công không được gọi Playwright`);
    }
    console.log("  ✅ [P1-A] PASS: 3-way error classification, 403 permission preserves token, 401/UNAUTHENTICATED/TOKEN_EXPIRED refresh cleanly");

    // =========================================================================
    // [P1-B] Firebase securetoken Permanent vs Transient Error Classification
    // =========================================================================
    for (const permCode of [
      "TOKEN_EXPIRED",
      "USER_DISABLED",
      "USER_NOT_FOUND",
      "INVALID_REFRESH_TOKEN",
      "INVALID_GRANT",
      "PROJECT_NUMBER_MISMATCH",
      "INVALID_ID_TOKEN",
      "API_KEY_INVALID",
      "API_KEY_HTTP_REFERRER_BLOCKED",
      "API_KEY_SERVICE_BLOCKED",
      "INVALID_GRANT_TYPE",
      "MISSING_REFRESH_TOKEN",
    ]) {
      assert.equal(
        isPermanentFirebaseRefreshError(400, { error: { message: permCode } }),
        true,
        `${permCode} phải được phân loại là lỗi refresh vĩnh viễn`
      );
    }
    assert.equal(
      isPermanentFirebaseRefreshError(403, {
        error: {
          code: 403,
          message: "Requests from referer <empty> are blocked.",
          status: "PERMISSION_DENIED",
          details: [{ reason: "API_KEY_HTTP_REFERRER_BLOCKED" }],
        },
      }),
      true,
      "[P2-1]: HTTP 403 structured API_KEY_HTTP_REFERRER_BLOCKED phải tự phục hồi"
    );
    assert.equal(
      isPermanentFirebaseRefreshError(403, {
        error: {
          code: 403,
          message: "Requests to this API securetoken.googleapis.com are blocked.",
          status: "PERMISSION_DENIED",
          details: [{ reason: "API_KEY_SERVICE_BLOCKED" }],
        },
      }),
      true,
      "[P2-1]: HTTP 403 structured API_KEY_SERVICE_BLOCKED phải tự phục hồi"
    );
    assert.equal(isPermanentFirebaseRefreshError(429, { error: { message: "RATE_LIMIT_EXCEEDED" } }), false);
    assert.equal(isPermanentFirebaseRefreshError(500, { error: { message: "INTERNAL" } }), false);
    assert.equal(isPermanentFirebaseRefreshError(503, null), false);
    assert.equal(isPermanentFirebaseRefreshError(403, { error: { message: "Forbidden" } }), false);
    assert.equal(isPermanentFirebaseRefreshError(403, null), false, "[P2-1]: Opaque HTML 403 phải giữ TRANSIENT");
    assert.equal(isPermanentFirebaseRefreshError(429, { error: { message: "TOKEN_EXPIRED" } }), false);
    for (const transCode of [
      "QUOTA_EXCEEDED",
      "TOO_MANY_ATTEMPTS_TRY_LATER",
      "RESOURCE_EXHAUSTED",
      "UNAVAILABLE",
      "INTERNAL",
      "DEADLINE_EXCEEDED",
      "BACKEND_ERROR",
      "SERVICE_UNAVAILABLE",
    ]) {
      assert.equal(
        isPermanentFirebaseRefreshError(400, { error: { message: transCode } }),
        false,
        `[P2-1]: ${transCode} (HTTP 400) phải giữ TRANSIENT`
      );
      assert.equal(
        isPermanentFirebaseRefreshError(403, {
          error: { status: transCode, details: [{ reason: transCode }] },
        }),
        false,
        `[P2-1]: ${transCode} (HTTP 403) phải giữ TRANSIENT`
      );
    }

    // Transient 429 / 500 / 503 / QUOTA_EXCEEDED / RESOURCE_EXHAUSTED / unknown 403 / opaque HTML 403 / network error on securetoken MUST NEVER delete cached token or launch Playwright
    let bootCallsB = 0;
    setLmsBootstrapHandlerForTest(async () => {
      bootCallsB++;
      throw new Error("SHOULD_NOT_BOOTSTRAP_ON_TRANSIENT_REFRESH");
    });
    for (const [label, handler] of [
      ["HTTP 429", async () => makeJsonResp(429, { error: { message: "TOO_MANY_REQUESTS" } })],
      ["HTTP 500", async () => makeJsonResp(500, { error: { message: "INTERNAL" } })],
      ["HTTP 503", async () => makeJsonResp(503, { error: { message: "UNAVAILABLE" } })],
      ["HTTP 400 QUOTA_EXCEEDED", async () => makeJsonResp(400, { error: { message: "QUOTA_EXCEEDED" } })],
      [
        "HTTP 403 RESOURCE_EXHAUSTED",
        async () =>
          makeJsonResp(403, {
            error: {
              code: 403,
              status: "RESOURCE_EXHAUSTED",
              message: "Quota exceeded.",
              details: [{ reason: "RESOURCE_EXHAUSTED" }],
            },
          }),
      ],
      ["Unknown HTTP 403 JSON", async () => makeJsonResp(403, { error: { message: "Forbidden" } })],
      [
        "Opaque HTML HTTP 403 proxy",
        async () => ({
          status: 403,
          headers: { "content-type": "text/html" },
          body: Buffer.from("<html><body>403 Access Denied by Proxy</body></html>"),
        }),
      ],
      [
        "Network ECONNRESET",
        async () => {
          throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        },
      ],
    ] as const) {
      resetLmsAuthCoordinatorForTest();
      writeTokenFile(teacherTokenPath, { expiresAtMs: Date.now() - 60_000 });
      const rawBefore = fs.readFileSync(teacherTokenPath, "utf8");
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("securetoken.googleapis.com")) {
          return await handler();
        }
        return makeJsonResp(401, { message: "Unauthorized" });
      });
      await assert.rejects(() => lmsHttpClient.getValidTokenRecord("TEACHER"));
      assert.equal(
        fs.existsSync(teacherTokenPath),
        true,
        `securetoken ${label}: tuyệt đối KHÔNG được xóa cached token trên đĩa`
      );
      assert.equal(
        fs.readFileSync(teacherTokenPath, "utf8"),
        rawBefore,
        `securetoken ${label}: nội dung cached token phải nguyên vẹn`
      );
      assert.equal(bootCallsB, 0, `securetoken ${label}: không được kích hoạt Playwright fallback`);
    }

    // [P2-1] Self-heal end-to-end: API_KEY_HTTP_REFERRER_BLOCKED, API_KEY_SERVICE_BLOCKED,
    // INVALID_GRANT_TYPE, MISSING_REFRESH_TOKEN on securetoken ALL self-heal via Direct Auth (incl. public key auto-refresh)
    // instead of getting stuck looping "Lỗi tạm thời"!
    const selfHealTeacherJwt = makeUnsignedJwt({
      email: "teacher.pack1@mindx.edu.vn",
      username: "teacher.pack1",
      id: "uid_teacher_self_heal",
      roles: ["TEACHER"],
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    for (const [label, statusCode, errPayload, usesBlockedKey] of [
      [
        "API_KEY_HTTP_REFERRER_BLOCKED",
        403,
        {
          error: {
            code: 403,
            message: "Requests from referer <empty> are blocked.",
            status: "PERMISSION_DENIED",
            details: [{ reason: "API_KEY_HTTP_REFERRER_BLOCKED" }],
          },
        },
        true,
      ],
      [
        "API_KEY_SERVICE_BLOCKED",
        403,
        {
          error: {
            code: 403,
            message: "Requests to this API are blocked.",
            status: "PERMISSION_DENIED",
            details: [{ reason: "API_KEY_SERVICE_BLOCKED" }],
          },
        },
        true,
      ],
      ["INVALID_GRANT_TYPE", 400, { error: { message: "INVALID_GRANT_TYPE" } }, false],
      ["MISSING_REFRESH_TOKEN", 400, { error: { message: "MISSING_REFRESH_TOKEN" } }, false],
    ] as const) {
      delete process.env.MINDX_FIREBASE_API_KEY;
      resetLmsAuthCoordinatorForTest();
      clearPublicFirebaseApiKeyCacheForTest();
      invalidateCachedLmsToken("ADMIN");
      setLmsDirectAuthEnabledForTest(true);
      const blockedKey = "AIzaSyBlockedOrStaleKeyForP2100000001";
      const freshSelfHealKey = "AIzaSyFreshSelfHealProdKeyP2100000002";
      writeTokenFile(teacherTokenPath, {
        firebaseApiKey: blockedKey,
        expiresAtMs: Date.now() - 60_000,
        refreshToken: "refresh_stale_p21",
      });

      let refreshCallsP21 = 0;
      let directSignInCallsP21 = 0;
      let usedFreshKeyInSignIn = false;
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("securetoken.googleapis.com")) {
          refreshCallsP21++;
          return makeJsonResp(statusCode, errPayload);
        }
        if (url === "https://base.mindx.edu.vn/") {
          return {
            status: 200,
            headers: { "content-type": "text/html" },
            body: Buffer.from(
              `<html><script>const prod = { apiKey: "${freshSelfHealKey}", authDomain: "mindx-edu-prod.firebaseapp.com", projectId: "mindx-edu-prod" };</script></html>`
            ),
          };
        }
        if (url.includes("accounts:signInWithPassword")) {
          directSignInCallsP21++;
          if (usesBlockedKey && url.includes(blockedKey)) {
            return makeJsonResp(statusCode, errPayload);
          }
          if (url.includes(freshSelfHealKey)) {
            usedFreshKeyInSignIn = true;
          }
          return makeJsonResp(200, {
            idToken: selfHealTeacherJwt,
            refreshToken: "refresh_healed_p21",
            expiresIn: "3600",
            localId: "uid_teacher_self_heal",
            email: "teacher.pack1@mindx.edu.vn",
          });
        }
        if (url.includes("lms-api.mindx.edu.vn")) {
          return makeJsonResp(200, {
            data: { classes: { data: [{ id: "CLS_HEAL", name: "VT-C4K-01" }], pagination: { total: 1 } } },
          });
        }
        return makeJsonResp(404, {});
      });

      const healed = await lmsHttpClient.getValidTokenRecord("TEACHER");
      assert.equal(healed.idToken, selfHealTeacherJwt, `[P2-1 ${label}]: Phải tự phục hồi lấy token mới`);
      assert.equal(refreshCallsP21, 1, `[P2-1 ${label}]: Chỉ gọi securetoken 1 lần rồi tự chuyển Direct Auth`);
      assert.equal(directSignInCallsP21, 1, `[P2-1 ${label}]: Direct Auth phải chạy tự phục hồi`);
      if (usesBlockedKey) {
        assert.equal(
          usedFreshKeyInSignIn,
          true,
          `[P2-1 ${label}]: Phải tự làm mới public Firebase API key thay vì dùng lại key bị chặn`
        );
        assert.equal(healed.firebaseApiKey, freshSelfHealKey);
      }
      assert.equal(bootCallsB, 0, `[P2-1 ${label}]: Direct Auth tự phục hồi không cần Playwright`);
    }

    // [P2-1] Direct Auth auto-refreshes public API key when signInWithPassword itself hits API_KEY_HTTP_REFERRER_BLOCKED / API_KEY_SERVICE_BLOCKED
    for (const apiKeyErrCode of ["API_KEY_HTTP_REFERRER_BLOCKED", "API_KEY_SERVICE_BLOCKED"] as const) {
      delete process.env.MINDX_FIREBASE_API_KEY;
      resetLmsAuthCoordinatorForTest();
      clearPublicFirebaseApiKeyCacheForTest();
      setLmsDirectAuthEnabledForTest(true);
      const badKey = "AIzaSyDirectBlockedKey000000000000001";
      const goodKey = "AIzaSyDirectRecoveredKey0000000000002";
      writeTokenFile(teacherTokenPath, {
        firebaseApiKey: badKey,
        expiresAtMs: Date.now() - 60_000,
        refreshToken: "",
      });
      setLmsHttpTransportForTest(async ({ url, body }) => {
        if (url.includes("accounts:signInWithPassword") && url.includes(badKey)) {
          return makeJsonResp(403, {
            error: {
              code: 403,
              status: "PERMISSION_DENIED",
              message: "API key blocked.",
              details: [{ reason: apiKeyErrCode }],
            },
          });
        }
        if (url === "https://base.mindx.edu.vn/") {
          return {
            status: 200,
            headers: { "content-type": "text/html" },
            body: Buffer.from(
              `<html><script>const prod = { apiKey: "${goodKey}", authDomain: "mindx-edu-prod.firebaseapp.com", projectId: "mindx-edu-prod" };</script></html>`
            ),
          };
        }
        if (url.includes("accounts:signInWithPassword") && url.includes(goodKey)) {
          return makeJsonResp(200, {
            idToken: selfHealTeacherJwt,
            refreshToken: "refresh_direct_key_recovered",
            expiresIn: "3600",
            localId: "uid_teacher_self_heal",
            email: "teacher.pack1@mindx.edu.vn",
          });
        }
        if (url.includes("lms-api.mindx.edu.vn")) {
          const reqGql = JSON.parse(String(body || "{}"));
          if (reqGql.operationName === "teacherByUserId") {
            return makeJsonResp(200, {
              data: {
                teacherByUserId: {
                  id: "T_SELF_HEAL",
                  email: "teacher.pack1@mindx.edu.vn",
                  username: "teacher.pack1",
                },
              },
            });
          }
          return makeJsonResp(200, {
            data: { classes: { data: [], pagination: { total: 0 } } },
          });
        }
        return makeJsonResp(404, {});
      });
      const recovered = await lmsHttpClient.loginViaDirectAuthApi("TEACHER");
      assert.equal(recovered.firebaseApiKey, goodKey, `[P2-1]: Direct Auth phải tự đổi key mới khi gặp ${apiKeyErrCode}`);
      assert.equal(bootCallsB, 0);
    }

    // USER_DISABLED on securetoken invalidates dead token & stops immediately (0 Direct Auth, 0 Playwright)
    resetLmsAuthCoordinatorForTest();
    setLmsDirectAuthEnabledForTest(true);
    writeTokenFile(teacherTokenPath, { expiresAtMs: Date.now() - 60_000 });
    let directCallsOnDisabled = 0;
    setLmsHttpTransportForTest(async ({ url }) => {
      if (url.includes("securetoken.googleapis.com")) {
        return makeJsonResp(400, { error: { message: "USER_DISABLED" } });
      }
      if (url.includes("identitytoolkit") || url.includes("base-api")) {
        directCallsOnDisabled++;
      }
      return makeJsonResp(500, {});
    });
    await assert.rejects(
      () => lmsHttpClient.getValidTokenRecord("TEACHER"),
      (err: any) => {
        assert.equal(isLmsAuthFailureError(err), true);
        assert.ok(String(err?.message || "").includes("USER_DISABLED"));
        return true;
      }
    );
    assert.equal(fs.existsSync(teacherTokenPath), false, "USER_DISABLED phải xóa token chết trên đĩa");
    assert.equal(directCallsOnDisabled, 0, "USER_DISABLED không được thử Direct Auth lại");
    assert.equal(bootCallsB, 0, "USER_DISABLED không được rơi xuống Playwright");

    // [R1-P2-2] extractFirebaseErrorCode structured details + raw uppercase rules (never misparse "API" / "THE")
    assert.equal(
      extractFirebaseErrorCode({
        error: {
          code: 400,
          message: "API key not valid. Please pass a valid API key.",
          status: "INVALID_ARGUMENT",
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              reason: "API_KEY_INVALID",
            },
          ],
        },
      }),
      "API_KEY_INVALID",
      "[R1-P2-2]: Phải đọc đúng API_KEY_INVALID từ details[].reason thay vì 'API'"
    );
    assert.equal(
      extractFirebaseErrorCode({
        error: {
          code: 400,
          message: "The user account has been disabled by an administrator.",
          details: [{ reason: "USER_DISABLED" }],
        },
      }),
      "USER_DISABLED",
      "[R1-P2-2]: Phải đọc đúng USER_DISABLED thay vì 'THE'"
    );
    assert.equal(
      extractFirebaseErrorCode({
        error: { code: 400, message: "API key not valid. Please pass a valid API key." },
      }),
      "API_KEY_INVALID"
    );
    assert.equal(
      extractFirebaseErrorCode({
        error: {
          message: "TOO_MANY_ATTEMPTS_TRY_LATER : Access to this account has been temporarily disabled",
        },
      }),
      "TOO_MANY_ATTEMPTS_TRY_LATER"
    );
    assert.equal(
      extractFirebaseErrorCode({
        error: "invalid_grant",
        error_description: "Token has been expired or revoked.",
      }),
      "INVALID_GRANT"
    );
    assert.equal(extractFirebaseErrorCode({ error: { message: "Forbidden" } }), "");

    // [R1-P2-2] End-to-end English USER_DISABLED on securetoken stops immediately with [Auth Error]
    resetLmsAuthCoordinatorForTest();
    setLmsDirectAuthEnabledForTest(true);
    writeTokenFile(teacherTokenPath, { expiresAtMs: Date.now() - 60_000 });
    let directCallsOnEnglishDisabled = 0;
    setLmsHttpTransportForTest(async ({ url }) => {
      if (url.includes("securetoken.googleapis.com")) {
        return makeJsonResp(400, {
          error: {
            code: 400,
            message: "The user account has been disabled by an administrator.",
            details: [{ reason: "USER_DISABLED" }],
          },
        });
      }
      directCallsOnEnglishDisabled++;
      return makeJsonResp(500, {});
    });
    await assert.rejects(
      () => lmsHttpClient.getValidTokenRecord("TEACHER"),
      (err: any) => {
        assert.equal(isLmsAuthFailureError(err), true);
        assert.ok(String(err?.message || "").includes("USER_DISABLED"));
        return true;
      }
    );
    assert.equal(directCallsOnEnglishDisabled, 0);
    assert.equal(bootCallsB, 0);
    console.log("  ✅ [P1-B] PASS: securetoken transient errors preserve cached token; permanent USER_DISABLED & structured Firebase codes handled cleanly");

    // =========================================================================
    // [P1-C] Single-Flight Lock + Generation/Epoch Anti-Stale-Overwrite + Zero Deadlock
    // =========================================================================
    resetLmsAuthCoordinatorForTest();
    setLmsDirectAuthEnabledForTest(false);
    const jwtV1 = makeUnsignedJwt({
      email: "teacher.pack1@mindx.edu.vn",
      user_id: "uid_teacher_p1",
      ver: 1,
      exp: Math.floor(Date.now() / 1000) + 3600,
      roles: ["TEACHER"],
    });
    const jwtV2 = makeUnsignedJwt({
      email: "teacher.pack1@mindx.edu.vn",
      user_id: "uid_teacher_p1",
      ver: 2,
      exp: Math.floor(Date.now() / 1000) + 7200,
      roles: ["TEACHER"],
    });
    writeTokenFile(teacherTokenPath, { idToken: jwtV1, expiresAtMs: Date.now() + 3600_000 });
    const epochBeforeConcurrent = getLmsTokenEpochForTest("TEACHER");

    // C1: 5 concurrent gql() calls ALL send jwtV1 -> ALL hit 401 -> ONLY 1 securetoken refresh!
    let concurrentRefreshCalls = 0;
    setLmsHttpTransportForTest(async ({ url, headers }) => {
      if (url.includes("securetoken.googleapis.com")) {
        concurrentRefreshCalls++;
        await new Promise((r) => setTimeout(r, 45));
        return makeJsonResp(200, {
          id_token: jwtV2,
          refresh_token: "refresh_pack1_v2",
          expires_in: "7200",
          user_id: "uid_teacher_p1",
        });
      }
      if (headers.authorization === jwtV1) {
        return makeJsonResp(401, { errors: [{ message: "JWT expired", extensions: { code: "TOKEN_EXPIRED" } }] });
      }
      assert.equal(headers.authorization, jwtV2);
      return makeJsonResp(200, { data: { ok: true } });
    });

    const fiveResults = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        lmsHttpClient.gql<any>({ role: "TEACHER", query: `query Q${idx} { ok }` })
      )
    );
    assert.equal(fiveResults.every((r) => r.data?.ok === true), true);
    assert.equal(
      concurrentRefreshCalls,
      1,
      `5 request 401 đồng thời chỉ được gọi securetoken đúng 1 lần (actual=${concurrentRefreshCalls})`
    );
    const epochAfterConcurrent = getLmsTokenEpochForTest("TEACHER");
    assert.ok(epochAfterConcurrent > epochBeforeConcurrent, "Token epoch phải tăng đơn điệu sau khi ghi token mới");

    // C2: Slow request holding stale V1 wakes up AFTER V2 is already saved -> adopts V2 with 0 refresh & NEVER wipes V2!
    resetLmsAuthCoordinatorForTest();
    const staleSeedV1 = writeTokenFile(teacherTokenPath, {
      idToken: jwtV1,
      refreshToken: "refresh_v1",
      expiresAtMs: Date.now() + 3600_000,
    });
    let slowRelease!: () => void;
    const slowGate = new Promise<void>((r) => {
      slowRelease = r;
    });
    let slowReqStarted!: () => void;
    const slowReqStartedPromise = new Promise<void>((r) => {
      slowReqStarted = r;
    });
    let staleRaceRefreshCount = 0;
    let staleRaceBootCount = 0;
    setLmsBootstrapHandlerForTest(async () => {
      staleRaceBootCount++;
      throw new Error("SHOULD_NEVER_BOOTSTRAP_ON_STALE_ADOPT");
    });
    setLmsHttpTransportForTest(async ({ url, headers, body }) => {
      if (url.includes("securetoken.googleapis.com")) {
        staleRaceRefreshCount++;
        return makeJsonResp(200, {
          id_token: jwtV2,
          refresh_token: "refresh_v2",
          expires_in: "7200",
          user_id: "uid_teacher_p1",
        });
      }
      const reqJson = JSON.parse(String(body || "{}"));
      if (reqJson.operationName === "SlowStaleReq" && headers.authorization === jwtV1) {
        slowReqStarted();
        await slowGate;
        return makeJsonResp(401, { message: "Unauthorized" });
      }
      if (headers.authorization === jwtV1) {
        return makeJsonResp(401, { message: "Unauthorized" });
      }
      assert.equal(headers.authorization, jwtV2);
      return makeJsonResp(200, { data: { op: reqJson.operationName } });
    });

    const slowReqPromise = lmsHttpClient.gql<any>({
      role: "TEACHER",
      query: "query SlowStaleReq { op }",
      operationName: "SlowStaleReq",
    });
    await slowReqStartedPromise;
    // Fast request hits 401 and refreshes V1 -> V2
    const fastReqRes = await lmsHttpClient.gql<any>({
      role: "TEACHER",
      query: "query FastReq { op }",
      operationName: "FastReq",
    });
    assert.equal(fastReqRes.data?.op, "FastReq");
    assert.equal(staleRaceRefreshCount, 1);
    const epochAfterFast = getLmsTokenEpochForTest("TEACHER");
    // Now release the slow request's 401 for old V1!
    slowRelease();
    const slowReqRes = await slowReqPromise;
    assert.equal(slowReqRes.data?.op, "SlowStaleReq");
    assert.equal(
      staleRaceRefreshCount,
      1,
      "Request chậm cầm token V1 cũ phải tự nhận V2 mới, KHÔNG được gọi refresh lần 2"
    );
    assert.equal(staleRaceBootCount, 0);
    assert.equal(getLmsTokenEpochForTest("TEACHER"), epochAfterFast, "Request chậm không được ghi đè epoch mới");
    assert.equal(JSON.parse(fs.readFileSync(teacherTokenPath, "utf8")).idToken, jwtV2);

    // Direct call to refreshFirebaseIdToken("TEACHER", staleSeedV1) when disk already has valid jwtV2 must adopt jwtV2 (0 HTTP calls!)
    const adoptedDirect = await lmsHttpClient.refreshFirebaseIdToken("TEACHER", staleSeedV1);
    assert.equal(adoptedDirect.idToken, jwtV2);
    assert.equal(staleRaceRefreshCount, 1, "refreshFirebaseIdToken với bản ghi V1 cũ không được ghi đè V2 hợp lệ");

    // C3: Zero deadlock — concurrent refresh + getValidTokenRecord + bootstrap, AND bootstrap-with-only-refreshToken internal unlocked refresh!
    const { authService } = await import("../src/lib/playwright/auth");
    const { BrowserManager } = await import("../src/lib/playwright/browser-manager");
    const bm = BrowserManager.getInstance() as any;
    const origGetPage = bm.getPage.bind(bm);
    const origEnsureAuth = authService.ensureAuthenticated.bind(authService);
    try {
      resetLmsAuthCoordinatorForTest();
      setLmsBootstrapHandlerForTest(null);
      setLmsDirectAuthEnabledForTest(false);
      invalidateCachedLmsToken("TEACHER");

      let internalRefreshCalls = 0;
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("securetoken.googleapis.com")) {
          internalRefreshCalls++;
          return makeJsonResp(200, {
            id_token: jwtV2,
            refresh_token: "refresh_from_idb_refreshed",
            expires_in: "7200",
            user_id: "uid_teacher_p1",
          });
        }
        return makeJsonResp(200, { data: { ok: true } });
      });

      (authService as any).ensureAuthenticated = async () => {};
      bm.getPage = async () => ({
        url: () => "https://lms.mindx.edu.vn/admin/classes",
        goto: async () => {},
        on: () => {},
        off: () => {},
        waitForTimeout: async () => {},
        // Return ONLY refreshToken + firebaseApiKey (empty idToken) so bootstrap MUST call internal unlocked refresh!
        evaluate: async () => [
          {
            idToken: "",
            refreshToken: "refresh_only_from_idb",
            firebaseApiKey: "AIzaSyPack1UnitTestFirebaseKey0000001",
            email: "teacher.pack1@mindx.edu.vn",
            uid: "uid_teacher_p1",
            expiresAtMs: 0,
          },
        ],
      });

      // Race with a 3s watchdog to prove 0 deadlock!
      const bootWithInternalRefresh = await Promise.race([
        lmsHttpClient.bootstrapFirebaseTokenViaPlaywright("TEACHER"),
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error("DEADLOCK_DETECTED_IN_BOOTSTRAP_REFRESH")), 3000)
        ),
      ]);
      assert.equal(bootWithInternalRefresh.idToken, jwtV2);
      assert.equal(internalRefreshCalls, 1, "Bootstrap thiếu idToken phải gọi internal unlocked refresh không deadlock");
    } finally {
      bm.getPage = origGetPage;
      (authService as any).ensureAuthenticated = origEnsureAuth;
    }

    // [R1-P2-3] Concurrent `noPlaywrightBootstrap: true` + `noPlaywrightBootstrap: false` on revoked refreshToken:
    // caller 1 rejects with [Token Bootstrap Required], caller 2 loops cleanly & completes Direct Auth / Playwright!
    resetLmsAuthCoordinatorForTest();
    setLmsDirectAuthEnabledForTest(false);
    writeTokenFile(teacherTokenPath, {
      idToken: jwtV1,
      refreshToken: "refresh_revoked_adv6",
      expiresAtMs: Date.now() - 60_000,
    });
    let adv6RefreshCalls = 0;
    let adv6BootCalls = 0;
    setLmsBootstrapHandlerForTest(async () => {
      adv6BootCalls++;
      return {
        role: "TEACHER",
        username: "teacher.pack1@mindx.edu.vn",
        email: "teacher.pack1@mindx.edu.vn",
        userId: "uid_teacher_p1",
        firebaseApiKey: "AIzaSyPack1UnitTestFirebaseKey0000001",
        idToken: jwtV2,
        refreshToken: "refresh_adv6_fresh",
        expiresAtMs: Date.now() + 7200_000,
        updatedAt: new Date().toISOString(),
      };
    });
    setLmsHttpTransportForTest(async ({ url }) => {
      if (url.includes("securetoken.googleapis.com")) {
        adv6RefreshCalls++;
        await new Promise((r) => setTimeout(r, 40));
        return makeJsonResp(400, { error: { message: "INVALID_REFRESH_TOKEN" } });
      }
      return makeJsonResp(500, {});
    });
    const [noBootSettled, allowBootSettled] = await Promise.allSettled([
      lmsHttpClient.getValidTokenRecord("TEACHER", { noPlaywrightBootstrap: true }),
      lmsHttpClient.getValidTokenRecord("TEACHER", { noPlaywrightBootstrap: false }),
    ]);
    assert.equal(noBootSettled.status, "rejected", "[R1-P2-3]: Caller noPlaywrightBootstrap:true phải reject");
    assert.equal(
      isLmsTokenBootstrapRequiredError((noBootSettled as PromiseRejectedResult).reason),
      true,
      "[R1-P2-3]: Caller noPlaywrightBootstrap:true phải ném [Token Bootstrap Required]"
    );
    assert.equal(
      allowBootSettled.status,
      "fulfilled",
      `[R1-P2-3]: Caller noPlaywrightBootstrap:false phải hoàn tất bootstrap sạch thay vì lỗi theo (got=${allowBootSettled.status === "rejected" ? String(allowBootSettled.reason) : "ok"})`
    );
    assert.equal((allowBootSettled as PromiseFulfilledResult<any>).value.idToken, jwtV2);
    assert.equal(adv6RefreshCalls, 1, "[R1-P2-3]: Chỉ gọi securetoken đúng 1 lần (single-flight)");
    assert.equal(adv6BootCalls, 1, "[R1-P2-3]: Chỉ gọi bootstrap đúng 1 lần cho caller cho phép");

    // [R1-P2-4] Stale refresh failure MUST NOT wipe disk token that has empty idToken + newer refreshToken!
    resetLmsAuthCoordinatorForTest();
    setLmsBootstrapHandlerForTest(null);
    const staleCallerObj = {
      role: "TEACHER" as const,
      username: "teacher.pack1@mindx.edu.vn",
      email: "teacher.pack1@mindx.edu.vn",
      userId: "uid_teacher_p1",
      firebaseApiKey: "AIzaSyPack1UnitTestFirebaseKey0000001",
      idToken: jwtV1,
      refreshToken: "refresh_OLD_v1",
      expiresAtMs: Date.now() - 60_000,
      updatedAt: new Date().toISOString(),
    };
    // Disk already holds empty idToken + newer refresh_NEW_v2
    writeTokenFile(teacherTokenPath, {
      idToken: "",
      refreshToken: "refresh_NEW_v2",
      expiresAtMs: 0,
    });
    setLmsHttpTransportForTest(async ({ url }) => {
      if (url.includes("securetoken.googleapis.com")) {
        return makeJsonResp(400, { error: { message: "INVALID_REFRESH_TOKEN" } });
      }
      return makeJsonResp(500, {});
    });
    await assert.rejects(() => lmsHttpClient.refreshFirebaseIdToken("TEACHER", staleCallerObj));
    assert.equal(
      fs.existsSync(teacherTokenPath),
      true,
      "[R1-P2-4]: File token trên đĩa có refreshToken mới (dù idToken rỗng) tuyệt đối KHÔNG được bị xóa bởi caller cũ"
    );
    assert.equal(
      JSON.parse(fs.readFileSync(teacherTokenPath, "utf8")).refreshToken,
      "refresh_NEW_v2",
      "[R1-P2-4]: refresh_NEW_v2 phải được bảo toàn nguyên vẹn"
    );

    console.log("  ✅ [P1-C] PASS: Single-flight lock, anti-stale-overwrite (incl. empty-idToken refreshToken guard), concurrent noPlaywrightBootstrap safety & zero-deadlock");

    // =========================================================================
    // [P1-D] Direct Auth API: Key Resolution, Email/Username/Bare Fallback,
    //        Identity + Role Verification, Fail-Fast vs Protocol Fallback & Kill Switch
    // =========================================================================
    // D1: Bundle API key extractor prefers mindx-edu-prod over mindx-edu-dev!
    const fakeBundle = `
      const devCfg = { apiKey: "AIzaSyDevKeyShouldNotBePicked000000001", authDomain: "mindx-edu-dev.firebaseapp.com", projectId: "mindx-edu-dev" };
      const prodCfg = { apiKey: "AIzaSyProdKeyMustBePickedFirst00000002", authDomain: "mindx-edu-prod.firebaseapp.com", projectId: "mindx-edu-prod" };
    `;
    assert.equal(
      extractFirebaseApiKeyFromBundleText(fakeBundle),
      "AIzaSyProdKeyMustBePickedFirst00000002",
      "Phải ưu tiên đúng API key của mindx-edu-prod thay vì mindx-edu-dev"
    );

    // Public bundle fetch prioritizes `lms.mindx.edu.vn` (supports gzip + 25s JS timeout), caches in memory (2nd call -> 0 network),
    // and falls back cleanly to `base.mindx.edu.vn` when `lms.mindx.edu.vn` has no key!
    assert.equal(
      DEFAULT_MINDX_BASE_API_URL,
      "https://base-api.mindx.edu.vn/graphql",
      "DEFAULT_MINDX_BASE_API_URL phải trỏ đúng https://base-api.mindx.edu.vn/graphql (không phải gate-way 401)"
    );
    clearPublicFirebaseApiKeyCacheForTest();
    let publicBundleFetchCount = 0;
    let sawGzipAcceptOnBundle = false;
    let sawJsTimeoutAtLeast25s = false;
    setLmsHttpTransportForTest(async ({ url, headers, timeoutMs }) => {
      publicBundleFetchCount++;
      if (url === "https://lms.mindx.edu.vn/") {
        return {
          status: 200,
          headers: { "content-type": "text/html" },
          body: Buffer.from('<html><script type="module" src="/assets/index-abc.js"></script></html>'),
        };
      }
      if (url === "https://lms.mindx.edu.vn/assets/index-abc.js") {
        sawGzipAcceptOnBundle = /gzip/i.test(String(headers["Accept-Encoding"] || headers["accept-encoding"] || ""));
        sawJsTimeoutAtLeast25s = Number(timeoutMs || 0) >= 25000;
        return {
          status: 200,
          headers: { "content-type": "application/javascript", "content-encoding": "gzip" },
          body: zlib.gzipSync(Buffer.from(fakeBundle, "utf8")),
        };
      }
      return { status: 404, headers: {}, body: Buffer.alloc(0) };
    });
    const fetchedKey1 = await fetchPublicMindxFirebaseApiKey();
    const fetchedKey2 = await fetchPublicMindxFirebaseApiKey();
    assert.equal(fetchedKey1, "AIzaSyProdKeyMustBePickedFirst00000002");
    assert.equal(fetchedKey2, fetchedKey1);
    assert.equal(publicBundleFetchCount, 2, "Lần 2 gọi fetchPublicMindxFirebaseApiKey phải đọc từ cache RAM (0 HTTP thêm)");
    assert.equal(sawGzipAcceptOnBundle, true, "Tải bundle công khai phải gửi Accept-Encoding: gzip");
    assert.equal(sawJsTimeoutAtLeast25s, true, "Timeout tải JS bundle phải >= 25000ms");

    // Fallback to base.mindx.edu.vn when lms.mindx.edu.vn returns 404
    clearPublicFirebaseApiKeyCacheForTest();
    let fallbackBaseFetchCount = 0;
    setLmsHttpTransportForTest(async ({ url }) => {
      fallbackBaseFetchCount++;
      if (url === "https://base.mindx.edu.vn/") {
        return {
          status: 200,
          headers: { "content-type": "text/html" },
          body: Buffer.from('<html><script src="/static/js/main.abc.js"></script></html>'),
        };
      }
      if (url === "https://base.mindx.edu.vn/static/js/main.abc.js") {
        return {
          status: 200,
          headers: { "content-type": "application/javascript" },
          body: Buffer.from(fakeBundle),
        };
      }
      return { status: 404, headers: {}, body: Buffer.alloc(0) };
    });
    const fallbackKey = await fetchPublicMindxFirebaseApiKey();
    assert.equal(fallbackKey, "AIzaSyProdKeyMustBePickedFirst00000002");
    assert.equal(fallbackBaseFetchCount, 3, "Khi lms.mindx.edu.vn trả 404 phải tự lùi sang base.mindx.edu.vn");

    // D2: Email login (`signInWithPassword`) for TEACHER -> verifies live LMS query -> saves token -> 0 Playwright!
    resetLmsAuthCoordinatorForTest();
    invalidateCachedLmsToken("TEACHER");
    invalidateCachedLmsToken("ADMIN");
    process.env.MINDX_FIREBASE_API_KEY = "AIzaSyEnvKeyForDirectAuthTest00000003";
    setLmsDirectAuthEnabledForTest(true);
    let directBootSpy = 0;
    setLmsBootstrapHandlerForTest(async () => {
      directBootSpy++;
      return {
        role: "TEACHER",
        username: "teacher.pack1@mindx.edu.vn",
        email: "teacher.pack1@mindx.edu.vn",
        userId: "uid_pw_fallback",
        firebaseApiKey: "AIzaSyEnvKeyForDirectAuthTest00000003",
        idToken: jwtV2,
        refreshToken: "refresh_pw_fallback",
        expiresAtMs: Date.now() + 3600_000,
        updatedAt: new Date().toISOString(),
      };
    });

    const directTeacherJwt = makeUnsignedJwt({
      email: "teacher.pack1@mindx.edu.vn",
      username: "teacher.pack1",
      id: "uid_direct_t1",
      roles: ["TEACHER"],
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const directSeenUrls: string[] = [];
    setLmsHttpTransportForTest(async ({ url, body, headers, useKeepAlive }) => {
      directSeenUrls.push(url);
      if (url.includes("accounts:signInWithPassword")) {
        assert.equal(useKeepAlive, false, "Direct Auth login POST phải dùng agent: false");
        const parsed = JSON.parse(String(body || "{}"));
        assert.equal(parsed.email, "teacher.pack1@mindx.edu.vn");
        assert.equal(parsed.password, "Pack1TeacherSecret#2026!");
        assert.equal(parsed.returnSecureToken, true);
        return makeJsonResp(200, {
          idToken: directTeacherJwt,
          refreshToken: "refresh_direct_t1",
          expiresIn: "3600",
          localId: "uid_direct_t1",
          email: "teacher.pack1@mindx.edu.vn",
        });
      }
      if (url.includes("lms-api.mindx.edu.vn")) {
        assert.equal(headers.authorization, directTeacherJwt);
        assert.equal(useKeepAlive, true, "Verification query chỉ đọc phải dùng Keep-Alive");
        const parsedGql = JSON.parse(String(body || "{}"));
        assert.equal(
          parsedGql.operationName,
          "LmsGetClassesMinimal",
          "Apollo operationName khi xác minh TEACHER phải khớp chính xác query LmsGetClassesMinimal"
        );
        return makeJsonResp(200, {
          data: { classes: { data: [{ id: "CLS_1", name: "VT-C4K-01" }], pagination: { total: 1 } } },
        });
      }
      return makeJsonResp(404, {});
    });

    const directTeacherTok = await lmsHttpClient.getValidTokenRecord("TEACHER");
    assert.equal(directTeacherTok.idToken, directTeacherJwt);
    assert.equal(directTeacherTok.userId, "uid_direct_t1");
    assert.equal(directBootSpy, 0, "Direct Auth thành công phải có 0 lần gọi Playwright");
    assert.equal(fs.existsSync(teacherTokenPath), true, "Token đã xác minh phải được lưu xuống đĩa");
    assert.ok(directSeenUrls.some((u) => u.includes("accounts:signInWithPassword")));
    assert.ok(directSeenUrls.some((u) => u.includes("lms-api.mindx.edu.vn")));

    // D3: Username login (no '@') -> MindX Base `loginWithUsername` -> `signInWithCustomToken` -> live verify -> 0 Playwright!
    const prevTeacherUsername = process.env.LMS_USERNAME;
    process.env.LMS_USERNAME = "teacher_bare_user";
    resetLmsAuthCoordinatorForTest();
    invalidateCachedLmsToken("TEACHER");
    const bareUserJwt = makeUnsignedJwt({
      email: "teacher_bare_user@mindx.edu.vn",
      username: "teacher_bare_user",
      id: "uid_bare_1",
      roles: ["TEACHER"],
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const bareFlowSteps: string[] = [];
    setLmsHttpTransportForTest(async ({ url, body }) => {
      if (url.includes("base-api.mindx.edu.vn/graphql")) {
        bareFlowSteps.push("base_loginWithUsername");
        const req = JSON.parse(String(body || "{}"));
        assert.equal(req.variables?.username, "teacher_bare_user");
        return makeJsonResp(200, {
          data: { users: { loginWithUsername: { customToken: "ctok_bare_123456" } } },
        });
      }
      if (url.includes("accounts:signInWithCustomToken")) {
        bareFlowSteps.push("firebase_signInWithCustomToken");
        const req = JSON.parse(String(body || "{}"));
        assert.equal(req.token, "ctok_bare_123456");
        return makeJsonResp(200, {
          idToken: bareUserJwt,
          refreshToken: "refresh_bare_1",
          expiresIn: "3600",
          localId: "uid_bare_1",
        });
      }
      if (url.includes("lms-api.mindx.edu.vn")) {
        bareFlowSteps.push("lms_verify");
        return makeJsonResp(200, {
          data: { classes: { data: [{ id: "CLS_BARE_1", name: "VT-C4K-02" }], pagination: { total: 1 } } },
        });
      }
      return makeJsonResp(404, {});
    });
    const bareTok = await lmsHttpClient.loginViaDirectAuthApi("TEACHER");
    assert.equal(bareTok.idToken, bareUserJwt);
    assert.deepEqual(bareFlowSteps, [
      "base_loginWithUsername",
      "firebase_signInWithCustomToken",
      "lms_verify",
    ]);
    assert.equal(directBootSpy, 0);

    // D4: Email-to-bare-username fallback (signInWithPassword -> INVALID_LOGIN_CREDENTIALS -> bare username succeeds!)
    process.env.LMS_USERNAME = "teacher_bare_user@mindx.net.vn";
    resetLmsAuthCoordinatorForTest();
    invalidateCachedLmsToken("TEACHER");
    const emailFallbackJwt = makeUnsignedJwt({
      email: "teacher_bare_user@mindx.net.vn",
      username: "teacher_bare_user",
      id: "uid_bare_fallback",
      roles: ["TEACHER"],
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const emailFallbackSteps: string[] = [];
    setLmsHttpTransportForTest(async ({ url, body }) => {
      if (url.includes("accounts:signInWithPassword")) {
        emailFallbackSteps.push("email_rejected");
        return makeJsonResp(400, { error: { message: "INVALID_LOGIN_CREDENTIALS" } });
      }
      if (url.includes("base-api.mindx.edu.vn/graphql")) {
        emailFallbackSteps.push("bare_loginWithUsername");
        const req = JSON.parse(String(body || "{}"));
        assert.equal(req.variables?.username, "teacher_bare_user");
        return makeJsonResp(200, {
          data: { users: { loginWithUsername: { customToken: "ctok_fallback_99" } } },
        });
      }
      if (url.includes("accounts:signInWithCustomToken")) {
        emailFallbackSteps.push("custom_token_exchange");
        return makeJsonResp(200, {
          idToken: emailFallbackJwt,
          refreshToken: "refresh_email_fb",
          expiresIn: "3600",
          localId: "uid_bare_fallback",
        });
      }
      if (url.includes("lms-api.mindx.edu.vn")) {
        emailFallbackSteps.push("lms_verify");
        return makeJsonResp(200, {
          data: { classes: { data: [{ id: "CLS_FB_1", name: "VT-C4K-03" }], pagination: { total: 1 } } },
        });
      }
      return makeJsonResp(404, {});
    });
    const emailFbTok = await lmsHttpClient.loginViaDirectAuthApi("TEACHER");
    assert.equal(emailFbTok.idToken, emailFallbackJwt);
    assert.deepEqual(emailFallbackSteps, [
      "email_rejected",
      "bare_loginWithUsername",
      "custom_token_exchange",
      "lms_verify",
    ]);
    process.env.LMS_USERNAME = prevTeacherUsername;

    // D5: ADMIN Direct Auth (NO `roles` claim in JWT, using sibling role's firebaseApiKey!) + centre-scoped LMS query!
    delete process.env.MINDX_FIREBASE_API_KEY;
    clearPublicFirebaseApiKeyCacheForTest();
    resetLmsAuthCoordinatorForTest();
    invalidateCachedLmsToken("ADMIN");
    // Ensure TEACHER file has apiKey so ADMIN resolves it via sibling fallback
    writeTokenFile(teacherTokenPath, { firebaseApiKey: "AIzaSySiblingRoleKeyForAdmin000000004" });
    const adminNoRolesJwt = makeUnsignedJwt({
      email: "admin.pack1@mindx.edu.vn",
      username: "admin.pack1",
      id: "uid_admin_direct_1",
      exp: Math.floor(Date.now() / 1000) + 3600,
      // Deliberately NO `roles` claim — matches live lms_token_admin.json!
    });
    let adminVerifyPayloadSeen: any = null;
    setLmsHttpTransportForTest(async ({ url, body }) => {
      if (url.includes("accounts:signInWithPassword")) {
        assert.ok(
          url.includes("AIzaSySiblingRoleKeyForAdmin000000004"),
          "ADMIN phải kế thừa firebaseApiKey từ tệp vai trò còn lại (sibling)"
        );
        return makeJsonResp(200, {
          idToken: adminNoRolesJwt,
          refreshToken: "refresh_admin_direct_1",
          expiresIn: "3600",
          localId: "uid_admin_direct_1",
          email: "admin.pack1@mindx.edu.vn",
        });
      }
      if (url.includes("lms-api.mindx.edu.vn")) {
        const req = JSON.parse(String(body || "{}"));
        assert.equal(
          req.operationName,
          "LmsGetClassesMinimal",
          "Apollo operationName khi xác minh ADMIN phải khớp chính xác query LmsGetClassesMinimal"
        );
        adminVerifyPayloadSeen = req.variables?.payload;
        return makeJsonResp(200, {
          data: { classes: { data: [{ id: "ADM_CLS_1", name: "VT-C4K-01" }], pagination: { total: 1 } } },
        });
      }
      return makeJsonResp(404, {});
    });
    const adminDirectTok = await lmsHttpClient.loginViaDirectAuthApi("ADMIN");
    assert.equal(adminDirectTok.idToken, adminNoRolesJwt);
    assert.deepEqual(adminVerifyPayloadSeen?.centre_in, ["644346f794300678908f79bc"]);
    assert.equal(adminVerifyPayloadSeen?.itemsPerPage, 1);
    assert.equal(directBootSpy, 0);

    // D6: Identity Mismatch & Admin Role Verification Rejection -> [Auth Role Mismatch], 0 disk write, 0 Playwright!
    resetLmsAuthCoordinatorForTest();
    invalidateCachedLmsToken("ADMIN");
    setLmsHttpTransportForTest(async ({ url }) => {
      if (url.includes("accounts:signInWithPassword")) {
        // Server returns Teacher JWT when logging in as ADMIN!
        return makeJsonResp(200, {
          idToken: directTeacherJwt,
          refreshToken: "refresh_wrong_teacher_for_admin",
          expiresIn: "3600",
          localId: "uid_direct_t1",
        });
      }
      return makeJsonResp(200, { data: { classes: { data: [] } } });
    });
    await assert.rejects(
      () => lmsHttpClient.getValidTokenRecord("ADMIN"),
      (err: any) => {
        assert.ok(String(err?.message || "").includes("[Auth Role Mismatch]"));
        assert.equal(isLmsAuthFailureError(err), true);
        return true;
      }
    );
    assert.equal(fs.existsSync(adminTokenPath), false, "Lệch danh tính tuyệt đối không được lưu token lên đĩa");
    assert.equal(directBootSpy, 0, "Lệch danh tính tuyệt đối không được rơi xuống Playwright");

    // Admin JWT matches identity, BUT live admin-scoped LMS query returns 403 FORBIDDEN -> reject & 0 save & 0 Playwright!
    resetLmsAuthCoordinatorForTest();
    invalidateCachedLmsToken("ADMIN");
    setLmsHttpTransportForTest(async ({ url }) => {
      if (url.includes("accounts:signInWithPassword")) {
        return makeJsonResp(200, {
          idToken: adminNoRolesJwt,
          refreshToken: "refresh_admin_no_perm",
          expiresIn: "3600",
          localId: "uid_admin_direct_1",
        });
      }
      if (url.includes("lms-api.mindx.edu.vn")) {
        return makeJsonResp(403, {
          errors: [{ message: "Forbidden admin centre scope", extensions: { code: "FORBIDDEN" } }],
        });
      }
      return makeJsonResp(404, {});
    });
    await assert.rejects(
      () => lmsHttpClient.getValidTokenRecord("ADMIN"),
      (err: any) => {
        assert.ok(String(err?.message || "").includes("[Auth Role Mismatch]"));
        assert.equal(isLmsAuthFailureError(err), true);
        return true;
      }
    );
    assert.equal(fs.existsSync(adminTokenPath), false, "Admin trượt bước xác minh LMS không được lưu token");
    assert.equal(directBootSpy, 0, "Admin trượt bước xác minh LMS không được rơi xuống Playwright");

    // D7: Definitive auth errors (wrong password, USER_DISABLED, MFA_REQUIRED, CAPTCHA_REQUIRED, TOO_MANY_ATTEMPTS)
    //     MUST stop immediately with 0 Playwright fallback & 0 secret leaks!
    process.env.MINDX_FIREBASE_API_KEY = "AIzaSyEnvKeyForDirectAuthTest00000003";
    for (const [label, fbErrCode, baseErrMsg] of [
      ["Wrong password (INVALID_LOGIN_CREDENTIALS)", "INVALID_LOGIN_CREDENTIALS", "Invalid username or password"],
      ["Wrong password (INVALID_PASSWORD)", "INVALID_PASSWORD", "Wrong password"],
      ["USER_DISABLED", "USER_DISABLED", ""],
      ["MFA_REQUIRED", "MFA_REQUIRED", ""],
      ["CAPTCHA_REQUIRED", "CAPTCHA_REQUIRED", ""],
      ["TOO_MANY_ATTEMPTS_TRY_LATER", "TOO_MANY_ATTEMPTS_TRY_LATER", ""],
    ] as const) {
      resetLmsAuthCoordinatorForTest();
      invalidateCachedLmsToken("TEACHER");
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("accounts:signInWithPassword")) {
          return makeJsonResp(400, { error: { message: fbErrCode } });
        }
        if (url.includes("base-api.mindx.edu.vn/graphql")) {
          return makeJsonResp(200, {
            data: null,
            errors: [{ message: baseErrMsg || fbErrCode }],
          });
        }
        return makeJsonResp(404, {});
      });
      await assert.rejects(
        () => lmsHttpClient.getValidTokenRecord("TEACHER"),
        (err: any) => {
          const msg = String(err?.message || "");
          assert.equal(isLmsAuthFailureError(err), true, `${label}: phải khớp isLmsAuthFailureError`);
          assert.ok(
            !msg.includes("Pack1TeacherSecret#2026!") && !msg.includes("AIzaSyEnvKeyForDirectAuthTest00000003"),
            `${label}: không được rò mật khẩu hay API key`
          );
          return true;
        }
      );
      assert.equal(directBootSpy, 0, `${label}: lỗi xác thực dứt khoát phải dừng ngay (0 Playwright fallback)`);
    }

    // D8: Protocol mismatch (schema changed) & missing API key -> fall back cleanly to Playwright!
    resetLmsAuthCoordinatorForTest();
    invalidateCachedLmsToken("TEACHER");
    const prevU = process.env.LMS_USERNAME;
    process.env.LMS_USERNAME = "proto_user_only";
    setLmsHttpTransportForTest(async ({ url }) => {
      if (url.includes("base-api.mindx.edu.vn/graphql")) {
        return makeJsonResp(400, {
          errors: [{ message: 'Cannot query field "loginWithUsername" on type "UserMutations".' }],
        });
      }
      return makeJsonResp(404, {});
    });
    const protoFallbackTok = await lmsHttpClient.getValidTokenRecord("TEACHER");
    assert.equal(protoFallbackTok.idToken, jwtV2);
    assert.equal(directBootSpy, 1, "Lỗi lệch lược đồ giao thức Direct Auth phải lùi sạch sang Playwright");
    process.env.LMS_USERNAME = prevU;

    // Missing API key -> falls back cleanly to Playwright
    delete process.env.MINDX_FIREBASE_API_KEY;
    clearPublicFirebaseApiKeyCacheForTest();
    resetLmsAuthCoordinatorForTest();
    invalidateCachedLmsToken("TEACHER");
    invalidateCachedLmsToken("ADMIN");
    setLmsHttpTransportForTest(async () => ({
      status: 200,
      headers: { "content-type": "text/html" },
      body: Buffer.from("<html><body>No key here</body></html>"),
    }));
    const noKeyFallbackTok = await lmsHttpClient.getValidTokenRecord("TEACHER");
    assert.equal(noKeyFallbackTok.idToken, jwtV2);
    assert.equal(directBootSpy, 2, "Không tìm thấy Firebase API key phải lùi sạch sang Playwright");

    // Kill switch MINDX_LMS_DIRECT_AUTH=false skips Direct Auth completely -> straight to Playwright
    process.env.MINDX_LMS_DIRECT_AUTH = "false";
    process.env.MINDX_FIREBASE_API_KEY = "AIzaSyEnvKeyForDirectAuthTest00000003";
    resetLmsAuthCoordinatorForTest();
    invalidateCachedLmsToken("TEACHER");
    let directHttpUnderKillSwitch = 0;
    setLmsHttpTransportForTest(async () => {
      directHttpUnderKillSwitch++;
      return makeJsonResp(500, {});
    });
    const killSwitchTok = await lmsHttpClient.getValidTokenRecord("TEACHER");
    assert.equal(killSwitchTok.idToken, jwtV2);
    assert.equal(directHttpUnderKillSwitch, 0, "MINDX_LMS_DIRECT_AUTH=false không được gọi Direct Auth HTTP");
    assert.equal(directBootSpy, 3);
    delete process.env.MINDX_LMS_DIRECT_AUTH;

    // noPlaywrightBootstrap: true still throws [Token Bootstrap Required] with 0 Direct Auth & 0 Playwright
    resetLmsAuthCoordinatorForTest();
    invalidateCachedLmsToken("TEACHER");
    let noBootHttpCalls = 0;
    setLmsHttpTransportForTest(async () => {
      noBootHttpCalls++;
      return makeJsonResp(200, {});
    });
    await assert.rejects(
      () => lmsHttpClient.getValidTokenRecord("TEACHER", { noPlaywrightBootstrap: true }),
      (err: any) => isLmsTokenBootstrapRequiredError(err)
    );
    assert.equal(noBootHttpCalls, 0);
    assert.equal(directBootSpy, 3);

    // [R1-P2-2] End-to-end stale cached API key auto-recovery when Google returns real RPC ErrorInfo API_KEY_INVALID
    delete process.env.MINDX_FIREBASE_API_KEY;
    clearPublicFirebaseApiKeyCacheForTest();
    resetLmsAuthCoordinatorForTest();
    setLmsDirectAuthEnabledForTest(true);
    const staleApiKey = "AIzaSyStaleInvalidCachedKey00000000001";
    const freshBundleApiKey = "AIzaSyFreshProdBundleApiKey00000000002";
    writeTokenFile(teacherTokenPath, {
      firebaseApiKey: staleApiKey,
      expiresAtMs: Date.now() - 60_000,
      refreshToken: "",
    });
    const staleKeyRecoveryUrls: string[] = [];
    setLmsHttpTransportForTest(async ({ url }) => {
      staleKeyRecoveryUrls.push(url);
      if (url.includes("accounts:signInWithPassword") && url.includes(staleApiKey)) {
        return makeJsonResp(400, {
          error: {
            code: 400,
            message: "API key not valid. Please pass a valid API key.",
            status: "INVALID_ARGUMENT",
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                reason: "API_KEY_INVALID",
              },
            ],
          },
        });
      }
      if (url === "https://base.mindx.edu.vn/") {
        return {
          status: 200,
          headers: { "content-type": "text/html" },
          body: Buffer.from(
            `<html><script>const prod = { apiKey: "${freshBundleApiKey}", authDomain: "mindx-edu-prod.firebaseapp.com", projectId: "mindx-edu-prod" };</script></html>`
          ),
        };
      }
      if (url.includes("accounts:signInWithPassword") && url.includes(freshBundleApiKey)) {
        return makeJsonResp(200, {
          idToken: directTeacherJwt,
          refreshToken: "refresh_recovered_key_1",
          expiresIn: "3600",
          localId: "uid_direct_t1",
          email: "teacher.pack1@mindx.edu.vn",
        });
      }
      if (url.includes("lms-api.mindx.edu.vn")) {
        return makeJsonResp(200, {
          data: { classes: { data: [{ id: "CLS_OK", name: "VT-C4K-01" }], pagination: { total: 1 } } },
        });
      }
      return makeJsonResp(404, {});
    });
    const recoveredKeyTok = await lmsHttpClient.loginViaDirectAuthApi("TEACHER");
    assert.equal(recoveredKeyTok.idToken, directTeacherJwt);
    assert.equal(recoveredKeyTok.firebaseApiKey, freshBundleApiKey);
    assert.equal(directBootSpy, 3, "[R1-P2-2]: Phục hồi stale API_KEY_INVALID không được rơi xuống Playwright");
    assert.ok(staleKeyRecoveryUrls.some((u) => u.includes(staleApiKey)));
    assert.ok(staleKeyRecoveryUrls.some((u) => u.includes(freshBundleApiKey)));

    console.log("  ✅ [P1-D] PASS: Direct Auth API (key order, stale API_KEY_INVALID recovery, email/username/bare-fallback, Admin/Teacher verification, fail-fast & Playwright fallback)");

    // =========================================================================
    // [P1-E] Read-Only Keep-Alive + Strict Mutation No-Retry & Real Loopback TCP Verification
    // =========================================================================
    resetLmsAuthCoordinatorForTest();
    setLmsDirectAuthEnabledForTest(false);
    setLmsBootstrapHandlerForTest(null);
    writeTokenFile(teacherTokenPath, { idToken: jwtV2, expiresAtMs: Date.now() + 3600_000 });

    // E1: Query uses useKeepAlive: true & retries on stale-socket ECONNRESET
    let queryAttempts = 0;
    const seenKeepAliveFlags: Array<{ kind: string; useKeepAlive?: boolean }> = [];
    setLmsHttpTransportForTest(async ({ url, useKeepAlive }) => {
      if (url.includes("lms-api.mindx.edu.vn")) {
        queryAttempts++;
        seenKeepAliveFlags.push({ kind: "query", useKeepAlive });
        if (queryAttempts === 1) {
          throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        }
        return makeJsonResp(200, { data: { ok: true } });
      }
      if (url.includes("resources.mindx.edu.vn/res.json")) {
        seenKeepAliveFlags.push({ kind: "res_json", useKeepAlive });
        return makeJsonResp(200, { ok: 1 });
      }
      if (url.includes("resources.mindx.edu.vn/file.bin")) {
        seenKeepAliveFlags.push({ kind: "res_buf", useKeepAlive });
        return { status: 200, headers: {}, body: Buffer.from("BIN") };
      }
      return makeJsonResp(404, {});
    });

    const kaQueryRes = await lmsHttpClient.gql<any>({
      role: "TEACHER",
      query: "query KaRead { ok }",
    });
    assert.equal(kaQueryRes.data?.ok, true);
    assert.equal(queryAttempts, 2, "Read query phải tự thử lại khi gặp stale-socket ECONNRESET");
    await fetchMindxResourceJson("https://resources.mindx.edu.vn/res.json");
    await fetchMindxResourceBuffer("https://resources.mindx.edu.vn/file.bin");
    assert.equal(
      seenKeepAliveFlags.every((f) => f.useKeepAlive === true),
      true,
      `Tất cả đọc idempotent phải bật useKeepAlive=true: ${JSON.stringify(seenKeepAliveFlags)}`
    );

    // E2: Mutation ALWAYS uses useKeepAlive: false AND NEVER retries on network/timeout/5xx/429/403/ambiguous!
    const mutationScenarios: Array<{
      name: string;
      handler: () => Promise<any>;
      expectThrow: boolean;
    }> = [
      {
        name: "ECONNRESET",
        handler: async () => {
          throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        },
        expectThrow: true,
      },
      {
        name: "Timeout",
        handler: async () => {
          throw new Error("Quá thời gian chờ (25000ms) khi kết nối tới lms-api.mindx.edu.vn.");
        },
        expectThrow: true,
      },
      {
        name: "HTTP 500",
        handler: async () => makeJsonResp(500, { message: "Server Error" }),
        expectThrow: true,
      },
      {
        name: "HTTP 503",
        handler: async () => makeJsonResp(503, { message: "Unavailable" }),
        expectThrow: true,
      },
      {
        name: "HTTP 429",
        handler: async () => makeJsonResp(429, { message: "Too Many Requests" }),
        expectThrow: true,
      },
      {
        name: "HTTP 403 Permission",
        handler: async () => makeJsonResp(403, { message: "Forbidden" }),
        expectThrow: true,
      },
      {
        name: "HTTP 401 HTML (non-JSON)",
        handler: async () => ({
          status: 401,
          headers: { "content-type": "text/html" },
          body: Buffer.from("<html>401</html>"),
        }),
        expectThrow: true,
      },
      {
        name: "HTTP 401 Ambiguous Post-Write Signal",
        handler: async () =>
          makeJsonResp(401, {
            data: null,
            errors: [
              {
                message: "Unauthorized",
                extensions: { code: "UNAUTHENTICATED", writeCommitted: true },
              },
            ],
          }),
        expectThrow: true,
      },
      {
        name: "HTTP 200 Committed Mutation Payload + UNAUTHENTICATED",
        handler: async () =>
          makeJsonResp(200, {
            data: { studentWorks: { create: { id: "WORK_COMMITTED_1" } } },
            errors: [{ message: "Unauthorized", extensions: { code: "UNAUTHENTICATED" } }],
          }),
        expectThrow: false,
      },
    ];

    for (const sc of mutationScenarios) {
      let mutCalls = 0;
      let mutUseKeepAlive: boolean | undefined;
      setLmsHttpTransportForTest(async ({ url, useKeepAlive }) => {
        if (url.includes("lms-api.mindx.edu.vn")) {
          mutCalls++;
          mutUseKeepAlive = useKeepAlive;
          return await sc.handler();
        }
        throw new Error(`UNEXPECTED_REFRESH_OR_AUTH_CALL_ON_MUTATION:${sc.name}`);
      });

      if (sc.expectThrow) {
        await assert.rejects(() =>
          lmsHttpClient.gql({
            role: "TEACHER",
            query: "mutation SaveWork($p: String) { studentWorks { create(p: $p) { id } } }",
          })
        );
      } else {
        const res = await lmsHttpClient.gql<any>({
          role: "TEACHER",
          query: "mutation SaveWork($p: String) { studentWorks { create(p: $p) { id } } }",
        });
        assert.equal(res.data?.studentWorks?.create?.id, "WORK_COMMITTED_1");
      }
      assert.equal(mutCalls, 1, `Mutation (${sc.name}) tuyệt đối chỉ được gửi đúng 1 lần (actual=${mutCalls})`);
      assert.equal(mutUseKeepAlive, false, `Mutation (${sc.name}) bắt buộc useKeepAlive=false (agent: false)`);
    }

    // Control: Mutation with definite pre-exec 401 (`isDefinitePreExecAuthRejection === true`) DOES refresh & retry!
    assert.equal(
      isDefinitePreExecAuthRejection(401, {
        data: null,
        errors: [{ message: "Unauthorized", extensions: { code: "UNAUTHENTICATED" } }],
      }),
      true
    );
    const jwtV3 = makeUnsignedJwt({
      email: "teacher.pack1@mindx.edu.vn",
      user_id: "uid_teacher_p1",
      ver: 3,
      exp: Math.floor(Date.now() / 1000) + 9000,
      roles: ["TEACHER"],
    });
    let mutPreExecCalls = 0;
    let mutPreExecRefreshes = 0;
    setLmsHttpTransportForTest(async ({ url, headers, useKeepAlive }) => {
      if (url.includes("securetoken.googleapis.com")) {
        mutPreExecRefreshes++;
        assert.equal(useKeepAlive, true, "securetoken refresh phải bật useKeepAlive=true");
        return makeJsonResp(200, {
          id_token: jwtV3,
          refresh_token: "refresh_v3",
          expires_in: "9000",
          user_id: "uid_teacher_p1",
        });
      }
      mutPreExecCalls++;
      assert.equal(useKeepAlive, false, "Mutation retry vẫn phải dùng agent: false");
      if (headers.authorization !== jwtV3) {
        return makeJsonResp(401, {
          data: null,
          errors: [{ message: "Unauthorized", extensions: { code: "UNAUTHENTICATED" } }],
        });
      }
      return makeJsonResp(200, { data: { studentWorks: { create: { id: "WORK_OK_AFTER_401" } } } });
    });
    const mutRecovered = await lmsHttpClient.gql<any>({
      role: "TEACHER",
      query: "mutation SaveWork($p: String) { studentWorks { create(p: $p) { id } } }",
    });
    assert.equal(mutRecovered.data?.studentWorks?.create?.id, "WORK_OK_AFTER_401");
    assert.equal(mutPreExecRefreshes, 1);
    assert.equal(mutPreExecCalls, 2);

    // E3: Real local TCP Keep-Alive socket reuse verification (`127.0.0.1:0`) + [R1-P1-1] 0 close-listener leak over 18 reused GETs!
    setLmsHttpTransportForTest(null);
    destroyMindxKeepAliveAgentsForTest();
    let tcpConnections = 0;
    let maxListenersWarnings = 0;
    const onWarning = (warn: Error) => {
      if (warn?.name === "MaxListenersExceededWarning" || /MaxListenersExceededWarning/i.test(String(warn))) {
        maxListenersWarnings++;
      }
    };
    process.on("warning", onWarning);
    const kaServer = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json", Connection: "keep-alive" });
        res.end(JSON.stringify({ method: req.method, ok: true }));
      });
    });
    kaServer.on("connection", () => {
      tcpConnections++;
    });
    await new Promise<void>((resolve) => kaServer.listen(0, "127.0.0.1", resolve));
    const kaPort = (kaServer.address() as any).port;
    try {
      let maxObservedCloseListeners = 0;
      for (let i = 0; i < 18; i++) {
        const r = await mindxNodeHttpRequest({
          url: `http://127.0.0.1:${kaPort}/read-${i}`,
          method: "GET",
          useKeepAlive: true,
          timeoutMs: 5000,
        });
        assert.equal(r.status, 200);
        const httpAgent = (globalThis as any).__mindxLmsKeepAliveHttpAgent;
        const freeMap = httpAgent?.freeSockets || {};
        for (const list of Object.values(freeMap) as any[]) {
          if (Array.isArray(list)) {
            for (const sock of list) {
              if (sock && typeof sock.listenerCount === "function") {
                maxObservedCloseListeners = Math.max(
                  maxObservedCloseListeners,
                  sock.listenerCount("close")
                );
              }
            }
          }
        }
      }
      assert.equal(
        tcpConnections,
        1,
        `18 lượt GET useKeepAlive=true phải tái sử dụng đúng 1 kết nối TCP (actual=${tcpConnections})`
      );
      assert.equal(
        maxListenersWarnings,
        0,
        `[R1-P1-1]: 18 lượt Keep-Alive tái sử dụng không được phát sinh MaxListenersExceededWarning (actual=${maxListenersWarnings})`
      );
      assert.ok(
        maxObservedCloseListeners <= 3,
        `[R1-P1-1]: socket.listenerCount('close') phải <= 3 qua 18 lượt tái sử dụng (actual=${maxObservedCloseListeners})`
      );

      for (let i = 0; i < 3; i++) {
        const r = await mindxNodeHttpRequest({
          url: `http://127.0.0.1:${kaPort}/write-${i}`,
          method: "POST",
          body: JSON.stringify({ n: i }),
          headers: { "Content-Type": "application/json" },
          useKeepAlive: false,
          timeoutMs: 5000,
        });
        assert.equal(r.status, 200);
      }
      // Default (omitted useKeepAlive) must also use fresh socket (`agent: false`)
      for (let i = 0; i < 2; i++) {
        const r = await mindxNodeHttpRequest({
          url: `http://127.0.0.1:${kaPort}/default-${i}`,
          method: "POST",
          body: "{}",
          timeoutMs: 5000,
        });
        assert.equal(r.status, 200);
      }
      assert.equal(
        tcpConnections,
        6,
        `1 TCP keep-alive + 5 fresh sockets (agent: false) phải tổng bằng 6 (actual=${tcpConnections})`
      );
    } finally {
      process.removeListener("warning", onWarning);
      destroyMindxKeepAliveAgentsForTest();
      await new Promise<void>((resolve) => kaServer.close(() => resolve()));
    }
    // E4: Anti-leak test guard — resolveLmsTokenDir NEVER falls back to real playwright-auth/ in test mode
    const savedTokDir = process.env.MINDX_LMS_TOKEN_DIR;
    const savedRoleDir = process.env.MINDX_ROLE_STATE_DIR;
    const realPwAuthNorm = path.resolve(process.cwd(), "playwright-auth").toLowerCase();
    try {
      delete process.env.MINDX_LMS_TOKEN_DIR;
      const withRoleDir = resolveLmsTokenDir();
      assert.equal(withRoleDir.toLowerCase(), path.resolve(roleStateDir).toLowerCase());
      assert.notEqual(withRoleDir.toLowerCase(), realPwAuthNorm);

      delete process.env.MINDX_ROLE_STATE_DIR;
      const underTestEnv = resolveLmsTokenDir();
      assert.ok(
        underTestEnv.toLowerCase().startsWith(path.resolve(os.tmpdir()).toLowerCase()),
        `Trong chế độ test thiếu MINDX_LMS_TOKEN_DIR phải rơi về os.tmpdir() (actual=${underTestEnv})`
      );
      assert.notEqual(underTestEnv.toLowerCase(), realPwAuthNorm);
    } finally {
      if (savedTokDir !== undefined) process.env.MINDX_LMS_TOKEN_DIR = savedTokDir;
      if (savedRoleDir !== undefined) process.env.MINDX_ROLE_STATE_DIR = savedRoleDir;
    }

    console.log("  ✅ [P1-E] PASS: Keep-Alive TCP reuse for reads, agent:false & zero-retry for mutations, clean agent destroy & anti-leak guard");

    // =========================================================================
    // [P1-F] Audit Regression Suite — P1-02, P2-03 & P2-04
    // =========================================================================
    let auditBootSpy = 0;
    setLmsBootstrapHandlerForTest(async () => {
      auditBootSpy++;
      throw new Error("AUDIT_UNEXPECTED_PLAYWRIGHT_FALLBACK");
    });

    // --- P1-02: Strict securetoken allowlist & API_KEY_* cached token file preservation ---
    assert.equal(isFirebaseApiKeyErrorCode("API_KEY_INVALID"), true);
    assert.equal(isFirebaseApiKeyErrorCode("API_KEY_SERVICE_BLOCKED"), true);
    assert.equal(isFirebaseApiKeyErrorCode("API_KEY_HTTP_REFERRER_BLOCKED"), true);
    assert.equal(isFirebaseApiKeyErrorCode("PERMISSION_DENIED"), false);

    // Non-permanent 4xx structured errors MUST return false (never delete valid cached token)
    const nonPermanentSecureTokenCases: Array<[string, number, any]> = [
      [
        "HTTP 403 PERMISSION_DENIED (status fallback)",
        403,
        { error: { code: 403, status: "PERMISSION_DENIED", message: "The caller does not have permission" } },
      ],
      [
        "HTTP 403 PERMISSION_DENIED (message)",
        403,
        { error: { code: 403, message: "PERMISSION_DENIED" } },
      ],
      [
        "HTTP 403 FORBIDDEN (status & message)",
        403,
        { error: { code: 403, status: "FORBIDDEN", message: "FORBIDDEN" } },
      ],
      [
        "HTTP 403 RATE_LIMIT_EXCEEDED (message)",
        403,
        { error: { code: 403, message: "RATE_LIMIT_EXCEEDED" } },
      ],
      [
        "HTTP 403 RATE_LIMIT_EXCEEDED (details under PERMISSION_DENIED)",
        403,
        {
          error: {
            code: 403,
            status: "PERMISSION_DENIED",
            message: "Rate limit exceeded",
            details: [{ reason: "RATE_LIMIT_EXCEEDED" }],
          },
        },
      ],
      [
        "HTTP 400 UNKNOWN_NEW_CODE",
        400,
        { error: { code: 400, message: "UNKNOWN_NEW_CODE" } },
      ],
      [
        "HTTP 401 UNKNOWN_AUTH_PROXY_CODE",
        401,
        { error: { code: 401, status: "UNLISTED_PROXY_ERR", message: "Proxy denied" } },
      ],
      [
        "HTTP 403 RESOURCE_EXHAUSTED",
        403,
        { error: { code: 403, status: "RESOURCE_EXHAUSTED", message: "Quota exhausted" } },
      ],
    ];

    for (const [label, statusCode, payload] of nonPermanentSecureTokenCases) {
      assert.equal(
        isPermanentFirebaseRefreshError(statusCode, payload),
        false,
        `[P1-02] ${label}: isPermanentFirebaseRefreshError phải trả false`
      );
      resetLmsAuthCoordinatorForTest();
      setLmsDirectAuthEnabledForTest(true);
      writeTokenFile(teacherTokenPath, {
        expiresAtMs: Date.now() - 60_000,
        refreshToken: "refresh_valid_keep_me",
      });
      const rawBytesBefore = fs.readFileSync(teacherTokenPath);
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("securetoken.googleapis.com")) {
          return makeJsonResp(statusCode, payload);
        }
        return makeJsonResp(500, {});
      });
      await assert.rejects(
        () => lmsHttpClient.getValidTokenRecord("TEACHER"),
        (err: any) => err?.isTransientRefreshError === true
      );
      assert.equal(fs.existsSync(teacherTokenPath), true, `[P1-02] ${label}: file token phải còn trên đĩa`);
      assert.equal(
        Buffer.compare(fs.readFileSync(teacherTokenPath), rawBytesBefore),
        0,
        `[P1-02] ${label}: file token phải giữ nguyên từng byte`
      );
      assert.equal(auditBootSpy, 0, `[P1-02] ${label}: 0 Playwright`);
    }

    // Explicit dead token INVALID_REFRESH_TOKEN MUST delete cached token on disk
    resetLmsAuthCoordinatorForTest();
    setLmsDirectAuthEnabledForTest(false);
    writeTokenFile(teacherTokenPath, {
      expiresAtMs: Date.now() - 60_000,
      refreshToken: "refresh_revoked_dead",
    });
    setLmsHttpTransportForTest(async ({ url }) => {
      if (url.includes("securetoken.googleapis.com")) {
        return makeJsonResp(400, { error: { message: "INVALID_REFRESH_TOKEN" } });
      }
      return makeJsonResp(500, {});
    });
    await assert.rejects(
      () => lmsHttpClient.getValidTokenRecord("TEACHER", { noPlaywrightBootstrap: true }),
      (err: any) => isLmsTokenBootstrapRequiredError(err)
    );
    assert.equal(
      fs.existsSync(teacherTokenPath),
      false,
      "[P1-02] INVALID_REFRESH_TOKEN là lỗi token chết -> phải xóa file token trên đĩa"
    );

    // API_KEY_SERVICE_BLOCKED / API_KEY_HTTP_REFERRER_BLOCKED under error.status=PERMISSION_DENIED:
    // (1) isPermanentFirebaseRefreshError === true (error.status PERMISSION_DENIED does NOT block API_KEY_*)
    // (2) When noPlaywrightBootstrap: true (getValidTokenRecord AND gql Retry 2) -> cached token file PRESERVED byte-for-byte!
    // (3) When Direct Auth recovery fails (e.g. 503 outage) -> cached token file PRESERVED byte-for-byte & 0 Playwright!
    // (4) When Direct Auth recovery succeeds via gql Retry 2 -> atomically replaces token file with new token + fresh key!
    for (const apiKeyReason of ["API_KEY_SERVICE_BLOCKED", "API_KEY_HTTP_REFERRER_BLOCKED"] as const) {
      const apiKeyBlockedBody = {
        error: {
          code: 403,
          status: "PERMISSION_DENIED",
          message: "API key blocked for securetoken.",
          details: [{ reason: apiKeyReason }],
        },
      };
      assert.equal(
        isPermanentFirebaseRefreshError(403, apiKeyBlockedBody),
        true,
        `[P1-02] ${apiKeyReason} dưới status=PERMISSION_DENIED vẫn phải trả true để tự phục hồi`
      );

      // (2a) getValidTokenRecord with noPlaywrightBootstrap: true preserves disk token
      delete process.env.MINDX_FIREBASE_API_KEY;
      clearPublicFirebaseApiKeyCacheForTest();
      resetLmsAuthCoordinatorForTest();
      invalidateCachedLmsToken("ADMIN");
      setLmsDirectAuthEnabledForTest(true);
      const blockedKeyP102 = "AIzaSyBlockedApiKeyP102KeepFile000001";
      writeTokenFile(teacherTokenPath, {
        firebaseApiKey: blockedKeyP102,
        expiresAtMs: Date.now() - 60_000,
        refreshToken: "refresh_still_valid_p102",
      });
      const bytesBeforeNoBoot = fs.readFileSync(teacherTokenPath);
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("securetoken.googleapis.com")) {
          return makeJsonResp(403, apiKeyBlockedBody);
        }
        return makeJsonResp(500, {});
      });
      await assert.rejects(
        () => lmsHttpClient.getValidTokenRecord("TEACHER", { noPlaywrightBootstrap: true }),
        (err: any) => isLmsTokenBootstrapRequiredError(err)
      );
      assert.equal(fs.existsSync(teacherTokenPath), true, `[P1-02 ${apiKeyReason}]: noPlaywrightBootstrap không được xóa file token`);
      assert.equal(Buffer.compare(fs.readFileSync(teacherTokenPath), bytesBeforeNoBoot), 0);

      // (2b) gql Retry 2 with noPlaywrightBootstrap: true preserves disk token
      resetLmsAuthCoordinatorForTest();
      writeTokenFile(teacherTokenPath, {
        firebaseApiKey: blockedKeyP102,
        expiresAtMs: Date.now() + 3600_000,
        refreshToken: "refresh_still_valid_p102_gql",
      });
      const bytesBeforeGqlNoBoot = fs.readFileSync(teacherTokenPath);
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("securetoken.googleapis.com")) {
          return makeJsonResp(403, apiKeyBlockedBody);
        }
        return makeJsonResp(401, { errors: [{ message: "Token expired", extensions: { code: "TOKEN_EXPIRED" } }] });
      });
      await assert.rejects(
        () =>
          lmsHttpClient.gql({
            role: "TEACHER",
            query: "query { ping }",
            noPlaywrightBootstrap: true,
          }),
        (err: any) => isLmsTokenBootstrapRequiredError(err)
      );
      assert.equal(fs.existsSync(teacherTokenPath), true, `[P1-02 ${apiKeyReason}]: gql noPlaywrightBootstrap không được xóa file token`);
      assert.equal(Buffer.compare(fs.readFileSync(teacherTokenPath), bytesBeforeGqlNoBoot), 0);

      // (3) Direct Auth recovery fails (503 on signInWithPassword) -> preserves disk token byte-for-byte & 0 Playwright!
      resetLmsAuthCoordinatorForTest();
      clearPublicFirebaseApiKeyCacheForTest();
      const freshKeyP102 = "AIzaSyFreshPublicKeyP102Recovery00002";
      writeTokenFile(teacherTokenPath, {
        firebaseApiKey: blockedKeyP102,
        expiresAtMs: Date.now() + 3600_000,
        refreshToken: "refresh_still_valid_p102_fail",
      });
      const bytesBeforeFailRec = fs.readFileSync(teacherTokenPath);
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("securetoken.googleapis.com")) {
          return makeJsonResp(403, apiKeyBlockedBody);
        }
        if (url === "https://base.mindx.edu.vn/") {
          return {
            status: 200,
            headers: { "content-type": "text/html" },
            body: Buffer.from(
              `<html><script>const prod = { apiKey: "${freshKeyP102}", projectId: "mindx-edu-prod" };</script></html>`
            ),
          };
        }
        if (url.includes("accounts:signInWithPassword")) {
          return makeJsonResp(503, { error: { message: "SERVICE_UNAVAILABLE" } });
        }
        return makeJsonResp(401, { message: "Unauthorized" });
      });
      await assert.rejects(
        () => lmsHttpClient.gql({ role: "TEACHER", query: "query { ping }" }),
        (err: any) => err?.isTransientDirectAuthError === true
      );
      assert.equal(fs.existsSync(teacherTokenPath), true, `[P1-02 ${apiKeyReason}]: Direct Auth lỗi tạm thời phải giữ nguyên file token`);
      assert.equal(Buffer.compare(fs.readFileSync(teacherTokenPath), bytesBeforeFailRec), 0);
      assert.equal(auditBootSpy, 0);

      // (4) gql Retry 2 recovery succeeds with fresh key -> atomically replaces token file on disk!
      resetLmsAuthCoordinatorForTest();
      clearPublicFirebaseApiKeyCacheForTest();
      const healedJwtP102 = makeUnsignedJwt({
        email: "teacher.pack1@mindx.edu.vn",
        username: "teacher.pack1",
        id: "uid_teacher_p102",
        roles: ["TEACHER"],
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      let sawBlockedKeyOnDirectSignIn = false;
      setLmsHttpTransportForTest(async ({ url, headers, body }) => {
        if (url.includes("securetoken.googleapis.com")) {
          return makeJsonResp(403, apiKeyBlockedBody);
        }
        if (url === "https://base.mindx.edu.vn/") {
          return {
            status: 200,
            headers: { "content-type": "text/html" },
            body: Buffer.from(
              `<html><script>const prod = { apiKey: "${freshKeyP102}", projectId: "mindx-edu-prod" };</script></html>`
            ),
          };
        }
        if (url.includes("accounts:signInWithPassword")) {
          if (url.includes(blockedKeyP102)) {
            sawBlockedKeyOnDirectSignIn = true;
          }
          return makeJsonResp(200, {
            idToken: healedJwtP102,
            refreshToken: "refresh_healed_p102_gql",
            expiresIn: "3600",
            localId: "uid_teacher_p102",
            email: "teacher.pack1@mindx.edu.vn",
          });
        }
        if (url.includes("lms-api.mindx.edu.vn")) {
          if (headers.authorization !== healedJwtP102) {
            return makeJsonResp(401, { message: "Unauthorized" });
          }
          const reqGql = JSON.parse(String(body || "{}"));
          if (reqGql.operationName === "LmsGetClassesMinimal") {
            return makeJsonResp(200, {
              data: { classes: { data: [{ id: "CLS_P102", name: "VT-C4K-P102" }], pagination: { total: 1 } } },
            });
          }
          return makeJsonResp(200, { data: { ping: "healed_p102" } });
        }
        return makeJsonResp(404, {});
      });
      const gqlHealed = await lmsHttpClient.gql<any>({ role: "TEACHER", query: "query { ping }" });
      assert.equal(gqlHealed.data?.ping, "healed_p102");
      assert.equal(sawBlockedKeyOnDirectSignIn, false, `[P1-02 ${apiKeyReason}]: không được dùng lại key bị chặn từ file token còn nguyên trên đĩa`);
      const replacedOnDisk = JSON.parse(fs.readFileSync(teacherTokenPath, "utf8"));
      assert.equal(replacedOnDisk.firebaseApiKey, freshKeyP102);
      assert.equal(replacedOnDisk.idToken, healedJwtP102);
      assert.equal(auditBootSpy, 0);
    }

    // --- P2-03: Direct Auth hitting 429 / 503 / transient network MUST NOT trigger Playwright fallback ---
    process.env.MINDX_FIREBASE_API_KEY = "AIzaSyEnvKeyForP203Test00000000000005";
    setLmsDirectAuthEnabledForTest(true);
    const p203TeacherJwt = makeUnsignedJwt({
      email: "teacher.pack1@mindx.edu.vn",
      username: "teacher.pack1",
      id: "uid_p203_t1",
      roles: ["TEACHER"],
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const p203AdminJwt = makeUnsignedJwt({
      email: "admin.pack1@mindx.edu.vn",
      username: "admin.pack1",
      id: "uid_p203_a1",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    // (1) signInWithPassword -> 429, 503, RESOURCE_EXHAUSTED, ECONNRESET -> 0 Playwright!
    for (const [label, handler] of [
      ["signInWithPassword HTTP 429", async () => makeJsonResp(429, { error: { message: "TOO_MANY_REQUESTS" } })],
      ["signInWithPassword HTTP 503", async () => makeJsonResp(503, { error: { message: "SERVICE_UNAVAILABLE" } })],
      ["signInWithPassword HTTP 400 RESOURCE_EXHAUSTED", async () => makeJsonResp(400, { error: { message: "RESOURCE_EXHAUSTED" } })],
      [
        "signInWithPassword ECONNRESET",
        async () => {
          throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        },
      ],
    ] as const) {
      resetLmsAuthCoordinatorForTest();
      invalidateCachedLmsToken("TEACHER");
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("accounts:signInWithPassword")) return await handler();
        return makeJsonResp(404, {});
      });
      await assert.rejects(
        () => lmsHttpClient.getValidTokenRecord("TEACHER"),
        (err: any) => err?.isTransientDirectAuthError === true || isTransientLmsNetworkError(err),
        `[P2-03] ${label}: phải ném lỗi tạm thời thay vì lùi sang Playwright`
      );
      assert.equal(auditBootSpy, 0, `[P2-03] ${label}: 0 Playwright`);
    }

    // (2) loginWithUsername (bare username) -> 429 JSON, 503 HTML, 200 GraphQL SERVICE_UNAVAILABLE, ECONNRESET -> 0 Playwright!
    const savedLmsUserP203 = process.env.LMS_USERNAME;
    process.env.LMS_USERNAME = "bare_p203_user";
    for (const [label, handler] of [
      ["loginWithUsername HTTP 429 JSON", async () => makeJsonResp(429, { errors: [{ message: "Rate limited" }] })],
      [
        "loginWithUsername HTTP 503 HTML",
        async () => ({ status: 503, headers: { "content-type": "text/html" }, body: Buffer.from("<html>503</html>") }),
      ],
      [
        "loginWithUsername GraphQL SERVICE_UNAVAILABLE",
        async () => makeJsonResp(200, { errors: [{ message: "Upstream down", extensions: { code: "SERVICE_UNAVAILABLE" } }] }),
      ],
      [
        "loginWithUsername ETIMEDOUT",
        async () => {
          throw Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });
        },
      ],
    ] as const) {
      resetLmsAuthCoordinatorForTest();
      invalidateCachedLmsToken("TEACHER");
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("base-api.mindx.edu.vn/graphql")) return await handler();
        return makeJsonResp(404, {});
      });
      await assert.rejects(
        () => lmsHttpClient.getValidTokenRecord("TEACHER"),
        (err: any) => err?.isTransientDirectAuthError === true || isTransientLmsNetworkError(err)
      );
      assert.equal(auditBootSpy, 0, `[P2-03] ${label}: 0 Playwright`);
    }

    // (3) signInWithCustomToken -> 429 & 503 -> 0 Playwright!
    for (const statusCode of [429, 503] as const) {
      resetLmsAuthCoordinatorForTest();
      invalidateCachedLmsToken("TEACHER");
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("base-api.mindx.edu.vn/graphql")) {
          return makeJsonResp(200, { data: { users: { loginWithUsername: { customToken: "ctok_p203" } } } });
        }
        if (url.includes("accounts:signInWithCustomToken")) {
          return makeJsonResp(statusCode, { error: { message: statusCode === 429 ? "RATE_LIMIT_EXCEEDED" : "UNAVAILABLE" } });
        }
        return makeJsonResp(404, {});
      });
      await assert.rejects(
        () => lmsHttpClient.getValidTokenRecord("TEACHER"),
        (err: any) => err?.isTransientDirectAuthError === true && err?.httpStatus === statusCode
      );
      assert.equal(auditBootSpy, 0, `[P2-03] signInWithCustomToken HTTP ${statusCode}: 0 Playwright`);
    }
    process.env.LMS_USERNAME = savedLmsUserP203;

    // (4) Live LMS verification hitting 429 / 503 (TEACHER classes, TEACHER teacherByUserId, ADMIN classes, ADMIN missAttend) -> 0 Playwright!
    for (const [label, role, verifyHandler] of [
      [
        "TEACHER LmsGetClassesMinimal HTTP 503",
        "TEACHER" as const,
        async () => makeJsonResp(503, { message: "Service Unavailable" }),
      ],
      [
        "TEACHER teacherByUserId HTTP 429",
        "TEACHER" as const,
        async (op: string) =>
          op === "LmsGetClassesMinimal"
            ? makeJsonResp(200, { data: { classes: { data: [], pagination: { total: 0 } } } })
            : makeJsonResp(429, { message: "Too Many Requests" }),
      ],
      [
        "ADMIN LmsGetClassesMinimal HTTP 503",
        "ADMIN" as const,
        async () => makeJsonResp(503, { message: "Service Unavailable" }),
      ],
      [
        "ADMIN classesMissAttendOrComment HTTP 429",
        "ADMIN" as const,
        async (op: string) =>
          op === "LmsGetClassesMinimal"
            ? makeJsonResp(200, { data: { classes: { data: [], pagination: { total: 0 } } } })
            : makeJsonResp(429, { message: "Rate limit" }),
      ],
    ] as const) {
      resetLmsAuthCoordinatorForTest();
      invalidateCachedLmsToken(role);
      setLmsHttpTransportForTest(async ({ url, body }) => {
        if (url.includes("accounts:signInWithPassword")) {
          return makeJsonResp(200, {
            idToken: role === "ADMIN" ? p203AdminJwt : p203TeacherJwt,
            refreshToken: "refresh_p203_verify",
            expiresIn: "3600",
            localId: role === "ADMIN" ? "uid_p203_a1" : "uid_p203_t1",
            email: role === "ADMIN" ? "admin.pack1@mindx.edu.vn" : "teacher.pack1@mindx.edu.vn",
          });
        }
        if (url.includes("lms-api.mindx.edu.vn")) {
          const reqGql = JSON.parse(String(body || "{}"));
          return await verifyHandler(String(reqGql.operationName || ""));
        }
        return makeJsonResp(404, {});
      });
      await assert.rejects(
        () => lmsHttpClient.getValidTokenRecord(role),
        (err: any) => err?.isTransientDirectAuthError === true
      );
      assert.equal(auditBootSpy, 0, `[P2-03] ${label}: 0 Playwright`);
    }

    // (5) fetchPublicMindxFirebaseApiKey hitting 503 / 429 / ECONNRESET -> transient error, 0 Playwright!
    delete process.env.MINDX_FIREBASE_API_KEY;
    for (const [label, handler] of [
      ["fetchPublicKey HTTP 503", async () => ({ status: 503, headers: {}, body: Buffer.from("503") })],
      ["fetchPublicKey HTTP 429", async () => ({ status: 429, headers: {}, body: Buffer.from("429") })],
      [
        "fetchPublicKey ECONNRESET",
        async () => {
          throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        },
      ],
    ] as const) {
      clearPublicFirebaseApiKeyCacheForTest();
      resetLmsAuthCoordinatorForTest();
      invalidateCachedLmsToken("TEACHER");
      invalidateCachedLmsToken("ADMIN");
      setLmsHttpTransportForTest(async () => await handler());
      await assert.rejects(
        () => lmsHttpClient.getValidTokenRecord("TEACHER"),
        (err: any) => err?.isTransientDirectAuthError === true
      );
      assert.equal(auditBootSpy, 0, `[P2-03] ${label}: 0 Playwright`);
    }

    // --- P2-04: Tightened Teacher/Admin JWT role & live LMS verification ---
    process.env.MINDX_FIREBASE_API_KEY = "AIzaSyEnvKeyForP204Test00000000000006";
    // Unit checks on extractNormalizedJwtRoles
    assert.deepEqual(extractNormalizedJwtRoles({}), { hasClaim: false, roles: [] });
    assert.deepEqual(extractNormalizedJwtRoles({ roles: ["teacher", "ROLE_MENTOR"] }), {
      hasClaim: true,
      roles: ["TEACHER", "ROLE_MENTOR"],
    });
    assert.deepEqual(extractNormalizedJwtRoles({ role: "center-manager" }), {
      hasClaim: true,
      roles: ["CENTER_MANAGER"],
    });
    assert.deepEqual(extractNormalizedJwtRoles({ roles: { ADMIN: false, TEACHER: true } }), {
      hasClaim: true,
      roles: ["TEACHER"],
    });
    assert.deepEqual(extractNormalizedJwtRoles({ roles: [] }), { hasClaim: true, roles: [] });

    // (1) Opposite/invalid JWT role claims rejected with [Auth Role Mismatch], 0 disk save, 0 Playwright!
    const badRoleJwtCases: Array<[string, "TEACHER" | "ADMIN", Record<string, unknown>]> = [
      ["TEACHER with roles:['ADMIN']", "TEACHER", { roles: ["ADMIN"] }],
      ["TEACHER with roles:['STUDENT']", "TEACHER", { roles: ["STUDENT"] }],
      ["TEACHER with role:'ADMIN'", "TEACHER", { role: "ADMIN" }],
      ["TEACHER with roles:[]", "TEACHER", { roles: [] }],
      ["ADMIN with roles:['TEACHER']", "ADMIN", { roles: ["TEACHER"] }],
      ["ADMIN with roles:['STUDENT']", "ADMIN", { roles: ["STUDENT"] }],
      ["ADMIN with roles:['PARENT']", "ADMIN", { roles: ["PARENT"] }],
      ["ADMIN with role:'TEACHER'", "ADMIN", { role: "TEACHER" }],
      ["ADMIN with roles:[]", "ADMIN", { roles: [] }],
      ["ADMIN with roles:{ ADMIN: false, TEACHER: true }", "ADMIN", { roles: { ADMIN: false, TEACHER: true } }],
    ];
    for (const [label, role, roleClaims] of badRoleJwtCases) {
      resetLmsAuthCoordinatorForTest();
      invalidateCachedLmsToken(role);
      const email = role === "ADMIN" ? "admin.pack1@mindx.edu.vn" : "teacher.pack1@mindx.edu.vn";
      const badJwt = makeUnsignedJwt({
        email,
        username: email.split("@")[0],
        id: `uid_bad_${role.toLowerCase()}`,
        exp: Math.floor(Date.now() / 1000) + 3600,
        ...roleClaims,
      });
      let lmsCallsOnBadJwt = 0;
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("accounts:signInWithPassword")) {
          return makeJsonResp(200, {
            idToken: badJwt,
            refreshToken: "refresh_bad_role",
            expiresIn: "3600",
            localId: `uid_bad_${role.toLowerCase()}`,
            email,
          });
        }
        lmsCallsOnBadJwt++;
        return makeJsonResp(200, { data: { classes: { data: [{ id: "C1" }], pagination: { total: 1 } } } });
      });
      await assert.rejects(
        () => lmsHttpClient.getValidTokenRecord(role),
        (err: any) => {
          assert.ok(String(err?.message || "").includes("[Auth Role Mismatch]"), `${label}: ${err?.message}`);
          assert.equal(isLmsAuthFailureError(err), true);
          return true;
        }
      );
      assert.equal(lmsCallsOnBadJwt, 0, `[P2-04] ${label}: phải chặn ngay ở tầng JWT trước khi gọi LMS`);
      assert.equal(
        fs.existsSync(role === "ADMIN" ? adminTokenPath : teacherTokenPath),
        false,
        `[P2-04] ${label}: 0 disk save`
      );
      assert.equal(auditBootSpy, 0, `[P2-04] ${label}: 0 Playwright`);
    }

    // (2) TEACHER with empty classes.data:[] -> teacherByUserId:null / 403 / mismatched email REJECTED; valid teacherByUserId ACCEPTED!
    const emptyClassTeacherJwt = makeUnsignedJwt({
      email: "teacher.pack1@mindx.edu.vn",
      username: "teacher.pack1",
      id: "uid_teacher_empty_cls",
      roles: ["TEACHER"],
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    for (const [label, teacherByUserIdResp] of [
      ["teacherByUserId null", makeJsonResp(200, { data: { teacherByUserId: null } })],
      ["teacherByUserId empty object {}", makeJsonResp(200, { data: { teacherByUserId: {} } })],
      ["teacherByUserId HTTP 403", makeJsonResp(403, { errors: [{ message: "Forbidden", extensions: { code: "FORBIDDEN" } }] })],
      [
        "teacherByUserId mismatched email",
        makeJsonResp(200, {
          data: {
            teacherByUserId: { id: "T_OTHER", email: "someone.else@mindx.edu.vn", username: "someone.else" },
          },
        }),
      ],
    ] as const) {
      resetLmsAuthCoordinatorForTest();
      invalidateCachedLmsToken("TEACHER");
      const seenOps: string[] = [];
      setLmsHttpTransportForTest(async ({ url, body }) => {
        if (url.includes("accounts:signInWithPassword")) {
          return makeJsonResp(200, {
            idToken: emptyClassTeacherJwt,
            refreshToken: "refresh_empty_cls_reject",
            expiresIn: "3600",
            localId: "uid_teacher_empty_cls",
            email: "teacher.pack1@mindx.edu.vn",
          });
        }
        if (url.includes("lms-api.mindx.edu.vn")) {
          const reqGql = JSON.parse(String(body || "{}"));
          seenOps.push(String(reqGql.operationName || ""));
          if (reqGql.operationName === "LmsGetClassesMinimal") {
            return makeJsonResp(200, { data: { classes: { data: [], pagination: { total: 0 } } } });
          }
          if (reqGql.operationName === "teacherByUserId") {
            return teacherByUserIdResp;
          }
        }
        return makeJsonResp(404, {});
      });
      await assert.rejects(
        () => lmsHttpClient.getValidTokenRecord("TEACHER"),
        (err: any) => String(err?.message || "").includes("[Auth Role Mismatch]") && isLmsAuthFailureError(err)
      );
      assert.deepEqual(seenOps, ["LmsGetClassesMinimal", "teacherByUserId"]);
      assert.equal(fs.existsSync(teacherTokenPath), false, `[P2-04] ${label}: 0 disk save`);
      assert.equal(auditBootSpy, 0, `[P2-04] ${label}: 0 Playwright`);
    }

    // TEACHER with empty classes.data:[] + valid matching teacherByUserId -> ACCEPTED!
    resetLmsAuthCoordinatorForTest();
    invalidateCachedLmsToken("TEACHER");
    const validEmptyTeacherOps: string[] = [];
    setLmsHttpTransportForTest(async ({ url, body }) => {
      if (url.includes("accounts:signInWithPassword")) {
        return makeJsonResp(200, {
          idToken: emptyClassTeacherJwt,
          refreshToken: "refresh_empty_cls_ok",
          expiresIn: "3600",
          localId: "uid_teacher_empty_cls",
          email: "teacher.pack1@mindx.edu.vn",
        });
      }
      if (url.includes("lms-api.mindx.edu.vn")) {
        const reqGql = JSON.parse(String(body || "{}"));
        validEmptyTeacherOps.push(String(reqGql.operationName || ""));
        if (reqGql.operationName === "LmsGetClassesMinimal") {
          return makeJsonResp(200, { data: { classes: { data: [], pagination: { total: 0 } } } });
        }
        if (reqGql.operationName === "teacherByUserId") {
          return makeJsonResp(200, {
            data: {
              teacherByUserId: {
                id: "T_ZERO_CLS",
                email: "teacher.pack1@mindx.edu.vn",
                username: "teacher.pack1",
                fullName: "Thầy Mới Chưa Có Lớp",
              },
            },
          });
        }
      }
      return makeJsonResp(404, {});
    });
    const zeroClassTeacherTok = await lmsHttpClient.getValidTokenRecord("TEACHER");
    assert.equal(zeroClassTeacherTok.idToken, emptyClassTeacherJwt);
    assert.deepEqual(validEmptyTeacherOps, ["LmsGetClassesMinimal", "teacherByUserId"]);
    assert.equal(fs.existsSync(teacherTokenPath), true);
    assert.equal(auditBootSpy, 0);

    // (3) ADMIN with omitted `roles` + non-empty classes -> ACCEPTED in 1 query (no extra missAttend call!)
    resetLmsAuthCoordinatorForTest();
    invalidateCachedLmsToken("ADMIN");
    const adminNonEmptyOps: string[] = [];
    setLmsHttpTransportForTest(async ({ url, body }) => {
      if (url.includes("accounts:signInWithPassword")) {
        return makeJsonResp(200, {
          idToken: p203AdminJwt,
          refreshToken: "refresh_admin_nonempty",
          expiresIn: "3600",
          localId: "uid_p203_a1",
          email: "admin.pack1@mindx.edu.vn",
        });
      }
      if (url.includes("lms-api.mindx.edu.vn")) {
        const reqGql = JSON.parse(String(body || "{}"));
        adminNonEmptyOps.push(String(reqGql.operationName || ""));
        return makeJsonResp(200, {
          data: { classes: { data: [{ id: "ADM_1", name: "VT-C4K-01" }], pagination: { total: 1 } } },
        });
      }
      return makeJsonResp(404, {});
    });
    const adminNonEmptyTok = await lmsHttpClient.getValidTokenRecord("ADMIN");
    assert.equal(adminNonEmptyTok.idToken, p203AdminJwt);
    assert.deepEqual(adminNonEmptyOps, ["LmsGetClassesMinimal"]);
    assert.equal(auditBootSpy, 0);

    // (4) ADMIN with omitted `roles` + empty classes (total:0) + valid classesMissAttendOrComment -> ACCEPTED!
    resetLmsAuthCoordinatorForTest();
    invalidateCachedLmsToken("ADMIN");
    const adminEmptyOkOps: string[] = [];
    let missAttendVarsSeen: any = null;
    setLmsHttpTransportForTest(async ({ url, body }) => {
      if (url.includes("accounts:signInWithPassword")) {
        return makeJsonResp(200, {
          idToken: p203AdminJwt,
          refreshToken: "refresh_admin_empty_ok",
          expiresIn: "3600",
          localId: "uid_p203_a1",
          email: "admin.pack1@mindx.edu.vn",
        });
      }
      if (url.includes("lms-api.mindx.edu.vn")) {
        const reqGql = JSON.parse(String(body || "{}"));
        adminEmptyOkOps.push(String(reqGql.operationName || ""));
        if (reqGql.operationName === "LmsGetClassesMinimal") {
          return makeJsonResp(200, { data: { classes: { data: [], pagination: { total: 0 } } } });
        }
        if (reqGql.operationName === "classesMissAttendOrComment") {
          missAttendVarsSeen = reqGql.variables;
          return makeJsonResp(200, { data: { classesMissAttendOrComment: { data: [] } } });
        }
      }
      return makeJsonResp(404, {});
    });
    const adminEmptyOkTok = await lmsHttpClient.getValidTokenRecord("ADMIN");
    assert.equal(adminEmptyOkTok.idToken, p203AdminJwt);
    assert.deepEqual(adminEmptyOkOps, ["LmsGetClassesMinimal", "classesMissAttendOrComment"]);
    assert.equal(missAttendVarsSeen?.itemsPerPage, 1);
    assert.equal(missAttendVarsSeen?.pageIndex, 0);
    assert.deepEqual(missAttendVarsSeen?.centres, ["644346f794300678908f79bc"]);
    assert.equal(auditBootSpy, 0);

    // (5) ADMIN with omitted `roles` + empty classes (total:0) + classesMissAttendOrComment 403 -> REJECTED!
    resetLmsAuthCoordinatorForTest();
    invalidateCachedLmsToken("ADMIN");
    setLmsHttpTransportForTest(async ({ url, body }) => {
      if (url.includes("accounts:signInWithPassword")) {
        return makeJsonResp(200, {
          idToken: p203AdminJwt,
          refreshToken: "refresh_admin_empty_403",
          expiresIn: "3600",
          localId: "uid_p203_a1",
          email: "admin.pack1@mindx.edu.vn",
        });
      }
      if (url.includes("lms-api.mindx.edu.vn")) {
        const reqGql = JSON.parse(String(body || "{}"));
        if (reqGql.operationName === "LmsGetClassesMinimal") {
          return makeJsonResp(200, { data: { classes: { data: [], pagination: { total: 0 } } } });
        }
        if (reqGql.operationName === "classesMissAttendOrComment") {
          return makeJsonResp(403, { errors: [{ message: "Forbidden", extensions: { code: "FORBIDDEN" } }] });
        }
      }
      return makeJsonResp(404, {});
    });
    await assert.rejects(
      () => lmsHttpClient.getValidTokenRecord("ADMIN"),
      (err: any) => String(err?.message || "").includes("[Auth Role Mismatch]") && isLmsAuthFailureError(err)
    );
    assert.equal(fs.existsSync(adminTokenPath), false, "[P2-04] ADMIN trượt classesMissAttendOrComment 403 không được lưu đĩa");
    assert.equal(auditBootSpy, 0);

    // (6) ADMIN with explicit compatible admin role (`roles: ["CENTER_MANAGER"]`) -> ACCEPTED!
    resetLmsAuthCoordinatorForTest();
    invalidateCachedLmsToken("ADMIN");
    const adminCenterMgrJwt = makeUnsignedJwt({
      email: "admin.pack1@mindx.edu.vn",
      username: "admin.pack1",
      id: "uid_p204_cm",
      roles: ["CENTER_MANAGER"],
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    setLmsHttpTransportForTest(async ({ url }) => {
      if (url.includes("accounts:signInWithPassword")) {
        return makeJsonResp(200, {
          idToken: adminCenterMgrJwt,
          refreshToken: "refresh_admin_cm",
          expiresIn: "3600",
          localId: "uid_p204_cm",
          email: "admin.pack1@mindx.edu.vn",
        });
      }
      if (url.includes("lms-api.mindx.edu.vn")) {
        return makeJsonResp(200, {
          data: { classes: { data: [{ id: "ADM_CM_1", name: "VT-C4K-01" }], pagination: { total: 1 } } },
        });
      }
      return makeJsonResp(404, {});
    });
    const adminCmTok = await lmsHttpClient.getValidTokenRecord("ADMIN");
    assert.equal(adminCmTok.idToken, adminCenterMgrJwt);
    assert.equal(auditBootSpy, 0);

    console.log("  ✅ [P1-F] PASS: Audit regressions P1-02 (strict securetoken allowlist + API_KEY_* preservation), P2-03 (0 Playwright on 429/5xx/network Direct Auth), & P2-04 (strict JWT & live role verification)");

    // =========================================================================
    // [P1-G] P2-05 (`isLmsTransientAuthError` + Wrapper Propagation) & P2-08 (Unified JWT Role Check on Refresh & Disk Reload)
    // =========================================================================
    process.env.MINDX_FIREBASE_API_KEY = "AIzaSyEnvKeyForP205P208Test0000000007";
    setLmsDirectAuthEnabledForTest(true);
    let p1gBootSpy = 0;
    setLmsBootstrapHandlerForTest(async () => {
      p1gBootSpy++;
      throw new Error("SHOULD_NOT_LAUNCH_PLAYWRIGHT_IN_P1G");
    });

    // --- P2-05 (1): Unit boundary checks on `isLmsTransientAuthError` ---
    assert.equal(isLmsTransientAuthError(null), false);
    assert.equal(isLmsTransientAuthError(undefined), false);
    assert.equal(isLmsTransientAuthError("raw error string"), false);
    assert.equal(isLmsTransientAuthError(new Error("QUEUE_STOPPED")), false);
    assert.equal(
      isLmsTransientAuthError(
        Object.assign(new Error("QUEUE_STOPPED"), { isTransientDirectAuthError: true })
      ),
      false,
      "QUEUE_STOPPED phải luôn trả false"
    );
    assert.equal(
      isLmsTransientAuthError(
        Object.assign(new Error("[Token Bootstrap Required] missing"), {
          isTransientRefreshError: true,
        })
      ),
      false,
      "[Token Bootstrap Required] phải luôn trả false"
    );
    assert.equal(
      isLmsTransientAuthError(Object.assign(new Error("429"), { isTransientDirectAuthError: true })),
      true
    );
    assert.equal(
      isLmsTransientAuthError(Object.assign(new Error("503"), { isTransientRefreshError: true })),
      true
    );
    assert.equal(
      isLmsTransientAuthError(Object.assign(new Error("LMS GraphQL HTTP 500"), { httpStatus: 500 })),
      false
    );

    // --- P2-05 (2): Direct Auth 429 / 503 / ECONNRESET -> `isLmsTransientAuthError === true` (both direct & via gql() Retry 2 wrapper!) ---
    for (const [label, handler] of [
      ["Direct Auth HTTP 429", async () => makeJsonResp(429, { error: { message: "TOO_MANY_REQUESTS" } })],
      ["Direct Auth HTTP 503", async () => makeJsonResp(503, { error: { message: "SERVICE_UNAVAILABLE" } })],
      [
        "Direct Auth ECONNRESET",
        async () => {
          throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        },
      ],
    ] as const) {
      // (a) Fresh login via getValidTokenRecord
      resetLmsAuthCoordinatorForTest();
      invalidateCachedLmsToken("TEACHER");
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("accounts:signInWithPassword")) return await handler();
        return makeJsonResp(404, {});
      });
      await assert.rejects(
        () => lmsHttpClient.getValidTokenRecord("TEACHER"),
        (err: any) => {
          assert.equal(
            isLmsTransientAuthError(err),
            true,
            `[P2-05] ${label} (getValidTokenRecord): isLmsTransientAuthError phải là true`
          );
          assert.equal(isLmsAuthFailureError(err), false);
          return true;
        }
      );

      // (b) Via gql() Retry 2 (after 401 -> permanent refresh error -> Direct Auth -> gql() catch wrapper!)
      resetLmsAuthCoordinatorForTest();
      writeTokenFile(teacherTokenPath, { expiresAtMs: Date.now() + 3600_000 });
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("lms-api.mindx.edu.vn")) {
          return makeJsonResp(401, { message: "Unauthorized" });
        }
        if (url.includes("securetoken.googleapis.com")) {
          return makeJsonResp(400, { error: { message: "TOKEN_EXPIRED" } });
        }
        if (url.includes("accounts:signInWithPassword")) {
          return await handler();
        }
        return makeJsonResp(404, {});
      });
      await assert.rejects(
        () => lmsHttpClient.gql({ role: "TEACHER", query: "query { ping }" }),
        (err: any) => {
          assert.equal(
            isLmsTransientAuthError(err),
            true,
            `[P2-05] ${label} (gql Retry 2 wrapped): isLmsTransientAuthError phải là true`
          );
          assert.equal(isLmsAuthFailureError(err), false);
          return true;
        }
      );
      assert.equal(p1gBootSpy, 0, `[P2-05] ${label}: 0 Playwright`);
    }

    // --- P2-05 (3): Firebase `securetoken` 429 / 503 / ECONNRESET -> `isLmsTransientAuthError === true` (including after gql() Retry 1 wrapping!) ---
    for (const [label, handler] of [
      ["securetoken HTTP 429", async () => makeJsonResp(429, { error: { message: "RATE_LIMIT_EXCEEDED" } })],
      ["securetoken HTTP 503", async () => makeJsonResp(503, { error: { message: "UNAVAILABLE" } })],
      [
        "securetoken ECONNRESET",
        async () => {
          throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        },
      ],
    ] as const) {
      resetLmsAuthCoordinatorForTest();
      writeTokenFile(teacherTokenPath, { expiresAtMs: Date.now() + 3600_000 });
      const bytesBefore = fs.readFileSync(teacherTokenPath);
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("lms-api.mindx.edu.vn")) {
          return makeJsonResp(401, { message: "Unauthorized" });
        }
        if (url.includes("securetoken.googleapis.com")) {
          return await handler();
        }
        return makeJsonResp(404, {});
      });
      await assert.rejects(
        () => lmsHttpClient.gql({ role: "TEACHER", query: "query { ping }" }),
        (err: any) => {
          assert.equal(
            isLmsTransientAuthError(err),
            true,
            `[P2-05] ${label} (gql Retry 1 wrapped): isLmsTransientAuthError phải là true`
          );
          assert.equal(isLmsAuthFailureError(err), false);
          return true;
        }
      );
      assert.equal(
        Buffer.compare(fs.readFileSync(teacherTokenPath), bytesBefore),
        0,
        `[P2-05] ${label}: file token trên đĩa phải giữ nguyên`
      );
      assert.equal(p1gBootSpy, 0, `[P2-05] ${label}: 0 Playwright`);
    }

    // --- P2-05 (4): Negative controls — Normal GraphQL query 500 / 400 / 403 / ECONNRESET AFTER auth succeeded MUST return `isLmsTransientAuthError === false` ---
    resetLmsAuthCoordinatorForTest();
    writeTokenFile(teacherTokenPath, { expiresAtMs: Date.now() + 3600_000 });
    for (const [label, handler] of [
      ["GraphQL query HTTP 500", async () => makeJsonResp(500, { message: "Internal Server Error" })],
      ["GraphQL query HTTP 503", async () => makeJsonResp(503, { message: "Service Unavailable" })],
      [
        "GraphQL query HTTP 400 non-GraphQL error",
        async () => makeJsonResp(400, { message: "Bad Request" }),
      ],
      [
        "GraphQL query HTTP 403 permission",
        async () => makeJsonResp(403, { errors: [{ message: "Forbidden", extensions: { code: "FORBIDDEN" } }] }),
      ],
      [
        "GraphQL query ECONNRESET",
        async () => {
          throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        },
      ],
    ] as const) {
      setLmsHttpTransportForTest(async () => await handler());
      await assert.rejects(
        () => lmsHttpClient.gql({ role: "TEACHER", query: "query { classesById(id: \"1\") { id } }" }),
        (err: any) => {
          assert.equal(
            isLmsTransientAuthError(err),
            false,
            `[P2-05] ${label}: lỗi data-query sau khi auth thành công KHÔNG được gắn isLmsTransientAuthError`
          );
          return true;
        }
      );
    }

    // --- P2-05 (5): Wrapper methods NEVER swallow `isLmsTransientAuthError` or `isLmsAuthFailureError` ---
    resetLmsAuthCoordinatorForTest();
    invalidateCachedLmsToken("TEACHER");
    invalidateCachedLmsToken("ADMIN");
    setLmsHttpTransportForTest(async ({ url }) => {
      if (url.includes("accounts:signInWithPassword")) {
        return makeJsonResp(429, { error: { message: "TOO_MANY_REQUESTS" } });
      }
      return makeJsonResp(404, {});
    });
    const wrapperTransientCalls: Array<[string, () => Promise<unknown>]> = [
      ["listClasses", () => lmsHttpClient.listClasses("TEACHER", { pageIndex: 0, itemsPerPage: 1 })],
      ["findClassByCode", () => lmsHttpClient.findClassByCode("TEACHER", "VT-C4K-01")],
      ["getClassById", () => lmsHttpClient.getClassById("TEACHER", "644346f794300678908f7901")],
      [
        "findStudentSubmissionByClass",
        () => lmsHttpClient.findStudentSubmissionByClass("TEACHER", "644346f794300678908f7901"),
      ],
      [
        "findClassesMissAttendOrComment",
        () => lmsHttpClient.findClassesMissAttendOrComment("ADMIN", { pageIndex: 0, itemsPerPage: 1 }),
      ],
      ["getTeacherByUserId", () => lmsHttpClient.getTeacherByUserId("TEACHER", "uid_teacher_p1")],
      [
        "findAllStudentWorks",
        () => lmsHttpClient.findAllStudentWorks("ADMIN", "644346f794300678908f7901"),
      ],
      [
        "findStudentLettersByClass",
        () => lmsHttpClient.findStudentLettersByClass("TEACHER", "644346f794300678908f7901"),
      ],
      [
        "getTeacherProfileByCurrentToken",
        () => lmsHttpClient.getTeacherProfileByCurrentToken("TEACHER"),
      ],
      [
        "fetchMyTeacherScheduleSlotMap",
        () => lmsHttpClient.fetchMyTeacherScheduleSlotMap({ role: "TEACHER" }),
      ],
    ];
    for (const [name, fn] of wrapperTransientCalls) {
      await assert.rejects(
        fn,
        (err: any) => isLmsTransientAuthError(err),
        `[P2-05] Wrapper ${name} KHÔNG được nuốt isLmsTransientAuthError`
      );
    }
    assert.equal(p1gBootSpy, 0);

    // --- P2-08 (1): Unit checks on `validateJwtRoleClaimsForRole` ---
    assert.equal(
      validateJwtRoleClaimsForRole("ADMIN", { email: "admin.pack1@mindx.edu.vn" }, "admin.pack1@mindx.edu.vn").ok,
      true,
      "[P2-08] ADMIN bỏ qua roles/role vẫn hợp lệ"
    );
    assert.equal(
      validateJwtRoleClaimsForRole(
        "TEACHER",
        { email: "teacher.pack1@mindx.edu.vn", roles: ["ADMIN"] },
        "teacher.pack1@mindx.edu.vn"
      ).ok,
      false
    );
    assert.equal(
      validateJwtRoleClaimsForRole(
        "ADMIN",
        { email: "admin.pack1@mindx.edu.vn", roles: ["TEACHER"] },
        "admin.pack1@mindx.edu.vn"
      ).ok,
      false
    );
    assert.equal(
      validateJwtRoleClaimsForRole(
        "ADMIN",
        { email: "teacher.pack1@mindx.edu.vn" },
        "teacher.pack1@mindx.edu.vn"
      ).ok,
      false,
      "[P2-08] ADMIN có danh tính trùng tài khoản TEACHER phải bị chặn"
    );

    // --- P2-08 (2): Firebase Refresh role validation (TEACHER & ADMIN) ---
    const badRefreshCases: Array<[string, "TEACHER" | "ADMIN", Record<string, unknown>]> = [
      ["TEACHER refresh -> roles:['ADMIN']", "TEACHER", { roles: ["ADMIN"] }],
      ["TEACHER refresh -> roles:['STUDENT']", "TEACHER", { roles: ["STUDENT"] }],
      ["TEACHER refresh -> roles:[]", "TEACHER", { roles: [] }],
      ["ADMIN refresh -> roles:['TEACHER']", "ADMIN", { roles: ["TEACHER"] }],
      ["ADMIN refresh -> roles:['STUDENT']", "ADMIN", { roles: ["STUDENT"] }],
      ["ADMIN refresh -> roles:[]", "ADMIN", { roles: [] }],
    ];
    for (const [label, role, badClaims] of badRefreshCases) {
      resetLmsAuthCoordinatorForTest();
      const targetPath = role === "ADMIN" ? adminTokenPath : teacherTokenPath;
      const expectedEmail = role === "ADMIN" ? "admin.pack1@mindx.edu.vn" : "teacher.pack1@mindx.edu.vn";
      // Seed expired but previously valid-role token on disk so getValidTokenRecord attempts securetoken refresh
      writeTokenFile(targetPath, {
        role,
        email: expectedEmail,
        username: expectedEmail,
        expiresAtMs: Date.now() - 60_000,
      });
      const badRefreshedJwt = makeUnsignedJwt({
        email: expectedEmail,
        user_id: `uid_bad_ref_${role.toLowerCase()}`,
        exp: Math.floor(Date.now() / 1000) + 3600,
        ...badClaims,
      });
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("securetoken.googleapis.com")) {
          return makeJsonResp(200, {
            id_token: badRefreshedJwt,
            refresh_token: "refresh_bad_role_v2",
            expires_in: "3600",
            user_id: `uid_bad_ref_${role.toLowerCase()}`,
          });
        }
        return makeJsonResp(404, {});
      });
      await assert.rejects(
        () => lmsHttpClient.getValidTokenRecord(role),
        (err: any) => {
          assert.ok(String(err?.message || "").includes("[Auth Role Mismatch]"), `${label}: ${err?.message}`);
          assert.equal(isLmsAuthFailureError(err), true);
          assert.equal(isLmsTransientAuthError(err), false);
          return true;
        }
      );
      assert.equal(
        fs.existsSync(targetPath),
        false,
        `[P2-08] ${label}: 0 disk overwrite và phải xóa cached token bị nhiễm vai trò`
      );
      assert.equal(p1gBootSpy, 0, `[P2-08] ${label}: 0 Playwright`);
    }

    // Positive control: ADMIN refresh receiving JWT with omitted `roles`/`role` -> ACCEPTED!
    resetLmsAuthCoordinatorForTest();
    writeTokenFile(adminTokenPath, {
      role: "ADMIN",
      email: "admin.pack1@mindx.edu.vn",
      username: "admin.pack1@mindx.edu.vn",
      expiresAtMs: Date.now() - 60_000,
    });
    const refreshedAdminOmittedRolesJwt = makeUnsignedJwt({
      email: "admin.pack1@mindx.edu.vn",
      user_id: "uid_admin_p208_ok",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    setLmsHttpTransportForTest(async ({ url }) => {
      if (url.includes("securetoken.googleapis.com")) {
        return makeJsonResp(200, {
          id_token: refreshedAdminOmittedRolesJwt,
          refresh_token: "refresh_admin_p208_ok",
          expires_in: "3600",
          user_id: "uid_admin_p208_ok",
        });
      }
      return makeJsonResp(404, {});
    });
    const refreshedAdminTok = await lmsHttpClient.getValidTokenRecord("ADMIN");
    assert.equal(refreshedAdminTok.idToken, refreshedAdminOmittedRolesJwt);
    assert.equal(JSON.parse(fs.readFileSync(adminTokenPath, "utf8")).idToken, refreshedAdminOmittedRolesJwt);
    assert.equal(p1gBootSpy, 0);

    // [P2-08 R2] Refreshed JWT omitting `email` & `roles` but carrying mismatched `username` / `preferred_username`
    // MUST take priority over `cached.email` and be rejected with [Auth Role Mismatch] (0 disk save, 0 Playwright)!
    for (const [label, jwtClaims] of [
      [
        "ADMIN refresh omitted email + username:'teacher.pack1'",
        { username: "teacher.pack1", user_id: "uid_teacher_spoof_r2" },
      ],
      [
        "ADMIN refresh omitted email + preferred_username:'teacher.pack1'",
        { preferred_username: "teacher.pack1", user_id: "uid_teacher_spoof_pref_r2" },
      ],
    ] as Array<[string, Record<string, unknown>]>) {
      resetLmsAuthCoordinatorForTest();
      writeTokenFile(adminTokenPath, {
        role: "ADMIN",
        email: "admin.pack1@mindx.edu.vn",
        username: "admin.pack1@mindx.edu.vn",
        expiresAtMs: Date.now() - 60_000,
      });
      const spoofedUsernameJwt = makeUnsignedJwt({
        ...jwtClaims,
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("securetoken.googleapis.com")) {
          return makeJsonResp(200, {
            id_token: spoofedUsernameJwt,
            refresh_token: "refresh_spoofed_username_r2",
            expires_in: "3600",
            user_id: String(jwtClaims.user_id || "uid_spoof"),
          });
        }
        return makeJsonResp(404, {});
      });
      await assert.rejects(
        () => lmsHttpClient.getValidTokenRecord("ADMIN"),
        (err: any) => {
          assert.ok(String(err?.message || "").includes("[Auth Role Mismatch]"), `${label}: ${err?.message}`);
          assert.equal(isLmsAuthFailureError(err), true);
          assert.equal(isLmsTransientAuthError(err), false);
          return true;
        }
      );
      assert.equal(
        fs.existsSync(adminTokenPath),
        false,
        `[P2-08 R2] ${label}: phải xóa cached token và không ghi đè token sai danh tính`
      );
      assert.equal(p1gBootSpy, 0, `[P2-08 R2] ${label}: 0 Playwright`);
    }

    // Positive control [P2-08 R2]: Refreshed ADMIN JWT omitting `email` & `roles` with matching `username: "admin.pack1"` -> ACCEPTED!
    resetLmsAuthCoordinatorForTest();
    writeTokenFile(adminTokenPath, {
      role: "ADMIN",
      email: "admin.pack1@mindx.edu.vn",
      username: "admin.pack1@mindx.edu.vn",
      expiresAtMs: Date.now() - 60_000,
    });
    const refreshedAdminByUsernameJwt = makeUnsignedJwt({
      username: "admin.pack1",
      user_id: "uid_admin_by_username_r2",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    setLmsHttpTransportForTest(async ({ url }) => {
      if (url.includes("securetoken.googleapis.com")) {
        return makeJsonResp(200, {
          id_token: refreshedAdminByUsernameJwt,
          refresh_token: "refresh_admin_by_username_r2",
          expires_in: "3600",
          user_id: "uid_admin_by_username_r2",
        });
      }
      return makeJsonResp(404, {});
    });
    const refreshedAdminByUserTok = await lmsHttpClient.getValidTokenRecord("ADMIN");
    assert.equal(refreshedAdminByUserTok.idToken, refreshedAdminByUsernameJwt);
    assert.equal(p1gBootSpy, 0);

    // --- P2-08 (3): Disk Token Reload role validation (legacy mismatched files rejected; valid Admin omitted-roles & refresh-only records preserved) ---
    const validReauthTeacherJwt = makeUnsignedJwt({
      email: "teacher.pack1@mindx.edu.vn",
      username: "teacher.pack1",
      id: "uid_teacher_reauth_p208",
      roles: ["TEACHER"],
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const validReauthAdminJwt = makeUnsignedJwt({
      email: "admin.pack1@mindx.edu.vn",
      username: "admin.pack1",
      id: "uid_admin_reauth_p208",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const legacyBadDiskCases: Array<[string, "TEACHER" | "ADMIN", Record<string, unknown>]> = [
      ["Legacy TEACHER disk file with roles:['ADMIN']", "TEACHER", { roles: ["ADMIN"] }],
      ["Legacy TEACHER disk file with roles:['STUDENT']", "TEACHER", { roles: ["STUDENT"] }],
      ["Legacy TEACHER disk file with roles:[]", "TEACHER", { roles: [] }],
      ["Legacy ADMIN disk file with roles:['TEACHER']", "ADMIN", { roles: ["TEACHER"] }],
      ["Legacy ADMIN disk file with roles:['STUDENT']", "ADMIN", { roles: ["STUDENT"] }],
      ["Legacy ADMIN disk file with roles:[]", "ADMIN", { roles: [] }],
    ];
    for (const [label, role, legacyBadClaims] of legacyBadDiskCases) {
      resetLmsAuthCoordinatorForTest();
      const targetPath = role === "ADMIN" ? adminTokenPath : teacherTokenPath;
      const expectedEmail = role === "ADMIN" ? "admin.pack1@mindx.edu.vn" : "teacher.pack1@mindx.edu.vn";
      const legacyBadJwt = makeUnsignedJwt({
        email: expectedEmail,
        user_id: `uid_legacy_bad_${role.toLowerCase()}`,
        exp: Math.floor(Date.now() / 1000) + 3600,
        ...legacyBadClaims,
      });
      writeTokenFile(targetPath, {
        role,
        email: expectedEmail,
        username: expectedEmail,
        idToken: legacyBadJwt,
        expiresAtMs: Date.now() + 3600_000,
      });

      assert.equal(
        lmsHttpClient.hasCachedOrRefreshableToken(role),
        false,
        `[P2-08] ${label}: hasCachedOrRefreshableToken phải trả false`
      );
      await assert.rejects(
        () => lmsHttpClient.getValidTokenRecord(role, { noPlaywrightBootstrap: true }),
        (err: any) => isLmsTokenBootstrapRequiredError(err),
        `[P2-08] ${label}: getValidTokenRecord(noPlaywrightBootstrap) phải ném [Token Bootstrap Required]`
      );

      let refreshCallsOnLegacyBad = 0;
      let directSignInCallsOnLegacyBad = 0;
      const expectedFreshJwt = role === "ADMIN" ? validReauthAdminJwt : validReauthTeacherJwt;
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("securetoken.googleapis.com")) {
          refreshCallsOnLegacyBad++;
          return makeJsonResp(500, {});
        }
        if (url.includes("accounts:signInWithPassword")) {
          directSignInCallsOnLegacyBad++;
          return makeJsonResp(200, {
            idToken: expectedFreshJwt,
            refreshToken: `refresh_reauth_p208_${role.toLowerCase()}`,
            expiresIn: "3600",
            localId: role === "ADMIN" ? "uid_admin_reauth_p208" : "uid_teacher_reauth_p208",
            email: expectedEmail,
          });
        }
        if (url.includes("lms-api.mindx.edu.vn")) {
          return makeJsonResp(200, {
            data: { classes: { data: [{ id: "CLS_P208", name: "VT-C4K-P208" }], pagination: { total: 1 } } },
          });
        }
        return makeJsonResp(404, {});
      });

      const freshTok = await lmsHttpClient.getValidTokenRecord(role);
      assert.equal(
        freshTok.idToken,
        expectedFreshJwt,
        `[P2-08] ${label}: getValidTokenRecord không được trả token lệch vai trò cũ, phải đăng nhập lại`
      );
      assert.equal(refreshCallsOnLegacyBad, 0, `[P2-08] ${label}: không được refresh token lệch vai trò cũ`);
      assert.equal(directSignInCallsOnLegacyBad, 1, `[P2-08] ${label}: phải buộc re-auth Direct Auth`);
      assert.equal(JSON.parse(fs.readFileSync(targetPath, "utf8")).idToken, expectedFreshJwt);
      assert.equal(p1gBootSpy, 0);
    }

    // Positive control A: Legacy ADMIN disk file omitting `roles`/`role` STILL loads cleanly with 0 network!
    resetLmsAuthCoordinatorForTest();
    writeTokenFile(adminTokenPath, {
      role: "ADMIN",
      email: "admin.pack1@mindx.edu.vn",
      username: "admin.pack1@mindx.edu.vn",
      idToken: validReauthAdminJwt,
      expiresAtMs: Date.now() + 3600_000,
    });
    let netCallsOnValidAdminDisk = 0;
    setLmsHttpTransportForTest(async () => {
      netCallsOnValidAdminDisk++;
      return makeJsonResp(500, {});
    });
    assert.equal(lmsHttpClient.hasCachedOrRefreshableToken("ADMIN"), true);
    const loadedAdminDisk = await lmsHttpClient.getValidTokenRecord("ADMIN", {
      noPlaywrightBootstrap: true,
    });
    assert.equal(loadedAdminDisk.idToken, validReauthAdminJwt);
    assert.equal(netCallsOnValidAdminDisk, 0);

    // Positive control B: Valid refresh-only disk record (`idToken: ""`) STILL loads and refreshes cleanly!
    resetLmsAuthCoordinatorForTest();
    writeTokenFile(teacherTokenPath, {
      role: "TEACHER",
      email: "teacher.pack1@mindx.edu.vn",
      username: "teacher.pack1@mindx.edu.vn",
      idToken: "",
      refreshToken: "refresh_only_disk_rec_v1",
      expiresAtMs: 0,
    });
    assert.equal(
      lmsHttpClient.hasCachedOrRefreshableToken("TEACHER"),
      true,
      "[P2-08] Bản ghi refresh-only (idToken rỗng) vẫn phải được nhận diện hợp lệ"
    );
    setLmsHttpTransportForTest(async ({ url }) => {
      if (url.includes("securetoken.googleapis.com")) {
        return makeJsonResp(200, {
          id_token: validReauthTeacherJwt,
          refresh_token: "refresh_only_disk_rec_v2",
          expires_in: "3600",
          user_id: "uid_teacher_reauth_p208",
        });
      }
      return makeJsonResp(404, {});
    });
    const refreshedFromEmptyIdDisk = await lmsHttpClient.getValidTokenRecord("TEACHER", {
      noPlaywrightBootstrap: true,
    });
    assert.equal(refreshedFromEmptyIdDisk.idToken, validReauthTeacherJwt);
    assert.equal(p1gBootSpy, 0);

    console.log("  ✅ [P1-G] PASS: P2-05 (`isLmsTransientAuthError` + wrapper propagation) & P2-08 (unified JWT role check on Direct Auth, Refresh & Disk Reload)");

    // =========================================================================
    // [P1-H] v3.9.48 Production Fix: Opaque MindX Role IDs (24-hex ObjectId / UUID),
    //        Object-Form Extraction, Mixed Named+Opaque Guards, Symmetric Cross-Role Guard & All 4 Paths
    // =========================================================================
    const LIVE_MINDX_TEACHER_ROLE_OID = "651bd18ee457f6ccb2397d9d";
    const SAMPLE_OPAQUE_UUID = "550e8400-e29b-41d4-a716-446655440000";

    // H1: `isOpaqueJwtRoleId` strict boundaries
    assert.equal(isOpaqueJwtRoleId(LIVE_MINDX_TEACHER_ROLE_OID), true);
    assert.equal(isOpaqueJwtRoleId(LIVE_MINDX_TEACHER_ROLE_OID.toUpperCase()), true);
    assert.equal(isOpaqueJwtRoleId(`  ${LIVE_MINDX_TEACHER_ROLE_OID}  `), true);
    assert.equal(isOpaqueJwtRoleId(SAMPLE_OPAQUE_UUID), true);
    assert.equal(isOpaqueJwtRoleId(SAMPLE_OPAQUE_UUID.toUpperCase()), true);
    for (const nonOpaque of [
      "",
      "   ",
      "TEACHER",
      "ADMIN",
      "STUDENT",
      "CAFE",
      "DEAD",
      "FACADE",
      "DEADBEEF",
      "CAFEBABE",
      "651bd18ee457f6ccb2397d9", // 23 hex
      "651bd18ee457f6ccb2397d9d0", // 25 hex
      "651bd18ee457f6ccb2397d9g", // non-hex char
      "550E8400_E29B_41D4_A716_446655440000", // underscored UUID
      "550e8400-e29b-41d4-a716-44665544000g", // non-hex UUID
    ]) {
      assert.equal(
        isOpaqueJwtRoleId(nonOpaque),
        false,
        `[P1-H] "${nonOpaque}" tuyệt đối KHÔNG được nhận diện là opaque role ID`
      );
    }

    // H2: `extractNormalizedJwtRoles` object extraction & UUID preservation
    assert.deepEqual(extractNormalizedJwtRoles({ roles: [LIVE_MINDX_TEACHER_ROLE_OID] }), {
      hasClaim: true,
      roles: [LIVE_MINDX_TEACHER_ROLE_OID.toUpperCase()],
    });
    assert.deepEqual(extractNormalizedJwtRoles({ roles: [SAMPLE_OPAQUE_UUID] }), {
      hasClaim: true,
      roles: [SAMPLE_OPAQUE_UUID.toUpperCase()],
    });
    assert.deepEqual(
      extractNormalizedJwtRoles({ roles: [{ _id: LIVE_MINDX_TEACHER_ROLE_OID }] }),
      { hasClaim: true, roles: [LIVE_MINDX_TEACHER_ROLE_OID.toUpperCase()] }
    );
    assert.deepEqual(
      extractNormalizedJwtRoles({ roles: [{ id: LIVE_MINDX_TEACHER_ROLE_OID }] }),
      { hasClaim: true, roles: [LIVE_MINDX_TEACHER_ROLE_OID.toUpperCase()] }
    );
    assert.deepEqual(
      extractNormalizedJwtRoles({ roles: [{ roleId: SAMPLE_OPAQUE_UUID }] }),
      { hasClaim: true, roles: [SAMPLE_OPAQUE_UUID.toUpperCase()] }
    );
    assert.deepEqual(
      extractNormalizedJwtRoles({ roles: [{ _id: LIVE_MINDX_TEACHER_ROLE_OID, active: true }] }),
      { hasClaim: true, roles: [LIVE_MINDX_TEACHER_ROLE_OID.toUpperCase()] }
    );
    assert.deepEqual(
      extractNormalizedJwtRoles({
        roles: [{ _id: LIVE_MINDX_TEACHER_ROLE_OID, name: "STUDENT" }],
      }),
      { hasClaim: true, roles: ["STUDENT"] }
    );
    assert.deepEqual(
      extractNormalizedJwtRoles({
        roles: [{ _id: LIVE_MINDX_TEACHER_ROLE_OID, name: "TEACHER" }],
      }),
      { hasClaim: true, roles: ["TEACHER"] }
    );
    assert.deepEqual(
      extractNormalizedJwtRoles({ roles: { teacher: true, admin: false } }),
      { hasClaim: true, roles: ["TEACHER"] }
    );
    for (const emptyClaim of [
      { roles: [] },
      { roles: "" },
      { roles: "   " },
      { roles: {} },
      { roles: { teacher: false } },
      { roles: { _id: "" } },
      { roles: { _id: 123 } },
      { role: "" },
    ]) {
      assert.deepEqual(extractNormalizedJwtRoles(emptyClaim), { hasClaim: true, roles: [] });
    }

    // H3: `validateJwtRoleClaimsForRole` matrix (opaque, object-form, mixed, empty, short hex, symmetric cross-role)
    const teacherEmailH = "teacher.pack1@mindx.edu.vn";
    const adminEmailH = "admin.pack1@mindx.edu.vn";

    // Accepted cases
    for (const [label, role, claims] of [
      ["TEACHER opaque 24-hex ObjectId", "TEACHER", { roles: [LIVE_MINDX_TEACHER_ROLE_OID] }],
      ["ADMIN opaque 24-hex ObjectId", "ADMIN", { roles: [LIVE_MINDX_TEACHER_ROLE_OID] }],
      ["ADMIN omitted roles", "ADMIN", {}],
      ["TEACHER opaque UUID", "TEACHER", { roles: [SAMPLE_OPAQUE_UUID] }],
      ["ADMIN opaque UUID", "ADMIN", { roles: [SAMPLE_OPAQUE_UUID] }],
      ["TEACHER object {_id: oid}", "TEACHER", { roles: [{ _id: LIVE_MINDX_TEACHER_ROLE_OID }] }],
      ["TEACHER object {id: oid}", "TEACHER", { roles: [{ id: LIVE_MINDX_TEACHER_ROLE_OID }] }],
      ["ADMIN object {_id: oid}", "ADMIN", { roles: [{ _id: LIVE_MINDX_TEACHER_ROLE_OID }] }],
      [
        "TEACHER object {_id: oid, name: TEACHER}",
        "TEACHER",
        { roles: [{ _id: LIVE_MINDX_TEACHER_ROLE_OID, name: "TEACHER" }] },
      ],
      [
        "TEACHER mixed [oid, TEACHER]",
        "TEACHER",
        { roles: [LIVE_MINDX_TEACHER_ROLE_OID, "TEACHER"] },
      ],
      [
        "ADMIN mixed [oid, CENTER_MANAGER]",
        "ADMIN",
        { roles: [LIVE_MINDX_TEACHER_ROLE_OID, "CENTER_MANAGER"] },
      ],
    ] as Array<[string, "TEACHER" | "ADMIN", Record<string, unknown>]>) {
      const id = role === "ADMIN" ? adminEmailH : teacherEmailH;
      const res = validateJwtRoleClaimsForRole(role, { email: id, ...claims }, id);
      assert.equal(res.ok, true, `[P1-H] ${label} phải hợp lệ (got=${res.ok ? "ok" : res.reason})`);
    }

    // Rejected cases (mixed incompatible named + opaque, object-form STUDENT, empty, short hex)
    for (const [label, role, claims] of [
      [
        "TEACHER mixed [oid, STUDENT]",
        "TEACHER",
        { roles: [LIVE_MINDX_TEACHER_ROLE_OID, "STUDENT"] },
      ],
      [
        "TEACHER mixed [oid, ADMIN]",
        "TEACHER",
        { roles: [LIVE_MINDX_TEACHER_ROLE_OID, "ADMIN"] },
      ],
      [
        "ADMIN mixed [oid, TEACHER]",
        "ADMIN",
        { roles: [LIVE_MINDX_TEACHER_ROLE_OID, "TEACHER"] },
      ],
      [
        "ADMIN mixed [oid, STUDENT]",
        "ADMIN",
        { roles: [LIVE_MINDX_TEACHER_ROLE_OID, "STUDENT"] },
      ],
      [
        "TEACHER object {_id: oid, name: STUDENT}",
        "TEACHER",
        { roles: [{ _id: LIVE_MINDX_TEACHER_ROLE_OID, name: "STUDENT" }] },
      ],
      [
        "ADMIN object {_id: oid, name: TEACHER}",
        "ADMIN",
        { roles: [{ _id: LIVE_MINDX_TEACHER_ROLE_OID, name: "TEACHER" }] },
      ],
      ["TEACHER empty roles:[]", "TEACHER", { roles: [] }],
      ["TEACHER empty roles:''", "TEACHER", { roles: "" }],
      ["TEACHER empty roles:{}", "TEACHER", { roles: {} }],
      ["TEACHER empty roles:{teacher:false}", "TEACHER", { roles: { teacher: false } }],
      ["ADMIN empty roles:[]", "ADMIN", { roles: [] }],
      ["ADMIN empty roles:''", "ADMIN", { roles: "" }],
      ["ADMIN empty roles:{}", "ADMIN", { roles: {} }],
      ["ADMIN empty roles:{admin:false}", "ADMIN", { roles: { admin: false } }],
      ["TEACHER short hex DEADBEEF", "TEACHER", { roles: ["DEADBEEF"] }],
      ["ADMIN short hex FACADE", "ADMIN", { roles: ["FACADE"] }],
    ] as Array<[string, "TEACHER" | "ADMIN", Record<string, unknown>]>) {
      const id = role === "ADMIN" ? adminEmailH : teacherEmailH;
      const res = validateJwtRoleClaimsForRole(role, { email: id, ...claims }, id);
      assert.equal(res.ok, false, `[P1-H] ${label} phải bị từ chối`);
      if (!res.ok) {
        assert.ok(res.reason.includes("[Auth Role Mismatch]"), `[P1-H] ${label}: ${res.reason}`);
      }
    }

    // Symmetric TEACHER <-> ADMIN cross-role identity collision guard
    const teacherWithAdminIdentity = validateJwtRoleClaimsForRole(
      "TEACHER",
      { email: adminEmailH, roles: [LIVE_MINDX_TEACHER_ROLE_OID] },
      adminEmailH
    );
    assert.equal(teacherWithAdminIdentity.ok, false, "[P1-H] TEACHER nhận email của ADMIN phải bị chặn");
    assert.ok(!teacherWithAdminIdentity.ok && teacherWithAdminIdentity.reason.includes("[Auth Role Mismatch]"));

    const teacherWithAdminBareUser = validateJwtRoleClaimsForRole(
      "TEACHER",
      { username: "admin.pack1", roles: ["TEACHER"] },
      "admin.pack1"
    );
    assert.equal(teacherWithAdminBareUser.ok, false, "[P1-H] TEACHER nhận bare username của ADMIN phải bị chặn");

    const adminWithTeacherOpaque = validateJwtRoleClaimsForRole(
      "ADMIN",
      { email: teacherEmailH, roles: [LIVE_MINDX_TEACHER_ROLE_OID] },
      teacherEmailH
    );
    assert.equal(adminWithTeacherOpaque.ok, false, "[P1-H] ADMIN nhận email của TEACHER (kể cả opaque role) phải bị chặn");

    // Same local-part across .net.vn vs .edu.vn: full opposite email blocked, bare own local-part NOT falsely blocked
    const savedTUserH = process.env.LMS_USERNAME;
    const savedAUserH = process.env.ADMIN_LMS_USERNAME;
    try {
      process.env.LMS_USERNAME = "sameuser@mindx.net.vn";
      process.env.ADMIN_LMS_USERNAME = "sameuser@mindx.edu.vn";
      assert.equal(
        validateJwtRoleClaimsForRole(
          "TEACHER",
          { email: "sameuser@mindx.edu.vn", roles: [LIVE_MINDX_TEACHER_ROLE_OID] },
          "sameuser@mindx.edu.vn"
        ).ok,
        false,
        "[P1-H] Cùng local-part nhưng khác domain: TEACHER nhận email ADMIN phải bị chặn"
      );
      assert.equal(
        validateJwtRoleClaimsForRole(
          "TEACHER",
          { email: "sameuser@mindx.net.vn", roles: [LIVE_MINDX_TEACHER_ROLE_OID] },
          "sameuser@mindx.net.vn"
        ).ok,
        true
      );
      assert.equal(
        validateJwtRoleClaimsForRole(
          "TEACHER",
          { username: "sameuser", roles: [LIVE_MINDX_TEACHER_ROLE_OID] },
          "sameuser"
        ).ok,
        true,
        "[P1-H] Bare local-part khớp chính vai trò không bị chặn nhầm"
      );
    } finally {
      process.env.LMS_USERNAME = savedTUserH;
      process.env.ADMIN_LMS_USERNAME = savedAUserH;
    }

    // H4: ALL 4 PATHS end-to-end with live-shape MindX TEACHER JWT (`roles: ["651bd18ee457f6ccb2397d9d"]`)
    //     + ADMIN with opaque ObjectId!
    process.env.MINDX_FIREBASE_API_KEY = "AIzaSyEnvKeyForP1HOpaqueTest000000008";
    setLmsDirectAuthEnabledForTest(true);
    let p1hBootSpy = 0;
    setLmsBootstrapHandlerForTest(async () => {
      p1hBootSpy++;
      throw new Error("SHOULD_NOT_LAUNCH_PLAYWRIGHT_ON_DIRECT_OR_REFRESH_P1H");
    });

    const liveShapeTeacherJwtV1 = makeUnsignedJwt({
      email: teacherEmailH,
      username: "teacher.pack1",
      id: "uid_live_shape_t1",
      user_id: "uid_live_shape_t1",
      roles: [LIVE_MINDX_TEACHER_ROLE_OID],
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const liveShapeTeacherJwtV2 = makeUnsignedJwt({
      email: teacherEmailH,
      username: "teacher.pack1",
      id: "uid_live_shape_t1",
      user_id: "uid_live_shape_t1",
      roles: [LIVE_MINDX_TEACHER_ROLE_OID],
      exp: Math.floor(Date.now() / 1000) + 7200,
    });
    const liveShapeAdminOpaqueJwtV1 = makeUnsignedJwt({
      email: adminEmailH,
      username: "admin.pack1",
      id: "uid_live_shape_a1",
      roles: ["651bd18ee457f6ccb2397d9e"],
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const liveShapeAdminOpaqueJwtV2 = makeUnsignedJwt({
      email: adminEmailH,
      username: "admin.pack1",
      id: "uid_live_shape_a1",
      roles: ["651bd18ee457f6ccb2397d9e"],
      exp: Math.floor(Date.now() / 1000) + 7200,
    });

    // Path 1 (Direct Auth) + Path 2 (Disk Reload) + Path 3 (Refresh) for BOTH TEACHER & ADMIN with opaque ObjectId roles!
    for (const [role, jwt1, jwt2, email, uid] of [
      ["TEACHER", liveShapeTeacherJwtV1, liveShapeTeacherJwtV2, teacherEmailH, "uid_live_shape_t1"],
      ["ADMIN", liveShapeAdminOpaqueJwtV1, liveShapeAdminOpaqueJwtV2, adminEmailH, "uid_live_shape_a1"],
    ] as const) {
      resetLmsAuthCoordinatorForTest();
      invalidateCachedLmsToken(role);
      const targetPath = role === "ADMIN" ? adminTokenPath : teacherTokenPath;
      let signInCalls = 0;
      let verifyCalls = 0;
      let refreshCalls = 0;
      setLmsHttpTransportForTest(async ({ url }) => {
        if (url.includes("accounts:signInWithPassword")) {
          signInCalls++;
          return makeJsonResp(200, {
            idToken: jwt1,
            refreshToken: `refresh_p1h_${role.toLowerCase()}_v1`,
            expiresIn: "3600",
            localId: uid,
            email,
          });
        }
        if (url.includes("lms-api.mindx.edu.vn")) {
          verifyCalls++;
          return makeJsonResp(200, {
            data: { classes: { data: [{ id: "CLS_OID_1", name: "VT-C4K-OID" }], pagination: { total: 1 } } },
          });
        }
        if (url.includes("securetoken.googleapis.com")) {
          refreshCalls++;
          return makeJsonResp(200, {
            id_token: jwt2,
            refresh_token: `refresh_p1h_${role.toLowerCase()}_v2`,
            expires_in: "7200",
            user_id: uid,
          });
        }
        return makeJsonResp(404, {});
      });

      // Path 1: Direct Auth
      const directTok = await lmsHttpClient.loginViaDirectAuthApi(role);
      assert.equal(directTok.idToken, jwt1);
      assert.equal(signInCalls, 1);
      assert.equal(verifyCalls, 1);
      assert.equal(fs.existsSync(targetPath), true, `[P1-H] ${role} Direct Auth phải lưu token lên đĩa`);

      // Path 2: Disk Reload (`hasCachedOrRefreshableToken` + `getValidTokenRecord` 0-network cache hit)
      assert.equal(
        lmsHttpClient.hasCachedOrRefreshableToken(role),
        true,
        `[P1-H] ${role} opaque ObjectId token trên đĩa phải hợp lệ qua hasCachedOrRefreshableToken`
      );
      const cachedHit = await lmsHttpClient.getValidTokenRecord(role, { noPlaywrightBootstrap: true });
      assert.equal(cachedHit.idToken, jwt1);
      assert.equal(signInCalls, 1, `[P1-H] ${role} disk cache hit không được gọi Direct Auth thêm`);
      assert.equal(refreshCalls, 0, `[P1-H] ${role} disk cache hit không được gọi refresh thêm`);

      // Path 3: Firebase Refresh (`forceRefresh: true`)
      const refreshedTok = await lmsHttpClient.getValidTokenRecord(role, {
        forceRefresh: true,
        noPlaywrightBootstrap: true,
      });
      assert.equal(refreshedTok.idToken, jwt2);
      assert.equal(refreshCalls, 1, `[P1-H] ${role} forceRefresh phải gia hạn đúng 1 lần`);
      assert.equal(JSON.parse(fs.readFileSync(targetPath, "utf8")).idToken, jwt2);
      assert.equal(p1hBootSpy, 0);
    }

    // Path 4: Playwright Bootstrap (`bootstrapFirebaseTokenViaPlaywright`) with live-shape opaque ObjectId TEACHER JWT
    //         AND negative control rejecting `roles: ["STUDENT"]` in Playwright Bootstrap!
    {
      const bmP1H = BrowserManager.getInstance() as any;
      const origGetPageH = bmP1H.getPage.bind(bmP1H);
      const origEnsureAuthH = authService.ensureAuthenticated.bind(authService);
      try {
        resetLmsAuthCoordinatorForTest();
        setLmsBootstrapHandlerForTest(null);
        invalidateCachedLmsToken("TEACHER");
        (authService as any).ensureAuthenticated = async () => {};
        bmP1H.getPage = async () => ({
          url: () => "https://lms.mindx.edu.vn/admin/classes",
          goto: async () => {},
          on: () => {},
          off: () => {},
          waitForTimeout: async () => {},
          evaluate: async () => [
            {
              idToken: liveShapeTeacherJwtV1,
              refreshToken: "refresh_pw_oid_v1",
              firebaseApiKey: "AIzaSyEnvKeyForP1HOpaqueTest000000008",
              email: teacherEmailH,
              uid: "uid_live_shape_t1",
              expiresAtMs: Date.now() + 3600_000,
            },
          ],
        });
        const pwBootTok = await lmsHttpClient.bootstrapFirebaseTokenViaPlaywright("TEACHER");
        assert.equal(
          pwBootTok.idToken,
          liveShapeTeacherJwtV1,
          "[P1-H] Path 4 Playwright Bootstrap phải chấp nhận TEACHER JWT mang opaque ObjectId"
        );
        assert.equal(JSON.parse(fs.readFileSync(teacherTokenPath, "utf8")).idToken, liveShapeTeacherJwtV1);

        // Negative control on Path 4: mixed [oid, STUDENT] still rejected with [Auth Role Mismatch] & 0 disk write
        resetLmsAuthCoordinatorForTest();
        invalidateCachedLmsToken("TEACHER");
        const badMixedJwt = makeUnsignedJwt({
          email: teacherEmailH,
          user_id: "uid_live_shape_t1",
          roles: [LIVE_MINDX_TEACHER_ROLE_OID, "STUDENT"],
          exp: Math.floor(Date.now() / 1000) + 3600,
        });
        bmP1H.getPage = async () => ({
          url: () => "https://lms.mindx.edu.vn/admin/classes",
          goto: async () => {},
          on: () => {},
          off: () => {},
          waitForTimeout: async () => {},
          evaluate: async () => [
            {
              idToken: badMixedJwt,
              refreshToken: "refresh_pw_bad_mixed",
              firebaseApiKey: "AIzaSyEnvKeyForP1HOpaqueTest000000008",
              email: teacherEmailH,
              uid: "uid_live_shape_t1",
              expiresAtMs: Date.now() + 3600_000,
            },
          ],
        });
        await assert.rejects(
          () => lmsHttpClient.bootstrapFirebaseTokenViaPlaywright("TEACHER"),
          (err: any) =>
            String(err?.message || "").includes("[Auth Role Mismatch]") &&
            isLmsAuthFailureError(err)
        );
        assert.equal(fs.existsSync(teacherTokenPath), false, "[P1-H] Path 4 mixed [oid, STUDENT] không được lưu đĩa");
      } finally {
        bmP1H.getPage = origGetPageH;
        (authService as any).ensureAuthenticated = origEnsureAuthH;
      }
    }

    console.log("  ✅ [P1-H] PASS: Opaque MindX Role IDs (24-hex ObjectId / UUID), object-form extraction, mixed named+opaque guards, symmetric cross-role guard & all 4 auth paths");

    console.log("\n🎉 TOÀN BỘ 8/8 NHÓM KIỂM THỬ PACK 1 ([P1-A]..[P1-H]) ĐỀU PASS 100%!");
  } finally {
    setLmsHttpTransportForTest(null);
    setLmsBootstrapHandlerForTest(null);
    setLmsDirectAuthEnabledForTest(null);
    resetLmsAuthCoordinatorForTest();
    destroyMindxKeepAliveAgentsForTest();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    } catch {}
  }
}

main().catch((err) => {
  console.error("❌ PACK 1 LMS AUTH TEST FAILED:", err);
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  } catch {}
  process.exit(1);
});
