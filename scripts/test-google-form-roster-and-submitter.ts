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
      <div role="button" tabindex="0" onclick="submitMockForm()">Gửi</div>
    </div>
  </div>

  <div id="confirm-slot"></div>

  <script>
    let selectedCampus = "";
    let selectedRadio = "";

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
    }

    function goPage2() {
      document.getElementById("page-1").classList.add("hidden");
      document.getElementById("page-2").classList.remove("hidden");
    }

    async function submitMockForm() {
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
      const mode = "${mode}";
      if (mode === "bare_disappear") {
        document.getElementById("form-wrapper").innerHTML = "";
        return;
      }
      if (mode === "post_submit_login_redirect") {
        window.location.href = "/ServiceLogin?continue=after_submit";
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
}> {
  const submissions: RecordedSubmission[] = [];
  let totalRequests = 0;

  const server = http.createServer((req, res) => {
    totalRequests += 1;
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;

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

    const viewMatch = pathname.match(/^\/forms\/d\/e\/([A-Za-z0-9_-]+)\/viewform\/?$/);
    if (req.method === "GET" && viewMatch) {
      const formId = viewMatch[1];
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
        submissions.push({ formId, body: bodyObj });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ recorded: true, formId }));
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
    } = await import("../src/lib/db/sqlite-backup");
    const { hashRequestIdempotencyKey } = await import("../src/lib/google-form/idempotency");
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

    // Final invariant: playwright-auth was NEVER created or touched!
    assert.equal(
      fs.existsSync(tempPwAuthDir),
      false,
      "Option A ephemeral browser MUST NEVER create or touch playwright-auth!"
    );

    console.log(
      `\n🎉 ALL ${passed}/15 GOOGLE FORM BACKEND + REAL PLAYWRIGHT CHROMIUM TESTS PASSED (isolated in ${tempRoot})!`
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
