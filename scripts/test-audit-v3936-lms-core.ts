/**
 * MINDX AUTOMATION BOT - AUDIT v3.9.36 REGRESSION SUITE FOR LMS CORE
 * (I01, I04, I05, I06, I07, I08, I09, I16 LMS backend, I17 S14 eval)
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
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3936-lms-core-"));
const tempConfigDir = path.join(tempRoot, "config");
const tempSpckDir1 = path.join(tempRoot, "spck_stu1");
const tempSpckDir2 = path.join(tempRoot, "spck_stu2");
const tempSpckDir3 = path.join(tempRoot, "spck_stu3");
const tempRoleDir = path.join(tempRoot, "role-state");

for (const d of [tempConfigDir, tempSpckDir1, tempSpckDir2, tempSpckDir3, tempRoleDir]) {
  fs.mkdirSync(d, { recursive: true });
}

const defaultThumbSrc = path.join(ROOT, "data", "config", "default-spck-thumbnail.png");
const tempThumbPath1 = path.join(tempSpckDir1, "thumb1.png");
const tempThumbPath2 = path.join(tempSpckDir2, "thumb2.png");
const tempThumbPath3 = path.join(tempSpckDir3, "thumb3.png");
fs.copyFileSync(defaultThumbSrc, path.join(tempConfigDir, "default-spck-thumbnail.png"));
fs.copyFileSync(defaultThumbSrc, tempThumbPath1);
fs.copyFileSync(defaultThumbSrc, tempThumbPath2);
fs.copyFileSync(defaultThumbSrc, tempThumbPath3);

process.env.MINDX_DB_PATH = path.join(tempRoot, "mindx_v3936_lms_core.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = tempRoleDir;
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.LMS_USERNAME = "teacher_v3936@mindx.edu.vn";
process.env.GEMINI_API_KEY = "AIzaDummyTestKeyV3936_NeverLive";
process.env.MINDX_LMS_API_WRITE = "true";
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";

function makeJwt(email: string, uid: string): string {
  const hdr = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      email,
      user_id: uid,
      sub: uid,
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  ).toString("base64url");
  return `${hdr}.${payload}.sig`;
}

function forwardHttpToLocalServer(params: {
  port: number;
  pathName: string;
  method: string;
  headers: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: params.port,
        path: params.pathName,
        method: params.method,
        headers: params.headers,
        timeout: params.timeoutMs ?? 15000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 500,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("Mock local server timeout")));
    if (params.body !== undefined) req.write(params.body);
    req.end();
  });
}

async function run() {
  const {
    calculateSha256,
    closeDb,
    getDb,
    session14ClassSummaryRepo,
    session14EvalRepo,
    sessionFeedbackRepo,
    spckLmsReceiptRepo,
    spckSessionRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const {
    hasPostWriteAmbiguitySignal,
    isDefinitePreExecAuthRejection,
    setLmsBootstrapHandlerForTest,
    setLmsHttpTransportForTest,
  } = await import("../src/lib/lms/lms-http-client");
  const {
    clearSessionSpckViaApi,
    isLmsStudentWorkDeleted,
    uploadSession14EvalViaApi,
    uploadSessionCommentsViaApi,
    upsertClassSpckViaApi,
  } = await import("../src/lib/lms/lms-write-client");

  // =========================================================================
  // 1. I09 Unit: Post-commit signals, underscore tokens, Vietnamese & allowlist
  // =========================================================================
  console.log("1. [I09 Unit] Kiểm tra tín hiệu hậu ghi (rowsAffected, insertId, MUTATION_COMMITTED, tiếng Việt, allowlist)...");
  for (const statusCode of [403, 200] as const) {
    for (const [label, msg, ext] of [
      ["known", "Forbidden", { writeCommitted: true }],
      ["rowsAffected", "Unauthorized", { rowsAffected: 1 }],
      ["insertId", "Forbidden", { insertId: "generated-work-id", affected: 1 }],
      ["vi", "Đã lưu thành công nhưng không có quyền xem kết quả", {}],
      ["success-code", "Unauthorized", { result: "MUTATION_COMMITTED" }],
      ["error-after", "Permission denied while returning the result of a successful mutation", {}],
      ["unknown-ext", "Forbidden", { customOutcome: "DONE" }],
      ["unknown-msg", "Custom server failure during response serialization", {}],
    ] as const) {
      const body = {
        data: null,
        errors: [
          {
            message: msg,
            extensions: { code: statusCode === 403 ? "FORBIDDEN" : "UNAUTHENTICATED", ...ext },
          },
        ],
      };
      assert.strictEqual(
        isDefinitePreExecAuthRejection(statusCode, body),
        false,
        `I09 Unit (${statusCode}/${label}) MUST return false`
      );
    }
  }
  assert.strictEqual(
    hasPostWriteAmbiguitySignal({
      errors: [{ message: "Unauthorized", extensions: { result: "MUTATION_COMMITTED" } }],
    }),
    true
  );
  assert.strictEqual(
    hasPostWriteAmbiguitySignal({
      errors: [{ message: "Đã lưu thành công nhưng không có quyền xem kết quả" }],
    }),
    true
  );
  // Pre-exec controls stay true
  assert.strictEqual(
    isDefinitePreExecAuthRejection(401, {
      data: null,
      errors: [{ message: "Unauthorized", extensions: { code: "UNAUTHENTICATED" } }],
    }),
    true
  );
  assert.strictEqual(
    isDefinitePreExecAuthRejection(401, {
      data: null,
      errors: [
        { message: "Unauthorized", extensions: { code: "UNAUTHENTICATED", writeCommitted: false } },
      ],
    }),
    true
  );
  assert.strictEqual(
    isDefinitePreExecAuthRejection(200, {
      data: { studentWorks: { create: null } },
      errors: [{ message: "Forbidden resource", extensions: { code: "FORBIDDEN" } }],
    }),
    true
  );
  console.log("  -> PASS I09 Unit.");

  // =========================================================================
  // 2. Seed Local Mock LMS GraphQL + Resource Server
  // =========================================================================
  const classCode = "VT-C4K-V3936";
  const lmsClassId = "6b3936000000000000000001";
  const slot13Id = "6b3936000000000000000013";
  const slot14Id = "6b3936000000000000000014";
  const stu1Id = "6b3936000000000000000101";
  const stu2Id = "6b3936000000000000000102";
  const stu3Id = "6b3936000000000000000103";

  const db = getDb();
  db.prepare(
    `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, 13, '2026-12-08')`
  ).run(slot13Id, classCode, classCode);
  db.prepare(
    `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, 14, '2026-12-15')`
  ).run(slot14Id, classCode, classCode);

  const rosterSeed = [
    { id: stu1Id, name: "Nguyễn Minh Khôi", dir: tempSpckDir1, thumb: tempThumbPath1 },
    { id: stu2Id, name: "Trần Gia Bảo", dir: tempSpckDir2, thumb: tempThumbPath2 },
    { id: stu3Id, name: "Lê Ngọc Hân", dir: tempSpckDir3, thumb: tempThumbPath3 },
  ];
  for (const s of rosterSeed) {
    studentRepo.upsert({ classId: classCode, studentId: s.id, fullName: s.name, isActive: 1 });
  }
  fs.writeFileSync(
    path.join(tempConfigDir, "lms_class_ids.json"),
    JSON.stringify({ [classCode]: lmsClassId }, null, 2)
  );

  let seq = 1;
  let createCalls = 0;
  let updateCalls = 0;
  let deleteCalls = 0;
  const worksDb: any[] = [];

  const makeWork = (opts: {
    id?: string;
    classId?: string;
    studentId?: string;
    sessionNumber?: number;
    title: string;
    displayOrder?: number;
    version?: number;
    isDeleted?: string;
  }) => {
    const sn = opts.sessionNumber ?? 14;
    return {
      id: opts.id || `6b393600000000000000aa${String(seq++).padStart(2, "0")}`,
      status: "SUBMITTED",
      studentId: opts.studentId ?? stu1Id,
      classSessionId: sn === 13 ? slot13Id : slot14Id,
      classSessionNumber: sn,
      classId: opts.classId ?? lmsClassId,
      version: opts.version ?? 1,
      displayOrder: opts.displayOrder ?? 0,
      isDeleted: opts.isDeleted ?? "false",
      latestData: {
        title: opts.title,
        thumbnail: "",
        videoUrls: [],
        imageUrl: [],
        attachmentUrls: [],
        comment: "init",
        rejectReason: "",
        relatedUrls: [],
      },
    };
  };

  const activeWorks = () => worksDb.filter((w) => !isLmsStudentWorkDeleted(w));

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "POST" && u.pathname === "/api/v1/resources") {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const hash = crypto
          .createHash("sha256")
          .update(Buffer.concat(chunks))
          .digest("hex")
          .slice(0, 12);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            url: `https://resources.mindx.edu.vn/api/v1/resources/v3936_${hash}.png`,
          })
        );
      });
      return;
    }
    if (req.method === "POST" && u.pathname === "/graphql") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw);
        const op = body.operationName || "";
        const vars = body.variables || {};
        if (op === "GetClassWriteContext" || op === "GetClassById" || op === "GetClassByIdSafe") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              data: {
                classesById: {
                  id: lmsClassId,
                  name: classCode,
                  students: rosterSeed.map((s) => ({
                    student: { id: s.id, fullName: s.name },
                    activeInClass: true,
                  })),
                  slots: [
                    { _id: slot13Id, index: 12, number: 13, date: "2026-12-08", studentAttendance: [] },
                    { _id: slot14Id, index: 13, number: 14, date: "2026-12-15", studentAttendance: [] },
                  ],
                },
              },
            })
          );
          return;
        }
        if (op === "FindAllStudentWorks") {
          const rows = worksDb
            .filter(
              (w) =>
                (!vars.studentId || w.studentId === vars.studentId) &&
                (!vars.classSessionId || w.classSessionId === vars.classSessionId)
            )
            .map((w) => JSON.parse(JSON.stringify(w)));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { findAllStudentWorks: { data: rows } } }));
          return;
        }
        if (op === "CreateStudentWork") {
          createCalls++;
          const p = vars.payload || {};
          const w = makeWork({
            classId: p.classId,
            studentId: p.studentId,
            sessionNumber: p.classSessionNumber ?? 14,
            title: p.latestData?.title || "",
          });
          w.latestData = JSON.parse(JSON.stringify(p.latestData || {}));
          worksDb.push(w);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              data: { studentWorks: { create: JSON.parse(JSON.stringify(w)) } },
            })
          );
          return;
        }
        if (op === "UpdateStudentWork") {
          updateCalls++;
          const outer = vars.payload || {};
          const inner = outer.payload || {};
          const target = worksDb.find((w) => w.id === outer.id);
          if (target) {
            target.latestData = JSON.parse(JSON.stringify(inner.latestData || {}));
            target.version = Number(target.version || 1) + 1;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              data: {
                studentWorks: {
                  update: target ? JSON.parse(JSON.stringify(target)) : null,
                },
              },
            })
          );
          return;
        }
        if (op === "DeleteStudentWork") {
          deleteCalls++;
          const id = vars.payload?.id;
          const target = worksDb.find((w) => w.id === id);
          if (target) target.isDeleted = "true";
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              data: {
                studentWorks: {
                  del: { id: target ? target.id : "", isDeleted: "true" },
                },
              },
            })
          );
          return;
        }
        res.writeHead(404).end();
      });
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as any).port;
  const gqlUrl = `http://127.0.0.1:${port}/graphql`;
  const uploadUrl = `http://127.0.0.1:${port}/api/v1/resources`;

  const withJsonBody = (res: any, obj: any) => ({ ...res, body: Buffer.from(JSON.stringify(obj)) });

  const installTransport = (handler: (req: any, forward: () => Promise<any>) => Promise<any>) => {
    setLmsHttpTransportForTest(async ({ url, method, headers, body, timeoutMs }) => {
      if (url.includes("securetoken")) {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              id_token: makeJwt(process.env.LMS_USERNAME!, "uid_v3936"),
              refresh_token: "mockRefreshV3936",
              expires_in: 3600,
            })
          ),
        };
      }
      if (url.includes("/api/v1/resources")) {
        return forwardHttpToLocalServer({
          port,
          pathName: "/api/v1/resources",
          method,
          headers,
          body,
          timeoutMs,
        });
      }
      const parsedReq = JSON.parse(String(body));
      const forward = () =>
        forwardHttpToLocalServer({
          port,
          pathName: "/graphql",
          method,
          headers,
          body,
          timeoutMs,
        });
      return handler(parsedReq, forward);
    });
  };

  setLmsBootstrapHandlerForTest(async (role) => ({
    role,
    username: process.env.LMS_USERNAME!,
    email: process.env.LMS_USERNAME!,
    userId: "uid_v3936",
    firebaseApiKey: "AIzaDummyV3936",
    idToken: makeJwt(process.env.LMS_USERNAME!, "uid_v3936"),
    refreshToken: "mockRefreshV3936",
    expiresAtMs: Date.now() + 3600_000,
    updatedAt: new Date().toISOString(),
  }));

  const approveStudentDraft = (studentObj: (typeof rosterSeed)[number], tag: string) => {
    spckSessionRepo.saveSessionDraft({
      classId: classCode,
      studentId: studentObj.id,
      sessionNumber: 14,
      localFolderPath: studentObj.dir,
      isConfirmedByTeacher: 1,
      projectTitle: `SPCK ${tag} (${studentObj.name})`,
      thumbnailPath: studentObj.thumb,
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: JSON.stringify([{ name: "Chơi game", url: "https://gx.games/games/v3936/" }]),
      teacherComment: `- **Điểm mạnh của học viên:** Hoàn thành tốt (${tag}).\n- **Điểm cần cải thiện:** Kiểm thử kỹ hơn.\n- **Lời khuyên:** Tiếp tục phát huy.`,
      draftStatus: "WAITING_APPROVAL",
      updateSharedPool: true,
    });
    const ap = spckSessionRepo.approveSessionDraft(classCode, studentObj.id, 14);
    assert.strictEqual(ap.success, true);
    return ap.record;
  };

  const resetAll = () => {
    worksDb.length = 0;
    createCalls = updateCalls = deleteCalls = 0;
    for (const s of rosterSeed) {
      studentRepo.upsert({ classId: classCode, studentId: s.id, fullName: s.name, isActive: 1 });
      spckSessionRepo.clearSessionSubmissionHistory(classCode, s.id, 14, {
        clearUnverifiedReceipt: true,
      });
    }
    db.prepare(`DELETE FROM spck_session14_evaluations WHERE classId = ?`).run(classCode);
    db.prepare(`DELETE FROM spck_session14_class_summaries WHERE classId = ?`).run(classCode);
  };

  const defaultOpts = {
    classId: classCode,
    sessionNumber: 14,
    studentIds: [stu1Id],
    lmsClassIdOverride: lmsClassId,
    uploadEndpoint: uploadUrl,
  };
  const directOpts = { ...defaultOpts, graphqlEndpoint: gqlUrl };

  try {
    // =========================================================================
    // 2. I09 API: Post-commit signals across HTTP 403/200 & default/direct
    // =========================================================================
    console.log("2. [I09 API] Kiểm tra post-403/200 (rowsAffected, insertId, vi, MUTATION_COMMITTED, error-after)...");
    for (const statusCode of [403, 200] as const) {
      for (const useDirect of [false, true] as const) {
        for (const [mode, msg, ext] of [
          ["known", "Forbidden", { writeCommitted: true }],
          ["rowsAffected", "Unauthorized", { rowsAffected: 1 }],
          ["insertId", "Forbidden", { insertId: "generated-work-id", affected: 1 }],
          ["vi", "Đã lưu thành công nhưng không có quyền xem kết quả", {}],
          ["success-code", "Unauthorized", { result: "MUTATION_COMMITTED" }],
          ["error-after", "Permission denied while returning the result of a successful mutation", {}],
        ] as const) {
          resetAll();
          approveStudentDraft(rosterSeed[0], `i09_${statusCode}_${mode}_${useDirect ? "dir" : "def"}`);
          installTransport(async (req, forward) => {
            const r = await forward();
            if (req.operationName === "CreateStudentWork" && createCalls === 1) {
              return {
                ...withJsonBody(r, {
                  data: null,
                  errors: [
                    {
                      message: msg,
                      extensions: { code: statusCode === 403 ? "FORBIDDEN" : "UNAUTHENTICATED", ...ext },
                    },
                  ],
                }),
                status: statusCode,
              };
            }
            return r;
          });
          const res = await upsertClassSpckViaApi(useDirect ? directOpts : defaultOpts);
          const rcpt = spckLmsReceiptRepo.findOne(classCode, stu1Id, 14);
          assert.strictEqual(createCalls, 1, `I09(${statusCode}/${mode}/direct=${useDirect}): createCalls MUST be 1`);
          assert.strictEqual(activeWorks().length, 1);
          assert.strictEqual(res.results[0]?.status, "PENDING_VERIFICATION");
          assert.strictEqual(rcpt?.status, "UNVERIFIED");
        }
      }
    }
    console.log("  -> PASS I09 API.");

    // =========================================================================
    // 3. I01 + I16: Identity lock & local/remote active check
    // =========================================================================
    console.log("3. [I01 + I16] Kiểm tra khóa 24-hex ObjectId, same-name, gone-id, inactive & remote-inactive...");
    for (const mode of [
      "stable-id",
      "two-same-name",
      "same-name-new-id",
      "same-name-new-id-clear",
      "inactive",
      "gone-id",
      "remote-inactive",
    ] as const) {
      resetAll();
      approveStudentDraft(rosterSeed[0], mode);
      if (mode.includes("same-name")) {
        studentRepo.upsert({ studentId: stu2Id, classId: classCode, fullName: rosterSeed[0].name, isActive: 1 });
      }
      if (mode === "inactive") {
        studentRepo.upsert({ studentId: stu1Id, classId: classCode, fullName: rosterSeed[0].name, isActive: 0 });
      }
      worksDb.push(makeWork({ studentId: stu2Id, title: "B-original" }));
      installTransport(async (req, forward) => {
        const r = await forward();
        if (req.operationName === "GetClassWriteContext") {
          const raw = JSON.parse(r.body.toString("utf8"));
          const cls = raw.data.classesById;
          if (mode !== "stable-id" && mode !== "inactive" && mode !== "remote-inactive") {
            cls.students.shift();
          }
          if (mode.includes("same-name")) cls.students[0].student.fullName = rosterSeed[0].name;
          if (mode === "two-same-name") cls.students[1].student.fullName = rosterSeed[0].name;
          if (mode === "remote-inactive") cls.students[0].activeInClass = false;
          return withJsonBody(r, raw);
        }
        return r;
      });
      const res: any = mode.endsWith("clear")
        ? await clearSessionSpckViaApi(defaultOpts)
        : await upsertClassSpckViaApi(defaultOpts);
      if (mode === "stable-id") {
        assert.strictEqual(createCalls, 1);
        assert.strictEqual(updateCalls, 0);
        assert.strictEqual(res.results[0]?.status, "VERIFIED");
      } else {
        assert.strictEqual(createCalls, 0, `${mode}: 0 CreateStudentWork`);
        assert.strictEqual(updateCalls, 0, `${mode}: 0 UpdateStudentWork`);
        assert.strictEqual(deleteCalls, 0, `${mode}: 0 DeleteStudentWork`);
        assert.strictEqual(activeWorks().length, 1, `${mode}: B-original MUST stay untouched`);
        assert.strictEqual(activeWorks()[0].latestData.title, "B-original");
      }
    }

    // I01 on uploadSessionCommentsViaApi too
    resetAll();
    const commentSessionId = `${classCode}_SESS_13`;
    db.prepare(
      `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, 13, '2026-12-08')`
    ).run(commentSessionId, classCode, classCode);
    const commentText = "- **Điểm mạnh của học viên:** Học tốt.\n- **Điểm cần cải thiện:** Tập trung hơn.\n- **Lời khuyên:** Luyện tập thêm.";
    sessionFeedbackRepo.upsert({
      classId: classCode,
      sessionId: commentSessionId,
      studentId: stu1Id,
      attendanceStatus: "PRESENT",
      finalText: commentText,
      contentHash: calculateSha256(commentText),
      status: "APPROVED",
    });
    let commentWrites = 0;
    installTransport(async (req, forward) => {
      if (req.operationName === "UpdateSlotComment") {
        commentWrites++;
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ data: { classes: { updateSlotComment: true } } })),
        };
      }
      const r = await forward();
      if (req.operationName === "GetClassWriteContext") {
        const raw = JSON.parse(r.body.toString("utf8"));
        const cls = raw.data.classesById;
        cls.students.shift();
        cls.students[0].student.fullName = rosterSeed[0].name;
        cls.slots[0].studentAttendance = [
          { _id: "att-stu2", status: "PRESENT", comment: "", student: cls.students[0].student, commentByAreas: [] },
        ];
        return withJsonBody(r, raw);
      }
      return r;
    });
    const commentRes = await uploadSessionCommentsViaApi({
      classId: classCode,
      sessionId: commentSessionId,
      studentId: stu1Id,
      lmsClassIdOverride: lmsClassId,
      preferApiWrite: true,
    });
    assert.strictEqual(commentWrites, 0, "I01 comment write MUST be 0 when stable 24-hex ID is missing");
    assert.strictEqual(commentRes.verifiedCount, 0);
    assert.strictEqual(commentRes.failedCount, 1);
    console.log("  -> PASS I01 + I16.");

    // =========================================================================
    // 4. I07: Conflicting two FindAllStudentWorks reads
    // =========================================================================
    console.log("4. [I07] Kiểm tra xung đột giữa 2 lượt đọc FindAllStudentWorks...");
    for (const mode of [
      "stable",
      "between-reads",
      "slot-deleted",
      "primary-during-verify",
      "disappeared-in-slot-read",
    ] as const) {
      resetAll();
      const a = makeWork({ title: "A" });
      const b = makeWork({ title: "B", displayOrder: 1 });
      worksDb.push(a);
      if (mode !== "primary-during-verify") worksDb.push(b);
      approveStudentDraft(rosterSeed[0], mode);
      let mutated = false;
      installTransport(async (req, forward) => {
        const op = req.operationName;
        const slot = req.variables?.classSessionId;
        if (op === "FindAllStudentWorks" && updateCalls === 1 && deleteCalls === 0 && !mutated && slot) {
          if (mode === "between-reads") {
            b.version++;
            b.latestData.title = "B2";
          } else if (mode === "slot-deleted") {
            b.isDeleted = "true";
          } else if (mode === "primary-during-verify") {
            a.version++;
            a.latestData.title = "A2";
          } else if (mode === "disappeared-in-slot-read") {
            const idxB = worksDb.indexOf(b);
            if (idxB >= 0) worksDb.splice(idxB, 1);
          }
          mutated = true;
        }
        return forward();
      });
      const r = await upsertClassSpckViaApi(defaultOpts);
      if (mode === "stable") {
        assert.strictEqual(deleteCalls, 1);
        assert.strictEqual(r.results[0]?.status, "VERIFIED");
      } else {
        assert.strictEqual(deleteCalls, 0, `I07(${mode}): 0 DeleteStudentWork`);
        assert.notStrictEqual(r.results[0]?.status, "VERIFIED", `I07(${mode}): MUST NOT be VERIFIED`);
        assert.strictEqual(spckLmsReceiptRepo.findOne(classCode, stu1Id, 14)?.status, "UNVERIFIED");
      }
    }
    console.log("  -> PASS I07.");

    // =========================================================================
    // 5. I08: Manual clearSessionSpckViaApi per-delete re-fetch & local CAS
    // =========================================================================
    console.log("5. [I08] Kiểm tra clearSessionSpckViaApi đọc lại trước từng lệnh xóa & CAS cục bộ...");
    for (const mode of [
      "clear-normal",
      "clear-other-slot",
      "clear-other-student",
      "clear-new-edit",
      "clear-reapprove",
    ] as const) {
      resetAll();
      const a = makeWork({ title: "A" });
      const b = makeWork({ title: "B", displayOrder: 1 });
      worksDb.push(a, b);
      approveStudentDraft(rosterSeed[0], mode);
      installTransport(async (req, forward) => {
        const r = await forward();
        if (req.operationName === "DeleteStudentWork" && deleteCalls === 1) {
          if (mode === "clear-other-slot") {
            b.classSessionId = slot13Id;
            b.classSessionNumber = 13;
          } else if (mode === "clear-other-student") {
            b.studentId = stu2Id;
          } else if (mode === "clear-new-edit") {
            b.version++;
            b.latestData.title = "B2";
          } else if (mode === "clear-reapprove") {
            approveStudentDraft(rosterSeed[0], "newer");
          }
        }
        return r;
      });
      const res = await clearSessionSpckViaApi(defaultOpts);
      const saved = spckSessionRepo.findOne(classCode, stu1Id, 14);
      if (mode === "clear-normal") {
        assert.strictEqual(res.deletedCount, 2);
        assert.strictEqual(res.aborted, false);
        assert.strictEqual(saved?.draftStatus, "WAITING_APPROVAL");
      } else if (mode === "clear-reapprove") {
        assert.strictEqual(res.deletedCount, 2);
        assert.strictEqual(res.clearedLocalRows, 0);
        assert.strictEqual(saved?.draftStatus, "APPROVED", "I08 clear-reapprove: MUST preserve APPROVED!");
        assert.ok(saved?.projectTitle.includes("SPCK newer"), "I08 clear-reapprove: MUST keep newer title!");
      } else {
        assert.strictEqual(res.deletedCount, 1, `I08(${mode}): only A deleted`);
        assert.strictEqual(res.aborted, true, `I08(${mode}): MUST abort remaining deletes`);
        assert.strictEqual(res.remainingCount, 1);
        assert.strictEqual(b.isDeleted, "false", `I08(${mode}): B MUST NOT be deleted!`);
        assert.strictEqual(saved?.draftStatus, "APPROVED", `I08(${mode}): local status untouched`);
      }
    }
    console.log("  -> PASS I08.");

    // =========================================================================
    // 6. I04 + I17: Session 14 Class Summary CAS, exact readback & scope guard
    // =========================================================================
    console.log("6. [I04 + I17] Kiểm tra CAS Tổng kết Buổi 14, đọc lại slot/toàn văn & chặn unknown-id/summary-disabled...");
    for (const mode of [
      "unknown-id",
      "summary-disabled",
      "same",
      "extra-text",
      "wrong-text",
      "other-slot",
      "stale-start",
      "edit-in-flight",
      "failure-in-flight",
    ] as const) {
      resetAll();
      const first = "Bản đã duyệt";
      const last = "Bản giáo viên sửa mới";
      const other = "Bản đã hủy";
      const saveSum = (v: string) =>
        session14ClassSummaryRepo.saveTeacherDraft({
          classId: classCode,
          title: "Tổng kết",
          bodyText: v,
          summaryHtml: `<p>${v}</p>`,
          approve: true,
        });
      const orig = saveSum(first);
      if (mode === "stale-start") saveSum(last);

      let writes = 0;
      let held = `<p>${other}</p>`;
      let readSlotId = slot14Id;
      installTransport(async (req, forward) => {
        if (req.operationName === "UpdateSlotComment") {
          writes++;
          held = req.variables.payload.summary;
          if (mode === "extra-text") held = `<p>${other}</p>${held}`;
          if (mode === "wrong-text" || mode === "failure-in-flight") held = `<p>${other}</p>`;
          if (mode === "edit-in-flight" || mode === "failure-in-flight") saveSum(last);
          if (mode === "other-slot") readSlotId = "6b3936000000000000009999";
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: Buffer.from(JSON.stringify({ data: { classes: { updateSlotComment: true } } })),
          };
        }
        if (req.operationName === "GetClassWriteContext") {
          const r = await forward();
          const raw = JSON.parse(r.body.toString("utf8"));
          raw.data.classesById.slots[1].summary = held;
          raw.data.classesById.slots[1]._id = readSlotId;
          return withJsonBody(r, raw);
        }
        return forward();
      });

      const res = await uploadSession14EvalViaApi({
        classId: classCode,
        lmsClassIdOverride: lmsClassId,
        ...(mode === "unknown-id"
          ? { studentIds: ["unknown-student"] }
          : mode === "summary-disabled"
            ? { studentIds: [stu1Id], uploadClassSummary: false, classSummaryHtml: orig.summaryHtml }
            : { uploadClassSummary: true, classSummaryHtml: orig.summaryHtml }),
      });
      const savedSum = session14ClassSummaryRepo.findOne(classCode)!;
      if (mode === "unknown-id" || mode === "summary-disabled") {
        assert.strictEqual(writes, 0, `I17(${mode}): 0 UpdateSlotComment writes`);
        assert.strictEqual(savedSum.status, "APPROVED");
      } else if (mode === "same") {
        assert.strictEqual(writes, 1);
        assert.strictEqual(res.classSummaryStatus, "VERIFIED");
        assert.strictEqual(savedSum.status, "VERIFIED");
      } else if (mode === "extra-text" || mode === "wrong-text" || mode === "other-slot") {
        assert.strictEqual(res.classSummaryStatus, "FAILED", `I04(${mode}): MUST NOT verify`);
        assert.strictEqual(savedSum.status, "FAILED");
      } else {
        if (mode === "stale-start") assert.strictEqual(writes, 0, "I04 stale-start: 0 writes");
        assert.strictEqual(res.classSummaryStatus, "FAILED", `I04(${mode}): stale send MUST NOT verify`);
        assert.strictEqual(savedSum.status, "APPROVED", `I04(${mode}): newer APPROVED draft MUST be preserved`);
        assert.strictEqual(savedSum.bodyText, last);
        assert.strictEqual(savedSum.summaryHtml, `<p>${last}</p>`);
      }
    }
    console.log("  -> PASS I04 + I17.");

    // =========================================================================
    // 7. I05 + I06: StudentLetter identity/CAS/content & S14 Demo/comment readback
    // =========================================================================
    console.log("7. [I05 + I06] Kiểm tra StudentLetter (id/studentId/classId/content/CAS) & Demo (grade/id/attendance/comment)...");
    const seedApprovedS14Eval = () => {
      const pre = session14EvalRepo.saveDraft({
        classId: classCode,
        studentId: stu1Id,
        demoRawTotalScore: 4.2,
        demoScores: {
          algorithm: 1.5,
          creativity: 0.9,
          communication: 0.45,
          problemSolving: 0.45,
          computerSkills: 0.9,
        },
        teacherNote: "Hoàn thành tốt.",
      });
      session14EvalRepo.saveDraft({
        classId: classCode,
        studentId: stu1Id,
        learnedFromMindx: `Con đã hoàn thành tốt dự án cuối khóa.\nĐiểm Demo: ${pre.record.demoTotalScore.toFixed(1)}/5.0\nĐiểm Năng lực: ${pre.record.competencyTotalScore.toFixed(2)}/5.0`,
        suggestionsFromMindx: "Con cần thuyết trình tự tin hơn.",
        futureDirection: "Con có thể tiếp tục lên khóa kế tiếp.",
      });
      const apRes = session14EvalRepo.approveDraft(classCode, stu1Id);
      assert.strictEqual(apRes.success, true, `approveDraft failed: ${apRes.error || ""}`);
    };

    for (const mode of [
      "normal",
      "B-letter",
      "wrong-class",
      "missing-letter-owner",
      "wrong-letter-read",
      "stale-letter-body",
      "stale-during-lookup",
      "different-attendance",
      "wrong-slot-id",
      "wrong-demo-grade",
      "wrong-demo-id",
      "stale-comment",
      "empty-comment",
      "same-name",
      "remote-inactive",
    ] as const) {
      resetAll();
      seedApprovedS14Eval();

      let reads = 0;
      let writes = 0;
      let areas: any[] = [];
      let capturedComment = "";
      let sentStudent = "";
      let sentLetterId = "";
      let letter: any =
        mode === "missing-letter-owner"
          ? {
              id: "letter-A",
              status: "DRAFT",
              sourceContent:
                "Hello @studentFullName @learnedFromMindx @suggestionsFromMindx @futureDirection",
              emailTemplateId: "tpl",
              macros: [],
              content: "Old letter",
            }
          : {
              id: mode === "B-letter" ? "letter-B" : "letter-A",
              studentId: mode === "B-letter" || mode === "same-name" ? stu2Id : stu1Id,
              classId: mode === "wrong-class" ? "OTHER" : lmsClassId,
              status: "DRAFT",
              sourceContent:
                "Hello @studentFullName @learnedFromMindx @suggestionsFromMindx @futureDirection",
              emailTemplateId: "tpl",
              macros: [],
              content: "Old letter",
            };

      const answer = (data: any) => ({
        status: 200,
        headers: { "content-type": "application/json" },
        body: Buffer.from(JSON.stringify({ data })),
      });

      installTransport(async (req, forward) => {
        const op = req.operationName;
        if (op === "UpdateSlotComment") {
          const sc = req.variables.payload.studentComment;
          sentStudent = sc.studentId;
          areas = JSON.parse(JSON.stringify(sc.byAreas));
          capturedComment = sc.content;
          writes++;
          if (mode === "wrong-demo-grade") areas[0].grade = 0;
          if (mode === "wrong-demo-id") {
            areas[0].demoQuestions.forEach((q: any, i: number) => {
              q.title = `Other ${i}`;
              q.courseProcessDemoDetailId = `bad-${i}`;
            });
          }
          if (mode === "stale-comment") capturedComment = "Other student";
          if (mode === "empty-comment") capturedComment = "";
          return answer({ classes: { updateSlotComment: true } });
        }
        if (op === "GetClassWriteContext") {
          const r = await forward();
          const raw = JSON.parse(r.body.toString("utf8"));
          const cls = raw.data.classesById;
          const s14 = cls.slots[1];
          if (mode === "same-name") {
            cls.students.shift();
            cls.students[0].student.fullName = rosterSeed[0].name;
          }
          if (mode === "remote-inactive") {
            cls.students[0].activeInClass = false;
          }
          if (writes > 0 && mode === "wrong-slot-id") {
            s14._id = "6b3936000000000000009999";
          }
          s14.studentAttendance = [
            {
              _id: writes > 0 && mode === "different-attendance" ? "att-2" : "att-1",
              status: "PRESENT",
              comment: capturedComment,
              student: cls.students[0].student,
              commentByAreas: areas,
            },
          ];
          return withJsonBody(r, raw);
        }
        if (op === "FindOneByCriteria") {
          reads++;
          if (mode === "stale-during-lookup" && reads === 1) {
            session14EvalRepo.saveDraft({
              classId: classCode,
              studentId: stu1Id,
              futureDirection: "Bản mới cập nhật trong lúc chờ tải thư.",
            });
            assert.strictEqual(session14EvalRepo.approveDraft(classCode, stu1Id).success, true);
          }
          if (mode === "wrong-letter-read" && reads === 2) {
            letter = { ...letter, id: "letter-B", studentId: stu2Id };
          }
          return answer({ findOneByCriteria: letter });
        }
        if (op === "UpdateStudentLetters") {
          sentLetterId = req.variables.payload.id;
          letter = { ...letter, ...req.variables.payload };
          if (mode === "stale-letter-body") letter.content = "<p>Other student</p>";
          return answer({ studentLetters: { update: letter } });
        }
        return forward();
      });

      const res = await uploadSession14EvalViaApi({
        classId: classCode,
        studentIds: [stu1Id],
        uploadClassSummary: false,
        lmsClassIdOverride: lmsClassId,
      });
      const savedEval = session14EvalRepo.findOne(classCode, stu1Id)!;
      if (mode === "normal") {
        assert.strictEqual(res.verifiedCount, 1);
        assert.strictEqual(savedEval.status, "VERIFIED");
      } else if (mode === "same-name" || mode === "remote-inactive") {
        assert.strictEqual(sentStudent, "", `${mode}: MUST NOT write UpdateSlotComment`);
        assert.strictEqual(sentLetterId, "", `${mode}: MUST NOT write UpdateStudentLetters`);
        assert.strictEqual(res.verifiedCount, 0);
      } else if (mode === "B-letter" || mode === "wrong-class" || mode === "missing-letter-owner") {
        assert.strictEqual(sentLetterId, "", `${mode}: MUST block UpdateStudentLetters`);
        assert.strictEqual(res.verifiedCount, 0);
        assert.strictEqual(savedEval.status, "FAILED");
      } else if (mode === "stale-during-lookup") {
        assert.strictEqual(sentLetterId, "", "stale-during-lookup: MUST block UpdateStudentLetters");
        assert.strictEqual(res.verifiedCount, 0);
        assert.strictEqual(savedEval.status, "APPROVED", "stale-during-lookup: MUST keep newer APPROVED eval");
        assert.strictEqual(savedEval.futureDirection, "Bản mới cập nhật trong lúc chờ tải thư.");
      } else {
        assert.strictEqual(res.verifiedCount, 0, `${mode}: MUST NOT mark VERIFIED`);
        assert.strictEqual(savedEval.status, "FAILED", `${mode}: localStatus MUST be FAILED`);
      }
    }
    console.log("  -> PASS I05 + I06.");

    console.log("\n=== ALL AUDIT v3.9.36 LMS CORE TESTS PASSED (I01, I04, I05, I06, I07, I08, I09, I16, I17)! ===");
  } finally {
    setLmsHttpTransportForTest(null);
    setLmsBootstrapHandlerForTest(null);
    server.close();
    closeDb();
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  }
}

run().catch((err) => {
  console.error("AUDIT v3.9.36 LMS CORE TEST FAILED:", err);
  process.exit(1);
});
