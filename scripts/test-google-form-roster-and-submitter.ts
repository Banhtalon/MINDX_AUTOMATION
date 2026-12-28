/**
 * Isolated End-to-End Test Suite for Đợt 3A + Đợt 3B Google Form Backend:
 * - LMS paginated multi-page `-HB` fetcher & fail-closed guardrails (`httpOnlyNoPlaywright`)
 * - Roster conflict detector (homonyms, cross-class main/`-HB`, `INDEPENDENT_COURSES` vs `SHARED_MAKEUP_OBLIGATION`, unverified IDs, >200 cap)
 * - Local simulation (`0` network, `0` browser), `form_dry_run`, and server-locked `production` mode
 * - Real Option A ephemeral Playwright Chromium against local loopback `127.0.0.1` multi-page mock Google Form server
 * - All 8 Next.js API route handlers (`config`, `mappings`, `fetch-lms-students`, `simulate`, `submit`, `history`, `reconcile`, `submissions/[id]/screenshot`)
 *
 * Strictly isolated in `os.tmpdir()` — NEVER touches `data/mindx_bot.db`, `playwright-auth/`, or real Google Forms.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-gf-backend-test-"));
const tempDbPath = path.join(tempRoot, "mindx_bot.db");
const tempPwAuthDir = path.join(tempRoot, "playwright-auth-unused");

process.env.MINDX_DATA_DIR = tempRoot;
process.env.MINDX_DB_PATH = tempDbPath;
process.env.MINDX_PLAYWRIGHT_AUTH_DIR = tempPwAuthDir;
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_GOOGLE_FORM_ALLOW_LOCAL_TEST = "1";
process.env.MINDX_DISABLE_SCHEDULER = "1";
process.env.HEADLESS_MODE = "true";

interface RecordedSubmission {
  formId: string;
  body: Record<string, string>;
}

function buildMultiPageFormHtml(opts: {
  formId: string;
  mode:
    | "normal_custom_confirm"
    | "bare_disappear"
    | "post_submit_login_redirect"
    | "post_submit_captcha"
    | "scroll_stop"
    | "scroll_guard_lock"
    | "scroll_fail"
    | "disabled_submit_stop"
    | "route_abort_stop"
    | "slow_confirm"
    | "network_drop"
    | "duplicate_question"
    | "missing_option"
    | "captcha";
}): string {
  const { formId, mode } = opts;
  const captchaHtml =
    mode === "captcha"
      ? `<iframe src="https://www.google.com/recaptcha/api2/anchor?k=test" title="reCAPTCHA"></iframe>`
      : "";
  const extraDuplicateNameField =
    mode === "duplicate_question"
      ? `
      <div role="listitem" class="q-item">
        <div role="heading" class="M7eMe">Tên của em là? *</div>
        <input type="text" id="dupNameInput" />
      </div>`
      : "";
  const radioOptionHtml =
    mode === "missing_option"
      ? `<div role="radio" tabindex="0" aria-checked="false" aria-label="Học trực tuyến" onclick="selectRadio(this)">Học trực tuyến</div>`
      : `
        <div role="radio" tabindex="0" aria-checked="false" aria-label="Học trực tiếp tại cơ sở" onclick="selectRadio(this)">Học trực tiếp tại cơ sở</div>
        <div role="radio" tabindex="0" aria-checked="false" aria-label="Học trực tuyến" onclick="selectRadio(this)">Học trực tuyến</div>
      `;

  const submitButtonHtml =
    mode === "disabled_submit_stop"
      ? `<button type="button" id="submitBtn" disabled onclick="submitMockForm()">Gửi</button>`
      : `<div role="button" id="submitBtn" tabindex="0" onclick="submitMockForm()">Gửi</div>`;

  return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <title>Mock Google Form - ${formId}</title>
  <style>
    body { font-family: sans-serif; padding: 24px; background: #f8fafc; }
    .q-item { background: #fff; border: 1px solid #cbd5e1; padding: 16px; margin-bottom: 16px; border-radius: 8px; }
    .hidden { display: none !important; }
    [role="listbox"] { border: 1px solid #64748b; padding: 8px 12px; cursor: pointer; display: inline-block; min-width: 280px; background: #fff; }
    [role="option"] { padding: 8px 12px; cursor: pointer; border-bottom: 1px solid #e2e8f0; background: #fff; }
    [role="radio"] { padding: 8px 12px; border: 1px solid #94a3b8; margin: 6px 0; cursor: pointer; }
    [role="radio"][aria-checked="true"] { background: #dcfce7; border-color: #16a34a; font-weight: bold; }
    [role="button"] { display: inline-block; padding: 10px 20px; background: #1d4ed8; color: #fff; cursor: pointer; border-radius: 6px; margin-top: 8px; }
  </style>
</head>
<body>
  ${captchaHtml}
  <div id="form-wrapper">
    <div id="page-1">
      <div role="listitem" class="q-item">
        <div role="heading" class="M7eMe">Tên của em là? *</div>
        <input type="text" id="studentNameInput" />
      </div>
      ${extraDuplicateNameField}
      <div role="listitem" class="q-item">
        <div role="heading" class="M7eMe">Mã lớp của em là? *</div>
        <input type="text" id="classCodeInput" />
      </div>
      <div role="listitem" class="q-item">
        <div role="heading" class="M7eMe">Cơ sở trường MindX mà em đang học *</div>
        <div role="listbox" id="campusListbox" onclick="toggleCampusMenu()">
          <span id="campusSelectedText">Chọn cơ sở</span>
        </div>
        <div id="campusMenu" class="hidden">
          <div role="option" aria-selected="false" onclick="pickCampus(this)">Vũng Tàu - 205A Lê Hồng Phong</div>
          <div role="option" aria-selected="false" onclick="pickCampus(this)">HN - 71 Nguyễn Chí Thanh</div>
          <div role="option" aria-selected="false" onclick="pickCampus(this)">HCM - Phan Văn Trị</div>
        </div>
      </div>
      <div role="button" tabindex="0" onclick="goPage2()">Tiếp</div>
    </div>

    <div id="page-2" class="hidden">
      <div role="listitem" class="q-item">
        <div role="heading" class="M7eMe">Hình thức học hôm nay *</div>
        ${radioOptionHtml}
      </div>
      ${submitButtonHtml}
    </div>
  </div>

  <div id="confirm-slot"></div>

  <script>
    let selectedCampus = "";
    let selectedRadio = "";
    const formMode = "${mode}";

    function toggleCampusMenu() {
      const menu = document.getElementById("campusMenu");
      menu.classList.toggle("hidden");
    }

    function pickCampus(el) {
      selectedCampus = el.textContent.trim();
      document.getElementById("campusSelectedText").textContent = selectedCampus;
      document.querySelectorAll('#campusMenu [role="option"]').forEach((opt) => {
        opt.setAttribute("aria-selected", opt === el ? "true" : "false");
      });
      document.getElementById("campusMenu").classList.add("hidden");
    }

    function selectRadio(el) {
      document.querySelectorAll('[role="radio"]').forEach((r) => {
        r.setAttribute("aria-checked", "false");
      });
      el.setAttribute("aria-checked", "true");
      selectedRadio = el.getAttribute("aria-label") || el.textContent.trim();

      if (formMode === "scroll_stop" || formMode === "scroll_guard_lock") {
        const btn = document.getElementById("submitBtn");
        const parent = btn && btn.parentNode;
        if (btn && parent) {
          setTimeout(() => {
            if (btn.parentNode) btn.parentNode.removeChild(btn);
          }, 300);
          setTimeout(async () => {
            try {
              await fetch("/forms/d/e/${formId}/scroll-trigger", { method: "POST" });
            } catch {}
            parent.appendChild(btn);
          }, 900);
        }
      } else if (formMode === "scroll_fail") {
        const btn = document.getElementById("submitBtn");
        if (btn) {
          setTimeout(() => {
            if (btn.parentNode) btn.parentNode.removeChild(btn);
          }, 300);
        }
      } else if (formMode === "disabled_submit_stop") {
        const btn = document.getElementById("submitBtn");
        setTimeout(() => {
          fetch("/forms/d/e/${formId}/scroll-trigger", { method: "POST" }).catch(() => {});
        }, 180);
        if (btn) {
          setTimeout(() => {
            btn.disabled = false;
          }, 600);
        }
      }
    }

    function goPage2() {
      document.getElementById("page-1").classList.add("hidden");
      document.getElementById("page-2").classList.remove("hidden");
    }

    async function submitMockForm() {
      if (formMode === "route_abort_stop") {
        try {
          await fetch("/forms/d/e/${formId}/scroll-trigger", { method: "POST" });
        } catch {}
      }
      const payload = {
        studentName: document.getElementById("studentNameInput").value,
        classCode: document.getElementById("classCodeInput").value,
        campus: selectedCampus,
        studyMode: selectedRadio,
      };
      const res = await fetch("/forms/d/e/${formId}/formResponse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (formMode === "bare_disappear") {
        document.getElementById("form-wrapper").innerHTML = "";
        return;
      }
      if (formMode === "post_submit_login_redirect") {
        window.location.href = "/ServiceLogin?continue=after_submit";
        return;
      }
      if (formMode === "post_submit_captcha") {
        const fw = document.getElementById("form-wrapper");
        if (fw) fw.style.display = "none";
        document.getElementById("confirm-slot").innerHTML =
          '<div data-captcha-blocked="true"><iframe src="https://www.google.com/recaptcha/api2/anchor?k=post-submit" title="reCAPTCHA"></iframe></div>';
        return;
      }
      if (res.ok) {
        document.getElementById("form-wrapper").classList.add("hidden");
        document.getElementById("confirm-slot").innerHTML =
          '<div class="freebirdFormviewerViewResponseConfirmationMessage">Cảm ơn gia đình MindX Vũng Tàu đã hoàn tất phiếu xác nhận tuần này!</div>' +
          '<a href="/forms/d/e/${formId}/viewform">Gửi ý kiến phản hồi khác</a>';
      }
    }
  </script>
</body>
</html>`;
}

function buildSubstringTrapFormHtml(opts: {
  formId: string;
  includeExactCampusOption: boolean;
}): string {
  const exactOpt = opts.includeExactCampusOption
    ? `<option value="VT">Vũng Tàu - 205A Lê Hồng Phong</option>`
    : "";
  return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <title>Substring Trap Form - ${opts.formId}</title>
  <style>
    .hidden { display: none !important; }
    .q-item { padding: 12px; border: 1px solid #ccc; margin: 8px 0; }
    [role="radio"] { padding: 6px; border: 1px solid #999; cursor: pointer; }
    [role="button"] { display: inline-block; padding: 8px 16px; background: #1d4ed8; color: #fff; cursor: pointer; }
  </style>
</head>
<body>
  <div id="form-wrapper">
    <div id="page-1">
      <div role="listitem" class="q-item">
        <div role="heading" class="M7eMe">Họ tên Phụ huynh (lưu ý: không điền Tên của em là? tại đây) *</div>
        <input type="text" id="parentNameInput" />
      </div>
      <div role="button" tabindex="0" onclick="goPage2()">Tiếp</div>
    </div>
    <div id="page-2" class="hidden">
      <div role="listitem" class="q-item">
        <div role="heading" class="M7eMe">Tên của em là? *</div>
        <input type="text" id="studentNameInput" />
      </div>
      <div role="listitem" class="q-item">
        <div role="heading" class="M7eMe">Mã lớp của em là? *</div>
        <input type="text" id="classCodeInput" />
      </div>
      <div role="listitem" class="q-item">
        <div role="heading" class="M7eMe">Mã cơ sở của em là? *</div>
        <select id="campusSelect">
          <option value="">-- Chọn --</option>
          <option value="VT_OLD">Vũng Tàu - 205A Lê Hồng Phong (Cơ sở cũ)</option>
          ${exactOpt}
        </select>
      </div>
      <div role="listitem" class="q-item">
        <div role="heading" class="M7eMe">Hình thức học hôm nay *</div>
        <div role="radio" tabindex="0" aria-checked="false" aria-label="Học trực tiếp tại cơ sở" onclick="pickRadio(this)">Học trực tiếp tại cơ sở</div>
      </div>
      <div role="button" tabindex="0" onclick="submitTrapForm()">Gửi</div>
    </div>
  </div>
  <div id="confirm-slot"></div>
  <script>
    let selectedRadio = "";
    function goPage2() {
      document.getElementById("page-1").classList.add("hidden");
      document.getElementById("page-2").classList.remove("hidden");
    }
    function pickRadio(el) {
      el.setAttribute("aria-checked", "true");
      selectedRadio = el.getAttribute("aria-label") || "";
    }
    async function submitTrapForm() {
      const sel = document.getElementById("campusSelect");
      const campusLabel = sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].text : "";
      const res = await fetch("/forms/d/e/${opts.formId}/formResponse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          parentName: document.getElementById("parentNameInput").value,
          studentName: document.getElementById("studentNameInput").value,
          classCode: document.getElementById("classCodeInput").value,
          campus: campusLabel,
          studyMode: selectedRadio,
        }),
      });
      if (res.ok) {
        document.getElementById("form-wrapper").classList.add("hidden");
        document.getElementById("confirm-slot").innerHTML =
          '<div class="freebirdFormviewerViewResponseConfirmationMessage">Đã ghi nhận phiếu học viên!</div>';
      }
    }
  </script>
</body>
</html>`;
}

function buildHiddenP1VisibleP2SubmitHtml(formId: string): string {
  return buildMultiPageFormHtml({ formId, mode: "normal_custom_confirm" }).replace(
    'document.getElementById("form-wrapper").classList.add("hidden");',
    'document.querySelector("#page-2 [role=button]").classList.add("hidden");'
  );
}

function startMockGoogleFormServer(): Promise<{
  server: http.Server;
  baseUrl: string;
  submissions: RecordedSubmission[];
  requestCount: () => number;
  resetCounts: () => void;
  setScrollTriggerHandler: (formId: string, handler: (() => void) | null) => void;
  armSlowFormResponseGate: () => { arrived: Promise<void>; release: () => void };
}> {
  const submissions: RecordedSubmission[] = [];
  let totalRequests = 0;
  const scrollTriggerHandlers = new Map<string, () => void>();
  let slowResponseGate: {
    notifyArrived: () => void;
    waitRelease: Promise<void>;
  } | null = null;
  let flakyLoadCount = 0;

  const server = http.createServer((req, res) => {
    totalRequests += 1;
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;

    if (req.method === "GET" && pathname === "/short-form/ok") {
      res.writeHead(302, { Location: "/forms/d/e/form_public_load_data/viewform" });
      res.end();
      return;
    }
    if (req.method === "GET" && pathname === "/short-form/evil") {
      res.writeHead(302, { Location: "https://evil.example.com/forms/d/e/phish/viewform" });
      res.end();
      return;
    }
    if (req.method === "GET" && pathname === "/short-form/login") {
      res.writeHead(302, { Location: "https://accounts.google.com/ServiceLogin" });
      res.end();
      return;
    }
    if (req.method === "GET" && pathname === "/short-form/loop") {
      res.writeHead(302, { Location: "/short-form/loop" });
      res.end();
      return;
    }
    if (req.method === "GET" && pathname === "/short-form/share-params") {
      res.writeHead(302, {
        Location: "/forms/d/e/form_public_load_data/viewform?vc=0&c=0&w=1&flr=0&ouid=123456",
      });
      res.end();
      return;
    }

    if (pathname === "/ServiceLogin") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body>
        <div data-login-wall="true">
          <h1>Đăng nhập để tiếp tục</h1>
          <input type="email" name="identifier" placeholder="Email Google" />
        </div>
      </body></html>`);
      return;
    }

    const scrollTriggerMatch = pathname.match(/^\/forms\/d\/e\/([A-Za-z0-9_-]+)\/scroll-trigger\/?$/);
    if (req.method === "POST" && scrollTriggerMatch) {
      const formId = scrollTriggerMatch[1];
      const handler = scrollTriggerHandlers.get(formId);
      if (handler) {
        handler();
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    const viewMatch = pathname.match(/^\/forms\/d\/e\/([A-Za-z0-9_-]+)\/viewform\/?$/);
    if (req.method === "GET" && viewMatch) {
      const formId = viewMatch[1];
      if (formId === "form_public_load_data") {
        const publicLoadData = [
          null,
          [
            null,
            [
              [101, "Họ và tên giáo viên đứng lớp", null, 2, [[1000, [["Thầy A"], ["Cô B"]], 1]]],
              [102, "Em cảm thấy không khí lớp học hôm nay thế nào?", null, 2, [[10002, [["Vui"], ["Bình thường"]], 1]]],
              [103, "Đánh giá cơ sở vật chất của trung tâm", null, 2, [[10003, [["Tốt"], ["Khá"]], 1]]],
              [104, "Tên của em là? *", null, 0, [[1001, null, 1]]],
              [105, "Mã lớp của em là? *", null, 0, [[1002, null, 1]]],
              [106, "Chuyển trang", null, 8, null],
              [107, "Ảnh minh họa", null, 11, null],
              [108, "Video hướng dẫn", null, 12, null],
              [
                109,
                "Cơ sở trường MindX mà em đang học",
                null,
                3,
                [[1003, [["Vũng Tàu - 205A Lê Hồng Phong"], ["HCM - Phan Văn Trị"]], 1]],
              ],
              [
                110,
                "Hình thức tham dự Demo Day",
                null,
                2,
                [[1004, [["Trực tiếp tại cơ sở"], ["Trực tuyến (Online)"]], 1]],
              ],
              [
                111,
                "Ghi chú thiết bị mang theo (nhiều lựa chọn)",
                null,
                4,
                [[1005, [["Laptop"], ["Sạc"]], 0]],
              ],
            ],
            null,
            null,
            null,
            null,
            null,
            null,
            "Phiếu đăng ký Demo Day hành chính",
          ],
        ];
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html><head><title>Phiếu đăng ký Demo Day</title></head><body><a href="https://accounts.google.com/ServiceLogin?continue=https://docs.google.com/forms/">Sign in to Google to save your progress</a><script>/* FB_PUBLIC_LOAD_DATA_ = */ window.__decoy = [1, 2]; var FB_PUBLIC_LOAD_DATA_ = ${JSON.stringify(publicLoadData)};</script></body></html>`
        );
        return;
      }
      if (formId === "form_503_captcha") {
        res.writeHead(503, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html><body><div class="g-recaptcha" data-captcha-blocked="true"><iframe src="https://www.google.com/recaptcha/api2/anchor?k=503"></iframe></div></body></html>`
        );
        return;
      }
      if (formId === "form_huge_body") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("x".repeat(2 * 1024 * 1024 + 4096));
        return;
      }
      if (formId === "form_flaky_once") {
        flakyLoadCount += 1;
        if (flakyLoadCount === 1) {
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(buildMultiPageFormHtml({ formId, mode: "normal_custom_confirm" }));
        return;
      }
      if (formId === "form_login_wall") {
        res.writeHead(302, { Location: "/ServiceLogin?from=form_login_wall" });
        res.end();
        return;
      }
      if (formId === "form_substring_trap") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(buildSubstringTrapFormHtml({ formId, includeExactCampusOption: true }));
        return;
      }
      if (formId === "form_native_select_substring_only") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(buildSubstringTrapFormHtml({ formId, includeExactCampusOption: false }));
        return;
      }
      if (formId === "form_hidden_p1_visible_p2_on_submit") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(buildHiddenP1VisibleP2SubmitHtml(formId));
        return;
      }
      const modeMap: Record<string, Parameters<typeof buildMultiPageFormHtml>[0]["mode"]> = {
        form_multi_ok: "normal_custom_confirm",
        form_bare_disappear: "bare_disappear",
        form_post_submit_login_redirect: "post_submit_login_redirect",
        form_post_submit_captcha: "post_submit_captcha",
        form_scroll_stop: "scroll_stop",
        form_scroll_guard_lock: "scroll_guard_lock",
        form_scroll_fail: "scroll_fail",
        form_disabled_submit_stop: "disabled_submit_stop",
        form_route_abort_stop: "route_abort_stop",
        form_slow_confirm: "slow_confirm",
        form_network_drop: "network_drop",
        form_duplicate_question: "duplicate_question",
        form_missing_option: "missing_option",
        form_captcha: "captcha",
      };
      const mode = modeMap[formId];
      if (!mode) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildMultiPageFormHtml({ formId, mode }));
      return;
    }

    const respMatch = pathname.match(/^\/forms\/d\/e\/([A-Za-z0-9_-]+)\/formResponse\/?$/);
    if (req.method === "POST" && respMatch) {
      const formId = respMatch[1];
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        if (formId === "form_network_drop") {
          req.socket.destroy();
          return;
        }
        let bodyObj: Record<string, string> = {};
        try {
          bodyObj = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          bodyObj = {};
        }
        const finish = () => {
          submissions.push({ formId, body: bodyObj });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ recorded: true, formId }));
        };
        if (formId === "form_slow_confirm" && slowResponseGate) {
          const gate = slowResponseGate;
          slowResponseGate = null;
          gate.notifyArrived();
          void gate.waitRelease.then(finish);
          return;
        }
        finish();
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind local mock server"));
        return;
      }
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        submissions,
        requestCount: () => totalRequests,
        resetCounts: () => {
          totalRequests = 0;
        },
        setScrollTriggerHandler: (formId, handler) => {
          if (handler) scrollTriggerHandlers.set(formId, handler);
          else scrollTriggerHandlers.delete(formId);
        },
        armSlowFormResponseGate: () => {
          let notifyArrived!: () => void;
          let release!: () => void;
          const arrived = new Promise<void>((r) => {
            notifyArrived = r;
          });
          const waitRelease = new Promise<void>((r) => {
            release = r;
          });
          slowResponseGate = { notifyArrived, waitRelease };
          return { arrived, release };
        },
      });
    });
  });
}

