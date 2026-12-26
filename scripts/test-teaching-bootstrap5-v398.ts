import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolate all DB/config paths inside os.tmpdir() BEFORE importing app modules
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-tb5-v398-"));
process.env.MINDX_DATA_DIR = tmpDir;
process.env.MINDX_CONFIG_DIR = path.join(tmpDir, "config");
process.env.MINDX_DB_PATH = path.join(tmpDir, "test_tb5.db");
fs.mkdirSync(process.env.MINDX_CONFIG_DIR, { recursive: true });

async function runStage1Tests() {
  const {
    TeachingHttpClient,
    clearSharedTeachingSession,
    extractTeachingCsrfTokenFromHtml,
  } = await import("../src/lib/teaching/teaching-http-client");
  const { redactSecrets, sanitizeErrorMessage } = await import(
    "../src/lib/security/secret-redactor"
  );

  const origFetch = globalThis.fetch;

  try {
    // =========================================================================
    // [TB5-S1-01] extractTeachingCsrfTokenFromHtml patterns
    // =========================================================================
    console.log("[TB5-S1-01] Testing extractTeachingCsrfTokenFromHtml...");
    const fakeTok64 = "a".repeat(32) + "b".repeat(32);
    assert.equal(
      extractTeachingCsrfTokenFromHtml(
        `<script>\nconst role = "TF";\nconst csrfToken = "${fakeTok64}";\n</script>`
      ),
      fakeTok64
    );
    assert.equal(
      extractTeachingCsrfTokenFromHtml(
        `<meta name="csrf-token" content="meta_token_1234567890abcdef">`
      ),
      "meta_token_1234567890abcdef"
    );
    assert.equal(
      extractTeachingCsrfTokenFromHtml(
        `<meta content="meta_rev_1234567890abcdef" name="csrf_token">`
      ),
      "meta_rev_1234567890abcdef"
    );
    assert.equal(
      extractTeachingCsrfTokenFromHtml(
        `<input type="hidden" name="csrf_token" value="input_tok_1234567890abcdef">`
      ),
      "input_tok_1234567890abcdef"
    );
    assert.equal(
      extractTeachingCsrfTokenFromHtml(
        `<input value="input_rev_1234567890abcdef" name="csrf-token" type="hidden">`
      ),
      "input_rev_1234567890abcdef"
    );
    assert.equal(extractTeachingCsrfTokenFromHtml('{"success":true}'), null);
    assert.equal(extractTeachingCsrfTokenFromHtml("<html><body>No token</body></html>"), null);
    assert.equal(extractTeachingCsrfTokenFromHtml(""), null);
    console.log("  -> PASS [TB5-S1-01]");

    // =========================================================================
    // [TB5-S1-02] postForm sends X-CSRF-TOKEN + csrf_token, caches token, no caller mutation
    // =========================================================================
    console.log("[TB5-S1-02] Testing postForm CSRF header/body + cache + immutability...");
    clearSharedTeachingSession();
    let getHocSinhCount = 0;
    let postSeenHeaders: Array<string | null> = [];
    let postSeenBodies: string[] = [];

    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : input?.url || input);
      const method = String(init?.method || "GET").toUpperCase();
      if (url.endsWith("/login.php")) {
        return new Response("", {
          status: method === "POST" ? 302 : 200,
          headers: { "set-cookie": "PHPSESSID=sess_tb5_02; Path=/" },
        });
      }
      if (url.endsWith("/hocsinh.php") && method === "GET") {
        getHocSinhCount++;
        return new Response(
          `<html><script>const csrfToken = "${fakeTok64}";</script></html>`,
          { status: 200, headers: { "content-type": "text/html" } }
        );
      }
      if (url.endsWith("/hocsinh.php") && method === "POST") {
        const hdrs = new Headers(init?.headers);
        postSeenHeaders.push(hdrs.get("X-CSRF-TOKEN"));
        postSeenBodies.push(String(init?.body || ""));
        return new Response(JSON.stringify({ success: true, id: 101 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const client = new TeachingHttpClient("https://teachingmindx.top", 10000, {
      username: "user_tb5",
      password: "pw_tb5_secret",
    });

    const callerParams = new URLSearchParams({
      action: "save_task",
      project_id: "12",
      task_name: "Task 1",
    });
    const res1 = await client.postForm<{ success: boolean; id: number }>(callerParams);
    assert.equal(res1.success, true);
    assert.equal(callerParams.has("csrf_token"), false, "Caller URLSearchParams must NOT be mutated");

    const res2 = await client.postForm<{ success: boolean; id: number }>(
      new URLSearchParams({ action: "delete_task", task_id: "55" })
    );
    assert.equal(res2.success, true);
    assert.equal(getHocSinhCount, 1, "CSRF page must be cached across multiple POSTs");
    assert.deepEqual(postSeenHeaders, [fakeTok64, fakeTok64]);
    assert.equal(new URLSearchParams(postSeenBodies[0]).get("csrf_token"), fakeTok64);
    assert.equal(new URLSearchParams(postSeenBodies[1]).get("csrf_token"), fakeTok64);
    console.log("  -> PASS [TB5-S1-02]");

    // =========================================================================
    // [TB5-S1-03] Concurrent postForm deduplicates CSRF fetch via csrfPromise
    // =========================================================================
    console.log("[TB5-S1-03] Testing concurrent postForm CSRF fetch deduplication...");
    clearSharedTeachingSession();
    let concurrentGetCount = 0;

    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : input?.url || input);
      const method = String(init?.method || "GET").toUpperCase();
      if (url.endsWith("/login.php")) {
        return new Response("", {
          status: method === "POST" ? 302 : 200,
          headers: { "set-cookie": "PHPSESSID=sess_tb5_03; Path=/" },
        });
      }
      if (url.endsWith("/hocsinh.php") && method === "GET") {
        concurrentGetCount++;
        await new Promise((r) => setTimeout(r, 25));
        return new Response(`<script>const csrfToken = "${fakeTok64}";</script>`, {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      if (url.endsWith("/hocsinh.php") && method === "POST") {
        const hdrs = new Headers(init?.headers);
        assert.equal(hdrs.get("X-CSRF-TOKEN"), fakeTok64);
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const c3 = new TeachingHttpClient("https://teachingmindx.top", 10000, {
      username: "user_tb5_c3",
      password: "pw_tb5_secret",
    });
    const concurrentResults = await Promise.all([
      c3.postForm<{ success: boolean }>(new URLSearchParams({ action: "update_task_progress" })),
      c3.postForm<{ success: boolean }>(new URLSearchParams({ action: "update_task_progress" })),
      c3.postForm<{ success: boolean }>(new URLSearchParams({ action: "update_task_progress" })),
    ]);
    assert.equal(concurrentResults.every((r) => r.success), true);
    assert.equal(concurrentGetCount, 1, "Concurrent calls must share exactly 1 CSRF GET");
    console.log("  -> PASS [TB5-S1-03]");

    // =========================================================================
    // [TB5-S1-04] Retry-once on explicit CSRF 403, 302 login, and JSON CSRF rejection;
    //             fail-closed on double CSRF 403 and NEVER retry generic plain "Forbidden" 403
    // =========================================================================
    console.log("[TB5-S1-04] Testing retry-once on CSRF 403, 302 login, JSON CSRF & 0-retry on generic 403...");
    const tokenV1 = "1".repeat(64);
    const tokenV2 = "2".repeat(64);

    for (const mode of ["http_403", "http_302", "json_csrf", "double_403", "generic_403"] as const) {
      clearSharedTeachingSession();
      let tokenRound = 0;
      let postCount = 0;
      let loginPostCount = 0;

      globalThis.fetch = (async (input: any, init?: RequestInit) => {
        const url = String(typeof input === "string" ? input : input?.url || input);
        const method = String(init?.method || "GET").toUpperCase();
        if (url.endsWith("/login.php")) {
          if (method === "POST") loginPostCount++;
          return new Response("", {
            status: method === "POST" ? 302 : 200,
            headers: { "set-cookie": `PHPSESSID=sess_${mode}_${loginPostCount}; Path=/` },
          });
        }
        if (url.endsWith("/hocsinh.php") && method === "GET") {
          tokenRound++;
          const tok = tokenRound === 1 ? tokenV1 : tokenV2;
          return new Response(`<script>const csrfToken = "${tok}";</script>`, {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }
        if (url.endsWith("/hocsinh.php") && method === "POST") {
          postCount++;
          const hdrs = new Headers(init?.headers);
          const sentHdr = hdrs.get("X-CSRF-TOKEN");
          const sentBodyTok = new URLSearchParams(String(init?.body || "")).get("csrf_token");
          if (postCount === 1) {
            assert.equal(sentHdr, tokenV1);
            assert.equal(sentBodyTok, tokenV1);
            if (mode === "http_403" || mode === "double_403") {
              return new Response("Invalid CSRF token", { status: 403 });
            }
            if (mode === "generic_403") {
              return new Response("Forbidden", { status: 403 });
            }
            if (mode === "http_302") {
              return new Response("", { status: 302, headers: { location: "/login.php" } });
            }
            return new Response(
              JSON.stringify({ success: false, message: "Invalid CSRF token" }),
              { status: 200, headers: { "content-type": "application/json" } }
            );
          }
          assert.equal(sentHdr, tokenV2);
          assert.equal(sentBodyTok, tokenV2);
          if (mode === "double_403") {
            return new Response("CSRF token expired", { status: 403 });
          }
          return new Response(JSON.stringify({ success: true, retried: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      }) as typeof fetch;

      const c4 = new TeachingHttpClient("https://teachingmindx.top", 10000, {
        username: `user_${mode}`,
        password: "pw_tb5_secret",
      });
      if (mode === "double_403") {
        await assert.rejects(
          () => c4.postForm(new URLSearchParams({ action: "save_scores" })),
          /HTTP 403/
        );
        assert.equal(postCount, 2, "double_403 must stop after exactly 1 retry (2 POSTs total)");
      } else if (mode === "generic_403") {
        await assert.rejects(
          () => c4.postForm(new URLSearchParams({ action: "save_scores" })),
          /HTTP 403/
        );
        assert.equal(postCount, 1, "Generic plain 'Forbidden' 403 must NOT retry");
        assert.equal(loginPostCount, 1, "Generic plain 'Forbidden' 403 must NOT wipe/re-login session");
        assert.ok(
          c4.getCookieHeader().includes("PHPSESSID=sess_generic_403_1"),
          "Generic plain 'Forbidden' 403 must preserve the valid session cookie"
        );
      } else {
        const out = await c4.postForm<{ success: boolean; retried?: boolean }>(
          new URLSearchParams({ action: "save_scores" })
        );
        assert.equal(out.success, true);
        assert.equal(out.retried, true);
        assert.equal(postCount, 2, `${mode} must succeed on retry #1`);
        assert.equal(loginPostCount, 2, `${mode} must refresh session on retry`);
      }
    }
    console.log("  -> PASS [TB5-S1-04]");

    // =========================================================================
    // [TB5-S1-05] Legacy non-CSRF mock compatibility
    // =========================================================================
    console.log("[TB5-S1-05] Testing legacy non-CSRF mock compatibility...");
    clearSharedTeachingSession();
    let legacyHeaderPresent = false;
    let legacyBodyHasCsrf = false;

    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : input?.url || input);
      const method = String(init?.method || "GET").toUpperCase();
      if (url.endsWith("/login.php")) {
        return new Response("", {
          status: method === "POST" ? 302 : 200,
          headers: { "set-cookie": "PHPSESSID=sess_legacy; Path=/" },
        });
      }
      if (method === "POST") {
        const hdrs = new Headers(init?.headers);
        legacyHeaderPresent = hdrs.has("X-CSRF-TOKEN");
        legacyBodyHasCsrf = new URLSearchParams(String(init?.body || "")).has("csrf_token");
      }
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const c5 = new TeachingHttpClient("https://teachingmindx.top", 10000, {
      username: "user_legacy",
      password: "pw_tb5_secret",
    });
    const legacyRes = await c5.postForm<{ success: boolean }>(
      new URLSearchParams({ action: "create_project" })
    );
    assert.equal(legacyRes.success, true);
    assert.equal(legacyHeaderPresent, false);
    assert.equal(legacyBodyHasCsrf, false);
    console.log("  -> PASS [TB5-S1-05]");

    // =========================================================================
    // [TB5-S1-06] redactSecrets scrubs CSRF tokens in headers, query/body, JSON
    // =========================================================================
    console.log("[TB5-S1-06] Testing redactSecrets CSRF scrubbing...");
    const sampleCsrf = "deadbeefcafebabe0123456789abcdef0123456789abcdef0123456789abcdef";
    const redacted1 = redactSecrets(`Failed with X-CSRF-TOKEN: ${sampleCsrf} and csrf_token=${sampleCsrf}&action=save`);
    assert.equal(redacted1.includes(sampleCsrf), false, "Must scrub X-CSRF-TOKEN and csrf_token=");
    assert.equal(redacted1.includes("[REDACTED]"), true);

    const redacted2 = sanitizeErrorMessage(
      new Error(`Payload {"csrf_token":"${sampleCsrf}","csrfToken":"${sampleCsrf}","x-csrf-token":"${sampleCsrf}"}`)
    );
    assert.equal(redacted2.includes(sampleCsrf), false, "Must scrub JSON csrf keys");

    // [P3-01] Secondary formats: quoted header, inline JS, double-encoded %3D
    const redacted3 = redactSecrets(
      `'X-CSRF-TOKEN': '${sampleCsrf}' | const csrfToken = "${sampleCsrf}"; | csrf_token%3D${sampleCsrf}&x=1`
    );
    assert.equal(redacted3.includes(sampleCsrf), false, "Must scrub quoted/JS/%3D CSRF tokens");
    console.log("  -> PASS [TB5-S1-06]");

    // =========================================================================
    // [TB5-S1-07] Gate #1 regressions: P2-01 concurrency/versioning & P3-02 Base64/VN msgs
    // =========================================================================
    console.log("[TB5-S1-07] Testing P2-01 concurrency races & P3-02 Base64/VN token msgs...");
    // P3-02: Base64-padded token
    const b64Tok = "YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo==";
    assert.equal(
      extractTeachingCsrfTokenFromHtml(`<script>const csrfToken = "${b64Tok}";</script>`),
      b64Tok
    );

    // P2-01A & 3D: Slow ensureCsrfToken(false) must NOT overwrite fresher ensureCsrfToken(true)
    clearSharedTeachingSession();
    let releaseSlowGet!: () => void;
    let getIdx = 0;
    const staleTok = "s".repeat(64);
    const freshTok = "f".repeat(64);
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : input?.url || input);
      const method = String(init?.method || "GET").toUpperCase();
      if (url.endsWith("/login.php")) {
        return new Response("", {
          status: method === "POST" ? 302 : 200,
          headers: { "set-cookie": "PHPSESSID=sess_race_a; Path=/" },
        });
      }
      if (url.endsWith("/hocsinh.php") && method === "GET") {
        getIdx++;
        if (getIdx === 1) {
          await new Promise<void>((r) => {
            releaseSlowGet = r;
          });
          return new Response(`<script>const csrfToken = "${staleTok}";</script>`, { status: 200 });
        }
        return new Response(`<script>const csrfToken = "${freshTok}";</script>`, { status: 200 });
      }
      throw new Error(`Unexpected: ${method} ${url}`);
    }) as typeof fetch;

    const cRace = new TeachingHttpClient("https://teachingmindx.top", 10000, {
      username: "user_race_a",
      password: "pw_tb5_secret",
    });
    const slowP = cRace.ensureCsrfToken(false);
    await new Promise((r) => setTimeout(r, 15));
    const fastTok = await cRace.ensureCsrfToken(true);
    assert.equal(fastTok, freshTok);
    releaseSlowGet();
    await slowP;
    assert.equal(await cRace.ensureCsrfToken(false), freshTok, "Stale GET must NOT overwrite fresh token");

    // P2-01B: invalidateCsrfToken() mid-flight prevents stale commit
    clearSharedTeachingSession();
    let releaseInvGet!: () => void;
    let invIdx = 0;
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : input?.url || input);
      const method = String(init?.method || "GET").toUpperCase();
      if (url.endsWith("/login.php")) {
        return new Response("", {
          status: method === "POST" ? 302 : 200,
          headers: { "set-cookie": "PHPSESSID=sess_race_b; Path=/" },
        });
      }
      if (url.endsWith("/hocsinh.php") && method === "GET") {
        invIdx++;
        if (invIdx === 1) {
          await new Promise<void>((r) => {
            releaseInvGet = r;
          });
          return new Response(`<script>const csrfToken = "${staleTok}";</script>`, { status: 200 });
        }
        return new Response(`<script>const csrfToken = "${freshTok}";</script>`, { status: 200 });
      }
      throw new Error(`Unexpected: ${method} ${url}`);
    }) as typeof fetch;

    const cInv = new TeachingHttpClient("https://teachingmindx.top", 10000, {
      username: "user_race_b",
      password: "pw_tb5_secret",
    });
    const slowInvP = cInv.ensureCsrfToken(false);
    await new Promise((r) => setTimeout(r, 15));
    cInv.invalidateCsrfToken();
    releaseInvGet();
    await slowInvP;
    assert.equal(await cInv.ensureCsrfToken(false), freshTok, "Invalidated in-flight GET must NOT cache stale token");

    // P2-01C: Slow 302 from old session must NOT wipe a freshly re-authenticated session
    clearSharedTeachingSession();
    let releaseSlow302!: () => void;
    let c302LoginPosts = 0;
    let c302Gets = 0;
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : input?.url || input);
      const method = String(init?.method || "GET").toUpperCase();
      if (url.endsWith("/login.php")) {
        if (method === "POST") c302LoginPosts++;
        return new Response("", {
          status: method === "POST" ? 302 : 200,
          headers: { "set-cookie": `PHPSESSID=sess_302_${c302LoginPosts}; Path=/` },
        });
      }
      if (url.endsWith("/hocsinh.php") && method === "GET") {
        c302Gets++;
        if (c302Gets === 1) {
          await new Promise<void>((r) => {
            releaseSlow302 = r;
          });
          return new Response("", { status: 302, headers: { location: "/login.php" } });
        }
        return new Response(`<script>const csrfToken = "${freshTok}";</script>`, { status: 200 });
      }
      throw new Error(`Unexpected: ${method} ${url}`);
    }) as typeof fetch;

    const c302 = new TeachingHttpClient("https://teachingmindx.top", 10000, {
      username: "user_race_c",
      password: "pw_tb5_secret",
    });
    const pSlow302 = c302.ensureCsrfToken(false);
    await new Promise((r) => setTimeout(r, 15));
    c302.invalidateSession();
    const freshAfterRotate = await c302.ensureCsrfToken(true);
    assert.equal(freshAfterRotate, freshTok);
    releaseSlow302();
    const slowRes = await pSlow302;
    assert.equal(slowRes, freshTok);
    assert.equal(c302LoginPosts, 2, "Stale 302 must NOT wipe the freshly rotated session (expected exactly 2 logins)");

    // P3-02: Vietnamese message variants ("Token bảo mật không hợp lệ" / "Token đã hết hạn") trigger retry
    for (const vnMsg of ["Token bảo mật không hợp lệ", "Token đã hết hạn"]) {
      clearSharedTeachingSession();
      let pCount = 0;
      let gCount = 0;
      globalThis.fetch = (async (input: any, init?: RequestInit) => {
        const url = String(typeof input === "string" ? input : input?.url || input);
        const method = String(init?.method || "GET").toUpperCase();
        if (url.endsWith("/login.php")) {
          return new Response("", {
            status: method === "POST" ? 302 : 200,
            headers: { "set-cookie": "PHPSESSID=sess_vn; Path=/" },
          });
        }
        if (url.endsWith("/hocsinh.php") && method === "GET") {
          gCount++;
          return new Response(`<script>const csrfToken = "${gCount === 1 ? staleTok : freshTok}";</script>`, { status: 200 });
        }
        if (url.endsWith("/hocsinh.php") && method === "POST") {
          pCount++;
          if (pCount === 1) {
            return new Response(JSON.stringify({ success: false, message: vnMsg }), { status: 200 });
          }
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        throw new Error(`Unexpected: ${method} ${url}`);
      }) as typeof fetch;
      const cVn = new TeachingHttpClient("https://teachingmindx.top", 10000, {
        username: "user_vn_msg",
        password: "pw_tb5_secret",
      });
      const rVn = await cVn.postForm<{ success: boolean }>(new URLSearchParams({ action: "save_scores" }));
      assert.equal(rVn.success, true);
      assert.equal(pCount, 2, `Message "${vnMsg}" must trigger 1 CSRF retry`);
    }
    console.log("  -> PASS [TB5-S1-07]");
  } finally {
    globalThis.fetch = origFetch;
    clearSharedTeachingSession();
  }
}

async function runStage2Tests() {
  const {
    parseTeachingCheckNhanXetHtml,
    parseTeachingWeeklyScheduleHtml,
    extractCheckNhanXetWeekContext,
    resolveShortCheckDateToDmy,
    fetchAdminTeachingOverviewPages,
    cleanTeacherPlaceholder,
    cleanCheckPlaceholder,
    decodeHtmlEntitiesSinglePass,
    parseTeachingJsonNoteAttr,
  } = await import("../src/lib/admin-center/admin-teaching-scraper");
  const { computeAdminClassAudits } = await import(
    "../src/lib/admin-center/admin-lms-scanner"
  );

  // =========================================================================
  // [TB5-S2-01] New Bootstrap 5.3.3 13-column + tr[data-*] + modal noise table
  // =========================================================================
  console.log("\n[TB5-S2-01] Testing Bootstrap 5.3.3 13-col + tr[data-*] + modal noise...");
  const bootstrap5Week49Html = `
    <header class="cs-topbar"><div class="cs-brand-sub">Tuần 49 (30/11/2026 - 06/12/2026)</div></header>
    <div class="modal" id="missAttModal">
      <table>
        <thead><tr><th>STT</th><th>Lớp thiếu ĐD</th><th>Buổi</th></tr></thead>
        <tbody><tr><td>1</td><td>FAKE-MODAL-01</td><td>B99</td></tr></tbody>
      </table>
    </div>
    <form method="GET" class="cnx-week-nav">
      <a href="?week=48&amp;year=2026" class="btn-clean" title="Tuần trước (Tuần 48/2026)">Prev</a>
      <input id="week-input" type="number" name="week" value="49">
      <input id="year-input" type="number" name="year" value="2026">
      <a href="?week=50&amp;year=2026" class="btn-clean" title="Tuần sau (Tuần 50/2026)">Next</a>
    </form>
    <script>const selectedWeek = 49; const selectedYear = 2026;</script>
    <table class="table">
      <thead>
        <tr>
          <th>#</th>
          <th>Mã lớp / Khối</th>
          <th>Buổi</th>
          <th>Giảng viên &amp; Trợ giảng</th>
          <th>ĐD LMS</th>
          <th>Deadline Zalo</th>
          <th>NX Zalo</th>
          <th>Deadline LMS</th>
          <th>NX LMS</th>
          <th>Mô tả vấn đề (QC)</th>
          <th>Ghi chú Giảng viên</th>
          <th>Tình trạng</th>
          <th>Thao tác</th>
        </tr>
      </thead>
      <tbody>
        <tr
          data-session-id="9001"
          data-class-code="vt-rob-demo01"
          data-main-instructor="GV Chính Một"
          data-ast-instructor="Trợ Giảng Một"
          data-session-num="13"
          data-status="completed"
          data-block="Robotics"
          data-zalo-late="0"
          data-lms-late="0"
          data-has-pending="0"
          data-has-issue="0"
          data-missing-att="0">
          <td>1</td>
          <td>
            <a href="hocsinh.php?class_code=VT-ROB-DEMO01" class="cnx-class-link">VT-ROB-DEMO01</a>
            <div><span class="cs-badge blk-robotics">Robotics</span><span class="cnx-sub-meta">4 HS</span></div>
          </td>
          <td><div class="fw-bold">B13</div><div class="cnx-sub-meta">30/11</div></td>
          <td>
            <div><span class="role-pill role-lec">LEC</span><span class="fw-semibold">GV Chính Một</span></div>
            <div><span class="role-pill role-ta">TA</span><span>Trợ Giảng Một</span></div>
          </td>
          <td><span class="cs-badge">4/4</span></td>
          <td><div class="cnx-deadline-val">20:00 02/12/2026</div><span class="countdown cnx-countdown" data-deadline="1796216400"></span><div class="cnx-approved-time">03/12 08:17</div></td>
          <td><input type="checkbox" class="zalo-checkbox" data-type="zalo" checked></td>
          <td><div class="cnx-deadline-val">20:00 02/12/2026</div><span class="countdown cnx-countdown" data-deadline="1796216400"></span><div class="cnx-approved-time">03/12 07:54</div></td>
          <td><input type="checkbox" class="lms-checkbox" data-type="lms" checked><div class="cnx-lms-hint">4/4 LMS</div></td>
          <td class="cnx-note-cell note-cell" data-note-type="checker" data-current-note="&quot;[SPCK] Thiếu &amp;quot;link&amp;quot; demo (0/4)&quot;">Truncated...</td>
          <td class="cnx-note-cell note-cell" data-note-type="teacher" data-current-note="&quot;&quot;"><span class="cnx-note-placeholder">+ GV giải trình</span></td>
          <td><span class="cnx-status-pill">Đã hoàn thành nhận xét</span></td>
          <td></td>
        </tr>
        <tr
          data-session-id="9002"
          data-class-code="vt-c4k-demo02"
          data-main-instructor="GV Chính Hai"
          data-ast-instructor="Không có"
          data-session-num="9"
          data-status="lms_completed_only"
          data-block="Coding"
          data-zalo-late="1"
          data-lms-late="0"
          data-has-pending="0"
          data-has-issue="1"
          data-missing-att="0">
          <td>2</td>
          <td>
            <a href="hocsinh.php?class_code=VT-C4K-DEMO02" class="cnx-class-link">VT-C4K-DEMO02</a>
            <div><span class="cs-badge blk-coding">Coding</span><span class="cnx-sub-meta">8 HS</span></div>
          </td>
          <td><div class="fw-bold">B9</div><div class="cnx-sub-meta">05/12</div></td>
          <td>
            <div><span class="role-pill role-lec">LEC</span><span class="fw-semibold">GV Chính Hai</span></div>
          </td>
          <td><span class="cs-badge">8/8</span></td>
          <td><div class="cnx-deadline-val">16:00 07/12/2026</div><span class="countdown cnx-countdown" data-deadline="1796634000"></span></td>
          <td><input type="checkbox" class="zalo-checkbox" data-type="zalo"></td>
          <td><div class="cnx-deadline-val">16:00 07/12/2026</div><span class="countdown cnx-countdown" data-deadline="1796634000"></span><div class="cnx-approved-time">07/12 10:00</div></td>
          <td><input type="checkbox" class="lms-checkbox" data-type="lms" checked><div class="cnx-lms-hint">8/8 LMS</div></td>
          <td class="cnx-note-cell note-cell" data-note-type="checker" data-current-note="&quot;&quot;"><span class="cnx-note-placeholder">+ Ghi chú QC</span></td>
          <td class="cnx-note-cell note-cell" data-note-type="teacher" data-current-note="&quot;Đã gửi Zalo bù lúc 17h&quot;">Đã gửi Zalo bù lúc 17h</td>
          <td><span class="cnx-status-pill">Đã hoàn tất nhận xét LMS, chưa nhận xét Zalo</span></td>
          <td><button>Trễ Zalo</button></td>
        </tr>
        <tr
          data-session-id="9003"
          data-class-code="vt-jsa-demo03"
          data-main-instructor="GV Chính Ba"
          data-ast-instructor="Không có"
          data-session-num="14"
          data-status="zalo_completed_only"
          data-block="Coding"
          data-zalo-late="0"
          data-lms-late="1">
          <td>3</td>
          <td><a class="cnx-class-link">VT-JSA-DEMO03</a><span class="cs-badge blk-coding">Coding</span></td>
          <td><div>B14</div><div class="cnx-sub-meta">06/12</div><div class="cnx-sub-meta">Chưa học</div></td>
          <td><div><span class="role-pill role-lec">LEC</span><span>GV Chính Ba</span></div></td>
          <td>—</td>
          <td><div class="cnx-deadline-val">20:00 08/12/2026</div><span class="countdown" data-deadline="1900000000"></span></td>
          <td><input type="checkbox" data-type="zalo" checked></td>
          <td><div class="cnx-deadline-val">20:00 08/12/2026</div><span class="countdown" data-deadline="1900000000"></span></td>
          <td><input type="checkbox" data-type="lms"><div class="cnx-lms-hint">2/11 LMS</div></td>
          <td data-note-type="checker" data-current-note="&quot;[LMS] Chưa NX (9/11)&quot;"></td>
          <td data-note-type="teacher" data-current-note="&quot;+ GV giải trình&quot;"></td>
          <td><span>Đã hoàn tất nhận xét Zalo, chưa nhận xét LMS</span></td>
          <td><button>Trễ LMS</button></td>
        </tr>
        <tr
          data-session-id="9004"
          data-class-code="vt-py-demo04"
          data-main-instructor="GV Chính Bốn"
          data-ast-instructor=""
          data-session-num="2"
          data-status="none"
          data-block="Coding"
          data-zalo-late="0"
          data-lms-late="0">
          <td>4</td>
          <td><a class="cnx-class-link">VT-PY-DEMO04</a></td>
          <td><div>B2</div><div class="cnx-sub-meta">06/12</div></td>
          <td><div><span class="role-pill role-lec">LEC</span><span>GV Chính Bốn</span></div></td>
          <td>Chưa học</td>
          <td><div class="cnx-deadline-val">20:00 08/12/2026</div><span class="countdown" data-deadline="1900000000"></span></td>
          <td><input type="checkbox" data-type="zalo"></td>
          <td><div class="cnx-deadline-val">20:00 08/12/2026</div><span class="countdown" data-deadline="1900000000"></span></td>
          <td><input type="checkbox" data-type="lms"></td>
          <td data-note-type="checker" data-current-note="&quot;&quot;">+ Ghi chú QC</td>
          <td data-note-type="teacher" data-current-note="&quot;&quot;">+ GV giải trình</td>
          <td><span>Chưa kiểm tra</span></td>
          <td></td>
        </tr>
      </tbody>
    </table>
  `;

  const parsedW49 = parseTeachingCheckNhanXetHtml(
    bootstrap5Week49Html,
    Date.UTC(2026, 11, 7, 12, 0, 0) // before 1900000000, after 1796216400
  );
  assert.equal(parsedW49.length, 4, "Modal noise table must be ignored, leaving exact 4 rows");

  // Row 0 checks
  assert.equal(parsedW49[0].classCode, "VT-ROB-DEMO01");
  assert.equal(parsedW49[0].block, "Robotics");
  assert.equal(parsedW49[0].sessionNumber, 13);
  assert.equal(parsedW49[0].sessionDate, "30/11/2026");
  assert.equal(parsedW49[0].mainTeacher, "GV Chính Một");
  assert.equal(parsedW49[0].assistantTeacher, "Trợ Giảng Một");
  assert.equal(parsedW49[0].zaloDeadline, "20:00 02/12/2026");
  assert.equal(parsedW49[0].lmsDeadline, "20:00 02/12/2026");
  assert.equal(parsedW49[0].zaloStatus, "Đã hoàn thành");
  assert.equal(parsedW49[0].lmsStatus, "Đã hoàn thành");
  assert.equal(parsedW49[0].issueDescription, '[SPCK] Thiếu &quot;link&quot; demo (0/4)');
  assert.equal(parsedW49[0].teacherNote, "");
  assert.equal(parsedW49[0].evalStatus, "Đã hoàn thành nhận xét");
  assert.equal(parsedW49[0].lmsAttendanceText, "4/4");
  assert.equal(parsedW49[0].lmsCommentHint, "4/4 LMS");
  assert.equal(parsedW49[0].zaloLateFlag, false);

  // Row 1 checks ("Không có" TA cleaned, teacherNote parsed from JSON, data-zalo-late=1 -> Quá hạn)
  assert.equal(parsedW49[1].classCode, "VT-C4K-DEMO02");
  assert.equal(parsedW49[1].sessionNumber, 9);
  assert.equal(parsedW49[1].sessionDate, "05/12/2026");
  assert.equal(parsedW49[1].assistantTeacher, "");
  assert.equal(parsedW49[1].zaloStatus, "Chưa hoàn thành (Quá hạn)");
  assert.equal(parsedW49[1].lmsStatus, "Đã hoàn thành");
  assert.equal(parsedW49[1].issueDescription, "");
  assert.equal(parsedW49[1].teacherNote, "Đã gửi Zalo bù lúc 17h");
  assert.equal(parsedW49[1].evalStatus, "Đã hoàn tất nhận xét LMS, chưa nhận xét Zalo");
  assert.equal(parsedW49[1].zaloLateFlag, true);

  // Row 2 checks (data-lms-late=1 forces Quá hạn even when epoch is in future; "+ GV giải trình" cleaned; "—" omitted)
  assert.equal(parsedW49[2].sessionNumber, 14);
  assert.equal(parsedW49[2].sessionDate, "06/12/2026");
  assert.equal(parsedW49[2].lmsStatus, "Chưa hoàn thành (Quá hạn)");
  assert.equal(parsedW49[2].lmsLateFlag, true);
  assert.equal(parsedW49[2].teacherNote, "");
  assert.equal(parsedW49[2].issueDescription, "[LMS] Chưa NX (9/11)");
  assert.equal(parsedW49[2].lmsAttendanceText, undefined);
  assert.equal(parsedW49[2].lmsCommentHint, "2/11 LMS");

  // Row 3 checks
  assert.equal(parsedW49[3].evalStatus, "Chưa kiểm tra");
  assert.equal(parsedW49[3].zaloStatus, "Chưa hoàn thành");
  assert.equal(parsedW49[3].lmsStatus, "Chưa hoàn thành");
  console.log("  -> PASS [TB5-S2-01]");

  // =========================================================================
  // [TB5-S2-02] New 13-col DOM-only fallback WITHOUT tr[data-*] attributes
  // =========================================================================
  console.log("[TB5-S2-02] Testing 13-col DOM-only fallback without tr[data-*]...");
  const domOnly13ColHtml = `
    <input id="week-input" value="50"><input id="year-input" value="2026">
    <table>
      <thead>
        <tr>
          <th>#</th><th>Mã lớp / Khối</th><th>Buổi</th><th>Giảng viên &amp; Trợ giảng</th>
          <th>ĐD LMS</th><th>Deadline Zalo</th><th>NX Zalo</th><th>Deadline LMS</th>
          <th>NX LMS</th><th>Mô tả vấn đề (QC)</th><th>Ghi chú Giảng viên</th>
          <th>Tình trạng</th><th>Thao tác</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>1</td>
          <td><a class="cnx-class-link">VT-C4K-DOM01</a><span class="cs-badge blk-coding">Coding</span><span class="cnx-sub-meta">6 HS</span></td>
          <td><div>B14</div><div class="cnx-sub-meta">07/12</div></td>
          <td>
            <div><span class="role-pill role-lec">LEC</span><span>GV Dom Chính</span></div>
            <div><span class="role-pill role-ta">TA</span><span>TA Dom Phụ</span></div>
          </td>
          <td>6/6</td>
          <td><div class="cnx-deadline-val">20:00 09/12/2026</div><div class="cnx-approved-time">08/12 09:00</div></td>
          <td><input type="checkbox" checked></td>
          <td><div class="cnx-deadline-val">20:00 09/12/2026</div></td>
          <td><input type="checkbox"></td>
          <td data-note-type="checker">Thiếu nhận xét 1 bạn</td>
          <td data-note-type="teacher">+ GV giải trình</td>
          <td>Đã hoàn tất nhận xét Zalo, chưa nhận xét LMS</td>
          <td></td>
        </tr>
      </tbody>
    </table>
  `;
  const domParsed = parseTeachingCheckNhanXetHtml(
    domOnly13ColHtml,
    Date.UTC(2026, 11, 8, 5, 0, 0)
  );
  assert.equal(domParsed.length, 1);
  assert.equal(domParsed[0].classCode, "VT-C4K-DOM01");
  assert.equal(domParsed[0].block, "Coding");
  assert.equal(domParsed[0].sessionNumber, 14);
  assert.equal(domParsed[0].sessionDate, "07/12/2026");
  assert.equal(domParsed[0].mainTeacher, "GV Dom Chính");
  assert.equal(domParsed[0].assistantTeacher, "TA Dom Phụ");
  assert.equal(domParsed[0].zaloDeadline, "20:00 09/12/2026");
  assert.equal(domParsed[0].issueDescription, "Thiếu nhận xét 1 bạn");
  assert.equal(domParsed[0].teacherNote, "");
  assert.equal(domParsed[0].evalStatus, "Đã hoàn tất nhận xét Zalo, chưa nhận xét LMS");
  console.log("  -> PASS [TB5-S2-02]");

  // =========================================================================
  // [TB5-S2-03] Cross-year ISO week resolution & previous-week path rollover
  // =========================================================================
  console.log("[TB5-S2-03] Testing cross-year ISO week math & date rollover...");
  // ISO Week 1 of 2026: Mon 29/12/2025 .. Sun 04/01/2026
  assert.equal(resolveShortCheckDateToDmy("30/12", { week: 1, year: 2026 }), "30/12/2025");
  assert.equal(resolveShortCheckDateToDmy("02/01", { week: 1, year: 2026 }), "02/01/2026");
  // ISO Week 53 of 2026: Mon 28/12/2026 .. Sun 03/01/2027
  assert.equal(resolveShortCheckDateToDmy("28/12", { week: 53, year: 2026 }), "28/12/2026");
  assert.equal(resolveShortCheckDateToDmy("02/01", { week: 53, year: 2026 }), "02/01/2027");
  // Previous week from Week 1/2027 -> Week 53/2026 (2026 is a 53-week ISO year!)
  const w1_2027Ctx = extractCheckNhanXetWeekContext(
    `<input id="week-input" value="1"><input id="year-input" value="2027">`
  );
  assert.equal(w1_2027Ctx?.prevWeekPath, "/check_nhanxet.php?week=53&year=2026");
  // Previous week from Week 1/2026 -> Week 52/2025 (2025 is a 52-week ISO year)
  const w1_2026Ctx = extractCheckNhanXetWeekContext(
    `<input id="week-input" value="1"><input id="year-input" value="2026">`
  );
  assert.equal(w1_2026Ctx?.prevWeekPath, "/check_nhanxet.php?week=52&year=2025");
  // Deadline fallback without #week-input across Dec -> Jan boundary
  assert.equal(
    resolveShortCheckDateToDmy(
      "31/12",
      null,
      `<div class="cnx-deadline-val">20:00 02/01/2027</div>`
    ),
    "31/12/2026"
  );
  assert.equal(
    resolveShortCheckDateToDmy(
      "01/01",
      null,
      `<div class="cnx-deadline-val">20:00 03/01/2027</div>`
    ),
    "01/01/2027"
  );
  // Static HTML without week inputs -> null (0 extra fetches)
  assert.equal(
    extractCheckNhanXetWeekContext("<table><thead><tr><th>Mã lớp</th></tr></thead></table>"),
    null
  );
  console.log("  -> PASS [TB5-S2-03]");

  // =========================================================================
  // [TB5-S2-04] fetchAdminTeachingOverviewPages multi-week merge, dedup & soft prev-week error
  // =========================================================================
  console.log("[TB5-S2-04] Testing fetchAdminTeachingOverviewPages 2-week merge & legacy 0-extra-fetch...");
  const w50Html = `
    <header class="cs-topbar"><div class="cs-brand-sub">Tuần 50 (07/12/2026 - 13/12/2026)</div></header>
    <a href="?week=49&amp;year=2026" title="Tuần trước (Tuần 49/2026)"></a>
    <input id="week-input" value="50"><input id="year-input" value="2026">
    <script>const selectedWeek = 50; const selectedYear = 2026;</script>
    <table>
      <thead><tr><th>#</th><th>Mã lớp / Khối</th><th>Buổi</th><th>Giảng viên &amp; Trợ giảng</th><th>ĐD LMS</th><th>Deadline Zalo</th><th>NX Zalo</th><th>Deadline LMS</th><th>NX LMS</th><th>Mô tả vấn đề (QC)</th><th>Ghi chú Giảng viên</th><th>Tình trạng</th><th>Thao tác</th></tr></thead>
      <tbody>
        <tr data-class-code="vt-c4k-demo02" data-main-instructor="GV Hai" data-ast-instructor="Không có" data-session-num="10" data-status="none" data-block="Coding" data-zalo-late="0" data-lms-late="0">
          <td>1</td><td><a class="cnx-class-link">VT-C4K-DEMO02</a></td><td><div>B10</div><div class="cnx-sub-meta">12/12</div><div class="cnx-sub-meta">Chưa học</div></td>
          <td>GV Hai</td><td>Chưa học</td><td>20:00 14/12/2026</td><td><input type="checkbox"></td><td>20:00 14/12/2026</td><td><input type="checkbox"></td><td></td><td></td><td>Chưa kiểm tra</td><td></td>
        </tr>
      </tbody>
    </table>
  `;
  const w50NowMs = Date.parse("2026-12-10T10:00:00+07:00");
  const requestedPaths: string[] = [];
  const multiWeekResult = await fetchAdminTeachingOverviewPages({
    nowMs: w50NowMs,
    httpClient: {
      getHtmlPage: async (rel: string) => {
        requestedPaths.push(rel);
        if (rel === "/index.php") return "";
        if (rel === "/check_nhanxet.php") return w50Html;
        if (rel === "/check_nhanxet.php?week=49&year=2026") return bootstrap5Week49Html;
        if (rel.startsWith("/hocbu.php")) return JSON.stringify({ recordsTotal: 0, recordsFiltered: 0, data: [] });
        return "";
      },
    } as any,
  });
  assert.equal(requestedPaths.includes("/check_nhanxet.php?week=49&year=2026"), true);
  const demo02Rows = multiWeekResult.checkRowsByClass.get("VT-C4K-DEMO02") || [];
  assert.equal(demo02Rows.length, 2, "Must merge Week 50 (B10) + Week 49 (B9) for VT-C4K-DEMO02");
  assert.equal(demo02Rows.some((r) => r.sessionNumber === 9 && r.sessionDate === "05/12/2026"), true);
  assert.equal(demo02Rows.some((r) => r.sessionNumber === 10 && r.sessionDate === "12/12/2026"), true);

  // Soft error on prev week must preserve current week rows and emit warning
  const prevErrResult = await fetchAdminTeachingOverviewPages({
    nowMs: w50NowMs,
    httpClient: {
      getHtmlPage: async (rel: string) => {
        if (rel === "/index.php") return "";
        if (rel === "/check_nhanxet.php") return w50Html;
        if (rel === "/check_nhanxet.php?week=49&year=2026") throw new Error("Network timeout 504");
        if (rel.startsWith("/hocbu.php")) return JSON.stringify({ recordsTotal: 0, recordsFiltered: 0, data: [] });
        return "";
      },
    } as any,
  });
  assert.equal((prevErrResult.checkRowsByClass.get("VT-C4K-DEMO02") || []).length, 1);
  assert.equal(
    prevErrResult.fetchWarnings.some((w) => w.includes("/check_nhanxet.php?week=49&year=2026")),
    true
  );

  // Legacy HTML without week inputs must NOT trigger any prev-week fetch
  const legacyPaths: string[] = [];
  await fetchAdminTeachingOverviewPages({
    httpClient: {
      getHtmlPage: async (rel: string) => {
        legacyPaths.push(rel);
        if (rel === "/check_nhanxet.php") {
          return "<table><thead><tr><th>STT</th><th>Mã lớp</th></tr></thead><tbody></tbody></table>";
        }
        if (rel.startsWith("/hocbu.php")) return JSON.stringify({ recordsTotal: 0, recordsFiltered: 0, data: [] });
        return "";
      },
    } as any,
  });
  assert.equal(
    legacyPaths.filter((p) => p.includes("check_nhanxet.php")).length,
    1,
    "Static legacy fixture must make 0 extra prev-week fetches"
  );
  console.log("  -> PASS [TB5-S2-04]");

  // =========================================================================
  // [TB5-S2-05] parseTeachingWeeklyScheduleHtml Vietnamese "Trợ giảng:" & placeholder cleanup
  // =========================================================================
  console.log("[TB5-S2-05] Testing /index.php Vietnamese Trợ giảng extraction & Không có filter...");
  const indexHtmlSample = `
    <div class='regular-class' data-block='Robotics' data-instructor='gv_one' data-session-number='7' data-special-event=''>
      <div class='class-code'><b>VT-ROB-TEST01</b></div>
      <div class='class-details'>
        <div>GV chính: GV Một</div>
        <div>Trợ giảng: TA Một</div>
        <div>Sĩ số: 7</div>
        <div>🕒 08:00:00 - 10:00:00</div>
      </div>
    </div>
    <div class='regular-class' data-block='Coding' data-instructor='gv_two' data-session-number='5' data-special-event='CP1'>
      <div class='class-code'><b>VT-C4K-TEST02</b></div>
      <div class='class-details'>
        <div>GV chính: GV Hai</div>
        <div>Trợ giảng: Không có</div>
        <div>Sĩ số: 6</div>
        <div>🕒 14:00:00 - 16:00:00</div>
      </div>
    </div>
  `;
  const schedParsed = parseTeachingWeeklyScheduleHtml(indexHtmlSample);
  assert.equal(schedParsed.length, 2);
  assert.equal(schedParsed[0].assistantTeacher, "TA Một");
  assert.equal(schedParsed[0].timeSlot, "08:00 - 10:00");
  assert.equal(schedParsed[1].assistantTeacher, "", "Không có TA must resolve to empty string");
  assert.equal(cleanTeacherPlaceholder("Không có"), "");
  assert.equal(cleanCheckPlaceholder("+ GV giải trình"), "");
  console.log("  -> PASS [TB5-S2-05]");

  // =========================================================================
  // [TB5-S2-06] Legacy 14-column HTML backward compatibility
  // =========================================================================
  console.log("[TB5-S2-06] Testing legacy 14-column HTML backward compatibility...");
  const legacy14Html = `
    <table>
      <thead><tr><th>STT</th><th>Mã lớp</th><th>Buổi</th><th>Ngày học</th><th>Giảng viên chính</th><th>Trợ giảng</th><th>Khối</th><th>Deadline Zalo</th><th>NX Zalo</th><th>Deadline LMS</th><th>NX LMS</th><th>Mô tả vấn đề</th><th>Ghi chú</th><th>Tình trạng đánh giá</th></tr></thead>
      <tbody>
        <tr><td>1</td><td>VT-LEG-01</td><td>8</td><td>12/11/2026</td><td>GV Cũ</td><td>TA Cũ</td><td>Coding</td><td>13/11/2026</td><td>Quá hạn</td><td>13/11/2026</td><td>Đúng hạn</td><td>Thiếu NX</td><td>Giải trình cũ</td><td>Chưa đủ</td></tr>
      </tbody>
    </table>
  `;
  const legacyParsed = parseTeachingCheckNhanXetHtml(legacy14Html);
  assert.equal(legacyParsed.length, 1);
  assert.equal(legacyParsed[0].classCode, "VT-LEG-01");
  assert.equal(legacyParsed[0].sessionNumber, 8);
  assert.equal(legacyParsed[0].sessionDate, "12/11/2026");
  assert.equal(legacyParsed[0].mainTeacher, "GV Cũ");
  assert.equal(legacyParsed[0].assistantTeacher, "TA Cũ");
  assert.equal(legacyParsed[0].block, "Coding");
  assert.equal(legacyParsed[0].zaloStatus, "Quá hạn");
  assert.equal(legacyParsed[0].lmsStatus, "Đúng hạn");
  assert.equal(legacyParsed[0].issueDescription, "Thiếu NX");
  assert.equal(legacyParsed[0].teacherNote, "Giải trình cũ");
  assert.equal(legacyParsed[0].evalStatus, "Chưa đủ");
  console.log("  -> PASS [TB5-S2-06]");

  // =========================================================================
  // [TB5-S2-07] computeAdminClassAudits integration (v3.9.7 rotation + date match + checkTeacherNote)
  // =========================================================================
  console.log("[TB5-S2-07] Testing computeAdminClassAudits date matching, TA separation & checkTeacherNote...");
  const audited = computeAdminClassAudits({
    centerCode: "205ALHP",
    nowMs: Date.UTC(2026, 11, 7, 12, 0, 0),
    rawClassMeta: {
      classCode: "VT-C4K-DEMO02",
      lmsClassId: "cls_demo02",
      courseName: "C4K",
      status: "Running",
      startDate: "2026-10-01",
      endDate: "2027-01-15",
      mainTeacher: "",
      assistantTeacher: "",
    },
    classByIdData: {
      id: "cls_demo02",
      name: "VT-C4K-DEMO02",
      status: "Running",
      startDate: "2026-10-01",
      endDate: "2027-01-15",
      teachers: [
        { isActive: true, role: { name: "Lecturer" }, teacher: { fullName: "GV Chính Hai", username: "gvhai" } },
      ],
      students: [
        { activeInClass: true, student: { id: "s1", fullName: "Học Viên Một" } },
      ],
      slots: Array.from({ length: 14 }, (_, idx) => {
        const sn = idx + 1;
        const isEval = sn === 9;
        return {
          id: `slot_${sn}`,
          index: idx,
          date: isEval ? "2026-12-05T02:00:00.000Z" : sn < 9 ? `2026-10-${String(sn).padStart(2, "0")}T02:00:00.000Z` : `2026-12-${String(12 + (sn - 10)).padStart(2, "0")}T02:00:00.000Z`,
          summary: isEval ? "<p>Tổng kết B9</p>" : "",
          teachers: [{ isActive: true, role: { name: "Lecturer" }, teacher: { fullName: "GV Chính Hai", username: "gvhai" } }],
          teacherAttendance: isEval
            ? [{ teacher: { fullName: "GV Dạy Thay B9", username: "gvthay" } }]
            : [],
          studentAttendance: isEval
            ? [{ status: "PRESENT", comment: "Con làm tốt", student: { id: "s1", fullName: "Học Viên Một" } }]
            : [],
        };
      }),
    },
    submissionGqlData: null,
    studentWorks: [],
    teachingCheckRows: parsedW49.filter((r) => r.classCode === "VT-C4K-DEMO02"),
  });

  const weeklyOps = JSON.parse(audited.weeklyOpsJson);
  assert.equal(audited.mainTeacher, "GV Chính Hai");
  assert.equal(audited.assistantTeacher, "", "Không có TA must remain empty");
  assert.equal(weeklyOps.evaluatedSessionNumber, 9);
  assert.equal(weeklyOps.evaluatedSessionDate, "2026-12-05");
  assert.equal(weeklyOps.evaluatedSessionTeacher, "GV Dạy Thay B9");
  assert.equal(weeklyOps.isSessionTeacherDifferent, true);
  assert.equal(weeklyOps.zaloStatus, "Chưa hoàn thành (Quá hạn)");
  assert.equal(weeklyOps.isZaloLateOrMissing, true);
  assert.equal(weeklyOps.lmsCheckStatus, "Đã hoàn thành");
  assert.equal(weeklyOps.isLmsLateOrMissing, false);
  assert.equal(weeklyOps.checkTeacherNote, "Đã gửi Zalo bù lúc 17h");
  console.log("  -> PASS [TB5-S2-07]");

  // =========================================================================
  // [TB5-S2-08] Single-pass entity decode (no double-decoding) & ReDoS performance < 100ms
  // =========================================================================
  console.log("[TB5-S2-08] Testing single-pass entity decoding & anti-ReDoS performance...");
  assert.equal(decodeHtmlEntitiesSinglePass("&amp;quot;hello&amp;quot;"), "&quot;hello&quot;");
  assert.equal(
    parseTeachingJsonNoteAttr(decodeHtmlEntitiesSinglePass("&quot;Note &amp;quot;safe&amp;quot;&quot;")),
    "Note &quot;safe&quot;"
  );
  // Large 150-row + unclosed noise table ReDoS test
  const bigRows = Array.from({ length: 150 }, (_, i) => `
    <tr data-class-code="vt-c4k-big${i}" data-main-instructor="GV ${i}" data-ast-instructor="Không có" data-session-num="${(i % 14) + 1}" data-status="completed" data-block="Coding" data-zalo-late="0" data-lms-late="0">
      <td>${i + 1}</td><td><a class="cnx-class-link">VT-C4K-BIG${i}</a></td><td><div>B${(i % 14) + 1}</div><div class="cnx-sub-meta">05/12</div></td>
      <td>GV ${i}</td><td>5/5</td><td><div class="cnx-deadline-val">20:00 07/12/2026</div></td><td><input type="checkbox" checked></td>
      <td><div class="cnx-deadline-val">20:00 07/12/2026</div></td><td><input type="checkbox" checked></td>
      <td data-note-type="checker" data-current-note="&quot;&quot;">+ Ghi chú QC</td>
      <td data-note-type="teacher" data-current-note="&quot;&quot;">+ GV giải trình</td>
      <td>Đã hoàn thành nhận xét</td><td></td>
    </tr>
  `).join("");
  const bigHtml = `<input id="week-input" value="49"><input id="year-input" value="2026"><table><thead><tr><th>#</th><th>Mã lớp / Khối</th><th>Buổi</th><th>Giảng viên &amp; Trợ giảng</th><th>ĐD LMS</th><th>Deadline Zalo</th><th>NX Zalo</th><th>Deadline LMS</th><th>NX LMS</th><th>Mô tả vấn đề (QC)</th><th>Ghi chú Giảng viên</th><th>Tình trạng</th><th>Thao tác</th></tr></thead><tbody>${bigRows}</tbody></table>`;
  const t0 = Date.now();
  const bigParsed = parseTeachingCheckNhanXetHtml(bigHtml);
  const elapsedMs = Date.now() - t0;
  assert.equal(bigParsed.length, 150);
  assert.ok(elapsedMs < 150, `Expected <150ms for 150 rows, took ${elapsedMs}ms`);
  console.log(`  -> PASS [TB5-S2-08] (150 rows parsed in ${elapsedMs}ms)`);

  // =========================================================================
  // [TB5-S2-09] Gate #2 regressions: P2-02 nested/unclosed <table>, P3-01 entity TA, P3-02 stale Không có, P3-03 invalid 31/02
  // =========================================================================
  console.log("[TB5-S2-09] Testing Gate #2 regressions (P2-02, P3-01, P3-02, P3-03)...");
  // P2-02a: Unclosed preceding modal <table> must NOT leak FAKE-UNCLOSED into parsed rows
  const unclosedModalHtml = `
    <div class="modal"><table class="broken"><thead><tr><th>Noise</th></tr></thead><tbody><tr><td>FAKE-UNCLOSED</td></tr>
    </div>
    <input id="week-input" value="49"><input id="year-input" value="2026">
    <table class="main">
      <thead><tr><th>#</th><th>Mã lớp / Khối</th><th>Buổi</th><th>Giảng viên &amp; Trợ giảng</th><th>ĐD LMS</th><th>Deadline Zalo</th><th>NX Zalo</th><th>Deadline LMS</th><th>NX LMS</th><th>Mô tả vấn đề (QC)</th><th>Ghi chú Giảng viên</th><th>Tình trạng</th><th>Thao tác</th></tr></thead>
      <tbody>
        <tr data-class-code="vt-ok-01" data-main-instructor="GV A" data-ast-instructor="Không có" data-session-num="5" data-status="completed" data-block="Coding">
          <td>1</td><td><a class="cnx-class-link">VT-OK-01</a></td><td><div>B5</div><div class="cnx-sub-meta">05/12</div></td>
          <td>GV A</td><td>5/5</td><td>20:00 07/12/2026</td><td><input type="checkbox" checked></td>
          <td>20:00 07/12/2026</td><td><input type="checkbox" checked></td>
          <td><table><tr><td>Inner table noise</td></tr></table></td>
          <td data-note-type="teacher" data-current-note="&quot;&quot;">+ GV giải trình</td>
          <td>Đã hoàn thành nhận xét</td><td></td>
        </tr>
        <tr data-class-code="vt-ok-02" data-main-instructor="GV B" data-ast-instructor="TA B" data-session-num="6" data-status="none" data-block="Robotics">
          <td>2</td><td><a class="cnx-class-link">VT-OK-02</a></td><td><div>B6</div><div class="cnx-sub-meta">06/12</div></td>
          <td>GV B</td><td>6/6</td><td>20:00 08/12/2026</td><td><input type="checkbox"></td>
          <td>20:00 08/12/2026</td><td><input type="checkbox"></td>
          <td data-note-type="checker" data-current-note="&quot;&quot;">+ Ghi chú QC</td>
          <td data-note-type="teacher" data-current-note="&quot;&quot;">+ GV giải trình</td>
          <td>Chưa kiểm tra</td><td></td>
        </tr>
      </tbody>
    </table>
  `;
  const nestedParsed = parseTeachingCheckNhanXetHtml(unclosedModalHtml);
  assert.equal(nestedParsed.length, 2, "Must exclude unclosed modal table AND preserve rows after nested <table>");
  assert.equal(nestedParsed[0].classCode, "VT-OK-01");
  assert.equal(nestedParsed[1].classCode, "VT-OK-02");

  // P3-01: HTML entity inside <div>Trợ giảng: ...</div> decoded cleanly
  const entityTaScheduleHtml = `
    <div class='regular-class' data-block='Coding' data-instructor='gv_ent' data-session-number='3'>
      <div class='class-code'><b>VT-ENT-01</b></div>
      <div class='class-details'><div>Trợ giảng: L&#234; V&#259;n C &amp; D</div><div>🕒 08:00:00 - 10:00:00</div></div>
    </div>
  `;
  const entSched = parseTeachingWeeklyScheduleHtml(entityTaScheduleHtml);
  assert.equal(entSched[0].assistantTeacher, "Lê Văn C & D");

  // P3-02: Stale "Không có" in rawClassMeta.assistantTeacher self-heals to "" (and allows fallback)
  const healedAudit = computeAdminClassAudits({
    centerCode: "205ALHP",
    rawClassMeta: {
      classCode: "VT-HEAL-01",
      lmsClassId: "cls_heal",
      courseName: "C4K",
      status: "Running",
      startDate: "2026-10-01",
      endDate: "2027-01-15",
      mainTeacher: "GV Heal",
      assistantTeacher: "Không có",
    },
    classByIdData: null,
    submissionGqlData: null,
    studentWorks: [],
    teachingScheduleEntry: {
      classCode: "VT-HEAL-01",
      blockType: "CODING",
      instructor: "GV Heal",
      assistantTeacher: "TA Thật",
      sessionNumber: 4,
      specialEvent: "",
      timeSlot: "08:00 - 10:00",
      rawText: "",
    },
  });
  assert.equal(healedAudit.assistantTeacher, "TA Thật");

  // P3-03: Impossible calendar short date "31/02" returns "" (never fabricates "31/02/2024")
  assert.equal(
    resolveShortCheckDateToDmy("31/02", null, `<div class="cnx-deadline-val">20:00 02/03/2024</div>`),
    ""
  );
  assert.equal(
    resolveShortCheckDateToDmy("29/02", null, `<div class="cnx-deadline-val">20:00 02/03/2024</div>`),
    "29/02/2024"
  );
  assert.equal(
    resolveShortCheckDateToDmy("29/02", null, `<div class="cnx-deadline-val">20:00 02/03/2026</div>`),
    ""
  );
  console.log("  -> PASS [TB5-S2-09]");
}

async function main() {
  try {
    await runStage1Tests();
    console.log("\n✅ ALL STAGE 1 TESTS PASSED (7/7)");
    await runStage2Tests();
    console.log("\n✅ ALL STAGE 2 TESTS PASSED (9/9)");
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup error
    }
  }
}

main().catch((err) => {
  console.error("❌ TEST FAILED:", err);
  process.exit(1);
});
