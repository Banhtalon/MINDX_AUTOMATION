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
const configDir = path.join(tempRoot, "config");
fs.mkdirSync(sessionDir, { recursive: true });
fs.mkdirSync(configDir, { recursive: true });

process.env.MINDX_DATA_DIR = tempRoot;
process.env.MINDX_CONFIG_DIR = configDir;
process.env.MINDX_DB_PATH = path.join(tempRoot, "isolated.db");
process.env.MINDX_TEACHING_SESSION_DIR = sessionDir;
process.env.ALLOWED_LOCAL_DIRS = tempRoot;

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
    requireTeachingMutationAck,
    requireTeachingArrayPayload,
  } = await import("../src/lib/teaching/teaching-http-client");
  const { LiveTeachingHttpTransport } = await import(
    "../src/lib/playwright/teaching-project-service"
  );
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

    // =========================================================================
    // [P1-T9] P1-01 Double-Write Prevention (Real 127.0.0.1 HTTP via createProject & postForm)
    // =========================================================================
    console.log("[P1-T9] Testing P1-01 zero double-writes (403 HTML/text, 302 missing/non-login Location, success+error=\"\"+CSRF rotated & positive controls)...");
    globalThis.fetch = origFetch;
    clearSharedTeachingSession();

    // Unit assertions for requireTeachingMutationAck & requireTeachingArrayPayload with empty error: ""
    const ackWithEmptyError = requireTeachingMutationAck(
      { success: true, id: 42, message: "Created, CSRF rotated", error: "" },
      "create_project"
    );
    assert.deepEqual(ackWithEmptyError, {
      success: true,
      id: 42,
      message: "Created, CSRF rotated",
    });
    const ackWithRealError = requireTeachingMutationAck(
      { success: false, error: "Permission denied" },
      "save_scores"
    );
    assert.deepEqual(ackWithRealError, {
      success: false,
      message: "Permission denied",
    });
    const arrWithEmptyError = requireTeachingArrayPayload<{ id: number }>(
      { success: true, data: [{ id: 7 }], error: "" },
      "get_scores"
    );
    assert.deepEqual(arrWithEmptyError, [{ id: 7 }]);

    type P101Mode =
      | "403_html"
      | "403_plain_forbidden"
      | "302_missing_location"
      | "302_non_login_location"
      | "200_success_csrf_rotated_empty_error"
      | "403_explicit_csrf_text"
      | "403_explicit_csrf_json"
      | "302_login_location"
      | "403_login_html";

    let p101Mode: P101Mode = "403_html";
    let p101LoginPosts = 0;
    let p101PostCalls = 0;
    let p101CreatedProjects: string[] = [];

    const p101Server = http.createServer((req, res) => {
      const reqUrl = req.url || "/";
      const method = (req.method || "GET").toUpperCase();

      if (reqUrl === "/login.php" && method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/html",
          "Set-Cookie": ["PHPSESSID=p101_init; Path=/"],
        });
        res.end(LOGIN_HTML_200);
        return;
      }

      if (reqUrl === "/login.php" && method === "POST") {
        req.resume();
        req.on("end", () => {
          p101LoginPosts++;
          res.writeHead(302, {
            Location: "/hocsinh.php",
            "Set-Cookie": [
              `PHPSESSID=p101_sess_${p101LoginPosts}; Path=/; HttpOnly`,
              `login_token=p101_tok_${p101LoginPosts}; Max-Age=7200; Path=/; HttpOnly`,
            ],
          });
          res.end();
        });
        return;
      }

      if (reqUrl === "/hocsinh.php" && method === "GET") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<script>const csrfToken = "${"a".repeat(63)}${p101LoginPosts}";</script>`);
        return;
      }

      if (reqUrl === "/hocsinh.php" && method === "POST") {
        let rawBody = "";
        req.on("data", (c) => {
          rawBody += c.toString();
        });
        req.on("end", () => {
          p101PostCalls++;
          const form = new URLSearchParams(rawBody);
          const projName = form.get("project_name") || "Unnamed";

          if (p101Mode === "403_html") {
            res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<html><head><title>403 Forbidden</title><meta name="csrf-token" content="ignored_meta_tok_1234567890"></head><body><h1>403 Forbidden</h1><script>var csrfHint = "Invalid CSRF token";</script><hr><center>nginx</center></body></html>`
            );
            return;
          }

          if (p101Mode === "403_plain_forbidden") {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Forbidden");
            return;
          }

          if (p101Mode === "302_missing_location") {
            p101CreatedProjects.push(projName);
            res.writeHead(302, { "Content-Type": "text/plain" });
            res.end("");
            return;
          }

          if (p101Mode === "302_non_login_location") {
            p101CreatedProjects.push(projName);
            res.writeHead(302, { Location: "/hocsinh.php?saved=1" });
            res.end("");
            return;
          }

          if (p101Mode === "200_success_csrf_rotated_empty_error") {
            p101CreatedProjects.push(projName);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                success: true,
                id: p101CreatedProjects.length,
                message: "Created, CSRF rotated",
                error: "",
              })
            );
            return;
          }

          // Positive controls: fail attempt #1 with explicit CSRF/auth rejection, succeed attempt #2
          if (p101PostCalls === 1) {
            if (p101Mode === "403_explicit_csrf_text") {
              res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
              res.end("Invalid CSRF token");
              return;
            }
            if (p101Mode === "403_explicit_csrf_json") {
              res.writeHead(403, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ success: false, message: "CSRF token expired" }));
              return;
            }
            if (p101Mode === "302_login_location") {
              res.writeHead(302, { Location: "/login.php?expired=1" });
              res.end("");
              return;
            }
            if (p101Mode === "403_login_html") {
              res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" });
              res.end(LOGIN_HTML_200);
              return;
            }
          }

          p101CreatedProjects.push(projName);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              success: true,
              id: p101CreatedProjects.length,
              message: "Created after single valid retry",
            })
          );
        });
        return;
      }

      res.writeHead(404);
      res.end("Not Found");
    });

    await new Promise<void>((resolve) => p101Server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const p101Port = (p101Server.address() as { port: number }).port;
      const p101Origin = `http://127.0.0.1:${p101Port}`;
      const baseProjectPayload = {
        classCode: "VT-C4K-P101",
        projectName: "SPCK Audit Project",
        startDate: "2026-12-01",
        endDate: "2026-12-30",
        description: "Audit regression test",
      };

      const runNoRetryScenario = async (
        mode: P101Mode,
        expectedErrRe: RegExp,
        expectedCreatedCount: number
      ) => {
        clearSharedTeachingSession();
        p101Mode = mode;
        p101LoginPosts = 0;
        p101PostCalls = 0;
        p101CreatedProjects = [];
        const user = `p101_user_${mode}`;
        const sessFile = resolveTeachingSessionFilePath(p101Origin, user);
        if (fs.existsSync(sessFile)) fs.unlinkSync(sessFile);

        const transport = new LiveTeachingHttpTransport(p101Origin, 5000, {
          username: user,
          password: "p101_dummy_password",
        });
        const inspectClient = new TeachingHttpClient(p101Origin, 5000, {
          username: user,
          password: "p101_dummy_password",
        });
        await inspectClient.ensureLoggedIn();
        const cookieBefore = inspectClient.getCookieHeader();
        assert.equal(p101LoginPosts, 1);
        assert.equal(fs.existsSync(sessFile), true);

        await assert.rejects(
          () => transport.createProject(baseProjectPayload),
          expectedErrRe,
          `Mode ${mode} must reject with expected error`
        );
        assert.equal(p101PostCalls, 1, `Mode ${mode} MUST send exact 1 POST (0 retry)`);
        assert.equal(p101LoginPosts, 1, `Mode ${mode} MUST NOT re-login or wipe session`);
        assert.equal(
          p101CreatedProjects.length,
          expectedCreatedCount,
          `Mode ${mode} MUST create exact ${expectedCreatedCount} project (0 duplicates)`
        );
        assert.equal(
          inspectClient.getCookieHeader(),
          cookieBefore,
          `Mode ${mode} MUST preserve RAM session cookie`
        );
        assert.equal(
          fs.existsSync(sessFile),
          true,
          `Mode ${mode} MUST preserve persisted disk session file`
        );
      };

      // Cases A, B, C1, C2
      await runNoRetryScenario("403_html", /HTTP 403/, 0);
      await runNoRetryScenario("403_plain_forbidden", /HTTP 403/, 0);
      await runNoRetryScenario("302_missing_location", /\[Teaching Protocol Error\]/, 1);
      await runNoRetryScenario("302_non_login_location", /\[Teaching Protocol Error\]/, 1);

      // Case D: JSON { success: true, id: 1, message: "Created, CSRF rotated", error: "" }
      clearSharedTeachingSession();
      p101Mode = "200_success_csrf_rotated_empty_error";
      p101LoginPosts = 0;
      p101PostCalls = 0;
      p101CreatedProjects = [];
      const userCaseD = "p101_user_case_d";
      const transportCaseD = new LiveTeachingHttpTransport(p101Origin, 5000, {
        username: userCaseD,
        password: "p101_dummy_password",
      });
      const resCaseD = await transportCaseD.createProject(baseProjectPayload);
      assert.equal(resCaseD.success, true);
      assert.equal(resCaseD.id, 1);
      assert.equal(resCaseD.message, "Created, CSRF rotated");
      assert.equal(p101PostCalls, 1, "Case D must send exact 1 POST (0 retry)");
      assert.equal(p101LoginPosts, 1, "Case D must NOT wipe session or re-login");
      assert.equal(p101CreatedProjects.length, 1, "Case D must create exact 1 project (0 duplicates)");

      // Positive controls: explicit CSRF 403 (text & JSON), 302 -> /login.php, and 403 login HTML refresh & retry once cleanly
      for (const posMode of [
        "403_explicit_csrf_text",
        "403_explicit_csrf_json",
        "302_login_location",
        "403_login_html",
      ] as const) {
        clearSharedTeachingSession();
        p101Mode = posMode;
        p101LoginPosts = 0;
        p101PostCalls = 0;
        p101CreatedProjects = [];
        const transportPos = new LiveTeachingHttpTransport(p101Origin, 5000, {
          username: `p101_pos_${posMode}`,
          password: "p101_dummy_password",
        });
        const posRes = await transportPos.createProject(baseProjectPayload);
        assert.equal(posRes.success, true, `Positive control ${posMode} must succeed on retry #1`);
        assert.equal(p101PostCalls, 2, `Positive control ${posMode} must perform exact 1 retry (2 POSTs)`);
        assert.equal(p101LoginPosts, 2, `Positive control ${posMode} must refresh session once`);
        assert.equal(p101CreatedProjects.length, 1, `Positive control ${posMode} must create exact 1 project`);
      }
    } finally {
      p101Server.closeAllConnections?.();
      await new Promise<void>((resolve) => p101Server.close(() => resolve()));
    }
    console.log("  -> PASS [P1-T9]");

    // =========================================================================
    // [P1-T10] P2-01 Out-of-Order Response Set-Cookie Protection (Real 127.0.0.1 HTTP & Mock)
    // =========================================================================
    console.log("[P1-T10] Testing P2-01 out-of-order response Set-Cookie protection & sequential rotation...");
    globalThis.fetch = origFetch;
    clearSharedTeachingSession();

    let releaseOooReq1!: () => void;
    let oooReq1Entered!: () => void;
    const oooReq1EnteredP = new Promise<void>((r) => {
      oooReq1Entered = r;
    });
    const fixedSameSecondDate = new Date(Date.UTC(2026, 11, 18, 8, 0, 10)).toUTCString();

    const p201Server = http.createServer((req, res) => {
      const reqUrl = req.url || "/";
      const method = (req.method || "GET").toUpperCase();

      if (reqUrl === "/login.php" && method === "GET") {
        res.writeHead(200, { "Set-Cookie": ["PHPSESSID=p201_init; Path=/"] });
        res.end("");
        return;
      }
      if (reqUrl === "/login.php" && method === "POST") {
        req.resume();
        req.on("end", () => {
          res.writeHead(302, {
            Location: "/hocsinh.php",
            "Set-Cookie": [
              "PHPSESSID=p201_sess_v1; Path=/",
              "login_token=v1; Max-Age=7200; Path=/",
            ],
          });
          res.end();
        });
        return;
      }
      if (reqUrl === "/hocsinh.php?get_ooo=1" && method === "GET") {
        // Req 1 started first, receives v2, delayed until Req 2 (v3) finishes first!
        oooReq1Entered();
        void new Promise<void>((r) => {
          releaseOooReq1 = r;
        }).then(() => {
          res.writeHead(200, {
            "Content-Type": "application/json",
            Date: fixedSameSecondDate,
            "Set-Cookie": ["login_token=v2; Max-Age=7200; Path=/"],
          });
          res.end(JSON.stringify({ req: 1, cookie: "v2" }));
        });
        return;
      }
      if (reqUrl === "/hocsinh.php?get_ooo=2" && method === "GET") {
        // Req 2 started second, arrives first with v3!
        res.writeHead(200, {
          "Content-Type": "application/json",
          Date: fixedSameSecondDate,
          "Set-Cookie": ["login_token=v3; Max-Age=7200; Path=/"],
        });
        res.end(JSON.stringify({ req: 2, cookie: "v3" }));
        return;
      }
      if (reqUrl === "/hocsinh.php?get_seq=v2" && method === "GET") {
        res.writeHead(200, {
          "Content-Type": "application/json",
          Date: new Date(Date.UTC(2026, 11, 18, 8, 0, 20)).toUTCString(),
          "Set-Cookie": ["login_token=seq_v2; Max-Age=7200; Path=/"],
        });
        res.end(JSON.stringify({ seq: "v2" }));
        return;
      }
      if (reqUrl === "/hocsinh.php?get_seq=v3" && method === "GET") {
        res.writeHead(200, {
          "Content-Type": "application/json",
          Date: new Date(Date.UTC(2026, 11, 18, 8, 0, 21)).toUTCString(),
          "Set-Cookie": ["login_token=seq_v3; Max-Age=7200; Path=/"],
        });
        res.end(JSON.stringify({ seq: "v3" }));
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });

    await new Promise<void>((resolve) => p201Server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const p201Port = (p201Server.address() as { port: number }).port;
      const p201Origin = `http://127.0.0.1:${p201Port}`;
      const p201User = "p201_ooo_wire_user";
      const p201File = resolveTeachingSessionFilePath(p201Origin, p201User);
      if (fs.existsSync(p201File)) fs.unlinkSync(p201File);

      const clientOoo = new TeachingHttpClient(p201Origin, 5000, {
        username: p201User,
        password: "p201_dummy_password",
      });
      await clientOoo.ensureLoggedIn();
      assert.ok(clientOoo.getCookieHeader().includes("login_token=v1"));

      // Dispatch Req 1 first, wait until server receives it, then dispatch Req 2 and let Req 2 finish first
      const pReq1 = clientOoo.getJson<{ req: number }>("?get_ooo=1");
      await oooReq1EnteredP;
      const rReq2 = await clientOoo.getJson<{ req: number }>("?get_ooo=2");
      assert.equal(rReq2.req, 2);
      assert.ok(
        clientOoo.getCookieHeader().includes("login_token=v3"),
        "Req 2 arriving first must save v3"
      );

      // Now release Req 1 (older reqSeq, same Date second, Set-Cookie: v2) -> MUST NOT overwrite v3!
      releaseOooReq1();
      const rReq1 = await pReq1;
      assert.equal(rReq1.req, 1);
      assert.ok(
        clientOoo.getCookieHeader().includes("login_token=v3"),
        "Out-of-order Req 1 (v2) MUST NOT overwrite newer v3 in RAM"
      );
      assert.equal(
        clientOoo.getCookieHeader().includes("login_token=v2"),
        false,
        "Stale v2 must NOT appear in RAM cookie header"
      );
      const diskOoo = JSON.parse(fs.readFileSync(p201File, "utf8"));
      assert.ok(
        diskOoo.cookies.some((c: any) => c.name === "login_token" && c.value === "v3"),
        "Out-of-order Req 1 (v2) MUST NOT overwrite newer v3 on disk"
      );

      // Normal sequential rotation v1 -> seq_v2 -> seq_v3 must still persist seq_v3 in RAM & disk!
      await clientOoo.getJson("?get_seq=v2");
      assert.ok(clientOoo.getCookieHeader().includes("login_token=seq_v2"));
      await clientOoo.getJson("?get_seq=v3");
      assert.ok(clientOoo.getCookieHeader().includes("login_token=seq_v3"));
      const diskSeq = JSON.parse(fs.readFileSync(p201File, "utf8"));
      assert.ok(
        diskSeq.cookies.some((c: any) => c.name === "login_token" && c.value === "seq_v3"),
        "Sequential rotation v1 -> seq_v2 -> seq_v3 must persist seq_v3 on disk"
      );
    } finally {
      p201Server.closeAllConnections?.();
      await new Promise<void>((resolve) => p201Server.close(() => resolve()));
    }

    // Also test out-of-order without Date header AND strictly older/newer HTTP Date header under mock fetch
    clearSharedTeachingSession();
    const p201MockUser = "p201_ooo_mock_user";
    const p201MockFile = resolveTeachingSessionFilePath(TEST_ORIGIN, p201MockUser);
    if (fs.existsSync(p201MockFile)) fs.unlinkSync(p201MockFile);
    let releaseMockOoo1!: () => void;
    let mockOoo1Started!: () => void;
    const mockOoo1StartedP = new Promise<void>((r) => {
      mockOoo1Started = r;
    });
    const tBase = Date.UTC(2026, 11, 18, 9, 0, 10);

    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : input?.url || input);
      const method = String(init?.method || "GET").toUpperCase();
      if (url.endsWith("/login.php")) {
        return new Response("", {
          status: method === "POST" ? 302 : 200,
          headers: buildMultiCookieHeaders(
            ["PHPSESSID=mock_p201; Path=/", "login_token=m_v1; Max-Age=7200; Path=/"],
            method === "POST" ? { location: "/hocsinh.php" } : {}
          ),
        });
      }
      if (url.includes("?nodate=1")) {
        mockOoo1Started();
        await new Promise<void>((r) => {
          releaseMockOoo1 = r;
        });
        return new Response(JSON.stringify({ id: 1 }), {
          status: 200,
          headers: buildMultiCookieHeaders(["login_token=m_v2_stale; Max-Age=7200; Path=/"]),
        });
      }
      if (url.includes("?nodate=2")) {
        return new Response(JSON.stringify({ id: 2 }), {
          status: 200,
          headers: buildMultiCookieHeaders(["login_token=m_v3_fresh; Max-Age=7200; Path=/"]),
        });
      }
      if (url.includes("?date_set=t10")) {
        return new Response(JSON.stringify({ d: 10 }), {
          status: 200,
          headers: buildMultiCookieHeaders(
            ["login_token=m_date_t10; Max-Age=7200; Path=/"],
            { date: new Date(tBase).toUTCString() }
          ),
        });
      }
      if (url.includes("?date_set=t05")) {
        return new Response(JSON.stringify({ d: 5 }), {
          status: 200,
          headers: buildMultiCookieHeaders(
            ["login_token=m_date_t05_old; Max-Age=7200; Path=/"],
            { date: new Date(tBase - 5000).toUTCString() }
          ),
        });
      }
      if (url.includes("?date_set=t15")) {
        return new Response(JSON.stringify({ d: 15 }), {
          status: 200,
          headers: buildMultiCookieHeaders(
            ["login_token=m_date_t15_new; Max-Age=7200; Path=/"],
            { date: new Date(tBase + 5000).toUTCString() }
          ),
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const mockOooClient = new TeachingHttpClient(TEST_ORIGIN, 5000, {
      username: p201MockUser,
      password: "p201_dummy_password",
    });
    await mockOooClient.ensureLoggedIn();
    const pM1 = mockOooClient.getJson("?nodate=1");
    await mockOoo1StartedP;
    await mockOooClient.getJson("?nodate=2");
    assert.ok(mockOooClient.getCookieHeader().includes("login_token=m_v3_fresh"));
    releaseMockOoo1();
    await pM1;
    assert.ok(
      mockOooClient.getCookieHeader().includes("login_token=m_v3_fresh"),
      "No-Date out-of-order Req 1 MUST NOT overwrite m_v3_fresh in RAM"
    );
    const diskMockOoo = JSON.parse(fs.readFileSync(p201MockFile, "utf8"));
    assert.ok(
      diskMockOoo.cookies.some((c: any) => c.name === "login_token" && c.value === "m_v3_fresh"),
      "No-Date out-of-order Req 1 MUST NOT overwrite m_v3_fresh on disk"
    );

    // Date ordering: set t10 -> reject strictly older t05 even with higher reqSeq -> accept strictly newer t15
    await mockOooClient.getJson("?date_set=t10");
    assert.ok(mockOooClient.getCookieHeader().includes("login_token=m_date_t10"));
    await mockOooClient.getJson("?date_set=t05");
    assert.ok(
      mockOooClient.getCookieHeader().includes("login_token=m_date_t10"),
      "Strictly older HTTP Date response must be ignored"
    );
    await mockOooClient.getJson("?date_set=t15");
    assert.ok(
      mockOooClient.getCookieHeader().includes("login_token=m_date_t15_new"),
      "Strictly newer HTTP Date response must update cookie"
    );
    console.log("  -> PASS [P1-T10]");

    // =========================================================================
    // [P1-T11] P2-02 ensureLoggedIn Rejects Failed 200 JSON / Text / 302 Auth Login & Never Persists PHPSESSID=anon
    // =========================================================================
    console.log("[P1-T11] Testing P2-02 ensureLoggedIn rejects failed 200 JSON/text & 302 /signin without persisting PHPSESSID=anon...");
    globalThis.fetch = origFetch;
    clearSharedTeachingSession();

    type P202Mode =
      | "200_json_false_no_cookie"
      | "200_json_false_with_cookie"
      | "200_plain_text_no_cookie"
      | "302_signin_redirect"
      | "200_json_success_true";

    let p202Mode: P202Mode = "200_json_false_no_cookie";

    const p202Server = http.createServer((req, res) => {
      const reqUrl = req.url || "/";
      const method = (req.method || "GET").toUpperCase();

      if (reqUrl === "/login.php" && method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/html",
          "Set-Cookie": ["PHPSESSID=anon; Path=/; HttpOnly"],
        });
        res.end(LOGIN_HTML_200);
        return;
      }

      if (reqUrl === "/login.php" && method === "POST") {
        req.resume();
        req.on("end", () => {
          if (p202Mode === "200_json_false_no_cookie") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: false, message: "Invalid credentials" }));
            return;
          }
          if (p202Mode === "200_json_false_with_cookie") {
            res.writeHead(200, {
              "Content-Type": "application/json",
              "Set-Cookie": ["PHPSESSID=anon_reissued; Path=/"],
            });
            res.end(JSON.stringify({ success: false, message: "Wrong password" }));
            return;
          }
          if (p202Mode === "200_plain_text_no_cookie") {
            res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Invalid credentials");
            return;
          }
          if (p202Mode === "302_signin_redirect") {
            res.writeHead(302, {
              Location: "/signin?err=invalid",
              "Set-Cookie": ["PHPSESSID=anon_redirect; Path=/"],
            });
            res.end("");
            return;
          }
          if (p202Mode === "200_json_success_true") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: true, error: "" }));
            return;
          }
          res.writeHead(500);
          res.end("Unexpected mode");
        });
        return;
      }

      res.writeHead(404);
      res.end("Not Found");
    });

    await new Promise<void>((resolve) => p202Server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const p202Port = (p202Server.address() as { port: number }).port;
      const p202Origin = `http://127.0.0.1:${p202Port}`;

      for (const failMode of [
        "200_json_false_no_cookie",
        "200_json_false_with_cookie",
        "200_plain_text_no_cookie",
        "302_signin_redirect",
      ] as const) {
        clearSharedTeachingSession();
        p202Mode = failMode;
        const user = `p202_fail_${failMode}`;
        const sessFile = resolveTeachingSessionFilePath(p202Origin, user);
        if (fs.existsSync(sessFile)) fs.unlinkSync(sessFile);

        const client = new TeachingHttpClient(p202Origin, 5000, {
          username: user,
          password: "wrong_password",
        });
        await assert.rejects(
          () => client.ensureLoggedIn(),
          /\[Teaching Auth Error\]/,
          `P2-02 mode ${failMode} must throw [Teaching Auth Error]`
        );
        assert.equal(
          client.getCookieHeader(),
          "",
          `P2-02 mode ${failMode} must keep RAM cookie empty (never persist PHPSESSID=anon)`
        );
        assert.equal(
          fs.existsSync(sessFile),
          false,
          `P2-02 mode ${failMode} must NOT create disk session file`
        );
      }

      // Positive control: 200 JSON { success: true, error: "" } reuses GET PHPSESSID cleanly
      clearSharedTeachingSession();
      p202Mode = "200_json_success_true";
      const okUser = "p202_ok_json_login";
      const okFile = resolveTeachingSessionFilePath(p202Origin, okUser);
      if (fs.existsSync(okFile)) fs.unlinkSync(okFile);
      const okClient = new TeachingHttpClient(p202Origin, 5000, {
        username: okUser,
        password: "valid_password",
      });
      await okClient.ensureLoggedIn();
      assert.ok(okClient.getCookieHeader().includes("PHPSESSID=anon"));
      assert.equal(fs.existsSync(okFile), true);
    } finally {
      p202Server.closeAllConnections?.();
      await new Promise<void>((resolve) => p202Server.close(() => resolve()));
    }
    console.log("  -> PASS [P1-T11]");

    // =========================================================================
    // [P1-T12] P1-03 Close Remaining 3 Edge-Case Double-Writes (Real 127.0.0.1 HTTP via createProject)
    // =========================================================================
    console.log("[P1-T12] Testing P1-03 zero double-writes (/auth/complete, cross-origin /login.php, committed record ID in JSON & positive controls)...");
    globalThis.fetch = origFetch;
    clearSharedTeachingSession();

    type P103Mode =
      | "302_auth_complete"
      | "302_auth_callback"
      | "302_auth_status"
      | "302_cross_origin_https_login"
      | "302_cross_origin_proto_rel_login"
      | "200_json_false_id_77_csrf"
      | "200_json_false_nested_project_id_csrf"
      | "200_json_false_created_true_csrf"
      | "403_json_false_id_91_csrf"
      | "pos_302_login_php"
      | "pos_302_auth_login"
      | "pos_302_same_origin_abs_login"
      | "pos_200_json_id_zero_csrf";

    let p103Mode: P103Mode = "302_auth_complete";
    let p103LoginPosts = 0;
    let p103PostCalls = 0;
    let p103CreatedProjects: string[] = [];
    let p103OriginRef = "";

    const p103Server = http.createServer((req, res) => {
      const reqUrl = req.url || "/";
      const method = (req.method || "GET").toUpperCase();

      if (reqUrl === "/login.php" && method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/html",
          "Set-Cookie": ["PHPSESSID=p103_init; Path=/"],
        });
        res.end(LOGIN_HTML_200);
        return;
      }
      if (reqUrl === "/login.php" && method === "POST") {
        req.resume();
        req.on("end", () => {
          p103LoginPosts++;
          res.writeHead(302, {
            Location: "/hocsinh.php",
            "Set-Cookie": [
              `PHPSESSID=p103_sess_${p103LoginPosts}; Path=/; HttpOnly`,
              `login_token=p103_tok_${p103LoginPosts}; Max-Age=7200; Path=/; HttpOnly`,
            ],
          });
          res.end();
        });
        return;
      }
      if (reqUrl === "/hocsinh.php" && method === "GET") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<script>const csrfToken = "${"b".repeat(63)}${p103LoginPosts}";</script>`);
        return;
      }
      if (reqUrl === "/hocsinh.php" && method === "POST") {
        let rawBody = "";
        req.on("data", (chunk) => {
          rawBody += chunk.toString();
        });
        req.on("end", () => {
          p103PostCalls++;
          const form = new URLSearchParams(rawBody);
          const projName = form.get("project_name") || "Unnamed";

          if (p103Mode === "302_auth_complete") {
            p103CreatedProjects.push(projName);
            res.writeHead(302, { Location: "/auth/complete" });
            res.end("");
            return;
          }
          if (p103Mode === "302_auth_callback") {
            p103CreatedProjects.push(projName);
            res.writeHead(302, { Location: "/auth/callback?step=done" });
            res.end("");
            return;
          }
          if (p103Mode === "302_auth_status") {
            p103CreatedProjects.push(projName);
            res.writeHead(302, { Location: "/auth/status" });
            res.end("");
            return;
          }
          if (p103Mode === "302_cross_origin_https_login") {
            p103CreatedProjects.push(projName);
            res.writeHead(302, { Location: "https://evil.example/login.php" });
            res.end("");
            return;
          }
          if (p103Mode === "302_cross_origin_proto_rel_login") {
            p103CreatedProjects.push(projName);
            res.writeHead(302, { Location: "//evil.example/login.php" });
            res.end("");
            return;
          }
          if (p103Mode === "200_json_false_id_77_csrf") {
            p103CreatedProjects.push(projName);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                success: false,
                id: 77,
                message: "CSRF refresh failed",
              })
            );
            return;
          }
          if (p103Mode === "200_json_false_nested_project_id_csrf") {
            p103CreatedProjects.push(projName);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                success: false,
                data: { project_id: "88" },
                message: "Invalid CSRF token",
              })
            );
            return;
          }
          if (p103Mode === "200_json_false_created_true_csrf") {
            p103CreatedProjects.push(projName);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                success: false,
                created: true,
                message: "CSRF token expired",
              })
            );
            return;
          }
          if (p103Mode === "403_json_false_id_91_csrf") {
            p103CreatedProjects.push(projName);
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                success: false,
                id: 91,
                message: "CSRF refresh failed",
              })
            );
            return;
          }

          // Positive controls: pre-execution failure on POST #1 -> succeed on POST #2
          if (p103PostCalls === 1) {
            if (p103Mode === "pos_302_login_php") {
              res.writeHead(302, { Location: "/login.php?expired=1" });
              res.end("");
              return;
            }
            if (p103Mode === "pos_302_auth_login") {
              res.writeHead(302, { Location: "/auth/login" });
              res.end("");
              return;
            }
            if (p103Mode === "pos_302_same_origin_abs_login") {
              res.writeHead(302, { Location: `${p103OriginRef}/login.php` });
              res.end("");
              return;
            }
            if (p103Mode === "pos_200_json_id_zero_csrf") {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  success: false,
                  id: 0,
                  message: "Invalid CSRF token",
                })
              );
              return;
            }
          }

          p103CreatedProjects.push(projName);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              success: true,
              id: p103CreatedProjects.length,
              message: "Created after single valid retry",
            })
          );
        });
        return;
      }

      res.writeHead(404);
      res.end("Not Found");
    });

    await new Promise<void>((resolve) => p103Server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const p103Port = (p103Server.address() as { port: number }).port;
      const p103Origin = `http://127.0.0.1:${p103Port}`;
      p103OriginRef = p103Origin;
      const p103Payload = {
        classCode: "VT-C4K-P103",
        projectName: "SPCK P1-03 Edge Case",
        startDate: "2026-12-01",
        endDate: "2026-12-30",
        description: "P1-03 edge-case double-write audit test",
      };

      // Reject-with-0-retry redirect & 403 committed-ID cases
      const p103RejectModes: Array<{ mode: P103Mode; errRe: RegExp }> = [
        { mode: "302_auth_complete", errRe: /\[Teaching Protocol Error\]/ },
        { mode: "302_auth_callback", errRe: /\[Teaching Protocol Error\]/ },
        { mode: "302_auth_status", errRe: /\[Teaching Protocol Error\]/ },
        { mode: "302_cross_origin_https_login", errRe: /\[Teaching Protocol Error\]/ },
        { mode: "302_cross_origin_proto_rel_login", errRe: /\[Teaching Protocol Error\]/ },
        { mode: "403_json_false_id_91_csrf", errRe: /HTTP 403.*CSRF refresh failed/ },
      ];
      for (const { mode, errRe } of p103RejectModes) {
        clearSharedTeachingSession();
        p103Mode = mode;
        p103LoginPosts = 0;
        p103PostCalls = 0;
        p103CreatedProjects = [];
        const user = `p103_rej_${mode}`;
        const sessFile = resolveTeachingSessionFilePath(p103Origin, user);
        if (fs.existsSync(sessFile)) fs.unlinkSync(sessFile);

        const transport = new LiveTeachingHttpTransport(p103Origin, 5000, {
          username: user,
          password: "p103_dummy_password",
        });
        const inspectClient = new TeachingHttpClient(p103Origin, 5000, {
          username: user,
          password: "p103_dummy_password",
        });
        await inspectClient.ensureLoggedIn();
        const cookieBefore = inspectClient.getCookieHeader();

        await assert.rejects(
          () => transport.createProject(p103Payload),
          errRe,
          `P1-03 mode ${mode} must throw expected error`
        );
        assert.equal(p103PostCalls, 1, `P1-03 mode ${mode} MUST send exact 1 POST (0 retry)`);
        assert.equal(p103CreatedProjects.length, 1, `P1-03 mode ${mode} MUST create exact 1 project (0 duplicates)`);
        assert.equal(p103LoginPosts, 1, `P1-03 mode ${mode} MUST NOT re-login`);
        assert.equal(inspectClient.getCookieHeader(), cookieBefore, `P1-03 mode ${mode} MUST preserve RAM cookie`);
        assert.equal(fs.existsSync(sessFile), true, `P1-03 mode ${mode} MUST preserve disk session`);
      }

      // Return-directly-with-0-retry HTTP 200 committed-record JSON cases
      for (const mode of [
        "200_json_false_id_77_csrf",
        "200_json_false_nested_project_id_csrf",
        "200_json_false_created_true_csrf",
      ] as const) {
        clearSharedTeachingSession();
        p103Mode = mode;
        p103LoginPosts = 0;
        p103PostCalls = 0;
        p103CreatedProjects = [];
        const user = `p103_ret_${mode}`;
        const transport = new LiveTeachingHttpTransport(p103Origin, 5000, {
          username: user,
          password: "p103_dummy_password",
        });
        const res = await transport.createProject(p103Payload);
        assert.equal(res.success, false, `P1-03 mode ${mode} must return server payload directly`);
        if (mode === "200_json_false_id_77_csrf") {
          assert.equal(res.id, 77);
        }
        assert.equal(p103PostCalls, 1, `P1-03 mode ${mode} MUST send exact 1 POST (0 retry)`);
        assert.equal(p103CreatedProjects.length, 1, `P1-03 mode ${mode} MUST create exact 1 project (0 duplicates)`);
        assert.equal(p103LoginPosts, 1, `P1-03 mode ${mode} MUST NOT wipe session or re-login`);
      }

      // Positive controls: genuine same-origin login redirects & non-committed id:0 CSRF payload still retry once
      for (const mode of [
        "pos_302_login_php",
        "pos_302_auth_login",
        "pos_302_same_origin_abs_login",
        "pos_200_json_id_zero_csrf",
      ] as const) {
        clearSharedTeachingSession();
        p103Mode = mode;
        p103LoginPosts = 0;
        p103PostCalls = 0;
        p103CreatedProjects = [];
        const transport = new LiveTeachingHttpTransport(p103Origin, 5000, {
          username: `p103_pos_${mode}`,
          password: "p103_dummy_password",
        });
        const res = await transport.createProject(p103Payload);
        assert.equal(res.success, true, `P1-03 positive control ${mode} must succeed on retry #1`);
        assert.equal(p103PostCalls, 2, `P1-03 positive control ${mode} must send exact 2 POSTs`);
        assert.equal(p103LoginPosts, 2, `P1-03 positive control ${mode} must refresh session once`);
        assert.equal(p103CreatedProjects.length, 1, `P1-03 positive control ${mode} must create exact 1 project`);
      }
    } finally {
      p103Server.closeAllConnections?.();
      await new Promise<void>((resolve) => p103Server.close(() => resolve()));
    }
    console.log("  -> PASS [P1-T12]");

    // =========================================================================
    // [P1-T13] P2-06 Stale 401 MUST NOT Wipe Rotated Cookie Across ALL 4 Methods (Real 127.0.0.1 HTTP)
    // =========================================================================
    console.log("[P1-T13] Testing P2-06 stale 401 preserves rotated v3 cookie with 0 re-login across getJson, getHtmlPage, ensureCsrfToken & postForm...");
    globalThis.fetch = origFetch;
    clearSharedTeachingSession();

    const p206CsrfV1 = "1".repeat(64);
    const p206CsrfV3 = "3".repeat(64);
    let p206LoginPosts = 0;
    let p206HoldNext401 = false;
    let p206Entered401: (() => void) | null = null;
    let p206Release401: (() => void) | null = null;
    let p206CsrfSeenCookies: string[] = [];
    let p206PostSeenCookies: string[] = [];
    let p206PostSeenCsrfs: Array<string | null> = [];

    const p206Server = http.createServer((req, res) => {
      const reqUrl = req.url || "/";
      const method = (req.method || "GET").toUpperCase();
      const cookieHdr = String(req.headers.cookie || "");

      if (reqUrl === "/login.php" && method === "GET") {
        res.writeHead(200, { "Set-Cookie": ["PHPSESSID=p206_init; Path=/"] });
        res.end("");
        return;
      }
      if (reqUrl === "/login.php" && method === "POST") {
        req.resume();
        req.on("end", () => {
          p206LoginPosts++;
          res.writeHead(302, {
            Location: "/hocsinh.php",
            "Set-Cookie": [
              `PHPSESSID=p206_sess_v${p206LoginPosts}; Path=/; HttpOnly`,
              `login_token=v${p206LoginPosts}; Max-Age=7200; Path=/; HttpOnly`,
            ],
          });
          res.end();
        });
        return;
      }

      // Concurrent rotator endpoint: always returns 200 + Set-Cookie: login_token=v3
      if (reqUrl === "/hocsinh.php?rotate_v3=1" && method === "GET") {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": ["login_token=v3; Max-Age=7200; Path=/; HttpOnly"],
        });
        res.end(JSON.stringify({ rotated: "v3" }));
        return;
      }

      // Helper to delay stale v1 request and respond 401
      const respondHeld401 = () => {
        p206HoldNext401 = false;
        const notify = p206Entered401;
        p206Entered401 = null;
        if (notify) notify();
        void new Promise<void>((r) => {
          p206Release401 = r;
        }).then(() => {
          res.writeHead(401, { "Content-Type": "text/plain" });
          res.end("Unauthorized stale v1");
        });
      };

      // Method 1: getJson target
      if (reqUrl === "/hocsinh.php?get_p206=1" && method === "GET") {
        if (cookieHdr.includes("login_token=v1") && p206HoldNext401) {
          respondHeld401();
          return;
        }
        if (cookieHdr.includes("login_token=v3")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, method: "getJson", cookie: "v3" }));
          return;
        }
        res.writeHead(401);
        res.end("Need v3");
        return;
      }

      // Method 2: getHtmlPage target
      if (reqUrl === "/p206_page.php" && method === "GET") {
        if (cookieHdr.includes("login_token=v1") && p206HoldNext401) {
          respondHeld401();
          return;
        }
        if (cookieHdr.includes("login_token=v3")) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<html><body>P206 HTML OK WITH V3</body></html>");
          return;
        }
        res.writeHead(401);
        res.end("Need v3");
        return;
      }

      // Method 3: ensureCsrfToken target (/hocsinh.php)
      if (reqUrl === "/hocsinh.php" && method === "GET") {
        p206CsrfSeenCookies.push(cookieHdr);
        if (cookieHdr.includes("login_token=v1") && p206HoldNext401) {
          respondHeld401();
          return;
        }
        const tok = cookieHdr.includes("login_token=v3") ? p206CsrfV3 : p206CsrfV1;
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<script>const csrfToken = "${tok}";</script>`);
        return;
      }

      // Method 4: postForm target
      if (reqUrl === "/hocsinh.php" && method === "POST") {
        req.resume();
        req.on("end", () => {
          const sentCsrf = req.headers["x-csrf-token"]
            ? String(req.headers["x-csrf-token"])
            : null;
          p206PostSeenCookies.push(cookieHdr);
          p206PostSeenCsrfs.push(sentCsrf);
          if (cookieHdr.includes("login_token=v1") && p206HoldNext401) {
            respondHeld401();
            return;
          }
          if (cookieHdr.includes("login_token=v3") && sentCsrf === p206CsrfV3) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: true, method: "postForm", cookie: "v3" }));
            return;
          }
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: false, message: "Expected rotated v3 + fresh CSRF" }));
        });
        return;
      }

      res.writeHead(404);
      res.end("Not Found");
    });

    await new Promise<void>((resolve) => p206Server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const p206Port = (p206Server.address() as { port: number }).port;
      const p206Origin = `http://127.0.0.1:${p206Port}`;

      const assertV3Preserved = (client: InstanceType<typeof TeachingHttpClient>, sessFile: string, label: string) => {
        assert.equal(p206LoginPosts, 1, `${label}: MUST NOT trigger redundant 2nd login (expected loginPosts === 1)`);
        assert.ok(client.getCookieHeader().includes("login_token=v3"), `${label}: RAM cookie MUST keep v3`);
        assert.equal(fs.existsSync(sessFile), true, `${label}: disk session file MUST stay intact`);
        const disk = JSON.parse(fs.readFileSync(sessFile, "utf8"));
        assert.ok(
          disk.cookies.some((c: any) => c.name === "login_token" && c.value === "v3"),
          `${label}: disk session file MUST keep login_token=v3`
        );
      };

      // 1) getJson stale 401 after v3 rotation
      {
        clearSharedTeachingSession();
        p206LoginPosts = 0;
        const user = "p206_getJson";
        const sessFile = resolveTeachingSessionFilePath(p206Origin, user);
        if (fs.existsSync(sessFile)) fs.unlinkSync(sessFile);
        const client = new TeachingHttpClient(p206Origin, 5000, { username: user, password: "pw" });
        await client.ensureLoggedIn();
        assert.equal(p206LoginPosts, 1);

        p206HoldNext401 = true;
        const enteredP = new Promise<void>((r) => {
          p206Entered401 = r;
        });
        const pStale = client.getJson<{ ok: boolean; cookie: string }>("?get_p206=1");
        await enteredP;
        await client.getJson("?rotate_v3=1");
        assert.ok(client.getCookieHeader().includes("login_token=v3"));
        p206Release401!();
        const res = await pStale;
        assert.equal(res.ok, true);
        assert.equal(res.cookie, "v3");
        assertV3Preserved(client, sessFile, "P2-06 getJson");

        // Also unit-verify invalidateSession(currentSessionVer, staleCookieVer) is a no-op
        client.invalidateSession(1, 0);
        assertV3Preserved(client, sessFile, "P2-06 invalidateSession(1, 0) no-op");
      }

      // 2) getHtmlPage stale 401 after v3 rotation
      {
        clearSharedTeachingSession();
        p206LoginPosts = 0;
        const user = "p206_getHtmlPage";
        const sessFile = resolveTeachingSessionFilePath(p206Origin, user);
        if (fs.existsSync(sessFile)) fs.unlinkSync(sessFile);
        const client = new TeachingHttpClient(p206Origin, 5000, { username: user, password: "pw" });
        await client.ensureLoggedIn();
        assert.equal(p206LoginPosts, 1);

        p206HoldNext401 = true;
        const enteredP = new Promise<void>((r) => {
          p206Entered401 = r;
        });
        const pStale = client.getHtmlPage("/p206_page.php");
        await enteredP;
        await client.getJson("?rotate_v3=1");
        p206Release401!();
        const html = await pStale;
        assert.ok(html.includes("P206 HTML OK WITH V3"));
        assertV3Preserved(client, sessFile, "P2-06 getHtmlPage");
      }

      // 3) ensureCsrfToken stale 401 after v3 rotation
      {
        clearSharedTeachingSession();
        p206LoginPosts = 0;
        p206CsrfSeenCookies = [];
        const user = "p206_ensureCsrfToken";
        const sessFile = resolveTeachingSessionFilePath(p206Origin, user);
        if (fs.existsSync(sessFile)) fs.unlinkSync(sessFile);
        const client = new TeachingHttpClient(p206Origin, 5000, { username: user, password: "pw" });
        await client.ensureLoggedIn();
        assert.equal(p206LoginPosts, 1);

        p206HoldNext401 = true;
        const enteredP = new Promise<void>((r) => {
          p206Entered401 = r;
        });
        const pStale = client.ensureCsrfToken(false);
        await enteredP;
        await client.getJson("?rotate_v3=1");
        p206Release401!();
        const tok = await pStale;
        assert.equal(tok, p206CsrfV3, "ensureCsrfToken retry MUST fetch fresh CSRF using rotated v3 cookie");
        assert.equal(p206CsrfSeenCookies.length, 2);
        assert.ok(p206CsrfSeenCookies[1].includes("login_token=v3"));
        assertV3Preserved(client, sessFile, "P2-06 ensureCsrfToken");
      }

      // 4) postForm stale 401 after v3 rotation
      {
        clearSharedTeachingSession();
        p206LoginPosts = 0;
        p206PostSeenCookies = [];
        p206PostSeenCsrfs = [];
        const user = "p206_postForm";
        const sessFile = resolveTeachingSessionFilePath(p206Origin, user);
        if (fs.existsSync(sessFile)) fs.unlinkSync(sessFile);
        const client = new TeachingHttpClient(p206Origin, 5000, { username: user, password: "pw" });
        await client.ensureLoggedIn();
        // Warm initial CSRF token for v1 before starting the stale POST
        const initialTok = await client.ensureCsrfToken(false);
        assert.equal(initialTok, p206CsrfV1);
        assert.equal(p206LoginPosts, 1);

        p206HoldNext401 = true;
        const enteredP = new Promise<void>((r) => {
          p206Entered401 = r;
        });
        const pStale = client.postForm<{ success: boolean; cookie: string }>(
          new URLSearchParams({ action: "save_scores" })
        );
        await enteredP;
        await client.getJson("?rotate_v3=1");
        p206Release401!();
        const postRes = await pStale;
        assert.equal(postRes.success, true);
        assert.equal(postRes.cookie, "v3");
        assert.equal(p206PostSeenCookies.length, 2);
        assert.ok(p206PostSeenCookies[0].includes("login_token=v1"));
        assert.equal(p206PostSeenCsrfs[0], p206CsrfV1);
        assert.ok(p206PostSeenCookies[1].includes("login_token=v3"));
        assert.equal(p206PostSeenCsrfs[1], p206CsrfV3, "postForm retry MUST refresh CSRF token after cookie rotation");
        assertV3Preserved(client, sessFile, "P2-06 postForm");
      }
    } finally {
      p206Server.closeAllConnections?.();
      await new Promise<void>((resolve) => p206Server.close(() => resolve()));
    }
    console.log("  -> PASS [P1-T13]");

    // =========================================================================
    // [P1-T14] P2-07 ensureLoggedIn Rejects Ambiguous 302 (Missing Location & No New Cookie / Cross-Origin)
    // =========================================================================
    console.log("[P1-T14] Testing P2-07 ensureLoggedIn rejects 302 missing Location & 0 new cookies and cross-origin 302...");
    globalThis.fetch = origFetch;
    clearSharedTeachingSession();

    type P207Mode =
      | "302_no_loc_no_cookie"
      | "302_no_loc_delete_cookie_only"
      | "302_cross_origin_no_cookie"
      | "302_proto_rel_cross_origin_no_cookie"
      | "302_cross_origin_login_with_cookie"
      | "pos_302_no_loc_with_new_cookie"
      | "pos_302_same_origin_loc_no_new_cookie";

    let p207Mode: P207Mode = "302_no_loc_no_cookie";

    const p207Server = http.createServer((req, res) => {
      const reqUrl = req.url || "/";
      const method = (req.method || "GET").toUpperCase();

      if (reqUrl === "/login.php" && method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/html",
          "Set-Cookie": ["PHPSESSID=anon; Path=/; HttpOnly"],
        });
        res.end(LOGIN_HTML_200);
        return;
      }

      if (reqUrl === "/login.php" && method === "POST") {
        req.resume();
        req.on("end", () => {
          if (p207Mode === "302_no_loc_no_cookie") {
            res.writeHead(302, { "Content-Type": "text/plain" });
            res.end("");
            return;
          }
          if (p207Mode === "302_no_loc_delete_cookie_only") {
            res.writeHead(302, {
              "Set-Cookie": ["PHPSESSID=; Max-Age=0; Path=/"],
            });
            res.end("");
            return;
          }
          if (p207Mode === "302_cross_origin_no_cookie") {
            res.writeHead(302, { Location: "https://other.example/home" });
            res.end("");
            return;
          }
          if (p207Mode === "302_proto_rel_cross_origin_no_cookie") {
            res.writeHead(302, { Location: "//other.example/home" });
            res.end("");
            return;
          }
          if (p207Mode === "302_cross_origin_login_with_cookie") {
            res.writeHead(302, {
              Location: "https://other.example/login.php",
              "Set-Cookie": ["PHPSESSID=cross_origin_bad; Path=/"],
            });
            res.end("");
            return;
          }
          if (p207Mode === "pos_302_no_loc_with_new_cookie") {
            res.writeHead(302, {
              "Set-Cookie": ["PHPSESSID=legacy_auth_ok; Path=/; HttpOnly"],
            });
            res.end("");
            return;
          }
          if (p207Mode === "pos_302_same_origin_loc_no_new_cookie") {
            res.writeHead(302, { Location: "/hocsinh.php" });
            res.end("");
            return;
          }
          res.writeHead(500);
          res.end("Unexpected P2-07 mode");
        });
        return;
      }

      res.writeHead(404);
      res.end("Not Found");
    });

    await new Promise<void>((resolve) => p207Server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const p207Port = (p207Server.address() as { port: number }).port;
      const p207Origin = `http://127.0.0.1:${p207Port}`;

      for (const failMode of [
        "302_no_loc_no_cookie",
        "302_no_loc_delete_cookie_only",
        "302_cross_origin_no_cookie",
        "302_proto_rel_cross_origin_no_cookie",
        "302_cross_origin_login_with_cookie",
      ] as const) {
        clearSharedTeachingSession();
        p207Mode = failMode;
        const user = `p207_fail_${failMode}`;
        const sessFile = resolveTeachingSessionFilePath(p207Origin, user);
        if (fs.existsSync(sessFile)) fs.unlinkSync(sessFile);

        const client = new TeachingHttpClient(p207Origin, 5000, {
          username: user,
          password: "wrong_password",
        });
        await assert.rejects(
          () => client.ensureLoggedIn(),
          /\[Teaching Auth Error\]/,
          `P2-07 mode ${failMode} MUST throw [Teaching Auth Error]`
        );
        assert.equal(
          client.getCookieHeader(),
          "",
          `P2-07 mode ${failMode} MUST leave RAM cookie empty (never persist PHPSESSID=anon)`
        );
        assert.equal(
          fs.existsSync(sessFile),
          false,
          `P2-07 mode ${failMode} MUST NOT create disk session file`
        );
      }

      // Positive control 1: 302 missing Location WITH new Set-Cookie (legacy mock compatibility)
      clearSharedTeachingSession();
      p207Mode = "pos_302_no_loc_with_new_cookie";
      const okLegacyUser = "p207_ok_legacy_cookie";
      const okLegacyFile = resolveTeachingSessionFilePath(p207Origin, okLegacyUser);
      if (fs.existsSync(okLegacyFile)) fs.unlinkSync(okLegacyFile);
      const okLegacyClient = new TeachingHttpClient(p207Origin, 5000, {
        username: okLegacyUser,
        password: "valid_password",
      });
      await okLegacyClient.ensureLoggedIn();
      assert.ok(okLegacyClient.getCookieHeader().includes("PHPSESSID=legacy_auth_ok"));
      assert.equal(fs.existsSync(okLegacyFile), true);

      // Positive control 2: 302 same-origin /hocsinh.php with 0 new cookies (in-place PHP session auth)
      clearSharedTeachingSession();
      p207Mode = "pos_302_same_origin_loc_no_new_cookie";
      const okSameOrigUser = "p207_ok_same_origin";
      const okSameOrigFile = resolveTeachingSessionFilePath(p207Origin, okSameOrigUser);
      if (fs.existsSync(okSameOrigFile)) fs.unlinkSync(okSameOrigFile);
      const okSameOrigClient = new TeachingHttpClient(p207Origin, 5000, {
        username: okSameOrigUser,
        password: "valid_password",
      });
      await okSameOrigClient.ensureLoggedIn();
      assert.ok(okSameOrigClient.getCookieHeader().includes("PHPSESSID=anon"));
      assert.equal(fs.existsSync(okSameOrigFile), true);
    } finally {
      p207Server.closeAllConnections?.();
      await new Promise<void>((resolve) => p207Server.close(() => resolve()));
    }
    console.log("  -> PASS [P1-T14]");

    console.log("[P1-T15] Teaching verification screens, session reuse and request deadlines...");
    const { isTeachingVerificationRequired } = await import("../src/lib/teaching/teaching-verification");
    const { fetchAdminTeachingOverviewPages } = await import("../src/lib/admin-center/admin-teaching-scraper");
    const { Agent, getGlobalDispatcher } = await import("undici");
    const globalDispatcher = getGlobalDispatcher();
    const verification = "<html><title>One moment, please...</title></html>";
    const origin = "https://teaching-test.invalid";
    const credentials = { username: "check-verification", password: "test-only" };
    const client = new TeachingHttpClient(origin, undefined, credentials);
    assert.equal(client.requestTimeoutMs, 40_000);
    assert.equal(new TeachingHttpClient(origin, 75).requestTimeoutMs, 75);
    const calls: string[] = [];
    const replies: Response[] = [];
    let dispatcher: unknown;
    globalThis.fetch = async (input, init) => {
      const requestDispatcher = (init as RequestInit & { dispatcher?: unknown }).dispatcher;
      assert.ok(requestDispatcher instanceof Agent);
      assert.notEqual(requestDispatcher, globalDispatcher);
      dispatcher ??= requestDispatcher;
      assert.equal(requestDispatcher, dispatcher);
      calls.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
      const response = replies.shift();
      assert.ok(response, "Unexpected Teaching request");
      return response;
    };
    const challenge = (status = 200) => new Response(verification, {
      status,
      headers: { "set-cookie": "PHPSESSID=challenge; Path=/" },
    });
    const sessionPath = resolveTeachingSessionFilePath(origin, credentials.username);
    replies.push(challenge());
    await assert.rejects(client.ensureLoggedIn(), isTeachingVerificationRequired);
    assert.deepEqual(calls.splice(0), ["GET /login.php"]);
    assert.equal(fs.existsSync(sessionPath), false);

    replies.push(new Response("", { headers: { "CF-Mitigated": "Challenge" } }));
    await assert.rejects(client.ensureLoggedIn(), isTeachingVerificationRequired);
    assert.deepEqual(calls.splice(0), ["GET /login.php"]);

    replies.push(new Response(LOGIN_HTML_200), challenge());
    await assert.rejects(client.ensureLoggedIn(), isTeachingVerificationRequired);
    assert.deepEqual(calls.splice(0), ["GET /login.php", "POST /login.php"]);
    assert.equal(fs.existsSync(sessionPath), false);

    replies.push(new Response(LOGIN_HTML_200), new Response(null, {
      status: 302, headers: { location: "/index.php", "set-cookie": "PHPSESSID=valid; Path=/" },
    }));
    await client.ensureLoggedIn();
    assert.deepEqual(calls.splice(0), ["GET /login.php", "POST /login.php"]);
    const beforeChallenge = fs.readFileSync(sessionPath, "utf8");
    replies.push(new Response("<p>Please wait while your request is being verified...</p>"));
    await assert.rejects(fetchAdminTeachingOverviewPages({ httpClient: client }), isTeachingVerificationRequired);
    assert.deepEqual(calls.splice(0), ["GET /index.php"]);
    replies.push(new Response('<div class="cf-turnstile"></div>', { status: 403 }));
    await assert.rejects(client.getJson("?test=1"), isTeachingVerificationRequired);
    assert.deepEqual(calls.splice(0), ["GET /hocsinh.php"]);
    replies.push(challenge(503));
    await assert.rejects(client.postForm(new URLSearchParams()), isTeachingVerificationRequired);
    assert.deepEqual(calls.splice(0), ["GET /hocsinh.php"]);
    assert.equal(client.getCookieHeader(), "PHPSESSID=valid");
    assert.equal(fs.readFileSync(sessionPath, "utf8"), beforeChallenge);

    replies.push(new Response('<meta name="csrf-token" content="token_1234567890abcdef">'), challenge(403));
    await assert.rejects(client.postForm(new URLSearchParams()), isTeachingVerificationRequired);
    assert.deepEqual(calls.splice(0), ["GET /hocsinh.php", "POST /hocsinh.php"]);
    assert.equal(client.getCookieHeader(), "PHPSESSID=valid");
    replies.push(Response.json({ note: verification }));
    assert.deepEqual(await client.getJson("?test=2"), { note: verification });
    assert.deepEqual(calls, ["GET /hocsinh.php"]);
    assert.equal(getGlobalDispatcher(), globalDispatcher);
    console.log("  -> PASS [P1-T15]");

    // Final real playwright-auth/ integrity assertion
    assert.deepEqual(
      listPlaywrightAuthFiles(),
      realAuthFilesBefore,
      "Real playwright-auth/ directory must remain 100% untouched"
    );

    console.log("\n✅ ALL PACK 1 TEACHING HTTP CLIENT TESTS PASSED (15/15)");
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
