/**
 * REGRESSION TEST — Audit v3.9.39 Items 08, 09, 10 (LMS Write Client & Playwright Comments Fallback)
 *
 * 100% isolated inside `os.tmpdir()` (zero writes to workspace `data/`):
 * - [Item 08] Playwright UI fallback in `src/lib/playwright/save-comments.ts` when Node LMS API fails (503):
 *     + `control` (active, matching 4.5/5.0) -> 1 write, VERIFIED, 0 LT/TH touches.
 *     + `inactive`, `missing`, `conflict`, `same-name-replaced` -> 0 writes, DRAFT, [Active Guard].
 *     + `lt-changed`, `lt-cleared` -> 0 writes, DRAFT, [Checkpoint Score Drift].
 *     + `minimal-followup-number-drift` (courseProcess preserved across minimal GetClassById) -> 0 writes, DRAFT.
 *     + `dom-only-lt-changed`, `dom-only-lt-cleared` (GetClassById omits commentByAreas; DOM input drifts/clears) -> 0 writes, DRAFT, 0 LT/TH touches.
 *     + `tab3-submission-null-practice-ok` (`slotPracticeScore: null` exception) -> 1 write, VERIFIED, 0 LT/TH touches.
 * - [Item 09] `uploadSessionCommentsViaApi` post-meta `courseAreaMetaMap` recomputation (`lms/meta-area`):
 *     + `meta-area` (new NUMBER area + new `otherComments` metadata added after slot summary UpdateSlotComment) -> 0 individual writes, DRAFT.
 *     + `meta-area-matching` (matching grade 4.5 on newly added NUMBER area) -> 1 individual write, VERIFIED.
 * - [Item 10] `upsertClassSpckViaApi` multi-student mid-batch live roster re-verification (`lms/batch`):
 *     + `mid-deactivate` & `mid-removed` -> student 1 VERIFIED, student 2 blocked with 0 writes (`Active Guard`), `success: false`.
 *     + `single-student` -> 1 `GetClassWriteContext` call (no extra fetch overhead), VERIFIED, `success: true`.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const isolatedTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3939-lms-cmt-"));
const tmpConfigDir = path.join(isolatedTmpRoot, "config");
const tmpDbPath = path.join(isolatedTmpRoot, "mindx_v3939_lms_cmt.db");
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
  console.log("=== [v3.9.39] AUDIT REGRESSION SUITE: ITEMS 08, 09, 10 (LMS & PLAYWRIGHT COMMENTS) ===");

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
  const { uploadSessionCommentsViaApi } = await import("../src/lib/lms/lms-write-client");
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

  const teacherToken = makeFakeJwt("teacher.v3939@mindx.net.vn");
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
    // [1/3] Audit Item 08: Playwright UI fallback guards on 503 API failure
    // =========================================================================
    console.log("\n[1/3] [Item 08] Kiểm tra Playwright fallback O4 live roster & J07/K08 Checkpoint LT/TH guards...");
    {
      const cpClassCode = "VT-CSA04-V3939";
      const cpSessionId = `${cpClassCode}_SESS_05`;
      const lmsClassId = "6c3939000000000000000001";
      const lmsSlotId = "6c3939000000000000000005";
      const lmsStuId = "6c39390000000000000000a1";
      const lmsStuOtherId = "6c39390000000000000000a2";
      const lmsAttId = "6c39390000000000000000b1";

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
        studentId: "ST_QA_39",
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

      type Item08Mode =
        | "control"
        | "inactive"
        | "missing"
        | "conflict"
        | "same-name-replaced"
        | "lt-changed"
        | "lt-cleared"
        | "minimal-followup-number-drift"
        | "adv-cp-singular-shadows-plural"
        | "adv-minimal-wipes-areas"
        | "adv-explicit-null-areas"
        | "dom-only-lt-changed"
        | "dom-only-lt-cleared"
        | "tab3-submission-null-practice-ok";

      const runItem08Case = async (mode: Item08Mode) => {
        const isTab3NullPractice = mode === "tab3-submission-null-practice-ok";
        sessionFeedbackRepo.upsert({
          classId: cpClassCode,
          sessionId: cpSessionId,
          studentId: "ST_QA_39",
          attendanceStatus: "PRESENT",
          finalText: sampleComment,
          contentHash: sha256(sampleComment),
          status: "APPROVED",
          checkpointDataJson: JSON.stringify({
            cpStage: 1,
            isRobotics: false,
            theoryScore: 4.5,
            practiceScore: 5.0,
            ...(isTab3NullPractice ? { slotTheoryScore: 4.5, slotPracticeScore: null } : {}),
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
            let studentsPayload: any[] = [
              { activeInClass: true, student: { id: lmsStuId, fullName: "Nguyễn Quang Anh" } },
            ];
            if (mode === "inactive") {
              studentsPayload = [
                { activeInClass: false, student: { id: lmsStuId, fullName: "Nguyễn Quang Anh" } },
              ];
            } else if (mode === "missing") {
              studentsPayload = [];
            } else if (mode === "conflict") {
              studentsPayload = [
                { activeInClass: true, student: { id: lmsStuId, fullName: "Nguyễn Quang Anh" } },
                { activeInClass: false, student: { id: lmsStuId, fullName: "Nguyễn Quang Anh" } },
              ];
            } else if (mode === "same-name-replaced") {
              studentsPayload = [
                { activeInClass: true, student: { id: lmsStuOtherId, fullName: "Nguyễn Quang Anh" } },
              ];
            }

            const attObj: any = {
              _id: lmsAttId,
              status: "ATTENDED",
              student: { id: lmsStuId, fullName: "Nguyễn Quang Anh" },
            };

            if (mode === "dom-only-lt-changed" || mode === "dom-only-lt-cleared") {
              // Explicitly omit commentByAreas so DOM <input type="number"> guard is exercised
            } else if (
              mode === "minimal-followup-number-drift" ||
              mode === "adv-cp-singular-shadows-plural"
            ) {
              if (getClassCallCount === 1) {
                attObj.commentByAreas = [
                  {
                    type: "CHECKPOINT",
                    commentAreaId: "score",
                    checkpoint: { checkpointScore: 4.5, practiceScore: 5.0 },
                  },
                ];
              } else {
                attObj.commentByAreas = [
                  {
                    type: "CHECKPOINT",
                    commentAreaId: "score",
                    checkpoint: { checkpointScore: 4.5, practiceScore: 5.0 },
                  },
                  { type: "NUMBER", commentAreaId: "theory-alt-pw", grade: 1, content: "" },
                ];
              }
            } else if (mode === "adv-minimal-wipes-areas") {
              if (getClassCallCount === 1) {
                attObj.commentByAreas = [
                  {
                    type: "CHECKPOINT",
                    commentAreaId: "score",
                    checkpoint: { checkpointScore: 1, practiceScore: 5.0 },
                  },
                ];
              }
              // Call 2 intentionally omits `commentByAreas` (`undefined`) while DOM still shows 4.5
            } else if (mode === "adv-explicit-null-areas") {
              if (getClassCallCount === 1) {
                attObj.commentByAreas = [
                  {
                    type: "CHECKPOINT",
                    commentAreaId: "score",
                    checkpoint: { checkpointScore: 4.5, practiceScore: 5.0 },
                  },
                ];
              } else {
                attObj.commentByAreas = null;
              }
            } else {
              attObj.commentByAreas = [
                {
                  type: "CHECKPOINT",
                  commentAreaId: "score",
                  checkpoint: {
                    checkpointScore:
                      mode === "lt-changed" ? 1 : mode === "lt-cleared" ? null : 4.5,
                    practiceScore: isTab3NullPractice ? null : 5.0,
                  },
                },
              ];
            }

            const classBody: any = {
              id: lmsClassId,
              name: cpClassCode,
              students: studentsPayload,
              slots: [{ _id: lmsSlotId, index: 4, studentAttendance: [attObj] }],
            };
            if (mode === "minimal-followup-number-drift" && getClassCallCount === 1) {
              classBody.courseProcess = {
                id: "cp_pw_39",
                checkpointSessions: [
                  {
                    session: 5,
                    otherComments: [
                      { id: "theory-alt-pw", type: "NUMBER", name: "Điểm Lý thuyết" },
                    ],
                  },
                ],
              };
            }
            if (mode === "adv-cp-singular-shadows-plural") {
              if (getClassCallCount === 1) {
                classBody.courseProcess = {
                  id: "cp_pw_39_old",
                  checkpointSessions: [{ session: 5, otherComments: [] }],
                };
              } else {
                classBody.courseProcesses = [
                  {
                    id: "cp_pw_39_new",
                    checkpointSessions: [
                      {
                        session: 5,
                        otherComments: [
                          { id: "theory-alt-pw", type: "NUMBER", name: "Điểm Lý thuyết" },
                        ],
                      },
                    ],
                  },
                ];
              }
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

        const ltInputVal =
          mode === "lt-changed" || mode === "dom-only-lt-changed"
            ? "1"
            : mode === "lt-cleared" || mode === "dom-only-lt-cleared"
              ? ""
              : "4.5";
        const thInputVal = isTab3NullPractice ? "" : "5.0";

        await page.goto("https://lms.mindx.edu.vn/admin/classes");
        await page.setContent(`
          <html><body>
            <div aria-labelledby="class-detail" class="MuiDrawer-paperAnchorRight">
              <div id="class-comments-slot-carousel-4" class="slot-item active"><div class="info-container">#5</div></div>
              <div class="comment-list-table">
                <table><tbody>
                  <tr data-student-id="ST_QA_39">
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
              var ltInputVal = ${JSON.stringify(ltInputVal)};
              var thInputVal = ${JSON.stringify(thInputVal)};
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
                  '<input type="number" id="lt-num" value="' + ltInputVal + '" />' +
                  '<input type="number" id="th-num" value="' + thInputVal + '" />' +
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
          await p.evaluate(async (cid: string) => {
            await fetch("https://lms-api.mindx.edu.vn/graphql", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ operationName: "GetClassById", variables: { id: cid } }),
            });
          }, lmsClassId);
          if (
            mode === "minimal-followup-number-drift" ||
            mode === "adv-cp-singular-shadows-plural" ||
            mode === "adv-minimal-wipes-areas" ||
            mode === "adv-explicit-null-areas"
          ) {
            await p.evaluate(async (cid: string) => {
              await fetch("https://lms-api.mindx.edu.vn/graphql", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ operationName: "GetClassByIdMinimal", variables: { id: cid } }),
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
          studentId: "ST_QA_39",
          preferApiWrite: true,
          lmsClassIdOverride: lmsClassId,
          authTokenOverride: teacherToken,
          graphqlEndpoint: "http://127.0.0.1:65531/graphql",
        });
        const ltTouches = await page.evaluate(() => (window as any).ltTouches);
        const dbRow = sessionFeedbackRepo.findOne(cpClassCode, cpSessionId, "ST_QA_39");
        await context.close();
        const writes = browserOps.filter((op) => op === "UpdateSlotComment").length;
        return { res, ltTouches, dbRow, writes };
      };

      const ctrl = await runItem08Case("control");
      assert.equal(ctrl.writes, 1, "Item 08 control must write once");
      assert.equal(ctrl.res.verifiedCount, 1);
      assert.equal(ctrl.dbRow?.status, "VERIFIED");
      assert.equal(ctrl.ltTouches, 0);

      const tab3Ok = await runItem08Case("tab3-submission-null-practice-ok");
      assert.equal(tab3Ok.writes, 1, "Item 08 #tab-3 Submission null practice exception must succeed");
      assert.equal(tab3Ok.res.verifiedCount, 1);
      assert.equal(tab3Ok.dbRow?.status, "VERIFIED");
      assert.equal(tab3Ok.ltTouches, 0);

      for (const rosterMode of ["inactive", "missing", "conflict", "same-name-replaced"] as const) {
        const out = await runItem08Case(rosterMode);
        assert.equal(out.writes, 0, `Item 08 ${rosterMode} MUST perform 0 UpdateSlotComment writes`);
        assert.equal(out.res.verifiedCount, 0);
        assert.equal(out.res.failedCount, 1);
        assert.equal(out.dbRow?.status, "DRAFT", `Item 08 ${rosterMode} MUST demote DB to DRAFT`);
        assert.match(String(out.res.results[0]?.error || ""), /Active Guard/i);
        assert.equal(out.ltTouches, 0);
      }

      for (const driftMode of [
        "lt-changed",
        "lt-cleared",
        "minimal-followup-number-drift",
        "adv-cp-singular-shadows-plural",
        "adv-minimal-wipes-areas",
        "adv-explicit-null-areas",
        "dom-only-lt-changed",
        "dom-only-lt-cleared",
      ] as const) {
        const out = await runItem08Case(driftMode);
        assert.equal(out.writes, 0, `Item 08 ${driftMode} MUST perform 0 UpdateSlotComment writes`);
        assert.equal(out.res.verifiedCount, 0);
        assert.equal(out.res.failedCount, 1);
        assert.equal(out.dbRow?.status, "DRAFT", `Item 08 ${driftMode} MUST demote DB to DRAFT`);
        assert.match(String(out.res.results[0]?.error || ""), /Checkpoint Score Drift/i);
        assert.equal(out.ltTouches, 0);
      }
      setLmsHttpTransportForTest(null);
      console.log("  -> PASS [Item 08] (14/14 Playwright fallback Chromium scenarios incl. Bypass A/B + explicit null, 0 LT/TH touches).");
    }

    // =========================================================================
    // [2/3] Audit Item 09: Post-meta `courseAreaMetaMap` recomputation (`lms/meta-area`)
    // =========================================================================
    console.log("\n[2/3] [Item 09] Kiểm tra tái tính courseAreaMetaMap sau khi refresh classDoc hậu meta UpdateSlotComment...");
    {
      const cmtClass = "VT-C4K-V3939-META";
      const cmtLmsClassId = "6c3939000000000000000020";
      const cmtSlot5Id = "6c3939000000000000000025";
      const cmtStuLmsId = "6c3939000000000000000201";
      const cmtSessId = `${cmtClass}_SESS_05`;
      saveLmsClassIdMapping(cmtClass, cmtLmsClassId);

      const stuSynced = ClassSyncer.buildStudentsFromGetClassById(
        { students: [{ activeInClass: true, student: { id: cmtStuLmsId, fullName: "Lê Minh Quân" } }] },
        cmtClass
      )[0];
      studentRepo.upsert(stuSynced);
      classSessionRepo.upsert({
        classId: cmtClass,
        className: cmtClass,
        sessionId: cmtSessId,
        sessionNumber: 5,
        date: "22/11/2026",
        topic: "Checkpoint 1",
      });

      const comp9 = {
        knowledgeSelfStudy: 4,
        knowledgeInClass: 4,
        skillCommunication: 4,
        skillComputerUse: 4,
        skillProblemSolving: 4,
        skillCreativity: 4,
        skillComputational: 4,
        attitudeHomework: 4,
        attitudeInClass: 4,
      };
      const cpComment = [
        "📊 **Kết quả Checkpoint 1:** Lý thuyết **4.5/5.0** | Thực hành **4.0/5.0** | Điểm năng lực **4.00/5.0**",
        "- **Điểm mạnh của học viên:** Con hoàn thành tốt yêu cầu bài kiểm tra.",
        "- **Điểm cần cải thiện:** Cần tăng tốc độ làm bài.",
        "- **Lời khuyên:** Ba mẹ động viên con ôn tập đều.",
      ].join("\n");

      let metaScenario: "meta-area-drift" | "meta-area-matching" = "meta-area-drift";
      let cmtDoc: any = null;
      let individualWrites = 0;

      const makeFreshCmtDoc = () => ({
        id: cmtLmsClassId,
        name: cmtClass,
        status: "RUNNING",
        centre: { id: "ctr_39" },
        course: { id: "crs_c4k", name: "C4K" },
        courseProcessId: "cp_proc_39",
        courseProcess: {
          id: "cp_proc_39",
          defaultCommentAreas: [{ id: "665e8440181e0e47f6c654c1", name: "Đánh giá chung", type: "CONTENT" }],
          checkpointSessions: [
            {
              session: 5,
              evaluations: [
                {
                  id: "ev_cp1_39",
                  title: "Đánh giá năng lực",
                  commentAreas: COMPETENCY_AREA_SPECS.map((sp) => ({
                    id: sp.commentAreaId,
                    name: sp.labelVi,
                    type: "RATE",
                  })),
                },
              ],
              otherComments: [],
            },
          ],
        },
        students: [{ activeInClass: true, student: { id: cmtStuLmsId, fullName: "Lê Minh Quân" } }],
        slots: [
          {
            _id: cmtSlot5Id,
            index: 4,
            summary: "<p>BÀI 5: CŨ</p>",
            homework: "<p>BTVN CŨ</p>",
            studentAttendance: [
              {
                _id: "att_cp1_39",
                status: "ATTENDED",
                student: { id: cmtStuLmsId, fullName: "Lê Minh Quân" },
                comment: "",
                commentByAreas: [
                  {
                    commentAreaId: "cp_area_39",
                    type: "CHECKPOINT",
                    checkpoint: { checkpointScore: 4.5, practiceScore: 4.0, checkpointQuestions: [] },
                    courseProcessCheckpointEvaluationId: "ev_cp1_39",
                  },
                  {
                    commentAreaId: "665e8440181e0e47f6c654c1",
                    type: "CONTENT",
                    content: "",
                    grade: 0,
                  },
                ],
              },
            ],
          },
        ],
      });

      const metaServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          const op = String(parsed.operationName || "");
          const vars = parsed.variables || {};
          res.writeHead(200, { "Content-Type": "application/json" });
          if (op === "GetClassWriteContext" || op.startsWith("GetClassById")) {
            res.end(JSON.stringify({ data: { classesById: cmtDoc } }));
            return;
          }
          if (op === "UpdateSlotComment") {
            const p = vars.payload || {};
            if (p.studentComment) {
              individualWrites++;
              const att = cmtDoc.slots[0].studentAttendance[0];
              att.comment = p.studentComment.content;
              att.commentByAreas = p.studentComment.byAreas;
            } else {
              if (p.summary) cmtDoc.slots[0].summary = p.summary;
              if (p.homework) cmtDoc.slots[0].homework = p.homework;
              // Simulate concurrent teacher/schema update adding a new NUMBER area & courseProcess metadata!
              cmtDoc.slots[0].studentAttendance[0].commentByAreas.push({
                commentAreaId: "theory-alt-39",
                type: "NUMBER",
                grade: metaScenario === "meta-area-drift" ? 1 : 4.5,
                content: "",
                courseProcessCheckpointEvaluationId: "ev_cp1_39",
              });
              cmtDoc.courseProcess.checkpointSessions[0].otherComments = [
                { id: "theory-alt-39", type: "NUMBER", name: "Điểm Lý thuyết" },
              ];
            }
            res.end(JSON.stringify({ data: { classes: { updateSlotComment: { id: cmtLmsClassId } } } }));
            return;
          }
          res.end(JSON.stringify({ data: {} }));
        });
      });

      await new Promise<void>((resolve) => metaServer.listen(0, "127.0.0.1", () => resolve()));
      const metaPort = (metaServer.address() as any).port;
      setLmsBootstrapHandlerForTest(async () => ({
        role: "TEACHER",
        username: "teacher.v3939@mindx.net.vn",
        email: "teacher.v3939@mindx.net.vn",
        userId: "uid_v3939",
        firebaseApiKey: "AIzaDummy39",
        idToken: teacherToken,
        refreshToken: "ref_39",
        expiresAtMs: Date.now() + 3600_000,
        updatedAt: new Date().toISOString(),
      }));
      setLmsHttpTransportForTest(async (req) => {
        const u = new URL(req.url);
        return forwardHttpToLocalServer({
          port: metaPort,
          pathName: u.pathname + u.search,
          method: req.method,
          headers: req.headers,
          body: typeof req.body === "string" ? Buffer.from(req.body, "utf8") : req.body,
        });
      });

      try {
        // 2a) meta-area-drift -> MUST block with 0 individual writes & demote to DRAFT
        metaScenario = "meta-area-drift";
        cmtDoc = makeFreshCmtDoc();
        individualWrites = 0;
        sessionFeedbackRepo.upsert({
          classId: cmtClass,
          sessionId: cmtSessId,
          studentId: stuSynced.studentId,
          attendanceStatus: "PRESENT",
          finalText: cpComment,
          contentHash: sha256(cpComment),
          status: "APPROVED",
          checkpointDataJson: JSON.stringify({
            cpStage: 1,
            isRobotics: false,
            theoryScore: 4.5,
            practiceScore: 4.0,
            competencyScores: comp9,
            competencyAverage: 4.0,
          }),
        });
        const driftRes = await uploadSessionCommentsViaApi({
          classId: cmtClass,
          classCode: cmtClass,
          sessionId: cmtSessId,
          topic: "NỘI DUNG MỚI",
          homeworkBrief: "BÀI MỚI",
          lmsClassIdOverride: cmtLmsClassId,
          authTokenOverride: teacherToken,
        });
        assert.equal(individualWrites, 0, "Item 09 meta-area-drift MUST send 0 individual UpdateSlotComment writes");
        assert.equal(driftRes.verifiedCount, 0);
        assert.equal(driftRes.failedCount, 1);
        assert.equal(
          sessionFeedbackRepo.findOne(cmtClass, cmtSessId, stuSynced.studentId)?.status,
          "DRAFT"
        );
        assert.match(String(driftRes.results[0]?.error || ""), /Integrity Guard/i);

        // 2b) meta-area-matching -> matching grade 4.5 on newly added NUMBER area MUST succeed
        metaScenario = "meta-area-matching";
        cmtDoc = makeFreshCmtDoc();
        individualWrites = 0;
        sessionFeedbackRepo.upsert({
          classId: cmtClass,
          sessionId: cmtSessId,
          studentId: stuSynced.studentId,
          attendanceStatus: "PRESENT",
          finalText: cpComment,
          contentHash: sha256(cpComment),
          status: "APPROVED",
          checkpointDataJson: JSON.stringify({
            cpStage: 1,
            isRobotics: false,
            theoryScore: 4.5,
            practiceScore: 4.0,
            competencyScores: comp9,
            competencyAverage: 4.0,
          }),
        });
        const okRes = await uploadSessionCommentsViaApi({
          classId: cmtClass,
          classCode: cmtClass,
          sessionId: cmtSessId,
          topic: "NỘI DUNG MỚI",
          homeworkBrief: "BÀI MỚI",
          lmsClassIdOverride: cmtLmsClassId,
          authTokenOverride: teacherToken,
        });
        assert.equal(individualWrites, 1, "Item 09 meta-area-matching must send 1 write");
        assert.equal(okRes.verifiedCount, 1);
        assert.equal(
          sessionFeedbackRepo.findOne(cmtClass, cmtSessId, stuSynced.studentId)?.status,
          "VERIFIED"
        );
      } finally {
        setLmsHttpTransportForTest(null);
        setLmsBootstrapHandlerForTest(null);
        await new Promise<void>((resolve) => metaServer.close(() => resolve()));
      }
      console.log("  -> PASS [Item 09] (meta-area-drift blocked 0 writes + DRAFT; meta-area-matching VERIFIED).");
    }

    // =========================================================================
    // [3/3] Audit Item 10: Multi-student SPCK batch mid-batch live roster re-verification
    // =========================================================================
    console.log("\n[3/3] [Item 10] Kiểm tra tái xác minh live roster giữa lô nhiều học viên SPCK (`lms/batch`)...");
    {
      const spckClass = "VT-C4K-V3939-SPCK";
      const spckLmsClassId = "6c3939000000000000000030";
      const slot14Id = "6c3939000000000000000034";
      const stu1Lms = "6c3939000000000000000301";
      const stu2Lms = "6c3939000000000000000302";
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
      let midBatchAction: "none" | "deactivate-other" | "remove-other" = "none";

      const spckServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        req.on("end", () => {
          if (req.url === "/api/v1/resources") {
            res.writeHead(201, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ link: "https://cdn.mindx.test/thumb_3939.png" }));
            return;
          }
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          const op = String(parsed.operationName || "");
          const vars = parsed.variables || {};
          res.writeHead(200, { "Content-Type": "application/json" });

          if (op === "GetClassWriteContext" || op.startsWith("GetClassById")) {
            getClassCtxCalls++;
            res.end(
              JSON.stringify({
                data: {
                  classesById: {
                    id: spckLmsClassId,
                    name: spckClass,
                    status: "RUNNING",
                    centre: { id: "ctr_spck_39" },
                    course: { id: "crs_c4k", name: "C4K" },
                    students: liveRoster,
                    slots: [
                      {
                        _id: slot14Id,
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
            const p = vars.payload || {};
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
              if (midBatchAction === "deactivate-other") {
                liveRoster.forEach((entry) => {
                  if (entry.student.id !== p.studentId) entry.activeInClass = false;
                });
              } else if (midBatchAction === "remove-other") {
                liveRoster = liveRoster.filter((entry) => entry.student.id === p.studentId);
              }
            }
            createCalls++;
            const w = {
              id: `sw_3939_${createCalls}`,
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
          res.end(JSON.stringify({ data: {} }));
        });
      });

      await new Promise<void>((resolve) => spckServer.listen(0, "127.0.0.1", () => resolve()));
      const spckPort = (spckServer.address() as any).port;

      setLmsBootstrapHandlerForTest(async () => ({
        role: "TEACHER",
        username: "teacher.v3939@mindx.net.vn",
        email: "teacher.v3939@mindx.net.vn",
        userId: "uid_v3939",
        firebaseApiKey: "AIzaDummy39",
        idToken: teacherToken,
        refreshToken: "ref_39",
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

      try {
        // 3a) Mid-batch deactivation of student 2 while student 1 uploads
        for (const mode of ["deactivate-other", "remove-other"] as const) {
          worksDb.length = 0;
          getClassCtxCalls = 0;
          createCalls = 0;
          midBatchAction = mode;
          liveRoster = [
            { activeInClass: true, student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } },
            { activeInClass: true, student: { id: stu2Lms, fullName: "Trần Bảo Anh" } },
          ];
          liveAtt14 = [
            { _id: "att_301", status: "ATTENDED", student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } },
            { _id: "att_302", status: "ATTENDED", student: { id: stu2Lms, fullName: "Trần Bảo Anh" } },
          ];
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
          assert.equal(
            json.success,
            false,
            `Item 10 ${mode}: MUST return top-level success=false (createCalls=${createCalls}, getClassCtxCalls=${getClassCtxCalls}, json=${JSON.stringify(json)})`
          );
          assert.equal(createCalls, 1, `Item 10 ${mode}: MUST create only student 1 (0 writes for student 2)`);
          assert.equal(json.uploadResult?.verifiedCount, 1);
          assert.equal(json.uploadResult?.failedCount, 1);
          // [v3.9.41 P1.3] 2-student batch runs 1 initial + 1 pre-write student 0 + 1 pre-upload student 1 = 3 calls
          assert.equal(getClassCtxCalls, 3, `Item 10 ${mode}: MUST refresh GetClassWriteContext before student 1 write & before student 2`);
          const failedItem = json.uploadResult?.results?.find((r: any) => r.status === "FAILED");
          assert.ok(failedItem, `Item 10 ${mode}: must have 1 FAILED item`);
          assert.match(String(failedItem.errorMessage || ""), /Active Guard/i);
        }

        // 3b) Single-student batch MUST NOT incur an extra GetClassWriteContext call
        worksDb.length = 0;
        getClassCtxCalls = 0;
        createCalls = 0;
        midBatchAction = "none";
        liveRoster = [
          { activeInClass: true, student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } },
        ];
        liveAtt14 = [
          { _id: "att_301", status: "ATTENDED", student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } },
        ];
        seedSpck(stu1.studentId, tmpSpckDir1, thumb1, "Single 301");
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
        assert.equal(getClassCtxCalls, 1, "Single-student SPCK upload must keep exactly 1 GetClassWriteContext call");
      } finally {
        setLmsHttpTransportForTest(null);
        setLmsBootstrapHandlerForTest(null);
        await new Promise<void>((resolve) => spckServer.close(() => resolve()));
      }
      console.log("  -> PASS [Item 10] (mid-deactivate & mid-remove blocked with 0 writes; 1-student batch 0 extra calls).");
    }

    console.log("\n=== ✅ ALL [v3.9.39] AUDIT ITEMS 08, 09, 10 REGRESSION TESTS PASSED! ===");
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
  console.error("❌ FAIL test-audit-v3939-lms-comments:", err);
  process.exit(1);
});
