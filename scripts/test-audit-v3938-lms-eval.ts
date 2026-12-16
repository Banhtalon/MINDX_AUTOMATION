/**
 * REGRESSION TEST SUITE — Audit MINDX v3.9.37-R2 -> v3.9.38 (K06, K07, K08, K09 + O4 + O1, K10)
 *
 * Chạy 100% cô lập trong `os.tmpdir()` với mock HTTP GraphQL + Resource CDN trên `127.0.0.1:0`
 * — KHÔNG chạm dữ liệu thật trong `data/` hay gọi mạng MindX thật.
 *
 * Bao phủ đầy đủ:
 * - [K06] Re-fetch classDoc + targetSlot + Checkpoint enrich ngay sau khi UpdateSlotComment cập nhật summary/homework:
 *         `cp-meta-race`, `cp-meta-clear`, `cp-meta-control`, cùng kiểm tra không hồi quy `meta-drop` (J10).
 * - [K07] Khóa định danh làm giàu Checkpoint (`mergeEnrichedCommentByAreas` & `enrichCheckpointSlotDetailsIfNeeded`):
 *         bỏ positional fallback, bắt buộc duy nhất (slot._id, student.id, att._id, commentAreaId, type) cho
 *         `cp-slot-mismatch`, `cp-att-mismatch`, `cp-id-mismatch`, `cp-area-mismatch`, `cp-duplicate-enrich`,
 *         `cp-rev-duplicate`, `cp-duplicate-area-id`, `cp-extra-area-inject`.
 * - [K08] Khóa thiếu nguồn điểm LT/TH & nhiều vùng điểm Checkpoint mâu thuẫn không phụ thuộc thứ tự:
 *         `cp-missing-field`, `cp-missing-both`, `cp-missing-record`, `cp-duplicate-first`, `cp-duplicate-last`,
 *         `cp-duplicate-mixed-null`, kèm đối chứng không chặn nhầm `#tab-3 Submission` (`slotPracticeScore === null`)
 *         và điểm nhập tay (`userEditedTheory === true`).
 * - [K09 + Owner O4 strict-roster + Owner O1 clear/upload-success]:
 *         - Comments: `cp-inactive-enrich`, `live-conflict`, `live-missing` (O4), `live-duplicate-active` (O4).
 *         - SPCK HTTP (`POST /api/spck/upload-lms`): `http-stable`, `http-gone` (O4), `http-inactive`, `http-conflict`
 *           (đều trả `success: false`, `error` rõ ràng, `status: FAILED`, `0` writes), partial batch (`success: false`
 *           nhưng giữ nguyên bạn `VERIFIED`), và `http-gone-clear` / `http-inactive-clear` / `http-conflict-clear` (O1:
 *           chỉ xóa đúng bài của mã cố định `101`, không bao giờ đụng `102`).
 *         - Session 14 Eval (`uploadSession14EvalViaApi`): `s14-live-missing` (O4) & `s14-live-conflict` (K09).
 * - [K10] Chặn ghi đè thiếu `expectedVersion` trên `save_class_summary` và `reset_class_summary`:
 *         `unversioned-save`, `unversioned-reset`, tạo mới với `0` (và mặc định `0` khi chưa có dòng),
 *         stale `409`, cập nhật khớp phiên bản `200`, kiểm tra `useSpckWorkflow.ts` luôn gửi `expectedVersion`.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const MINIMAL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function makeFakeJwt(email: string): string {
  const h = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
  const p = Buffer.from(
    JSON.stringify({
      email,
      exp: Math.floor(Date.now() / 1000) + 7200,
      user_id: "uid_v3938_test",
    })
  ).toString("base64url");
  return `${h}.${p}.${crypto.randomBytes(8).toString("base64url")}`;
}

function makeLocalReq(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      host: "127.0.0.1:3000",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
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
    if (params.body && params.body.length > 0) req.write(params.body);
    req.end();
  });
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3938-lms-eval-"));
  const tmpConfigDir = path.join(tmpRoot, "config");
  const tmpTokenDir = path.join(tmpRoot, "tokens");
  const tmpRoleStateDir = path.join(tmpRoot, "role-state");
  const tmpSpckDir1 = path.join(tmpRoot, "spck_stu1");
  const tmpSpckDir2 = path.join(tmpRoot, "spck_stu2");
  fs.mkdirSync(tmpConfigDir, { recursive: true });
  fs.mkdirSync(tmpTokenDir, { recursive: true });
  fs.mkdirSync(tmpRoleStateDir, { recursive: true });
  fs.mkdirSync(tmpSpckDir1, { recursive: true });
  fs.mkdirSync(tmpSpckDir2, { recursive: true });

  const realConfigDir = path.join(process.cwd(), "data", "config");
  for (const cfgFile of ["courses_syllabus.json", "quick_tags.json", "default-spck-thumbnail.png"]) {
    const src = path.join(realConfigDir, cfgFile);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(tmpConfigDir, cfgFile));
    }
  }

  const thumb1 = path.join(tmpSpckDir1, "thumb1.png");
  const thumb2 = path.join(tmpSpckDir2, "thumb2.png");
  fs.writeFileSync(thumb1, MINIMAL_PNG);
  fs.writeFileSync(thumb2, MINIMAL_PNG);

  const teacherToken = makeFakeJwt("teacher.v3938@mindx.net.vn");
  fs.writeFileSync(
    path.join(tmpTokenDir, "lms_token_teacher.json"),
    JSON.stringify({
      role: "TEACHER",
      username: "teacher.v3938@mindx.net.vn",
      email: "teacher.v3938@mindx.net.vn",
      userId: "uid_v3938_teacher",
      firebaseApiKey: "AIzaDummyV3938",
      idToken: teacherToken,
      refreshToken: "refresh_v3938",
      expiresAtMs: Date.now() + 3600_000,
      updatedAt: new Date().toISOString(),
    }),
    "utf8"
  );

  const spckClass = "VT-C4K-V3938";
  const spckLmsClassId = "6b393800000000000000aa01";
  const cmtClass = "VT-JSA38";
  const cmtLmsClassId = "6b393800000000000000bb01";

  const lmsClassIdsPath = path.join(tmpConfigDir, "lms_class_ids.json");
  fs.writeFileSync(
    lmsClassIdsPath,
    JSON.stringify({
      [spckClass]: spckLmsClassId,
      [cmtClass]: cmtLmsClassId,
    }),
    "utf8"
  );

  (process.env as Record<string, string | undefined>).NODE_ENV = "test";
  process.env.MINDX_DB_PATH = path.join(tmpRoot, "mindx_v3938.db");
  process.env.MINDX_CONFIG_DIR = tmpConfigDir;
  process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tmpRoot, "running_classes.json");
  process.env.MINDX_LMS_CLASS_IDS_PATH = lmsClassIdsPath;
  process.env.MINDX_ROLE_STATE_DIR = tmpRoleStateDir;
  process.env.MINDX_LMS_TOKEN_DIR = tmpTokenDir;
  process.env.ALLOWED_LOCAL_DIRS = `${tmpRoot};${path.join(process.cwd(), "data")}`;
  process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
  process.env.MINDX_ALLOW_TEST_HOSTS = "1";
  process.env.MINDX_LMS_API_READ = "true";
  process.env.MINDX_LMS_API_WRITE = "true";
  process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";

  const {
    calculateSha256,
    classSessionRepo,
    closeDb,
    computeSession14EvalHash,
    extractCheckpointCoreSnapshotHash,
    getDb,
    session14ClassSummaryRepo,
    session14EvalRepo,
    sessionFeedbackRepo,
    spckSessionRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const {
    setLmsBootstrapHandlerForTest,
    setLmsHttpTransportForTest,
  } = await import("../src/lib/lms/lms-http-client");
  const {
    uploadSession14EvalViaApi,
    uploadSessionCommentsViaApi,
  } = await import("../src/lib/lms/lms-write-client");
  const { CommentSaver } = await import("../src/lib/playwright/save-comments");
  const { ClassSyncer } = await import("../src/lib/playwright/sync-class");
  const { taskQueue } = await import("../src/lib/queue/task-queue");
  const { POST: saveCommentsRoutePost } = await import(
    "../src/app/api/session-comments/save-lms/route"
  );
  const { POST: uploadLmsRoutePost } = await import("../src/app/api/spck/upload-lms/route");
  const { POST: session14EvalRoutePost } = await import(
    "../src/app/api/spck/session14-eval/route"
  );
  const {
    COMPETENCY_AREA_SPECS,
    calculateCompetencyAverageForClassPure,
  } = await import("../src/lib/checkpoint/competency-specs");

  getDb();
  console.log("=== [v3.9.38] AUDIT REGRESSION SUITE: K06, K07, K08, K09+O4+O1, K10 ===");

  // =========================================================================
  // PART A: Comments & Checkpoint Server (K06, K07, K08, K09+O4)
  // =========================================================================
  const sessB1 = `${cmtClass}_SESS_01`;
  const sessB5 = `${cmtClass}_SESS_05`;
  classSessionRepo.upsert({
    sessionId: sessB1,
    classId: cmtClass,
    className: cmtClass,
    sessionNumber: 1,
    topic: "Bài 1",
    date: "2026-12-01",
  });
  classSessionRepo.upsert({
    sessionId: sessB5,
    classId: cmtClass,
    className: cmtClass,
    sessionNumber: 5,
    topic: "Checkpoint 1",
    date: "2026-12-08",
  });

  const stuLocal = "STU_THE_ANH_38";
  const stuLms = "6b3938000000000000000201";
  studentRepo.upsert({
    classId: cmtClass,
    studentId: stuLocal,
    lmsStudentId: stuLms,
    fullName: "Lê Xuân Thế Anh",
    isActive: 1,
  });

  const compScores9: Record<string, number> = {};
  for (const spec of COMPETENCY_AREA_SPECS) compScores9[spec.key] = 4;
  const compAvg = calculateCompetencyAverageForClassPure(compScores9 as any, cmtClass);
  const cpBase = {
    cpStage: 1,
    theoryScore: 4.5,
    practiceScore: 4.0,
    competencyScores: compScores9,
    competencyAverage: compAvg,
  };
  const cpSnapHash = extractCheckpointCoreSnapshotHash(JSON.stringify(cpBase));
  const cpComment = [
    `📊 **Kết quả Checkpoint 1:** Lý thuyết **4.5/5.0** | Thực hành **4.0/5.0** | Điểm năng lực **${compAvg.toFixed(2)}/5.0**`,
    `- **Điểm mạnh của học viên:** Con nắm vững kiến thức trọng tâm trong chặng Checkpoint 1.`,
    `- **Điểm cần cải thiện:** Cần rà soát kỹ hơn các yêu cầu phụ.`,
    `- **Lời khuyên:** Tiếp tục duy trì phong độ luyện tập đều đặn.`,
  ].join("\n");
  const b1Comment = [
    `- **Điểm mạnh của học viên:** Con làm tốt bài tập trên lớp.`,
    `- **Điểm cần cải thiện:** Chú ý trình bày mã nguồn gọn hơn.`,
    `- **Lời khuyên:** Ôn tập đầy đủ trước buổi kế tiếp.`,
  ].join("\n");

  const buildCleanCmtDoc = (): any => ({
    id: cmtLmsClassId,
    name: cmtClass,
    status: "RUNNING",
    centre: { id: "ctr_vt_38" },
    course: { id: "crs_jsa_38", name: "JSA - Web Advance" },
    courseProcessId: "cp_proc_38",
    courseProcess: {
      id: "cp_proc_38",
      checkpointSessions: [
        {
          session: 5,
          evaluations: [
            {
              id: "eval_cp1_38",
              title: "Đánh giá năng lực CP1",
              commentAreas: [
                { id: "area_general_b5", name: "Đánh giá chung", type: "CONTENT" },
                ...COMPETENCY_AREA_SPECS.map((s) => ({
                  id: s.commentAreaId,
                  name: s.labelVi,
                  type: "RATE",
                })),
              ],
            },
          ],
        },
      ],
    },
    students: [{ activeInClass: true, student: { id: stuLms, fullName: "Lê Xuân Thế Anh" } }],
    slots: [
      {
        _id: "slot_b1_38",
        index: 0,
        summary: "<p>BÀI 1: CŨ</p>",
        homework: "<p>BTVN CŨ</p>",
        studentAttendance: [
          {
            _id: "att_b1_38",
            status: "ATTENDED",
            comment: "",
            student: { id: stuLms, fullName: "Lê Xuân Thế Anh" },
            commentByAreas: [{ commentAreaId: "area_general_b1", type: "CONTENT", grade: 0, content: "" }],
          },
        ],
      },
      {
        _id: "slot_b5_38",
        index: 4,
        summary: "<p>BÀI 5: CHECKPOINT 1</p>",
        homework: "<p>Ôn tập</p>",
        studentAttendance: [
          {
            _id: "att_b5_38",
            status: "ATTENDED",
            comment: "",
            student: { id: stuLms, fullName: "Lê Xuân Thế Anh" },
            commentByAreas: [
              {
                commentAreaId: "area_cp_lt_th",
                type: "CHECKPOINT",
                grade: 0,
                content: "",
                checkpoint: {
                  checkpointScore: 4.5,
                  practiceScore: 4.0,
                  checkpointQuestions: [{ id: "q1", title: "Câu 1", result: true, score: 4.5 }],
                },
              },
              { commentAreaId: "area_general_b5", type: "CONTENT", grade: 0, content: "" },
              ...COMPETENCY_AREA_SPECS.map((s) => ({
                commentAreaId: s.commentAreaId,
                type: "RATE",
                grade: 0,
                content: "",
              })),
            ],
          },
        ],
      },
    ],
  });

  let cmtMode = "";
  let cmtDoc = buildCleanCmtDoc();
  let cmtSent: string[] = [];
  let cmtOps: string[] = [];

  const cmtServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const op = String(parsed.operationName || "");
      const vars = parsed.variables || {};
      cmtOps.push(op);
      res.writeHead(200, { "Content-Type": "application/json" });

      if (op === "UpdateSlotComment") {
        const payload = vars.payload || {};
        const slot = cmtDoc.slots.find((s: any) => s._id === payload.slotId);
        if (!payload.studentComment) {
          if (cmtMode === "meta-drop") {
            res.end(JSON.stringify({ data: { classes: { updateSlotComment: true } } }));
            return;
          }
          if (slot) {
            if (payload.summary !== undefined) slot.summary = payload.summary;
            if (payload.homework !== undefined) slot.homework = payload.homework;
          }
          if (cmtMode === "cp-meta-race" || cmtMode === "cp-meta-clear") {
            const cpArea = cmtDoc.slots[1].studentAttendance[0].commentByAreas[0];
            cpArea.checkpoint.checkpointScore = cmtMode === "cp-meta-clear" ? null : 1;
            cmtOps.push("teacher-edit-before-comment");
          }
          res.end(JSON.stringify({ data: { classes: { updateSlotComment: true } } }));
          return;
        }

        const sc = payload.studentComment;
        cmtSent.push(sc.studentId);
        if (slot) {
          const att = slot.studentAttendance.find((a: any) => a._id === sc.studentAttendanceId);
          if (att) {
            att.comment = sc.content;
            att.commentByAreas = structuredClone(sc.byAreas || []);
          }
        }
        res.end(JSON.stringify({ data: { updateSlotComment: { success: true } } }));
        return;
      }

      if (op === "GetClassWriteContext" || op.startsWith("GetClassById")) {
        const view = structuredClone(cmtDoc);
        const slot5 = view.slots[1];
        const att5 = slot5.studentAttendance[0];
        if (op === "GetClassWriteContext") {
          for (const a of att5.commentByAreas) {
            if (a && typeof a === "object") delete (a as any).checkpoint;
          }
        } else if (op.startsWith("GetClassById") && cmtSent.length === 0) {
          if (cmtMode === "cp-inactive-enrich") {
            cmtDoc.students[0].activeInClass = false;
            view.students[0].activeInClass = false;
          }
          if (cmtMode === "cp-slot-mismatch") {
            slot5._id = "slot-other";
            att5.commentByAreas[0].checkpoint.checkpointScore = 4.5;
          }
          if (cmtMode === "cp-att-mismatch") {
            att5._id = "att-other";
            att5.commentByAreas[0].checkpoint.checkpointScore = 4.5;
          }
          if (cmtMode === "cp-id-mismatch") {
            att5.student = { id: "lms_other", fullName: "Other student" };
            att5.commentByAreas[0].checkpoint.checkpointScore = 4.5;
          }
          if (cmtMode === "cp-area-mismatch") {
            att5.commentByAreas[0].commentAreaId = "area-other";
            att5.commentByAreas[0].checkpoint.checkpointScore = 4.5;
          }
          if (cmtMode === "cp-duplicate-enrich" || cmtMode === "cp-rev-duplicate") {
            const dup = structuredClone(att5);
            dup._id = "att-other";
            dup.commentByAreas[0].checkpoint.checkpointScore = 4.5;
            slot5.studentAttendance[cmtMode === "cp-rev-duplicate" ? "unshift" : "push"](dup);
          }
          if (cmtMode === "cp-duplicate-area-id") {
            const dupArea = structuredClone(att5.commentByAreas[0]);
            dupArea.checkpoint.checkpointScore = 4.5;
            att5.commentByAreas.push(dupArea);
          }
          if (cmtMode === "cp-extra-area-inject") {
            att5.commentByAreas.push({
              commentAreaId: "area_cp_rogue",
              type: "CHECKPOINT",
              grade: 0,
              content: "",
              checkpoint: { checkpointScore: 4.5, practiceScore: 4.0, checkpointQuestions: [] },
            });
          }
          if (cmtMode === "cp-number-lt-clear-on-enrich") {
            const ltArea = att5.commentByAreas.find((a: any) => a.commentAreaId === "area_num_lt");
            if (ltArea) ltArea.grade = null;
            const liveLt = cmtDoc.slots[1].studentAttendance[0].commentByAreas.find(
              (a: any) => a.commentAreaId === "area_num_lt"
            );
            if (liveLt) liveLt.grade = null;
          }
          if (cmtMode === "cp-number-th-clear-on-enrich") {
            const thArea = att5.commentByAreas.find((a: any) => a.commentAreaId === "area_num_th");
            if (thArea) thArea.grade = null;
            const liveTh = cmtDoc.slots[1].studentAttendance[0].commentByAreas.find(
              (a: any) => a.commentAreaId === "area_num_th"
            );
            if (liveTh) liveTh.grade = null;
          }
          if (cmtMode === "cp-safe-score-clear-on-second-enrich" && op === "GetClassByIdSafe") {
            att5.commentByAreas[0].checkpoint = {
              checkpointScore: null,
              practiceScore: 4.0,
              checkpointQuestions: [{ result: true }],
            };
          }
        }
        res.end(JSON.stringify({ data: { classesById: view } }));
        return;
      }

      res.end(JSON.stringify({ data: {} }));
    });
  });

  await new Promise<void>((resolve) => cmtServer.listen(0, "127.0.0.1", () => resolve()));
  const cmtPort = (cmtServer.address() as any).port;
  const cmtEndpoint = `http://127.0.0.1:${cmtPort}/graphql`;

  const origSaveComments = CommentSaver.saveComments.bind(CommentSaver);
  const origEnqueue = (taskQueue as any).enqueue.bind(taskQueue);
  (taskQueue as any).enqueue = async (job: any) => job.execute();
  (CommentSaver as any).saveComments = (opt: any) =>
    origSaveComments({
      ...opt,
      preferApiWrite: true,
      graphqlEndpoint: cmtEndpoint,
      authTokenOverride: teacherToken,
      lmsClassIdOverride: cmtLmsClassId,
    });

  const resetFeedbackRows = (cpOverride?: Record<string, unknown>) => {
    sessionFeedbackRepo.upsert({
      classId: cmtClass,
      sessionId: sessB1,
      studentId: stuLocal,
      attendanceStatus: "PRESENT",
      finalText: b1Comment,
      contentHash: calculateSha256(b1Comment),
      status: "APPROVED",
    });
    const cpObj = { ...cpBase, ...(cpOverride || {}) };
    const snap = extractCheckpointCoreSnapshotHash(JSON.stringify(cpObj));
    sessionFeedbackRepo.upsert({
      classId: cmtClass,
      sessionId: sessB5,
      studentId: stuLocal,
      attendanceStatus: "PRESENT",
      finalText: cpComment,
      contentHash: calculateSha256(cpComment),
      status: "APPROVED",
      checkpointDataJson: JSON.stringify({ ...cpObj, approvedSnapshotHash: snap }),
    });
  };

  const runCmt = async (
    mode: string,
    sessionId: string,
    extraBody: Record<string, unknown> = {},
    mutateDoc?: (doc: any) => void,
    cpOverride?: Record<string, unknown>
  ) => {
    cmtMode = mode;
    cmtDoc = buildCleanCmtDoc();
    cmtSent = [];
    cmtOps = [];
    resetFeedbackRows(cpOverride);
    if (mutateDoc) mutateDoc(cmtDoc);
    const res = await saveCommentsRoutePost(
      makeLocalReq("http://127.0.0.1:3000/api/session-comments/save-lms", {
        classId: cmtClass,
        classCode: cmtClass,
        sessionId,
        studentId: stuLocal,
        ...extraBody,
      })
    );
    const json = await res.json();
    const dbRow = sessionFeedbackRepo.findOne(cmtClass, sessionId, stuLocal);
    return { status: res.status, body: json, dbStatus: dbRow?.status, sent: [...cmtSent], ops: [...cmtOps] };
  };

  try {
    // -----------------------------------------------------------------------
    // 1. K06: cp-meta-race, cp-meta-clear, cp-meta-control, meta-drop (J10)
    // -----------------------------------------------------------------------
    console.log("\n[1/5] [K06] Kiểm tra re-fetch sau UpdateSlotComment metadata (cp-meta-race, cp-meta-clear, cp-meta-control, meta-drop)...");
    {
      const raceRes = await runCmt("cp-meta-race", sessB5, {
        topic: "NỘI DUNG MỚI",
        homeworkBrief: "BÀI MỚI",
      });
      assert.ok(raceRes.ops.includes("teacher-edit-before-comment"), "K06 cp-meta-race must hit teacher edit");
      assert.equal(raceRes.sent.length, 0, "K06 cp-meta-race MUST send 0 studentComment writes");
      assert.equal(raceRes.body.success, false);
      assert.equal(raceRes.body.data?.verifiedCount || 0, 0);
      assert.equal(raceRes.dbStatus, "DRAFT");
      assert.equal(cmtDoc.slots[1].studentAttendance[0].commentByAreas[0].checkpoint.checkpointScore, 1);

      const clearRes = await runCmt("cp-meta-clear", sessB5, {
        topic: "NỘI DUNG MỚI",
        homeworkBrief: "BÀI MỚI",
      });
      assert.ok(clearRes.ops.includes("teacher-edit-before-comment"), "K06 cp-meta-clear must hit teacher clear");
      assert.equal(clearRes.sent.length, 0, "K06 cp-meta-clear MUST send 0 studentComment writes");
      assert.equal(clearRes.body.success, false);
      assert.equal(clearRes.dbStatus, "DRAFT");
      assert.equal(cmtDoc.slots[1].studentAttendance[0].commentByAreas[0].checkpoint.checkpointScore, null);

      const ctrlRes = await runCmt("cp-meta-control", sessB5, {
        topic: "NỘI DUNG MỚI",
        homeworkBrief: "BÀI MỚI",
      });
      assert.equal(ctrlRes.body.success, true, "K06 cp-meta-control must succeed");
      assert.equal(ctrlRes.sent.length, 1);
      assert.equal(ctrlRes.body.data?.verifiedCount, 1);
      assert.equal(ctrlRes.dbStatus, "VERIFIED");
      assert.equal(cmtDoc.slots[1].studentAttendance[0].commentByAreas[0].checkpoint.checkpointScore, 4.5);
      const savedRates = cmtDoc.slots[1].studentAttendance[0].commentByAreas.filter((a: any) => a.type === "RATE");
      assert.equal(savedRates.length, 9);

      // J10 non-regression: meta-drop still caught even with K06 refresh!
      const dropRes = await runCmt("meta-drop", sessB1, {
        topic: "NỘI DUNG BỊ DROP",
        homeworkBrief: "BTVN BỊ DROP",
      });
      assert.equal(dropRes.body.success, false, "J10 meta-drop must still report success=false");
      assert.equal(dropRes.body.data?.metaFailed, true);
      assert.equal(dropRes.body.data?.verifiedCount, 1, "J10 student VERIFIED must stay intact");
      assert.equal(dropRes.dbStatus, "VERIFIED");
      console.log("  -> PASS [K06].");
    }

    // -----------------------------------------------------------------------
    // 2. K07: Strict Checkpoint Enrichment Identity Guards
    // -----------------------------------------------------------------------
    console.log("\n[2/5] [K07] Kiểm tra khóa định danh làm giàu Checkpoint (8 biến thể lệch/trùng/chèn)...");
    {
      for (const k07Mode of [
        "cp-slot-mismatch",
        "cp-att-mismatch",
        "cp-id-mismatch",
        "cp-area-mismatch",
        "cp-duplicate-enrich",
        "cp-rev-duplicate",
        "cp-duplicate-area-id",
        "cp-extra-area-inject",
      ]) {
        const res = await runCmt(k07Mode, sessB5, {}, (doc) => {
          doc.slots[1].studentAttendance[0].commentByAreas[0].checkpoint.checkpointScore = 1;
        });
        assert.equal(res.sent.length, 0, `K07 ${k07Mode} MUST send 0 studentComment writes`);
        assert.equal(res.body.success, false, `K07 ${k07Mode} MUST return success=false`);
        assert.notEqual(res.dbStatus, "VERIFIED", `K07 ${k07Mode} MUST NOT mark VERIFIED`);
        assert.equal(
          cmtDoc.slots[1].studentAttendance[0].commentByAreas[0].checkpoint.checkpointScore,
          1,
          `K07 ${k07Mode} MUST preserve real live LT score = 1`
        );
      }
      console.log("  -> PASS [K07].");
    }

    // -----------------------------------------------------------------------
    // 3. K08: Missing Checkpoint Score Sources & Conflicting Duplicates + Controls
    // -----------------------------------------------------------------------
    console.log("\n[3/5] [K08] Kiểm tra thiếu trường/vùng điểm, trùng mâu thuẫn hai chiều & đối chứng hợp lệ...");
    {
      const missField = await runCmt("cp-missing-field", sessB5, {}, (doc) => {
        delete doc.slots[1].studentAttendance[0].commentByAreas[0].checkpoint.checkpointScore;
      });
      assert.equal(missField.sent.length, 0);
      assert.equal(missField.body.success, false);
      assert.equal(missField.dbStatus, "DRAFT");

      const missBoth = await runCmt("cp-missing-both", sessB5, {}, (doc) => {
        doc.slots[1].studentAttendance[0].commentByAreas[0].checkpoint = {};
      });
      assert.equal(missBoth.sent.length, 0);
      assert.equal(missBoth.body.success, false);
      assert.equal(missBoth.dbStatus, "DRAFT");

      const missRecord = await runCmt("cp-missing-record", sessB5, {}, (doc) => {
        doc.slots[1].studentAttendance[0].commentByAreas.shift();
      });
      assert.equal(missRecord.sent.length, 0);
      assert.equal(missRecord.body.success, false);
      assert.equal(missRecord.dbStatus, "DRAFT");

      for (const order of ["first", "last"] as const) {
        const dupRes = await runCmt(`cp-duplicate-${order}`, sessB5, {}, (doc) => {
          const exam = doc.slots[1].studentAttendance[0].commentByAreas[0];
          const dup = structuredClone(exam);
          dup.commentAreaId = "otherCP";
          dup.checkpoint.checkpointScore = 1;
          doc.slots[1].studentAttendance[0].commentByAreas[order === "first" ? "unshift" : "push"](dup);
        });
        assert.equal(dupRes.sent.length, 0, `K08 cp-duplicate-${order} MUST send 0 writes`);
        assert.equal(dupRes.body.success, false);
        assert.equal(dupRes.dbStatus, "DRAFT");
      }

      const dupMixedNull = await runCmt("cp-duplicate-mixed-null", sessB5, {}, (doc) => {
        const exam = doc.slots[1].studentAttendance[0].commentByAreas[0];
        const dup = structuredClone(exam);
        dup.commentAreaId = "otherCPNull";
        dup.checkpoint.checkpointScore = null;
        doc.slots[1].studentAttendance[0].commentByAreas.unshift(dup);
      });
      assert.equal(dupMixedNull.sent.length, 0, "K08 mixed null+score duplicate MUST send 0 writes");
      assert.equal(dupMixedNull.body.success, false);
      assert.equal(dupMixedNull.dbStatus, "DRAFT");

      // Control 1: #tab-3 Submission (`slotPracticeScore === null`) MUST still pass
      const subCtrl = await runCmt(
        "cp-sub-ctrl",
        sessB5,
        {},
        (doc) => {
          doc.slots[1].studentAttendance[0].commentByAreas[0].checkpoint.practiceScore = null;
        },
        { slotPracticeScore: null }
      );
      assert.equal(subCtrl.body.success, true, "K08 control: slotPracticeScore=null must pass");
      assert.equal(subCtrl.sent.length, 1);
      assert.equal(subCtrl.dbStatus, "VERIFIED");

      // Control 2: Manual teacher override (`userEditedTheory === true`) MUST still pass when slot LT is absent
      const manualCtrl = await runCmt(
        "cp-manual-ctrl",
        sessB5,
        {},
        (doc) => {
          delete doc.slots[1].studentAttendance[0].commentByAreas[0].checkpoint.checkpointScore;
        },
        { userEditedTheory: true }
      );
      assert.equal(manualCtrl.body.success, true, "K08 control: userEditedTheory=true must pass");
      assert.equal(manualCtrl.sent.length, 1);
      assert.equal(manualCtrl.dbStatus, "VERIFIED");

      // [P2 K07/K08-NUMBER-CLEAR-ON-ENRICH]: Teacher clears NUMBER LT or TH score to null between
      // GetClassWriteContext (4.5/4.0) and GetClassById (grade: null) -> MUST propagate null and abort (0 writes, DRAFT)!
      const replaceCheckpointWithNumberAreas = (doc: any) => {
        const restAreas = doc.slots[1].studentAttendance[0].commentByAreas.slice(1);
        doc.slots[1].studentAttendance[0].commentByAreas = [
          {
            commentAreaId: "area_num_lt",
            type: "NUMBER",
            title: "Điểm Lý thuyết",
            grade: 4.5,
            content: "",
          },
          {
            commentAreaId: "area_num_th",
            type: "NUMBER",
            title: "Điểm Thực hành",
            grade: 4.0,
            content: "",
          },
          ...restAreas,
        ];
      };

      const numLtClear = await runCmt(
        "cp-number-lt-clear-on-enrich",
        sessB5,
        {},
        replaceCheckpointWithNumberAreas
      );
      assert.equal(numLtClear.sent.length, 0, "P2 NUMBER LT clear-on-enrich MUST send 0 writes");
      assert.equal(numLtClear.body.success, false);
      assert.equal(numLtClear.body.data?.verifiedCount || 0, 0);
      assert.equal(numLtClear.dbStatus, "DRAFT");
      assert.equal(
        cmtDoc.slots[1].studentAttendance[0].commentByAreas.find(
          (a: any) => a.commentAreaId === "area_num_lt"
        )?.grade,
        null,
        "P2 live NUMBER LT grade must stay null (never overwritten back to 4.5)"
      );

      const numThClear = await runCmt(
        "cp-number-th-clear-on-enrich",
        sessB5,
        {},
        replaceCheckpointWithNumberAreas
      );
      assert.equal(numThClear.sent.length, 0, "P2 NUMBER TH clear-on-enrich MUST send 0 writes");
      assert.equal(numThClear.body.success, false);
      assert.equal(numThClear.dbStatus, "DRAFT");
      assert.equal(
        cmtDoc.slots[1].studentAttendance[0].commentByAreas.find(
          (a: any) => a.commentAreaId === "area_num_th"
        )?.grade,
        null,
        "P2 live NUMBER TH grade must stay null (never overwritten back to 4.0)"
      );

      // Control: Unchanged NUMBER LT=4.5 & TH=4.0 across enrich MUST still succeed
      const numCtrl = await runCmt(
        "cp-number-control",
        sessB5,
        {},
        replaceCheckpointWithNumberAreas
      );
      assert.equal(numCtrl.body.success, true, "P2 control: unchanged NUMBER LT/TH must pass");
      assert.equal(numCtrl.sent.length, 1);
      assert.equal(numCtrl.dbStatus, "VERIFIED");

      // Bonus adversarial: CHECKPOINT score cleared to null on GetClassByIdSafe 2nd pass MUST abort (0 writes, DRAFT)
      const safeClear = await runCmt("cp-safe-score-clear-on-second-enrich", sessB5);
      assert.equal(safeClear.sent.length, 0, "P2 GetClassByIdSafe clear MUST send 0 writes");
      assert.equal(safeClear.body.success, false);
      assert.equal(safeClear.dbStatus, "DRAFT");
      console.log("  -> PASS [K08 + P2 NUMBER-CLEAR-ON-ENRICH].");
    }

    // -----------------------------------------------------------------------
    // 4. K09 + Owner O4 (strict-roster) + Owner O1 (Comments, SPCK HTTP, S14 Eval)
    // -----------------------------------------------------------------------
    console.log("\n[4/5] [K09 + O4 + O1] Kiểm tra strict-roster trên Comments, SPCK HTTP (upload/clear/partial) & Session 14 Eval...");
    {
      // 4a) Comments K09 + O4
      const cpInactEnrich = await runCmt("cp-inactive-enrich", sessB5);
      assert.equal(cpInactEnrich.sent.length, 0, "K09 cp-inactive-enrich MUST send 0 writes");
      assert.equal(cpInactEnrich.body.success, false);
      assert.notEqual(cpInactEnrich.dbStatus, "VERIFIED");
      assert.match(String(cpInactEnrich.body.error || ""), /Active Guard/i);

      const liveConflict = await runCmt("live-conflict", sessB1, {}, (doc) => {
        doc.students.push({ activeInClass: false, student: structuredClone(doc.students[0].student) });
      });
      assert.equal(liveConflict.sent.length, 0, "K09 live-conflict MUST send 0 writes");
      assert.equal(liveConflict.body.success, false);
      assert.notEqual(liveConflict.dbStatus, "VERIFIED");

      const liveMissing = await runCmt("live-missing", sessB1, {}, (doc) => {
        doc.students = [];
      });
      assert.equal(liveMissing.sent.length, 0, "O4 live-missing MUST send 0 writes");
      assert.equal(liveMissing.body.success, false);
      assert.notEqual(liveMissing.dbStatus, "VERIFIED");

      const liveDupActive = await runCmt("live-dup-active", sessB1, {}, (doc) => {
        doc.students.push({ activeInClass: true, student: structuredClone(doc.students[0].student) });
      });
      assert.equal(liveDupActive.sent.length, 0, "O4 duplicate active roster MUST send 0 writes");
      assert.equal(liveDupActive.body.success, false);
      assert.notEqual(liveDupActive.dbStatus, "VERIFIED");
    }

    // 4b) SPCK HTTP (`POST /api/spck/upload-lms`) & Session 14 Eval (`uploadSession14EvalViaApi`)
    {
      const stu1Lms = "6b3938000000000000000101";
      const stu2Lms = "6b3938000000000000000102";
      const stu3Lms = "6b3938000000000000000103";
      const slot14Id = "6b3938000000000000000014";

      const worksDb: any[] = [];
      let createCalls = 0;
      let updateCalls = 0;
      let deleteCalls = 0;
      let s14SlotCommentCalls = 0;
      let liveRoster: any[] = [];
      let liveAtt14: any[] = [];

      const spckServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        req.on("end", () => {
          if (req.url === "/api/v1/resources") {
            res.writeHead(201, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ link: "https://cdn.mindx.test/thumb_3938.png" }));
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
                    id: spckLmsClassId,
                    name: spckClass,
                    status: "RUNNING",
                    centre: { id: "ctr_spck_38" },
                    course: { id: "crs_c4k", name: "C4K" },
                    students: liveRoster,
                    slots: [
                      { _id: "6b3938000000000000000013", index: 12, studentAttendance: [] },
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
            createCalls++;
            const p = vars.payload || {};
            const w = {
              id: `sw_3938_${createCalls}`,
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
            const target = worksDb.find((w) => w.id === vars.payload?.id);
            if (target) {
              target.version = (target.version || 1) + 1;
              target.latestData = vars.payload.payload.latestData;
            }
            res.end(JSON.stringify({ data: { studentWorks: { update: target } } }));
            return;
          }
          if (op === "DeleteStudentWork") {
            deleteCalls++;
            const target = worksDb.find((w) => w.id === vars.id || w.id === vars.payload?.id);
            if (target) target.isDeleted = "true";
            res.end(
              JSON.stringify({
                data: { studentWorks: { del: { id: target ? target.id : "", isDeleted: "true" } } },
              })
            );
            return;
          }
          if (op === "UpdateSlotComment") {
            s14SlotCommentCalls++;
            res.end(JSON.stringify({ data: { classes: { updateSlotComment: { id: spckLmsClassId } } } }));
            return;
          }
          res.end(JSON.stringify({ data: {} }));
        });
      });

      await new Promise<void>((resolve) => spckServer.listen(0, "127.0.0.1", () => resolve()));
      const spckPort = (spckServer.address() as any).port;

      setLmsBootstrapHandlerForTest(async () => ({
        role: "TEACHER",
        username: "teacher.v3938@mindx.net.vn",
        email: "teacher.v3938@mindx.net.vn",
        userId: "uid_v3938_teacher",
        firebaseApiKey: "AIzaDummyV3938",
        idToken: teacherToken,
        refreshToken: "refresh_v3938",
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

      try {
        const stu1Synced = ClassSyncer.buildStudentsFromGetClassById(
          { students: [{ activeInClass: true, student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } }] },
          spckClass
        )[0];
        const stu3Synced = ClassSyncer.buildStudentsFromGetClassById(
          { students: [{ activeInClass: true, student: { id: stu3Lms, fullName: "Trần Bảo Anh" } }] },
          spckClass
        )[0];
        studentRepo.upsert(stu1Synced);
        studentRepo.upsert(stu3Synced);
        const sid1 = stu1Synced.studentId;
        const sid3 = stu3Synced.studentId;

        const seedApprovedSpck = (sid: string, dir: string, thumb: string, title: string) => {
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

        const makeWork = (lmsSid: string, title: string) => ({
          id: `sw_init_${lmsSid}`,
          status: "pending",
          studentId: lmsSid,
          classSessionId: slot14Id,
          classSessionNumber: 14,
          classId: spckLmsClassId,
          version: 1,
          displayOrder: 0,
          isDeleted: "false",
          latestData: {
            title,
            description: "Old",
            thumbnailUrl: "https://cdn.mindx.test/old.png",
            imageUrls: [],
            attachmentUrls: [],
            videoUrls: [],
            relatedUrls: [],
          },
        });

        // 4b-i) http-stable upload -> success: true
        worksDb.length = 0;
        createCalls = updateCalls = deleteCalls = 0;
        worksDb.push(makeWork(stu1Lms, "Old 101"));
        liveRoster = [{ activeInClass: true, student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } }];
        liveAtt14 = [{ _id: "att_101", status: "ATTENDED", student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } }];
        seedApprovedSpck(sid1, tmpSpckDir1, thumb1, "Stable 101");
        const stableRes = await uploadLmsRoutePost(
          makeLocalReq("http://127.0.0.1:3000/api/spck/upload-lms", {
            classId: spckClass,
            sessionNumber: 14,
            studentIds: [sid1],
            action: "upload",
          })
        );
        const stableJson = await stableRes.json();
        assert.equal(stableJson.success, true, "http-stable upload must return success=true");
        assert.equal(stableJson.uploadResult?.results?.[0]?.status, "VERIFIED");
        assert.equal(updateCalls, 1);

        // 4b-ii) http-gone, http-inactive, http-conflict:
        //        upload MUST be blocked (0 writes, status=FAILED, top-level success=false + error),
        //        while explicit clear (O1) MUST delete ONLY 101's work and NEVER touch 102!
        for (const spckMode of ["http-gone", "http-inactive", "http-conflict"] as const) {
          worksDb.length = 0;
          createCalls = updateCalls = deleteCalls = 0;
          worksDb.push(makeWork(stu1Lms, "Own work 101"));
          worksDb.push(makeWork(stu2Lms, "Own work 102"));
          seedApprovedSpck(sid1, tmpSpckDir1, thumb1, `Title ${spckMode}`);
          liveAtt14 = [{ _id: "att_101", status: "ATTENDED", student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } }];
          if (spckMode === "http-gone") {
            liveRoster = [{ activeInClass: true, student: { id: stu2Lms, fullName: "Nguyễn Minh Khôi" } }];
          } else if (spckMode === "http-inactive") {
            liveRoster = [{ activeInClass: false, student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } }];
          } else {
            liveRoster = [
              { activeInClass: true, student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } },
              { activeInClass: false, student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } },
            ];
          }

          const upRes = await uploadLmsRoutePost(
            makeLocalReq("http://127.0.0.1:3000/api/spck/upload-lms", {
              classId: spckClass,
              sessionNumber: 14,
              studentIds: [sid1],
              action: "upload",
            })
          );
          const upJson = await upRes.json();
          assert.equal(upJson.success, false, `O1+O4+K09 ${spckMode} upload MUST return success=false`);
          assert.match(String(upJson.error || ""), /Active Guard/i);
          assert.equal(upJson.uploadResult?.results?.[0]?.status, "FAILED");
          assert.equal(createCalls + updateCalls + deleteCalls, 0, `${spckMode} upload must perform 0 writes`);
          assert.equal(worksDb.find((w) => w.studentId === stu2Lms)?.latestData.title, "Own work 102");

          // Explicit clear for bound 101 (Owner O1): MUST succeed and delete ONLY 101's work!
          const clrRes = await uploadLmsRoutePost(
            makeLocalReq("http://127.0.0.1:3000/api/spck/upload-lms", {
              classId: spckClass,
              sessionNumber: 14,
              studentIds: [sid1],
              action: "clear",
            })
          );
          const clrJson = await clrRes.json();
          assert.equal(clrJson.success, true, `O1 ${spckMode}-clear MUST succeed for bound 101`);
          assert.equal(clrJson.clearResult?.deletedCount, 1);
          assert.equal(deleteCalls, 1);
          assert.equal(worksDb.find((w) => w.studentId === stu1Lms)?.isDeleted, "true");
          assert.equal(worksDb.find((w) => w.studentId === stu2Lms)?.isDeleted, "false", "102 work MUST stay untouched");
        }

        // 4b-iii) Partial batch upload: [sid3 (active), sid1 (inactive)] -> success=false, verifiedCount=1, failedCount=1
        worksDb.length = 0;
        createCalls = updateCalls = deleteCalls = 0;
        liveRoster = [
          { activeInClass: false, student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } },
          { activeInClass: true, student: { id: stu3Lms, fullName: "Trần Bảo Anh" } },
        ];
        liveAtt14 = [
          { _id: "att_101", status: "ATTENDED", student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } },
          { _id: "att_103", status: "ATTENDED", student: { id: stu3Lms, fullName: "Trần Bảo Anh" } },
        ];
        seedApprovedSpck(sid1, tmpSpckDir1, thumb1, "Inactive 101");
        seedApprovedSpck(sid3, tmpSpckDir2, thumb2, "Active 103");
        const partialRes = await uploadLmsRoutePost(
          makeLocalReq("http://127.0.0.1:3000/api/spck/upload-lms", {
            classId: spckClass,
            sessionNumber: 14,
            studentIds: [sid3, sid1],
            action: "upload",
          })
        );
        const partialJson = await partialRes.json();
        assert.equal(partialJson.success, false, "O1 partial batch with 1 FAILED must return success=false");
        assert.ok(String(partialJson.error || "").length > 0);
        assert.equal(partialJson.uploadResult?.verifiedCount, 1);
        assert.equal(partialJson.uploadResult?.failedCount, 1);
        assert.equal(createCalls, 1, "Only active student 103 should be created");

        // 4c) Session 14 Eval strict-roster (s14-live-missing & s14-live-conflict)
        const demoObj = {
          algorithm: 1.5,
          creativity: 0.9,
          communication: 0.45,
          problemSolving: 0.45,
          computerSkills: 0.9,
        };
        const seedS14Eval = () => {
          session14EvalRepo.saveDraft({
            classId: spckClass,
            studentId: sid1,
            competencyScores: compScores9 as any,
            demoScores: demoObj,
            learnedFromMindx:
              "- **Điểm Demo:** 4.2 điểm\n- **Điểm Năng lực:** 4.00 điểm\nCon học tốt kiến thức cốt lõi.",
            suggestionsFromMindx: "Con tiếp tục thực hành thêm.",
            futureDirection: "Phù hợp học lên khóa tiếp theo.",
          });
          const ap = session14EvalRepo.approveDraft(spckClass, sid1);
          assert.equal(ap.success, true, `approveDraft failed: ${(ap as any).error}`);
        };

        for (const evalMode of ["s14-live-missing", "s14-live-conflict"] as const) {
          seedS14Eval();
          s14SlotCommentCalls = 0;
          liveAtt14 = [
            { _id: "att_101", status: "ATTENDED", student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" }, commentByAreas: [] },
          ];
          liveRoster =
            evalMode === "s14-live-missing"
              ? [{ activeInClass: true, student: { id: stu2Lms, fullName: "Nguyễn Minh Khôi" } }]
              : [
                  { activeInClass: true, student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } },
                  { activeInClass: false, student: { id: stu1Lms, fullName: "Nguyễn Minh Khôi" } },
                ];
          const s14Res = await uploadSession14EvalViaApi({
            classId: spckClass,
            studentIds: [sid1],
            uploadClassSummary: false,
            lmsClassIdOverride: spckLmsClassId,
          });
          assert.equal(s14SlotCommentCalls, 0, `${evalMode} MUST perform 0 UpdateSlotComment writes`);
          assert.equal(s14Res.verifiedCount, 0);
          assert.equal(s14Res.failedCount, 1);
          assert.match(String(s14Res.results[0]?.errorMessage || ""), /Active Guard/i);
        }
      } finally {
        setLmsHttpTransportForTest(null);
        setLmsBootstrapHandlerForTest(null);
        await new Promise<void>((resolve) => spckServer.close(() => resolve()));
      }
      console.log("  -> PASS [K09 + O4 + O1].");
    }

    // -----------------------------------------------------------------------
    // 5. K10: Mandatory expectedVersion (default 0) on save_class_summary & reset_class_summary
    // -----------------------------------------------------------------------
    console.log("\n[5/5] [K10] Kiểm tra chặn unversioned-save, unversioned-reset, tạo mới với 0 & stale 409...");
    {
      const callS14 = async (cls: string, payload: Record<string, unknown>) => {
        const res = await session14EvalRoutePost(
          makeLocalReq("http://127.0.0.1:3000/api/spck/session14-eval", {
            classId: cls,
            ...payload,
          })
        );
        return { status: res.status, json: (await res.json()) as any };
      };

      // 5a) Brand-new class A: create with explicit expectedVersion: 0 -> HTTP 200, v1
      const clsA = "VT-C4K-K10A";
      studentRepo.upsert({ classId: clsA, studentId: "ST01", fullName: "Nguyễn An", isActive: 1 });
      const createZero = await callS14(clsA, {
        action: "save_class_summary",
        bodyText: "Bản tạo mới v1",
        summaryHtml: "<p>Bản tạo mới v1</p>",
        expectedVersion: 0,
      });
      assert.equal(createZero.status, 200);
      assert.equal(createZero.json.classSummary.draftVersion, 1);

      // Update v1 -> v2
      const updV2 = await callS14(clsA, {
        action: "save_class_summary",
        bodyText: "Bản giáo viên sửa mới v2",
        summaryHtml: "<p>Bản giáo viên sửa mới v2</p>",
        expectedVersion: 1,
      });
      assert.equal(updV2.status, 200);
      assert.equal(updV2.json.classSummary.draftVersion, 2);

      // unversioned-save on existing v2 -> HTTP 409, 0 overwrites!
      const unvSave = await callS14(clsA, {
        action: "save_class_summary",
        bodyText: "Bản không có version phải bị chặn",
        summaryHtml: "<p>Bản không có version phải bị chặn</p>",
      });
      assert.equal(unvSave.status, 409, "K10 unversioned-save on existing row MUST return HTTP 409");
      assert.equal(unvSave.json.success, false);
      assert.equal(unvSave.json.conflict, true);
      assert.equal(unvSave.json.currentVersion, 2);
      assert.equal(session14ClassSummaryRepo.findOne(clsA)?.bodyText, "Bản giáo viên sửa mới v2");
      assert.equal(session14ClassSummaryRepo.findOne(clsA)?.draftVersion, 2);

      // unversioned-reset on existing v2 -> HTTP 409, 0 overwrites!
      const unvReset = await callS14(clsA, {
        action: "reset_class_summary",
      });
      assert.equal(unvReset.status, 409, "K10 unversioned-reset on existing row MUST return HTTP 409");
      assert.equal(unvReset.json.success, false);
      assert.equal(unvReset.json.conflict, true);
      assert.equal(unvReset.json.currentVersion, 2);
      assert.equal(session14ClassSummaryRepo.findOne(clsA)?.bodyText, "Bản giáo viên sửa mới v2");
      assert.equal(session14ClassSummaryRepo.findOne(clsA)?.draftVersion, 2);

      // Stale explicit version v1 -> HTTP 409
      const staleSave = await callS14(clsA, {
        action: "save_class_summary",
        bodyText: "Bản cũ v1",
        expectedVersion: 1,
      });
      assert.equal(staleSave.status, 409);

      // Matching version v2 -> HTTP 200, v3
      const okReset = await callS14(clsA, {
        action: "reset_class_summary",
        expectedVersion: 2,
      });
      assert.equal(okReset.status, 200);
      assert.equal(okReset.json.classSummary.draftVersion, 3);

      // 5b) Brand-new class B without row: omitted expectedVersion defaults to 0 -> creates v1 cleanly,
      //     and a second omitted call immediately hits HTTP 409!
      const clsB = "VT-C4K-K10B";
      studentRepo.upsert({ classId: clsB, studentId: "ST01", fullName: "Trần Bình", isActive: 1 });
      const firstNew = await callS14(clsB, {
        action: "save_class_summary",
        bodyText: "Tạo mới không truyền version khi chưa có dòng",
        summaryHtml: "<p>Tạo mới không truyền version khi chưa có dòng</p>",
      });
      assert.equal(firstNew.status, 200);
      assert.equal(firstNew.json.classSummary.draftVersion, 1);

      const secondUnversioned = await callS14(clsB, {
        action: "save_class_summary",
        bodyText: "Ghi đè lần 2 không version phải bị chặn 409",
      });
      assert.equal(secondUnversioned.status, 409);
      assert.equal(session14ClassSummaryRepo.findOne(clsB)?.draftVersion, 1);

      // 5c) Verify useSpckWorkflow.ts always sends expectedVersion on both save_class_summary & reset_class_summary
      const wfSrc = fs.readFileSync(
        path.resolve(process.cwd(), "src/components/final-project/useSpckWorkflow.ts"),
        "utf8"
      );
      assert.match(
        wfSrc,
        /action:\s*"save_class_summary"[\s\S]{0,220}expectedVersion:\s*knownVersion/,
        "useSpckWorkflow.ts must unconditionally send expectedVersion on save_class_summary"
      );
      assert.match(
        wfSrc,
        /action:\s*"reset_class_summary"[\s\S]{0,160}expectedVersion:\s*knownVersion/,
        "useSpckWorkflow.ts must unconditionally send expectedVersion on reset_class_summary"
      );
      console.log("  -> PASS [K10].");
    }

    console.log("\nALL [v3.9.38] K06, K07, K08, K09+O4+O1, K10 TESTS PASSED!");
  } finally {
    (CommentSaver as any).saveComments = origSaveComments;
    (taskQueue as any).enqueue = origEnqueue;
    await new Promise<void>((resolve) => cmtServer.close(() => resolve()));
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