function makeLocalRequest(urlPath: string, init?: RequestInit): Request {
  const url = `http://127.0.0.1:3000${urlPath}`;
  const headers = new Headers(init?.headers || {});
  headers.set("host", "127.0.0.1:3000");
  headers.set("origin", "http://127.0.0.1:3000");
  if (init?.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return new Request(url, { ...init, headers });
}

async function run() {
  const mockServer = await startMockGoogleFormServer();
  let passed = 0;
  const check = (name: string) => {
    passed += 1;
    console.log(`✅ [PASS ${String(passed).padStart(2, "0")}] ${name}`);
  };

  try {
    // Dynamic imports AFTER isolated env vars are set
    const {
      normalizeGoogleFormClassCodes,
      fetchLmsActiveStudentsForGoogleForm,
      detectGoogleFormRosterConflicts,
    } = await import("../src/lib/google-form/lms-roster-fetcher");
    const {
      simulateGoogleFormBatch,
      submitGoogleFormBatch,
      isGoogleFormSubmissionActiveInProcess,
      recoverOrphanedGoogleFormSubmittingRowsIfIdle,
      GOOGLE_FORM_SCREENSHOT_UUID_REGEX,
      isValidPngBuffer,
    } = await import("../src/lib/google-form/form-submitter");
    const { getDb, googleFormRepo } = await import("../src/lib/db/sqlite");
    const {
      checkOutboundDispatchGuard,
      initializeOutboundDispatchGuard,
      lockOutboundDispatchForRestore,
      readDbOutboundWatermarksReadOnly,
      reconcileAndUnlockOutboundDispatch,
      recordOutboundDispatchWatermark,
    } = await import("../src/lib/db/sqlite-backup");
    const {
      computeApprovedBatchSnapshotHash,
      hashRequestIdempotencyKey,
    } = await import("../src/lib/google-form/idempotency");
    const {
      readZaloLocks,
      zaloLockFile,
      zaloLockKey,
    } = await import("../src/lib/google-form/zalo-locks");
    const { toGoogleFormMappingDto, toGoogleFormProfileDto } = await import("../src/lib/db/sqlite");
    const { buildPlannedFieldsForStudent } = await import("../src/lib/google-form/form-submitter");
    const { taskQueue } = await import("../src/lib/queue/task-queue");

    const configRoute = await import("../src/app/api/google-form/config/route");
    const mappingsRoute = await import("../src/app/api/google-form/mappings/route");
    const simulateRoute = await import("../src/app/api/google-form/simulate/route");
    const submitRoute = await import("../src/app/api/google-form/submit/route");
    const historyRoute = await import("../src/app/api/google-form/history/route");
    const reconcileRoute = await import("../src/app/api/google-form/reconcile/route");
    const screenshotRoute = await import(
      "../src/app/api/google-form/submissions/[id]/screenshot/route"
    );

    // =========================================================================
    // T01: Class code normalization
    // =========================================================================
    const normOk = normalizeGoogleFormClassCodes(
      " vt-c4k-jsb16, VT-C4K-JSB16-HB\nvt-c4k-jsb16 ; VT-ROB-ARMB13 "
    );
    assert.equal(normOk.ok, true);
    if (normOk.ok) {
      assert.deepEqual(normOk.classCodes, [
        "VT-C4K-JSB16",
        "VT-C4K-JSB16-HB",
        "VT-ROB-ARMB13",
      ]);
    }
    assert.equal(normalizeGoogleFormClassCodes("").ok, false);
    assert.equal(normalizeGoogleFormClassCodes("../etc/passwd").ok, false);
    assert.equal(normalizeGoogleFormClassCodes("INVALID").ok, false);
    const over30 = Array.from({ length: 31 }, (_, i) => `VT-C4K-JSB${10 + i}`);
    assert.equal(normalizeGoogleFormClassCodes(over30).ok, false);
    check("T01: normalizeGoogleFormClassCodes (NFKC, -HB preserved, dedupe, strict shape, <= 30)");

    // =========================================================================
    // T02: Paginated multi-page `-HB` LMS fetcher + fail-closed checks
    // =========================================================================
    const recordedOptions: Array<{ role: string; noPlaywrightBootstrap?: boolean; pageIndex?: number }> = [];
    const mockLmsOk = {
      async listClasses(
        role: "ADMIN" | "TEACHER",
        payload: Record<string, unknown>,
        options?: { noPlaywrightBootstrap?: boolean }
      ) {
        recordedOptions.push({
          role,
          noPlaywrightBootstrap: options?.noPlaywrightBootstrap,
          pageIndex: Number(payload.pageIndex),
        });
        const pageIndex = Number(payload.pageIndex || 0);
        if (pageIndex === 0) {
          return {
            total: 3,
            data: [
              {
                id: "cls_main_jsb16",
                name: "VT-C4K-JSB16",
                status: "Running",
                centre: { id: "644346f794300678908f79bc", code: "205ALHP", name: "205A LHP" },
              },
              {
                id: "cls_other",
                name: "VT-C4K-JSB160",
                status: "Running",
                centre: { id: "644346f794300678908f79bc", code: "205ALHP", name: "205A LHP" },
              },
            ],
          };
        }
        return {
          total: 3,
          data: [
            {
              id: "cls_hb_jsb16",
              name: "VT-C4K-JSB16-HB",
              status: "Running",
              centre: { id: "644346f794300678908f79bc", code: "205ALHP", name: "205A LHP" },
            },
          ],
        };
      },
      async getClassById(
        role: "ADMIN" | "TEACHER",
        lmsClassId: string,
        options?: { noPlaywrightBootstrap?: boolean }
      ) {
        recordedOptions.push({ role, noPlaywrightBootstrap: options?.noPlaywrightBootstrap });
        if (lmsClassId === "cls_hb_jsb16") {
          return {
            clsPayload: {
              id: "cls_hb_jsb16",
              name: "VT-C4K-JSB16-HB",
              status: "Running",
              course: { id: "course_jsb", name: "JS Basic" },
              centre: { id: "644346f794300678908f79bc", code: "205ALHP" },
              students: [
                { activeInClass: true, student: { id: "stu_hb_1", fullName: "Nguyễn Minh Khôi" } },
                { activeInClass: false, student: { id: "stu_inactive", fullName: "Lê Đã Nghỉ" } },
              ],
            },
          };
        }
        return { clsPayload: null, error: "Not found" };
      },
    };

    const fetchedHb = await fetchLmsActiveStudentsForGoogleForm({
      classCodes: ["VT-C4K-JSB16-HB"],
      role: "TEACHER",
      centerCode: "205ALHP",
      lmsClientOverride: mockLmsOk,
      httpOnlyNoPlaywright: true,
      itemsPerPage: 2,
    });
    assert.equal(fetchedHb.ok, true);
    if (fetchedHb.ok) {
      assert.equal(fetchedHb.students.length, 1);
      assert.equal(fetchedHb.students[0].lmsStudentId, "stu_hb_1");
      assert.equal(fetchedHb.students[0].actualClassId, "cls_hb_jsb16");
      assert.equal(fetchedHb.students[0].actualClassCode, "VT-C4K-JSB16-HB");
      assert.equal(fetchedHb.students[0].obligationClassId, "cls_hb_jsb16");
      assert.equal(fetchedHb.students[0].courseId, "course_jsb");
      assert.equal(fetchedHb.classSummaries[0].inactiveStudentsFilteredOut, 1);
      assert.equal(fetchedHb.classSummaries[0].pagesScanned, 2);
    }
    assert.ok(
      recordedOptions.every((o) => o.role === "TEACHER" && o.noPlaywrightBootstrap === true),
      "Must strictly stay in requested role and pass noPlaywrightBootstrap: true"
    );

    // Duplicate ID across page 0 & page 1 -> fail-closed DUPLICATE_CLASS_ID!
    const dupPageRes = await fetchLmsActiveStudentsForGoogleForm({
      classCodes: ["VT-C4K-JSB16"],
      role: "ADMIN",
      itemsPerPage: 1,
      lmsClientOverride: {
        async listClasses(_role, payload) {
          const p = Number(payload.pageIndex || 0);
          return {
            total: 2,
            data: [
              {
                id: p === 0 ? "cls_dup_A" : "cls_dup_B",
                name: "VT-C4K-JSB16",
                status: "Running",
              },
            ],
          };
        },
        async getClassById() {
          throw new Error("Should not call getClassById when duplicate IDs exist!");
        },
      },
    });
    assert.equal(dupPageRes.ok, false);
    if (!dupPageRes.ok) assert.equal(dupPageRes.code, "DUPLICATE_CLASS_ID");

    // Wrong centre -> fail-closed WRONG_CENTRE
    const wrongCentreRes = await fetchLmsActiveStudentsForGoogleForm({
      classCodes: ["VT-C4K-JSB16-HB"],
      centerCode: "205ALHP",
      lmsClientOverride: {
        async listClasses() {
          return {
            total: 1,
            data: [{ id: "cls_hn", name: "VT-C4K-JSB16-HB", centre: { id: "other_centre", code: "HN71" } }],
          };
        },
        async getClassById() {
          throw new Error("Should fail before getClassById on wrong centre");
        },
      },
    });
    assert.equal(wrongCentreRes.ok, false);
    if (!wrongCentreRes.ok) assert.equal(wrongCentreRes.code, "WRONG_CENTRE");

    // Missing activeInClass boolean -> fail-closed MISSING_ACTIVE_IN_CLASS_FLAG
    const missingFlagRes = await fetchLmsActiveStudentsForGoogleForm({
      classCodes: ["VT-C4K-JSB16"],
      lmsClientOverride: {
        async listClasses() {
          return { total: 1, data: [{ id: "cls_1", name: "VT-C4K-JSB16", status: "Running" }] };
        },
        async getClassById() {
          return {
            clsPayload: {
              id: "cls_1",
              name: "VT-C4K-JSB16",
              status: "Running",
              course: { id: "c1" },
              students: [{ student: { id: "s1", fullName: "Missing Flag" } }],
            },
          };
        },
      },
    });
    assert.equal(missingFlagRes.ok, false);
    if (!missingFlagRes.ok) assert.equal(missingFlagRes.code, "MISSING_ACTIVE_IN_CLASS_FLAG");

    // > 200 students cap -> fail-closed BATCH_LIMIT_EXCEEDED
    const over200Res = await fetchLmsActiveStudentsForGoogleForm({
      classCodes: ["VT-C4K-JSB16"],
      lmsClientOverride: {
        async listClasses() {
          return { total: 1, data: [{ id: "cls_big", name: "VT-C4K-JSB16", status: "Running" }] };
        },
        async getClassById() {
          return {
            clsPayload: {
              id: "cls_big",
              name: "VT-C4K-JSB16",
              status: "Running",
              course: { id: "c1" },
              students: Array.from({ length: 201 }, (_, i) => ({
                activeInClass: true,
                student: { id: `stu_${i}`, fullName: `Học Viên ${i}` },
              })),
            },
          };
        },
      },
    });
    assert.equal(over200Res.ok, false);
    if (!over200Res.ok) assert.equal(over200Res.code, "BATCH_LIMIT_EXCEEDED");
    check(
      "T02: LMS paginated -HB lookup, cross-page duplicate ID fail-closed, httpOnlyNoPlaywright, wrong centre, activeInClass strict filter & >200 cap"
    );

    // =========================================================================
    // T03: Conflict detection (homonym, tone sensitivity, main/-HB overlap, resolutions, >200 cap)
    // =========================================================================
    const over200Conflict = detectGoogleFormRosterConflicts({
      students: Array.from({ length: 201 }, (_, i) => ({
        lmsStudentId: `s_${i}`,
        studentName: `HS ${i}`,
        actualClassId: "c1",
        actualClassCode: "VT-C4K-JSB16",
        obligationClassId: "c1",
        activeInClass: true,
      })),
      formId: "form_multi_ok",
      periodKey: "2026-W52",
    });
    assert.equal(over200Conflict.ok, false);

    // Homonym lock (same tone name, different lmsStudentIds) vs tone-distinct Trần Hà / Trần Hạ
    const homonymRes = detectGoogleFormRosterConflicts({
      students: [
        {
          lmsStudentId: "stu_h1",
          studentName: "Nguyễn Minh An",
          actualClassId: "c1",
          actualClassCode: "VT-C4K-JSB16",
          obligationClassId: "c1",
          activeInClass: true,
        },
        {
          lmsStudentId: "stu_h2",
          studentName: "nguyễn  minh   an",
          actualClassId: "c1",
          actualClassCode: "VT-C4K-JSB16",
          obligationClassId: "c1",
          activeInClass: true,
        },
        {
          lmsStudentId: "stu_t1",
          studentName: "Trần Hà",
          actualClassId: "c1",
          actualClassCode: "VT-C4K-JSB16",
          obligationClassId: "c1",
          activeInClass: true,
        },
        {
          lmsStudentId: "stu_t2",
          studentName: "Trần Hạ",
          actualClassId: "c1",
          actualClassCode: "VT-C4K-JSB16",
          obligationClassId: "c1",
          activeInClass: true,
        },
      ],
      formId: "form_multi_ok",
      periodKey: "2026-W52",
    });
    assert.equal(homonymRes.ok, true);
    assert.equal(homonymRes.hasBlockingConflicts, true);
    assert.deepEqual(homonymRes.blockedRowIndices, [0, 1]);
    assert.equal(homonymRes.conflicts.length, 1);
    assert.equal(homonymRes.conflicts[0].kind, "SAME_NAME_DIFFERENT_STUDENT");

    // Cross-class main vs -HB overlap without resolution -> BLOCKING!
    const crossRows = [
      {
        lmsStudentId: "stu_cross_1",
        studentName: "Phạm Gia Bảo",
        actualClassId: "cls_main",
        actualClassCode: "VT-C4K-JSB16",
        obligationClassId: "cls_main",
        activeInClass: true,
      },
      {
        lmsStudentId: "stu_cross_1",
        studentName: "Phạm Gia Bảo",
        actualClassId: "cls_hb",
        actualClassCode: "VT-C4K-JSB16-HB",
        obligationClassId: "cls_hb",
        activeInClass: true,
      },
    ];
    const crossBlocked = detectGoogleFormRosterConflicts({
      students: crossRows,
      formId: "form_multi_ok",
      periodKey: "2026-W52",
    });
    assert.equal(crossBlocked.hasBlockingConflicts, true);
    assert.equal(crossBlocked.conflicts[0].kind, "SAME_STUDENT_MULTI_CLASS");
    assert.deepEqual(crossBlocked.blockedRowIndices, [0, 1]);

    // Resolved with INDEPENDENT_SUBJECTS alias -> normalized to INDEPENDENT_COURSES, 0 blocking conflicts!
    const crossIndep = detectGoogleFormRosterConflicts({
      students: crossRows,
      formId: "form_multi_ok",
      periodKey: "2026-W52",
      obligationResolutions: [
        {
          lmsStudentId: "stu_cross_1",
          resolutionKind: "INDEPENDENT_SUBJECTS" as any,
          actualClassIds: ["cls_main", "cls_hb"],
        },
      ],
    });
    assert.equal(crossIndep.hasBlockingConflicts, false);

    // Resolved with SAME_OBLIGATION alias on 1 kept makeup row -> obligationClassId set to cls_main, 0 blocking!
    const crossSharedSingle = detectGoogleFormRosterConflicts({
      students: [crossRows[1]],
      formId: "form_multi_ok",
      periodKey: "2026-W52",
      obligationResolutions: [
        {
          lmsStudentId: "stu_cross_1",
          resolutionKind: "SAME_OBLIGATION" as any,
          obligationClassId: "cls_main",
          actualClassIds: ["cls_main", "cls_hb"],
        },
      ],
    });
    assert.equal(crossSharedSingle.hasBlockingConflicts, false);
    assert.equal(crossSharedSingle.resolvedStudents[0].obligationClassId, "cls_main");

    // Missing verified ID -> blocking UNVERIFIED_IDENTITY
    const unverifiedRes = detectGoogleFormRosterConflicts({
      students: [{ studentName: "Edited Manually", actualClassCode: "VT-C4K-JSB16" }],
      formId: "form_multi_ok",
      periodKey: "2026-W52",
    });
    assert.equal(unverifiedRes.hasBlockingConflicts, true);
    assert.equal(unverifiedRes.conflicts[0].kind, "UNVERIFIED_IDENTITY");
    check(
      "T03: Conflict detection (homonym lock, tone preservation, cross-class overlap + INDEPENDENT/SHARED resolutions, unverified identity)"
    );

    // =========================================================================
    // T04: `local_simulation` mode (0 network, 0 browser, empty default formUrl)
    // =========================================================================
    mockServer.resetCounts();
    const studentA = {
      lmsStudentId: "stu_prod_A",
      studentName: "Nguyễn Bảo Ngọc",
      actualClassId: "cls_main_16",
      actualClassCode: "VT-C4K-JSB16",
      obligationClassId: "cls_main_16",
      activeInClass: true,
    };
    const studentB = {
      lmsStudentId: "stu_prod_B",
      studentName: "Lê Hoàng Nam",
      actualClassId: "cls_main_16",
      actualClassCode: "VT-C4K-JSB16",
      obligationClassId: "cls_main_16",
      activeInClass: true,
    };

    const simLocalRes = await simulateRoute.POST(
      makeLocalRequest("/api/google-form/simulate", {
        method: "POST",
        body: JSON.stringify({
          executionMode: "local_simulation",
          periodKey: "2026-W52",
          students: [studentA, studentB],
        }),
      })
    );
    assert.equal(simLocalRes.status, 200);
    assert.equal(simLocalRes.headers.get("cache-control"), "no-store");
    const simLocalJson = await simLocalRes.json();
    assert.equal(simLocalJson.success, true);
    assert.equal(simLocalJson.canApprove, true);
    assert.ok(simLocalJson.approvedSnapshotHash);

    const submitLocalRes = await submitRoute.POST(
      makeLocalRequest("/api/google-form/submit", {
        method: "POST",
        body: JSON.stringify({
          executionMode: "local_simulation",
          periodKey: "2026-W52",
          students: [studentA, studentB],
        }),
      })
    );
    assert.equal(submitLocalRes.status, 200);
    const submitLocalJson = await submitLocalRes.json();
    assert.equal(submitLocalJson.success, true);
    assert.equal(submitLocalJson.batch.status, "COMPLETED");
    assert.equal(submitLocalJson.submissions.length, 2);
    assert.ok(submitLocalJson.submissions.every((s: any) => s.status === "SIMULATED"));
    assert.equal(mockServer.requestCount(), 0, "local_simulation must make 0 network requests!");
    check("T04: local_simulation (0 network calls, 0 browser launches, works on empty formUrl)");

    // =========================================================================
    // T05: Config/Mappings API routes & `outbound_dispatch_guard` HTTP 423 lock
    // =========================================================================
    const cfgGetRes = await configRoute.GET(makeLocalRequest("/api/google-form/config"));
    assert.equal(cfgGetRes.status, 200);
    assert.equal(cfgGetRes.headers.get("cache-control"), "no-store");
    const cfgGetJson = await cfgGetRes.json();
    assert.equal(cfgGetJson.profile.formUrl, "");
    assert.equal(cfgGetJson.mappings.length, 0);
    assert.equal(cfgGetJson.outboundGuardLocked, true);
    assert.equal(cfgGetJson.outboundGuardStatus, "MISSING");

    // Reject forms.gle / insecure URL
    const badUrlRes = await configRoute.PUT(
      makeLocalRequest("/api/google-form/config", {
        method: "PUT",
        body: JSON.stringify({ formUrl: "https://forms.gle/shortened123" }),
      })
    );
    assert.equal(badUrlRes.status, 400);

    // Save mock form_multi_ok URL
    const formMultiUrl = `${mockServer.baseUrl}/forms/d/e/form_multi_ok/viewform`;
    const cfgPutRes = await configRoute.PUT(
      makeLocalRequest("/api/google-form/config", {
        method: "PUT",
        body: JSON.stringify({ formUrl: formMultiUrl }),
      })
    );
    assert.equal(cfgPutRes.status, 200);
    const cfgPutJson = await cfgPutRes.json();
    assert.equal(cfgPutJson.profile.formId, "form_multi_ok");
    assert.equal(cfgPutJson.versionBumped, true);

    // Add 2 administrative mappings (campus alias dropdown "auto" + Page 2 radio)
    const map1Res = await mappingsRoute.POST(
      makeLocalRequest("/api/google-form/mappings", {
        method: "POST",
        body: JSON.stringify({
          question: "Mã cơ sở của em là?",
          fieldType: "select",
          value: "auto",
          sortOrder: 1,
        }),
      })
    );
    assert.equal(map1Res.status, 200);

    const map2Res = await mappingsRoute.POST(
      makeLocalRequest("/api/google-form/mappings", {
        method: "POST",
        body: JSON.stringify({
          question: "Hình thức học hôm nay",
          fieldType: "radio",
          value: "Học trực tiếp tại cơ sở",
          sortOrder: 2,
        }),
      })
    );
    assert.equal(map2Res.status, 200);
    const map2Json = await map2Res.json();
    assert.equal(map2Json.mappings.length, 2);

    // Attempt production submit while outbound_dispatch_guard is MISSING -> HTTP 423!
    const lockedProdRes = await submitRoute.POST(
      makeLocalRequest("/api/google-form/submit", {
        method: "POST",
        body: JSON.stringify({
          executionMode: "production",
          periodKey: "2026-W52",
          students: [studentA],
          confirmApproval: true,
          requestIdempotencyKey: "req-locked-423",
          expectedApprovedSnapshotHash: "dummy",
          waitForCompletion: true,
        }),
      })
    );
    assert.equal(lockedProdRes.status, 423);
    const lockedProdJson = await lockedProdRes.json();
    assert.equal(lockedProdJson.code, "OUTBOUND_DISPATCH_LOCKED");
    assert.equal(mockServer.submissions.length, 0);

    // Explicitly initialize outbound_dispatch_guard
    initializeOutboundDispatchGuard(
      { initializedBy: "test-operator", confirmInitialized: true },
      { dataDir: tempRoot }
    );
    const cfgUnlockedRes = await configRoute.GET(makeLocalRequest("/api/google-form/config"));
    const cfgUnlockedJson = await cfgUnlockedRes.json();
    assert.equal(cfgUnlockedJson.outboundGuardLocked, false);
    assert.equal(cfgUnlockedJson.outboundGuardStatus, "ALLOWED");
    check("T05: Config/Mappings routes & outbound_dispatch_guard HTTP 423 fail-closed lock");

    // =========================================================================
    // T06: `form_dry_run` via real Option A ephemeral Playwright Chromium
    // =========================================================================
    const dryRunRes = await submitGoogleFormBatch({
      executionMode: "form_dry_run",
      periodKey: "2026-W52",
      students: [studentA],
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      waitForCompletion: true,
    });
    assert.equal(dryRunRes.ok, true);
    if (dryRunRes.ok) {
      assert.equal(dryRunRes.batch.status, "COMPLETED");
      assert.equal(dryRunRes.submissions.length, 1);
      assert.equal(dryRunRes.submissions[0].status, "DRY_RUN_OK");
      assert.ok(dryRunRes.submissions[0].screenshotPath, "Dry-run must save stitched evidence PNG");
      assert.ok(
        GOOGLE_FORM_SCREENSHOT_UUID_REGEX.test(path.basename(dryRunRes.submissions[0].screenshotPath!)),
        "Screenshot filename must be UUID.png (0 student names)"
      );
      assert.equal(
        path.basename(dryRunRes.submissions[0].screenshotPath!).includes("Ngọc"),
        false
      );
    }
    assert.equal(mockServer.submissions.length, 0, "form_dry_run MUST NOT click Submit!");
    assert.equal(fs.existsSync(tempPwAuthDir), false, "Option A MUST NEVER touch playwright-auth!");
    check("T06: form_dry_run real Playwright Chromium (multi-page fill + campus alias + stitched PNG + 0 Submit clicks)");

    // =========================================================================
    // T07: `production` full flow + snapshot mismatch + replay/409 + reverse order + hidden lock + screenshot route + 0 PII logs
    // =========================================================================
    const simProd = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [studentA, studentB],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simProd.ok, true);
    assert.equal(simProd.canApprove, true);
    assert.ok(simProd.approvedSnapshotHash);
    const approvedHashAB = simProd.approvedSnapshotHash!;

    // Tampered snapshot hash -> HTTP 409 APPROVED_SNAPSHOT_MISMATCH
    const mismatchRes = await submitRoute.POST(
      makeLocalRequest("/api/google-form/submit", {
        method: "POST",
        body: JSON.stringify({
          executionMode: "production",
          periodKey: "2026-W52",
          students: [studentA, studentB],
          confirmApproval: true,
          requestIdempotencyKey: "req-mismatch-1",
          expectedApprovedSnapshotHash: "0000000000000000000000000000000000000000000000000000000000000000",
          waitForCompletion: true,
        }),
      })
    );
    assert.equal(mismatchRes.status, 409);
    const mismatchJson = await mismatchRes.json();
    assert.equal(mismatchJson.code, "APPROVED_SNAPSHOT_MISMATCH");

    // Valid production submit for [A, B]
    const prodRes = await submitRoute.POST(
      makeLocalRequest("/api/google-form/submit", {
        method: "POST",
        body: JSON.stringify({
          executionMode: "production",
          periodKey: "2026-W52",
          students: [studentA, studentB],
          confirmApproval: true,
          requestIdempotencyKey: "req-prod-AB-v1",
          expectedApprovedSnapshotHash: approvedHashAB,
          waitForCompletion: true,
        }),
      })
    );
    assert.equal(prodRes.status, 200);
    const prodJson = await prodRes.json();
    assert.equal(prodJson.success, true);
    assert.equal(prodJson.replayed, false);
    assert.equal(prodJson.batch.status, "COMPLETED");
    assert.equal(prodJson.submissions.length, 2);
    assert.ok(prodJson.submissions.every((s: any) => s.status === "SUCCESS" && s.confirmationMatched === true && s.httpStatus === 200));
    assert.equal(mockServer.submissions.length, 2);
    assert.equal(mockServer.submissions[0].body.studentName, studentA.studentName);
    assert.equal(mockServer.submissions[0].body.campus, "Vũng Tàu - 205A Lê Hồng Phong");
    assert.equal(mockServer.submissions[0].body.studyMode, "Học trực tiếp tại cơ sở");

    // GET /api/google-form/submit?batchId=...
    const getBatchRes = await submitRoute.GET(
      makeLocalRequest(`/api/google-form/submit?batchId=${encodeURIComponent(prodJson.batch.batchId)}`)
    );
    assert.equal(getBatchRes.status, 200);
    const getBatchJson = await getBatchRes.json();
    assert.equal(getBatchJson.batch.batchId, prodJson.batch.batchId);
    assert.equal(getBatchJson.submissions.length, 2);

    // Double-click Tier-1 exact replay -> replayed: true, same batchId, STILL 2 server submissions!
    const replayRes = await submitRoute.POST(
      makeLocalRequest("/api/google-form/submit", {
        method: "POST",
        body: JSON.stringify({
          executionMode: "production",
          periodKey: "2026-W52",
          students: [studentA, studentB],
          confirmApproval: true,
          requestIdempotencyKey: "req-prod-AB-v1",
          expectedApprovedSnapshotHash: approvedHashAB,
          waitForCompletion: true,
        }),
      })
    );
    assert.equal(replayRes.status, 200);
    const replayJson = await replayRes.json();
    assert.equal(replayJson.replayed, true);
    assert.equal(replayJson.batch.batchId, prodJson.batch.batchId);
    assert.equal(mockServer.submissions.length, 2);

    // Tier-1 conflict: SAME requestIdempotencyKey with DIFFERENT payload -> 409 CONFLICT_DIFFERENT_PAYLOAD
    const studentC = {
      lmsStudentId: "stu_prod_C",
      studentName: "Võ Gia Hân",
      actualClassId: "cls_main_16",
      actualClassCode: "VT-C4K-JSB16",
      obligationClassId: "cls_main_16",
      activeInClass: true,
    };
    const simC = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [studentC],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simC.ok, true);
    if (!simC.ok || !simC.approvedSnapshotHash) throw new Error("simC failed");
    const conflictKeyRes = await submitRoute.POST(
      makeLocalRequest("/api/google-form/submit", {
        method: "POST",
        body: JSON.stringify({
          executionMode: "production",
          periodKey: "2026-W52",
          students: [studentC],
          confirmApproval: true,
          requestIdempotencyKey: "req-prod-AB-v1",
          expectedApprovedSnapshotHash: simC.approvedSnapshotHash,
          waitForCompletion: true,
        }),
      })
    );
    assert.equal(conflictKeyRes.status, 409);
    const conflictKeyJson = await conflictKeyRes.json();
    assert.equal(conflictKeyJson.code, "CONFLICT_DIFFERENT_PAYLOAD");

    // Reversing [A, B] -> [B, A] with a NEW idempotency key -> STILL BLOCKED 409 by per-student lock!
    const reversedRes = await submitRoute.POST(
      makeLocalRequest("/api/google-form/submit", {
        method: "POST",
        body: JSON.stringify({
          executionMode: "production",
          periodKey: "2026-W52",
          students: [studentB, studentA],
          confirmApproval: true,
          requestIdempotencyKey: "req-prod-BA-new-key",
          expectedApprovedSnapshotHash: approvedHashAB, // order-independent hash!
          waitForCompletion: true,
        }),
      })
    );
    assert.equal(reversedRes.status, 409);
    const reversedJson = await reversedRes.json();
    assert.equal(reversedJson.code, "DUPLICATE_LOCKED_SUBMISSION");
    assert.equal(mockServer.submissions.length, 2);

    // Hide history (`DELETE /api/google-form/history`) -> visible count drops to 0, BUT lock stays active!
    const hideRes = await historyRoute.DELETE(makeLocalRequest("/api/google-form/history", { method: "DELETE" }));
    assert.equal(hideRes.status, 200);
    const hideJson = await hideRes.json();
    assert.ok(hideJson.hiddenCount >= 2);

    const histAfterHide = await (await historyRoute.GET(makeLocalRequest("/api/google-form/history"))).json();
    assert.equal(histAfterHide.submissions.length, 0);

    // Re-simulate Student A after hiding history -> STILL blocked by ALREADY_LOCKED_SUBMISSION!
    const simAAfterHide = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [studentA],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simAAfterHide.ok, true);
    if (simAAfterHide.ok) {
      assert.equal(simAAfterHide.canApprove, false);
      assert.ok(
        simAAfterHide.conflicts.some((c) => c.kind === "ALREADY_LOCKED_SUBMISSION"),
        "Hidden production SUCCESS row must still block re-submission!"
      );
    }

    // Evidence screenshot route GET (PNG magic bytes + Cache-Control: no-store) + Traversal 403 + DELETE
    const subAId = prodJson.submissions[0].id as number;
    const shotGetRes = await screenshotRoute.GET(
      makeLocalRequest(`/api/google-form/submissions/${subAId}/screenshot`),
      { params: Promise.resolve({ id: String(subAId) }) }
    );
    assert.equal(shotGetRes.status, 200);
    assert.equal(shotGetRes.headers.get("content-type"), "image/png");
    assert.equal(shotGetRes.headers.get("cache-control"), "no-store");
    const pngBuf = Buffer.from(await shotGetRes.arrayBuffer());
    assert.equal(isValidPngBuffer(pngBuf), true);

    // Tamper a submission row with path traversal -> must return 403!
    const subBId = prodJson.submissions[1].id as number;
    getDb()
      .prepare(`UPDATE google_form_submissions SET screenshotPath = ? WHERE id = ?`)
      .run(path.join(tempRoot, "screenshots", "google-form", "..", "..", "etc", "passwd"), subBId);
    const travRes = await screenshotRoute.GET(
      makeLocalRequest(`/api/google-form/submissions/${subBId}/screenshot`),
      { params: Promise.resolve({ id: String(subBId) }) }
    );
    assert.equal(travRes.status, 403);

    // DELETE valid screenshot -> deletes file & clears DB column
    const shotDelRes = await screenshotRoute.DELETE(
      makeLocalRequest(`/api/google-form/submissions/${subAId}/screenshot`, { method: "DELETE" }),
      { params: Promise.resolve({ id: String(subAId) }) }
    );
    assert.equal(shotDelRes.status, 200);
    const shotAfterDelRes = await screenshotRoute.GET(
      makeLocalRequest(`/api/google-form/submissions/${subAId}/screenshot`),
      { params: Promise.resolve({ id: String(subAId) }) }
    );
    assert.equal(shotAfterDelRes.status, 404);

    // Screenshot error MUST NOT downgrade already-confirmed SUCCESS!
    const prodCRes = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [studentC],
      confirmApproval: true,
      requestIdempotencyKey: "req-prod-C-shot-fail",
      expectedApprovedSnapshotHash: simC.approvedSnapshotHash,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      screenshotFailureInjectForTest: true,
      waitForCompletion: true,
    });
    assert.equal(prodCRes.ok, true);
    if (prodCRes.ok) {
      assert.equal(prodCRes.submissions[0].status, "SUCCESS");
      assert.equal(prodCRes.submissions[0].screenshotPath, null);
    }

    // Verify 0 raw student names in job_logs!
    const allLogs = getDb()
      .prepare(`SELECT message FROM job_logs`)
      .all() as Array<{ message: string }>;
    for (const log of allLogs) {
      for (const name of [studentA.studentName, studentB.studentName, studentC.studentName]) {
        assert.equal(
          log.message.includes(name),
          false,
          `PII LEAK in job_logs: found '${name}' in '${log.message}'`
        );
      }
    }
    check(
      "T07: Production full flow (custom confirmation accepted, double-click replay & 409, [B,A] reverse blocked, hidden lock intact, screenshot route + 403 traversal, screenshot fail keeps SUCCESS, 0 PII in job_logs)"
    );

    // =========================================================================
    // T08: Emergency stop (`stopQueue` + `resumeQueue` via `getQueueStopEpoch`) & `CANCELLED_NOT_STARTED` re-approval
    // =========================================================================
    const studentD = {
      lmsStudentId: "stu_stop_D",
      studentName: "Đặng Minh Đức",
      actualClassId: "cls_main_16",
      actualClassCode: "VT-C4K-JSB16",
      obligationClassId: "cls_main_16",
      activeInClass: true,
    };
    const studentE = {
      lmsStudentId: "stu_stop_E",
      studentName: "Trương Thảo My",
      actualClassId: "cls_main_16",
      actualClassCode: "VT-C4K-JSB16",
      obligationClassId: "cls_main_16",
      activeInClass: true,
    };
    const simDE = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [studentD, studentE],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simDE.ok, true);
    if (!simDE.ok || !simDE.approvedSnapshotHash) throw new Error("simDE failed");

    const stopBatchRes = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [studentD, studentE],
      confirmApproval: true,
      requestIdempotencyKey: "req-stop-DE",
      expectedApprovedSnapshotHash: simDE.approvedSnapshotHash,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      waitForCompletion: true,
      onBeforeStudentForTest: (idx) => {
        if (idx === 1) {
          taskQueue.stopQueue();
        }
      },
    });
    assert.equal(stopBatchRes.ok, true);
    if (stopBatchRes.ok) {
      assert.equal(stopBatchRes.submissions[0].status, "SUCCESS");
      assert.equal(stopBatchRes.submissions[1].status, "CANCELLED_NOT_STARTED");
      assert.equal(stopBatchRes.batch.status, "PARTIAL");
    }

    // Resume queue & re-approve Student E -> MUST SUCCEED (CANCELLED_NOT_STARTED is NOT locked!)
    taskQueue.resumeQueue();
    const simERetry = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [studentE],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simERetry.ok, true);
    if (!simERetry.ok || !simERetry.approvedSnapshotHash) throw new Error("simERetry failed");
    assert.equal(simERetry.canApprove, true);

    const retryERes = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [studentE],
      confirmApproval: true,
      requestIdempotencyKey: "req-retry-E-after-cancel",
      expectedApprovedSnapshotHash: simERetry.approvedSnapshotHash,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      waitForCompletion: true,
    });
    assert.equal(retryERes.ok, true);
    if (retryERes.ok) {
      assert.equal(retryERes.submissions[0].status, "SUCCESS");
    }
    check("T08: Stop Bot mid-batch marks remaining CANCELLED_NOT_STARTED & resume allows re-approval + submission");

    // =========================================================================
    // T09: Adversarial forms (bare disappear -> UNKNOWN, login redirect -> UNKNOWN/LOGIN_REQUIRED,
    //      CAPTCHA -> CAPTCHA_BLOCKED, network drop -> UNKNOWN, duplicate question/missing option -> FAILED, reconcile)
    // =========================================================================
    const setMockForm = async (formId: string) => {
      const url = `${mockServer.baseUrl}/forms/d/e/${formId}/viewform`;
      const res = await configRoute.PUT(
        makeLocalRequest("/api/google-form/config", {
          method: "PUT",
          body: JSON.stringify({ formUrl: url }),
        })
      );
      assert.equal(res.status, 200);
    };

    const runProdSingle = async (
      formId: string,
      stu: typeof studentA,
      reqKey: string,
      timeoutMs = 2000
    ) => {
      await setMockForm(formId);
      const sim = simulateGoogleFormBatch({
        executionMode: "production",
        periodKey: "2026-W52",
        students: [stu],
        allowLocalTestOrigin: true,
        dataDirOverride: tempRoot,
      });
      assert.equal(sim.ok, true);
      if (!sim.ok || !sim.approvedSnapshotHash) throw new Error(`sim failed for ${formId}`);
      return submitGoogleFormBatch({
        executionMode: "production",
        periodKey: "2026-W52",
        students: [stu],
        confirmApproval: true,
        requestIdempotencyKey: reqKey,
        expectedApprovedSnapshotHash: sim.approvedSnapshotHash,
        allowLocalTestOrigin: true,
        headless: true,
        dataDirOverride: tempRoot,
        confirmationTimeoutMs: timeoutMs,
        waitForCompletion: true,
      });
    };

    // 9a: Bare form disappearance (HTTP 200, blank DOM) -> UNKNOWN (locked!)
    const stuBare = { ...studentA, lmsStudentId: "stu_bare_1", studentName: "Phan Văn Tùng" };
    const bareRes = await runProdSingle("form_bare_disappear", stuBare, "req-bare-1", 1500);
    assert.equal(bareRes.ok, true);
    assert.equal(bareRes.submissions[0].status, "UNKNOWN");
    const bareUnknownUuid = bareRes.submissions[0].submissionUuid;

    // 9b: Post-submit login redirect -> UNKNOWN with [LOGIN_REQUIRED]
    const stuPostLogin = { ...studentA, lmsStudentId: "stu_postlogin_1", studentName: "Bùi Thị Lan" };
    const postLoginRes = await runProdSingle(
      "form_post_submit_login_redirect",
      stuPostLogin,
      "req-postlogin-1",
      1500
    );
    assert.equal(postLoginRes.ok, true);
    assert.equal(postLoginRes.submissions[0].status, "UNKNOWN");
    assert.match(postLoginRes.submissions[0].message, /\[LOGIN_REQUIRED\]/);

    // 9c: Network drop right after clicking Submit -> UNKNOWN (locked!)
    const stuDrop = { ...studentA, lmsStudentId: "stu_drop_1", studentName: "Ngô Quang Huy" };
    const dropRes = await runProdSingle("form_network_drop", stuDrop, "req-drop-1", 1500);
    assert.equal(dropRes.ok, true);
    assert.equal(dropRes.submissions[0].status, "UNKNOWN");
    const dropUnknownUuid = dropRes.submissions[0].submissionUuid;

    // Hide history -> GET /api/google-form/history MUST STILL surface unresolvedUnknowns!
    await historyRoute.DELETE(makeLocalRequest("/api/google-form/history", { method: "DELETE" }));
    const histUnknownJson = await (
      await historyRoute.GET(makeLocalRequest("/api/google-form/history"))
    ).json();
    assert.ok(
      histUnknownJson.unresolvedUnknowns.some((u: any) => u.submissionUuid === bareUnknownUuid) &&
        histUnknownJson.unresolvedUnknowns.some((u: any) => u.submissionUuid === dropUnknownUuid),
      "Hidden UNKNOWN rows must remain surfaced in unresolvedUnknowns"
    );

    // Reconcile bareUnknownUuid as RECONCILED_CONFIRMED_SUBMITTED -> SUCCESS (stays locked!)
    const recOkRes = await reconcileRoute.POST(
      makeLocalRequest("/api/google-form/reconcile", {
        method: "POST",
        body: JSON.stringify({
          submissionUuid: bareUnknownUuid,
          resolvedStatus: "RECONCILED_CONFIRMED_SUBMITTED",
          note: "Đã kiểm tra Google Sheet phản hồi xác nhận đã vào dòng 42.",
        }),
      })
    );
    assert.equal(recOkRes.status, 200);
    const recOkJson = await recOkRes.json();
    assert.equal(recOkJson.submission.status, "SUCCESS");

    // Reconcile dropUnknownUuid as RECONCILED_NOT_SUBMITTED -> CANCELLED_NOT_STARTED (unlocked!)
    const recNotSubRes = await reconcileRoute.POST(
      makeLocalRequest("/api/google-form/reconcile", {
        method: "POST",
        body: JSON.stringify({
          submissionUuid: dropUnknownUuid,
          resolvedStatus: "RECONCILED_NOT_SUBMITTED",
          note: "Đã kiểm tra Sheet không có dòng nộp do rớt mạng.",
        }),
      })
    );
    assert.equal(recNotSubRes.status, 200);
    const recNotSubJson = await recNotSubRes.json();
    assert.equal(recNotSubJson.submission.status, "CANCELLED_NOT_STARTED");

    // Verify drop student is now unlocked in simulation!
    await setMockForm("form_network_drop");
    const simDropAfterRec = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuDrop],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simDropAfterRec.ok, true);
    if (simDropAfterRec.ok) assert.equal(simDropAfterRec.canApprove, true);

    // 9d: Pre-submit Login wall -> FAILED [LOGIN_REQUIRED] + cancels remaining rows
    await setMockForm("form_login_wall");
    const stuLogin1 = { ...studentA, lmsStudentId: "stu_lw_1", studentName: "Hồ Anh Khoa" };
    const stuLogin2 = { ...studentA, lmsStudentId: "stu_lw_2", studentName: "Đỗ Gia Linh" };
    const simLw = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuLogin1, stuLogin2],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simLw.ok, true);
    if (!simLw.ok || !simLw.approvedSnapshotHash) throw new Error("simLw failed");
    const lwRes = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuLogin1, stuLogin2],
      confirmApproval: true,
      requestIdempotencyKey: "req-lw-1",
      expectedApprovedSnapshotHash: simLw.approvedSnapshotHash,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      waitForCompletion: true,
    });
    assert.equal(lwRes.ok, true);
    if (lwRes.ok) {
      assert.equal(lwRes.submissions[0].status, "FAILED");
      assert.match(lwRes.submissions[0].message, /\[LOGIN_REQUIRED\]/);
      assert.equal(lwRes.submissions[1].status, "CANCELLED_NOT_STARTED");
    }

    // 9e: CAPTCHA detected -> FAILED [CAPTCHA_BLOCKED] + cancels remaining rows
    await setMockForm("form_captcha");
    const simCap = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuLogin1, stuLogin2],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simCap.ok, true);
    if (!simCap.ok || !simCap.approvedSnapshotHash) throw new Error("simCap failed");
    const capRes = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuLogin1, stuLogin2],
      confirmApproval: true,
      requestIdempotencyKey: "req-cap-1",
      expectedApprovedSnapshotHash: simCap.approvedSnapshotHash,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      waitForCompletion: true,
    });
    assert.equal(capRes.ok, true);
    if (capRes.ok) {
      assert.equal(capRes.submissions[0].status, "FAILED");
      assert.match(capRes.submissions[0].message, /\[CAPTCHA_BLOCKED\]/);
      assert.equal(capRes.submissions[1].status, "CANCELLED_NOT_STARTED");
    }

    // 9f: Duplicate question & missing required option -> FAILED [FORM_STRUCTURE_ERROR] (0 submits!)
    const dupQRes = await runProdSingle("form_duplicate_question", stuLogin1, "req-dupq-1");
    assert.equal(dupQRes.ok, true);
    if (dupQRes.ok) {
      assert.equal(dupQRes.submissions[0].status, "FAILED");
      assert.match(dupQRes.submissions[0].message, /\[FORM_STRUCTURE_ERROR\]/);
    }

    const missOptRes = await runProdSingle("form_missing_option", stuLogin1, "req-missopt-1");
    assert.equal(missOptRes.ok, true);
    if (missOptRes.ok) {
      assert.equal(missOptRes.submissions[0].status, "FAILED");
      assert.match(missOptRes.submissions[0].message, /\[FORM_STRUCTURE_ERROR\]/);
    }
    check(
      "T09: Adversarial forms (bare disappear -> UNKNOWN, login wall/redirect -> LOGIN_REQUIRED/UNKNOWN, CAPTCHA -> CAPTCHA_BLOCKED, network drop -> UNKNOWN, duplicate question/missing option -> FAILED, reconcile route)"
    );

    // =========================================================================
    // T10: Makeup-first cross-class lock across separate batches (`-HB` -> main class blocked!)
    // =========================================================================
    await setMockForm("form_multi_ok");
    const makeupStudentHb = {
      lmsStudentId: "stu_makeup_M",
      studentName: "Tô Minh Khang",
      actualClassId: "cls_hb_99",
      actualClassCode: "VT-C4K-JSB16-HB",
      obligationClassId: "cls_hb_99",
      activeInClass: true,
    };
    const makeupStudentMain = {
      lmsStudentId: "stu_makeup_M",
      studentName: "Tô Minh Khang",
      actualClassId: "cls_main_99",
      actualClassCode: "VT-C4K-JSB16",
      obligationClassId: "cls_main_99",
      activeInClass: true,
    };
    const sharedReso = [
      {
        lmsStudentId: "stu_makeup_M",
        resolutionKind: "SHARED_MAKEUP_OBLIGATION" as const,
        obligationClassId: "cls_main_99",
        actualClassIds: ["cls_main_99", "cls_hb_99"],
      },
    ];

    const simMakeup1 = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [makeupStudentHb],
      obligationResolutions: sharedReso,
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simMakeup1.ok, true);
    if (!simMakeup1.ok || !simMakeup1.approvedSnapshotHash) throw new Error("simMakeup1 failed");
    assert.equal(simMakeup1.previewRows[0].obligationClassId, "cls_main_99");

    const subMakeup1 = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [makeupStudentHb],
      obligationResolutions: sharedReso,
      confirmApproval: true,
      requestIdempotencyKey: "req-makeup-hb-first",
      expectedApprovedSnapshotHash: simMakeup1.approvedSnapshotHash,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      waitForCompletion: true,
    });
    assert.equal(subMakeup1.ok, true);
    if (subMakeup1.ok) {
      assert.equal(subMakeup1.submissions[0].status, "SUCCESS");
      assert.equal(subMakeup1.submissions[0].obligationClassId, "cls_main_99");
      assert.equal(subMakeup1.submissions[0].actualClassId, "cls_hb_99");
    }

    // Now attempting to submit the main class for the same student -> BLOCKED!
    const simMainAfterHb = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [makeupStudentMain],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simMainAfterHb.ok, true);
    if (simMainAfterHb.ok) {
      assert.equal(simMainAfterHb.canApprove, false);
      assert.ok(
        simMainAfterHb.conflicts.some(
          (c) =>
            c.kind === "ALREADY_LOCKED_SUBMISSION" || c.kind === "SAME_STUDENT_MULTI_CLASS"
        )
      );
    }

    check("T10: Cross-class makeup-first shared obligation blocks subsequent main class submission");

    // =========================================================================
    // T11 (P1-1): Async POST /api/google-form/submit (waitForCompletion omitted -> false)
    //             cancelled while queued via stopQueue() -> batch CANCELLED, rows CANCELLED_NOT_STARTED,
    //             requestKey released so retry after resumeQueue() submits for real!
    // =========================================================================
    await setMockForm("form_multi_ok");
    const stuP11 = {
      lmsStudentId: "stu_p11_async",
      studentName: "Huỳnh Minh Nhật",
      actualClassId: "cls_main_16",
      actualClassCode: "VT-C4K-JSB16",
      obligationClassId: "cls_main_16",
      activeInClass: true,
    };
    const simP11 = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuP11],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simP11.ok, true);
    assert.ok(simP11.approvedSnapshotHash);

    let releaseBlocker!: () => void;
    const blockerPromise = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });
    const blockerTaskPromise = taskQueue.enqueue({
      id: "test-blocker-p11",
      jobType: "CUSTOM",
      description: "Blocker task holding queue for P1-1 test",
      execute: async () => {
        await blockerPromise;
        return "unblocked";
      },
    });

    const p11Key = "req-p11-async-stop";
    const asyncSubmitRes = await submitRoute.POST(
      makeLocalRequest("/api/google-form/submit", {
        method: "POST",
        body: JSON.stringify({
          executionMode: "production",
          periodKey: "2026-W52",
          students: [stuP11],
          confirmApproval: true,
          requestIdempotencyKey: p11Key,
          expectedApprovedSnapshotHash: simP11.approvedSnapshotHash,
          // omit waitForCompletion -> async queued path used by UI!
        }),
      })
    );
    assert.equal(asyncSubmitRes.status, 200);
    const asyncSubmitJson = await asyncSubmitRes.json();
    assert.equal(asyncSubmitJson.queued, true);
    const p11BatchId = asyncSubmitJson.batch.batchId as string;

    // Trigger Stop Bot while Google Form batch is still sitting PENDING in the queue
    taskQueue.stopQueue();
    releaseBlocker();
    await blockerTaskPromise;
    await new Promise((r) => setTimeout(r, 100));

    const pollP11Res = await submitRoute.GET(
      makeLocalRequest(`/api/google-form/submit?batchId=${encodeURIComponent(p11BatchId)}`)
    );
    assert.equal(pollP11Res.status, 200);
    const pollP11Json = await pollP11Res.json();
    assert.equal(pollP11Json.batch.status, "CANCELLED");
    assert.ok(pollP11Json.batch.finishedAt, "Cancelled async batch must have finishedAt set");
    assert.equal(pollP11Json.submissions[0].status, "CANCELLED_NOT_STARTED");
    assert.equal(
      googleFormRepo.findRequestKey(hashRequestIdempotencyKey(p11Key)),
      undefined,
      "Request key for CANCELLED 0-started async batch must be released"
    );

    // Resume queue & retry with the EXACT SAME requestIdempotencyKey -> must actually submit!
    taskQueue.resumeQueue();
    const postsBeforeP11Retry = mockServer.submissions.length;
    const retryP11Res = await submitRoute.POST(
      makeLocalRequest("/api/google-form/submit", {
        method: "POST",
        body: JSON.stringify({
          executionMode: "production",
          periodKey: "2026-W52",
          students: [stuP11],
          confirmApproval: true,
          requestIdempotencyKey: p11Key,
          expectedApprovedSnapshotHash: simP11.approvedSnapshotHash,
          waitForCompletion: true,
        }),
      })
    );
    assert.equal(retryP11Res.status, 200);
    const retryP11Json = await retryP11Res.json();
    assert.equal(retryP11Json.replayed, false);
    assert.equal(retryP11Json.submissions[0].status, "SUCCESS");
    assert.equal(mockServer.submissions.length, postsBeforeP11Retry + 1);
    check("T11 (P1-1): Async queued stopQueue cancels batch/rows cleanly, releases requestKey & retry submits for real");

    // =========================================================================
    // T12 (P1-2): POST /api/google-form/submit while queue is stopped -> HTTP 409 QUEUE_STOPPED
    //             with ZERO SQLite writes & retry with SAME requestKey after resume succeeds!
    // =========================================================================
    const stuP12 = {
      lmsStudentId: "stu_p12_stopped",
      studentName: "Mai Gia Khánh",
      actualClassId: "cls_main_16",
      actualClassCode: "VT-C4K-JSB16",
      obligationClassId: "cls_main_16",
      activeInClass: true,
    };
    const simP12 = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuP12],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simP12.ok, true);
    assert.ok(simP12.approvedSnapshotHash);

    const countTable = (table: string): number =>
      Number((getDb().prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt: number }).cnt);

    const batchesBeforeP12 = countTable("google_form_batches");
    const subsBeforeP12 = countTable("google_form_submissions");
    const keysBeforeP12 = countTable("google_form_request_keys");

    taskQueue.stopQueue();
    const p12Key = "req-p12-stopped-queue";
    const stoppedRes = await submitRoute.POST(
      makeLocalRequest("/api/google-form/submit", {
        method: "POST",
        body: JSON.stringify({
          executionMode: "production",
          periodKey: "2026-W52",
          students: [stuP12],
          confirmApproval: true,
          requestIdempotencyKey: p12Key,
          expectedApprovedSnapshotHash: simP12.approvedSnapshotHash,
          waitForCompletion: true,
        }),
      })
    );
    assert.equal(stoppedRes.status, 409);
    const stoppedJson = await stoppedRes.json();
    assert.equal(stoppedJson.code, "QUEUE_STOPPED");
    assert.equal(countTable("google_form_batches"), batchesBeforeP12, "409 QUEUE_STOPPED must write 0 batches");
    assert.equal(countTable("google_form_submissions"), subsBeforeP12, "409 QUEUE_STOPPED must write 0 submissions");
    assert.equal(countTable("google_form_request_keys"), keysBeforeP12, "409 QUEUE_STOPPED must write 0 request keys");

    taskQueue.resumeQueue();
    const postsBeforeP12Retry = mockServer.submissions.length;
    const p12RetryRes = await submitRoute.POST(
      makeLocalRequest("/api/google-form/submit", {
        method: "POST",
        body: JSON.stringify({
          executionMode: "production",
          periodKey: "2026-W52",
          students: [stuP12],
          confirmApproval: true,
          requestIdempotencyKey: p12Key,
          expectedApprovedSnapshotHash: simP12.approvedSnapshotHash,
          waitForCompletion: true,
        }),
      })
    );
    assert.equal(p12RetryRes.status, 200);
    const p12RetryJson = await p12RetryRes.json();
    assert.equal(p12RetryJson.replayed, false);
    assert.equal(p12RetryJson.submissions[0].status, "SUCCESS");
    assert.equal(mockServer.submissions.length, postsBeforeP12Retry + 1);
    check("T12 (P1-2): 409 QUEUE_STOPPED performs 0 SQLite writes & retry with same requestKey submits after resume");

    // =========================================================================
    // T13 (P1-3): 2-page Substring Question Trap + Exact Native <select> Option Matching
    // =========================================================================
    await setMockForm("form_substring_trap");
    const stuP13 = {
      lmsStudentId: "stu_p13_trap",
      studentName: "Nguyễn Học Viên Thật",
      actualClassId: "cls_main_16",
      actualClassCode: "VT-C4K-JSB16",
      obligationClassId: "cls_main_16",
      activeInClass: true,
    };
    const simP13 = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuP13],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simP13.ok, true);
    assert.ok(simP13.approvedSnapshotHash);

    const trapRes = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuP13],
      confirmApproval: true,
      requestIdempotencyKey: "req-p13-trap",
      expectedApprovedSnapshotHash: simP13.approvedSnapshotHash!,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      waitForCompletion: true,
    });
    assert.equal(trapRes.ok, true);
    assert.equal(trapRes.submissions[0].status, "SUCCESS");
    const lastTrapSub = mockServer.submissions[mockServer.submissions.length - 1];
    assert.equal(lastTrapSub.formId, "form_substring_trap");
    assert.equal(lastTrapSub.body.parentName, "", "Page 1 parentName trap input MUST remain empty!");
    assert.equal(lastTrapSub.body.studentName, "Nguyễn Học Viên Thật");
    assert.equal(lastTrapSub.body.classCode, "VT-C4K-JSB16");
    assert.equal(lastTrapSub.body.campus, "Vũng Tàu - 205A Lê Hồng Phong");

    // Native <select> with ONLY substring option ("... (Cơ sở cũ)") -> MUST fail-closed pre-submit!
    await setMockForm("form_native_select_substring_only");
    const simP13SubOnly = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuP13],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simP13SubOnly.ok, true);
    assert.ok(simP13SubOnly.approvedSnapshotHash);
    const postsBeforeSubOnly = mockServer.submissions.length;
    const subOnlyRes = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuP13],
      confirmApproval: true,
      requestIdempotencyKey: "req-p13-select-subonly",
      expectedApprovedSnapshotHash: simP13SubOnly.approvedSnapshotHash!,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      waitForCompletion: true,
    });
    assert.equal(subOnlyRes.ok, true);
    assert.equal(subOnlyRes.submissions[0].status, "FAILED");
    assert.match(subOnlyRes.submissions[0].message, /\[FORM_STRUCTURE_ERROR\]/);
    assert.equal(mockServer.submissions.length, postsBeforeSubOnly, "Must not submit on substring-only <select>!");
    check("T13 (P1-3): 2-page substring question trap skips Page 1 decoy & fills Page 2 real question + exact <select> match");

    // =========================================================================
    // T14 (P2-1): Mid-batch outbound_dispatch_guard TOCTOU lock halts remaining students!
    // =========================================================================
    await setMockForm("form_multi_ok");
    const stuGuard1 = {
      lmsStudentId: "stu_p21_g1",
      studentName: "Lý Gia Bảo",
      actualClassId: "cls_main_16",
      actualClassCode: "VT-C4K-JSB16",
      obligationClassId: "cls_main_16",
      activeInClass: true,
    };
    const stuGuard2 = {
      lmsStudentId: "stu_p21_g2",
      studentName: "Lý Bảo Trân",
      actualClassId: "cls_main_16",
      actualClassCode: "VT-C4K-JSB16",
      obligationClassId: "cls_main_16",
      activeInClass: true,
    };
    const simP21 = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuGuard1, stuGuard2],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simP21.ok, true);
    assert.ok(simP21.approvedSnapshotHash);

    const postsBeforeP21 = mockServer.submissions.length;
    const p21Res = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuGuard1, stuGuard2],
      confirmApproval: true,
      requestIdempotencyKey: "req-p21-midbatch-lock",
      expectedApprovedSnapshotHash: simP21.approvedSnapshotHash!,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      waitForCompletion: true,
      onBeforeStudentForTest: (idx) => {
        if (idx === 1) {
          lockOutboundDispatchForRestore(
            { reason: "Mid-batch DB restore lock test" },
            { dataDir: tempRoot }
          );
        }
      },
    });
    assert.equal(p21Res.ok, true);
    assert.equal(p21Res.submissions[0].status, "SUCCESS");
    assert.equal(p21Res.submissions[1].status, "CANCELLED_NOT_STARTED");
    assert.match(p21Res.submissions[1].message, /\[OUTBOUND_DISPATCH_LOCKED\]/);
    assert.equal(mockServer.submissions.length, postsBeforeP21 + 1, "Second student MUST NOT be submitted once guard locks!");
    assert.equal(
      checkOutboundDispatchGuard(undefined, { dataDir: tempRoot }).status,
      "LOCKED",
      "Guard lock must remain intact after batch exits!"
    );

    // Explicitly reconcile & unlock guard for T15
    reconcileAndUnlockOutboundDispatch(
      {
        reconciledBy: "test-operator",
        confirmReconciled: true,
        watermarks: readDbOutboundWatermarksReadOnly({ dataDir: tempRoot }),
      },
      { dataDir: tempRoot }
    );
    check("T14 (P2-1): Mid-batch outbound_dispatch_guard lock immediately halts remaining rows as CANCELLED_NOT_STARTED & preserves lock");

    // =========================================================================
    // T15 (P3-1): Hidden Page-1 + Visible Page-2 confirmation check & profile-scoped DELETE /mappings
    // =========================================================================
    await setMockForm("form_hidden_p1_visible_p2_on_submit");
    const stuP31 = {
      lmsStudentId: "stu_p31_hidden_first",
      studentName: "Trịnh Quang Minh",
      actualClassId: "cls_main_16",
      actualClassCode: "VT-C4K-JSB16",
      obligationClassId: "cls_main_16",
      activeInClass: true,
    };
    const simP31 = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuP31],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simP31.ok, true);
    assert.ok(simP31.approvedSnapshotHash);

    const p31FormRes = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuP31],
      confirmApproval: true,
      requestIdempotencyKey: "req-p31-visible-p2",
      expectedApprovedSnapshotHash: simP31.approvedSnapshotHash!,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      confirmationTimeoutMs: 1500,
      waitForCompletion: true,
    });
    assert.equal(p31FormRes.ok, true);
    assert.equal(
      p31FormRes.submissions[0].status,
      "UNKNOWN",
      "Visible Page-2 radio controls MUST disqualify confirmation even when Page-1 .first() input is hidden!"
    );

    // Profile-scoped DELETE /api/google-form/mappings
    const defaultProf = googleFormRepo.getActiveProfile()!;
    const secondarySaved = googleFormRepo.saveProfile({
      profileKey: "secondary-audit",
      label: "Biểu mẫu phụ",
      formId: "",
      formUrl: "",
      isActive: false,
    });
    const secMap = googleFormRepo.addMapping({
      profileId: secondarySaved.profile.id,
      question: "Câu hỏi riêng của profile phụ",
      fieldType: "text",
      value: "Giá trị phụ",
    });

    // Attempting to delete secondary mapping while scoped to default profile -> deleted: false!
    const wrongProfDelRes = await mappingsRoute.DELETE(
      makeLocalRequest(
        `/api/google-form/mappings?id=${secMap.id}&profileId=${defaultProf.id}`,
        { method: "DELETE" }
      )
    );
    assert.equal(wrongProfDelRes.status, 200);
    const wrongProfDelJson = await wrongProfDelRes.json();
    assert.equal(wrongProfDelJson.deleted, false);
    assert.equal(googleFormRepo.listMappings(secondarySaved.profile.id).length, 1);

    // Deleting scoped to the actual owning profile -> deleted: true!
    const rightProfDelRes = await mappingsRoute.DELETE(
      makeLocalRequest(
        `/api/google-form/mappings?id=${secMap.id}&profileId=${secondarySaved.profile.id}`,
        { method: "DELETE" }
      )
    );
    assert.equal(rightProfDelRes.status, 200);
    const rightProfDelJson = await rightProfDelRes.json();
    assert.equal(rightProfDelJson.deleted, true);
    assert.equal(googleFormRepo.listMappings(secondarySaved.profile.id).length, 0);
    check("T15 (P3-1): Hidden-Page-1 visible-Page-2 confirmation guard & profile-scoped DELETE /api/google-form/mappings");

    // =========================================================================
    // T16 (BUG #2): Post-submit CAPTCHA immediately stops batch (row 1 UNKNOWN [CAPTCHA_BLOCKED], row 2 CANCELLED_NOT_STARTED, only 1 POST!)
    // =========================================================================
    await setMockForm("form_post_submit_captcha");
    const stuCapPost1 = {
      lmsStudentId: "stu_b2_cap_1",
      studentName: "Nguyễn Hải Đăng",
      actualClassId: "cls_main_16",
      actualClassCode: "VT-C4K-JSB16",
      obligationClassId: "cls_main_16",
      activeInClass: true,
    };
    const stuCapPost2 = {
      lmsStudentId: "stu_b2_cap_2",
      studentName: "Nguyễn Ngọc Diệp",
      actualClassId: "cls_main_16",
      actualClassCode: "VT-C4K-JSB16",
      obligationClassId: "cls_main_16",
      activeInClass: true,
    };
    const simB2 = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuCapPost1, stuCapPost2],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simB2.ok, true);
    assert.ok(simB2.approvedSnapshotHash);

    const postsBeforeB2 = mockServer.submissions.filter(
      (s) => s.formId === "form_post_submit_captcha"
    ).length;
    const b2Res = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuCapPost1, stuCapPost2],
      confirmApproval: true,
      requestIdempotencyKey: "req-bug2-post-captcha",
      expectedApprovedSnapshotHash: simB2.approvedSnapshotHash!,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      confirmationTimeoutMs: 2500,
      waitForCompletion: true,
    });
    assert.equal(b2Res.ok, true);
    const postsAfterB2 = mockServer.submissions.filter(
      (s) => s.formId === "form_post_submit_captcha"
    ).length;
    assert.equal(
      postsAfterB2 - postsBeforeB2,
      1,
      "BUG #2: Post-submit CAPTCHA MUST abort batch immediately so mock server receives ONLY 1 submit POST!"
    );
    assert.equal(b2Res.submissions[0].status, "UNKNOWN");
    assert.match(b2Res.submissions[0].message, /\[CAPTCHA_BLOCKED\]/);
    assert.equal(
      b2Res.submissions[1].status,
      "CANCELLED_NOT_STARTED",
      "BUG #2: Remaining students MUST be marked CANCELLED_NOT_STARTED!"
    );
    assert.match(b2Res.submissions[1].message, /\[CAPTCHA_BLOCKED\]/);
    check("T16 (BUG #2): Post-submit CAPTCHA breaks wait immediately, locks row 1 UNKNOWN [CAPTCHA_BLOCKED] & cancels row 2 with only 1 POST");

    // =========================================================================
    // T17 (BUG #3): Scroll-before-SUBMITTING + re-check stop/guard after scroll + no WATERMARK_LAG on scroll timeout
    // =========================================================================
    // 17a-1: Emergency stop fired DURING submitBtn.scrollIntoViewIfNeeded -> 0 POSTs, CANCELLED_NOT_STARTED, guard stays ALLOWED!
    await setMockForm("form_scroll_stop");
    const stuB3Stop = {
      lmsStudentId: "stu_b3_scroll_stop",
      studentName: "Phạm Minh Quân",
      actualClassId: "cls_main_16",
      actualClassCode: "VT-C4K-JSB16",
      obligationClassId: "cls_main_16",
      activeInClass: true,
    };
    const simB3Stop = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuB3Stop],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simB3Stop.ok, true);
    assert.ok(simB3Stop.approvedSnapshotHash);

    mockServer.setScrollTriggerHandler("form_scroll_stop", () => {
      taskQueue.stopQueue();
    });
    const postsBeforeB3Stop = mockServer.submissions.filter(
      (s) => s.formId === "form_scroll_stop"
    ).length;
    const b3StopRes = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuB3Stop],
      confirmApproval: true,
      requestIdempotencyKey: "req-bug3a-scroll-stop",
      expectedApprovedSnapshotHash: simB3Stop.approvedSnapshotHash!,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      preSubmitDelayMsForTest: 550,
      waitForCompletion: true,
    });
    mockServer.setScrollTriggerHandler("form_scroll_stop", null);
    taskQueue.resumeQueue();
    assert.equal(b3StopRes.ok, true);
    const postsAfterB3Stop = mockServer.submissions.filter(
      (s) => s.formId === "form_scroll_stop"
    ).length;
    assert.equal(
      postsAfterB3Stop - postsBeforeB3Stop,
      0,
      "BUG #3a: Emergency stop during scroll MUST result in 0 POST submits!"
    );
    assert.equal(
      b3StopRes.submissions[0].status,
      "CANCELLED_NOT_STARTED",
      "BUG #3a: Row stopped during scroll MUST be CANCELLED_NOT_STARTED!"
    );
    assert.equal(
      checkOutboundDispatchGuard(undefined, { dataDir: tempRoot }).status,
      "ALLOWED",
      "BUG #3a: Guard MUST stay ALLOWED (no premature watermark bump before scroll)!"
    );

    // 17a-2: Guard lock triggered DURING submitBtn.scrollIntoViewIfNeeded -> 0 POSTs, CANCELLED_NOT_STARTED!
    await setMockForm("form_scroll_guard_lock");
    const stuB3Guard = {
      lmsStudentId: "stu_b3_scroll_guard",
      studentName: "Vũ Khánh Linh",
      actualClassId: "cls_main_16",
      actualClassCode: "VT-C4K-JSB16",
      obligationClassId: "cls_main_16",
      activeInClass: true,
    };
    const simB3Guard = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuB3Guard],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simB3Guard.ok, true);
    assert.ok(simB3Guard.approvedSnapshotHash);

    mockServer.setScrollTriggerHandler("form_scroll_guard_lock", () => {
      lockOutboundDispatchForRestore(
        { reason: "Guard locked during scrollIntoViewIfNeeded test" },
        { dataDir: tempRoot }
      );
    });
    const postsBeforeB3Guard = mockServer.submissions.filter(
      (s) => s.formId === "form_scroll_guard_lock"
    ).length;
    const b3GuardRes = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuB3Guard],
      confirmApproval: true,
      requestIdempotencyKey: "req-bug3a-scroll-guard",
      expectedApprovedSnapshotHash: simB3Guard.approvedSnapshotHash!,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      preSubmitDelayMsForTest: 550,
      waitForCompletion: true,
    });
    mockServer.setScrollTriggerHandler("form_scroll_guard_lock", null);
    assert.equal(b3GuardRes.ok, true);
    assert.equal(
      mockServer.submissions.filter((s) => s.formId === "form_scroll_guard_lock").length -
        postsBeforeB3Guard,
      0,
      "BUG #3a (guard): Guard lock during scroll MUST result in 0 POST submits!"
    );
    assert.equal(b3GuardRes.submissions[0].status, "CANCELLED_NOT_STARTED");
    assert.match(b3GuardRes.submissions[0].message, /\[OUTBOUND_DISPATCH_LOCKED\]/);
    assert.equal(checkOutboundDispatchGuard(undefined, { dataDir: tempRoot }).status, "LOCKED");
    reconcileAndUnlockOutboundDispatch(
      {
        reconciledBy: "test-operator",
        confirmReconciled: true,
        watermarks: readDbOutboundWatermarksReadOnly({ dataDir: tempRoot }),
      },
      { dataDir: tempRoot }
    );
    assert.equal(checkOutboundDispatchGuard(undefined, { dataDir: tempRoot }).status, "ALLOWED");

    // 17b: Scroll timeout/failure before click -> 0 POSTs, row FAILED, guard MUST STAY ALLOWED (NOT WATERMARK_LAG!)
    await setMockForm("form_scroll_fail");
    const stuB3Fail = {
      lmsStudentId: "stu_b3_scroll_fail",
      studentName: "Đinh Tuấn Kiệt",
      actualClassId: "cls_main_16",
      actualClassCode: "VT-C4K-JSB16",
      obligationClassId: "cls_main_16",
      activeInClass: true,
    };
    const simB3Fail = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuB3Fail],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simB3Fail.ok, true);
    assert.ok(simB3Fail.approvedSnapshotHash);

    const postsBeforeB3Fail = mockServer.submissions.filter(
      (s) => s.formId === "form_scroll_fail"
    ).length;
    const b3FailRes = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuB3Fail],
      confirmApproval: true,
      requestIdempotencyKey: "req-bug3b-scroll-fail",
      expectedApprovedSnapshotHash: simB3Fail.approvedSnapshotHash!,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      preSubmitDelayMsForTest: 550,
      submitScrollTimeoutMsForTest: 1500,
      waitForCompletion: true,
    });
    assert.equal(b3FailRes.ok, true);
    assert.equal(
      mockServer.submissions.filter((s) => s.formId === "form_scroll_fail").length -
        postsBeforeB3Fail,
      0,
      "BUG #3b: Scroll timeout MUST result in 0 POST submits!"
    );
    assert.equal(b3FailRes.submissions[0].status, "FAILED");
    assert.equal(
      checkOutboundDispatchGuard(undefined, { dataDir: tempRoot }).status,
      "ALLOWED",
      "BUG #3b: Scroll timeout before click MUST NOT trigger WATERMARK_LAG!"
    );
    check(
      "T17 (BUG #3): Scroll precedes SUBMITTING/watermark bump; stop & guard re-checked post-scroll; scroll failure keeps guard ALLOWED"
    );

    // 17c (#2a): Emergency stop while Submit button waits on actionability (disabled -> re-enabled after 600ms)
    //            MUST abort quickly BEFORE click, 0 POSTs, CANCELLED_NOT_STARTED, guard stays ALLOWED!
    await setMockForm("form_disabled_submit_stop");
    const stuDisabledStop = {
      lmsStudentId: "stu_v69_disabled_stop",
      studentName: "Nguyễn Hải Nam",
      actualClassId: "cls_main_16",
      actualClassCode: "VT-C4K-JSB16",
      obligationClassId: "cls_main_16",
      activeInClass: true,
    };
    const simDisabledStop = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuDisabledStop],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simDisabledStop.ok, true);
    assert.ok(simDisabledStop.approvedSnapshotHash);

    mockServer.setScrollTriggerHandler("form_disabled_submit_stop", () => {
      taskQueue.stopQueue();
    });
    const postsBeforeDisabledStop = mockServer.submissions.filter(
      (s) => s.formId === "form_disabled_submit_stop"
    ).length;
    const disabledStopRes = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuDisabledStop],
      confirmApproval: true,
      requestIdempotencyKey: "req-v69-disabled-stop",
      expectedApprovedSnapshotHash: simDisabledStop.approvedSnapshotHash!,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      waitForCompletion: true,
    });
    mockServer.setScrollTriggerHandler("form_disabled_submit_stop", null);
    taskQueue.resumeQueue();
    assert.equal(disabledStopRes.ok, true);
    assert.equal(
      mockServer.submissions.filter((s) => s.formId === "form_disabled_submit_stop").length -
        postsBeforeDisabledStop,
      0,
      "ITEM #2a: Emergency stop during disabled Submit button wait MUST result in 0 POST submits!"
    );
    assert.equal(
      disabledStopRes.submissions[0].status,
      "CANCELLED_NOT_STARTED",
      "ITEM #2a: Row stopped during disabled Submit button wait MUST be CANCELLED_NOT_STARTED!"
    );
    assert.equal(
      checkOutboundDispatchGuard(undefined, { dataDir: tempRoot }).status,
      "ALLOWED",
      "ITEM #2a: Guard MUST stay ALLOWED!"
    );

    // 17d (#2b+#2c): Emergency stop fires AFTER click, right before POST formResponse leaves browser ->
    //                page.route aborts request -> 0 POSTs, CANCELLED_NOT_STARTED, watermark resynced -> ALLOWED!
    await setMockForm("form_route_abort_stop");
    const stuRouteAbort = {
      lmsStudentId: "stu_v69_route_abort",
      studentName: "Trần Thanh Tú",
      actualClassId: "cls_main_16",
      actualClassCode: "VT-C4K-JSB16",
      obligationClassId: "cls_main_16",
      activeInClass: true,
    };
    const simRouteAbort = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuRouteAbort],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simRouteAbort.ok, true);
    assert.ok(simRouteAbort.approvedSnapshotHash);

    mockServer.setScrollTriggerHandler("form_route_abort_stop", () => {
      taskQueue.stopQueue();
    });
    const postsBeforeRouteAbort = mockServer.submissions.filter(
      (s) => s.formId === "form_route_abort_stop"
    ).length;
    const routeAbortRes = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuRouteAbort],
      confirmApproval: true,
      requestIdempotencyKey: "req-v69-route-abort",
      expectedApprovedSnapshotHash: simRouteAbort.approvedSnapshotHash!,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      confirmationTimeoutMs: 2000,
      waitForCompletion: true,
    });
    mockServer.setScrollTriggerHandler("form_route_abort_stop", null);
    taskQueue.resumeQueue();
    assert.equal(routeAbortRes.ok, true);
    assert.equal(
      mockServer.submissions.filter((s) => s.formId === "form_route_abort_stop").length -
        postsBeforeRouteAbort,
      0,
      "ITEM #2b: page.route MUST abort POST formResponse before leaving browser on stop!"
    );
    assert.equal(
      routeAbortRes.submissions[0].status,
      "CANCELLED_NOT_STARTED",
      "ITEM #2c: Pre-dispatch aborted row MUST be finalized CANCELLED_NOT_STARTED!"
    );
    assert.equal(
      checkOutboundDispatchGuard(undefined, { dataDir: tempRoot }).status,
      "ALLOWED",
      "ITEM #2c: Form watermark MUST be resynced back to live DB (0 WATERMARK_LAG)!"
    );
    check(
      "T17c/d (ITEM #2): Stop during disabled Submit wait & pre-dispatch page.route abort -> 0 POSTs, CANCELLED_NOT_STARTED & guard ALLOWED"
    );

    // =========================================================================
    // T18 (BUG #4): Orphaned SUBMITTING recovery (history/simulate + direct reconcile) & active in-flight 409 guard
    // =========================================================================
    await setMockForm("form_multi_ok");
    const activeProf = googleFormRepo.getActiveProfile()!;
    const makeCrashedSubmittingBatch = (
      students: Array<typeof studentA>,
      suffix: string
    ) => {
      const created = googleFormRepo.createBatchWithRows({
        batch: {
          profileId: activeProf.id,
          formId: "form_multi_ok",
          formUrl: `${mockServer.baseUrl}/forms/d/e/form_multi_ok/viewform`,
          configVersion: activeProf.configVersion,
          periodKey: "2026-W52",
          executionMode: "production",
          approvedSnapshotHash: `crashed-hash-${suffix}`,
          approvedPayloadJson: "{}",
          status: "RUNNING",
        },
        rows: students.map((s) => ({
          actualClassId: s.actualClassId,
          actualClassCode: s.actualClassCode,
          obligationClassId: s.obligationClassId,
          lmsStudentId: s.lmsStudentId,
          studentName: s.studentName,
        })),
      });
      assert.equal(created.ok, true);
      if (!created.ok) throw new Error("Failed to seed crashed batch");
      const trans = googleFormRepo.transitionSubmissionToSubmitting(
        created.submissions[0].submissionUuid
      );
      assert.equal(trans.ok, true);
      const wm = readDbOutboundWatermarksReadOnly({ dataDir: tempRoot });
      recordOutboundDispatchWatermark(
        {
          formSubmissionMaxId: wm.formSubmissionMaxId,
          formSubmissionCount: wm.formSubmissionCount,
          formLastSubmittedAt: new Date().toISOString(),
        },
        { dataDir: tempRoot }
      );
      return created;
    };

    // 18a: Crash recovery via GET /history -> SUBMITTING becomes UNKNOWN, sibling PENDING -> CANCELLED_NOT_STARTED,
    //      duplicate lock stays active, reconcile succeeds (200) & resyncs watermark + unlocks re-approval!
    const stuOrphanA1 = {
      ...studentA,
      lmsStudentId: "stu_b4_orphan_a1",
      studentName: "Lê Minh Triết",
    };
    const stuOrphanA2 = {
      ...studentA,
      lmsStudentId: "stu_b4_orphan_a2",
      studentName: "Lê Bảo Hân",
    };
    const crashedA = makeCrashedSubmittingBatch([stuOrphanA1, stuOrphanA2], "a");

    const histAfterCrashA = await (
      await historyRoute.GET(makeLocalRequest("/api/google-form/history"))
    ).json();
    assert.equal(histAfterCrashA.success, true);
    assert.ok(
      histAfterCrashA.unresolvedUnknowns.some(
        (u: any) =>
          u.submissionUuid === crashedA.submissions[0].submissionUuid && u.status === "UNKNOWN"
      ),
      "BUG #4a: GET /history MUST recover orphaned SUBMITTING row to UNKNOWN!"
    );
    const crashedARow2 = googleFormRepo.getSubmissionByUuid(
      crashedA.submissions[1].submissionUuid
    );
    assert.equal(
      crashedARow2?.status,
      "CANCELLED_NOT_STARTED",
      "BUG #4a: Leftover PENDING sibling of crashed batch MUST become CANCELLED_NOT_STARTED!"
    );
    const crashedABatchAfter = googleFormRepo.getBatch(crashedA.batch.batchId);
    assert.equal(crashedABatchAfter?.status, "PARTIAL");
    assert.ok(crashedABatchAfter?.finishedAt);

    // Duplicate lock MUST still block re-approval while UNKNOWN!
    const simOrphanA1Locked = await (
      await simulateRoute.POST(
        makeLocalRequest("/api/google-form/simulate", {
          method: "POST",
          body: JSON.stringify({
            executionMode: "production",
            periodKey: "2026-W52",
            students: [stuOrphanA1],
          }),
        })
      )
    ).json();
    assert.equal(simOrphanA1Locked.canApprove, false);
    assert.ok(
      simOrphanA1Locked.conflicts.some((c: any) => c.kind === "ALREADY_LOCKED_SUBMISSION")
    );

    // Reconcile recovered UNKNOWN row as NOT_SUBMITTED -> 200, watermark resynced, re-approval unlocked!
    const recOrphanA1 = await reconcileRoute.POST(
      makeLocalRequest("/api/google-form/reconcile", {
        method: "POST",
        body: JSON.stringify({
          submissionUuid: crashedA.submissions[0].submissionUuid,
          resolvedStatus: "RECONCILED_NOT_SUBMITTED",
          note: "Kiểm tra Google Sheet không có phản hồi sau sự cố tắt máy đột ngột.",
        }),
      })
    );
    assert.equal(recOrphanA1.status, 200);
    assert.equal(
      checkOutboundDispatchGuard(undefined, { dataDir: tempRoot }).status,
      "ALLOWED",
      "BUG #4a: Watermark MUST resync to ALLOWED after manual reconcile to CANCELLED_NOT_STARTED!"
    );
    const simOrphanA1Unlocked = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuOrphanA1],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simOrphanA1Unlocked.ok, true);
    if (simOrphanA1Unlocked.ok) assert.equal(simOrphanA1Unlocked.canApprove, true);

    // 18b: Direct POST /api/google-form/reconcile on an orphaned SUBMITTING row right after crash (no prior history call!)
    const stuOrphanB1 = {
      ...studentA,
      lmsStudentId: "stu_b4_orphan_b1",
      studentName: "Trần Quốc Bảo",
    };
    const crashedB1 = makeCrashedSubmittingBatch([stuOrphanB1], "b1");
    const directRecB1 = await reconcileRoute.POST(
      makeLocalRequest("/api/google-form/reconcile", {
        method: "POST",
        body: JSON.stringify({
          submissionUuid: crashedB1.submissions[0].submissionUuid,
          resolvedStatus: "FAILED",
          note: "Xác nhận trực tiếp bản ghi SUBMITTING mồ côi chưa vào Google Form.",
        }),
      })
    );
    assert.equal(
      directRecB1.status,
      200,
      "BUG #4b: Direct POST /reconcile on orphaned SUBMITTING row MUST return 200 (not 409 deadlock)!"
    );
    const directRecB1Json = await directRecB1.json();
    assert.equal(directRecB1Json.submission.status, "FAILED");
    assert.equal(checkOutboundDispatchGuard(undefined, { dataDir: tempRoot }).status, "ALLOWED");

    // 18b-2: Explicit recovery SUBMITTING -> UNKNOWN via POST /reconcile, while UNKNOWN -> UNKNOWN is rejected!
    const stuOrphanB2 = {
      ...studentA,
      lmsStudentId: "stu_b4_orphan_b2",
      studentName: "Trần Bảo Châu",
    };
    const crashedB2 = makeCrashedSubmittingBatch([stuOrphanB2], "b2");
    const recoverOnlyB2 = await reconcileRoute.POST(
      makeLocalRequest("/api/google-form/reconcile", {
        method: "POST",
        body: JSON.stringify({
          submissionUuid: crashedB2.submissions[0].submissionUuid,
          resolvedStatus: "UNKNOWN",
          note: "Khôi phục dòng treo sau khởi động lại máy chủ để đối chiếu.",
        }),
      })
    );
    assert.equal(recoverOnlyB2.status, 200);
    const recoverOnlyB2Json = await recoverOnlyB2.json();
    assert.equal(recoverOnlyB2Json.submission.status, "UNKNOWN");
    const rejectUnknownToUnknown = await reconcileRoute.POST(
      makeLocalRequest("/api/google-form/reconcile", {
        method: "POST",
        body: JSON.stringify({
          submissionUuid: crashedB2.submissions[0].submissionUuid,
          resolvedStatus: "UNKNOWN",
          note: "Thử giữ nguyên UNKNOWN phải bị từ chối.",
        }),
      })
    );
    assert.ok(
      rejectUnknownToUnknown.status === 400 || rejectUnknownToUnknown.status === 409,
      "UNKNOWN -> UNKNOWN must be rejected with 400 or 409"
    );
    const finishB2 = await reconcileRoute.POST(
      makeLocalRequest("/api/google-form/reconcile", {
        method: "POST",
        body: JSON.stringify({
          submissionUuid: crashedB2.submissions[0].submissionUuid,
          resolvedStatus: "SUCCESS",
          note: "Đã thấy dòng nộp trên Google Sheet.",
        }),
      })
    );
    assert.equal(finishB2.status, 200);

    // 18c: Actively in-flight SUBMITTING row MUST STILL return 409 on reconcile & MUST NOT be touched by recovery!
    await setMockForm("form_slow_confirm");
    const stuInFlight = {
      ...studentA,
      lmsStudentId: "stu_b4_inflight_c1",
      studentName: "Hoàng Gia Minh",
    };
    const simInFlight = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuInFlight],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simInFlight.ok, true);
    assert.ok(simInFlight.approvedSnapshotHash);

    const slowGate = mockServer.armSlowFormResponseGate();
    const inFlightPromise = submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuInFlight],
      confirmApproval: true,
      requestIdempotencyKey: "req-bug4c-inflight",
      expectedApprovedSnapshotHash: simInFlight.approvedSnapshotHash!,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      waitForCompletion: true,
    });

    await slowGate.arrived;
    // At this exact instant, stuInFlight is actively SUBMITTING in-process!
    const activeSubs = googleFormRepo.listSubmissions({
      formId: "form_slow_confirm",
      status: "SUBMITTING",
      includeHidden: true,
      limit: 10,
    });
    assert.equal(activeSubs.length, 1, "Expected 1 actively in-flight SUBMITTING row");
    const activeUuid = activeSubs[0].submissionUuid;
    assert.equal(
      isGoogleFormSubmissionActiveInProcess(activeUuid),
      true,
      "BUG #4c: Active in-flight submissionUuid MUST be reported active in process!"
    );

    // Direct recovery call & GET /history MUST NOT recover active SUBMITTING row!
    const activeRecoveryRes = recoverOrphanedGoogleFormSubmittingRowsIfIdle();
    assert.equal(
      activeRecoveryRes.recoveredSubmissions.some((s) => s.submissionUuid === activeUuid),
      false,
      "BUG #4c: recoverOrphanedGoogleFormSubmittingRowsIfIdle MUST NOT touch active SUBMITTING row!"
    );
    const histWhileActive = await (
      await historyRoute.GET(makeLocalRequest("/api/google-form/history?formId=form_slow_confirm"))
    ).json();
    assert.equal(histWhileActive.success, true);
    assert.equal(
      googleFormRepo.getSubmissionByUuid(activeUuid)?.status,
      "SUBMITTING",
      "BUG #4c: Active in-flight SUBMITTING row MUST NOT be recovered by GET /history!"
    );

    // Calling POST /reconcile while actively SUBMITTING MUST return 409 (both manual status and UNKNOWN)!
    const recWhileActive = await reconcileRoute.POST(
      makeLocalRequest("/api/google-form/reconcile", {
        method: "POST",
        body: JSON.stringify({
          submissionUuid: activeUuid,
          resolvedStatus: "CANCELLED_NOT_STARTED",
          note: "Không được phép đối chiếu khi đang gửi!",
        }),
      })
    );
    assert.equal(
      recWhileActive.status,
      409,
      "BUG #4c: POST /reconcile on actively in-flight SUBMITTING row MUST return 409!"
    );
    const recUnknownWhileActive = await reconcileRoute.POST(
      makeLocalRequest("/api/google-form/reconcile", {
        method: "POST",
        body: JSON.stringify({
          submissionUuid: activeUuid,
          resolvedStatus: "UNKNOWN",
          note: "Không được phép khôi phục khi đang gửi!",
        }),
      })
    );
    assert.equal(recUnknownWhileActive.status, 409);

    slowGate.release();
    const inFlightDone = await inFlightPromise;
    assert.equal(inFlightDone.ok, true);
    assert.equal(inFlightDone.submissions[0].status, "SUCCESS");
    assert.equal(
      isGoogleFormSubmissionActiveInProcess(activeUuid),
      false,
      "BUG #4c: Active submissionUuid MUST be cleared in finally after completion!"
    );
    check(
      "T18 (BUG #4): Orphaned SUBMITTING recovers cleanly via history/simulate/direct-reconcile while active in-flight row stays protected (409)"
    );

    // =========================================================================
    // T19 (BUG #5): Repeated LMS `listClasses` page MUST fail-closed with PAGINATION_INCOMPLETE!
    // =========================================================================
    const repeatedPageRes = await fetchLmsActiveStudentsForGoogleForm({
      classCodes: ["VT-C4K-JSB16"],
      role: "TEACHER",
      itemsPerPage: 1,
      lmsClientOverride: {
        async listClasses() {
          // Simulates broken pagination: total = 2, page 0 = [id1], page 1 = [id1] (repeated!)
          return {
            total: 2,
            data: [
              {
                id: "cls_rep_same_id",
                name: "VT-C4K-JSB16",
                status: "Running",
              },
            ],
          };
        },
        async getClassById() {
          throw new Error("BUG #5: Must fail-closed before calling getClassById on repeated page!");
        },
      },
    });
    assert.equal(
      repeatedPageRes.ok,
      false,
      "BUG #5: Repeated page (total: 2, page 0=[id1], page 1=[id1]) MUST NOT return ok: true!"
    );
    if (!repeatedPageRes.ok) {
      assert.equal(repeatedPageRes.code, "PAGINATION_INCOMPLETE");
    }

    // Same ID repeated within page 0 when total > unique count -> MUST fail-closed PAGINATION_INCOMPLETE!
    const intraPageDupRes = await fetchLmsActiveStudentsForGoogleForm({
      classCodes: ["VT-C4K-JSB16"],
      role: "TEACHER",
      itemsPerPage: 2,
      lmsClientOverride: {
        async listClasses() {
          return {
            total: 2,
            data: [
              { id: "cls_intra_1", name: "VT-C4K-JSB16", status: "Running" },
              { id: "cls_intra_1", name: "VT-C4K-JSB16", status: "Running" },
            ],
          };
        },
        async getClassById() {
          throw new Error("Must fail-closed when unique count < total!");
        },
      },
    });
    assert.equal(intraPageDupRes.ok, false);
    if (!intraPageDupRes.ok) {
      assert.equal(intraPageDupRes.code, "PAGINATION_INCOMPLETE");
    }

    // Normal multi-page unique pagination MUST still succeed!
    const normalMultiPageRes = await fetchLmsActiveStudentsForGoogleForm({
      classCodes: ["VT-C4K-JSB16"],
      role: "TEACHER",
      itemsPerPage: 2,
      lmsClientOverride: {
        async listClasses(_role, payload) {
          const p = Number(payload.pageIndex || 0);
          if (p === 0) {
            return {
              total: 3,
              data: [
                { id: "cls_mp_other1", name: "VT-C4K-JSB160", status: "Running" },
                { id: "cls_mp_other2", name: "VT-C4K-JSB161", status: "Running" },
              ],
            };
          }
          return {
            total: 3,
            data: [{ id: "cls_mp_target", name: "VT-C4K-JSB16", status: "Running" }],
          };
        },
        async getClassById(_role, id) {
          assert.equal(id, "cls_mp_target");
          return {
            clsPayload: {
              id: "cls_mp_target",
              name: "VT-C4K-JSB16",
              status: "Running",
              course: { id: "course_jsb", name: "JS Basic" },
              students: [
                { activeInClass: true, student: { id: "stu_mp_1", fullName: "Nguyễn Minh Khôi" } },
              ],
            },
          };
        },
      },
    });
    assert.equal(normalMultiPageRes.ok, true);
    if (normalMultiPageRes.ok) {
      assert.equal(normalMultiPageRes.students.length, 1);
      assert.equal(normalMultiPageRes.classSummaries[0].pagesScanned, 2);
    }
    check(
      "T19 (BUG #5): Repeated LMS listClasses page fails-closed with PAGINATION_INCOMPLETE while normal multi-page unique pagination succeeds"
    );

    // =========================================================================
    // T20 (ITEM #4): Fail-closed when outbound_dispatch_guard.json write fails BEFORE Submit!
    // =========================================================================
    await setMockForm("form_multi_ok");
    const stuGuardFail1 = {
      ...studentA,
      lmsStudentId: "stu_v69_guard_fail_1",
      studentName: "Bùi Gia Hưng",
    };
    const stuGuardFail2 = {
      ...studentA,
      lmsStudentId: "stu_v69_guard_fail_2",
      studentName: "Bùi Gia Nhi",
    };
    const simGuardFail = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuGuardFail1, stuGuardFail2],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simGuardFail.ok, true);
    assert.ok(simGuardFail.approvedSnapshotHash);

    const guardFilePath = path.join(tempRoot, "config", "outbound_dispatch_guard.json");
    const guardContentBefore = fs.readFileSync(guardFilePath, "utf8");
    const postsBeforeGuardFail = mockServer.submissions.length;

    // Make guard file read-only so atomic replace/rename fails on disk (real OS write failure!)
    fs.chmodSync(guardFilePath, 0o444);
    let guardFailRes: Awaited<ReturnType<typeof submitGoogleFormBatch>>;
    try {
      guardFailRes = await submitGoogleFormBatch({
        executionMode: "production",
        periodKey: "2026-W52",
        students: [stuGuardFail1, stuGuardFail2],
        confirmApproval: true,
        requestIdempotencyKey: "req-v69-guard-write-fail",
        expectedApprovedSnapshotHash: simGuardFail.approvedSnapshotHash!,
        allowLocalTestOrigin: true,
        headless: true,
        dataDirOverride: tempRoot,
        waitForCompletion: true,
      });
    } finally {
      fs.chmodSync(guardFilePath, 0o666);
    }

    assert.equal(guardFailRes.ok, true);
    assert.equal(
      mockServer.submissions.length,
      postsBeforeGuardFail,
      "ITEM #4: Guard write failure before click MUST result in 0 POST submits!"
    );
    assert.equal(
      guardFailRes.submissions[0].status,
      "FAILED",
      "ITEM #4: Row 1 MUST fail-closed as FAILED when guard write fails!"
    );
    assert.match(guardFailRes.submissions[0].message, /\[OUTBOUND_GUARD_WRITE_FAILED\]/);
    assert.equal(
      guardFailRes.submissions[1].status,
      "CANCELLED_NOT_STARTED",
      "ITEM #4: Remaining rows MUST be CANCELLED_NOT_STARTED!"
    );
    assert.equal(
      fs.readFileSync(guardFilePath, "utf8"),
      guardContentBefore,
      "ITEM #4: Guard file must remain unchanged on failed write!"
    );
    assert.equal(
      checkOutboundDispatchGuard(undefined, { dataDir: tempRoot }).status,
      "ALLOWED",
      "ITEM #4: Guard remains ALLOWED once writable again (0 drift)!"
    );
    check(
      "T20 (ITEM #4): Fail-closed on outbound_dispatch_guard.json write failure before Submit -> 0 POSTs, FAILED [OUTBOUND_GUARD_WRITE_FAILED], remaining cancelled"
    );

    // =========================================================================
    // T21 (ITEM #7): Cross-process DB lease protects active batch from recovery & reconcile 409;
    //                recovers cleanly once lease expires or ownerPid is dead!
    // =========================================================================
    const stuLeaseLive1 = {
      ...studentA,
      lmsStudentId: "stu_v69_lease_1",
      studentName: "Đoàn Quốc Anh",
    };
    const stuLeaseLive2 = {
      ...studentA,
      lmsStudentId: "stu_v69_lease_2",
      studentName: "Đoàn Phương Vy",
    };
    const liveLeasedBatch = makeCrashedSubmittingBatch([stuLeaseLive1, stuLeaseLive2], "lease-live");
    const futureLeaseIso = new Date(Date.now() + 60_000).toISOString();
    const nowLeaseIso = new Date().toISOString();
    getDb()
      .prepare(
        `UPDATE google_form_batches
         SET ownerId = ?, ownerPid = ?, leaseExpiresAt = ?, heartbeatAt = ?
         WHERE batchId = ?`
      )
      .run("other-proc-owner", process.pid, futureLeaseIso, nowLeaseIso, liveLeasedBatch.batch.batchId);

    // Live cross-process lease -> GET /history MUST NOT recover it, and POST /reconcile MUST return 409!
    const histWithLiveLease = await (
      await historyRoute.GET(makeLocalRequest("/api/google-form/history"))
    ).json();
    assert.equal(histWithLiveLease.success, true);
    assert.equal(
      googleFormRepo.getSubmissionByUuid(liveLeasedBatch.submissions[0].submissionUuid)?.status,
      "SUBMITTING",
      "ITEM #7: Active cross-process lease MUST protect SUBMITTING row from recovery!"
    );
    assert.equal(
      googleFormRepo.getSubmissionByUuid(liveLeasedBatch.submissions[1].submissionUuid)?.status,
      "PENDING",
      "ITEM #7: Active cross-process lease MUST protect sibling PENDING row!"
    );
    assert.equal(
      googleFormRepo.getBatch(liveLeasedBatch.batch.batchId)?.status,
      "RUNNING",
      "ITEM #7: Active cross-process lease MUST keep batch RUNNING!"
    );
    const recLiveLease = await reconcileRoute.POST(
      makeLocalRequest("/api/google-form/reconcile", {
        method: "POST",
        body: JSON.stringify({
          submissionUuid: liveLeasedBatch.submissions[0].submissionUuid,
          resolvedStatus: "CANCELLED_NOT_STARTED",
          note: "Không được đối chiếu lô của tiến trình khác đang giữ lease!",
        }),
      })
    );
    assert.equal(
      recLiveLease.status,
      409,
      "ITEM #7: POST /reconcile MUST return 409 while another alive process holds non-expired lease!"
    );

    // Expire the lease -> GET /history MUST recover cleanly!
    const pastLeaseIso = new Date(Date.now() - 5_000).toISOString();
    getDb()
      .prepare(`UPDATE google_form_batches SET leaseExpiresAt = ? WHERE batchId = ?`)
      .run(pastLeaseIso, liveLeasedBatch.batch.batchId);

    await historyRoute.GET(makeLocalRequest("/api/google-form/history"));
    assert.equal(
      googleFormRepo.getSubmissionByUuid(liveLeasedBatch.submissions[0].submissionUuid)?.status,
      "UNKNOWN",
      "ITEM #7: Expired lease MUST allow SUBMITTING -> UNKNOWN recovery!"
    );
    assert.equal(
      googleFormRepo.getSubmissionByUuid(liveLeasedBatch.submissions[1].submissionUuid)?.status,
      "CANCELLED_NOT_STARTED",
      "ITEM #7: Expired lease MUST cancel leftover PENDING sibling!"
    );
    const recoveredExpiredBatch = googleFormRepo.getBatch(liveLeasedBatch.batch.batchId) as any;
    assert.equal(recoveredExpiredBatch?.status, "PARTIAL");
    assert.equal(recoveredExpiredBatch?.ownerId ?? null, null);
    assert.equal(recoveredExpiredBatch?.leaseExpiresAt ?? null, null);

    // Dead PID with future lease -> GET /history MUST immediately recover!
    const stuLeaseDead1 = {
      ...studentA,
      lmsStudentId: "stu_v69_lease_dead_1",
      studentName: "Lương Gia Bảo",
    };
    const stuLeaseDead2 = {
      ...studentA,
      lmsStudentId: "stu_v69_lease_dead_2",
      studentName: "Lương Minh Anh",
    };
    const deadPidBatch = makeCrashedSubmittingBatch([stuLeaseDead1, stuLeaseDead2], "lease-dead");
    getDb()
      .prepare(
        `UPDATE google_form_batches
         SET ownerId = ?, ownerPid = ?, leaseExpiresAt = ?, heartbeatAt = ?
         WHERE batchId = ?`
      )
      .run("dead-proc-owner", 999999, futureLeaseIso, nowLeaseIso, deadPidBatch.batch.batchId);

    await historyRoute.GET(makeLocalRequest("/api/google-form/history"));
    assert.equal(
      googleFormRepo.getSubmissionByUuid(deadPidBatch.submissions[0].submissionUuid)?.status,
      "UNKNOWN",
      "ITEM #7: Dead ownerPid MUST allow immediate recovery even with future leaseExpiresAt!"
    );
    assert.equal(
      googleFormRepo.getSubmissionByUuid(deadPidBatch.submissions[1].submissionUuid)?.status,
      "CANCELLED_NOT_STARTED"
    );
    assert.equal(googleFormRepo.getBatch(deadPidBatch.batch.batchId)?.status, "PARTIAL");
    check(
      "T21 (ITEM #7): Cross-process DB lease protects active batch (409 on reconcile) & recovers on expiry or dead PID"
    );

    // =========================================================================
    // T22 (ITEM #8): Crash recovery for RUNNING/APPROVED batches with PENDING rows & 0 SUBMITTING!
    // =========================================================================
    // 22a: Crash between students -> RUNNING batch with row 1 SUCCESS, row 2 PENDING, 0 SUBMITTING, no lease
    const stuGap1 = { ...studentA, lmsStudentId: "stu_v69_gap_1", studentName: "Phan Đức Anh" };
    const stuGap2 = { ...studentA, lmsStudentId: "stu_v69_gap_2", studentName: "Phan Khánh Ngọc" };
    const gapBatch = googleFormRepo.createBatchWithRows({
      batch: {
        profileId: activeProf.id,
        formId: "form_multi_ok",
        formUrl: `${mockServer.baseUrl}/forms/d/e/form_multi_ok/viewform`,
        configVersion: activeProf.configVersion,
        periodKey: "2026-W52",
        executionMode: "production",
        approvedSnapshotHash: "crashed-between-students-hash",
        approvedPayloadJson: "{}",
        status: "RUNNING",
      },
      rows: [stuGap1, stuGap2].map((s) => ({
        actualClassId: s.actualClassId,
        actualClassCode: s.actualClassCode,
        obligationClassId: s.obligationClassId,
        lmsStudentId: s.lmsStudentId,
        studentName: s.studentName,
      })),
    });
    assert.equal(gapBatch.ok, true);
    if (!gapBatch.ok) throw new Error("Failed to seed gap batch");
    googleFormRepo.transitionSubmissionToSubmitting(gapBatch.submissions[0].submissionUuid);
    googleFormRepo.finalizeSubmission({
      submissionUuid: gapBatch.submissions[0].submissionUuid,
      status: "SUCCESS",
      httpStatus: 200,
      confirmationMatched: true,
      message: "Nộp thành công trước khi máy tắt.",
    });
    {
      const wm = readDbOutboundWatermarksReadOnly({ dataDir: tempRoot });
      recordOutboundDispatchWatermark(
        {
          formSubmissionMaxId: wm.formSubmissionMaxId,
          formSubmissionCount: wm.formSubmissionCount,
          formLastSubmittedAt: new Date().toISOString(),
        },
        { dataDir: tempRoot }
      );
    }

    // 22b: Crash right after queue -> APPROVED batch with row 1 PENDING, 0 SUBMITTING, no lease + requestKey
    const stuQueuedCrash = {
      ...studentA,
      lmsStudentId: "stu_v69_queued_crash",
      studentName: "Cao Minh Trí",
    };
    const queuedCrashKeyRaw = "req-v69-queued-crash-key";
    const queuedCrashKeyHash = hashRequestIdempotencyKey(queuedCrashKeyRaw);
    const queuedCrashBatch = googleFormRepo.createBatchWithRows({
      batch: {
        profileId: activeProf.id,
        formId: "form_multi_ok",
        formUrl: `${mockServer.baseUrl}/forms/d/e/form_multi_ok/viewform`,
        configVersion: activeProf.configVersion,
        periodKey: "2026-W52",
        executionMode: "production",
        approvedSnapshotHash: "crashed-approved-queue-hash",
        approvedPayloadJson: "{}",
        status: "APPROVED",
      },
      rows: [
        {
          actualClassId: stuQueuedCrash.actualClassId,
          actualClassCode: stuQueuedCrash.actualClassCode,
          obligationClassId: stuQueuedCrash.obligationClassId,
          lmsStudentId: stuQueuedCrash.lmsStudentId,
          studentName: stuQueuedCrash.studentName,
        },
      ],
      requestKey: {
        requestKeySha256: queuedCrashKeyHash,
        payloadHash: "payload-hash-queued-crash",
      },
    });
    assert.equal(queuedCrashBatch.ok, true);
    if (!queuedCrashBatch.ok) throw new Error("Failed to seed queued crash batch");

    // Trigger recovery via GET /api/google-form/history (notice: ZERO SUBMITTING rows exist!)
    await historyRoute.GET(makeLocalRequest("/api/google-form/history"));

    assert.equal(
      googleFormRepo.getSubmissionByUuid(gapBatch.submissions[0].submissionUuid)?.status,
      "SUCCESS",
      "ITEM #8a: Already-SUCCESS row must stay SUCCESS!"
    );
    assert.equal(
      googleFormRepo.getSubmissionByUuid(gapBatch.submissions[1].submissionUuid)?.status,
      "CANCELLED_NOT_STARTED",
      "ITEM #8a: Leftover PENDING row of crashed RUNNING batch MUST become CANCELLED_NOT_STARTED!"
    );
    const gapBatchAfter = googleFormRepo.getBatch(gapBatch.batch.batchId);
    assert.equal(gapBatchAfter?.status, "PARTIAL");
    assert.ok(gapBatchAfter?.finishedAt);

    assert.equal(
      googleFormRepo.getSubmissionByUuid(queuedCrashBatch.submissions[0].submissionUuid)?.status,
      "CANCELLED_NOT_STARTED",
      "ITEM #8b: Unstarted APPROVED/PENDING row after crash MUST become CANCELLED_NOT_STARTED!"
    );
    const queuedCrashBatchAfter = googleFormRepo.getBatch(queuedCrashBatch.batch.batchId);
    assert.equal(queuedCrashBatchAfter?.status, "CANCELLED");
    assert.ok(queuedCrashBatchAfter?.finishedAt);
    assert.equal(
      googleFormRepo.findRequestKey(queuedCrashKeyHash),
      undefined,
      "ITEM #8b: Request key of CANCELLED 0-started crashed batch MUST be released!"
    );
    check(
      "T22 (ITEM #8): Crash recovery handles RUNNING/APPROVED batches with PENDING rows even when 0 SUBMITTING rows exist & releases unstarted requestKey"
    );

    // =========================================================================
    // T23 (ITEM #9): Recompute google_form_batches.status atomically inside reconcileUnknownSubmission!
    // =========================================================================
    const seedUnknownBatch = (
      students: Array<{ stu: typeof studentA; initialStatus: "SUCCESS" | "UNKNOWN" }>,
      suffix: string
    ) => {
      const created = googleFormRepo.createBatchWithRows({
        batch: {
          profileId: activeProf.id,
          formId: "form_multi_ok",
          formUrl: `${mockServer.baseUrl}/forms/d/e/form_multi_ok/viewform`,
          configVersion: activeProf.configVersion,
          periodKey: "2026-W52",
          executionMode: "production",
          approvedSnapshotHash: `reconcile-status-hash-${suffix}`,
          approvedPayloadJson: "{}",
          status: "PARTIAL",
        },
        rows: students.map(({ stu }) => ({
          actualClassId: stu.actualClassId,
          actualClassCode: stu.actualClassCode,
          obligationClassId: stu.obligationClassId,
          lmsStudentId: stu.lmsStudentId,
          studentName: stu.studentName,
        })),
      });
      assert.equal(created.ok, true);
      if (!created.ok) throw new Error(`Failed to seed batch ${suffix}`);
      for (let idx = 0; idx < students.length; idx++) {
        const subUuid = created.submissions[idx].submissionUuid;
        googleFormRepo.transitionSubmissionToSubmitting(subUuid);
        googleFormRepo.finalizeSubmission({
          submissionUuid: subUuid,
          status: students[idx].initialStatus,
          httpStatus: students[idx].initialStatus === "SUCCESS" ? 200 : null,
          confirmationMatched: students[idx].initialStatus === "SUCCESS",
          message: `Seeded ${students[idx].initialStatus}`,
        });
      }
      googleFormRepo.updateBatchStatus({
        batchId: created.batch.batchId,
        status: "PARTIAL",
        completedRows: students.length,
        finishedAt: new Date().toISOString(),
      });
      const wm = readDbOutboundWatermarksReadOnly({ dataDir: tempRoot });
      recordOutboundDispatchWatermark(
        {
          formSubmissionMaxId: wm.formSubmissionMaxId,
          formSubmissionCount: wm.formSubmissionCount,
          formLastSubmittedAt: new Date().toISOString(),
        },
        { dataDir: tempRoot }
      );
      return created;
    };

    // 23a: 1/1 UNKNOWN -> SUCCESS => batch flips PARTIAL -> COMPLETED
    const b9a = seedUnknownBatch(
      [{ stu: { ...studentA, lmsStudentId: "stu_v69_9a", studentName: "Võ Nhật Minh" }, initialStatus: "UNKNOWN" }],
      "9a"
    );
    assert.equal(
      (
        await reconcileRoute.POST(
          makeLocalRequest("/api/google-form/reconcile", {
            method: "POST",
            body: JSON.stringify({
              submissionUuid: b9a.submissions[0].submissionUuid,
              resolvedStatus: "SUCCESS",
              note: "Đã xác nhận 1/1 thành công.",
            }),
          })
        )
      ).status,
      200
    );
    assert.equal(
      googleFormRepo.getBatch(b9a.batch.batchId)?.status,
      "COMPLETED",
      "ITEM #9a: 1/1 UNKNOWN -> SUCCESS MUST flip batch PARTIAL -> COMPLETED!"
    );

    // 23b: 1/1 UNKNOWN -> FAILED => batch flips PARTIAL -> FAILED
    const b9b = seedUnknownBatch(
      [{ stu: { ...studentA, lmsStudentId: "stu_v69_9b", studentName: "Võ Thảo Nguyên" }, initialStatus: "UNKNOWN" }],
      "9b"
    );
    assert.equal(
      (
        await reconcileRoute.POST(
          makeLocalRequest("/api/google-form/reconcile", {
            method: "POST",
            body: JSON.stringify({
              submissionUuid: b9b.submissions[0].submissionUuid,
              resolvedStatus: "FAILED",
              note: "Xác nhận thất bại.",
            }),
          })
        )
      ).status,
      200
    );
    assert.equal(
      googleFormRepo.getBatch(b9b.batch.batchId)?.status,
      "FAILED",
      "ITEM #9b: 1/1 UNKNOWN -> FAILED MUST flip batch PARTIAL -> FAILED!"
    );

    // 23c: 1/1 UNKNOWN -> CANCELLED_NOT_STARTED => batch flips PARTIAL -> CANCELLED
    const b9c = seedUnknownBatch(
      [{ stu: { ...studentA, lmsStudentId: "stu_v69_9c", studentName: "Võ Quang Vinh" }, initialStatus: "UNKNOWN" }],
      "9c"
    );
    assert.equal(
      (
        await reconcileRoute.POST(
          makeLocalRequest("/api/google-form/reconcile", {
            method: "POST",
            body: JSON.stringify({
              submissionUuid: b9c.submissions[0].submissionUuid,
              resolvedStatus: "CANCELLED_NOT_STARTED",
              note: "Xác nhận chưa nộp.",
            }),
          })
        )
      ).status,
      200
    );
    assert.equal(
      googleFormRepo.getBatch(b9c.batch.batchId)?.status,
      "CANCELLED",
      "ITEM #9c: 1/1 UNKNOWN -> CANCELLED_NOT_STARTED MUST flip batch PARTIAL -> CANCELLED!"
    );

    // 23d: Multi-row [SUCCESS, UNKNOWN] -> reconcile row 2 UNKNOWN -> SUCCESS => batch flips PARTIAL -> COMPLETED
    const b9d = seedUnknownBatch(
      [
        { stu: { ...studentA, lmsStudentId: "stu_v69_9d1", studentName: "Ngô Bảo Long" }, initialStatus: "SUCCESS" },
        { stu: { ...studentA, lmsStudentId: "stu_v69_9d2", studentName: "Ngô Khánh Chi" }, initialStatus: "UNKNOWN" },
      ],
      "9d"
    );
    assert.equal(
      (
        await reconcileRoute.POST(
          makeLocalRequest("/api/google-form/reconcile", {
            method: "POST",
            body: JSON.stringify({
              submissionUuid: b9d.submissions[1].submissionUuid,
              resolvedStatus: "SUCCESS",
              note: "Đã xác nhận học viên thứ 2 thành công.",
            }),
          })
        )
      ).status,
      200
    );
    assert.equal(
      googleFormRepo.getBatch(b9d.batch.batchId)?.status,
      "COMPLETED",
      "ITEM #9d: [SUCCESS, UNKNOWN -> SUCCESS] MUST flip batch PARTIAL -> COMPLETED!"
    );
    check(
      "T23 (ITEM #9): reconcileUnknownSubmission atomically recomputes parent google_form_batches.status (COMPLETED/FAILED/CANCELLED)"
    );

    // =========================================================================
    // T24 (v3.9.70): Read-only Google Form Inspector (`FB_PUBLIC_LOAD_DATA_`, short link resolve,
    //                DOM fallback, and strict SSRF / login / CAPTCHA fail-closed rejection)
    // =========================================================================
    const inspectRoute = await import("../src/app/api/google-form/inspect/route");
    const {
      detectSuggestedQuestionRole,
      resolveAndInspectGoogleFormUrl,
    } = await import("../src/lib/google-form/form-inspector");

    // 24a: Short link redirect with share query params -> resolves to canonical /viewform,
    //      skips decoy comment + type 8/11/12, and never misclassifies evaluative/teacher/radio questions!
    const inspShortRes = await inspectRoute.POST(
      makeLocalRequest("/api/google-form/inspect", {
        method: "POST",
        body: JSON.stringify({
          formUrl: `${mockServer.baseUrl}/short-form/share-params`,
        }),
      })
    );
    assert.equal(inspShortRes.status, 200);
    const inspShortJson = await inspShortRes.json();
    assert.equal(inspShortJson.success, true);
    assert.equal(inspShortJson.inspection.resolvedFromShortLink, true);
    assert.equal(inspShortJson.inspection.formId, "form_public_load_data");
    assert.equal(inspShortJson.inspection.source, "html_payload");
    assert.equal(inspShortJson.inspection.title, "Phiếu đăng ký Demo Day hành chính");
    assert.equal(inspShortJson.inspection.suggestedStudentNameQuestion, "Tên của em là?");
    assert.equal(inspShortJson.inspection.suggestedClassCodeQuestion, "Mã lớp của em là?");
    assert.equal(
      inspShortJson.inspection.suggestedCampusQuestion,
      "Cơ sở trường MindX mà em đang học"
    );
    // Presentation blocks (type 8, 11, 12) skipped -> 8 actual questions (7 supported + 1 unsupported checkbox)
    assert.equal(inspShortJson.inspection.questions.length, 8);
    // P1-2 explicit trap matrix for detectSuggestedQuestionRole
    assert.equal(
      detectSuggestedQuestionRole("Em cảm thấy không khí lớp học hôm nay thế nào?", "text"),
      null
    );
    assert.equal(
      detectSuggestedQuestionRole("Đánh giá lớp học (1-5)", "text"),
      null
    );
    assert.equal(
      detectSuggestedQuestionRole("Họ và tên giáo viên đứng lớp", "text"),
      null
    );
    assert.equal(
      detectSuggestedQuestionRole("Họ và tên phụ huynh", "text"),
      null
    );
    assert.equal(
      detectSuggestedQuestionRole("Đánh giá cơ sở vật chất của trung tâm", "radio"),
      null
    );
    assert.equal(
      detectSuggestedQuestionRole("Họ và tên học viên", "radio"),
      null,
      "radio/select MUST NEVER be suggested as studentName"
    );
    assert.equal(
      detectSuggestedQuestionRole("Mã lớp", "select"),
      null,
      "select MUST NEVER be suggested as classCode"
    );
    const campusQ = inspShortJson.inspection.questions.find(
      (q: any) => q.question === "Cơ sở trường MindX mà em đang học"
    );
    assert.equal(campusQ.fieldType, "select");
    assert.deepEqual(campusQ.options, [
      "Vũng Tàu - 205A Lê Hồng Phong",
      "HCM - Phan Văn Trị",
    ]);
    const radioQ = inspShortJson.inspection.questions.find(
      (q: any) => q.question === "Hình thức tham dự Demo Day"
    );
    assert.equal(radioQ.fieldType, "radio");
    assert.deepEqual(radioQ.options, ["Trực tiếp tại cơ sở", "Trực tuyến (Online)"]);
    const checkboxQ = inspShortJson.inspection.questions.find(
      (q: any) => q.fieldType === "unsupported"
    );
    assert.equal(checkboxQ.supported, false);

    // 24a2 (P2-4): Production forms.gle -> docs.google.com with ?vc=0&c=0&w=1&flr=0&ouid=123456 passes cleanly
    const mockShareFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u === "https://forms.gle/AbCdEf12") {
        return new Response(null, {
          status: 302,
          headers: {
            Location:
              "https://docs.google.com/forms/d/e/1FAIpQLSe1234567890/viewform?vc=0&c=0&w=1&flr=0&ouid=123456",
          },
        });
      }
      return new Response(
        `<!doctype html><html><body><script>var FB_PUBLIC_LOAD_DATA_ = [null,[null,[[1,"Họ và tên học viên",null,0,[[11,null,1]]]],null,null,null,null,null,null,"Form thật"]];</script></body></html>`,
        { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } }
      );
    };
    const shareRes = await resolveAndInspectGoogleFormUrl("https://forms.gle/AbCdEf12", {
      fetchImpl: mockShareFetch,
    });
    assert.equal(shareRes.ok, true, "forms.gle with standard Google share query params MUST pass");
    if (shareRes.ok) {
      assert.equal(
        shareRes.inspection.formUrl,
        "https://docs.google.com/forms/d/e/1FAIpQLSe1234567890/viewform"
      );
    }

    // 24a3 (P2-1): Stalled body stream aborts within timeout & mid-body error returns 502 NETWORK_ERROR (not uncaught 500!)
    const stalledStart = Date.now();
    const stalledRes = await resolveAndInspectGoogleFormUrl(
      "https://docs.google.com/forms/d/e/1FAIpQLSeStall12345/viewform",
      {
        timeoutMs: 1000,
        fetchImpl: async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("<html><body>"));
                // intentionally never closes to test body-phase deadline enforcement
              },
            }),
            { status: 200, headers: { "Content-Type": "text/html" } }
          ),
      }
    );
    const stalledElapsed = Date.now() - stalledStart;
    assert.equal(stalledRes.ok, false);
    if (!stalledRes.ok) {
      assert.equal(stalledRes.httpStatus, 502);
      assert.equal(stalledRes.code, "NETWORK_ERROR");
    }
    assert.ok(
      stalledElapsed < 2500,
      `Body-phase timeout MUST abort promptly, took ${stalledElapsed}ms`
    );

    const dropBodyRes = await resolveAndInspectGoogleFormUrl(
      "https://docs.google.com/forms/d/e/1FAIpQLSeDrop123456/viewform",
      {
        timeoutMs: 2000,
        fetchImpl: async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("<html>"));
                controller.error(new Error("ECONNRESET mid-body"));
              },
            }),
            { status: 200, headers: { "Content-Type": "text/html" } }
          ),
      }
    );
    assert.equal(dropBodyRes.ok, false);
    if (!dropBodyRes.ok) {
      assert.equal(dropBodyRes.httpStatus, 502);
      assert.equal(dropBodyRes.code, "NETWORK_ERROR");
    }

    // 24a4: Response > 2 MB -> 502 RESPONSE_TOO_LARGE; redirect loop > 3 hops -> 400 TOO_MANY_REDIRECTS
    const hugeRes = await inspectRoute.POST(
      makeLocalRequest("/api/google-form/inspect", {
        method: "POST",
        body: JSON.stringify({
          formUrl: `${mockServer.baseUrl}/forms/d/e/form_huge_body/viewform`,
        }),
      })
    );
    assert.equal(hugeRes.status, 502);
    assert.equal((await hugeRes.json()).code, "RESPONSE_TOO_LARGE");

    const loopRes = await inspectRoute.POST(
      makeLocalRequest("/api/google-form/inspect", {
        method: "POST",
        body: JSON.stringify({
          formUrl: `${mockServer.baseUrl}/short-form/loop`,
        }),
      })
    );
    assert.equal(loopRes.status, 400);
    assert.equal((await loopRes.json()).code, "TOO_MANY_REDIRECTS");

    // 24b: DOM fallback parser on loopback mock form without FB_PUBLIC_LOAD_DATA_
    const inspDomRes = await inspectRoute.POST(
      makeLocalRequest("/api/google-form/inspect", {
        method: "POST",
        body: JSON.stringify({
          formUrl: `${mockServer.baseUrl}/forms/d/e/form_multi_ok/viewform`,
        }),
      })
    );
    assert.equal(inspDomRes.status, 200);
    const inspDomJson = await inspDomRes.json();
    assert.equal(inspDomJson.success, true);
    assert.equal(inspDomJson.inspection.source, "html_dom");
    assert.ok(inspDomJson.inspection.questions.length >= 3);

    // 24c: Adversarial SSRF redirect to external domain MUST be rejected (400 UNSAFE_REDIRECT)
    const inspEvilRes = await inspectRoute.POST(
      makeLocalRequest("/api/google-form/inspect", {
        method: "POST",
        body: JSON.stringify({
          formUrl: `${mockServer.baseUrl}/short-form/evil`,
        }),
      })
    );
    assert.equal(inspEvilRes.status, 400);
    const inspEvilJson = await inspEvilRes.json();
    assert.equal(inspEvilJson.code, "UNSAFE_REDIRECT");

    // 24d: Login wall redirect & CAPTCHA page MUST be rejected fail-closed (403)
    const inspLoginRes = await inspectRoute.POST(
      makeLocalRequest("/api/google-form/inspect", {
        method: "POST",
        body: JSON.stringify({
          formUrl: `${mockServer.baseUrl}/short-form/login`,
        }),
      })
    );
    assert.equal(inspLoginRes.status, 403);
    assert.equal((await inspLoginRes.json()).code, "LOGIN_REQUIRED");

    const inspCaptchaRes = await inspectRoute.POST(
      makeLocalRequest("/api/google-form/inspect", {
        method: "POST",
        body: JSON.stringify({
          formUrl: `${mockServer.baseUrl}/forms/d/e/form_captcha/viewform`,
        }),
      })
    );
    assert.equal(inspCaptchaRes.status, 403);
    assert.equal((await inspCaptchaRes.json()).code, "CAPTCHA_BLOCKED");

    // 24e: Metadata IP / non-Google URL & non-localhost request rejected
    const ssrfMeta = await resolveAndInspectGoogleFormUrl("http://169.254.169.254/latest/meta-data", {
      allowLocalTestOrigin: true,
    });
    assert.equal(ssrfMeta.ok, false);
    assert.equal(ssrfMeta.code, "INVALID_URL");

    const remoteInspectReq = new Request("http://192.168.1.99:3000/api/google-form/inspect", {
      method: "POST",
      headers: { "Content-Type": "application/json", host: "192.168.1.99:3000" },
      body: JSON.stringify({ formUrl: `${mockServer.baseUrl}/short-form/ok` }),
    });
    assert.equal((await inspectRoute.POST(remoteInspectReq)).status, 403);
    check(
      "T24 (v3.9.70): Read-only Form Inspector parses FB_PUBLIC_LOAD_DATA_ & DOM fallback, resolves short links, blocks SSRF/login/CAPTCHA"
    );

    // =========================================================================
    // T25 (v3.9.70): Multi-profile creation (starts blank, 0 mappings), switching & teacherClassGroups
    // =========================================================================
    const { adminCenterRepo } = await import("../src/lib/db/sqlite");
    adminCenterRepo.upsertClass({
      classCode: "VT-C4K-JSB99",
      centerCode: "205ALHP",
      lmsClassId: "lms_t25_active",
      courseName: "JSB99",
      blockType: "CODING",
      isMakeupClass: 0,
      status: "RUNNING",
      startDate: "2026-10-01",
      endDate: "2027-01-20",
      currentSessionNumber: 6,
      currentSessionDate: "2026-12-27",
      timeSlot: "14:00 - 16:00",
      mainTeacher: "Thầy Minh Quân",
      assistantTeacher: "Cô Lan Anh",
      specialEvent: "",
      activeStudentCount: 8,
      teachingStudentCount: 8,
      weeklyOpsJson: "{}",
      btvnSummaryJson: "{}",
      spckAuditJson: "{}",
      spckTasksJson: "{}",
      earlyWarningsJson: "[]",
      lmsReportCardSnapshotJson: "{}",
      btvnSyncStatus: "IDLE",
      btvnSyncedAt: null,
      btvnLastError: "",
      spckTasksSyncStatus: "IDLE",
      spckTasksSyncedAt: null,
      spckTasksLastError: "",
      lastScannedAt: new Date().toISOString(),
      lastError: "",
    });
    adminCenterRepo.upsertClass({
      classCode: "VT-C4K-OLD01",
      centerCode: "205ALHP",
      lmsClassId: "lms_t25_finished",
      courseName: "OLD01",
      blockType: "CODING",
      isMakeupClass: 0,
      status: "FINISHED",
      startDate: "2026-06-01",
      endDate: "2026-09-20",
      currentSessionNumber: 14,
      currentSessionDate: "2026-09-20",
      timeSlot: "14:00 - 16:00",
      mainTeacher: "Thầy Minh Quân",
      assistantTeacher: "",
      specialEvent: "",
      activeStudentCount: 0,
      teachingStudentCount: 0,
      weeklyOpsJson: "{}",
      btvnSummaryJson: "{}",
      spckAuditJson: "{}",
      spckTasksJson: "{}",
      earlyWarningsJson: "[]",
      lmsReportCardSnapshotJson: "{}",
      btvnSyncStatus: "IDLE",
      btvnSyncedAt: null,
      btvnLastError: "",
      spckTasksSyncStatus: "IDLE",
      spckTasksSyncedAt: null,
      spckTasksLastError: "",
      lastScannedAt: new Date().toISOString(),
      lastError: "",
    });
    const beforeCfg = await (
      await configRoute.GET(makeLocalRequest("/api/google-form/config"))
    ).json();
    assert.equal(beforeCfg.success, true);
    assert.ok(Array.isArray(beforeCfg.suggestedClassDetails));
    assert.ok(Array.isArray(beforeCfg.teacherClassGroups));
    const minhQuanGroup = beforeCfg.teacherClassGroups.find(
      (g: any) => g.teacherName === "Thầy Minh Quân"
    );
    assert.ok(minhQuanGroup, "teacherClassGroups must include active mainTeacher");
    assert.deepEqual(
      minhQuanGroup.classCodes,
      ["VT-C4K-JSB99"],
      "teacherClassGroups must include active classes and exclude FINISHED classes"
    );
    const lanAnhGroup = beforeCfg.teacherClassGroups.find(
      (g: any) => g.teacherName === "Cô Lan Anh"
    );
    assert.ok(lanAnhGroup, "teacherClassGroups must include active assistantTeacher");
    assert.deepEqual(lanAnhGroup.classCodes, ["VT-C4K-JSB99"]);
    const origProfileId = beforeCfg.profile.id;

    const createProfRes = await configRoute.PUT(
      makeLocalRequest("/api/google-form/config", {
        method: "PUT",
        body: JSON.stringify({
          action: "CREATE_PROFILE",
          label: "Form điểm danh Demo Day",
          setActive: true,
        }),
      })
    );
    assert.equal(createProfRes.status, 200);
    const createProfJson = await createProfRes.json();
    assert.equal(createProfJson.success, true);
    assert.equal(createProfJson.profile.label, "Form điểm danh Demo Day");
    assert.equal(createProfJson.profile.formUrl, "", "New profile MUST start with empty formUrl");
    assert.equal(createProfJson.mappings.length, 0, "New profile MUST start with 0 mappings");
    assert.ok(createProfJson.profiles.length >= 2);
    assert.equal(googleFormRepo.getActiveProfile()?.id, createProfJson.profile.id);

    // Switch back to original profile
    const switchBackRes = await configRoute.PUT(
      makeLocalRequest("/api/google-form/config", {
        method: "PUT",
        body: JSON.stringify({
          action: "ACTIVATE_PROFILE",
          profileId: origProfileId,
        }),
      })
    );
    assert.equal(switchBackRes.status, 200);
    const switchBackJson = await switchBackRes.json();
    assert.equal(switchBackJson.profile.id, origProfileId);
    assert.equal(googleFormRepo.getActiveProfile()?.id, origProfileId);

    // P2-2: Unknown action -> 400 (0 overwrite), missing profileId -> 404 (default profile untouched!), bad CREATE_PROFILE -> 400
    const origUrlBeforeBadPut = googleFormRepo.getProfileById(origProfileId)?.formUrl;
    const badActionRes = await configRoute.PUT(
      makeLocalRequest("/api/google-form/config", {
        method: "PUT",
        body: JSON.stringify({
          action: "UNKNOWN_ACTION_TYPO",
          formUrl: `${mockServer.baseUrl}/forms/d/e/form_multi_ok/viewform`,
        }),
      })
    );
    assert.equal(badActionRes.status, 400, "Unknown action MUST be rejected with 400!");

    const missingIdPutRes = await configRoute.PUT(
      makeLocalRequest("/api/google-form/config", {
        method: "PUT",
        body: JSON.stringify({
          profileId: 999999,
          formUrl: `${mockServer.baseUrl}/forms/d/e/form_public_load_data/viewform`,
        }),
      })
    );
    assert.equal(missingIdPutRes.status, 404, "Non-existent profileId MUST return 404!");
    assert.equal(
      googleFormRepo.getProfileById(origProfileId)?.formUrl,
      origUrlBeforeBadPut,
      "Missing profileId PUT MUST NEVER overwrite default profile!"
    );

    const badSetActiveRes = await configRoute.PUT(
      makeLocalRequest("/api/google-form/config", {
        method: "PUT",
        body: JSON.stringify({
          action: "CREATE_PROFILE",
          label: "Bad setActive",
          setActive: "yes",
        }),
      })
    );
    assert.equal(badSetActiveRes.status, 400);

    const controlOnlyLabelRes = await configRoute.PUT(
      makeLocalRequest("/api/google-form/config", {
        method: "PUT",
        body: JSON.stringify({
          action: "CREATE_PROFILE",
          label: "\u0000\u0007\n\t",
        }),
      })
    );
    assert.equal(controlOnlyLabelRes.status, 400);
    check(
      "T25 (v3.9.70): Multi-profile CREATE_PROFILE (blank, 0 mappings), ACTIVATE_PROFILE, teacherClassGroups & strict PUT action/profileId guards"
    );

    // =========================================================================
    // T26 (v3.9.70): Pre-submit page-load retry (flaky network recovers on attempt 2)
    //                & stop-aware inter-student pacing delay interrupts cleanly!
    // =========================================================================
    await setMockForm("form_flaky_once");
    const postsBeforeFlaky = mockServer.submissions.length;
    const stuFlaky = {
      ...studentA,
      lmsStudentId: "stu_v70_flaky_1",
      studentName: "Trịnh Gia Huy",
    };
    const simFlaky = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuFlaky],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simFlaky.ok, true);
    if (!simFlaky.ok || !simFlaky.approvedSnapshotHash) throw new Error("simFlaky failed");
    const flakyRes = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuFlaky],
      expectedApprovedSnapshotHash: simFlaky.approvedSnapshotHash,
      confirmApproval: true,
      requestIdempotencyKey: "req-v70-flaky-retry",
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      pageLoadMaxAttemptsForTest: 3,
      pageLoadBackoffMsForTest: [50, 50],
    });
    assert.equal(flakyRes.ok, true);
    if (flakyRes.ok) {
      assert.equal(
        flakyRes.submissions[0].status,
        "SUCCESS",
        `Pre-submit page-load retry must recover on attempt 2, got ${flakyRes.submissions[0].status}: ${flakyRes.submissions[0].message}`
      );
      assert.equal(mockServer.submissions.length, postsBeforeFlaky + 1);
    }

    // 26b: Stop-aware inter-student pacing delay stops student #2 cleanly when Stop Bot fires!
    await setMockForm("form_multi_ok");
    const postsBeforeDelay = mockServer.submissions.length;
    const stuDelay1 = { ...studentA, lmsStudentId: "stu_v70_delay_1", studentName: "Lý Gia Khánh" };
    const stuDelay2 = { ...studentA, lmsStudentId: "stu_v70_delay_2", studentName: "Lý Ngọc Hân" };
    const simDelay = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuDelay1, stuDelay2],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simDelay.ok, true);
    if (!simDelay.ok || !simDelay.approvedSnapshotHash) throw new Error("simDelay failed");
    let delayStopWatcher: ReturnType<typeof setInterval> | null = null;
    let delayStopTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const delayRes = await submitGoogleFormBatch({
        executionMode: "production",
        periodKey: "2026-W52",
        students: [stuDelay1, stuDelay2],
        expectedApprovedSnapshotHash: simDelay.approvedSnapshotHash,
        confirmApproval: true,
        requestIdempotencyKey: "req-v70-pacing-stop",
        allowLocalTestOrigin: true,
        headless: true,
        dataDirOverride: tempRoot,
        interStudentDelayMs: 4000,
        onBeforeStudentForTest: (idx) => {
          if (idx === 0) {
            delayStopWatcher = setInterval(() => {
              if (mockServer.submissions.length > postsBeforeDelay) {
                if (delayStopWatcher) {
                  clearInterval(delayStopWatcher);
                  delayStopWatcher = null;
                }
                delayStopTimer = setTimeout(() => taskQueue.stopQueue(), 400);
              }
            }, 40);
          }
        },
      });
      assert.equal(delayRes.ok, true);
      if (delayRes.ok) {
        assert.equal(delayRes.submissions[0].status, "SUCCESS");
        assert.equal(
          delayRes.submissions[1].status,
          "CANCELLED_NOT_STARTED",
          "Emergency stop during inter-student pacing delay MUST cancel student #2!"
        );
        assert.equal(mockServer.submissions.length, postsBeforeDelay + 1);
      }
    } finally {
      if (delayStopWatcher) clearInterval(delayStopWatcher);
      if (delayStopTimer) clearTimeout(delayStopTimer);
      taskQueue.resumeQueue();
    }
    // 26c (P1-1): HTTP 503 CAPTCHA page MUST NOT retry and MUST immediately cancel student #2 (exact 1 GET request!)
    await setMockForm("form_503_captcha");
    mockServer.resetCounts();
    const stu503Cap1 = { ...studentA, lmsStudentId: "stu_v70_503_1", studentName: "Phan Minh Khôi" };
    const stu503Cap2 = { ...studentA, lmsStudentId: "stu_v70_503_2", studentName: "Phan Bảo Ngọc" };
    const sim503Cap = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stu503Cap1, stu503Cap2],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(sim503Cap.ok, true);
    if (!sim503Cap.ok || !sim503Cap.approvedSnapshotHash) throw new Error("sim503Cap failed");
    const res503Cap = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stu503Cap1, stu503Cap2],
      expectedApprovedSnapshotHash: sim503Cap.approvedSnapshotHash,
      confirmApproval: true,
      requestIdempotencyKey: "req-v70-503-captcha",
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      pageLoadMaxAttemptsForTest: 3,
      pageLoadBackoffMsForTest: [30, 30],
    });
    assert.equal(res503Cap.ok, true);
    if (res503Cap.ok) {
      assert.equal(res503Cap.submissions[0].status, "FAILED");
      assert.match(
        res503Cap.submissions[0].message,
        /\[CAPTCHA_BLOCKED\]/,
        `503 CAPTCHA MUST fail with [CAPTCHA_BLOCKED], got: ${res503Cap.submissions[0].message}`
      );
      assert.equal(
        res503Cap.submissions[1].status,
        "CANCELLED_NOT_STARTED",
        "503 CAPTCHA MUST immediately cancel remaining students!"
      );
      assert.equal(
        mockServer.requestCount(),
        1,
        `503 CAPTCHA MUST hit server EXACTLY 1 time (0 retries), got ${mockServer.requestCount()}`
      );
    }
    check(
      "T26 (v3.9.70): Pre-submit page-load retry recovers from transient drop, 503 CAPTCHA stops at 1 hit & pacing delay is stop-aware"
    );

    // =========================================================================
    // T27 (v3.9.70): Direct Auth bootstrap guard NEVER falls back to Playwright!
    // (Independent of host `.env` credentials: explicitly tests dummy creds + unset creds)
    // =========================================================================
    const {
      clearPublicFirebaseApiKeyCacheForTest,
      lmsHttpClient,
      setLmsBootstrapHandlerForTest,
      setLmsDirectAuthEnabledForTest,
      setLmsHttpTransportForTest,
    } = await import("../src/lib/lms/lms-http-client");
    const { config: appConfig } = await import("../src/lib/config");
    const prevEnvT27 = {
      MINDX_LMS_TOKEN_DIR: process.env.MINDX_LMS_TOKEN_DIR,
      MINDX_LMS_DIRECT_AUTH: process.env.MINDX_LMS_DIRECT_AUTH,
      MINDX_FIREBASE_API_KEY: process.env.MINDX_FIREBASE_API_KEY,
      LMS_USERNAME: process.env.LMS_USERNAME,
      LMS_PASSWORD: process.env.LMS_PASSWORD,
      MINDX_USERNAME: process.env.MINDX_USERNAME,
      MINDX_PASSWORD: process.env.MINDX_PASSWORD,
    };
    const prevConfigLmsUsername = appConfig.lmsUsername;
    const prevConfigLmsPassword = appConfig.lmsPassword;
    const emptyAuthDir = path.join(tempRoot, "empty-lms-tokens-t27");
    fs.mkdirSync(emptyAuthDir, { recursive: true });
    process.env.MINDX_LMS_TOKEN_DIR = emptyAuthDir;
    delete process.env.MINDX_LMS_DIRECT_AUTH;
    let pwCalled = false;
    setLmsDirectAuthEnabledForTest(false);
    setLmsBootstrapHandlerForTest(async () => {
      pwCalled = true;
      throw new Error("Playwright MUST NOT be called when noPlaywrightBootstrap=true");
    });
    try {
      await assert.rejects(
        () =>
          lmsHttpClient.getValidTokenRecord("TEACHER", {
            noPlaywrightBootstrap: true,
            allowDirectAuth: true,
          }),
        /\[Token Bootstrap Required\]/
      );
      assert.equal(
        pwCalled,
        false,
        "allowDirectAuth + noPlaywrightBootstrap MUST NEVER call Playwright when Direct Auth disabled!"
      );

      // Sub-case B: Direct Auth ENABLED + explicit dummy credentials + HTTP protocol mismatch ->
      // mocked HTTP transport MUST actually be invoked and STILL 0 Playwright calls!
      process.env.LMS_USERNAME = "t27.dummy.teacher@mindx.test";
      process.env.LMS_PASSWORD = "t27-dummy-password";
      process.env.MINDX_FIREBASE_API_KEY = "AIzaSyT27DummyProtocolMismatchKey00000000";
      clearPublicFirebaseApiKeyCacheForTest();
      let t27TransportCalls = 0;
      const t27TransportUrls: string[] = [];
      setLmsDirectAuthEnabledForTest(true);
      setLmsHttpTransportForTest(async (req) => {
        t27TransportCalls++;
        t27TransportUrls.push(req.url);
        return {
          status: 404,
          body: Buffer.from(JSON.stringify({ error: { message: "PROTOCOL_MISMATCH" } }), "utf8"),
          headers: {},
        };
      });
      await assert.rejects(
        () =>
          lmsHttpClient.getValidTokenRecord("TEACHER", {
            noPlaywrightBootstrap: true,
            allowDirectAuth: true,
          }),
        /\[Token Bootstrap Required\]/
      );
      assert.ok(
        t27TransportCalls > 0,
        "Direct Auth protocol-mismatch test MUST invoke mocked lmsHttpTransport (not fail early on missing creds)!"
      );
      assert.ok(
        t27TransportUrls.some((u) => u.includes("signInWithPassword")),
        `Expected mocked Direct Auth transport call to signInWithPassword, got: ${t27TransportUrls.join(", ")}`
      );
      assert.equal(
        pwCalled,
        false,
        "allowDirectAuth + noPlaywrightBootstrap MUST NEVER fall back to Playwright on Direct Auth protocol error!"
      );

      // Sub-case C: Credentials explicitly unset (clean machine without `.env`) ->
      // fails cleanly with missing-credentials auth error, 0 HTTP transport calls, and 0 Playwright calls!
      delete process.env.LMS_USERNAME;
      delete process.env.LMS_PASSWORD;
      delete process.env.MINDX_USERNAME;
      delete process.env.MINDX_PASSWORD;
      appConfig.lmsUsername = "";
      appConfig.lmsPassword = "";
      t27TransportCalls = 0;
      await assert.rejects(
        () =>
          lmsHttpClient.getValidTokenRecord("TEACHER", {
            noPlaywrightBootstrap: true,
            allowDirectAuth: true,
          }),
        /\[Auth Error\].*Chưa cấu hình tài khoản/i
      );
      assert.equal(
        t27TransportCalls,
        0,
        "Missing credentials MUST fail before sending HTTP Direct Auth request!"
      );
      assert.equal(
        pwCalled,
        false,
        "Missing credentials MUST fail cleanly with 0 Playwright calls!"
      );
    } finally {
      setLmsHttpTransportForTest(null);
      setLmsBootstrapHandlerForTest(null);
      setLmsDirectAuthEnabledForTest(null);
      clearPublicFirebaseApiKeyCacheForTest();
      appConfig.lmsUsername = prevConfigLmsUsername;
      appConfig.lmsPassword = prevConfigLmsPassword;
      for (const [key, val] of Object.entries(prevEnvT27)) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
    }
    check(
      "T27 (v3.9.70): getValidTokenRecord(noPlaywrightBootstrap+allowDirectAuth) NEVER falls back to Playwright (dummy & unset creds)"
    );

    // =========================================================================
    // T28 (Finding #2): Shared Zalo-lock protection in Advanced simulate/submit + corrupt file fail-closed
    // =========================================================================
    await setMockForm("form_multi_ok");
    const stuZaloLocked = {
      ...studentA,
      lmsStudentId: "stu_f2_zalo_locked",
      studentName: "Nguyễn Zalo Đã Nộp",
    };
    const stuZaloFree = {
      ...studentA,
      lmsStudentId: "stu_f2_zalo_free",
      studentName: "Nguyễn Zalo Chưa Nộp",
    };
    const zaloFile = zaloLockFile(tempRoot);
    fs.mkdirSync(path.dirname(zaloFile), { recursive: true });
    try {
      // Pre-compute a valid production approvedSnapshotHash BEFORE writing the Zalo lock
      // so we can prove direct submitGoogleFormBatch NEVER bypasses Zalo locks even with a valid hash!
      const preZaloProfile = toGoogleFormProfileDto(googleFormRepo.getActiveProfile()!);
      const preZaloMappings = googleFormRepo
        .listMappings(preZaloProfile.id, preZaloProfile.configVersion)
        .map(toGoogleFormMappingDto);
      const plannedZalo = buildPlannedFieldsForStudent({
        profile: preZaloProfile,
        mappings: preZaloMappings,
        student: stuZaloLocked,
      });
      const craftedValidHash = computeApprovedBatchSnapshotHash({
        profileId: preZaloProfile.id,
        profileKey: preZaloProfile.profileKey,
        formId: "form_multi_ok",
        formUrl: `${mockServer.baseUrl}/forms/d/e/form_multi_ok/viewform`,
        configVersion: preZaloProfile.configVersion,
        periodKey: "2026-W52",
        executionMode: "production",
        studentNameQuestion: preZaloProfile.studentNameQuestion,
        classCodeQuestion: preZaloProfile.classCodeQuestion,
        campusAutoMap: preZaloProfile.campusAutoMap,
        mappings: preZaloMappings.map((m) => ({
          question: m.question,
          fieldType: m.fieldType,
          value: m.value,
          sortOrder: m.sortOrder,
        })),
        rows: [
          {
            actualClassId: stuZaloLocked.actualClassId,
            actualClassCode: stuZaloLocked.actualClassCode,
            obligationClassId: stuZaloLocked.obligationClassId,
            lmsStudentId: stuZaloLocked.lmsStudentId,
            studentName: stuZaloLocked.studentName,
            campusValue: plannedZalo.campusValue,
            answers: plannedZalo.answers,
          },
        ],
      });

      fs.writeFileSync(
        zaloFile,
        JSON.stringify([
          zaloLockKey("form_multi_ok", "2026-W52", " vt-c4k-jsb16 ", "  nguyễn   zalo đã nộp "),
        ]),
        "utf8"
      );
      assert.equal(readZaloLocks(tempRoot).size, 1);

      // Verifier P2: case-insensitive win32 path / lowercased tempRoot MUST read cleanly without "Invalid lock path"
      if (process.platform === "win32") {
        assert.equal(
          readZaloLocks(tempRoot.toLowerCase()).size,
          1,
          "readZaloLocks(tempRoot.toLowerCase()) must succeed on Windows!"
        );
      }

      // Verifier P2: isolated os.tmpdir() subdir WITHOUT ALLOWED_LOCAL_DIRS override MUST work cleanly
      const isolatedNoAllowDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-zalo-noallow-"));
      const prevAllowedDirs = process.env.ALLOWED_LOCAL_DIRS;
      try {
        process.env.ALLOWED_LOCAL_DIRS = "";
        assert.equal(
          readZaloLocks(isolatedNoAllowDir).size,
          0,
          "Missing Zalo lock file in os.tmpdir() without ALLOWED_LOCAL_DIRS must return empty Set!"
        );
        const isoLockPath = zaloLockFile(isolatedNoAllowDir);
        fs.mkdirSync(path.dirname(isoLockPath), { recursive: true });
        fs.writeFileSync(
          isoLockPath,
          JSON.stringify([zaloLockKey("form_multi_ok", "2026-W52", "VT-C4K-JSB16", "Test Temp")]),
          "utf8"
        );
        assert.equal(
          readZaloLocks(isolatedNoAllowDir).size,
          1,
          "Valid Zalo lock file in os.tmpdir() without ALLOWED_LOCAL_DIRS must read cleanly!"
        );
      } finally {
        process.env.ALLOWED_LOCAL_DIRS = prevAllowedDirs;
        fs.rmSync(isolatedNoAllowDir, { recursive: true, force: true });
      }

      // Verifier P2: symlink/junction escape rejection (both config dir junction & file symlink when OS allows)
      const escapeHostDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-zalo-escape-src-"));
      const junctionRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-zalo-junc-root-"));
      const fileSymRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-zalo-fsym-root-"));
      try {
        const outsideLockFile = path.join(escapeHostDir, "google-form-zalo-locks.json");
        fs.writeFileSync(outsideLockFile, JSON.stringify([]), "utf8");
        const juncConfigPath = path.join(junctionRoot, "config");
        fs.symlinkSync(
          escapeHostDir,
          juncConfigPath,
          process.platform === "win32" ? "junction" : "dir"
        );
        assert.throws(
          () => readZaloLocks(junctionRoot),
          /Invalid lock path/,
          "Symlink/junction config dir escaping dataDir MUST fail-closed!"
        );
        try {
          fs.rmdirSync(juncConfigPath);
        } catch {
          fs.unlinkSync(juncConfigPath);
        }

        fs.mkdirSync(path.join(fileSymRoot, "config"), { recursive: true });
        const fileSymPath = path.join(fileSymRoot, "config", "google-form-zalo-locks.json");
        let fileSymlinkCreated = false;
        try {
          fs.symlinkSync(outsideLockFile, fileSymPath, "file");
          fileSymlinkCreated = true;
        } catch {
          // On Windows without Developer Mode/Admin, file symlinks throw EPERM (junction test above still ran!)
        }
        if (fileSymlinkCreated) {
          assert.throws(
            () => readZaloLocks(fileSymRoot),
            /Invalid lock path/,
            "File symlink at google-form-zalo-locks.json MUST fail-closed!"
          );
        }
      } finally {
        fs.rmSync(junctionRoot, { recursive: true, force: true });
        fs.rmSync(fileSymRoot, { recursive: true, force: true });
        fs.rmSync(escapeHostDir, { recursive: true, force: true });
      }

      const conflictZalo = detectGoogleFormRosterConflicts({
        students: [stuZaloLocked, stuZaloFree],
        formId: "form_multi_ok",
        periodKey: "2026-W52",
        executionMode: "production",
        dataDirOverride: tempRoot,
      });
      assert.equal(conflictZalo.ok, true);
      assert.equal(conflictZalo.hasBlockingConflicts, true);
      assert.deepEqual(conflictZalo.blockedRowIndices, [0]);
      assert.equal(conflictZalo.resolvedStudents[0].lockedStatus, "SUCCESS");
      assert.equal(conflictZalo.resolvedStudents[0].lockedBatchId, "ZALO_IMPORT");
      assert.equal(conflictZalo.resolvedStudents[1].lockedStatus, null);
      assert.ok(
        conflictZalo.conflicts.some(
          (c) =>
            c.kind === "ALREADY_LOCKED_SUBMISSION" &&
            c.message.includes("đã được khóa đối chiếu từ lịch sử Zalo")
        )
      );

      const simZalo = simulateGoogleFormBatch({
        executionMode: "production",
        periodKey: "2026-W52",
        students: [stuZaloLocked, stuZaloFree],
        allowLocalTestOrigin: true,
        dataDirOverride: tempRoot,
      });
      assert.equal(simZalo.ok, true);
      if (simZalo.ok) {
        assert.equal(simZalo.canApprove, false);
        assert.equal(simZalo.previewRows[0].blocked, true);
        assert.equal(simZalo.previewRows[1].blocked, false);
      }

      // Direct submitGoogleFormBatch with valid snapshot hash MUST STILL block Zalo-locked student (0 DB writes, 0 POSTs!)
      const batchesBeforeZalo = countTable("google_form_batches");
      const postsBeforeZalo = mockServer.submissions.length;
      const directZaloSubmit = await submitGoogleFormBatch({
        executionMode: "production",
        periodKey: "2026-W52",
        students: [stuZaloLocked],
        confirmApproval: true,
        requestIdempotencyKey: "req-f2-direct-zalo-bypass",
        expectedApprovedSnapshotHash: craftedValidHash,
        allowLocalTestOrigin: true,
        headless: true,
        dataDirOverride: tempRoot,
        waitForCompletion: true,
      });
      assert.equal(directZaloSubmit.ok, false);
      if (!directZaloSubmit.ok) {
        assert.equal(directZaloSubmit.httpStatus, 409);
        assert.equal(directZaloSubmit.code, "DUPLICATE_LOCKED_SUBMISSION");
        assert.match(directZaloSubmit.error, /lịch sử Zalo/i);
      }
      assert.equal(countTable("google_form_batches"), batchesBeforeZalo);
      assert.equal(mockServer.submissions.length, postsBeforeZalo);

      // Corrupt Zalo locks file -> BOTH simulate & direct submit MUST fail-closed with 409 ZALO_LOCKS_UNREADABLE!
      fs.writeFileSync(zaloFile, "{corrupt-zalo-json", "utf8");
      const simCorruptZalo = simulateGoogleFormBatch({
        executionMode: "production",
        periodKey: "2026-W52",
        students: [stuZaloFree],
        allowLocalTestOrigin: true,
        dataDirOverride: tempRoot,
      });
      assert.equal(simCorruptZalo.ok, false);
      if (!simCorruptZalo.ok) {
        assert.equal(simCorruptZalo.httpStatus, 409);
        assert.equal(simCorruptZalo.code, "ZALO_LOCKS_UNREADABLE");
      }
      const routeSimCorrupt = await simulateRoute.POST(
        makeLocalRequest("/api/google-form/simulate", {
          method: "POST",
          body: JSON.stringify({
            executionMode: "production",
            periodKey: "2026-W52",
            students: [stuZaloFree],
          }),
        })
      );
      assert.equal(routeSimCorrupt.status, 409);

      const submitCorruptZalo = await submitGoogleFormBatch({
        executionMode: "production",
        periodKey: "2026-W52",
        students: [stuZaloLocked],
        confirmApproval: true,
        requestIdempotencyKey: "req-f2-corrupt-zalo",
        expectedApprovedSnapshotHash: craftedValidHash,
        allowLocalTestOrigin: true,
        headless: true,
        dataDirOverride: tempRoot,
        waitForCompletion: true,
      });
      assert.equal(submitCorruptZalo.ok, false);
      if (!submitCorruptZalo.ok) {
        assert.equal(submitCorruptZalo.httpStatus, 409);
        assert.equal(submitCorruptZalo.code, "ZALO_LOCKS_UNREADABLE");
      }
      assert.equal(countTable("google_form_batches"), batchesBeforeZalo);
      assert.equal(mockServer.submissions.length, postsBeforeZalo);
    } finally {
      if (fs.existsSync(zaloFile)) fs.unlinkSync(zaloFile);
    }
    check(
      "T28 (Finding #2): Shared Zalo-lock protection blocks Advanced simulate & direct submit and fails-closed on corrupt lock file"
    );

    // =========================================================================
    // T29 (Finding #3): Concurrent duplicate batch blocked while earlier rows are PENDING;
    //                   same-key replay still succeeds; CANCELLED_NOT_STARTED unlocks retry
    // =========================================================================
    await setMockForm("form_multi_ok");
    const stuPendingDup = {
      ...studentA,
      lmsStudentId: "stu_f3_pending_dup",
      studentName: "Đỗ Hoàng Phúc",
    };
    const simPendingDup = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuPendingDup],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simPendingDup.ok, true);
    if (!simPendingDup.ok || !simPendingDup.approvedSnapshotHash) throw new Error("simPendingDup failed");
    const pendingDupHash = simPendingDup.approvedSnapshotHash;

    let releaseF3Blocker!: () => void;
    const f3BlockerDone = new Promise<void>((resolve) => {
      releaseF3Blocker = resolve;
    });
    const f3BlockerTask = taskQueue.enqueue({
      id: "test-blocker-f3-pending",
      jobType: "CUSTOM",
      description: "Hold queue so batch #1 stays PENDING",
      execute: async () => {
        await f3BlockerDone;
        return "done";
      },
    });

    const f3Key1 = "req-f3-pending-batch-1";
    const batch1Pending = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuPendingDup],
      confirmApproval: true,
      requestIdempotencyKey: f3Key1,
      expectedApprovedSnapshotHash: pendingDupHash,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      waitForCompletion: false,
    });
    assert.equal(batch1Pending.ok, true);
    if (!batch1Pending.ok) throw new Error("batch1Pending failed");
    assert.equal(batch1Pending.queued, true);
    assert.equal(batch1Pending.submissions[0].status, "PENDING");

    // While row is PENDING: simulate MUST see ALREADY_LOCKED_SUBMISSION (PENDING)!
    const simWhilePending = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuPendingDup],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simWhilePending.ok, true);
    if (simWhilePending.ok) {
      assert.equal(simWhilePending.canApprove, false);
      assert.ok(
        simWhilePending.conflicts.some(
          (c) => c.kind === "ALREADY_LOCKED_SUBMISSION" && c.message.includes("PENDING")
        )
      );
    }

    // While row is PENDING: a 2nd batch with a NEW requestIdempotencyKey MUST be blocked 409 (0 extra batches)!
    const batchesBeforeF3Dup = countTable("google_form_batches");
    const dupWhilePending = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuPendingDup],
      confirmApproval: true,
      requestIdempotencyKey: "req-f3-pending-batch-2-new-key",
      expectedApprovedSnapshotHash: pendingDupHash,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      waitForCompletion: false,
    });
    assert.equal(dupWhilePending.ok, false);
    if (!dupWhilePending.ok) {
      assert.equal(dupWhilePending.httpStatus, 409);
      assert.equal(dupWhilePending.code, "DUPLICATE_LOCKED_SUBMISSION");
    }
    assert.equal(countTable("google_form_batches"), batchesBeforeF3Dup);

    // Tier-1 exact double-click replay with the SAME key while PENDING STILL succeeds as replayed!
    const replayWhilePending = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuPendingDup],
      confirmApproval: true,
      requestIdempotencyKey: f3Key1,
      expectedApprovedSnapshotHash: pendingDupHash,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      waitForCompletion: false,
    });
    assert.equal(replayWhilePending.ok, true);
    if (replayWhilePending.ok) {
      assert.equal(replayWhilePending.replayed, true);
      assert.equal(replayWhilePending.batch.batchId, batch1Pending.batch.batchId);
    }

    // Cancel batch #1 -> CANCELLED_NOT_STARTED unlocks retry!
    taskQueue.stopQueue();
    releaseF3Blocker();
    await f3BlockerTask;
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(googleFormRepo.getBatch(batch1Pending.batch.batchId)?.status, "CANCELLED");
    taskQueue.resumeQueue();

    const simAfterPendingCancel = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuPendingDup],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simAfterPendingCancel.ok, true);
    if (simAfterPendingCancel.ok) assert.equal(simAfterPendingCancel.canApprove, true);

    const retryAfterCancel = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuPendingDup],
      confirmApproval: true,
      requestIdempotencyKey: "req-f3-retry-after-cancel",
      expectedApprovedSnapshotHash: pendingDupHash,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      waitForCompletion: true,
    });
    assert.equal(retryAfterCancel.ok, true);
    if (retryAfterCancel.ok) {
      assert.equal(retryAfterCancel.submissions[0].status, "SUCCESS");
    }
    check(
      "T29 (Finding #3): PENDING rows block concurrent duplicate batches while preserving Tier-1 replay & unlocking after CANCELLED_NOT_STARTED"
    );

    // =========================================================================
    // T30 (Finding #9): Fail-fast FORM_STRUCTURE_ERROR cancels remaining students in batch (1 GET, 0 POSTs)
    // =========================================================================
    await setMockForm("form_missing_option");
    mockServer.resetCounts();
    const postsBeforeF9 = mockServer.submissions.length;
    const stuFse1 = {
      ...studentA,
      lmsStudentId: "stu_f9_fse_1",
      studentName: "Trần Gia Hưng",
    };
    const stuFse2 = {
      ...studentA,
      lmsStudentId: "stu_f9_fse_2",
      studentName: "Trần Ngọc Mai",
    };
    const simF9 = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuFse1, stuFse2],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simF9.ok, true);
    if (!simF9.ok || !simF9.approvedSnapshotHash) throw new Error("simF9 failed");
    const resF9 = await submitGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuFse1, stuFse2],
      confirmApproval: true,
      requestIdempotencyKey: "req-f9-failfast-structure",
      expectedApprovedSnapshotHash: simF9.approvedSnapshotHash,
      allowLocalTestOrigin: true,
      headless: true,
      dataDirOverride: tempRoot,
      waitForCompletion: true,
    });
    assert.equal(resF9.ok, true);
    if (resF9.ok) {
      assert.equal(resF9.submissions[0].status, "FAILED");
      assert.match(resF9.submissions[0].message, /\[FORM_STRUCTURE_ERROR\]/);
      assert.equal(
        resF9.submissions[1].status,
        "CANCELLED_NOT_STARTED",
        "Finding #9: Remaining students MUST be immediately CANCELLED_NOT_STARTED after FORM_STRUCTURE_ERROR!"
      );
      assert.match(resF9.submissions[1].message, /\[FORM_STRUCTURE_ERROR\]/);
      assert.equal(
        mockServer.requestCount(),
        1,
        `Finding #9: Expected exact 1 GET for fail-fast FORM_STRUCTURE_ERROR, got ${mockServer.requestCount()}`
      );
      assert.equal(mockServer.submissions.length, postsBeforeF9);
    }
    // Also verify FAILED row does NOT block retry in simulateGoogleFormBatch
    const simAfterF9Fail = simulateGoogleFormBatch({
      executionMode: "production",
      periodKey: "2026-W52",
      students: [stuFse1],
      allowLocalTestOrigin: true,
      dataDirOverride: tempRoot,
    });
    assert.equal(simAfterF9Fail.ok, true);
    if (simAfterF9Fail.ok) assert.equal(simAfterF9Fail.canApprove, true);
    check(
      "T30 (Finding #9): Fail-fast FORM_STRUCTURE_ERROR marks student #1 FAILED & immediately cancels student #2 (1 GET, 0 POSTs)"
    );

    // =========================================================================
    // T31 (Finding #10): Safe Google share query params on forms.gle short links
    //                    canonicalize cleanly while rejecting suspicious/unknown params
    // =========================================================================
    const fetchedShortUrls: string[] = [];
    const mockShortShareFetch: typeof fetch = async (input) => {
      const u = String(input);
      fetchedShortUrls.push(u);
      if (u === "https://forms.gle/AbCdEf12") {
        return new Response(null, {
          status: 302,
          headers: {
            Location: "https://docs.google.com/forms/d/e/1FAIpQLSe1234567890/viewform?usp=sf_link",
          },
        });
      }
      return new Response(
        `<!doctype html><html><body><script>var FB_PUBLIC_LOAD_DATA_ = [null,[null,[[1,"Tên của em là?",null,0,[[11,null,1]]]],null,null,null,null,null,null,"Form rút gọn"]];</script></body></html>`,
        { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } }
      );
    };
    const okShortParamRes = await resolveAndInspectGoogleFormUrl(
      "https://forms.gle/AbCdEf12?usp=sf_link&hl=vi",
      { fetchImpl: mockShortShareFetch }
    );
    assert.equal(okShortParamRes.ok, true, "forms.gle with ?usp=sf_link&hl=vi MUST resolve cleanly");
    if (okShortParamRes.ok) {
      assert.equal(okShortParamRes.inspection.resolvedFromShortLink, true);
      assert.equal(okShortParamRes.inspection.formId, "1FAIpQLSe1234567890");
    }
    assert.equal(
      fetchedShortUrls[0],
      "https://forms.gle/AbCdEf12",
      "forms.gle hop URL MUST be canonicalized without query params before fetching!"
    );

    let rejectedFetchCalled = false;
    const rejectFetch: typeof fetch = async () => {
      rejectedFetchCalled = true;
      throw new Error("Fetch MUST NOT be called for rejected forms.gle query params!");
    };
    const evilShortParamRes = await resolveAndInspectGoogleFormUrl(
      "https://forms.gle/AbCdEf12?redirect=https://evil.example",
      { fetchImpl: rejectFetch }
    );
    assert.equal(evilShortParamRes.ok, false);
    if (!evilShortParamRes.ok) {
      assert.equal(evilShortParamRes.httpStatus, 400);
      assert.equal(evilShortParamRes.code, "INVALID_URL");
    }
    const unknownShortParamRes = await resolveAndInspectGoogleFormUrl(
      "https://forms.gle/AbCdEf12?foo=bar",
      { fetchImpl: rejectFetch }
    );
    assert.equal(unknownShortParamRes.ok, false);
    if (!unknownShortParamRes.ok) {
      assert.equal(unknownShortParamRes.httpStatus, 400);
      assert.equal(unknownShortParamRes.code, "INVALID_URL");
    }
    assert.equal(rejectedFetchCalled, false);
    check(
      "T31 (Finding #10): forms.gle allows safe Google share query params (canonicalized pre-fetch) & rejects suspicious/unknown params"
    );

    // Final invariant: playwright-auth was NEVER created or touched!
    assert.equal(
      fs.existsSync(tempPwAuthDir),
      false,
      "Option A ephemeral browser MUST NEVER create or touch playwright-auth!"
    );

    console.log(
      `\n🎉 ALL ${passed}/32 GOOGLE FORM BACKEND + REAL PLAYWRIGHT CHROMIUM TESTS PASSED (isolated in ${tempRoot})!`
    );
  } finally {
    await new Promise<void>((resolve) => mockServer.server.close(() => resolve()));
    try {
      const { closeDb } = await import("../src/lib/db/sqlite");
      if (typeof closeDb === "function") closeDb();
    } catch {
      // ignore
    }
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on temp dir
    }
  }
}

run().catch((err) => {
  console.error("❌ TEST FAILED:", err);
  process.exit(1);
});
