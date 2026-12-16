/**
 * MINDX AUTOMATION BOT — REGRESSION TEST SUITE v3.9.41
 * Covers Audit v3.9.40 P1.3 (L11) & P2.3 (L09):
 *
 * [1/3] P1.3 · L11 — `findSlotBySessionNumber` uniqueness 5-way regression:
 *   - SPCK `upsertClassSpckViaApi` & `clearSessionSpckViaApi`
 *   - Session 14 Eval `uploadSession14EvalViaApi`
 *   - Session / Checkpoint Comments `uploadSessionCommentsViaApi`
 *   - 0-based (`0..13`), 1-based (`1..14`), sparse (`[4, 13]`), positional fallback (no `index`)
 *   - Duplicate slot index in BOTH orderings (`[old, dup]` & `[dup, old]`) + missing `_id` duplicate
 *     -> ALWAYS fail-closed with `LmsWriteStrictError("[Identity Guard] ...")` & 0 writes.
 *
 * [2/3] P1.3 · L11 — Multi-student SPCK batch pre-write guard for `first` student & `twoSlots`:
 *   - Real `POST /api/spck/upload-lms` over `127.0.0.1` mock server
 *   - `none`: 2 active students -> 4 `GetClassWriteContext`, 2 creates, 2 verified, `success: true`
 *   - `first-create`: student A deactivated during A's own thumbnail upload -> 0 writes to A (`[Active Guard]`), B verified
 *   - `first-update`: student A (existing work) deactivated during A's own thumbnail upload -> 0 updates to A, B verified
 *   - `twoSlots` (`[old, dup]` & `[dup, old]` at Call #3 pre-upload AND Call #4 pre-write) -> 0 writes to B (`[Identity Guard]`)
 *   - 1-student batch rate-limit invariant -> EXACTLY 1 `GetClassWriteContext` call!
 *
 * [3/3] P2.3 · L09 — Unconditional strict-roster on BOTH API-fallback AND Direct Playwright:
 *   - Fresh page: API fallback + no payload, Direct PW (`forcePlaywright: true` & `MINDX_LMS_API_WRITE=false`)
 *     with no payload / missing `students` / `students: null` -> 0 `UpdateSlotComment` writes, DRAFT, `[Active Guard]`, 0 LT/TH touches
 *   - Direct PW delayed async `GetClassById` (~120ms, inside 400ms bounded wait) -> recovers cleanly -> 1 write, VERIFIED
 *   - Reused singleton Playwright Page (Direct PW): Call 1 valid -> Call 2 no-payload / Call 3 omit-students /
 *     Call 4 null-students ALL fail closed (0 writes, DRAFT, `[Active Guard]`) -> Call 5 fresh valid recovers -> VERIFIED.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const LIVE_DB_PATH = path.resolve("data/mindx_bot.db");
const LIVE_RUNNING_PATH = path.resolve("data/running_classes.json");

function fileSha256IfExists(p: string): string | null {
  if (!fs.existsSync(p)) return null;
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

const baselineDbSha = fileSha256IfExists(LIVE_DB_PATH);
const baselineRunningSha = fileSha256IfExists(LIVE_RUNNING_PATH);

const isolatedTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3941-lms-comments-"));
const tmpConfigDir = path.join(isolatedTmpRoot, "config");
const tmpSpckDir1 = path.join(isolatedTmpRoot, "spck_stu1");
const tmpSpckDir2 = path.join(isolatedTmpRoot, "spck_stu2");
fs.mkdirSync(tmpConfigDir, { recursive: true });
fs.mkdirSync(tmpSpckDir1, { recursive: true });
fs.mkdirSync(tmpSpckDir2, { recursive: true });

const realConfigDir = path.resolve(process.cwd(), "data", "config");
for (const cfgFile of ["courses_syllabus.json", "quick_tags.json", "default-spck-thumbnail.png"]) {
  const srcPath = path.join(realConfigDir, cfgFile);
  if (fs.existsSync(srcPath)) {
    fs.copyFileSync(srcPath, path.join(tmpConfigDir, cfgFile));
  }
}

const realDefaultThumb = path.join(realConfigDir, "default-spck-thumbnail.png");
const thumbBytes = fs.readFileSync(realDefaultThumb);
const thumb1 = path.join(tmpSpckDir1, "thumb1.png");
const thumb2 = path.join(tmpSpckDir2, "thumb2.png");
fs.writeFileSync(thumb1, thumbBytes);
fs.writeFileSync(thumb2, thumbBytes);

(process.env as Record<string, string | undefined>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = path.join(isolatedTmpRoot, "mindx_v3941.db");
process.env.MINDX_CONFIG_DIR = tmpConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(isolatedTmpRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tmpConfigDir, "lms_class_ids.json");
process.env.ALLOWED_LOCAL_DIRS = isolatedTmpRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = isolatedTmpRoot;
process.env.MINDX_LMS_API_WRITE = "true";
process.env.HEADLESS_MODE = "true";
process.env.GEMINI_API_KEY = "DUMMY_OFFLINE_ONLY";

function sha256(text: string): string {
  return crypto.createHash("sha256").update(String(text || "").trim(), "utf8").digest("hex");
}

function makeJwt(payload: Record<string, any>): string {
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.sig`;
}

function makeLocalReq(url: string, body: any): any {
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Host: "127.0.0.1:3000",
      Origin: "http://127.0.0.1:3000",
    },
    body: JSON.stringify(body),
  });
}

async function forwardHttpToLocalServer(opts: {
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
        port: opts.port,
        path: opts.pathName,
        method: opts.method,
        headers: {
          ...opts.headers,
          ...(opts.body ? { "Content-Length": String(opts.body.length) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          const outHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            outHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v ?? "");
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
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function main() {
  console.log("=== [v3.9.41] AUDIT REGRESSION SUITE: P1.3 (L11) & P2.3 (L09) ===");

  const { chromium } = await import("playwright");
  const {
    classSessionRepo,
    closeDb,
    session14EvalRepo,
    sessionFeedbackRepo,
    spckSessionRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const { saveLmsClassIdMapping } = await import("../src/lib/db/json-config");
  const {
    COMPETENCY_AREA_SPECS,
    calculateCompetencyAveragePure,
  } = await import("../src/lib/checkpoint/checkpoint-competency");
  const { setLmsHttpTransportForTest, setLmsBootstrapHandlerForTest } = await import(
    "../src/lib/lms/lms-http-client"
  );
  const {
    LmsWriteStrictError,
    clearSessionSpckViaApi,
    uploadSession14EvalViaApi,
    uploadSessionCommentsViaApi,
    upsertClassSpckViaApi,
  } = await import("../src/lib/lms/lms-write-client");
  const { ClassSyncer } = await import("../src/lib/playwright/sync-class");
  const { BrowserManager } = await import("../src/lib/playwright/browser-manager");
  const { authService } = await import("../src/lib/playwright/auth");
  const { LmsHelpers } = await import("../src/lib/playwright/lms-helpers");
  const { CommentSaver } = await import("../src/lib/playwright/save-comments");
  const { POST: uploadLmsRoutePost } = await import("../src/app/api/spck/upload-lms/route");

  const teacherToken = makeJwt({
    email: "teacher.v3941@mindx.net.vn",
    role: "TEACHER",
    exp: Math.floor(Date.now() / 1000) + 7200,
  });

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
    // [1/3] P1.3 · L11 — 5-way regression for findSlotBySessionNumber uniqueness
    // =========================================================================
    console.log(
      "\n[1/3] [P1.3 · 5-way] Kiểm tra tính duy nhất của `findSlotBySessionNumber` trên SPCK, S14 Eval, Comments (0-based, 1-based, sparse, positional, duplicate orderings)..."
    );
    {
      const cls5w = "VT-C4K-V3941-5WAY";
      const lmsCls5w = "6c3941000000000000000010";
      const slot5Id = "6c3941000000000000000015";
      const slot5DupId = "6c3941000000000000000095";
      const slot14Id = "6c3941000000000000000014";
      const slot14DupId = "6c3941000000000000000094";
      const stuLms = "6c3941000000000000000101";
      const att5Id = "6c3941000000000000000a05";
      const att14Id = "6c3941000000000000000a14";

      saveLmsClassIdMapping(cls5w, lmsCls5w);
      const stuObj = ClassSyncer.buildStudentsFromGetClassById(
        { students: [{ activeInClass: true, student: { id: stuLms, fullName: "Lê Minh An" } }] },
        cls5w
      )[0];
      studentRepo.upsert(stuObj);

      classSessionRepo.upsert({
        classId: cls5w,
        className: cls5w,
        sessionId: `${cls5w}_SESS_05`,
        sessionNumber: 5,
        date: "22/11/2026",
        topic: "Buổi 5: Checkpoint 1",
      });
      classSessionRepo.upsert({
        classId: cls5w,
        className: cls5w,
        sessionId: `${cls5w}_SESS_14`,
        sessionNumber: 14,
        date: "30/11/2026",
        topic: "Buổi 14: Demo Day",
      });

      const baseComment = [
        "📊 **Kết quả Checkpoint 1:** Lý thuyết **4.5/5.0** | Thực hành **5.0/5.0** | Điểm năng lực **4.56/5.0**",
        "- **Điểm mạnh của học viên:** Con làm tốt bài kiểm tra và hiểu chắc logic.",
        "- **Điểm cần cải thiện:** Kiểm tra lại điều kiện biên cẩn thận hơn.",
        "- **Lời khuyên:** Tiếp tục giữ phong độ ở chặng tiếp theo nhé.",
      ].join("\n");
      const baseComp = {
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

      const seedComment5 = () => {
        sessionFeedbackRepo.upsert({
          classId: cls5w,
          sessionId: `${cls5w}_SESS_05`,
          studentId: stuObj.studentId,
          attendanceStatus: "PRESENT",
          finalText: baseComment,
          contentHash: sha256(baseComment),
          status: "APPROVED",
          checkpointDataJson: JSON.stringify({
            cpStage: 1,
            isRobotics: false,
            theoryScore: 4.5,
            practiceScore: 5.0,
            competencyScores: baseComp,
            competencyAverage: calculateCompetencyAveragePure(baseComp),
          }),
        });
      };

      const seedSpck14 = (title: string) => {
        spckSessionRepo.clearSessionSubmissionHistory(cls5w, stuObj.studentId, 14, {
          clearUnverifiedReceipt: true,
        });
        spckSessionRepo.saveSessionDraft({
          classId: cls5w,
          studentId: stuObj.studentId,
          sessionNumber: 14,
          localFolderPath: tmpSpckDir1,
          isConfirmedByTeacher: 1,
          projectTitle: title,
          thumbnailPath: thumb1,
          screenshotsJson: "[]",
          attachmentsJson: "[]",
          youtubeUrlsJson: "[]",
          relatedLinksJson: "[]",
          teacherComment: `Nhận xét ${title}`,
        });
        assert.equal(spckSessionRepo.approveSessionDraft(cls5w, stuObj.studentId, 14).success, true);
      };

      const seedEval14 = () => {
        const saved = session14EvalRepo.saveDraft({
          classId: cls5w,
          studentId: stuObj.studentId,
          awardRanking: "Giải nhất",
          competencyScores: baseComp,
          demoScores: {
            algorithm: 1.5,
            creativity: 1.0,
            communication: 0.5,
            problemSolving: 1.0,
            computerSkills: 1.0,
          },
          learnedFromMindx:
            "- **Điểm Demo:** 5.0 điểm\n- **Điểm Năng lực:** 4.56 điểm\nCon nắm vững kiến thức lập trình căn bản.",
          suggestionsFromMindx: "Con trình bày tự tin và xử lý câu hỏi tốt.",
          futureDirection: "Phù hợp tiếp tục lộ trình cấp độ tiếp theo.",
        });
        assert.equal(saved.success, true, `seedEval14 saveDraft failed: ${JSON.stringify(saved)}`);
        const app = session14EvalRepo.approveDraft(cls5w, stuObj.studentId, saved.record.draftVersion);
        assert.equal(app.success, true, `seedEval14 approveDraft failed: ${app.error}`);
      };

      let slotsFactory: () => any[] = () => [];
      let mutationCount = 0;
      const worksDb5w: any[] = [];
      let savedCommentByAtt: Record<string, { comment: string; commentByAreas: any[] }> = {};
      let savedLetters5w: any[] = [];

      const mkAtt5 = () => {
        const saved = savedCommentByAtt[att5Id];
        return {
          _id: att5Id,
          status: "ATTENDED",
          student: { id: stuLms, fullName: "Lê Minh An" },
          comment: saved?.comment || "",
          commentByAreas: saved?.commentByAreas || [
            {
              type: "CHECKPOINT",
              commentAreaId: "area_cp",
              checkpoint: { checkpointScore: 4.5, practiceScore: 5.0 },
            },
            ...COMPETENCY_AREA_SPECS.map((s, i) => ({
              type: "RATE",
              commentAreaId: s.commentAreaId,
              grade: 0,
              name: s.labelVi,
              idx: i,
            })),
            { type: "CONTENT", commentAreaId: "area_content", content: "" },
          ],
        };
      };

      const mkAtt14 = () => {
        const saved = savedCommentByAtt[att14Id];
        return {
          _id: att14Id,
          status: "ATTENDED",
          student: { id: stuLms, fullName: "Lê Minh An" },
          comment: saved?.comment || "",
          commentByAreas: saved?.commentByAreas || [],
        };
      };

      const server5w = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        req.on("end", () => {
          if (req.url === "/api/v1/resources") {
            res.writeHead(201, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ link: "https://cdn.mindx.test/thumb_5w.png" }));
            return;
          }
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          const op = String(parsed.operationName || "");
          const vars = parsed.variables || {};
          res.writeHead(200, { "Content-Type": "application/json" });

          if (op === "GetClassWriteContext" || op.startsWith("GetClassById")) {
            res.end(
              JSON.stringify({
                data: {
                  classesById: {
                    id: lmsCls5w,
                    name: cls5w,
                    status: "RUNNING",
                    centre: { id: "ctr_5w" },
                    course: { id: "crs_c4k", name: "C4K" },
                    courseProcessId: "cp_5w",
                    courseProcess: {
                      id: "cp_5w",
                      checkpointSessions: [
                        {
                          slotNumber: 5,
                          otherComments: [
                            { id: "area_cp", name: "Checkpoint", type: "CHECKPOINT" },
                            ...COMPETENCY_AREA_SPECS.map((s) => ({
                              id: s.commentAreaId,
                              name: s.labelVi,
                              type: "RATE",
                            })),
                            { id: "area_content", name: "Đánh giá chung", type: "CONTENT" },
                          ],
                        },
                      ],
                    },
                    students: [{ activeInClass: true, student: { id: stuLms, fullName: "Lê Minh An" } }],
                    slots: slotsFactory(),
                  },
                },
              })
            );
            return;
          }

          if (op === "FindAllStudentWorks") {
            const p = vars.payload || vars;
            const out = worksDb5w.filter(
              (w) =>
                w.isDeleted !== "true" &&
                (!p.studentId || w.studentId === p.studentId) &&
                (!p.classSessionId || w.classSessionId === p.classSessionId)
            );
            res.end(JSON.stringify({ data: { findAllStudentWorks: { data: out } } }));
            return;
          }

          if (op === "CreateStudentWork") {
            mutationCount++;
            const p = vars.payload || {};
            const w = {
              id: `sw_5w_${mutationCount}`,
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
            worksDb5w.push(w);
            res.end(JSON.stringify({ data: { studentWorks: { create: w } } }));
            return;
          }

          if (op === "DeleteStudentWork") {
            mutationCount++;
            const targetId = String(vars.id || vars.payload?.id || "");
            const w = worksDb5w.find((x) => x.id === targetId);
            if (w) w.isDeleted = "true";
            res.end(JSON.stringify({ data: { studentWorks: { del: { id: targetId, isDeleted: "true" } } } }));
            return;
          }

          if (op === "FindStudentLetters") {
            res.end(JSON.stringify({ data: { studentLetters: { data: savedLetters5w } } }));
            return;
          }

          if (op === "CreateStudentLetters" || op === "UpdateStudentLetters") {
            mutationCount++;
            const p = vars.payload || {};
            const rec = {
              id: p.id || `ltr_5w_${mutationCount}`,
              studentId: p.studentId || stuLms,
              classId: p.classId || lmsCls5w,
              content: p.content || "",
              title: p.title || "",
            };
            savedLetters5w = [rec];
            res.end(
              JSON.stringify({
                data: {
                  studentLetters: op === "CreateStudentLetters" ? { create: rec } : { update: rec },
                },
              })
            );
            return;
          }

          if (op === "UpdateSlotComment") {
            mutationCount++;
            const p = vars.payload || {};
            const sc = p.studentComment || {};
            const aid = String(sc.studentAttendanceId || "");
            if (aid) {
              savedCommentByAtt[aid] = {
                comment: String(sc.content || sc.comment || ""),
                commentByAreas: Array.isArray(sc.byAreas) ? sc.byAreas : [],
              };
            }
            res.end(
              JSON.stringify({
                data: {
                  classes: {
                    updateSlotComment: {
                      id: lmsCls5w,
                      name: cls5w,
                      slots: slotsFactory(),
                    },
                  },
                },
              })
            );
            return;
          }

          res.end(JSON.stringify({ data: {} }));
        });
      });

      await new Promise<void>((resolve) => server5w.listen(0, "127.0.0.1", () => resolve()));
      const port5w = (server5w.address() as any).port;

      setLmsBootstrapHandlerForTest(async () => ({
        role: "TEACHER",
        username: "teacher.v3941@mindx.net.vn",
        email: "teacher.v3941@mindx.net.vn",
        userId: "uid_v3941",
        firebaseApiKey: "AIzaDummy41",
        idToken: teacherToken,
        refreshToken: "ref_41",
        expiresAtMs: Date.now() + 3600_000,
        updatedAt: new Date().toISOString(),
      }));
      setLmsHttpTransportForTest(async (req) => {
        const u = new URL(req.url);
        return forwardHttpToLocalServer({
          port: port5w,
          pathName: u.pathname + u.search,
          method: req.method,
          headers: req.headers,
          body: typeof req.body === "string" ? Buffer.from(req.body, "utf8") : req.body,
        });
      });

      const make0BasedFull = () =>
        Array.from({ length: 14 }, (_, idx) => ({
          _id: idx === 4 ? slot5Id : idx === 13 ? slot14Id : `6c39410000000000000000${String(idx).padStart(2, "0")}`,
          index: idx,
          studentAttendance: idx === 4 ? [mkAtt5()] : idx === 13 ? [mkAtt14()] : [],
        }));

      const make1BasedFull = () =>
        Array.from({ length: 14 }, (_, idx) => ({
          _id: idx === 4 ? slot5Id : idx === 13 ? slot14Id : `6c39410000000000000001${String(idx).padStart(2, "0")}`,
          index: idx + 1,
          studentAttendance: idx === 4 ? [mkAtt5()] : idx === 13 ? [mkAtt14()] : [],
        }));

      const makeSparse0Based = () => [
        { _id: slot5Id, index: 4, studentAttendance: [mkAtt5()] },
        { _id: slot14Id, index: 13, studentAttendance: [mkAtt14()] },
      ];

      const makePositionalNoIndex = () =>
        Array.from({ length: 14 }, (_, idx) => ({
          _id: idx === 4 ? slot5Id : idx === 13 ? slot14Id : `6c39410000000000000002${String(idx).padStart(2, "0")}`,
          studentAttendance: idx === 4 ? [mkAtt5()] : idx === 13 ? [mkAtt14()] : [],
        }));

      try {
        // 1a) Valid slot layouts (0-based, 1-based, sparse, positional) MUST succeed for SPCK upload & clear
        for (const [label, factory] of [
          ["0-based", make0BasedFull],
          ["1-based", make1BasedFull],
          ["sparse", makeSparse0Based],
          ["positional", makePositionalNoIndex],
        ] as const) {
          worksDb5w.length = 0;
          mutationCount = 0;
          slotsFactory = factory;
          seedSpck14(`SPCK ${label}`);
          const upRes = await upsertClassSpckViaApi({
            classId: cls5w,
            sessionNumber: 14,
            studentIds: [stuObj.studentId],
            lmsClassIdOverride: lmsCls5w,
            authTokenOverride: teacherToken,
          });
          assert.equal(
            upRes.verifiedCount,
            1,
            `5-way SPCK upsert (${label}) must verify (upRes=${JSON.stringify(upRes)})`
          );
          assert.equal(worksDb5w.filter((w) => w.isDeleted !== "true").length, 1);

          const clrRes = await clearSessionSpckViaApi({
            classId: cls5w,
            sessionNumber: 14,
            studentIds: [stuObj.studentId],
            lmsClassIdOverride: lmsCls5w,
            authTokenOverride: teacherToken,
          });
          assert.equal(clrRes.deletedCount, 1, `5-way SPCK clear (${label}) must delete 1 work`);
        }

        // 1b) Valid sparse layout for Session Comments (Buổi 5 Checkpoint) & Session 14 Eval
        savedCommentByAtt = {};
        savedLetters5w = [];
        mutationCount = 0;
        slotsFactory = makeSparse0Based;
        seedComment5();
        const cmtSparse = await uploadSessionCommentsViaApi({
          classId: cls5w,
          classCode: cls5w,
          sessionId: `${cls5w}_SESS_05`,
          studentId: stuObj.studentId,
          lmsClassIdOverride: lmsCls5w,
          authTokenOverride: teacherToken,
        });
        assert.equal(cmtSparse.verifiedCount, 1, "5-way Comments sparse must verify");

        // 1c) Duplicate slot index MUST throw LmsWriteStrictError("[Identity Guard]") with 0 writes across ALL 4 APIs & BOTH orderings!
        const dupSlotVariants: Array<{ label: string; s14Factory: () => any[]; s5Factory: () => any[] }> = [
          {
            label: "0-based [old, dup]",
            s14Factory: () => [...make0BasedFull(), { _id: slot14DupId, index: 13, studentAttendance: [mkAtt14()] }],
            s5Factory: () => [...make0BasedFull(), { _id: slot5DupId, index: 4, studentAttendance: [mkAtt5()] }],
          },
          {
            label: "0-based [dup, old]",
            s14Factory: () => [{ _id: slot14DupId, index: 13, studentAttendance: [mkAtt14()] }, ...make0BasedFull()],
            s5Factory: () => [{ _id: slot5DupId, index: 4, studentAttendance: [mkAtt5()] }, ...make0BasedFull()],
          },
          {
            label: "1-based [old, dup]",
            s14Factory: () => [...make1BasedFull(), { _id: slot14DupId, index: 14, studentAttendance: [mkAtt14()] }],
            s5Factory: () => [...make1BasedFull(), { _id: slot5DupId, index: 5, studentAttendance: [mkAtt5()] }],
          },
          {
            label: "1-based [dup, old]",
            s14Factory: () => [{ _id: slot14DupId, index: 14, studentAttendance: [mkAtt14()] }, ...make1BasedFull()],
            s5Factory: () => [{ _id: slot5DupId, index: 5, studentAttendance: [mkAtt5()] }, ...make1BasedFull()],
          },
          {
            label: "sparse + un-ided duplicate",
            s14Factory: () => [
              { _id: slot5Id, index: 4, studentAttendance: [mkAtt5()] },
              { _id: slot14Id, index: 13, studentAttendance: [mkAtt14()] },
              { index: 13, studentAttendance: [] },
            ],
            s5Factory: () => [
              { _id: slot5Id, index: 4, studentAttendance: [mkAtt5()] },
              { index: 4, studentAttendance: [] },
              { _id: slot14Id, index: 13, studentAttendance: [mkAtt14()] },
            ],
          },
        ];

        for (const variant of dupSlotVariants) {
          // SPCK upsert
          worksDb5w.length = 0;
          mutationCount = 0;
          slotsFactory = variant.s14Factory;
          seedSpck14(`Dup ${variant.label}`);
          await assert.rejects(
            () =>
              upsertClassSpckViaApi({
                classId: cls5w,
                sessionNumber: 14,
                studentIds: [stuObj.studentId],
                lmsClassIdOverride: lmsCls5w,
                authTokenOverride: teacherToken,
              }),
            (err: any) =>
              err instanceof LmsWriteStrictError && /\[Identity Guard\]/i.test(String(err.message))
          );
          assert.equal(mutationCount, 0, `SPCK upsert (${variant.label}): 0 mutations`);

          // SPCK clear
          mutationCount = 0;
          await assert.rejects(
            () =>
              clearSessionSpckViaApi({
                classId: cls5w,
                sessionNumber: 14,
                studentIds: [stuObj.studentId],
                lmsClassIdOverride: lmsCls5w,
                authTokenOverride: teacherToken,
              }),
            (err: any) =>
              err instanceof LmsWriteStrictError && /\[Identity Guard\]/i.test(String(err.message))
          );
          assert.equal(mutationCount, 0, `SPCK clear (${variant.label}): 0 mutations`);

          // Session 14 Eval
          mutationCount = 0;
          seedEval14();
          await assert.rejects(
            () =>
              uploadSession14EvalViaApi({
                classId: cls5w,
                studentIds: [stuObj.studentId],
                uploadClassSummary: false,
                lmsClassIdOverride: lmsCls5w,
                authTokenOverride: teacherToken,
              }),
            (err: any) =>
              err instanceof LmsWriteStrictError && /\[Identity Guard\]/i.test(String(err.message))
          );
          assert.equal(mutationCount, 0, `S14 Eval (${variant.label}): 0 mutations`);

          // Session / Checkpoint Comments
          mutationCount = 0;
          slotsFactory = variant.s5Factory;
          seedComment5();
          await assert.rejects(
            () =>
              uploadSessionCommentsViaApi({
                classId: cls5w,
                classCode: cls5w,
                sessionId: `${cls5w}_SESS_05`,
                studentId: stuObj.studentId,
                lmsClassIdOverride: lmsCls5w,
                authTokenOverride: teacherToken,
              }),
            (err: any) =>
              err instanceof LmsWriteStrictError && /\[Identity Guard\]/i.test(String(err.message))
          );
          assert.equal(mutationCount, 0, `Comments (${variant.label}): 0 mutations`);
        }
      } finally {
        setLmsHttpTransportForTest(null);
        setLmsBootstrapHandlerForTest(null);
        await new Promise<void>((resolve) => server5w.close(() => resolve()));
      }
      console.log("  -> PASS [1/3] (5-way slot uniqueness across SPCK upsert/clear, S14 Eval, Comments & 0/1-based/sparse/positional).");
    }

    // =========================================================================
    // [2/3] P1.3 · L11 — Multi-student SPCK batch `first` (Create & Update) + `twoSlots` + single-student === 1
    // =========================================================================
    console.log(
      "\n[2/3] [P1.3 · L11] Kiểm tra lô SPCK 2 học viên (`none`, `first-create`, `first-update`, `twoSlots` cả 2 thứ tự & Call #3/#4, lô 1 HV === 1 call)..."
    );
    {
      const spckClass = "VT-C4K-V3941-BATCH";
      const spckLmsClassId = "6c3941000000000000000030";
      const slot14Id = "6c3941000000000000000034";
      const slot14DupId = "6c3941000000000000000099";
      const stu1Lms = "6c3941000000000000000301";
      const stu2Lms = "6c3941000000000000000302";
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

      type P13Mode =
        | "none"
        | "first-create"
        | "first-update"
        | "twoSlots-call3-old-first"
        | "twoSlots-call3-dup-first"
        | "twoSlots-call4-old-first"
        | "twoSlots-call4-dup-first";

      let mode: P13Mode = "none";
      let liveRoster: any[] = [];
      let liveAtt14: any[] = [];
      const worksDb: any[] = [];
      let getClassCtxCalls = 0;
      let createCalls = 0;
      let updateCalls = 0;
      let uploadFileCalls = 0;
      let events: string[] = [];

      const batchServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        req.on("end", () => {
          if (req.url === "/api/v1/resources") {
            uploadFileCalls++;
            if (
              (mode === "first-create" || mode === "first-update") &&
              uploadFileCalls === 1 &&
              createCalls === 0 &&
              updateCalls === 0
            ) {
              liveRoster[0].activeInClass = false;
              events.push("inactive A during upload");
            }
            res.writeHead(201, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ link: "https://cdn.mindx.test/thumb_3941.png" }));
            return;
          }
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          const op = String(parsed.operationName || "");
          const vars = parsed.variables || {};
          events.push(op);
          res.writeHead(200, { "Content-Type": "application/json" });

          if (op === "GetClassWriteContext" || op.startsWith("GetClassById")) {
            getClassCtxCalls++;
            const origSlot = { _id: slot14Id, index: 13, summary: "", homework: "", studentAttendance: liveAtt14 };
            const dupSlot = { _id: slot14DupId, index: 13, summary: "", homework: "", studentAttendance: liveAtt14 };
            let slots: any[] = [origSlot];
            if (mode === "twoSlots-call3-old-first" && getClassCtxCalls === 3) slots = [origSlot, dupSlot];
            if (mode === "twoSlots-call3-dup-first" && getClassCtxCalls === 3) slots = [dupSlot, origSlot];
            if (mode === "twoSlots-call4-old-first" && getClassCtxCalls === 4) slots = [origSlot, dupSlot];
            if (mode === "twoSlots-call4-dup-first" && getClassCtxCalls === 4) slots = [dupSlot, origSlot];

            res.end(
              JSON.stringify({
                data: {
                  classesById: {
                    id: spckLmsClassId,
                    name: spckClass,
                    status: "RUNNING",
                    centre: { id: "ctr_spck_41" },
                    course: { id: "crs_c4k", name: "C4K" },
                    students: liveRoster,
                    slots,
                  },
                },
              })
            );
            return;
          }

          if (op === "FindAllStudentWorks") {
            const p = vars.payload || vars;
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
            createCalls++;
            const p = vars.payload || {};
            const w = {
              id: `sw_3941_${createCalls}`,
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

      await new Promise<void>((resolve) => batchServer.listen(0, "127.0.0.1", () => resolve()));
      const batchPort = (batchServer.address() as any).port;

      setLmsBootstrapHandlerForTest(async () => ({
        role: "TEACHER",
        username: "teacher.v3941@mindx.net.vn",
        email: "teacher.v3941@mindx.net.vn",
        userId: "uid_v3941",
        firebaseApiKey: "AIzaDummy41",
        idToken: teacherToken,
        refreshToken: "ref_41",
        expiresAtMs: Date.now() + 3600_000,
        updatedAt: new Date().toISOString(),
      }));
      setLmsHttpTransportForTest(async (req) => {
        const u = new URL(req.url);
        return forwardHttpToLocalServer({
          port: batchPort,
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

      const runP13 = async (m: P13Mode, studentIds: string[] = [stu1.studentId, stu2.studentId]) => {
        mode = m;
        worksDb.length = 0;
        events = [];
        getClassCtxCalls = 0;
        createCalls = 0;
        updateCalls = 0;
        uploadFileCalls = 0;
        liveRoster = [
          { activeInClass: true, student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } },
          { activeInClass: true, student: { id: stu2Lms, fullName: "Trần Bảo Anh" } },
        ];
        liveAtt14 = [
          { _id: "att_411", status: "ATTENDED", student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } },
          { _id: "att_412", status: "ATTENDED", student: { id: stu2Lms, fullName: "Trần Bảo Anh" } },
        ];
        if (m === "first-update") {
          worksDb.push({
            id: "sw_existing_stu1",
            status: "pending",
            studentId: stu1Lms,
            classSessionId: slot14Id,
            classSessionNumber: 14,
            classId: spckLmsClassId,
            version: 1,
            displayOrder: 0,
            isDeleted: "false",
            latestData: {
              title: "Old Title Stu1",
              thumbnail: "https://cdn.mindx.test/old1.png",
              videoUrls: [],
              imageUrl: [],
              attachmentUrls: [],
              relatedUrls: [],
              comment: "Old 1",
              rejectReason: "",
            },
          });
        }
        seedSpck(stu1.studentId, tmpSpckDir1, thumb1, `P13 Stu1 ${m}`);
        if (studentIds.length > 1) {
          seedSpck(stu2.studentId, tmpSpckDir2, thumb2, `P13 Stu2 ${m}`);
        }

        const res = await uploadLmsRoutePost(
          makeLocalReq("http://127.0.0.1:3000/api/spck/upload-lms", {
            classId: spckClass,
            sessionNumber: 14,
            studentIds,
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
          worksSnapshot: worksDb.map((w) => ({ id: w.id, studentId: w.studentId, title: w.latestData?.title })),
        };
      };

      try {
        // 2a) `none`: 2 active students -> 4 GetClassWriteContext, 2 creates, 2 verified
        const rNone = await runP13("none");
        assert.equal(rNone.json.success, true);
        assert.equal(rNone.getClassCtxCalls, 4, "none: 1 initial + 1 pre-write A + 1 pre-upload B + 1 pre-write B");
        assert.equal(rNone.createCalls, 2);
        assert.equal(rNone.json.uploadResult?.verifiedCount, 2);
        assert.equal(rNone.json.uploadResult?.failedCount, 0);

        // 2b) `first-create`: student A deactivated during A's own thumbnail upload -> 0 writes to A, B verified!
        const rFirstCreate = await runP13("first-create");
        assert.equal(rFirstCreate.json.success, false);
        assert.equal(rFirstCreate.createCalls, 1, "first-create: MUST block CreateStudentWork for A, write only B");
        assert.equal(rFirstCreate.updateCalls, 0);
        assert.equal(rFirstCreate.json.uploadResult?.verifiedCount, 1);
        assert.equal(rFirstCreate.json.uploadResult?.failedCount, 1);
        assert.deepEqual(
          rFirstCreate.worksSnapshot.map((w) => w.studentId),
          [stu2Lms],
          "first-create: ONLY student B written"
        );
        const failedA1 = rFirstCreate.json.uploadResult?.results?.find((r: any) => r.studentId === stu1.studentId);
        const okB1 = rFirstCreate.json.uploadResult?.results?.find((r: any) => r.studentId === stu2.studentId);
        assert.equal(failedA1?.status, "FAILED");
        assert.match(String(failedA1?.errorMessage || ""), /Active Guard/i);
        assert.equal(okB1?.status, "VERIFIED");

        // 2c) `first-update`: student A (existing work) deactivated during A's upload -> 0 UpdateStudentWork to A, B verified!
        const rFirstUpdate = await runP13("first-update");
        assert.equal(rFirstUpdate.json.success, false);
        assert.equal(rFirstUpdate.updateCalls, 0, "first-update: MUST block UpdateStudentWork for A");
        assert.equal(rFirstUpdate.createCalls, 1, "first-update: student B must still create & verify");
        assert.equal(rFirstUpdate.json.uploadResult?.verifiedCount, 1);
        assert.equal(rFirstUpdate.json.uploadResult?.failedCount, 1);
        const untouchedStu1 = rFirstUpdate.worksSnapshot.find((w) => w.id === "sw_existing_stu1");
        assert.equal(untouchedStu1?.title, "Old Title Stu1", "first-update: existing work of A must remain untouched");
        const failedA2 = rFirstUpdate.json.uploadResult?.results?.find((r: any) => r.studentId === stu1.studentId);
        assert.equal(failedA2?.status, "FAILED");
        assert.match(String(failedA2?.errorMessage || ""), /Active Guard/i);

        // 2d) `twoSlots`: duplicate index 13 in BOTH orderings & at BOTH Call #3 (pre-upload B) and Call #4 (pre-write B)
        for (const dupMode of [
          "twoSlots-call3-old-first",
          "twoSlots-call3-dup-first",
          "twoSlots-call4-old-first",
          "twoSlots-call4-dup-first",
        ] as const) {
          const out = await runP13(dupMode);
          assert.equal(out.json.success, false, `${dupMode}: top-level success must be false`);
          assert.equal(out.createCalls, 1, `${dupMode}: MUST write only student A (0 writes to B)`);
          assert.equal(out.json.uploadResult?.verifiedCount, 1);
          assert.equal(out.json.uploadResult?.failedCount, 1);
          assert.deepEqual(
            out.worksSnapshot.map((w) => w.studentId),
            [stu1Lms],
            `${dupMode}: ONLY student A written`
          );
          const failedB = out.json.uploadResult?.results?.find((r: any) => r.studentId === stu2.studentId);
          assert.equal(failedB?.status, "FAILED");
          assert.match(String(failedB?.errorMessage || ""), /Identity Guard/i);
        }

        // 2e) 1-student batch rate-limit invariant: EXACTLY 1 GetClassWriteContext call!
        const rSingle = await runP13("none", [stu1.studentId]);
        assert.equal(rSingle.json.success, true);
        assert.equal(rSingle.createCalls, 1);
        assert.equal(rSingle.json.uploadResult?.verifiedCount, 1);
        assert.equal(
          rSingle.getClassCtxCalls,
          1,
          "1-student batch rate-limit invariant: MUST keep EXACTLY 1 GetClassWriteContext call"
        );
      } finally {
        setLmsHttpTransportForTest(null);
        setLmsBootstrapHandlerForTest(null);
        await new Promise<void>((resolve) => batchServer.close(() => resolve()));
      }
      console.log("  -> PASS [2/3] (8/8 P1.3 multi-student `first`/`twoSlots` & single-student rate-limit scenarios).");
    }

    // =========================================================================
    // [3/3] P2.3 · L09 — Strict-roster on BOTH API-fallback AND Direct Playwright (Fresh & Reused Page)
    // =========================================================================
    console.log(
      "\n[3/3] [P2.3 · L09] Kiểm tra Strict-Roster trên CẢ API-fallback lẫn Direct Playwright (Fresh Page + Reused Singleton Page + Delayed Recovery + 0 chạm LT/TH)..."
    );
    {
      const cpClassCode = "VT-CSA04-V3941";
      const cpSessionId = `${cpClassCode}_SESS_05`;
      const lmsClassId = "6c3941000000000000000001";
      const lmsSlotId = "6c3941000000000000000005";
      const lmsStu1Id = "6c39410000000000000000a1";
      const lmsStu2Id = "6c39410000000000000000a2";
      const lmsAtt1Id = "6c39410000000000000000b1";
      const lmsAtt2Id = "6c39410000000000000000b2";

      saveLmsClassIdMapping(cpClassCode, lmsClassId);
      classSessionRepo.upsert({
        classId: cpClassCode,
        className: cpClassCode,
        sessionId: cpSessionId,
        sessionNumber: 5,
        date: "22/11/2026",
        topic: "Buổi 5: Checkpoint 1",
      });
      studentRepo.upsert({
        studentId: "ST_QA_41A",
        lmsStudentId: lmsStu1Id,
        classId: cpClassCode,
        fullName: "Nguyễn Quang Anh",
        isActive: 1,
      });
      studentRepo.upsert({
        studentId: "ST_QA_41B",
        lmsStudentId: lmsStu2Id,
        classId: cpClassCode,
        fullName: "Trần Minh Quân",
        isActive: 1,
      });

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
      const desiredOrdered = COMPETENCY_AREA_SPECS.map((s) => desiredComp[s.key]);
      const sampleComment = [
        "📊 **Kết quả Checkpoint 1:** Lý thuyết **4.5/5.0** | Thực hành **5.0/5.0** | Điểm năng lực **4.56/5.0**",
        "- **Điểm mạnh của học viên:** Con hiểu tốt thuật toán và thực hành chắc tay.",
        "- **Điểm cần cải thiện:** Kiểm tra lại tên biến cẩn thận hơn trước khi chạy.",
        "- **Lời khuyên:** Tiếp tục giữ vững tinh thần học tập tích cực nhé.",
      ].join("\n");
      const sampleHtml = sampleComment
        .split("\n")
        .map((l) => `<p>${l.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")}</p>`)
        .join("");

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

      const seedCp = (sid: string) => {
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

      // API fallback transport returns 503 for API-fallback scenarios
      setLmsHttpTransportForTest(async () => ({
        status: 503,
        headers: { "content-type": "application/json" },
        body: Buffer.from(JSON.stringify({ error: "API temporarily unavailable" }), "utf8"),
      }));
      setLmsBootstrapHandlerForTest(async () => ({
        role: "TEACHER",
        username: "teacher.v3941@mindx.net.vn",
        email: "teacher.v3941@mindx.net.vn",
        userId: "uid_v3941",
        firebaseApiKey: "AIzaDummy41",
        idToken: teacherToken,
        refreshToken: "ref_41",
        expiresAtMs: Date.now() + 3600_000,
        updatedAt: new Date().toISOString(),
      }));

      browser = await chromium.launch({ headless: true });

      const createCpPage = async (getRouteMode: () => "ok" | "omit-students" | "null-students") => {
        const context = await browser.newContext();
        const page = await context.newPage();
        (page as any).screenshot = async () => Buffer.alloc(0);
        let writeCount = 0;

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
          if (op.startsWith("GetClassById")) {
            const rm = getRouteMode();
            const cls: any = {
              id: lmsClassId,
              name: cpClassCode,
              slots: [
                {
                  _id: lmsSlotId,
                  index: 4,
                  studentAttendance: [
                    {
                      _id: lmsAtt1Id,
                      status: "ATTENDED",
                      student: { id: lmsStu1Id, fullName: "Nguyễn Quang Anh" },
                      commentByAreas: [
                        { type: "CHECKPOINT", checkpoint: { checkpointScore: 4.5, practiceScore: 5.0 } },
                      ],
                    },
                    {
                      _id: lmsAtt2Id,
                      status: "ATTENDED",
                      student: { id: lmsStu2Id, fullName: "Trần Minh Quân" },
                      commentByAreas: [
                        { type: "CHECKPOINT", checkpoint: { checkpointScore: 4.5, practiceScore: 5.0 } },
                      ],
                    },
                  ],
                },
              ],
            };
            if (rm === "ok") {
              cls.students = [
                { activeInClass: true, student: { id: lmsStu1Id, fullName: "Nguyễn Quang Anh" } },
                { activeInClass: true, student: { id: lmsStu2Id, fullName: "Trần Minh Quân" } },
              ];
            } else if (rm === "null-students") {
              cls.students = null;
            }
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              headers: { "Access-Control-Allow-Origin": "*" },
              body: JSON.stringify({ data: { classesById: cls } }),
            });
            return;
          }
          if (op === "UpdateSlotComment") {
            writeCount++;
            const sc = parsed?.variables?.payload?.studentComment || {};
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
                              _id: sc.studentAttendanceId || lmsAtt1Id,
                              comment: sampleHtml,
                              student: { id: sc.studentId || lmsStu1Id },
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
            return;
          }
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: { "Access-Control-Allow-Origin": "*" },
            body: JSON.stringify({ data: {} }),
          });
        });

        await page.goto("https://lms.mindx.edu.vn/admin/classes");
        await page.setContent(`
          <html><body>
            <div aria-labelledby="class-detail" class="MuiDrawer-paperAnchorRight">
              <div id="class-comments-slot-carousel-4" class="slot-item active"><div class="info-container">#5</div></div>
              <div class="comment-list-table"><table><tbody>
                <tr data-student-id="ST_QA_41A">
                  <td>Nguyễn Quang Anh</td>
                  <td><button type="button" class="open-btn" data-stu="${lmsStu1Id}" data-att="${lmsAtt1Id}">Nhận xét học sinh</button></td>
                </tr>
                <tr data-student-id="ST_QA_41B">
                  <td>Trần Minh Quân</td>
                  <td><button type="button" class="open-btn" data-stu="${lmsStu2Id}" data-att="${lmsAtt2Id}">Nhận xét học sinh</button></td>
                </tr>
              </tbody></table></div>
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
              window.ltTouches = 0;
              window.savedByStu = {};
              document.addEventListener("keydown", function(e) {
                if (e.key === "Escape") document.getElementById("modal-root").innerHTML = "";
              });
              function buildEditDialog(stuOid, attOid) {
                var modalRoot = document.getElementById("modal-root");
                var prev = window.savedByStu[stuOid] || { html: "", vals: [] };
                modalRoot.innerHTML =
                  '<div role="dialog">' +
                  '<input type="number" id="lt-num" value="4.5" />' +
                  '<input type="number" id="th-num" value="5.0" />' +
                  dnlBlocksHtml +
                  '<div class="ql-editor" contenteditable="true" id="cp-editor">' + prev.html + '</div>' +
                  '<button type="button" id="cp-save">Save</button>' +
                  '</div>';
                document.getElementById("lt-num").addEventListener("input", function() { window.ltTouches++; });
                document.getElementById("th-num").addEventListener("input", function() { window.ltTouches++; });
                if (prev.vals.length === 9) {
                  for (var idx = 0; idx < 9; idx++) {
                    var r = modalRoot.querySelector('input[name="dnl_' + idx + '"][value="' + prev.vals[idx] + '"]');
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
                  window.savedByStu[stuOid] = { html: html, vals: vals };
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
                            studentAttendanceId: attOid,
                            studentId: stuOid,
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
          getWrites: () => writeCount,
          resetWrites: () => {
            writeCount = 0;
          },
        };
      };

      const fireGetClassById = async (p: any) => {
        await p.evaluate(async (cid: string) => {
          await fetch("https://lms-api.mindx.edu.vn/graphql", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ operationName: "GetClassById", variables: { id: cid } }),
          });
        }, lmsClassId);
      };

      // 3a) Fresh page matrix across ALL P2.3 paths
      type FreshMode =
        | "api-fallback-no-payload"
        | "direct-pw-missing-students"
        | "direct-pw-null-students"
        | "direct-pw-no-payload"
        | "direct-pw-env-disabled-no-payload"
        | "direct-pw-delayed-payload-recovers"
        | "direct-pw-control";

      const runFresh = async (fm: FreshMode) => {
        seedCp("ST_QA_41A");
        const rm: "ok" | "omit-students" | "null-students" =
          fm === "direct-pw-missing-students"
            ? "omit-students"
            : fm === "direct-pw-null-students"
              ? "null-students"
              : "ok";
        const h = await createCpPage(() => rm);
        bm.getPage = async () => h.page;
        authService.ensureAuthenticated = async () => {};
        LmsHelpers.switchDrawerTab = async () => {};
        LmsHelpers.ensureCleanDialogAndToast = async () => {};
        LmsHelpers.ensureCommentsSlotReady = async () => ({
          drawer: h.page.locator('[aria-labelledby="class-detail"]').first(),
          slotItem: h.page.locator("#class-comments-slot-carousel-4").first(),
          isSlotActive: true,
        });
        LmsHelpers.openClassDrawer = async (p: any) => {
          if (
            fm === "api-fallback-no-payload" ||
            fm === "direct-pw-no-payload" ||
            fm === "direct-pw-env-disabled-no-payload"
          ) {
            return;
          }
          if (fm === "direct-pw-delayed-payload-recovers") {
            setTimeout(() => {
              fireGetClassById(p).catch(() => {});
            }, 120);
            return;
          }
          await fireGetClassById(p);
        };

        const prevEnv = process.env.MINDX_LMS_API_WRITE;
        if (fm === "direct-pw-env-disabled-no-payload") {
          process.env.MINDX_LMS_API_WRITE = "false";
        } else {
          process.env.MINDX_LMS_API_WRITE = "true";
        }
        try {
          const res = await CommentSaver.saveComments({
            classId: cpClassCode,
            classCode: cpClassCode,
            sessionId: cpSessionId,
            studentId: "ST_QA_41A",
            ...(fm === "api-fallback-no-payload"
              ? { preferApiWrite: true }
              : fm === "direct-pw-env-disabled-no-payload"
                ? {}
                : { forcePlaywright: true }),
            lmsClassIdOverride: lmsClassId,
            authTokenOverride: teacherToken,
            graphqlEndpoint: "http://127.0.0.1:65531/graphql",
          });
          const dbRow = sessionFeedbackRepo.findOne(cpClassCode, cpSessionId, "ST_QA_41A");
          const ltTouches = await h.page.evaluate(() => (window as any).ltTouches);
          return { res, dbRow, ltTouches, writes: h.getWrites() };
        } finally {
          process.env.MINDX_LMS_API_WRITE = prevEnv;
          await h.context.close();
        }
      };

      for (const blockedMode of [
        "api-fallback-no-payload",
        "direct-pw-missing-students",
        "direct-pw-null-students",
        "direct-pw-no-payload",
        "direct-pw-env-disabled-no-payload",
      ] as const) {
        const out = await runFresh(blockedMode);
        assert.equal(out.writes, 0, `P2.3 ${blockedMode}: MUST perform 0 UpdateSlotComment writes`);
        assert.equal(out.res.verifiedCount, 0, `P2.3 ${blockedMode}: verifiedCount must be 0`);
        assert.equal(out.res.failedCount, 1);
        assert.equal(out.dbRow?.status, "DRAFT", `P2.3 ${blockedMode}: MUST demote DB status to DRAFT`);
        assert.match(String(out.res.results[0]?.error || ""), /Active Guard/i);
        assert.equal(out.ltTouches, 0, `P2.3 ${blockedMode}: MUST keep 0 LT/TH touches`);
      }

      for (const okMode of ["direct-pw-control", "direct-pw-delayed-payload-recovers"] as const) {
        const out = await runFresh(okMode);
        assert.equal(out.writes, 1, `P2.3 ${okMode}: must write once`);
        assert.equal(out.res.verifiedCount, 1);
        assert.equal(out.dbRow?.status, "VERIFIED");
        assert.equal(out.ltTouches, 0);
      }

      // 3b) Reused singleton Playwright Page — Direct Playwright MUST NEVER reuse Call 1's cached roster!
      {
        let currentRouteMode: "ok" | "omit-students" | "null-students" = "ok";
        const h = await createCpPage(() => currentRouteMode);
        bm.getPage = async () => h.page;
        authService.ensureAuthenticated = async () => {};
        LmsHelpers.switchDrawerTab = async () => {};
        LmsHelpers.ensureCleanDialogAndToast = async () => {};
        LmsHelpers.ensureCommentsSlotReady = async () => ({
          drawer: h.page.locator('[aria-labelledby="class-detail"]').first(),
          slotItem: h.page.locator("#class-comments-slot-carousel-4").first(),
          isSlotActive: true,
        });

        try {
          // Call 1 (ST_1): Direct PW with valid GetClassById -> VERIFIED
          seedCp("ST_QA_41A");
          currentRouteMode = "ok";
          LmsHelpers.openClassDrawer = async (p: any) => fireGetClassById(p);
          const c1 = await CommentSaver.saveComments({
            classId: cpClassCode,
            classCode: cpClassCode,
            sessionId: cpSessionId,
            studentId: "ST_QA_41A",
            forcePlaywright: true,
            lmsClassIdOverride: lmsClassId,
          });
          assert.equal(c1.verifiedCount, 1);
          assert.equal(h.getWrites(), 1);

          // Call 2 (ST_2, SAME reused Page): Direct PW with NO GetClassById -> MUST FAIL CLOSED!
          seedCp("ST_QA_41B");
          h.resetWrites();
          LmsHelpers.openClassDrawer = async () => {};
          const c2 = await CommentSaver.saveComments({
            classId: cpClassCode,
            classCode: cpClassCode,
            sessionId: cpSessionId,
            studentId: "ST_QA_41B",
            forcePlaywright: true,
            lmsClassIdOverride: lmsClassId,
          });
          assert.equal(h.getWrites(), 0, "Reused Direct PW no-payload MUST perform 0 writes");
          assert.equal(c2.verifiedCount, 0);
          assert.equal(sessionFeedbackRepo.findOne(cpClassCode, cpSessionId, "ST_QA_41B")?.status, "DRAFT");
          assert.match(String(c2.results[0]?.error || ""), /Active Guard/i);

          // Call 3 (ST_2, SAME reused Page): Direct PW with omitted students -> MUST FAIL CLOSED!
          seedCp("ST_QA_41B");
          h.resetWrites();
          currentRouteMode = "omit-students";
          LmsHelpers.openClassDrawer = async (p: any) => fireGetClassById(p);
          const c3 = await CommentSaver.saveComments({
            classId: cpClassCode,
            classCode: cpClassCode,
            sessionId: cpSessionId,
            studentId: "ST_QA_41B",
            forcePlaywright: true,
            lmsClassIdOverride: lmsClassId,
          });
          assert.equal(h.getWrites(), 0, "Reused Direct PW omit-students MUST perform 0 writes");
          assert.equal(c3.verifiedCount, 0);
          assert.equal(sessionFeedbackRepo.findOne(cpClassCode, cpSessionId, "ST_QA_41B")?.status, "DRAFT");
          assert.match(String(c3.results[0]?.error || ""), /Active Guard/i);

          // Call 4 (ST_2, SAME reused Page): Direct PW with null students -> MUST FAIL CLOSED!
          seedCp("ST_QA_41B");
          h.resetWrites();
          currentRouteMode = "null-students";
          LmsHelpers.openClassDrawer = async (p: any) => fireGetClassById(p);
          const c4 = await CommentSaver.saveComments({
            classId: cpClassCode,
            classCode: cpClassCode,
            sessionId: cpSessionId,
            studentId: "ST_QA_41B",
            forcePlaywright: true,
            lmsClassIdOverride: lmsClassId,
          });
          assert.equal(h.getWrites(), 0, "Reused Direct PW null-students MUST perform 0 writes");
          assert.equal(c4.verifiedCount, 0);
          assert.equal(sessionFeedbackRepo.findOne(cpClassCode, cpSessionId, "ST_QA_41B")?.status, "DRAFT");
          assert.match(String(c4.results[0]?.error || ""), /Active Guard/i);

          // Call 5 (ST_2, SAME reused Page): Direct PW with fresh valid GetClassById -> VERIFIED!
          seedCp("ST_QA_41B");
          h.resetWrites();
          currentRouteMode = "ok";
          LmsHelpers.openClassDrawer = async (p: any) => fireGetClassById(p);
          const c5 = await CommentSaver.saveComments({
            classId: cpClassCode,
            classCode: cpClassCode,
            sessionId: cpSessionId,
            studentId: "ST_QA_41B",
            forcePlaywright: true,
            lmsClassIdOverride: lmsClassId,
          });
          assert.equal(h.getWrites(), 1, "Reused Direct PW fresh valid GetClassById must recover");
          assert.equal(c5.verifiedCount, 1);
          assert.equal(sessionFeedbackRepo.findOne(cpClassCode, cpSessionId, "ST_QA_41B")?.status, "VERIFIED");
          assert.equal(await h.page.evaluate(() => (window as any).ltTouches), 0);
        } finally {
          await h.context.close();
        }
      }

      setLmsHttpTransportForTest(null);
      setLmsBootstrapHandlerForTest(null);
      console.log("  -> PASS [3/3] (7/7 fresh + 5-step reused singleton Page P2.3 strict-roster scenarios, 0 LT/TH touches).");
    }

    console.log("\n=== ✅ ALL [v3.9.41] P1.3 (L11) & P2.3 (L09) REGRESSION TESTS PASSED! ===");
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

  assert.equal(fileSha256IfExists(LIVE_DB_PATH), baselineDbSha, "Bảo toàn SHA-256 data/mindx_bot.db");
  assert.equal(
    fileSha256IfExists(LIVE_RUNNING_PATH),
    baselineRunningSha,
    "Bảo toàn SHA-256 data/running_classes.json"
  );
}

main().catch((err) => {
  console.error("❌ FAIL test-audit-v3941-lms-comments:", err);
  process.exit(1);
});
