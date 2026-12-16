/**
 * REGRESSION TEST — Audit v3.9.40 Fixes L09, L10, L11 (Checkpoint Playwright Fallback & SPCK Batch)
 *
 * 100% isolated inside `os.tmpdir()` (zero writes to workspace `data/`):
 * - [L09] Playwright fallback strict-roster (O4) when `students` is omitted (`no-roster`),
 *         `students: null` (`null-roster`, `null-roster-followup`), direct Playwright without API fallback,
 *         or NO `GetClassById` arrives after API 503 fallback (`no-payload`), PLUS bounded recovery when
 *         `GetClassById` arrives shortly after `openClassDrawer` (`delayed-payload-recovers`) and
 *         `control` / `status-only` compatibility (0 LT/TH touches across every scenario).
 * - [L10] Playwright Checkpoint score drift latch & slot uniqueness:
 *         `partial-slots`, `partial-other`, `null-att`, `null-att-standalone`, `null-slots-followup`,
 *         `dup-slot`, `dup-slot-across-responses`, `cleared-list`, `cleared-array`, `practice-null`,
 *         `practice-change`, `adv-minimal-wipes-areas`, AND `latch-cleared-only-by-complete-match`.
 * - [L11] `upsertClassSpckViaApi` multi-student narrow pre-write roster & slot verification:
 *         `none`, `deactivate-other`, `remove-other`, `duplicate`, `other-slot` (fast pre-upload fail,
 *         0 wasted uploads), `during-files`, `during-list`, `during-list-update` (`UpdateStudentWork`),
 *         `during-files-other-slot`, AND `single-student-rate-limit` (exact 1 `GetClassWriteContext` call).
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const isolatedTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3940-lms-cmt-"));
const tmpConfigDir = path.join(isolatedTmpRoot, "config");
const tmpDbPath = path.join(isolatedTmpRoot, "mindx_v3940_lms_cmt.db");
const tmpRunningClassesPath = path.join(isolatedTmpRoot, "running_classes.json");
const tmpSpckDir1 = path.join(isolatedTmpRoot, "spck_stu1");
const tmpSpckDir2 = path.join(isolatedTmpRoot, "spck_stu2");
fs.mkdirSync(tmpConfigDir, { recursive: true });
fs.mkdirSync(tmpSpckDir1, { recursive: true });
fs.mkdirSync(tmpSpckDir2, { recursive: true });

const realConfigDir = path.resolve(process.cwd(), "data", "config");
for (const cfgFile of ["courses_syllabus.json", "quick_tags.json"]) {
  const srcPath = path.join(realConfigDir, cfgFile);
  if (fs.existsSync(srcPath)) {
    fs.copyFileSync(srcPath, path.join(tmpConfigDir, cfgFile));
  }
}

const realDefaultThumb = path.join(realConfigDir, "default-spck-thumbnail.png");
const VALID_PNG = fs.existsSync(realDefaultThumb)
  ? fs.readFileSync(realDefaultThumb)
  : Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
      "base64"
    );
const thumb1 = path.join(tmpSpckDir1, "thumb1.png");
const thumb2 = path.join(tmpSpckDir2, "thumb2.png");
fs.writeFileSync(thumb1, VALID_PNG);
fs.writeFileSync(thumb2, VALID_PNG);

(process.env as Record<string, string | undefined>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = tmpDbPath;
process.env.MINDX_CONFIG_DIR = tmpConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = tmpRunningClassesPath;
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tmpConfigDir, "lms_class_ids.json");
process.env.MINDX_LMS_TOKEN_DIR = path.join(isolatedTmpRoot, "lms_tokens");
process.env.MINDX_ROLE_STATE_DIR = path.join(isolatedTmpRoot, "role_state");
process.env.ALLOWED_LOCAL_DIRS = isolatedTmpRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = isolatedTmpRoot;
process.env.MINDX_LMS_API_WRITE = "true";
process.env.HEADLESS_MODE = "true";
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "DUMMY_OFFLINE_ONLY";

function sha256(text: string): string {
  return crypto.createHash("sha256").update(String(text || "").trim(), "utf8").digest("hex");
}

function saveLmsClassIdMapping(classCode: string, lmsClassId: string): void {
  const storePath = process.env.MINDX_LMS_CLASS_IDS_PATH!;
  let cur: Record<string, string> = {};
  if (fs.existsSync(storePath)) {
    try {
      cur = JSON.parse(fs.readFileSync(storePath, "utf8"));
    } catch {}
  }
  cur[classCode.trim().toUpperCase()] = lmsClassId.trim();
  fs.writeFileSync(storePath, JSON.stringify(cur, null, 2), "utf8");
}

function makeFakeJwt(email: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ email, exp: Math.floor(Date.now() / 1000) + 7200 })
  ).toString("base64url");
  return `${header}.${payload}.sig`;
}

function makeLocalReq(urlStr: string, body: unknown): any {
  const raw = JSON.stringify(body);
  return new Request(urlStr, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      host: "127.0.0.1:3000",
      origin: "http://127.0.0.1:3000",
    },
    body: raw,
  });
}

function forwardHttpToLocalServer(params: {
  port: number;
  pathName: string;
  method: string;
  headers: Record<string, string>;
  body?: Buffer;
}): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: params.port,
        path: params.pathName,
        method: params.method,
        headers: params.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          const outHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") outHeaders[k.toLowerCase()] = v;
            else if (Array.isArray(v)) outHeaders[k.toLowerCase()] = v.join(", ");
          }
          resolve({
            status: res.statusCode || 200,
            headers: outHeaders,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on("error", reject);
    if (params.body) req.write(params.body);
    req.end();
  });
}

async function main() {
  console.log("=== [v3.9.40] AUDIT REGRESSION SUITE: L09, L10, L11 (LMS COMMENTS & SPCK BATCH) ===");

  const { chromium } = await import("playwright");
  const {
    classSessionRepo,
    closeDb,
    sessionFeedbackRepo,
    spckSessionRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const {
    setLmsBootstrapHandlerForTest,
    setLmsHttpTransportForTest,
  } = await import("../src/lib/lms/lms-http-client");
  const {
    COMPETENCY_AREA_SPECS,
    calculateCompetencyAveragePure,
  } = await import("../src/lib/checkpoint/checkpoint-competency");
  const { BrowserManager } = await import("../src/lib/playwright/browser-manager");
  const { authService } = await import("../src/lib/playwright/auth");
  const { LmsHelpers } = await import("../src/lib/playwright/lms-helpers");
  const { CommentSaver } = await import("../src/lib/playwright/save-comments");
  const { ClassSyncer } = await import("../src/lib/playwright/sync-class");
  const { POST: uploadLmsRoutePost } = await import("../src/app/api/spck/upload-lms/route");

  const teacherToken = makeFakeJwt("teacher.v3940@mindx.net.vn");
  const bm = BrowserManager.getInstance();
  const origGetPage = bm.getPage.bind(bm);
  const origEnsureAuth = authService.ensureAuthenticated.bind(authService);
  const origOpenDrawer = LmsHelpers.openClassDrawer.bind(LmsHelpers);
  const origSwitchTab = LmsHelpers.switchDrawerTab.bind(LmsHelpers);
  const origEnsureClean = LmsHelpers.ensureCleanDialogAndToast.bind(LmsHelpers);
  const origEnsureSlotReady = LmsHelpers.ensureCommentsSlotReady.bind(LmsHelpers);

  let browser: any = null;

  try {
    // =========================================================================
    // [1/2] L09 & L10: Playwright fallback strict-roster & Checkpoint drift/dup guards
    // =========================================================================
    console.log("\n[1/2] [L09 & L10] Kiểm tra Playwright fallback O4 (no-roster/null-roster/no-payload) & Checkpoint drift/dup-slot...");
    {
      const cpClassCode = "VT-CSA04-V3940";
      const cpSessionId = `${cpClassCode}_SESS_05`;
      const lmsClassId = "6c3940000000000000000001";
      const lmsSlotId = "6c3940000000000000000005";
      const lmsStuId = "6c39400000000000000000a1";
      const lmsAttId = "6c39400000000000000000b1";

      const desiredComp = {
        knowledgeSelfStudy: 5,
        knowledgeInClass: 4,
        skillCommunication: 5,
        skillComputerUse: 4,
        skillProblemSolving: 5,
        skillCreativity: 4,
        skillComputational: 5,
        attitudeHomework: 4,
        attitudeInClass: 5,
      };
      const desiredOrdered = COMPETENCY_AREA_SPECS.map((s) => (desiredComp as any)[s.key]);
      const sampleComment = [
        "📊 **Kết quả Checkpoint 1:** Lý thuyết **4.5/5.0** | Thực hành **5.0/5.0** | Điểm năng lực **4.56/5.0**",
        "- **Điểm mạnh của học viên:** Con nắm chắc tư duy lập trình và hoàn thành tốt bài kiểm tra.",
        "- **Điểm cần cải thiện:** Cần kiểm tra kỹ điều kiện biên trước khi nộp bài.",
        "- **Lời khuyên:** Ba mẹ tiếp tục đồng hành cùng con ở chặng tiếp theo.",
      ].join("\n");
      const sampleHtml = sampleComment
        .split("\n")
        .map((line) => `<p>${line.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")}</p>`)
        .join("");

      classSessionRepo.upsert({
        classId: cpClassCode,
        className: cpClassCode,
        sessionId: cpSessionId,
        sessionNumber: 5,
        date: "22/11/2026",
        topic: "Checkpoint 1",
      });
      studentRepo.upsert({
        studentId: "ST_QA_40",
        lmsStudentId: lmsStuId,
        classId: cpClassCode,
        fullName: "Nguyễn Quang Anh",
        isActive: 1,
      });

      setLmsHttpTransportForTest(async () => ({
        status: 503,
        headers: { "content-type": "application/json" },
        body: Buffer.from('{"errors":[{"message":"offline"}]}'),
      }));

      browser = await chromium.launch({ headless: true });

      type CpMode =
        | "control"
        | "status-only"
        | "inactive"
        | "missing"
        | "no-roster"
        | "null-roster"
        | "null-roster-followup"
        | "no-payload"
        | "no-roster-direct-pw"
        | "delayed-payload-recovers"
        | "partial-slots"
        | "partial-other"
        | "null-att"
        | "null-att-standalone"
        | "null-slots-followup"
        | "cleared-list"
        | "cleared-array"
        | "adv-minimal-wipes-areas"
        | "practice-null"
        | "practice-change"
        | "dup-slot"
        | "dup-slot-across-responses"
        | "latch-cleared-by-complete-match";

      const runCpCase = async (mode: CpMode) => {
        sessionFeedbackRepo.upsert({
          classId: cpClassCode,
          sessionId: cpSessionId,
          studentId: "ST_QA_40",
          attendanceStatus: "PRESENT",
          finalText: sampleComment,
          contentHash: sha256(sampleComment),
          status: "APPROVED",
          checkpointDataJson: JSON.stringify({
            cpStage: 1,
            isRobotics: false,
            theoryScore: 4.5,
            practiceScore: 5.0,
            competencyScores: desiredComp,
            competencyAverage: calculateCompetencyAveragePure(desiredComp),
          }),
        });

        const context = await browser.newContext();
        const page = await context.newPage();
        const origWait = page.waitForResponse.bind(page);
        (page as any).waitForResponse = (pred: any, opts?: any) => {
          const nextOpts =
            opts && typeof opts.timeout === "number" && opts.timeout >= 10000
              ? { ...opts, timeout: 600 }
              : opts;
          return origWait(pred, nextOpts);
        };
        (page as any).screenshot = async () => Buffer.alloc(0);

        const browserOps: string[] = [];
        let getClassCallCount = 0;

        await page.route("**/*", (route: any) => route.abort());
        await page.route("https://lms.mindx.edu.vn/**", async (route: any) => {
          await route.fulfill({ status: 200, contentType: "text/html", body: "<html><body></body></html>" });
        });
        await page.route("https://lms-api.mindx.edu.vn/**", async (route: any) => {
          if (route.request().method() === "OPTIONS") {
            await route.fulfill({
              status: 204,
              headers: {
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "POST, OPTIONS",
                "Access-Control-Allow-Headers": "Content-Type, Authorization",
              },
            });
            return;
          }
          const parsed = JSON.parse(route.request().postData() || "{}");
          const op = String(parsed?.operationName || "");
          browserOps.push(op);

          if (op === "GetClassById" || op === "GetClassByIdMinimal") {
            getClassCallCount++;
            let studentsPayload: any = [
              { activeInClass: true, student: { id: lmsStuId, fullName: "Nguyễn Quang Anh" } },
            ];
            if (mode === "inactive") {
              studentsPayload = [
                { activeInClass: false, student: { id: lmsStuId, fullName: "Nguyễn Quang Anh" } },
              ];
            } else if (mode === "missing") {
              studentsPayload = [];
            } else if (mode === "status-only") {
              studentsPayload = [{ student: { id: lmsStuId, fullName: "Nguyễn Quang Anh" } }];
            }

            const attObj: any = {
              _id: lmsAttId,
              status: "ATTENDED",
              student: { id: lmsStuId, fullName: "Nguyễn Quang Anh" },
              commentByAreas: [
                {
                  type: "CHECKPOINT",
                  commentAreaId: "score",
                  checkpoint: { checkpointScore: 4.5, practiceScore: 5.0 },
                },
              ],
            };

            if (mode === "practice-null") {
              attObj.commentByAreas[0].checkpoint.practiceScore = null;
            } else if (mode === "practice-change") {
              attObj.commentByAreas[0].checkpoint.practiceScore = 1;
            } else if (mode === "cleared-array") {
              attObj.commentByAreas = [];
            } else if (mode === "adv-minimal-wipes-areas") {
              if (getClassCallCount === 1) {
                attObj.commentByAreas[0].checkpoint.checkpointScore = 1;
              } else {
                delete attObj.commentByAreas;
              }
            }

            const classBody: any = {
              id: lmsClassId,
              name: cpClassCode,
              students: studentsPayload,
              slots: [{ _id: lmsSlotId, index: 4, studentAttendance: [attObj] }],
            };

            if (mode === "no-roster" || mode === "no-roster-direct-pw") {
              delete classBody.students;
            } else if (mode === "null-roster") {
              classBody.students = null;
            } else if (mode === "null-roster-followup" && getClassCallCount >= 2) {
              classBody.students = null;
            } else if (mode === "null-att-standalone") {
              classBody.slots[0].studentAttendance = null;
            } else if (mode === "dup-slot") {
              classBody.slots.push({
                ...classBody.slots[0],
                _id: "6c3940000000000000000099",
                studentAttendance: [{ ...attObj, commentByAreas: [] }],
              });
            } else if (mode === "dup-slot-across-responses" && getClassCallCount >= 2) {
              classBody.slots = [
                {
                  _id: "6c3940000000000000000099",
                  index: 4,
                  studentAttendance: [attObj],
                },
              ];
            } else if (
              mode === "partial-slots" ||
              mode === "partial-other" ||
              mode === "cleared-list" ||
              mode === "null-att" ||
              mode === "null-slots-followup"
            ) {
              if (getClassCallCount === 1) {
                attObj.commentByAreas[0].checkpoint.checkpointScore = 1;
              } else if (mode === "partial-slots") {
                classBody.slots = [];
              } else if (mode === "partial-other") {
                classBody.slots = [{ _id: "6c3940000000000000000088", index: 1 }];
              } else if (mode === "cleared-list") {
                classBody.slots[0].studentAttendance = [];
              } else if (mode === "null-att") {
                classBody.slots[0].studentAttendance = null;
              } else if (mode === "null-slots-followup") {
                classBody.slots = null;
              }
            } else if (mode === "latch-cleared-by-complete-match") {
              if (getClassCallCount === 1) {
                attObj.commentByAreas[0].checkpoint.checkpointScore = 1;
              } else if (getClassCallCount === 2) {
                classBody.slots = [];
              }
              // Call 3 returns complete matching 4.5 / 5.0 -> clears latch!
            }

            await route.fulfill({
              status: 200,
              contentType: "application/json",
              headers: { "Access-Control-Allow-Origin": "*" },
              body: JSON.stringify({ data: { classesById: classBody } }),
            });
            return;
          }

          await route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: { "Access-Control-Allow-Origin": "*" },
            body: JSON.stringify({
              data: {
                classes: {
                  updateSlotComment: {
                    id: lmsClassId,
                    name: cpClassCode,
                    slots: [
                      {
                        _id: lmsSlotId,
                        index: 4,
                        studentAttendance: [
                          {
                            _id: lmsAttId,
                            comment: sampleHtml,
                            student: { id: lmsStuId },
                            commentByAreas: [
                              ...desiredOrdered.map((g, i) => ({
                                type: "RATE",
                                commentAreaId: `r${i}`,
                                grade: g,
                              })),
                              { type: "CONTENT", content: sampleHtml },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                },
              },
            }),
          });
        });

        const dnlBlocksHtml = COMPETENCY_AREA_SPECS.map(
          (spec, idx) => `
            <div class="dnl-row" data-idx="${idx}">
              <p>${spec.labelVi}</p>
              <div class="radios">
                ${[1, 2, 3, 4, 5]
                  .map((v) => `<label><span>${v}</span><input type="radio" name="dnl_${idx}" value="${v}" /></label>`)
                  .join("")}
              </div>
              <textarea class="dnl-note"></textarea>
            </div>
          `
        ).join("");

        await page.goto("https://lms.mindx.edu.vn/admin/classes");
        await page.setContent(`
          <html><body>
            <div aria-labelledby="class-detail" class="MuiDrawer-paperAnchorRight">
              <div id="class-comments-slot-carousel-4" class="slot-item active"><div class="info-container">#5</div></div>
              <div class="comment-list-table">
                <table><tbody>
                  <tr data-student-id="ST_QA_40">
                    <td>Nguyễn Quang Anh</td>
                    <td><button type="button" class="open-btn">Nhận xét học sinh</button></td>
                  </tr>
                </tbody></table>
              </div>
            </div>
            <div id="modal-root"></div>
          </body></html>
        `);

        await page.addScriptTag({
          content: `
            (function() {
              var dnlBlocksHtml = ${JSON.stringify(dnlBlocksHtml)};
              var lmsClassId = ${JSON.stringify(lmsClassId)};
              var lmsSlotId = ${JSON.stringify(lmsSlotId)};
              var lmsStuId = ${JSON.stringify(lmsStuId)};
              var lmsAttId = ${JSON.stringify(lmsAttId)};
              window.savedHtml = "";
              window.savedRadioVals = [];
              window.ltTouches = 0;

              document.addEventListener("keydown", function(e) {
                if (e.key === "Escape") document.getElementById("modal-root").innerHTML = "";
              });

              function buildEditDialog(initialHtml, initialRadios) {
                var modalRoot = document.getElementById("modal-root");
                modalRoot.innerHTML =
                  '<div role="dialog">' +
                  '<input type="number" id="lt-num" value="4.5" />' +
                  '<input type="number" id="th-num" value="5.0" />' +
                  dnlBlocksHtml +
                  '<div class="ql-editor" contenteditable="true" id="cp-editor">' + initialHtml + '</div>' +
                  '<button type="button" id="cp-save">Save</button>' +
                  '</div>';
                document.getElementById("lt-num").addEventListener("input", function() { window.ltTouches++; });
                document.getElementById("th-num").addEventListener("input", function() { window.ltTouches++; });
                if (initialRadios.length === 9) {
                  for (var idx = 0; idx < 9; idx++) {
                    var r = modalRoot.querySelector('input[name="dnl_' + idx + '"][value="' + initialRadios[idx] + '"]');
                    if (r) r.checked = true;
                  }
                }
                document.getElementById("cp-save").onclick = async function() {
                  var html = document.getElementById("cp-editor").innerHTML;
                  var vals = [];
                  for (var i = 0; i < 9; i++) {
                    var checked = modalRoot.querySelector('input[name="dnl_' + i + '"]:checked');
                    vals.push(checked ? Number(checked.value) : 0);
                  }
                  window.savedHtml = html;
                  window.savedRadioVals = vals;
                  modalRoot.innerHTML = "";
                  await fetch("https://lms-api.mindx.edu.vn/graphql", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      operationName: "UpdateSlotComment",
                      variables: {
                        payload: {
                          classId: lmsClassId,
                          slotId: lmsSlotId,
                          sessionNumber: 5,
                          studentComment: {
                            studentAttendanceId: lmsAttId,
                            studentId: lmsStuId,
                            content: html,
                            byAreas: vals
                              .map(function(v, idx) { return { commentAreaId: "r" + idx, type: "RATE", grade: v }; })
                              .concat([{ type: "CONTENT", content: html }]),
                          },
                        },
                      },
                    }),
                  });
                };
              }

              document.querySelectorAll(".open-btn").forEach(function(btn) {
                btn.addEventListener("click", function() {
                  if (window.savedHtml) buildEditDialog(window.savedHtml, window.savedRadioVals);
                  else buildEditDialog("", []);
                });
              });
            })();
          `,
        });

        bm.getPage = async () => page;
        authService.ensureAuthenticated = async () => {};
        LmsHelpers.openClassDrawer = async (p: any) => {
          if (mode === "no-payload") return;
          if (mode === "delayed-payload-recovers") {
            // Fire GetClassById asynchronously ~120ms later (inside bounded 400ms wait)
            setTimeout(() => {
              p.evaluate(async (cid: string) => {
                await fetch("https://lms-api.mindx.edu.vn/graphql", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ operationName: "GetClassById", variables: { id: cid } }),
                });
              }, lmsClassId).catch(() => {});
            }, 120);
            return;
          }
          await p.evaluate(async (cid: string) => {
            await fetch("https://lms-api.mindx.edu.vn/graphql", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ operationName: "GetClassById", variables: { id: cid } }),
            });
          }, lmsClassId);
          if (
            mode === "null-roster-followup" ||
            mode === "partial-slots" ||
            mode === "partial-other" ||
            mode === "cleared-list" ||
            mode === "null-att" ||
            mode === "null-slots-followup" ||
            mode === "adv-minimal-wipes-areas" ||
            mode === "dup-slot-across-responses" ||
            mode === "latch-cleared-by-complete-match"
          ) {
            await p.evaluate(async (cid: string) => {
              await fetch("https://lms-api.mindx.edu.vn/graphql", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ operationName: "GetClassByIdMinimal", variables: { id: cid } }),
              });
            }, lmsClassId);
          }
          if (mode === "latch-cleared-by-complete-match") {
            await p.evaluate(async (cid: string) => {
              await fetch("https://lms-api.mindx.edu.vn/graphql", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ operationName: "GetClassById", variables: { id: cid } }),
              });
            }, lmsClassId);
          }
        };
        LmsHelpers.switchDrawerTab = async () => {};
        LmsHelpers.ensureCleanDialogAndToast = async () => {};
        LmsHelpers.ensureCommentsSlotReady = async () => ({
          drawer: page.locator('[aria-labelledby="class-detail"]').first(),
          slotItem: page.locator("#class-comments-slot-carousel-4").first(),
          isSlotActive: true,
        });

        const res = await CommentSaver.saveComments({
          classId: cpClassCode,
          classCode: cpClassCode,
          sessionId: cpSessionId,
          studentId: "ST_QA_40",
          preferApiWrite: mode !== "no-roster-direct-pw",
          ...(mode === "no-roster-direct-pw" ? { forcePlaywright: true } : {}),
          lmsClassIdOverride: lmsClassId,
          authTokenOverride: teacherToken,
          graphqlEndpoint: "http://127.0.0.1:65531/graphql",
        });
        const ltTouches = await page.evaluate(() => (window as any).ltTouches);
        const dbRow = sessionFeedbackRepo.findOne(cpClassCode, cpSessionId, "ST_QA_40");
        await context.close();
        const writes = browserOps.filter((op) => op === "UpdateSlotComment").length;
        return { res, ltTouches, dbRow, writes };
      };

      // Controls & recovery that MUST succeed with 1 write, VERIFIED, 0 LT/TH touches
      for (const okMode of [
        "control",
        "status-only",
        "delayed-payload-recovers",
        "latch-cleared-by-complete-match",
      ] as const) {
        const out = await runCpCase(okMode);
        assert.equal(out.writes, 1, `L09/L10 ${okMode}: must write once (res=${JSON.stringify(out.res)})`);
        assert.equal(out.res.verifiedCount, 1, `L09/L10 ${okMode}: must verify`);
        assert.equal(out.dbRow?.status, "VERIFIED", `L09/L10 ${okMode}: DB status must be VERIFIED`);
        assert.equal(out.ltTouches, 0, `L09/L10 ${okMode}: MUST keep 0 LT/TH touches`);
      }

      // L09 strict-roster blocks -> MUST fail closed BEFORE Save (0 writes, DRAFT, [Active Guard], 0 touches)
      for (const l09Mode of [
        "inactive",
        "missing",
        "no-roster",
        "null-roster",
        "null-roster-followup",
        "no-payload",
        "no-roster-direct-pw",
      ] as const) {
        const out = await runCpCase(l09Mode);
        assert.equal(out.writes, 0, `L09 ${l09Mode}: MUST perform 0 UpdateSlotComment writes`);
        assert.equal(out.res.verifiedCount, 0);
        assert.equal(out.res.failedCount, 1);
        assert.equal(out.dbRow?.status, "DRAFT", `L09 ${l09Mode}: MUST demote DB to DRAFT`);
        assert.match(String(out.res.results[0]?.error || ""), /Active Guard/i);
        assert.equal(out.ltTouches, 0, `L09 ${l09Mode}: MUST keep 0 LT/TH touches`);
      }

      // L10 Checkpoint drift & null attendance/slots -> 0 writes, DRAFT, [Checkpoint Score Drift], 0 touches
      for (const l10DriftMode of [
        "partial-slots",
        "partial-other",
        "null-att",
        "null-att-standalone",
        "null-slots-followup",
        "cleared-list",
        "cleared-array",
        "adv-minimal-wipes-areas",
        "practice-null",
        "practice-change",
      ] as const) {
        const out = await runCpCase(l10DriftMode);
        assert.equal(out.writes, 0, `L10 ${l10DriftMode}: MUST perform 0 UpdateSlotComment writes`);
        assert.equal(out.res.verifiedCount, 0);
        assert.equal(out.res.failedCount, 1);
        assert.equal(out.dbRow?.status, "DRAFT", `L10 ${l10DriftMode}: MUST demote DB to DRAFT`);
        assert.match(String(out.res.results[0]?.error || ""), /Checkpoint Score Drift/i);
        assert.equal(out.ltTouches, 0, `L10 ${l10DriftMode}: MUST keep 0 LT/TH touches`);
      }

      // L10 duplicate slot (same response & across responses) -> 0 writes, DRAFT, [Identity Guard], 0 touches
      for (const dupMode of ["dup-slot", "dup-slot-across-responses"] as const) {
        const out = await runCpCase(dupMode);
        assert.equal(out.writes, 0, `L10 ${dupMode}: MUST perform 0 UpdateSlotComment writes`);
        assert.equal(out.res.verifiedCount, 0);
        assert.equal(out.res.failedCount, 1);
        assert.equal(out.dbRow?.status, "DRAFT", `L10 ${dupMode}: MUST demote DB to DRAFT`);
        assert.match(String(out.res.results[0]?.error || ""), /Identity Guard/i);
        assert.equal(out.ltTouches, 0, `L10 ${dupMode}: MUST keep 0 LT/TH touches`);
      }

      // [Round 2 P1 #2] Reused singleton Playwright Page regressions (L09 stale roster cache + L10 slots: null)
      {
        const lmsStu2Id = "6c39400000000000000000a2";
        const lmsAtt2Id = "6c39400000000000000000b2";
        studentRepo.upsert({
          studentId: "ST_QA_40B",
          lmsStudentId: lmsStu2Id,
          classId: cpClassCode,
          fullName: "Trần Minh Quân",
          isActive: 1,
        });

        const seedCpRow = (sid: string) => {
          sessionFeedbackRepo.upsert({
            classId: cpClassCode,
            sessionId: cpSessionId,
            studentId: sid,
            attendanceStatus: "PRESENT",
            finalText: sampleComment,
            contentHash: sha256(sampleComment),
            status: "APPROVED",
            checkpointDataJson: JSON.stringify({
              cpStage: 1,
              isRobotics: false,
              theoryScore: 4.5,
              practiceScore: 5.0,
              competencyScores: desiredComp,
              competencyAverage: calculateCompetencyAveragePure(desiredComp),
            }),
          });
        };

        const createReusedSingletonPage = async () => {
          const context = await browser.newContext();
          const page = await context.newPage();
          const origWait = page.waitForResponse.bind(page);
          (page as any).waitForResponse = (pred: any, opts?: any) => {
            const nextOpts =
              opts && typeof opts.timeout === "number" && opts.timeout >= 10000
                ? { ...opts, timeout: 600 }
                : opts;
            return origWait(pred, nextOpts);
          };
          (page as any).screenshot = async () => Buffer.alloc(0);

          let writeCount = 0;
          let routeHandlerMode: "ok" | "omit-students" | "snap1-ok-snap2-null-slots" = "ok";
          let classCallsInStep = 0;

          await page.route("**/*", (route: any) => route.abort());
          await page.route("https://lms.mindx.edu.vn/**", async (route: any) => {
            await route.fulfill({ status: 200, contentType: "text/html", body: "<html><body></body></html>" });
          });
          await page.route("https://lms-api.mindx.edu.vn/**", async (route: any) => {
            if (route.request().method() === "OPTIONS") {
              await route.fulfill({
                status: 204,
                headers: {
                  "Access-Control-Allow-Origin": "*",
                  "Access-Control-Allow-Methods": "POST, OPTIONS",
                  "Access-Control-Allow-Headers": "Content-Type, Authorization",
                },
              });
              return;
            }
            const parsed = JSON.parse(route.request().postData() || "{}");
            const op = String(parsed?.operationName || "");
            if (op === "GetClassById" || op === "GetClassByIdMinimal") {
              classCallsInStep++;
              const classBody: any = {
                id: lmsClassId,
                name: cpClassCode,
                students: [
                  { activeInClass: true, student: { id: lmsStuId, fullName: "Nguyễn Quang Anh" } },
                  { activeInClass: true, student: { id: lmsStu2Id, fullName: "Trần Minh Quân" } },
                ],
                slots: [
                  {
                    _id: lmsSlotId,
                    index: 4,
                    studentAttendance: [
                      {
                        _id: lmsAttId,
                        status: "ATTENDED",
                        student: { id: lmsStuId, fullName: "Nguyễn Quang Anh" },
                        commentByAreas: [
                          {
                            type: "CHECKPOINT",
                            commentAreaId: "score",
                            checkpoint: { checkpointScore: 4.5, practiceScore: 5.0 },
                          },
                        ],
                      },
                      {
                        _id: lmsAtt2Id,
                        status: "ATTENDED",
                        student: { id: lmsStu2Id, fullName: "Trần Minh Quân" },
                        commentByAreas: [
                          {
                            type: "CHECKPOINT",
                            commentAreaId: "score",
                            checkpoint: { checkpointScore: 4.5, practiceScore: 5.0 },
                          },
                        ],
                      },
                    ],
                  },
                ],
              };
              if (routeHandlerMode === "omit-students") {
                delete classBody.students;
              } else if (routeHandlerMode === "snap1-ok-snap2-null-slots" && classCallsInStep >= 2) {
                classBody.slots = null;
              }
              await route.fulfill({
                status: 200,
                contentType: "application/json",
                headers: { "Access-Control-Allow-Origin": "*" },
                body: JSON.stringify({ data: { classesById: classBody } }),
              });
              return;
            }
            writeCount++;
            const reqStuId = String(parsed?.variables?.payload?.studentComment?.studentId || lmsStuId);
            const reqAttId = String(
              parsed?.variables?.payload?.studentComment?.studentAttendanceId || lmsAttId
            );
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              headers: { "Access-Control-Allow-Origin": "*" },
              body: JSON.stringify({
                data: {
                  classes: {
                    updateSlotComment: {
                      id: lmsClassId,
                      name: cpClassCode,
                      slots: [
                        {
                          _id: lmsSlotId,
                          index: 4,
                          studentAttendance: [
                            {
                              _id: reqAttId,
                              comment: sampleHtml,
                              student: { id: reqStuId },
                              commentByAreas: [
                                ...desiredOrdered.map((g, i) => ({
                                  type: "RATE",
                                  commentAreaId: `r${i}`,
                                  grade: g,
                                })),
                                { type: "CONTENT", content: sampleHtml },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  },
                },
              }),
            });
          });

          const dnlBlocksHtml = COMPETENCY_AREA_SPECS.map(
            (spec, idx) => `
              <div class="dnl-row" data-idx="${idx}">
                <p>${spec.labelVi}</p>
                <div class="radios">
                  ${[1, 2, 3, 4, 5]
                    .map((v) => `<label><span>${v}</span><input type="radio" name="dnl_${idx}" value="${v}" /></label>`)
                    .join("")}
                </div>
                <textarea class="dnl-note"></textarea>
              </div>
            `
          ).join("");

          await page.goto("https://lms.mindx.edu.vn/admin/classes");
          await page.setContent(`
            <html><body>
              <div aria-labelledby="class-detail" class="MuiDrawer-paperAnchorRight">
                <div id="class-comments-slot-carousel-4" class="slot-item active"><div class="info-container">#5</div></div>
                <div class="comment-list-table">
                  <table><tbody>
                    <tr data-student-id="ST_QA_40">
                      <td>Nguyễn Quang Anh</td>
                      <td><button type="button" class="open-btn" data-stu="${lmsStuId}" data-att="${lmsAttId}">Nhận xét học sinh</button></td>
                    </tr>
                    <tr data-student-id="ST_QA_40B">
                      <td>Trần Minh Quân</td>
                      <td><button type="button" class="open-btn" data-stu="${lmsStu2Id}" data-att="${lmsAtt2Id}">Nhận xét học sinh</button></td>
                    </tr>
                  </tbody></table>
                </div>
              </div>
              <div id="modal-root"></div>
            </body></html>
          `);
          await page.addScriptTag({
            content: `
              (function() {
                var dnlBlocksHtml = ${JSON.stringify(dnlBlocksHtml)};
                var lmsClassId = ${JSON.stringify(lmsClassId)};
                var lmsSlotId = ${JSON.stringify(lmsSlotId)};
                window.savedByStu = {};
                window.ltTouches = 0;
                document.addEventListener("keydown", function(e) {
                  if (e.key === "Escape") document.getElementById("modal-root").innerHTML = "";
                });
                function buildEditDialog(stuId, attId) {
                  var modalRoot = document.getElementById("modal-root");
                  var saved = window.savedByStu[stuId] || { html: "", vals: [] };
                  modalRoot.innerHTML =
                    '<div role="dialog">' +
                    '<input type="number" id="lt-num" value="4.5" />' +
                    '<input type="number" id="th-num" value="5.0" />' +
                    dnlBlocksHtml +
                    '<div class="ql-editor" contenteditable="true" id="cp-editor">' + saved.html + '</div>' +
                    '<button type="button" id="cp-save">Save</button>' +
                    '</div>';
                  document.getElementById("lt-num").addEventListener("input", function() { window.ltTouches++; });
                  document.getElementById("th-num").addEventListener("input", function() { window.ltTouches++; });
                  if (saved.vals.length === 9) {
                    for (var idx = 0; idx < 9; idx++) {
                      var r = modalRoot.querySelector('input[name="dnl_' + idx + '"][value="' + saved.vals[idx] + '"]');
                      if (r) r.checked = true;
                    }
                  }
                  document.getElementById("cp-save").onclick = async function() {
                    var html = document.getElementById("cp-editor").innerHTML;
                    var vals = [];
                    for (var i = 0; i < 9; i++) {
                      var checked = modalRoot.querySelector('input[name="dnl_' + i + '"]:checked');
                      vals.push(checked ? Number(checked.value) : 0);
                    }
                    window.savedByStu[stuId] = { html: html, vals: vals };
                    modalRoot.innerHTML = "";
                    await fetch("https://lms-api.mindx.edu.vn/graphql", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({
                        operationName: "UpdateSlotComment",
                        variables: {
                          payload: {
                            classId: lmsClassId,
                            slotId: lmsSlotId,
                            sessionNumber: 5,
                            studentComment: {
                              studentAttendanceId: attId,
                              studentId: stuId,
                              content: html,
                              byAreas: vals
                                .map(function(v, idx) { return { commentAreaId: "r" + idx, type: "RATE", grade: v }; })
                                .concat([{ type: "CONTENT", content: html }]),
                            },
                          },
                        },
                      }),
                    });
                  };
                }
                document.querySelectorAll(".open-btn").forEach(function(btn) {
                  btn.addEventListener("click", function() {
                    buildEditDialog(btn.getAttribute("data-stu"), btn.getAttribute("data-att"));
                  });
                });
              })();
            `,
          });

          return {
            context,
            page,
            setRouteMode: (m: "ok" | "omit-students" | "snap1-ok-snap2-null-slots") => {
              routeHandlerMode = m;
              classCallsInStep = 0;
            },
            getWriteCount: () => writeCount,
            resetWriteCount: () => {
              writeCount = 0;
            },
          };
        };

        // Case R2-A: Reused singleton Page L09 no-payload & no-roster MUST NOT reuse prior-run roster
        {
          const h = await createReusedSingletonPage();
          bm.getPage = async () => h.page;
          authService.ensureAuthenticated = async () => {};
          LmsHelpers.switchDrawerTab = async () => {};
          LmsHelpers.ensureCleanDialogAndToast = async () => {};
          LmsHelpers.ensureCommentsSlotReady = async () => ({
            drawer: h.page.locator('[aria-labelledby="class-detail"]').first(),
            slotItem: h.page.locator("#class-comments-slot-carousel-4").first(),
            isSlotActive: true,
          });

          // Call 1 (ST_1): emits valid GetClassById -> succeeds and populates reused page cache
          seedCpRow("ST_QA_40");
          h.setRouteMode("ok");
          LmsHelpers.openClassDrawer = async (p: any) => {
            await p.evaluate(async (cid: string) => {
              await fetch("https://lms-api.mindx.edu.vn/graphql", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ operationName: "GetClassById", variables: { id: cid } }),
              });
            }, lmsClassId);
          };
          const call1 = await CommentSaver.saveComments({
            classId: cpClassCode,
            classCode: cpClassCode,
            sessionId: cpSessionId,
            studentId: "ST_QA_40",
            preferApiWrite: true,
            lmsClassIdOverride: lmsClassId,
            authTokenOverride: teacherToken,
            graphqlEndpoint: "http://127.0.0.1:65531/graphql",
          });
          assert.equal(call1.verifiedCount, 1);
          assert.equal(h.getWriteCount(), 1);

          // Call 2 (ST_2, SAME reused Page): API 503 fallback with NO GetClassById -> MUST FAIL CLOSED!
          seedCpRow("ST_QA_40B");
          h.resetWriteCount();
          LmsHelpers.openClassDrawer = async () => {};
          const call2 = await CommentSaver.saveComments({
            classId: cpClassCode,
            classCode: cpClassCode,
            sessionId: cpSessionId,
            studentId: "ST_QA_40B",
            preferApiWrite: true,
            lmsClassIdOverride: lmsClassId,
            authTokenOverride: teacherToken,
            graphqlEndpoint: "http://127.0.0.1:65531/graphql",
          });
          assert.equal(h.getWriteCount(), 0, "R2-A Call 2 reused-page no-payload MUST perform 0 writes");
          assert.equal(call2.verifiedCount, 0);
          assert.equal(sessionFeedbackRepo.findOne(cpClassCode, cpSessionId, "ST_QA_40B")?.status, "DRAFT");
          assert.match(String(call2.results[0]?.error || ""), /Active Guard/i);

          // Call 3 (ST_2, SAME reused Page): GetClassById omits `students` -> MUST NOT inherit Call 1's students!
          seedCpRow("ST_QA_40B");
          h.resetWriteCount();
          h.setRouteMode("omit-students");
          LmsHelpers.openClassDrawer = async (p: any) => {
            await p.evaluate(async (cid: string) => {
              await fetch("https://lms-api.mindx.edu.vn/graphql", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ operationName: "GetClassByIdMinimal", variables: { id: cid } }),
              });
            }, lmsClassId);
          };
          const call3 = await CommentSaver.saveComments({
            classId: cpClassCode,
            classCode: cpClassCode,
            sessionId: cpSessionId,
            studentId: "ST_QA_40B",
            preferApiWrite: true,
            lmsClassIdOverride: lmsClassId,
            authTokenOverride: teacherToken,
            graphqlEndpoint: "http://127.0.0.1:65531/graphql",
          });
          assert.equal(h.getWriteCount(), 0, "R2-A Call 3 reused-page no-roster MUST perform 0 writes");
          assert.equal(call3.verifiedCount, 0);
          assert.equal(sessionFeedbackRepo.findOne(cpClassCode, cpSessionId, "ST_QA_40B")?.status, "DRAFT");
          assert.match(String(call3.results[0]?.error || ""), /Active Guard/i);
          assert.equal(await h.page.evaluate(() => (window as any).ltTouches), 0);
          await h.context.close();
        }

        // Case R2-B: Reused singleton Page L10 `slots: null` MUST NOT be masked by `prevPayload.slots`
        {
          const h = await createReusedSingletonPage();
          bm.getPage = async () => h.page;
          authService.ensureAuthenticated = async () => {};
          LmsHelpers.switchDrawerTab = async () => {};
          LmsHelpers.ensureCleanDialogAndToast = async () => {};
          LmsHelpers.ensureCommentsSlotReady = async () => ({
            drawer: h.page.locator('[aria-labelledby="class-detail"]').first(),
            slotItem: h.page.locator("#class-comments-slot-carousel-4").first(),
            isSlotActive: true,
          });

          // Call 1 (ST_1): Snap1(ok) -> Snap2(slots: null) -> blocked with 0 writes
          seedCpRow("ST_QA_40");
          h.setRouteMode("snap1-ok-snap2-null-slots");
          LmsHelpers.openClassDrawer = async (p: any) => {
            await p.evaluate(async (cid: string) => {
              await fetch("https://lms-api.mindx.edu.vn/graphql", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ operationName: "GetClassById", variables: { id: cid } }),
              });
              await fetch("https://lms-api.mindx.edu.vn/graphql", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ operationName: "GetClassByIdMinimal", variables: { id: cid } }),
              });
            }, lmsClassId);
          };
          const s1Res = await CommentSaver.saveComments({
            classId: cpClassCode,
            classCode: cpClassCode,
            sessionId: cpSessionId,
            studentId: "ST_QA_40",
            forcePlaywright: true,
            lmsClassIdOverride: lmsClassId,
          });
          assert.equal(h.getWriteCount(), 0, "R2-B Call 1 slots: null MUST perform 0 writes");
          assert.equal(s1Res.verifiedCount, 0);
          assert.equal(sessionFeedbackRepo.findOne(cpClassCode, cpSessionId, "ST_QA_40")?.status, "DRAFT");
          assert.match(String(s1Res.results[0]?.error || ""), /Checkpoint Score Drift/i);

          // Call 2 (ST_2, SAME reused Page, forcePlaywright: true, NO new GetClassById) -> MUST STILL BLOCK!
          seedCpRow("ST_QA_40B");
          h.resetWriteCount();
          LmsHelpers.openClassDrawer = async () => {};
          const s2Res = await CommentSaver.saveComments({
            classId: cpClassCode,
            classCode: cpClassCode,
            sessionId: cpSessionId,
            studentId: "ST_QA_40B",
            forcePlaywright: true,
            lmsClassIdOverride: lmsClassId,
          });
          assert.equal(h.getWriteCount(), 0, "R2-B Call 2 reused-page slots: null MUST STILL perform 0 writes");
          assert.equal(s2Res.verifiedCount, 0);
          assert.equal(sessionFeedbackRepo.findOne(cpClassCode, cpSessionId, "ST_QA_40B")?.status, "DRAFT");
          assert.match(String(s2Res.results[0]?.error || ""), /Checkpoint Score Drift/i);

          // Call 3 (ST_2, SAME reused Page): fresh complete valid GetClassById clears latch -> VERIFIED
          seedCpRow("ST_QA_40B");
          h.resetWriteCount();
          h.setRouteMode("ok");
          LmsHelpers.openClassDrawer = async (p: any) => {
            await p.evaluate(async (cid: string) => {
              await fetch("https://lms-api.mindx.edu.vn/graphql", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ operationName: "GetClassById", variables: { id: cid } }),
              });
            }, lmsClassId);
          };
          const s3Res = await CommentSaver.saveComments({
            classId: cpClassCode,
            classCode: cpClassCode,
            sessionId: cpSessionId,
            studentId: "ST_QA_40B",
            forcePlaywright: true,
            lmsClassIdOverride: lmsClassId,
          });
          assert.equal(h.getWriteCount(), 1, "R2-B Call 3 fresh valid GetClassById must recover and write once");
          assert.equal(s3Res.verifiedCount, 1);
          assert.equal(sessionFeedbackRepo.findOne(cpClassCode, cpSessionId, "ST_QA_40B")?.status, "VERIFIED");
          assert.equal(await h.page.evaluate(() => (window as any).ltTouches), 0);
          await h.context.close();
        }
      }

      setLmsHttpTransportForTest(null);
      console.log("  -> PASS [L09 & L10] (23/23 fresh + 2 reused singleton Page suites, 0 LT/TH touches).");
    }

    // =========================================================================
    // [2/2] L11: SPCK multi-student batch narrow pre-write roster/slot check
    // =========================================================================
    console.log("\n[2/2] [L11] Kiểm tra khóa live roster & slotId sát trước ghi SPCK (during-files, during-list, UpdateStudentWork, rate-limit)...");
    {
      const spckClass = "VT-C4K-V3940-SPCK";
      const spckLmsClassId = "6c3940000000000000000030";
      const slot14Id = "6c3940000000000000000034";
      const stu1Lms = "6c3940000000000000000301";
      const stu2Lms = "6c3940000000000000000302";
      saveLmsClassIdMapping(spckClass, spckLmsClassId);

      const stu1 = ClassSyncer.buildStudentsFromGetClassById(
        { students: [{ activeInClass: true, student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } }] },
        spckClass
      )[0];
      const stu2 = ClassSyncer.buildStudentsFromGetClassById(
        { students: [{ activeInClass: true, student: { id: stu2Lms, fullName: "Trần Bảo Anh" } }] },
        spckClass
      )[0];
      studentRepo.upsert(stu1);
      studentRepo.upsert(stu2);

      let liveRoster: any[] = [];
      let liveAtt14: any[] = [];
      const worksDb: any[] = [];
      let getClassCtxCalls = 0;
      let createCalls = 0;
      let updateCalls = 0;
      let uploadFileCalls = 0;
      let activeSlotIdOverride = slot14Id;
      let events: string[] = [];

      type BatchMode =
        | "none"
        | "deactivate-other"
        | "remove-other"
        | "duplicate"
        | "other-slot"
        | "during-files"
        | "during-list"
        | "during-list-update"
        | "during-files-other-slot";
      let batchMode: BatchMode = "none";

      const spckServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        req.on("end", () => {
          if (req.url === "/api/v1/resources") {
            uploadFileCalls++;
            if (batchMode === "during-files" && createCalls === 1 && liveRoster[1]?.activeInClass === true) {
              liveRoster[1].activeInClass = false;
              events.push("inactive at file upload");
            }
            if (batchMode === "during-files-other-slot" && createCalls === 1) {
              activeSlotIdOverride = "6c3940000000000000000099";
              events.push("slot changed at file upload");
            }
            res.writeHead(201, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ link: "https://cdn.mindx.test/thumb_3940.png" }));
            return;
          }

          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          const op = String(parsed.operationName || "");
          const vars = parsed.variables || {};
          events.push(op);
          res.writeHead(200, { "Content-Type": "application/json" });

          if (op === "GetClassWriteContext" || op.startsWith("GetClassById")) {
            getClassCtxCalls++;
            if (getClassCtxCalls === 1 && batchMode === "duplicate") {
              liveRoster.push({ ...liveRoster[1] });
            }
            const returnedSlotId =
              batchMode === "other-slot" && createCalls >= 1
                ? "6c3940000000000000000099"
                : activeSlotIdOverride;
            res.end(
              JSON.stringify({
                data: {
                  classesById: {
                    id: spckLmsClassId,
                    name: spckClass,
                    status: "RUNNING",
                    centre: { id: "ctr_spck_40" },
                    course: { id: "crs_c4k", name: "C4K" },
                    students: liveRoster,
                    slots: [
                      {
                        _id: returnedSlotId,
                        index: 13,
                        summary: "",
                        homework: "",
                        studentAttendance: liveAtt14,
                      },
                    ],
                  },
                },
              })
            );
            return;
          }

          if (op === "FindAllStudentWorks") {
            const p = vars.payload || vars;
            if (
              (batchMode === "during-list" || batchMode === "during-list-update") &&
              createCalls === 1 &&
              p.studentId === stu2Lms &&
              liveRoster[1]?.activeInClass === true
            ) {
              liveRoster[1].activeInClass = false;
              events.push("inactive at lookup of student 2");
            }
            const out = worksDb.filter(
              (w) =>
                w.isDeleted !== "true" &&
                (!p.studentId || w.studentId === p.studentId) &&
                (!p.classSessionId || w.classSessionId === p.classSessionId)
            );
            res.end(JSON.stringify({ data: { findAllStudentWorks: { data: out } } }));
            return;
          }

          if (op === "CreateStudentWork") {
            const p = vars.payload || {};
            if (createCalls === 0) {
              if (batchMode === "deactivate-other") {
                liveRoster.forEach((entry) => {
                  if (entry.student.id !== p.studentId) entry.activeInClass = false;
                });
              } else if (batchMode === "remove-other") {
                liveRoster = liveRoster.filter((entry) => entry.student.id === p.studentId);
              }
            }
            createCalls++;
            const w = {
              id: `sw_3940_${createCalls}`,
              status: "pending",
              studentId: p.studentId,
              classSessionId: p.classSessionId,
              classSessionNumber: 14,
              classId: p.classId,
              version: 1,
              displayOrder: 0,
              isDeleted: "false",
              latestData: p.latestData,
            };
            worksDb.push(w);
            res.end(JSON.stringify({ data: { studentWorks: { create: w } } }));
            return;
          }

          if (op === "UpdateStudentWork") {
            updateCalls++;
            const p = vars.payload || {};
            const target = worksDb.find((w) => w.id === p.id);
            if (target) {
              target.latestData = p.payload?.latestData || target.latestData;
              target.version = Number(target.version || 1) + 1;
            }
            res.end(JSON.stringify({ data: { studentWorks: { update: target || null } } }));
            return;
          }

          res.end(JSON.stringify({ data: {} }));
        });
      });

      await new Promise<void>((resolve) => spckServer.listen(0, "127.0.0.1", () => resolve()));
      const spckPort = (spckServer.address() as any).port;

      setLmsBootstrapHandlerForTest(async () => ({
        role: "TEACHER",
        username: "teacher.v3940@mindx.net.vn",
        email: "teacher.v3940@mindx.net.vn",
        userId: "uid_v3940",
        firebaseApiKey: "AIzaDummy40",
        idToken: teacherToken,
        refreshToken: "ref_40",
        expiresAtMs: Date.now() + 3600_000,
        updatedAt: new Date().toISOString(),
      }));
      setLmsHttpTransportForTest(async (req) => {
        const u = new URL(req.url);
        return forwardHttpToLocalServer({
          port: spckPort,
          pathName: u.pathname + u.search,
          method: req.method,
          headers: req.headers,
          body: typeof req.body === "string" ? Buffer.from(req.body, "utf8") : req.body,
        });
      });

      const seedSpck = (sid: string, dir: string, thumb: string, title: string) => {
        spckSessionRepo.clearSessionSubmissionHistory(spckClass, sid, 14, {
          clearUnverifiedReceipt: true,
        });
        spckSessionRepo.saveSessionDraft({
          classId: spckClass,
          studentId: sid,
          sessionNumber: 14,
          localFolderPath: dir,
          isConfirmedByTeacher: 1,
          projectTitle: title,
          thumbnailPath: thumb,
          screenshotsJson: "[]",
          attachmentsJson: "[]",
          youtubeUrlsJson: "[]",
          relatedLinksJson: "[]",
          teacherComment: `Nhận xét ${title}`,
        });
        assert.equal(spckSessionRepo.approveSessionDraft(spckClass, sid, 14).success, true);
      };

      const runBatchCase = async (mode: BatchMode) => {
        batchMode = mode;
        worksDb.length = 0;
        events = [];
        getClassCtxCalls = 0;
        createCalls = 0;
        updateCalls = 0;
        uploadFileCalls = 0;
        activeSlotIdOverride = slot14Id;
        liveRoster = [
          { activeInClass: true, student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } },
          { activeInClass: true, student: { id: stu2Lms, fullName: "Trần Bảo Anh" } },
        ];
        liveAtt14 = [
          { _id: "att_401", status: "ATTENDED", student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } },
          { _id: "att_402", status: "ATTENDED", student: { id: stu2Lms, fullName: "Trần Bảo Anh" } },
        ];
        if (mode === "during-list-update") {
          worksDb.push({
            id: "sw_existing_stu2",
            status: "pending",
            studentId: stu2Lms,
            classSessionId: slot14Id,
            classSessionNumber: 14,
            classId: spckLmsClassId,
            version: 1,
            displayOrder: 0,
            isDeleted: "false",
            latestData: {
              title: "Old Title Stu2",
              thumbnail: "https://cdn.mindx.test/old.png",
              videoUrls: [],
              imageUrl: [],
              attachmentUrls: [],
              relatedUrls: [],
              comment: "Old",
              rejectReason: "",
            },
          });
        }
        seedSpck(stu1.studentId, tmpSpckDir1, thumb1, `Batch1 ${mode}`);
        seedSpck(stu2.studentId, tmpSpckDir2, thumb2, `Batch2 ${mode}`);

        const res = await uploadLmsRoutePost(
          makeLocalReq("http://127.0.0.1:3000/api/spck/upload-lms", {
            classId: spckClass,
            sessionNumber: 14,
            studentIds: [stu1.studentId, stu2.studentId],
            action: "upload",
          })
        );
        const json = await res.json();
        return {
          json,
          getClassCtxCalls,
          createCalls,
          updateCalls,
          uploadFileCalls,
          events: [...events],
          writtenStudentIds: worksDb.map((w) => w.studentId),
        };
      };

      try {
        // 2a) Control: 2 active students -> both succeed
        const okBatch = await runBatchCase("none");
        assert.equal(okBatch.json.success, true);
        assert.equal(okBatch.createCalls, 2);
        assert.equal(okBatch.json.uploadResult?.verifiedCount, 2);
        assert.equal(okBatch.json.uploadResult?.failedCount, 0);
        assert.equal(
          okBatch.getClassCtxCalls,
          4,
          "2-student batch (v3.9.41 P1.3): 1 initial + 1 pre-write A + 1 pre-upload B + 1 final pre-write B"
        );

        // 2b) Fast pre-upload blocks: 0 wasted uploads for student 2, getClassCtxCalls === 3 (incl. student 0 pre-write)
        for (const fastMode of [
          "deactivate-other",
          "remove-other",
          "duplicate",
          "other-slot",
        ] as const) {
          const out = await runBatchCase(fastMode);
          assert.equal(out.json.success, false, `L11 ${fastMode}: top-level success must be false`);
          assert.equal(out.createCalls, 1, `L11 ${fastMode}: MUST write only student 1`);
          assert.equal(out.uploadFileCalls, 1, `L11 ${fastMode}: MUST skip student 2 media upload`);
          assert.equal(
            out.getClassCtxCalls,
            3,
            `L11 ${fastMode}: MUST fail fast at student 2 pre-upload check (1 initial + 1 pre-write A + 1 pre-upload B)`
          );
          assert.equal(out.json.uploadResult?.verifiedCount, 1);
          assert.equal(out.json.uploadResult?.failedCount, 1);
          assert.deepEqual(out.writtenStudentIds, [stu1Lms]);
        }

        // 2c) Narrow pre-write blocks: deactivated during file upload or FindAllStudentWorks (Create & Update)
        for (const duringMode of ["during-files", "during-list"] as const) {
          const out = await runBatchCase(duringMode);
          assert.equal(out.json.success, false, `L11 ${duringMode}: top-level success must be false`);
          assert.equal(out.createCalls, 1, `L11 ${duringMode}: MUST block CreateStudentWork for student 2`);
          assert.equal(out.json.uploadResult?.verifiedCount, 1);
          assert.equal(out.json.uploadResult?.failedCount, 1);
          assert.equal(
            out.getClassCtxCalls,
            4,
            `L11 ${duringMode}: MUST run final pre-write GetClassWriteContext (1 initial + 1 pre-write A + 1 pre-upload B + 1 pre-write B)`
          );
          assert.deepEqual(out.writtenStudentIds, [stu1Lms]);
          assert.ok(
            out.events.some((e) => e.startsWith("inactive")),
            `L11 ${duringMode}: must trigger mid-step deactivation`
          );
          const failedItem = out.json.uploadResult?.results?.find((r: any) => r.status === "FAILED");
          assert.match(String(failedItem?.errorMessage || ""), /Active Guard/i);
        }

        // 2d) Deactivated during FindAllStudentWorks on UpdateStudentWork branch -> 0 updates for student 2
        const duringUpdate = await runBatchCase("during-list-update");
        assert.equal(duringUpdate.json.success, false);
        assert.equal(duringUpdate.createCalls, 1);
        assert.equal(duringUpdate.updateCalls, 0, "L11 during-list-update: MUST block UpdateStudentWork for student 2");
        assert.equal(duringUpdate.json.uploadResult?.verifiedCount, 1);
        assert.equal(duringUpdate.json.uploadResult?.failedCount, 1);
        const failedUpd = duringUpdate.json.uploadResult?.results?.find((r: any) => r.status === "FAILED");
        assert.match(String(failedUpd?.errorMessage || ""), /Active Guard/i);

        // 2e) Slot ID changed during student 2 media upload -> blocked before CreateStudentWork with [Identity Guard]
        const duringSlot = await runBatchCase("during-files-other-slot");
        assert.equal(duringSlot.json.success, false);
        assert.equal(duringSlot.createCalls, 1);
        assert.equal(duringSlot.json.uploadResult?.verifiedCount, 1);
        assert.equal(duringSlot.json.uploadResult?.failedCount, 1);
        const failedSlot = duringSlot.json.uploadResult?.results?.find((r: any) => r.status === "FAILED");
        assert.match(String(failedSlot?.errorMessage || ""), /Identity Guard/i);

        // 2f) Rate-limit invariant: 1-student batch keeps EXACTLY 1 GetClassWriteContext call
        batchMode = "none";
        worksDb.length = 0;
        events = [];
        getClassCtxCalls = 0;
        createCalls = 0;
        updateCalls = 0;
        uploadFileCalls = 0;
        activeSlotIdOverride = slot14Id;
        liveRoster = [
          { activeInClass: true, student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } },
        ];
        liveAtt14 = [
          { _id: "att_401", status: "ATTENDED", student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } },
        ];
        seedSpck(stu1.studentId, tmpSpckDir1, thumb1, "Single 401");
        const singleRes = await uploadLmsRoutePost(
          makeLocalReq("http://127.0.0.1:3000/api/spck/upload-lms", {
            classId: spckClass,
            sessionNumber: 14,
            studentIds: [stu1.studentId],
            action: "upload",
          })
        );
        const singleJson = await singleRes.json();
        assert.equal(singleJson.success, true);
        assert.equal(singleJson.uploadResult?.verifiedCount, 1);
        assert.equal(createCalls, 1);
        assert.equal(
          getClassCtxCalls,
          1,
          "L11 single-student rate-limit invariant: MUST keep exactly 1 GetClassWriteContext call"
        );
      } finally {
        setLmsHttpTransportForTest(null);
        setLmsBootstrapHandlerForTest(null);
        await new Promise<void>((resolve) => spckServer.close(() => resolve()));
      }
      console.log("  -> PASS [L11] (10/10 SPCK multi-student & single-student rate-limit scenarios).");
    }

    console.log("\n=== ✅ ALL [v3.9.40] L09, L10, L11 REGRESSION TESTS PASSED! ===");
  } finally {
    bm.getPage = origGetPage;
    authService.ensureAuthenticated = origEnsureAuth;
    LmsHelpers.openClassDrawer = origOpenDrawer;
    LmsHelpers.switchDrawerTab = origSwitchTab;
    LmsHelpers.ensureCleanDialogAndToast = origEnsureClean;
    LmsHelpers.ensureCommentsSlotReady = origEnsureSlotReady;
    if (browser) await browser.close().catch(() => {});
    try {
      closeDb();
    } catch {}
    fs.rmSync(isolatedTmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("❌ FAIL test-audit-v3940-lms-comments:", err);
  process.exit(1);
});
