/**
 * MINDX AUTOMATION BOT — Pack 1 Isolated Regression Test Suite (v3.9.47)
 * Tests `src/lib/teaching/teaching-http-client.ts`:
 *  1. Cookie jar parsing (`Max-Age` > `Expires` per RFC 6265, deletion, safety margin),
 *     atomic disk persistence in isolated `MINDX_TEACHING_SESSION_DIR`, 0-login reload
 *     after `clearSharedTeachingSession()`, auto-prune & re-login on expiry, and strict
 *     isolation preventing mocked tests from touching real `playwright-auth/`.
 *  2. Rotated `Set-Cookie` capture from subsequent `GET`/`POST` responses + atomic disk update
 *     + stale-session response protection.
 *  3. Strict `POST /login.php` verification (200 login HTML & 302 -> `login.php?error=1`)
 *     throws `[Teaching Auth Error]` immediately without caching invalid cookies.
 *  4. `getJson` receiving HTTP 200 HTML login page detects `looksLikeLoginHtml`, re-logs in
 *     once, and returns valid JSON (and fails cleanly if retry still returns login HTML).
 *  5. Transient network retry on idempotent reads ONLY (`getJson`, `getHtmlPage`, `ensureCsrfToken`),
 *     preserving session cookies and honoring `QUEUE_STOPPED`; STRICT WRITE SAFETY proving
 *     `postForm` NEVER retries transient network errors, timeouts, or 5xx.
 *  6. Non-CSRF HTTP `403` permission errors (`getJson`, `getHtmlPage`, and `postForm` non-CSRF JSON)
 *     NEVER wipe valid session cookies, while `postForm` CSRF 403 still refreshes once.
 *  7. Concurrent expired-session requests: single-flight login (exact 1 login call) +
 *     anti-stale `sessionVersion` guard never wipes or overwrites a newer session in RAM or disk.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-pack1-teaching-v3947-"));
const sessionDir = path.join(tempRoot, "teaching-sessions");
fs.mkdirSync(sessionDir, { recursive: true });

process.env.MINDX_DB_PATH = path.join(tempRoot, "isolated.db");
process.env.MINDX_TEACHING_SESSION_DIR = sessionDir;

const TEST_ORIGIN = "https://teachingmindx.top";
const LOGIN_HTML_200 = `<!doctype html><html><body>
  <h2>Đăng nhập hệ thống Teaching</h2>
  <form method="POST" action="/login.php">
    <input type="text" name="username" />
    <input type="password" name="password" />
    <button type="submit">Đăng nhập</button>
  </form>
</body></html>`;

function buildMultiCookieHeaders(cookies: string[], extra?: Record<string, string>): Headers {
  const h = new Headers(extra || {});
  for (const c of cookies) {
    h.append("set-cookie", c);
  }
  return h;
}

function listPlaywrightAuthFiles(): string[] {
  const dir = path.resolve(process.cwd(), "playwright-auth");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).sort();
}

async function main() {
  const {
    TeachingHttpClient,
    clearSharedTeachingSession,
    parseSetCookieHeader,
    resolveTeachingSessionFilePath,
    isTransientTeachingNetworkError,
  } = await import("../src/lib/teaching/teaching-http-client");
  const { taskQueue } = await import("../src/lib/queue/task-queue");

  const origFetch = globalThis.fetch;
  const realAuthFilesBefore = listPlaywrightAuthFiles();

  try {
    // =========================================================================
    // [P1-T1] Cookie Jar Parsing (Max-Age & Expires), Disk Persistence, Reload & Expiry
    // =========================================================================
    console.log("[P1-T1] Testing Cookie Jar Max-Age/Expires, atomic disk persistence, 0-login reload & expiry...");

    const fixedNow = Date.UTC(2026, 11, 18, 12, 0, 0);
    // Max-Age takes precedence over Expires per RFC 6265
    const pMaxAgeWins = parseSetCookieHeader(
      "login_token=tok_a==; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; HttpOnly",
      fixedNow
    );
    assert.ok(pMaxAgeWins);
    assert.equal(pMaxAgeWins.name, "login_token");
    assert.equal(pMaxAgeWins.value, "tok_a==");
    assert.equal(pMaxAgeWins.deleteCookie, false);
    assert.equal(pMaxAgeWins.expiresAtMs, fixedNow + 3600 * 1000);

    // Max-Age <= 0 deletes even when Expires is in the future
    const pMaxAgeDelete = parseSetCookieHeader(
      "login_token=tok_a; Max-Age=0; Expires=Wed, 21 Oct 2099 07:28:00 GMT; Path=/",
      fixedNow
    );
    assert.ok(pMaxAgeDelete);
    assert.equal(pMaxAgeDelete.deleteCookie, true);

    // Empty value deletes
    const pEmptyDelete = parseSetCookieHeader("login_token=; Max-Age=3600; Path=/", fixedNow);
    assert.ok(pEmptyDelete);
    assert.equal(pEmptyDelete.deleteCookie, true);

    // Expires-only HTTP date (RFC 1123 and PHP hyphenated format)
    const futureDateStr = new Date(fixedNow + 7200 * 1000).toUTCString();
    const pExpires = parseSetCookieHeader(`remember_me=rem_123; Expires=${futureDateStr}; Path=/`, fixedNow);
    assert.ok(pExpires);
    assert.equal(pExpires.deleteCookie, false);
    assert.equal(pExpires.expiresAtMs, fixedNow + 7200 * 1000);

    const pPastExpires = parseSetCookieHeader(
      "remember_me=deleted; Expires=Thu, 01-Jan-1970 00:00:01 GMT; Path=/",
      fixedNow
    );
    assert.ok(pPastExpires);
    assert.equal(pPastExpires.deleteCookie, true);

    // Session cookie (no Max-Age, no Expires)
    const pSession = parseSetCookieHeader("PHPSESSID=sess_abc123; Path=/; HttpOnly", fixedNow);
    assert.ok(pSession);
    assert.equal(pSession.expiresAtMs, null);
    assert.equal(pSession.deleteCookie, false);

    // End-to-end persist -> clear RAM -> reload with 0 logins -> expire -> re-login
    clearSharedTeachingSession();
    const userT1 = "teacher_pack1_t1";
    const expectedFileT1 = resolveTeachingSessionFilePath(TEST_ORIGIN, userT1);
    assert.ok(
      expectedFileT1.startsWith(sessionDir),
      "Session file path must reside strictly inside isolated MINDX_TEACHING_SESSION_DIR"
    );

    let t1LoginPosts = 0;
    let t1SeenCookies: string[] = [];
    const futureExpUtc = new Date(Date.now() + 3 * 3600 * 1000).toUTCString();

    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : input?.url || input);
      const method = String(init?.method || "GET").toUpperCase();
      if (url.endsWith("/login.php")) {
        if (method === "GET") {
          return new Response("", {
            status: 200,
            headers: buildMultiCookieHeaders(["PHPSESSID=init_sess_1; Path=/"]),
          });
        }
        t1LoginPosts++;
        return new Response("", {
          status: 302,
          headers: buildMultiCookieHeaders(
            [
              `PHPSESSID=auth_sess_${t1LoginPosts}; Path=/; HttpOnly`,
              `login_token=persist_tok_${t1LoginPosts}; Max-Age=7200; Path=/`,
              `exp_cookie=exp_val_${t1LoginPosts}; Expires=${futureExpUtc}; Path=/`,
            ],
            { location: "/hocsinh.php" }
          ),
        });
      }
      if (url.includes("?get_classes_grouped=1")) {
        const hdrs = new Headers(init?.headers);
        t1SeenCookies.push(hdrs.get("cookie") || "");
        return new Response(JSON.stringify({ ok: true, count: 5 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const clientT1A = new TeachingHttpClient(TEST_ORIGIN, 10000, {
      username: userT1,
      password: "dummy_password_t1",
    });
    const rT1A = await clientT1A.getJson<{ ok: boolean; count: number }>("?get_classes_grouped=1");
    assert.equal(rT1A.ok, true);
    assert.equal(t1LoginPosts, 1);
    assert.equal(fs.existsSync(expectedFileT1), true, "Persisted session file must exist after login");

    const diskPayload = JSON.parse(fs.readFileSync(expectedFileT1, "utf8"));
    assert.equal(diskPayload.origin, TEST_ORIGIN);
    assert.equal(diskPayload.username, userT1);
    assert.ok(Array.isArray(diskPayload.cookies) && diskPayload.cookies.length === 3);
    assert.equal(
      fs.readdirSync(sessionDir).filter((f) => f.endsWith(".tmp")).length,
      0,
      "Atomic write must leave 0 leftover .tmp files"
    );

    // Simulate process restart: clear RAM only, create new client, verify 0 login.php calls!
    clearSharedTeachingSession();
    const clientT1B = new TeachingHttpClient(TEST_ORIGIN, 10000, {
      username: userT1,
      password: "dummy_password_t1",
    });
    const rT1B = await clientT1B.getJson<{ ok: boolean; count: number }>("?get_classes_grouped=1");
    assert.equal(rT1B.ok, true);
    assert.equal(t1LoginPosts, 1, "Reload from persisted disk session must make 0 login.php calls");
    assert.ok(t1SeenCookies[1].includes("login_token=persist_tok_1"));
    assert.ok(t1SeenCookies[1].includes("exp_cookie=exp_val_1"));

    // Expire persistent cookies on disk (inside 30s safety margin) -> clear RAM -> must drop & re-login!
    diskPayload.cookies = diskPayload.cookies.map((c: any) =>
      c.expiresAtMs !== null ? { ...c, expiresAtMs: Date.now() + 15_000 } : c
    );
    fs.writeFileSync(expectedFileT1, JSON.stringify(diskPayload, null, 2), "utf8");
    clearSharedTeachingSession();

    const clientT1C = new TeachingHttpClient(TEST_ORIGIN, 10000, {
      username: userT1,
      password: "dummy_password_t1",
    });
    const rT1C = await clientT1C.getJson<{ ok: boolean; count: number }>("?get_classes_grouped=1");
    assert.equal(rT1C.ok, true);
    assert.equal(t1LoginPosts, 2, "Expired persistent cookies (<30s margin) must trigger automatic re-login");
    assert.ok(t1SeenCookies[2].includes("login_token=persist_tok_2"));

    // Verify test isolation when MINDX_TEACHING_SESSION_DIR is unset under mock fetch
    const savedSessionDirEnv = process.env.MINDX_TEACHING_SESSION_DIR;
    delete process.env.MINDX_TEACHING_SESSION_DIR;
    try {
      clearSharedTeachingSession();
      const isolatedMockClient = new TeachingHttpClient(TEST_ORIGIN, 10000, {
        username: "isolated_no_disk_user",
        password: "dummy_password_iso",
      });
      await isolatedMockClient.getJson("?get_classes_grouped=1");
      assert.deepEqual(
        listPlaywrightAuthFiles(),
        realAuthFilesBefore,
        "Mocked fetch without MINDX_TEACHING_SESSION_DIR must NEVER write to real playwright-auth/"
      );
    } finally {
      process.env.MINDX_TEACHING_SESSION_DIR = savedSessionDirEnv;
    }

    // Verify Path Allowlist rejection when MINDX_TEACHING_SESSION_DIR escapes workspace & os.tmpdir()
    const outsideDir =
      process.platform === "win32" ? "C:\\Windows\\Temp\\mindx-forbidden-escape" : "/etc/mindx-forbidden-escape";
    process.env.MINDX_TEACHING_SESSION_DIR = outsideDir;
    try {
      assert.throws(
        () => resolveTeachingSessionFilePath(TEST_ORIGIN, userT1),
        /\[Security Exception\]/,
        "Path outside workspace and os.tmpdir() must be blocked by Path Allowlist"
      );
    } finally {
      process.env.MINDX_TEACHING_SESSION_DIR = sessionDir;
    }
    console.log("  -> PASS [P1-T1]");

    // =========================================================================
    // [P1-T2] Capture Rotated Set-Cookie from Subsequent GET/POST & Atomic Disk Update
    // =========================================================================
    console.log("[P1-T2] Testing rotated Set-Cookie capture on GET/POST & atomic disk update...");
    clearSharedTeachingSession();
    const userT2 = "teacher_pack1_t2";
    const expectedFileT2 = resolveTeachingSessionFilePath(TEST_ORIGIN, userT2);
    let t2LoginPosts = 0;
    let t2GetCall = 0;
    const t2ObservedCookies: string[] = [];

    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : input?.url || input);
      const method = String(init?.method || "GET").toUpperCase();
      const sentCookie = new Headers(init?.headers).get("cookie") || "";
      if (url.endsWith("/login.php")) {
        if (method === "GET") {
          return new Response("", { status: 200, headers: { "set-cookie": "PHPSESSID=t2_init; Path=/" } });
        }
        t2LoginPosts++;
        return new Response("", {
          status: 302,
          headers: buildMultiCookieHeaders(
            ["PHPSESSID=t2_v1; Path=/", "login_token=tok_v1; Max-Age=7200; Path=/"],
            { location: "/hocsinh.php" }
          ),
        });
      }
      if (url.includes("?get_rotate=1")) {
        t2GetCall++;
        t2ObservedCookies.push(sentCookie);
        const rotHeaders =
          t2GetCall === 1
            ? buildMultiCookieHeaders(
                ["PHPSESSID=t2_v2_rotated; Path=/", "login_token=tok_v2_rotated; Max-Age=7200; Path=/"],
                { "content-type": "application/json" }
              )
            : new Headers({ "content-type": "application/json" });
        return new Response(JSON.stringify({ step: t2GetCall }), { status: 200, headers: rotHeaders });
      }
      if (url.endsWith("/hocsinh.php") && method === "GET") {
        return new Response(`<script>const csrfToken = "${"c".repeat(64)}";</script>`, { status: 200 });
      }
      if (url.endsWith("/hocsinh.php") && method === "POST") {
        t2ObservedCookies.push(sentCookie);
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: buildMultiCookieHeaders(
            ["login_token=tok_v3_post_rotated; Max-Age=7200; Path=/"],
            { "content-type": "application/json" }
          ),
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const clientT2 = new TeachingHttpClient(TEST_ORIGIN, 10000, {
      username: userT2,
      password: "dummy_password_t2",
    });
    await clientT2.getJson("?get_rotate=1");
    await clientT2.getJson("?get_rotate=1");
    assert.ok(t2ObservedCookies[1].includes("PHPSESSID=t2_v2_rotated"));
    assert.ok(t2ObservedCookies[1].includes("login_token=tok_v2_rotated"));

    await clientT2.postForm(new URLSearchParams({ action: "save_task" }));
    // Clear RAM and verify disk contains tok_v3_post_rotated + t2_v2_rotated with 0 re-login!
    clearSharedTeachingSession();
    const diskT2 = JSON.parse(fs.readFileSync(expectedFileT2, "utf8"));
    assert.ok(diskT2.cookies.some((c: any) => c.name === "login_token" && c.value === "tok_v3_post_rotated"));
    assert.ok(diskT2.cookies.some((c: any) => c.name === "PHPSESSID" && c.value === "t2_v2_rotated"));

    const clientT2Reloaded = new TeachingHttpClient(TEST_ORIGIN, 10000, {
      username: userT2,
      password: "dummy_password_t2",
    });
    await clientT2Reloaded.getJson("?get_rotate=1");
    assert.equal(t2LoginPosts, 1, "Reload after rotated cookie persistence must use 0 extra logins");
    assert.ok(t2ObservedCookies[t2ObservedCookies.length - 1].includes("login_token=tok_v3_post_rotated"));
    console.log("  -> PASS [P1-T2]");

    // =========================================================================
    // [P1-T3] Strict POST /login.php Verification (200 Login HTML & 302 -> login.php)
    // =========================================================================
    console.log("[P1-T3] Testing strict POST /login.php wrong-password rejection (200 HTML & 302 login.php)...");
    for (const failMode of ["200_login_html", "302_login_error", "no_cookies"] as const) {
      clearSharedTeachingSession();
      const userBad = `teacher_bad_${failMode}`;
      const fileBad = resolveTeachingSessionFilePath(TEST_ORIGIN, userBad);
      if (fs.existsSync(fileBad)) fs.unlinkSync(fileBad);

      globalThis.fetch = (async (input: any, init?: RequestInit) => {
        const url = String(typeof input === "string" ? input : input?.url || input);
        const method = String(init?.method || "GET").toUpperCase();
        if (url.endsWith("/login.php") && method === "GET") {
          return new Response(LOGIN_HTML_200, {
            status: 200,
            headers: failMode === "no_cookies" ? {} : { "set-cookie": "PHPSESSID=unauth_sess; Path=/" },
          });
        }
        if (url.endsWith("/login.php") && method === "POST") {
          if (failMode === "200_login_html") {
            return new Response(LOGIN_HTML_200, {
              status: 200,
              headers: {
                "content-type": "text/html",
                "set-cookie": "PHPSESSID=unauth_sess_2; Path=/",
              },
            });
          }
          if (failMode === "302_login_error") {
            return new Response("", {
              status: 302,
              headers: {
                location: "/login.php?error=invalid_credentials",
                "set-cookie": "PHPSESSID=unauth_sess_3; Path=/",
              },
            });
          }
          return new Response("", { status: 302, headers: { location: "/hocsinh.php" } });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      }) as typeof fetch;

      const badClient = new TeachingHttpClient(TEST_ORIGIN, 10000, {
        username: userBad,
        password: "wrong_password_123",
      });
      await assert.rejects(
        () => badClient.ensureLoggedIn(),
        failMode === "no_cookies" ? /Không nhận được phiên đăng nhập/ : /\[Teaching Auth Error\]/,
        `Mode ${failMode} must fail login cleanly`
      );
      assert.equal(badClient.getCookieHeader(), "", `Mode ${failMode} must NOT cache unauthenticated cookies in RAM`);
      assert.equal(fs.existsSync(fileBad), false, `Mode ${failMode} must NOT write unauthenticated cookies to disk`);
    }
    console.log("  -> PASS [P1-T3]");

    // =========================================================================
    // [P1-T4] getJson Detecting HTTP 200 HTML Login Page -> Re-login Once -> Valid JSON
    // =========================================================================
    console.log("[P1-T4] Testing getJson HTTP 200 HTML login detection & single re-login recovery...");
    clearSharedTeachingSession();
    const userT4 = "teacher_pack1_t4";
    let t4LoginPosts = 0;
    let t4GetCalls = 0;
    let t4AlwaysReturnLoginHtml = false;

    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : input?.url || input);
      const method = String(init?.method || "GET").toUpperCase();
      if (url.endsWith("/login.php")) {
        if (method === "POST") t4LoginPosts++;
        return new Response("", {
          status: method === "POST" ? 302 : 200,
          headers: buildMultiCookieHeaders(
            [`PHPSESSID=t4_sess_${t4LoginPosts}; Path=/`, `login_token=t4_tok_${t4LoginPosts}; Max-Age=7200; Path=/`],
            method === "POST" ? { location: "/hocsinh.php" } : {}
          ),
        });
      }
      if (url.includes("?get_classes_grouped=1")) {
        t4GetCalls++;
        if (t4AlwaysReturnLoginHtml || t4GetCalls === 1) {
          // Server returns HTTP 200 with HTML login form + an unauthenticated Set-Cookie that must NOT be persisted!
          return new Response(LOGIN_HTML_200, {
            status: 200,
            headers: {
              "content-type": "text/html",
              "set-cookie": "PHPSESSID=bad_login_html_cookie; Path=/",
            },
          });
        }
        return new Response(JSON.stringify({ classes: ["VT-C4K-GA38"] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const clientT4 = new TeachingHttpClient(TEST_ORIGIN, 10000, {
      username: userT4,
      password: "dummy_password_t4",
    });
    const t4Res = await clientT4.getJson<{ classes: string[] }>("?get_classes_grouped=1");
    assert.deepEqual(t4Res, { classes: ["VT-C4K-GA38"] });
    assert.equal(t4LoginPosts, 2, "getJson 200 login HTML must trigger exactly 1 re-login");
    assert.equal(t4GetCalls, 2);
    assert.equal(
      clientT4.getCookieHeader().includes("bad_login_html_cookie"),
      false,
      "Set-Cookie on login HTML response must NOT pollute session jar"
    );

    // Double login HTML must throw clean [Teaching Auth Error] (never SyntaxError: Unexpected token '<')
    t4AlwaysReturnLoginHtml = true;
    await assert.rejects(
      () => clientT4.getJson("?get_classes_grouped=1"),
      /\[Teaching Auth Error\]/,
      "Repeated 200 login HTML on retry must throw [Teaching Auth Error]"
    );
    console.log("  -> PASS [P1-T4]");

    // =========================================================================
    // [P1-T5] Transient Network Retry for Reads ONLY vs STRICT ZERO Retry on postForm
    // =========================================================================
    console.log("[P1-T5] Testing transient read retry, Stop Bot abort & STRICT zero-retry on postForm...");
    assert.equal(isTransientTeachingNetworkError(new TypeError("fetch failed")), true);
    const errWithCause = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("socket closed"), { code: "ECONNRESET" }),
    });
    assert.equal(isTransientTeachingNetworkError(errWithCause), true);
    assert.equal(
      isTransientTeachingNetworkError(new Error("QUEUE_STOPPED: Tác vụ đã bị dừng khẩn cấp")),
      false
    );
    assert.equal(
      isTransientTeachingNetworkError(new Error("Quá thời gian chờ (30000ms) khi kết nối tới Teaching")),
      false
    );

    clearSharedTeachingSession();
    const userT5 = "teacher_pack1_t5";
    let t5LoginPosts = 0;
    let t5JsonAttempts = 0;
    let t5HtmlAttempts = 0;
    let t5PostAttempts = 0;
    let t5PostFailMode: "econnreset" | "500" | "timeout" = "econnreset";

    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : input?.url || input);
      const method = String(init?.method || "GET").toUpperCase();
      if (url.endsWith("/login.php")) {
        if (method === "POST") t5LoginPosts++;
        return new Response("", {
          status: method === "POST" ? 302 : 200,
          headers: buildMultiCookieHeaders(
            ["PHPSESSID=t5_stable; Path=/", "login_token=t5_stable_tok; Max-Age=7200; Path=/"],
            method === "POST" ? { location: "/hocsinh.php" } : {}
          ),
        });
      }
      if (url.includes("?get_flaky_json=1")) {
        t5JsonAttempts++;
        if (t5JsonAttempts <= 2) {
          throw errWithCause;
        }
        return new Response(JSON.stringify({ ok: true, attempt: t5JsonAttempts }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/index.php")) {
        t5HtmlAttempts++;
        if (t5HtmlAttempts === 1) {
          throw new TypeError("fetch failed");
        }
        return new Response("<html><body>Schedule OK</body></html>", { status: 200 });
      }
      if (url.endsWith("/hocsinh.php") && method === "GET") {
        return new Response(`<script>const csrfToken = "${"d".repeat(64)}";</script>`, { status: 200 });
      }
      if (url.endsWith("/hocsinh.php") && method === "POST") {
        t5PostAttempts++;
        if (t5PostFailMode === "econnreset") {
          throw errWithCause;
        }
        if (t5PostFailMode === "500") {
          return new Response("Internal Server Error", { status: 500 });
        }
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason || new Error("Aborted"));
          });
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const clientT5 = new TeachingHttpClient(TEST_ORIGIN, 50, {
      username: userT5,
      password: "dummy_password_t5",
    });

    // getJson retries 2 transient ECONNRESET failures -> succeeds on 3rd attempt, preserves cookie (1 login total)
    const rJsonFlaky = await clientT5.getJson<{ ok: boolean; attempt: number }>("?get_flaky_json=1");
    assert.equal(rJsonFlaky.ok, true);
    assert.equal(rJsonFlaky.attempt, 3);
    assert.equal(t5LoginPosts, 1, "Transient network error on getJson must NOT wipe session cookie");
    assert.ok(clientT5.getCookieHeader().includes("login_token=t5_stable_tok"));

    // getHtmlPage retries transient fetch failed -> succeeds on 2nd attempt, preserves cookie
    const rHtmlFlaky = await clientT5.getHtmlPage("/index.php");
    assert.ok(rHtmlFlaky.includes("Schedule OK"));
    assert.equal(t5HtmlAttempts, 2);
    assert.equal(t5LoginPosts, 1, "Transient network error on getHtmlPage must NOT wipe session cookie");

    // STRICT WRITE SAFETY: postForm must NEVER retry ECONNRESET, 500, or timeout — and must preserve session!
    t5PostAttempts = 0;
    t5PostFailMode = "econnreset";
    await assert.rejects(
      () => clientT5.postForm(new URLSearchParams({ action: "save_scores" })),
      /fetch failed/
    );
    assert.equal(t5PostAttempts, 1, "CRITICAL: postForm must NEVER retry transient ECONNRESET");
    assert.ok(
      clientT5.getCookieHeader().includes("login_token=t5_stable_tok"),
      "Transient network error on postForm must NOT wipe valid session cookie"
    );

    t5PostAttempts = 0;
    t5PostFailMode = "500";
    await assert.rejects(
      () => clientT5.postForm(new URLSearchParams({ action: "save_scores" })),
      /HTTP 500/
    );
    assert.equal(t5PostAttempts, 1, "CRITICAL: postForm must NEVER retry HTTP 500");
    assert.ok(
      clientT5.getCookieHeader().includes("login_token=t5_stable_tok"),
      "HTTP 500 on postForm must NOT wipe valid session cookie"
    );

    t5PostAttempts = 0;
    t5PostFailMode = "timeout";
    await assert.rejects(
      () => clientT5.postForm(new URLSearchParams({ action: "save_scores" })),
      /Quá thời gian chờ/
    );
    assert.equal(t5PostAttempts, 1, "CRITICAL: postForm must NEVER retry timeout");
    assert.ok(clientT5.getCookieHeader().includes("login_token=t5_stable_tok"));

    // Stop Bot during transient network error must abort immediately with 0 retries
    let stopCheckAttempts = 0;
    globalThis.fetch = (async () => {
      stopCheckAttempts++;
      taskQueue.stopQueue();
      throw errWithCause;
    }) as typeof fetch;
    try {
      await assert.rejects(
        () => clientT5.getJson("?get_flaky_json=1"),
        /fetch failed|QUEUE_STOPPED/
      );
      assert.equal(stopCheckAttempts, 1, "Transient read retry must stop immediately once Stop Bot is active");
    } finally {
      taskQueue.resumeQueue();
    }
    console.log("  -> PASS [P1-T5]");

    // =========================================================================
    // [P1-T6] Non-CSRF HTTP 403 Permission Denial NEVER Wipes Session Cookie
    // =========================================================================
    console.log("[P1-T6] Testing non-CSRF HTTP 403 preserves session cookie while CSRF 403 refreshes once...");
    clearSharedTeachingSession();
    const userT6 = "teacher_pack1_t6";
    const fileT6 = resolveTeachingSessionFilePath(TEST_ORIGIN, userT6);
    let t6LoginPosts = 0;
    let t6PostCsrfCalls = 0;
    let t6PostPermCalls = 0;

    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : input?.url || input);
      const method = String(init?.method || "GET").toUpperCase();
      if (url.endsWith("/login.php")) {
        if (method === "POST") t6LoginPosts++;
        return new Response("", {
          status: method === "POST" ? 302 : 200,
          headers: buildMultiCookieHeaders(
            [`PHPSESSID=t6_sess_${t6LoginPosts}; Path=/`, `login_token=t6_tok_${t6LoginPosts}; Max-Age=7200; Path=/`],
            method === "POST" ? { location: "/hocsinh.php" } : {}
          ),
        });
      }
      if (url.includes("get_admin_homework_summary=1")) {
        return new Response(
          JSON.stringify({ success: false, message: "Không có quyền truy cập trang quản trị" }),
          { status: 403, headers: { "content-type": "application/json" } }
        );
      }
      if (url.endsWith("/admin_only.php")) {
        return new Response("Forbidden", { status: 403 });
      }
      if (url.includes("?get_ok=1")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/hocsinh.php") && method === "GET") {
        return new Response(`<script>const csrfToken = "${"e".repeat(63)}${t6LoginPosts}";</script>`, { status: 200 });
      }
      if (url.endsWith("/hocsinh.php") && method === "POST") {
        const bodyParams = new URLSearchParams(String(init?.body || ""));
        if (bodyParams.get("action") === "admin_forbidden_action") {
          t6PostPermCalls++;
          return new Response(
            JSON.stringify({ success: false, message: "Không có quyền sửa dữ liệu lớp khác" }),
            { status: 403, headers: { "content-type": "application/json" } }
          );
        }
        if (bodyParams.get("action") === "csrf_403_json_action") {
          t6PostCsrfCalls++;
          if (t6PostCsrfCalls === 1) {
            return new Response(
              JSON.stringify({ success: false, message: "Invalid CSRF token" }),
              { status: 403, headers: { "content-type": "application/json" } }
            );
          }
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const clientT6 = new TeachingHttpClient(TEST_ORIGIN, 10000, {
      username: userT6,
      password: "dummy_password_t6",
    });
    await clientT6.getJson("?get_ok=1");
    assert.equal(t6LoginPosts, 1);
    const cookieBefore403 = clientT6.getCookieHeader();
    assert.equal(fs.existsSync(fileT6), true);

    // 403 on getJson -> throws HTTP 403, preserves RAM & disk cookie, 0 re-login
    await assert.rejects(
      () => clientT6.getJson("?get_admin_homework_summary=1"),
      /HTTP 403/
    );
    assert.equal(clientT6.getCookieHeader(), cookieBefore403);
    assert.equal(fs.existsSync(fileT6), true);
    assert.equal(t6LoginPosts, 1);

    // 403 on getHtmlPage -> throws HTTP 403, preserves cookie, 0 re-login
    await assert.rejects(() => clientT6.getHtmlPage("/admin_only.php"), /HTTP 403/);
    assert.equal(clientT6.getCookieHeader(), cookieBefore403);
    assert.equal(t6LoginPosts, 1);

    // Non-CSRF JSON 403 on postForm -> throws HTTP 403 with detail, 0 retries, preserves cookie & 0 re-login!
    await assert.rejects(
      () => clientT6.postForm(new URLSearchParams({ action: "admin_forbidden_action" })),
      /HTTP 403.*Không có quyền sửa dữ liệu lớp khác/
    );
    assert.equal(t6PostPermCalls, 1, "Non-CSRF JSON 403 on postForm must NOT retry");
    assert.equal(clientT6.getCookieHeader(), cookieBefore403, "Non-CSRF JSON 403 must NOT wipe session cookie");
    assert.equal(fs.existsSync(fileT6), true, "Non-CSRF JSON 403 must NOT delete persisted session file");
    assert.equal(t6LoginPosts, 1);

    // CSRF JSON 403 on postForm -> still refreshes session & CSRF and succeeds on retry #1!
    const csrf403Res = await clientT6.postForm<{ success: boolean }>(
      new URLSearchParams({ action: "csrf_403_json_action" })
    );
    assert.equal(csrf403Res.success, true);
    assert.equal(t6PostCsrfCalls, 2);
    assert.equal(t6LoginPosts, 2);
    console.log("  -> PASS [P1-T6]");

    // =========================================================================
    // [P1-T7] Concurrent Expired Sessions: Single-Flight Login & Anti-Stale sessionVersion
    // =========================================================================
    console.log("[P1-T7] Testing concurrent expired-session single-flight login & anti-stale sessionVersion...");
    clearSharedTeachingSession();
    const userT7 = "teacher_pack1_t7";
    const fileT7 = resolveTeachingSessionFilePath(TEST_ORIGIN, userT7);
    let t7LoginPosts = 0;
    let releaseSlowStaleGet!: () => void;
    let slowStaleStarted!: () => void;
    const slowStaleStartedP = new Promise<void>((r) => {
      slowStaleStarted = r;
    });

    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : input?.url || input);
      const method = String(init?.method || "GET").toUpperCase();
      const sentCookie = new Headers(init?.headers).get("cookie") || "";

      if (url.endsWith("/login.php")) {
        if (method === "GET") {
          return new Response("", { status: 200, headers: { "set-cookie": "PHPSESSID=t7_init; Path=/" } });
        }
        t7LoginPosts++;
        await new Promise((r) => setTimeout(r, 25));
        return new Response("", {
          status: 302,
          headers: buildMultiCookieHeaders(
            [
              `PHPSESSID=t7_sess_v${t7LoginPosts}; Path=/`,
              `login_token=t7_tok_v${t7LoginPosts}; Max-Age=7200; Path=/`,
            ],
            { location: "/hocsinh.php" }
          ),
        });
      }

      // First session (v1) is treated as expired by server; v2 succeeds!
      if (url.includes("?get_concurrent=")) {
        if (sentCookie.includes("t7_tok_v1")) {
          if (url.includes("slow=1")) {
            slowStaleStarted();
            await new Promise<void>((r) => {
              releaseSlowStaleGet = r;
            });
          }
          return new Response("", { status: 302, headers: { location: "/login.php?expired=1" } });
        }
        if (sentCookie.includes("t7_tok_v2")) {
          return new Response(JSON.stringify({ ok: true, url }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("", { status: 401 });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const clientT7 = new TeachingHttpClient(TEST_ORIGIN, 10000, {
      username: userT7,
      password: "dummy_password_t7",
    });

    // Warm login -> obtains v1 (t7LoginPosts = 1)
    await clientT7.ensureLoggedIn();
    assert.equal(t7LoginPosts, 1);
    assert.ok(clientT7.getCookieHeader().includes("t7_tok_v1"));

    // Launch 4 concurrent requests on v1 (1 held slow so it arrives AFTER v2 is already established!)
    const pSlow = clientT7.getJson<{ ok: boolean }>("?get_concurrent=1&slow=1");
    await slowStaleStartedP;

    const [rFast1, rFast2, rFast3] = await Promise.all([
      clientT7.getJson<{ ok: boolean }>("?get_concurrent=2"),
      clientT7.getJson<{ ok: boolean }>("?get_concurrent=3"),
      clientT7.getJson<{ ok: boolean }>("?get_concurrent=4"),
    ]);
    assert.equal(rFast1.ok, true);
    assert.equal(rFast2.ok, true);
    assert.equal(rFast3.ok, true);
    assert.equal(t7LoginPosts, 2, "3 concurrent expired requests must share exactly 1 re-login (total 2)");
    assert.ok(clientT7.getCookieHeader().includes("t7_tok_v2"));

    // Now release the stale slow v1 302 response -> MUST NOT wipe v2 in RAM or on disk, MUST NOT trigger login #3!
    releaseSlowStaleGet();
    const rSlow = await pSlow;
    assert.equal(rSlow.ok, true);
    assert.equal(
      t7LoginPosts,
      2,
      "Stale 302 from v1 arriving after v2 rotation must NOT wipe v2 or trigger login #3"
    );
    assert.ok(clientT7.getCookieHeader().includes("t7_tok_v2"));
    assert.equal(fs.existsSync(fileT7), true, "Persisted v2 disk file must remain intact");
    const diskT7 = JSON.parse(fs.readFileSync(fileT7, "utf8"));
    assert.ok(
      diskT7.cookies.some((c: any) => c.name === "login_token" && c.value === "t7_tok_v2"),
      "Persisted disk file must still hold v2 cookie"
    );

    // Explicit stale invalidateSession(oldVersion) must be a no-op on both RAM and disk
    clientT7.invalidateSession(0);
    assert.ok(clientT7.getCookieHeader().includes("t7_tok_v2"));
    assert.equal(fs.existsSync(fileT7), true);
    console.log("  -> PASS [P1-T7]");

    // =========================================================================
    // [P1-T8] Real Local Loopback HTTP Wire Test (Native Undici fetch + Multi-Set-Cookie + Socket Drop)
    // =========================================================================
    console.log("[P1-T8] Testing real 127.0.0.1 HTTP wire (native fetch, multi Set-Cookie, rotation & socket drop)...");
    globalThis.fetch = origFetch;
    clearSharedTeachingSession();

    let wireLoginPosts = 0;
    let wireFlakyGets = 0;
    let wirePostHits = 0;
    let wireRotatedOnce = false;
    const wireSeenCookies: string[] = [];

    const wireServer = http.createServer((req, res) => {
      const reqUrl = req.url || "/";
      const method = (req.method || "GET").toUpperCase();
      const cookieHdr = String(req.headers.cookie || "");

      if (reqUrl === "/login.php" && method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/html",
          "Set-Cookie": ["PHPSESSID=wire_init; Path=/; HttpOnly"],
        });
        res.end(LOGIN_HTML_200);
        return;
      }

      if (reqUrl === "/login.php" && method === "POST") {
        let rawBody = "";
        req.on("data", (chunk) => {
          rawBody += chunk.toString();
        });
        req.on("end", () => {
          wireLoginPosts++;
          const futureExp = new Date(Date.now() + 3600 * 1000).toUTCString();
          res.writeHead(302, {
            Location: "/hocsinh.php",
            "Set-Cookie": [
              `PHPSESSID=wire_auth_${wireLoginPosts}; Path=/; HttpOnly`,
              `login_token=wire_persist_${wireLoginPosts}; Max-Age=7200; Path=/; HttpOnly`,
              `exp_mark=wire_exp_${wireLoginPosts}; Expires=${futureExp}; Path=/`,
            ],
          });
          res.end();
        });
        return;
      }

      if (reqUrl === "/hocsinh.php" && method === "GET") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<script>const csrfToken = "${"f".repeat(64)}";</script>`);
        return;
      }

      if (reqUrl === "/hocsinh.php?get_wire_ok=1" && method === "GET") {
        wireSeenCookies.push(cookieHdr);
        const headers: http.OutgoingHttpHeaders = { "Content-Type": "application/json" };
        if (!wireRotatedOnce) {
          wireRotatedOnce = true;
          headers["Set-Cookie"] = [
            "PHPSESSID=wire_auth_rotated; Path=/; HttpOnly",
            "login_token=wire_persist_rotated; Max-Age=7200; Path=/; HttpOnly",
          ];
        }
        res.writeHead(200, headers);
        res.end(JSON.stringify({ ok: true, wire: true }));
        return;
      }

      if (reqUrl === "/hocsinh.php?get_wire_flaky=1" && method === "GET") {
        wireFlakyGets++;
        if (wireFlakyGets === 1) {
          // Force real TCP socket reset on first GET attempt
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, recoveredAttempt: wireFlakyGets }));
        return;
      }

      if (reqUrl === "/hocsinh.php" && method === "POST") {
        wirePostHits++;
        // Force real TCP socket drop on write -> postForm MUST NOT retry!
        req.socket.destroy();
        return;
      }

      res.writeHead(404);
      res.end("Not found");
    });

    await new Promise<void>((resolve) => wireServer.listen(0, "127.0.0.1", () => resolve()));
    try {
      const wirePort = (wireServer.address() as { port: number }).port;
      const wireOrigin = `http://127.0.0.1:${wirePort}`;
      const wireUser = "wire_teacher_t8";

      const wireClient1 = new TeachingHttpClient(wireOrigin, 5000, {
        username: wireUser,
        password: "wire_dummy_password",
      });
      const w1 = await wireClient1.getJson<{ ok: boolean; wire: boolean }>("?get_wire_ok=1");
      assert.equal(w1.ok, true);
      assert.equal(wireLoginPosts, 1);

      // Simulated restart -> loads rotated persistent cookies from disk with 0 login.php calls!
      clearSharedTeachingSession();
      const wireClient2 = new TeachingHttpClient(wireOrigin, 5000, {
        username: wireUser,
        password: "wire_dummy_password",
      });
      const w2 = await wireClient2.getJson<{ ok: boolean; wire: boolean }>("?get_wire_ok=1");
      assert.equal(w2.ok, true);
      assert.equal(wireLoginPosts, 1, "Real wire restart reload must use 0 login.php calls");
      assert.ok(
        wireSeenCookies[1].includes("login_token=wire_persist_rotated") &&
          wireSeenCookies[1].includes("PHPSESSID=wire_auth_rotated"),
        "Real wire rotated Set-Cookie must persist across restart"
      );

      // Real TCP socket reset on idempotent GET -> auto-retries and succeeds while keeping session!
      const wFlaky = await wireClient2.getJson<{ ok: boolean; recoveredAttempt: number }>(
        "?get_wire_flaky=1"
      );
      assert.equal(wFlaky.ok, true);
      assert.equal(wFlaky.recoveredAttempt, 2);
      assert.equal(wireLoginPosts, 1);

      // Real TCP socket drop on POST write -> MUST fail immediately with ZERO retry and preserve cookie!
      await assert.rejects(
        () => wireClient2.postForm(new URLSearchParams({ action: "save_scores" }))
      );
      assert.equal(wirePostHits, 1, "Real wire socket drop on postForm MUST have ZERO auto-retry");
      assert.ok(wireClient2.getCookieHeader().includes("login_token=wire_persist_rotated"));
    } finally {
      await new Promise<void>((resolve) => wireServer.close(() => resolve()));
    }
    console.log("  -> PASS [P1-T8]");

    // Final real playwright-auth/ integrity assertion
    assert.deepEqual(
      listPlaywrightAuthFiles(),
      realAuthFilesBefore,
      "Real playwright-auth/ directory must remain 100% untouched"
    );

    console.log("\n✅ ALL PACK 1 TEACHING HTTP CLIENT TESTS PASSED (8/8)");
  } finally {
    globalThis.fetch = origFetch;
    clearSharedTeachingSession();
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup error
    }
  }
}

main().catch((err) => {
  console.error("❌ PACK 1 TEACHING TEST FAILED:", err);
  process.exit(1);
});
