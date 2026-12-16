/**
 * MINDX AUTOMATION BOT - AUDIT v3.9.37 REGRESSION SUITE FOR LMS CORE & SESSION COMMENTS
 * Covers:
 * - SQLite Priority 0 primitives (Session14SummaryVersionConflictError CAS, spck_session_submissions.driveUploadMetaJson, students.lmsStudentId)
 * - J01: ClassSyncer immutable lmsStudentId binding & identity guard (upload + clear + HTTP route)
 * - J07: Checkpoint live LT/TH score drift guard before UpdateSlotComment (0 writes, demote to DRAFT)
 * - J08: Session comments slotId/studentAttendanceId identity & uniqueness (pre-write + Read-after-Write)
 * - J09 (comments): LMS live activeInClass=false fail-closed before UpdateSlotComment
 * - J10: Slot summary/homework Read-after-Write verification & metaFailed surfacing without rolling back verified students
 * - J13: Session 14 Eval & Checkpoint strict uniqueness + type checks (extra-score, extra-demo, wrong-rate-type, duplicate-att, duplicate-rate, cp-duplicate)
 * - J15: POST /api/spck/upload-lms action=clear honest success=false on aborted/FAILED clearResult
 * - J16 (comments): Explicit FAILED results for unknown/unactionable targeted studentId/studentIds (preserving valid targets & whole-session 0-pending control)
 * - Owner N1 preservation: DRAFT class summary upload with uploadClassSummary=true & omitted classSummaryHtml remains supported
 *
 * 100% isolated in `os.tmpdir()` (zero mutations to live `data/mindx_bot.db` or repo files).
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const ROOT = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3937-lms-comments-"));
const tempConfigDir = path.join(tempRoot, "config");
const tempSpckDir1 = path.join(tempRoot, "spck_stu1");
const tempSpckDir2 = path.join(tempRoot, "spck_stu2");
const tempRoleDir = path.join(tempRoot, "role-state");
const tempTokenDir = path.join(tempRoot, "tokens");

for (const d of [tempConfigDir, tempSpckDir1, tempSpckDir2, tempRoleDir, tempTokenDir]) {
  fs.mkdirSync(d, { recursive: true });
}

const defaultThumbSrc = path.join(ROOT, "data", "config", "default-spck-thumbnail.png");
const tempThumb1 = path.join(tempSpckDir1, "thumb1.png");
const tempThumb2 = path.join(tempSpckDir2, "thumb2.png");
fs.copyFileSync(defaultThumbSrc, path.join(tempConfigDir, "default-spck-thumbnail.png"));
fs.copyFileSync(defaultThumbSrc, tempThumb1);
fs.copyFileSync(defaultThumbSrc, tempThumb2);
for (const cfg of ["courses_syllabus.json", "quick_tags.json"]) {
  const srcCfg = path.join(ROOT, "data", "config", cfg);
  if (fs.existsSync(srcCfg)) {
    fs.copyFileSync(srcCfg, path.join(tempConfigDir, cfg));
  }
}

process.env.MINDX_DB_PATH = path.join(tempRoot, "mindx_v3937_lms_comments.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = tempRoleDir;
process.env.MINDX_LMS_TOKEN_DIR = tempTokenDir;
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = tempRoot;
process.env.MINDX_ALLOW_TEST_HOSTS = "1";
process.env.LMS_USERNAME = "teacher_v3937@mindx.edu.vn";
process.env.GEMINI_API_KEY = "AIzaDummyTestKeyV3937_NeverLive";
process.env.MINDX_LMS_API_WRITE = "true";
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";

function makeJwt(email: string, uid: string): string {
  const hdr = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      email,
      user_id: uid,
      sub: uid,
      exp: Math.floor(Date.now() / 1000) + 7200,
    })
  ).toString("base64url");
  return `${hdr}.${payload}.${crypto.randomBytes(6).toString("base64url")}`;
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
  body?: string | Buffer;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: params.port,
        path: params.pathName,
        method: params.method,
        headers: params.headers,
        timeout: 15000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 500,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        );
      }
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("Mock local server timeout")));
    if (params.body !== undefined) req.write(params.body);
    req.end();
  });
}

async function main() {
  const teacherToken = makeJwt("teacher_v3937@mindx.edu.vn", "uid_v3937");
  fs.writeFileSync(
    path.join(tempTokenDir, "lms_token_teacher.json"),
    JSON.stringify({
      role: "TEACHER",
      username: "teacher_v3937@mindx.edu.vn",
      email: "teacher_v3937@mindx.edu.vn",
      userId: "uid_v3937",
      firebaseApiKey: "AIzaDummyV3937",
      idToken: teacherToken,
      refreshToken: "refresh_v3937",
      expiresAtMs: Date.now() + 3600_000,
      updatedAt: new Date().toISOString(),
    }),
    "utf8"
  );

  const {
    Session14SummaryVersionConflictError,
    calculateSha256,
    classSessionRepo,
    closeDb,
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
    clearSessionSpckViaApi,
    uploadSession14EvalViaApi,
    uploadSessionCommentsViaApi,
    upsertClassSpckViaApi,
  } = await import("../src/lib/lms/lms-write-client");
  const { ClassSyncer } = await import("../src/lib/playwright/sync-class");
  const { CommentSaver } = await import("../src/lib/playwright/save-comments");
  const { taskQueue } = await import("../src/lib/queue/task-queue");
  const { POST: uploadLmsRoutePost } = await import("../src/app/api/spck/upload-lms/route");
  const { POST: saveCommentsRoutePost } = await import(
    "../src/app/api/session-comments/save-lms/route"
  );
  const {
    COMPETENCY_AREA_SPECS,
    calculateCompetencyAverageForClassPure,
  } = await import("../src/lib/checkpoint/competency-specs");

  const db = getDb();

  // =========================================================================
  // 1. SQLite Priority 0 Primitives (J11 CAS, J02-J04 driveUploadMetaJson, J01 lmsStudentId)
  // =========================================================================
  console.log("1. [SQLite P0] Kiểm tra schema, Session14SummaryVersionConflictError, driveUploadMetaJson & lmsStudentId...");
  {
    const stuCols = db.prepare(`PRAGMA table_info(students)`).all() as Array<{ name: string }>;
    assert.ok(stuCols.some((c) => c.name === "lmsStudentId"), "students.lmsStudentId column missing");

    const spckSessCols = db
      .prepare(`PRAGMA table_info(spck_session_submissions)`)
      .all() as Array<{ name: string }>;
    assert.ok(
      spckSessCols.some((c) => c.name === "driveUploadMetaJson"),
      "spck_session_submissions.driveUploadMetaJson column missing"
    );

    // J11 CAS on session14ClassSummaryRepo
    const sumCls = "VT-C4K-CAS37";
    assert.throws(
      () =>
        session14ClassSummaryRepo.saveTeacherDraft({
          classId: sumCls,
          title: "Tổng kết",
          bodyText: "Missing row conflict",
          summaryHtml: "<p>Missing</p>",
          expectedVersion: 1,
        }),
      (err: any) =>
        err instanceof Session14SummaryVersionConflictError &&
        err.latestRecord === null &&
        err.expectedVersion === 1 &&
        err.actualVersion === 0
    );
    assert.equal(session14ClassSummaryRepo.findOne(sumCls), undefined, "0 DB writes on missing-row conflict");

    const v1 = session14ClassSummaryRepo.saveTeacherDraft({
      classId: sumCls,
      title: "Tổng kết",
      bodyText: "Bản 1",
      summaryHtml: "<p>Bản 1</p>",
      expectedVersion: 0,
    });
    assert.equal(v1.draftVersion, 1);

    const v2 = session14ClassSummaryRepo.saveTeacherDraft({
      classId: sumCls,
      title: "Tổng kết",
      bodyText: "Bản 2",
      summaryHtml: "<p>Bản 2</p>",
      expectedVersion: 1,
    });
    assert.equal(v2.draftVersion, 2);

    assert.throws(
      () =>
        session14ClassSummaryRepo.saveTeacherDraft({
          classId: sumCls,
          title: "Tổng kết",
          bodyText: "Bản cũ ghi đè",
          summaryHtml: "<p>Bản cũ ghi đè</p>",
          expectedVersion: 1,
        }),
      (err: any) =>
        err instanceof Session14SummaryVersionConflictError &&
        err.expectedVersion === 1 &&
        err.actualVersion === 2 &&
        err.latestRecord?.bodyText === "Bản 2"
    );
    assert.equal(session14ClassSummaryRepo.findOne(sumCls)?.bodyText, "Bản 2");

    assert.throws(
      () =>
        session14ClassSummaryRepo.saveAutoGenerated({
          classId: sumCls,
          title: "Tổng kết",
          bodyText: "Reset cũ",
          summaryHtml: "<p>Reset cũ</p>",
          forceOverwriteEdited: true,
          expectedVersion: 1,
        }),
      (err: any) =>
        err instanceof Session14SummaryVersionConflictError &&
        err.expectedVersion === 1 &&
        err.actualVersion === 2
    );
    assert.equal(session14ClassSummaryRepo.findOne(sumCls)?.draftVersion, 2);

    const v3Reset = session14ClassSummaryRepo.saveAutoGenerated({
      classId: sumCls,
      title: "Tổng kết",
      bodyText: "Reset mới",
      summaryHtml: "<p>Reset mới</p>",
      forceOverwriteEdited: true,
      expectedVersion: 2,
    });
    assert.equal(v3Reset.draftVersion, 3);
    assert.equal(v3Reset.isEditedByTeacher, 0);

    // J02/J03/J04 driveUploadMetaJson isolation & preservation
    const metaCls = "VT-C4K-META37";
    const metaStu = "STU_META_01";
    studentRepo.upsert({ classId: metaCls, studentId: metaStu, fullName: "Nguyễn An", isActive: 1 });
    const meta12 = JSON.stringify({ sessionNumber: 12, parentDriveFolderId: "P1", uploadedFileIds: ["f12"] });
    const meta14 = JSON.stringify({ sessionNumber: 14, parentDriveFolderId: "P1", uploadedFileIds: ["f14"] });
    const r12 = spckSessionRepo.updateDriveUploadMeta(metaCls, metaStu, 12, meta12);
    const r14 = spckSessionRepo.updateDriveUploadMeta(metaCls, metaStu, 14, meta14);
    assert.equal(r12.driveUploadMetaJson, meta12);
    assert.equal(r14.driveUploadMetaJson, meta14);
    const savedDraft14 = spckSessionRepo.saveSessionDraft({
      classId: metaCls,
      studentId: metaStu,
      sessionNumber: 14,
      teacherComment: "Nhận xét giữ nguyên meta",
    });
    assert.equal(savedDraft14.success, true);
    assert.equal(
      savedDraft14.record.driveUploadMetaJson,
      meta14,
      "saveSessionDraft with undefined driveUploadMetaJson must preserve existing metadata"
    );

    // J01 studentRepo.upsert immutable lmsStudentId binding
    const idCls = "VT-C4K-ID37";
    studentRepo.upsert({
      classId: idCls,
      studentId: "STU_VT-C4K-ID37_NGUYEN_AN",
      fullName: "Nguyễn An",
      isActive: 1,
      lmsStudentId: "6b3937000000000000000001",
    });
    // Upsert with empty lmsStudentId must preserve existing non-empty binding
    studentRepo.upsert({
      classId: idCls,
      studentId: "STU_VT-C4K-ID37_NGUYEN_AN",
      fullName: "Nguyễn An",
      isActive: 1,
      lmsStudentId: "",
    });
    assert.equal(
      studentRepo.findOne("STU_VT-C4K-ID37_NGUYEN_AN", idCls)?.lmsStudentId,
      "6b3937000000000000000001"
    );
    // Upsert attempting to rebind to a different LMS ID must throw
    assert.throws(() =>
      studentRepo.upsert({
        classId: idCls,
        studentId: "STU_VT-C4K-ID37_NGUYEN_AN",
        fullName: "Nguyễn An",
        isActive: 1,
        lmsStudentId: "6b3937000000000000000002",
      })
    );
  }
  console.log("  -> PASS SQLite P0.");

  // =========================================================================
  // 2. Setup Shared Mock LMS Server for J01, J15, J13 (S14 Eval), Owner N1
  // =========================================================================
  const spckClass = "VT-C4K-V3937";
  const lmsClassId = "6b3937000000000000000001";
  const slot13Id = "6b3937000000000000000013";
  const slot14Id = "6b3937000000000000000014";
  const stu1LmsId = "6b3937000000000000000101";
  const stu2LmsId = "6b3937000000000000000102";

  db.prepare(
    `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, 13, '2026-12-08')`
  ).run(`${spckClass}_SESS_13`, spckClass, spckClass);
  db.prepare(
    `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, 14, '2026-12-15')`
  ).run(`${spckClass}_SESS_14`, spckClass, spckClass);

  fs.writeFileSync(
    path.join(tempConfigDir, "lms_class_ids.json"),
    JSON.stringify({ [spckClass]: lmsClassId, "VT-JSA37": "6b3937000000000000000002" }, null, 2)
  );

  let workSeq = 1;
  let createCalls = 0;
  let updateCalls = 0;
  let deleteCalls = 0;
  const worksDb: any[] = [];
  let liveRosterEntries: any[] = [];
  let liveSlot14Summary = "<p>Tổng kết cũ</p>";
  let liveSlot14Atts: any[] = [];
  let liveLetter: any = null;
  let s14MutationMode = "normal";

  const demoDetails = [
    { id: "demo_algo", title: "Tư duy máy tính, tư duy thuật toán", maxScore: 1.5 },
    { id: "demo_crea", title: "Tư duy sáng tạo", maxScore: 1.0 },
    { id: "demo_comm", title: "Kỹ năng giao tiếp & cộng tác", maxScore: 0.5 },
    { id: "demo_prob", title: "Kỹ năng giải quyết vấn đề", maxScore: 1.0 },
    { id: "demo_comp", title: "Kỹ năng sử dụng máy tính", maxScore: 1.0 },
  ];

  const makeWork = (studentId: string, title: string) => ({
    id: `6b393700000000000000aa${String(workSeq++).padStart(2, "0")}`,
    status: "SUBMITTED",
    studentId,
    classSessionId: slot14Id,
    classSessionNumber: 14,
    classId: lmsClassId,
    version: 1,
    displayOrder: 0,
    isDeleted: "false",
    latestData: {
      title,
      thumbnail: "",
      videoUrls: [],
      imageUrl: [],
      attachmentUrls: [],
      comment: "init",
      rejectReason: "",
      relatedUrls: [],
    },
  });

  const spckServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      if (req.url === "/api/v1/resources") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            url: "https://resources.mindx.edu.vn/uploads/images/thumb.png",
          })
        );
        return;
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const op = String(parsed.operationName || "");
      const vars = parsed.variables || {};
      const sendJson = (data: any) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data }));
      };

      if (op === "GetClassWriteContext") {
        sendJson({
          classesById: {
            id: lmsClassId,
            name: spckClass,
            course: { id: "course_jsa", name: "JSA" },
            centre: { id: "centre_vt" },
            courseProcessId: "cp_v3937",
            courseProcess: {
              id: "cp_v3937",
              finalSession: {
                finalEvaluations: [
                  {
                    id: "eval_final_14",
                    title: "Đánh giá cuối khóa",
                    commentAreas: COMPETENCY_AREA_SPECS.map((spec) => ({
                      id: spec.commentAreaId,
                      name: spec.labelVi,
                      type: "RATE",
                    })),
                  },
                ],
                demo: {
                  id: "demo_proc_37",
                  details: demoDetails,
                },
              },
            },
            students: liveRosterEntries,
            slots: [
              { _id: slot13Id, index: 12, summary: "", homework: "", studentAttendance: [] },
              {
                _id: slot14Id,
                index: 13,
                summary: liveSlot14Summary,
                homework: "",
                studentAttendance: liveSlot14Atts,
              },
            ],
          },
        });
        return;
      }

      if (op === "FindAllStudentWorks") {
        const filterClassId = vars.classId || vars.filter?.classId;
        const filterStuId = vars.studentId || vars.filter?.studentId;
        const filterSlotId = vars.classSessionId || vars.filter?.classSessionId;
        const matched = worksDb.filter((w) => {
          if (filterClassId && w.classId !== filterClassId) return false;
          if (filterStuId && w.studentId !== filterStuId) return false;
          if (filterSlotId && w.classSessionId !== filterSlotId) return false;
          return true;
        });
        sendJson({ findAllStudentWorks: { data: matched, total: matched.length } });
        return;
      }

      if (op === "CreateStudentWork") {
        createCalls++;
        const payload = vars.payload || {};
        const created = {
          id: `6b393700000000000000cc${String(workSeq++).padStart(2, "0")}`,
          status: "SUBMITTED",
          studentId: payload.studentId,
          classSessionId: payload.classSessionId,
          classSessionNumber: payload.classSessionNumber ?? 14,
          classId: payload.classId,
          version: 1,
          displayOrder: 0,
          isDeleted: "false",
          latestData: JSON.parse(JSON.stringify(payload.latestData || payload.data || {})),
        };
        worksDb.push(created);
        sendJson({ studentWorks: { create: JSON.parse(JSON.stringify(created)) } });
        return;
      }

      if (op === "UpdateStudentWork") {
        updateCalls++;
        const outer = vars.payload || {};
        const inner = outer.payload || {};
        const target = worksDb.find((w) => w.id === outer.id);
        if (target) {
          target.version++;
          target.latestData = JSON.parse(JSON.stringify(inner.latestData || {}));
        }
        sendJson({ studentWorks: { update: target ? JSON.parse(JSON.stringify(target)) : null } });
        return;
      }

      if (op === "DeleteStudentWork") {
        deleteCalls++;
        const wid = String(vars.payload?.id || vars.id || "");
        const target = worksDb.find((w) => w.id === wid);
        if (target) target.isDeleted = "true";
        sendJson({
          studentWorks: { del: { id: target ? target.id : "", isDeleted: "true" } },
        });
        return;
      }

      if (op === "UpdateSlotComment") {
        const payload = vars.payload || {};
        if (payload.summary && !payload.studentComment) {
          liveSlot14Summary = payload.summary;
        }
        if (payload.studentComment) {
          const sc = payload.studentComment;
          const att = liveSlot14Atts.find((a) => a.student.id === sc.studentId);
          if (att) {
            att.comment = sc.content;
            const areas: any[] = structuredClone(sc.byAreas || []);
            if (s14MutationMode === "extra-score") {
              areas[0].demoQuestions.push({ ...areas[0].demoQuestions[0], score: 0 });
            } else if (s14MutationMode === "extra-demo") {
              areas.push({ ...structuredClone(areas[0]), grade: 0 });
            } else if (s14MutationMode === "wrong-rate-type") {
              areas
                .filter((a) => a.type === "RATE")
                .forEach((a) => {
                  a.type = "CONTENT";
                });
            } else if (s14MutationMode === "duplicate-rate") {
              const firstRate = areas.find((a) => a.type === "RATE");
              if (firstRate) areas.push({ ...structuredClone(firstRate), grade: 1 });
            } else if (s14MutationMode === "grade-rounding") {
              areas[0].grade = Number(areas[0].grade) - 0.01;
            }
            att.commentByAreas = areas;
            if (s14MutationMode === "duplicate-att") {
              liveSlot14Atts.push({
                ...structuredClone(att),
                _id: "att_s14_dup",
                comment: "Other",
                commentByAreas: [],
              });
            }
          }
        }
        sendJson({ classes: { updateSlotComment: true } });
        return;
      }

      if (op === "FindOneByCriteria") {
        sendJson({ findOneByCriteria: liveLetter });
        return;
      }

      if (op === "UpdateStudentLetters") {
        liveLetter = { ...liveLetter, ...(vars.payload || {}) };
        sendJson({ studentLetters: { update: liveLetter } });
        return;
      }

      res.writeHead(404);
      res.end("Not found");
    });
  });

  await new Promise<void>((resolve) => spckServer.listen(0, "127.0.0.1", () => resolve()));
  const spckPort = (spckServer.address() as any).port;
  const spckGqlEndpoint = `http://127.0.0.1:${spckPort}/graphql`;
  const spckUploadEndpoint = `http://127.0.0.1:${spckPort}/api/v1/resources`;

  setLmsBootstrapHandlerForTest(async () => ({
    role: "TEACHER",
    username: "teacher_v3937@mindx.edu.vn",
    email: "teacher_v3937@mindx.edu.vn",
    userId: "uid_v3937",
    firebaseApiKey: "AIzaDummyV3937",
    idToken: teacherToken,
    refreshToken: "refresh_v3937",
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
      body: req.body,
    });
  });

  // =========================================================================
  // 3. J01 + J15 Tests (ClassSyncer immutable lmsStudentId + upload/clear + HTTP route)
  // =========================================================================
  console.log("2. [J01 + J15] Kiểm tra đồng bộ thay thế học viên trùng tên (upload/clear/HTTP) & http-reject-clear...");
  try {
    const syncOne = (lmsId: string, name = "Nguyễn Minh Khôi") =>
      ClassSyncer.buildStudentsFromGetClassById(
        { students: [{ activeInClass: true, student: { id: lmsId, fullName: name } }] },
        spckClass
      )[0];
    const persistOne = (st: any) =>
      (ClassSyncer as any).persistSyncedClassData({
        jobId: "test_j01",
        classId: spckClass,
        classCode: spckClass,
        sessions: [],
        students: [st],
        latestActiveSessionId: `${spckClass}_SESS_14`,
        classByIdGqlData: {},
        shouldSyncCompletion: false,
        preferLmsVerified: false,
      });

    const first = syncOne(stu1LmsId);
    assert.equal(first.lmsStudentId, stu1LmsId);
    assert.match(first.studentId, /^STU_VT-C4K-V3937_/);
    persistOne(first);
    const localSid = first.studentId;

    const approveSpck = (sid: string, label: string) => {
      spckSessionRepo.saveSessionDraft({
        classId: spckClass,
        studentId: sid,
        sessionNumber: 14,
        localFolderPath: tempSpckDir1,
        isConfirmedByTeacher: 1,
        projectTitle: `SPCK ${label}`,
        thumbnailPath: tempThumb1,
        screenshotsJson: "[]",
        attachmentsJson: "[]",
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
        teacherComment: `Nhận xét ${label}`,
      });
      const ap = spckSessionRepo.approveSessionDraft(spckClass, sid, 14);
      assert.equal(ap.success, true);
    };

    // 3a) Stable sync + upload + clear control
    worksDb.length = 0;
    createCalls = updateCalls = deleteCalls = 0;
    liveRosterEntries = [{ activeInClass: true, student: { id: stu1LmsId, fullName: "Nguyễn Minh Khôi" } }];
    worksDb.push(makeWork(stu1LmsId, "Work of 101"));
    approveSpck(localSid, "stable");

    const stableUp = await upsertClassSpckViaApi({
      classId: spckClass,
      sessionNumber: 14,
      studentIds: [localSid],
      graphqlEndpoint: spckGqlEndpoint,
      uploadEndpoint: spckUploadEndpoint,
      authTokenOverride: teacherToken,
      lmsClassIdOverride: lmsClassId,
    });
    assert.equal(stableUp.results[0]?.status, "VERIFIED");
    assert.equal(updateCalls, 1);

    const stableClr = await clearSessionSpckViaApi({
      classId: spckClass,
      sessionNumber: 14,
      studentIds: [localSid],
      graphqlEndpoint: spckGqlEndpoint,
      authTokenOverride: teacherToken,
      lmsClassIdOverride: lmsClassId,
    });
    assert.equal(stableClr.deletedCount, 1);
    assert.equal(deleteCalls, 1);

    // 3b) Same-name replacement: sync stu2LmsId -> must NOT reuse localSid, keeps localSid bound to stu1LmsId & inactive
    worksDb.length = 0;
    createCalls = updateCalls = deleteCalls = 0;
    spckSessionRepo.clearSessionSubmissionHistory(spckClass, localSid, 14, { clearUnverifiedReceipt: true });
    persistOne(syncOne(stu1LmsId));
    approveSpck(localSid, "before-replace");

    const replaced = syncOne(stu2LmsId);
    assert.equal(replaced.studentId, stu2LmsId, "Replaced same-name student MUST get CRM ID, never reuse old STU_*");
    assert.equal(replaced.lmsStudentId, stu2LmsId);
    persistOne(replaced);

    const oldRowAfterReplace = studentRepo.findOne(localSid, spckClass);
    assert.equal(oldRowAfterReplace?.lmsStudentId, stu1LmsId, "Old STU_* row must keep immutable lmsStudentId=stu1LmsId");
    assert.equal(oldRowAfterReplace?.isActive, 0, "Departed/replaced STU_* row must be deactivated locally");

    worksDb.push(makeWork(stu2LmsId, "Own work of 102"));
    liveRosterEntries = [{ activeInClass: true, student: { id: stu2LmsId, fullName: "Nguyễn Minh Khôi" } }];

    // Upload for localSid must NOT touch stu2LmsId
    const repUp = await upsertClassSpckViaApi({
      classId: spckClass,
      sessionNumber: 14,
      studentIds: [localSid],
      graphqlEndpoint: spckGqlEndpoint,
      uploadEndpoint: spckUploadEndpoint,
      authTokenOverride: teacherToken,
      lmsClassIdOverride: lmsClassId,
    });
    assert.equal(repUp.results[0]?.status, "FAILED");
    assert.equal(createCalls + updateCalls + deleteCalls, 0);
    assert.equal(worksDb[0].latestData.title, "Own work of 102");

    // Even if local row is manually re-activated, bound lmsStudentId MUST still block same-name hijack!
    db.prepare(`UPDATE students SET isActive = 1 WHERE classId = ? AND studentId = ?`).run(spckClass, localSid);
    const repUpReactivated = await upsertClassSpckViaApi({
      classId: spckClass,
      sessionNumber: 14,
      studentIds: [localSid],
      graphqlEndpoint: spckGqlEndpoint,
      uploadEndpoint: spckUploadEndpoint,
      authTokenOverride: teacherToken,
      lmsClassIdOverride: lmsClassId,
    });
    assert.equal(repUpReactivated.results[0]?.status, "FAILED");
    assert.match(String(repUpReactivated.results[0]?.errorMessage || ""), /Identity Guard/i);
    assert.equal(createCalls + updateCalls + deleteCalls, 0);

    // Clear for localSid via HTTP route -> 0 deletes AND success: false (J01 + J15)
    const httpReplaceClearRes = await uploadLmsRoutePost(
      makeLocalReq("http://127.0.0.1:3000/api/spck/upload-lms", {
        classId: spckClass,
        sessionNumber: 14,
        studentIds: [localSid],
        action: "clear",
      })
    );
    assert.equal(httpReplaceClearRes.status, 200);
    const httpReplaceClearBody = await httpReplaceClearRes.json();
    assert.equal(httpReplaceClearBody.success, false, "J15: aborted/FAILED clear MUST return success: false");
    assert.equal(httpReplaceClearBody.clearResult?.aborted, true);
    assert.equal(deleteCalls, 0);
    assert.equal(worksDb[0].isDeleted, "false");

    // J15: http-reject-clear (empty live LMS roster)
    liveRosterEntries = [];
    const httpRejectClearRes = await uploadLmsRoutePost(
      makeLocalReq("http://127.0.0.1:3000/api/spck/upload-lms", {
        classId: spckClass,
        sessionNumber: 14,
        studentIds: [localSid],
        action: "clear",
      })
    );
    const httpRejectClearBody = await httpRejectClearRes.json();
    assert.equal(httpRejectClearBody.success, false);
    assert.equal(httpRejectClearBody.clearResult?.aborted, true);
    assert.ok(String(httpRejectClearBody.error || "").length > 0);
    assert.equal(deleteCalls, 0);

    // Unbound legacy STU_* must NOT hijack a live LMS ID already bound to another student
    studentRepo.upsert({
      classId: spckClass,
      studentId: "STU_LEGACY_UNBOUND",
      fullName: "Nguyễn Minh Khôi",
      isActive: 1,
    });
    spckSessionRepo.saveSessionDraft({
      classId: spckClass,
      studentId: "STU_LEGACY_UNBOUND",
      sessionNumber: 14,
      localFolderPath: tempSpckDir2,
      isConfirmedByTeacher: 1,
      projectTitle: "SPCK legacy-unbound",
      thumbnailPath: tempThumb2,
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "Nhận xét legacy-unbound",
    });
    assert.equal(spckSessionRepo.approveSessionDraft(spckClass, "STU_LEGACY_UNBOUND", 14).success, true);
    liveRosterEntries = [{ activeInClass: true, student: { id: stu2LmsId, fullName: "Nguyễn Minh Khôi" } }];
    const legacyHijackRes = await upsertClassSpckViaApi({
      classId: spckClass,
      sessionNumber: 14,
      studentIds: ["STU_LEGACY_UNBOUND"],
      graphqlEndpoint: spckGqlEndpoint,
      uploadEndpoint: spckUploadEndpoint,
      authTokenOverride: teacherToken,
      lmsClassIdOverride: lmsClassId,
    });
    assert.equal(legacyHijackRes.results[0]?.status, "FAILED");
    assert.match(String(legacyHijackRes.results[0]?.errorMessage || ""), /Identity Guard/i);
    assert.equal(createCalls + updateCalls + deleteCalls, 0);

    // [P1 J01] Pre-v3.9.37 legacy DB with ONLY an unbound STU_* row (lmsStudentId = "", 0 other bound rows)
    // Path B (without sync) AND Path A (with sync) MUST BOTH refuse to hijack/bind same-name 24-hex student 102!
    db.prepare(`DELETE FROM students WHERE classId = ?`).run(spckClass);
    db.prepare(`DELETE FROM spck_session_submissions WHERE classId = ?`).run(spckClass);
    db.prepare(`DELETE FROM spck_uploads WHERE classId = ?`).run(spckClass);
    worksDb.length = 0;
    createCalls = updateCalls = deleteCalls = 0;
    const legacyPre37Sid = `STU_${spckClass}_NGUYEN_MINH_KHOI`;
    studentRepo.upsert({
      classId: spckClass,
      studentId: legacyPre37Sid,
      fullName: "Nguyễn Minh Khôi",
      isActive: 1,
      lmsStudentId: "",
    });
    approveSpck(legacyPre37Sid, "pre-v3937-legacy");
    worksDb.push(makeWork(stu2LmsId, "Real work of 102"));
    liveRosterEntries = [{ activeInClass: true, student: { id: stu2LmsId, fullName: "Nguyễn Minh Khôi" } }];

    // Path B (Without sync): direct upload AND clear on unbound legacy STU_* vs 24-hex live student -> 0 writes!
    const pathBUp = await upsertClassSpckViaApi({
      classId: spckClass,
      sessionNumber: 14,
      studentIds: [legacyPre37Sid],
      graphqlEndpoint: spckGqlEndpoint,
      uploadEndpoint: spckUploadEndpoint,
      authTokenOverride: teacherToken,
      lmsClassIdOverride: lmsClassId,
    });
    assert.equal(pathBUp.results[0]?.status, "FAILED", "P1 J01 Path B upload MUST fail-closed");
    assert.match(String(pathBUp.results[0]?.errorMessage || ""), /Identity Guard/i);
    assert.equal(createCalls + updateCalls + deleteCalls, 0);
    assert.equal(worksDb[0].latestData.title, "Real work of 102");

    const pathBClr = await clearSessionSpckViaApi({
      classId: spckClass,
      sessionNumber: 14,
      studentIds: [legacyPre37Sid],
      graphqlEndpoint: spckGqlEndpoint,
      authTokenOverride: teacherToken,
      lmsClassIdOverride: lmsClassId,
    });
    assert.equal(pathBClr.aborted, true, "P1 J01 Path B clear MUST abort");
    assert.equal(pathBClr.deletedCount, 0);
    assert.equal(deleteCalls, 0);
    assert.equal(worksDb[0].isDeleted, "false");

    // Path A (With sync): ClassSyncer MUST NOT reuse or bind legacyPre37Sid to stu2LmsId!
    approveSpck(legacyPre37Sid, "pre-v3937-before-sync");
    const synced102 = syncOne(stu2LmsId);
    assert.equal(
      synced102.studentId,
      stu2LmsId,
      "P1 J01 Path A: sync MUST assign crmId instead of reusing unbound legacy STU_*"
    );
    assert.equal(synced102.lmsStudentId, stu2LmsId);
    persistOne(synced102);

    const legacyAfterSync = studentRepo.findOne(legacyPre37Sid, spckClass);
    assert.equal(legacyAfterSync?.lmsStudentId, "", "P1 J01 Path A: legacy STU_* lmsStudentId must stay empty");
    assert.equal(legacyAfterSync?.isActive, 0, "P1 J01 Path A: legacy STU_* must be deactivated locally");

    const pathAUp = await upsertClassSpckViaApi({
      classId: spckClass,
      sessionNumber: 14,
      studentIds: [legacyPre37Sid],
      graphqlEndpoint: spckGqlEndpoint,
      uploadEndpoint: spckUploadEndpoint,
      authTokenOverride: teacherToken,
      lmsClassIdOverride: lmsClassId,
    });
    assert.equal(pathAUp.results[0]?.status, "FAILED", "P1 J01 Path A upload MUST fail-closed");
    assert.equal(createCalls + updateCalls + deleteCalls, 0);
    assert.equal(worksDb[0].latestData.title, "Real work of 102");
    console.log("  -> PASS J01 + J15 (including P1 pre-v3.9.37 legacy unbound Path A & Path B).");

    // =========================================================================
    // 4. J13 (Session 14 Eval Read-after-Write) + Owner N1 (DRAFT Summary)
    // =========================================================================
    console.log("3. [J13 S14 + N1] Kiểm tra Session 14 extra-score/extra-demo/wrong-rate-type/duplicate-att/duplicate-rate & N1...");
    db.prepare(`DELETE FROM students WHERE classId = ?`).run(spckClass);
    studentRepo.upsert({
      classId: spckClass,
      studentId: stu1LmsId,
      fullName: "Nguyễn Minh Khôi",
      isActive: 1,
      lmsStudentId: stu1LmsId,
    });
    const compScores: Record<string, number> = {};
    for (const spec of COMPETENCY_AREA_SPECS) compScores[spec.key] = 4;

    const seedS14Eval = () => {
      session14EvalRepo.saveDraft({
        classId: spckClass,
        studentId: stu1LmsId,
        competencyScores: compScores as any,
        demoScores: {
          algorithm: 1.5,
          creativity: 0.9,
          communication: 0.45,
          problemSolving: 0.45,
          computerSkills: 0.9,
        },
        learnedFromMindx:
          "- **Điểm Demo:** 4.2 điểm\n- **Điểm Năng lực:** 4.00 điểm\nCon học rất tốt các nội dung chính.",
        suggestionsFromMindx: "Con cần luyện thêm tối ưu code.",
        futureDirection: "Con có thể tiếp tục phát triển dự án lên khóa học kế tiếp.",
      });
      const ap = session14EvalRepo.approveDraft(spckClass, stu1LmsId);
      assert.equal(ap.success, true);
    };

    const s14Modes: Array<{ mode: string; expectVerified: boolean }> = [
      { mode: "normal", expectVerified: true },
      { mode: "grade-rounding", expectVerified: true },
      { mode: "extra-score", expectVerified: false },
      { mode: "extra-demo", expectVerified: false },
      { mode: "wrong-rate-type", expectVerified: false },
      { mode: "duplicate-att", expectVerified: false },
      { mode: "duplicate-rate", expectVerified: false },
    ];

    for (const tc of s14Modes) {
      s14MutationMode = tc.mode;
      seedS14Eval();
      liveRosterEntries = [{ activeInClass: true, student: { id: stu1LmsId, fullName: "Nguyễn Minh Khôi" } }];
      liveSlot14Atts = [
        {
          _id: "att_s14_1",
          status: "PRESENT",
          comment: "",
          student: { id: stu1LmsId, fullName: "Nguyễn Minh Khôi" },
          commentByAreas: [],
        },
      ];
      liveLetter = {
        id: "letter_37",
        studentId: stu1LmsId,
        classId: lmsClassId,
        status: "DRAFT",
        sourceContent: "Hello @studentFullName @learnedFromMindx @suggestionsFromMindx @futureDirection",
        emailTemplateId: "tpl_37",
        macros: [],
        content: "Old letter",
      };

      const evalRes = await uploadSession14EvalViaApi({
        classId: spckClass,
        studentIds: [stu1LmsId],
        uploadClassSummary: false,
        graphqlEndpoint: spckGqlEndpoint,
        authTokenOverride: teacherToken,
        lmsClassIdOverride: lmsClassId,
      });
      const localRow = session14EvalRepo.findOne(spckClass, stu1LmsId);
      if (tc.expectVerified) {
        assert.equal(evalRes.results[0]?.status, "VERIFIED", `S14 mode=${tc.mode} must verify`);
        assert.equal(localRow?.status, "VERIFIED");
      } else {
        assert.notEqual(evalRes.results[0]?.status, "VERIFIED", `S14 mode=${tc.mode} MUST fail Read-after-Write`);
        assert.notEqual(localRow?.status, "VERIFIED");
      }
    }

    // Owner N1: uploadClassSummary: true with DRAFT summary and omitted classSummaryHtml remains allowed
    s14MutationMode = "normal";
    seedS14Eval();
    session14ClassSummaryRepo.saveTeacherDraft({
      classId: spckClass,
      title: "Tổng kết Buổi 14",
      bodyText: "Nội dung tổng kết DRAFT theo N1",
      summaryHtml: "<p>Nội dung tổng kết DRAFT theo N1</p>",
      approve: false,
    });
    liveSlot14Summary = "<p>Tổng kết cũ</p>";
    liveSlot14Atts = [
      {
        _id: "att_s14_1",
        status: "PRESENT",
        comment: "",
        student: { id: stu1LmsId, fullName: "Nguyễn Minh Khôi" },
        commentByAreas: [],
      },
    ];
    const n1Res = await uploadSession14EvalViaApi({
      classId: spckClass,
      studentIds: [stu1LmsId],
      uploadClassSummary: true,
      graphqlEndpoint: spckGqlEndpoint,
      authTokenOverride: teacherToken,
      lmsClassIdOverride: lmsClassId,
    });
    assert.equal(n1Res.classSummaryStatus, "VERIFIED", "Owner N1: DRAFT summary upload must remain supported");
    assert.ok(liveSlot14Summary.includes("Nội dung tổng kết DRAFT theo N1"));
    console.log("  -> PASS J13 S14 + N1.");
  } finally {
    setLmsHttpTransportForTest(null);
    setLmsBootstrapHandlerForTest(null);
    spckServer.close();
  }

  // =========================================================================
  // 5. J07, J08, J09 (comments), J10, J13 (cp-duplicate), J16 (comments)
  // =========================================================================
  console.log("4. [J07 + J08 + J09 + J10 + J13 CP + J16] Kiểm tra toàn diện luồng lưu nhận xét Buổi 1 & Checkpoint Buổi 5...");
  const cmtClass = "VT-JSA37";
  const cmtLmsClassId = "6b3937000000000000000002";
  const sessB1 = `${cmtClass}_SESS_01`;
  const sessB5 = `${cmtClass}_SESS_05`;
  const stuTheAnhLocal = "STU_THE_ANH_37";
  const stuTheAnhLms = "lms_stu_the_anh_37";

  classSessionRepo.upsert({
    classId: cmtClass,
    className: cmtClass,
    sessionId: sessB1,
    sessionNumber: 1,
    topic: "CSS Grid",
    date: "01/12/2026",
  });
  classSessionRepo.upsert({
    classId: cmtClass,
    className: cmtClass,
    sessionId: sessB5,
    sessionNumber: 5,
    topic: "Checkpoint 1",
    date: "15/12/2026",
  });
  studentRepo.upsert({
    classId: cmtClass,
    studentId: stuTheAnhLocal,
    fullName: "Lê Xuân Thế Anh",
    isActive: 1,
    lmsStudentId: stuTheAnhLms,
  });

  const b1Comment =
    "- **Điểm mạnh của học viên:** Con làm tốt bài tập **CSS Grid.** trong buổi học.\n- **Điểm cần cải thiện:** Cần thao tác nhanh hơn.\n- **Lời khuyên:** Con luyện tập thêm ở nhà nhé.";
  const cpComment = [
    "📊 **Kết quả Checkpoint 1:** Lý thuyết **4.5/5.0** | Thực hành **4.0/5.0** | Điểm năng lực **4.33/5.0**",
    "- **Điểm mạnh của học viên:** Con hoàn thành tốt bài kiểm tra chặng 1.",
    "- **Điểm cần cải thiện:** Cần chú ý rà soát kỹ chi tiết hơn.",
    "- **Lời khuyên:** Ba mẹ động viên con giữ vững phong độ.",
  ].join("\n");
  const cpScores: Record<string, number> = {};
  for (let i = 0; i < COMPETENCY_AREA_SPECS.length; i++) {
    cpScores[COMPETENCY_AREA_SPECS[i].key] = i % 3 === 0 ? 5 : 4;
  }
  const cpBase = {
    cpStage: 1 as const,
    isRobotics: false,
    theoryScore: 4.5,
    practiceScore: 4.0,
    competencyScores: cpScores as any,
    competencyAverage: calculateCompetencyAverageForClassPure(cpScores as any, cmtClass),
  };
  const cpSnapHash = extractCheckpointCoreSnapshotHash(JSON.stringify(cpBase));

  let cmtMode = "control";
  let sentStudentIds: string[] = [];
  let metaCalls = 0;
  let cmtClassDoc: any = null;

  const buildCleanCmtClassDoc = () => ({
    id: cmtLmsClassId,
    name: cmtClass,
    course: { id: "c_jsa", name: "JSA" },
    centre: { id: "centre_vt" },
    courseProcessId: "cp_jsa37",
    courseProcess: {
      id: "cp_jsa37",
      checkpointSessions: [
        {
          session: 5,
          evaluations: [
            {
              id: "eval_cp1_37",
              title: "CP1",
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
    students: [{ activeInClass: true, student: { id: stuTheAnhLms, fullName: "Lê Xuân Thế Anh" } }],
    slots: [
      {
        _id: "slot_b1_37",
        index: 0,
        summary: "<p>BÀI 1: CŨ</p>",
        homework: "<p>BTVN CŨ</p>",
        studentAttendance: [
          {
            _id: "att_b1_37",
            status: "ATTENDED",
            comment: "",
            student: { id: stuTheAnhLms, fullName: "Lê Xuân Thế Anh" },
            commentByAreas: [{ commentAreaId: "area_general_b1", type: "CONTENT", grade: 0, content: "" }],
          },
        ],
      },
      {
        _id: "slot_b5_37",
        index: 4,
        summary: "<p>BÀI 5: CHECKPOINT 1</p>",
        homework: "<p>Ôn tập</p>",
        studentAttendance: [
          {
            _id: "att_b5_37",
            status: "ATTENDED",
            comment: "",
            student: { id: stuTheAnhLms, fullName: "Lê Xuân Thế Anh" },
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

  const cmtServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const op = String(parsed.operationName || "");
      const vars = parsed.variables || {};
      res.writeHead(200, { "Content-Type": "application/json" });

      if (op === "GetClassWriteContext" || op === "GetClassById" || op === "GetClassByIdSafe") {
        res.end(JSON.stringify({ data: { classesById: cmtClassDoc } }));
        return;
      }

      if (op === "UpdateSlotComment") {
        const payload = vars.payload || {};
        const slot = cmtClassDoc.slots.find((s: any) => s._id === payload.slotId);
        if (!payload.studentComment) {
          metaCalls++;
          if (cmtMode === "meta-drop") {
            res.end(JSON.stringify({ data: { classes: { updateSlotComment: true } } }));
            return;
          }
          if (cmtMode === "meta-error") {
            res.end(JSON.stringify({ errors: [{ message: "Save refused" }] }));
            return;
          }
          if (slot) {
            if (payload.summary) slot.summary = payload.summary;
            if (payload.homework) slot.homework = payload.homework;
          }
          res.end(JSON.stringify({ data: { classes: { updateSlotComment: true } } }));
          return;
        }
        const sc = payload.studentComment;
        sentStudentIds.push(sc.studentId);
        if (slot) {
          const att = slot.studentAttendance.find((a: any) => a.student.id === sc.studentId);
          if (att) {
            att.comment = sc.content;
            att.commentByAreas = structuredClone(sc.byAreas || []);
            if (cmtMode === "slot-replaced") slot._id = "different_slot_37";
            if (cmtMode === "att-replaced" || cmtMode === "cp-att") att._id = "different_att_37";
            if (cmtMode === "cp-duplicate") {
              const firstRate = att.commentByAreas.find((a: any) => a.type === "RATE");
              if (firstRate) att.commentByAreas.push({ ...structuredClone(firstRate), grade: 1 });
            }
          }
        }
        res.end(JSON.stringify({ data: { updateSlotComment: { success: true } } }));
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

  const resetCmtRows = () => {
    sessionFeedbackRepo.upsert({
      classId: cmtClass,
      sessionId: sessB1,
      studentId: stuTheAnhLocal,
      attendanceStatus: "PRESENT",
      finalText: b1Comment,
      contentHash: calculateSha256(b1Comment),
      status: "APPROVED",
    });
    sessionFeedbackRepo.upsert({
      classId: cmtClass,
      sessionId: sessB5,
      studentId: stuTheAnhLocal,
      attendanceStatus: "PRESENT",
      finalText: cpComment,
      contentHash: calculateSha256(cpComment),
      status: "APPROVED",
      checkpointDataJson: JSON.stringify({ ...cpBase, approvedSnapshotHash: cpSnapHash }),
    });
  };

  try {
    const runCmtRoute = async (
      mode: string,
      sessionId: string,
      extraBody: Record<string, unknown>,
      mutateDoc?: (doc: any) => void
    ) => {
      cmtMode = mode;
      sentStudentIds = [];
      metaCalls = 0;
      cmtClassDoc = buildCleanCmtClassDoc();
      resetCmtRows();
      if (mutateDoc) mutateDoc(cmtClassDoc);
      const res = await saveCommentsRoutePost(
        makeLocalReq("http://127.0.0.1:3000/api/session-comments/save-lms", {
          classId: cmtClass,
          classCode: cmtClass,
          sessionId,
          ...extraBody,
        })
      );
      return { status: res.status, body: await res.json() };
    };

    // 5a) Control B1 & meta success control
    const ctrl = await runCmtRoute("control", sessB1, {
      studentId: stuTheAnhLocal,
      topic: "NỘI DUNG MỚI",
      homeworkBrief: "BÀI MỚI",
    });
    assert.equal(ctrl.body.success, true);
    assert.equal(ctrl.body.data?.verifiedCount, 1);
    assert.equal(ctrl.body.data?.metaFailed, false);
    assert.equal(ctrl.body.data?.metaSummaryVerified, true);
    assert.equal(ctrl.body.data?.metaHomeworkVerified, true);
    assert.equal(metaCalls, 1);

    // 5b) J10 meta-drop & meta-error (student stays VERIFIED, API returns success: false)
    for (const mMode of ["meta-drop", "meta-error"]) {
      const mRes = await runCmtRoute(mMode, sessB1, {
        studentId: stuTheAnhLocal,
        topic: "NỘI DUNG MỚI",
        homeworkBrief: "BÀI MỚI",
      });
      assert.equal(mRes.body.success, false, `J10 ${mMode} MUST return success: false`);
      assert.equal(mRes.body.data?.metaFailed, true);
      assert.equal(mRes.body.data?.verifiedCount, 1, `J10 ${mMode} must preserve verified student`);
      assert.equal(sessionFeedbackRepo.findOne(cmtClass, sessB1, stuTheAnhLocal)?.status, "VERIFIED");
      assert.ok(String(mRes.body.error || "").length > 0);
    }

    // 5c) J08 slot-replaced, att-replaced, cp-att, duplicate-att
    const slotRep = await runCmtRoute("slot-replaced", sessB1, { studentId: stuTheAnhLocal });
    assert.equal(slotRep.body.success, false);
    assert.equal(slotRep.body.data?.verifiedCount, 0);
    assert.equal(sessionFeedbackRepo.findOne(cmtClass, sessB1, stuTheAnhLocal)?.status, "FAILED");

    const attRep = await runCmtRoute("att-replaced", sessB1, { studentId: stuTheAnhLocal });
    assert.equal(attRep.body.success, false);
    assert.equal(attRep.body.data?.verifiedCount, 0);
    assert.equal(sessionFeedbackRepo.findOne(cmtClass, sessB1, stuTheAnhLocal)?.status, "FAILED");

    const cpAtt = await runCmtRoute("cp-att", sessB5, { studentId: stuTheAnhLocal });
    assert.equal(cpAtt.body.success, false);
    assert.equal(cpAtt.body.data?.verifiedCount, 0);

    const dupAtt = await runCmtRoute("duplicate-att", sessB1, { studentId: stuTheAnhLocal }, (doc) => {
      doc.slots[0].studentAttendance.push({
        ...structuredClone(doc.slots[0].studentAttendance[0]),
        _id: "att_b1_dup_37",
      });
    });
    assert.equal(dupAtt.body.success, false);
    assert.equal(sentStudentIds.length, 0, "J08 duplicate-att must block BEFORE UpdateSlotComment");
    assert.equal(dupAtt.body.data?.verifiedCount, 0);

    // 5d) J09 comments live-inactive
    const liveInact = await runCmtRoute("live-inactive", sessB1, { studentId: stuTheAnhLocal }, (doc) => {
      doc.students[0].activeInClass = false;
    });
    assert.equal(liveInact.body.success, false);
    assert.equal(sentStudentIds.length, 0, "J09 live-inactive must block BEFORE UpdateSlotComment");
    assert.equal(liveInact.body.data?.verifiedCount, 0);

    // 5e) J07 Checkpoint cp-control vs cp-drift (LT changed to 1.0) & TH changed to 2.0
    const cpCtrl = await runCmtRoute("cp-control", sessB5, { studentId: stuTheAnhLocal });
    assert.equal(cpCtrl.body.success, true);
    assert.equal(cpCtrl.body.data?.verifiedCount, 1);
    assert.equal(sentStudentIds.length, 1);

    const cpDriftLt = await runCmtRoute("cp-drift", sessB5, { studentId: stuTheAnhLocal }, (doc) => {
      doc.slots[1].studentAttendance[0].commentByAreas[0].checkpoint.checkpointScore = 1;
    });
    assert.equal(cpDriftLt.body.success, false);
    assert.equal(sentStudentIds.length, 0, "J07 cp-drift must send 0 writes");
    assert.equal(cpDriftLt.body.data?.verifiedCount, 0);
    assert.equal(cmtClassDoc.slots[1].studentAttendance[0].commentByAreas[0].checkpoint.checkpointScore, 1);
    assert.equal(
      sessionFeedbackRepo.findOne(cmtClass, sessB5, stuTheAnhLocal)?.status,
      "DRAFT",
      "J07 cp-drift must demote approved feedback to DRAFT for re-approval"
    );

    const cpDriftTh = await runCmtRoute("cp-drift-th", sessB5, { studentId: stuTheAnhLocal }, (doc) => {
      doc.slots[1].studentAttendance[0].commentByAreas[0].checkpoint.practiceScore = 2.0;
    });
    assert.equal(cpDriftTh.body.success, false);
    assert.equal(sentStudentIds.length, 0);
    assert.equal(sessionFeedbackRepo.findOne(cmtClass, sessB5, stuTheAnhLocal)?.status, "DRAFT");

    // [P2 J07] Live LMS Checkpoint LT cleared to null or TH cleared to "" MUST fail-closed (0 writes, DRAFT)
    const cpClearedLtNull = await runCmtRoute(
      "cp-cleared-lt-null",
      sessB5,
      { studentId: stuTheAnhLocal },
      (doc) => {
        doc.slots[1].studentAttendance[0].commentByAreas[0].checkpoint.checkpointScore = null;
      }
    );
    assert.equal(cpClearedLtNull.body.success, false, "P2 J07: cleared null LT MUST block");
    assert.equal(sentStudentIds.length, 0, "P2 J07: cleared null LT must send 0 writes");
    assert.equal(cpClearedLtNull.body.data?.verifiedCount, 0);
    assert.equal(sessionFeedbackRepo.findOne(cmtClass, sessB5, stuTheAnhLocal)?.status, "DRAFT");

    const cpClearedThEmpty = await runCmtRoute(
      "cp-cleared-th-empty",
      sessB5,
      { studentId: stuTheAnhLocal },
      (doc) => {
        doc.slots[1].studentAttendance[0].commentByAreas[0].checkpoint.practiceScore = "";
      }
    );
    assert.equal(cpClearedThEmpty.body.success, false, "P2 J07: cleared empty TH MUST block");
    assert.equal(sentStudentIds.length, 0, "P2 J07: cleared empty TH must send 0 writes");
    assert.equal(cpClearedThEmpty.body.data?.verifiedCount, 0);
    assert.equal(sessionFeedbackRepo.findOne(cmtClass, sessB5, stuTheAnhLocal)?.status, "DRAFT");

    // [P2 J07 non-false-positive control] When draft explicitly records slotPracticeScore: null
    // (e.g. practice score sourced from #tab-3 Submission), live slot practiceScore: null must NOT block
    const cpSubSourceOk = await runCmtRoute(
      "cp-sub-source-ok",
      sessB5,
      { studentId: stuTheAnhLocal },
      (doc) => {
        doc.slots[1].studentAttendance[0].commentByAreas[0].checkpoint.practiceScore = null;
        const cpSubBase = { ...cpBase, slotPracticeScore: null };
        const cpSubHash = extractCheckpointCoreSnapshotHash(JSON.stringify(cpSubBase));
        sessionFeedbackRepo.upsert({
          classId: cmtClass,
          sessionId: sessB5,
          studentId: stuTheAnhLocal,
          attendanceStatus: "PRESENT",
          finalText: cpComment,
          contentHash: calculateSha256(cpComment),
          status: "APPROVED",
          checkpointDataJson: JSON.stringify({ ...cpSubBase, approvedSnapshotHash: cpSubHash }),
        });
      }
    );
    assert.equal(cpSubSourceOk.body.success, true, "P2 J07: slotPracticeScore===null must allow Submission-sourced score");
    assert.equal(cpSubSourceOk.body.data?.verifiedCount, 1);

    // 5f) J13 Checkpoint cp-duplicate
    const cpDup = await runCmtRoute("cp-duplicate", sessB5, { studentId: stuTheAnhLocal });
    assert.equal(cpDup.body.success, false);
    assert.equal(cpDup.body.data?.verifiedCount, 0);
    assert.equal(sessionFeedbackRepo.findOne(cmtClass, sessB5, stuTheAnhLocal)?.status, "FAILED");

    // 5g) J16 unknown, target-list, unactionable DRAFT, direct API unknown, and whole-session 0-pending control
    const unk = await runCmtRoute("unknown", sessB1, { studentId: "STU_MISSING_37" });
    assert.equal(unk.body.success, false);
    assert.equal(unk.body.data?.failedCount, 1);
    assert.equal(unk.body.data?.totalCandidates, 1);
    assert.equal(unk.body.data?.results?.length, 1);
    assert.equal(sentStudentIds.length, 0);

    const tgtList = await runCmtRoute("target-list", sessB1, {
      studentIds: [stuTheAnhLocal, "STU_MISSING_37"],
    });
    assert.equal(tgtList.body.success, false);
    assert.equal(tgtList.body.data?.totalCandidates, 2);
    assert.equal(tgtList.body.data?.verifiedCount, 1);
    assert.equal(tgtList.body.data?.failedCount, 1);
    assert.deepEqual(sentStudentIds, [stuTheAnhLms]);
    assert.equal(sessionFeedbackRepo.findOne(cmtClass, sessB1, stuTheAnhLocal)?.status, "VERIFIED");

    // Direct uploadSessionCommentsViaApi with unknown studentId also reports failedCount=1
    const directUnk = await uploadSessionCommentsViaApi({
      classId: cmtClass,
      classCode: cmtClass,
      sessionId: sessB1,
      studentId: "STU_MISSING_DIRECT_37",
      preferApiWrite: true,
      graphqlEndpoint: cmtEndpoint,
      authTokenOverride: teacherToken,
      lmsClassIdOverride: cmtLmsClassId,
    });
    assert.equal(directUnk.failedCount, 1);
    assert.equal(directUnk.results.length, 1);

    // Whole-session mode with 0 pending (all DRAFT) still succeeds with 0 failures
    cmtClassDoc = buildCleanCmtClassDoc();
    sessionFeedbackRepo.upsert({
      classId: cmtClass,
      sessionId: sessB1,
      studentId: stuTheAnhLocal,
      attendanceStatus: "PRESENT",
      finalText: b1Comment,
      contentHash: "",
      status: "DRAFT",
    });
    const wholeEmptyRes = await saveCommentsRoutePost(
      makeLocalReq("http://127.0.0.1:3000/api/session-comments/save-lms", {
        classId: cmtClass,
        classCode: cmtClass,
        sessionId: sessB1,
      })
    );
    const wholeEmptyBody = await wholeEmptyRes.json();
    assert.equal(wholeEmptyBody.success, true);
    assert.equal(wholeEmptyBody.data?.failedCount, 0);

    console.log("  -> PASS J07 + J08 + J09 + J10 + J13 CP + J16.");
  } finally {
    (CommentSaver as any).saveComments = origSaveComments;
    (taskQueue as any).enqueue = origEnqueue;
    cmtServer.close();
  }

  closeDb();
  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log("\n=== ALL AUDIT v3.9.37 LMS CORE & COMMENTS TESTS PASSED! ===");
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {}
  process.exit(1);
});
