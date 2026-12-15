/**
 * MINDX AUTOMATION BOT - AUDIT v3.9.32 REGRESSION SUITE FOR LMS & MODAL (F04, F05, F06, F07)
 * 100% isolated in `os.tmpdir()` (zero mutations to live `data/mindx_bot.db` or repo files):
 * - F04: Strict pre-exec auth rejection (reject non-JSON HTML 401/403 & mixed error arrays; keep JSON 401/403 controls).
 * - F05: Strict `classId` & identity verification on initial read, mutation response, Read-after-Write, and clear API.
 * - F06: Reorder duplicate cleanup — verify primary work A via Read-after-Write BEFORE deleting duplicate B.
 * - F07: Case-preserving URL path/query/hash normalization, bidirectional modal checks (links/names/videos/files/deleted),
 *        and fail-closed `modal-no-reopen` preserving UNVERIFIED receipt.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const ROOT = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3933-lms-test-"));
const tempConfigDir = path.join(tempRoot, "config");
const tempSpckDir = path.join(tempRoot, "spck_student");
const tempRoleDir = path.join(tempRoot, "role-state");

fs.mkdirSync(tempConfigDir, { recursive: true });
fs.mkdirSync(tempSpckDir, { recursive: true });
fs.mkdirSync(tempRoleDir, { recursive: true });

const defaultThumbSrc = path.join(ROOT, "data", "config", "default-spck-thumbnail.png");
const tempThumbPath = path.join(tempSpckDir, "thumb.png");
fs.copyFileSync(defaultThumbSrc, path.join(tempConfigDir, "default-spck-thumbnail.png"));
fs.copyFileSync(defaultThumbSrc, tempThumbPath);

process.env.MINDX_DB_PATH = path.join(tempRoot, "mindx_v3933_lms.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = tempRoleDir;
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.LMS_USERNAME = "teacher_v3933@mindx.edu.vn";
process.env.GEMINI_API_KEY = "AIzaDummyTestKeyV3933_NeverLive";
process.env.MINDX_LMS_API_WRITE = "true";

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
    closeDb,
    getDb,
    spckLmsReceiptRepo,
    spckSessionRepo,
    spckUploadRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const lmsHttpMod = await import("../src/lib/lms/lms-http-client");
  const {
    isDefinitePreExecAuthRejection,
    setLmsBootstrapHandlerForTest,
    setLmsHttpTransportForTest,
  } = lmsHttpMod;
  const {
    clearSessionSpckViaApi,
    isLmsStudentWorkDeleted,
    normalizeSpckUrlPreservingPathCase,
    upsertClassSpckViaApi,
  } = await import("../src/lib/lms/lms-write-client");
  const { SpckUploader } = await import("../src/lib/playwright/spck-uploader");
  const { authService } = await import("../src/lib/playwright/auth");
  const { LmsHelpers } = await import("../src/lib/playwright/lms-helpers");

  // =========================================================================
  // 1. Direct Unit Tests for F04 & F07 helpers
  // =========================================================================
  console.log("1. [Unit] Kiểm tra isDefinitePreExecAuthRejection (F04) & normalizeSpckUrlPreservingPathCase (F07)...");

  // F04: Non-JSON / HTML / empty / mixed error arrays MUST NEVER return true
  assert.strictEqual(isDefinitePreExecAuthRejection(401, null), false, "HTML/null 401 must be false");
  assert.strictEqual(isDefinitePreExecAuthRejection(403, null), false, "HTML/null 403 must be false");
  assert.strictEqual(isDefinitePreExecAuthRejection(401, "<html>401</html>"), false, "string 401 must be false");
  assert.strictEqual(isDefinitePreExecAuthRejection(403, []), false, "array 403 must be false");
  assert.strictEqual(isDefinitePreExecAuthRejection(401, {}), false, "empty JSON object 401 must be false");
  assert.strictEqual(
    isDefinitePreExecAuthRejection(200, {
      data: { studentWorks: { create: null } },
      errors: [
        {
          message: "Write completed but field could not be returned",
          extensions: { code: "INTERNAL_SERVER_ERROR" },
          path: ["studentWorks", "create"],
        },
        { message: "Unauthorized", extensions: { code: "UNAUTHENTICATED" } },
      ],
    }),
    false,
    "HTTP 200 mixed INTERNAL_SERVER_ERROR + UNAUTHENTICATED must be false"
  );
  assert.strictEqual(
    isDefinitePreExecAuthRejection(401, {
      data: null,
      errors: [
        { message: "Database timeout", extensions: { code: "INTERNAL_SERVER_ERROR" } },
        { message: "Unauthorized", extensions: { code: "UNAUTHENTICATED" } },
      ],
    }),
    false,
    "HTTP 401 mixed non-auth + auth error array must be false"
  );
  assert.strictEqual(
    isDefinitePreExecAuthRejection(200, {
      data: null,
      errors: [{ message: "Unauthorized", extensions: { code: "INTERNAL_SERVER_ERROR" } }],
    }),
    false,
    "INTERNAL_SERVER_ERROR code must not be misclassified as pre-exec auth"
  );

  // F04: Legitimate JSON pre-exec auth rejections MUST still return true
  assert.strictEqual(
    isDefinitePreExecAuthRejection(401, {
      data: null,
      errors: [{ message: "Unauthorized", extensions: { code: "UNAUTHENTICATED" } }],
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
  assert.strictEqual(
    isDefinitePreExecAuthRejection(401, {
      data: null,
      errors: [{ message: "Unauthorized" }],
    }),
    true
  );
  assert.strictEqual(
    isDefinitePreExecAuthRejection(401, { message: "Unauthorized" }),
    true
  );

  // F07: URL normalization preserves path/query/hash case while lowercasing scheme & host
  assert.strictEqual(
    normalizeSpckUrlPreservingPathCase("HTTPS://GX.GAMES/games/v3933-demo/"),
    "https://gx.games/games/v3933-demo"
  );
  assert.notStrictEqual(
    normalizeSpckUrlPreservingPathCase("https://gx.games/games/v3933-demo/"),
    normalizeSpckUrlPreservingPathCase("https://gx.games/games/V3933-DEMO/"),
    "Path case MUST be preserved"
  );
  assert.notStrictEqual(
    normalizeSpckUrlPreservingPathCase("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
    normalizeSpckUrlPreservingPathCase("https://www.youtube.com/watch?v=dqw4w9wgxcq"),
    "Query parameter case (YouTube ID) MUST be preserved"
  );
  assert.strictEqual(isLmsStudentWorkDeleted({ isDeleted: "true" }), true);
  assert.strictEqual(isLmsStudentWorkDeleted({ isDeleted: true }), true);
  assert.strictEqual(isLmsStudentWorkDeleted({ isDeleted: "false" }), false);
  console.log("  -> PASS Unit checks.");

  // =========================================================================
  // 2. Seed Local Mock LMS GraphQL + CDN Server
  // =========================================================================
  const classCode = "VT-C4K-V3933";
  const lmsClassId = "6b3933000000000000000001";
  const slot14Id = "6b3933000000000000000014";
  const stuId = "6b3933000000000000000101";
  const wrongClassId = "6b3999000000000000000bad";
  const wrongStuId = "6b3999000000000000000bbb";

  const db = getDb();
  db.prepare(
    `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, 14, '2026-12-15')`
  ).run(slot14Id, classCode, classCode);
  studentRepo.upsert({
    classId: classCode,
    studentId: stuId,
    fullName: "Nguyễn Minh Khôi",
    isActive: 1,
  });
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
    title: string;
    displayOrder?: number;
    isDeleted?: string;
  }) => ({
    id: opts.id || `6b393300000000000000aa${String(seq++).padStart(2, "0")}`,
    status: "SUBMITTED",
    studentId: opts.studentId ?? stuId,
    classSessionId: slot14Id,
    classSessionNumber: 14,
    classId: opts.classId ?? lmsClassId,
    version: 1,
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
  });

  const activeWorks = () => worksDb.filter((w) => !isLmsStudentWorkDeleted(w));

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "POST" && u.pathname === "/api/v1/resources") {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const hash = crypto.createHash("sha256").update(Buffer.concat(chunks)).digest("hex").slice(0, 12);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            url: `https://resources.mindx.edu.vn/api/v1/resources/v3933_${hash}.png`,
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
                  students: [{ student: { id: stuId, fullName: "Nguyễn Minh Khôi" }, activeInClass: true }],
                  slots: [{ _id: slot14Id, index: 13, number: 14, date: "2026-12-15", studentAttendance: [] }],
                },
              },
            })
          );
          return;
        }
        if (op === "FindAllStudentWorks") {
          const rows = worksDb
            .filter((w) => (!vars.studentId || w.studentId === vars.studentId))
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
            title: p.latestData?.title || "",
          });
          w.latestData = JSON.parse(JSON.stringify(p.latestData || {}));
          worksDb.push(w);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { studentWorks: { create: JSON.parse(JSON.stringify(w)) } } }));
          return;
        }
        if (op === "UpdateStudentWork") {
          updateCalls++;
          const outer = vars.payload || {};
          const inner = outer.payload || {};
          const target = worksDb.find((w) => w.id === outer.id);
          if (target) {
            target.latestData = JSON.parse(JSON.stringify(inner.latestData || {}));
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
              data: { studentWorks: { del: { id: target ? target.id : "", isDeleted: "true" } } },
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
              id_token: makeJwt(process.env.LMS_USERNAME!, "uid_v3933"),
              refresh_token: "mockRefreshV3933",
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
    userId: "uid_v3933",
    firebaseApiKey: "AIzaDummyV3933",
    idToken: makeJwt(process.env.LMS_USERNAME!, "uid_v3933"),
    refreshToken: "mockRefreshV3933",
    expiresAtMs: Date.now() + 3600_000,
    updatedAt: new Date().toISOString(),
  }));

  const approveDraft = (tag: string, relatedLinks = [{ name: "Chơi game", url: "https://gx.games/games/v3933-demo/" }]) => {
    spckSessionRepo.saveSessionDraft({
      classId: classCode,
      studentId: stuId,
      sessionNumber: 14,
      localFolderPath: tempSpckDir,
      isConfirmedByTeacher: 1,
      projectTitle: `SPCK ${tag} (Buổi 14)`,
      thumbnailPath: tempThumbPath,
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: JSON.stringify(relatedLinks),
      teacherComment: `- **Điểm mạnh của học viên:** Hoàn thành tốt (${tag}).\n- **Điểm cần cải thiện:** Kiểm thử kỹ hơn.\n- **Lời khuyên:** Tiếp tục phát huy.`,
      draftStatus: "WAITING_APPROVAL",
      updateSharedPool: true,
    });
    const ap = spckSessionRepo.approveSessionDraft(classCode, stuId, 14);
    assert.strictEqual(ap.success, true);
    return ap.record;
  };

  const resetCase = () => {
    worksDb.length = 0;
    createCalls = updateCalls = deleteCalls = 0;
    spckSessionRepo.clearSessionSubmissionHistory(classCode, stuId, 14, { clearUnverifiedReceipt: true });
  };

  const defaultOpts = {
    classId: classCode,
    sessionNumber: 14,
    studentIds: [stuId],
    lmsClassIdOverride: lmsClassId,
    uploadEndpoint: uploadUrl,
  };
  const directOpts = { ...defaultOpts, graphqlEndpoint: gqlUrl };

  try {
    // =========================================================================
    // 2. F04 API Tests (auth401-html, auth403-html-direct, auth200-mixed, control)
    // =========================================================================
    console.log("2. [F04] Kiểm tra không retry mutation với HTML 401/403 & HTTP 200 lỗi trộn...");
    for (const mode of ["auth401-html", "auth403-html-direct", "auth200-mixed"] as const) {
      resetCase();
      approveDraft(mode);
      installTransport(async (req, forward) => {
        const res = await forward();
        if (req.operationName === "CreateStudentWork" && createCalls === 1) {
          if (mode === "auth401-html") {
            return { ...res, status: 401, body: Buffer.from("<html>401 upstream</html>") };
          }
          if (mode === "auth403-html-direct") {
            return { ...res, status: 403, body: Buffer.from("<html>403 upstream</html>") };
          }
          return withJsonBody(res, {
            data: { studentWorks: { create: null } },
            errors: [
              {
                message: "Write completed but field could not be returned",
                extensions: { code: "INTERNAL_SERVER_ERROR" },
                path: ["studentWorks", "create"],
              },
              { message: "Unauthorized", extensions: { code: "UNAUTHENTICATED" } },
            ],
          });
        }
        return res;
      });
      const r = await upsertClassSpckViaApi(mode.endsWith("direct") ? directOpts : defaultOpts);
      const rcpt = spckLmsReceiptRepo.findOne(classCode, stuId, 14);
      assert.strictEqual(createCalls, 1, `F04(${mode}): chỉ được tạo 1 lần`);
      assert.strictEqual(activeWorks().length, 1, `F04(${mode}): trên LMS chỉ có đúng 1 bài`);
      assert.strictEqual(r.results[0]?.status, "PENDING_VERIFICATION", `F04(${mode}): phải chờ đối chiếu`);
      assert.strictEqual(rcpt?.status, "UNVERIFIED", `F04(${mode}): phải giữ biên nhận UNVERIFIED`);
    }
    console.log("  -> PASS F04.");

    // =========================================================================
    // 3. F05 API Tests (wrong-class-before, wrong-class-read, wrong-class-create, wrong-class-clear)
    // =========================================================================
    console.log("3. [F05] Kiểm tra đối chiếu classId ở đọc đầu, phản hồi ghi, Read-after-Write & xóa buổi...");

    // wrong-class-before
    resetCase();
    worksDb.push(makeWork({ id: "6b39330500000000000000a1", title: "Old" }));
    approveDraft("wrong_class_before");
    installTransport(async (req, forward) => {
      const res = await forward();
      if (req.operationName === "FindAllStudentWorks") {
        const obj = JSON.parse(res.body.toString("utf8"));
        for (const row of obj.data.findAllStudentWorks.data) row.classId = wrongClassId;
        return withJsonBody(res, obj);
      }
      return res;
    });
    const resWrongBefore = await upsertClassSpckViaApi(defaultOpts);
    assert.strictEqual(createCalls, 0, "F05 wrong-class-before: 0 create");
    assert.strictEqual(updateCalls, 0, "F05 wrong-class-before: 0 update");
    assert.notStrictEqual(resWrongBefore.results[0]?.status, "VERIFIED");

    // wrong-class-read
    resetCase();
    approveDraft("wrong_class_read");
    installTransport(async (req, forward) => {
      const res = await forward();
      if (req.operationName === "FindAllStudentWorks" && createCalls > 0) {
        const obj = JSON.parse(res.body.toString("utf8"));
        for (const row of obj.data.findAllStudentWorks.data) row.classId = wrongClassId;
        return withJsonBody(res, obj);
      }
      return res;
    });
    const resWrongRead = await upsertClassSpckViaApi(defaultOpts);
    assert.strictEqual(createCalls, 1);
    assert.strictEqual(resWrongRead.results[0]?.status, "PENDING_VERIFICATION");
    assert.strictEqual(spckLmsReceiptRepo.findOne(classCode, stuId, 14)?.status, "UNVERIFIED");

    // wrong-class-create-response
    resetCase();
    approveDraft("wrong_class_create_resp");
    installTransport(async (req, forward) => {
      const res = await forward();
      if (req.operationName === "CreateStudentWork") {
        const obj = JSON.parse(res.body.toString("utf8"));
        obj.data.studentWorks.create.classId = wrongClassId;
        return withJsonBody(res, obj);
      }
      return res;
    });
    const resWrongCreate = await upsertClassSpckViaApi(defaultOpts);
    assert.strictEqual(resWrongCreate.results[0]?.status, "PENDING_VERIFICATION");
    assert.strictEqual(spckLmsReceiptRepo.findOne(classCode, stuId, 14)?.status, "UNVERIFIED");
    assert.strictEqual(spckLmsReceiptRepo.findOne(classCode, stuId, 14)?.lmsWorkId, "");

    // wrong-class-clear
    resetCase();
    worksDb.push(makeWork({ id: "6b39330500000000000000c1", title: "OtherClassWork" }));
    installTransport(async (req, forward) => {
      const res = await forward();
      if (req.operationName === "FindAllStudentWorks") {
        const obj = JSON.parse(res.body.toString("utf8"));
        for (const row of obj.data.findAllStudentWorks.data) row.classId = wrongClassId;
        return withJsonBody(res, obj);
      }
      return res;
    });
    await assert.rejects(() => clearSessionSpckViaApi(defaultOpts), /mã lớp LMS/i);
    assert.strictEqual(deleteCalls, 0, "F05 wrong-class-clear: 0 deletes");
    console.log("  -> PASS F05.");

    // =========================================================================
    // 4. F06 API Tests (dup-control order, dup-content, dup-owner, dup-different-read)
    // =========================================================================
    console.log("4. [F06] Kiểm tra hậu kiểm bản chính A trước khi xóa bản trùng B...");
    const idA = "6b39330600000000000000a1";
    const idB = "6b39330600000000000000b2";

    for (const mode of ["dup-control", "dup-content", "dup-content-readback-only", "dup-owner", "dup-different-read"] as const) {
      resetCase();
      worksDb.push(
        makeWork({ id: idA, title: "A", displayOrder: 0 }),
        makeWork({ id: idB, title: "B", displayOrder: 1 })
      );
      approveDraft(mode);
      const ev: string[] = [];
      installTransport(async (req, forward) => {
        ev.push(req.operationName);
        const res = await forward();
        const obj = JSON.parse(res.body.toString("utf8"));
        if (req.operationName === "UpdateStudentWork") {
          if (mode === "dup-content") {
            obj.data.studentWorks.update.latestData.title = "INCORRECT";
            activeWorks()[0].latestData.title = "INCORRECT";
          } else if (mode === "dup-content-readback-only") {
            delete obj.data.studentWorks.update.latestData;
            activeWorks()[0].latestData.title = "TAMPERED_ON_READBACK";
          } else if (mode === "dup-owner") {
            obj.data.studentWorks.update.studentId = wrongStuId;
          }
          return withJsonBody(res, obj);
        }
        if (req.operationName === "FindAllStudentWorks" && updateCalls > 0 && mode === "dup-different-read") {
          const rows = obj.data.findAllStudentWorks.data;
          if (rows.length > 0) rows[0].id = "6b3999000000000000000bad";
          return withJsonBody(res, obj);
        }
        return res;
      });

      const r = await upsertClassSpckViaApi(defaultOpts);
      const rcpt = spckLmsReceiptRepo.findOne(classCode, stuId, 14);
      if (mode === "dup-control") {
        assert.strictEqual(r.results[0]?.status, "VERIFIED");
        assert.strictEqual(rcpt?.status, "VERIFIED");
        assert.strictEqual(deleteCalls, 1);
        assert.strictEqual(activeWorks().length, 1);
        const updIdx = ev.indexOf("UpdateStudentWork");
        const delIdx = ev.indexOf("DeleteStudentWork");
        const readBetween = ev.slice(updIdx + 1, delIdx).filter((e) => e === "FindAllStudentWorks").length;
        const readAfter = ev.slice(delIdx + 1).filter((e) => e === "FindAllStudentWorks").length;
        assert.ok(readBetween >= 1, `F06 dup-control: phải đọc đối chiếu A trước khi xóa B! ev=${JSON.stringify(ev)}`);
        assert.ok(readAfter >= 1, `F06 dup-control: phải đọc đối chiếu sau khi xóa B! ev=${JSON.stringify(ev)}`);
      } else {
        assert.strictEqual(deleteCalls, 0, `F06(${mode}): tuyệt đối 0 DeleteStudentWork khi bản chính A chưa hợp lệ!`);
        assert.strictEqual(activeWorks().length, 2, `F06(${mode}): cả A và B phải còn nguyên trên LMS!`);
        assert.strictEqual(r.results[0]?.status, "PENDING_VERIFICATION");
        assert.strictEqual(rcpt?.status, "UNVERIFIED");
      }
    }
    console.log("  -> PASS F06.");

    // =========================================================================
    // 5. F07 API case-url + Modal 9-case matrix + Modal HTML 401
    // =========================================================================
    console.log("5. [F07] Kiểm tra case-url API & ma trận 9 kịch bản Modal + HTML 401...");

    // API case-url
    resetCase();
    approveDraft("case_url_api");
    installTransport(async (req, forward) => {
      const res = await forward();
      if (req.operationName === "CreateStudentWork" && createCalls === 1) {
        activeWorks()[0].latestData.relatedUrls[0].url = "https://gx.games/games/V3933-DEMO/";
      }
      return res;
    });
    const resCaseApi = await upsertClassSpckViaApi(defaultOpts);
    assert.strictEqual(resCaseApi.results[0]?.status, "FAILED");
    assert.strictEqual(spckLmsReceiptRepo.findOne(classCode, stuId, 14)?.status, "UNVERIFIED");
    installTransport(async (_req, forward) => forward());

    // Modal tests
    const origEnsureAuth = authService.ensureAuthenticated.bind(authService);
    const origOpenDrawer = LmsHelpers.openClassDrawer;
    const origSwitchTab = LmsHelpers.switchDrawerTab;
    try {
      (authService as any).ensureAuthenticated = async () => {};
      (LmsHelpers as any).openClassDrawer = async () => {};
      (LmsHelpers as any).switchDrawerTab = async () => {};

      const aidM = "6b39330700000000000000a1";
      const modalModes = [
        "modal-control",
        "modal-no-reopen",
        "modal-case",
        "modal-extra",
        "modal-name",
        "modal-deleted",
        "modal-removed",
        "modal-stale-files",
        "modal-wrong-video",
        "modal-html-401",
      ] as const;

      for (const mMode of modalModes) {
        resetCase();
        const sess = approveDraft(
          mMode,
          mMode === "modal-removed" ? [] : [{ name: "Chơi game", url: "https://gx.games/games/v3933-a07/" }]
        );
        let openFlag = false;
        let responded = false;
        const makeLoc = (opts: any): any => {
          const rc = () => (typeof opts.count === "function" ? opts.count() : opts.count ?? 1);
          const rv = () => (typeof opts.visible === "function" ? opts.visible() : opts.visible ?? true);
          const loc: any = {
            count: async () => rc(),
            first: () => loc,
            last: () => loc,
            nth: () => loc,
            isVisible: async () => (mMode === "modal-no-reopen" && responded ? false : rv()),
            isEnabled: async () => opts.enabled ?? true,
            waitFor: async () => {
              if (mMode === "modal-no-reopen" && responded) throw new Error("modal unavailable");
            },
            click: async () => {
              if (opts.onClick) opts.onClick();
            },
            fill: async () => {},
            clear: async () => {},
            press: async () => {},
            setInputFiles: async () => {},
            scrollIntoViewIfNeeded: async () => {},
            innerText: async () => opts.text ?? "Nguyễn Minh Khôi",
            textContent: async () => opts.text ?? "Nguyễn Minh Khôi",
            inputValue: async () => opts.inputVal ?? "",
            getAttribute: async (n: string) => (n === "class" ? opts.attrClass ?? "active" : ""),
            evaluate: async () => true,
            locator: (sel: string) => {
              if (sel.includes("0?2") || sel.includes("02")) return makeLoc({ visible: false, count: 0 });
              if (sel.includes("Sản phẩm của học sinh") || sel.includes("Sản phẩm học viên")) {
                return makeLoc({ visible: true, count: 1, onClick: () => { openFlag = true; } });
              }
              if (sel.includes("Xem chi tiết") || sel.includes("Thêm sản phẩm") || sel.includes("add")) {
                return makeLoc({ visible: false, count: 0 });
              }
              if (sel.includes('type="file"')) return makeLoc({ visible: true, count: 1 });
              if (sel.includes("youtube") || sel.includes("video")) return makeLoc({ visible: false, count: 0 });
              if (sel.includes("input#title") || sel.includes('name="title"') || sel.includes("Tiêu đề")) {
                return makeLoc({ visible: true, count: 1, inputVal: sess.projectTitle });
              }
              if (sel.includes("textarea") || sel.includes("comment") || sel.includes("Nhận xét")) {
                return makeLoc({ visible: true, count: 1, inputVal: sess.teacherComment });
              }
              if (sel.includes("Lưu") || sel.includes("Save") || sel.includes("submit")) {
                return makeLoc({ visible: true, count: 1, enabled: true });
              }
              return makeLoc({ visible: true, count: 1, text: "Nguyễn Minh Khôi" });
            },
          };
          return loc;
        };

        const fakePage: any = {
          url: () => "https://lms.mindx.edu.vn/admin/classes",
          goto: async () => {},
          locator: (sel: string) => {
            if (
              sel.includes("data-student-id") ||
              sel.includes("data-studentid") ||
              sel.includes("MuiSnackbar") ||
              sel.includes("toast") ||
              sel.includes("Forbidden") ||
              sel.includes("MuiAlert") ||
              sel.includes("tab-spck") ||
              sel.includes("Sản phẩm cuối khóa")
            ) {
              return makeLoc({ visible: false, count: 0 });
            }
            if (sel.includes("MuiDialog-root") || sel.includes('role="dialog"') || sel.includes("MuiDialog-paper")) {
              return makeLoc({ visible: () => openFlag, count: () => (openFlag ? 1 : 0), text: "Nguyễn Minh Khôi" });
            }
            return makeLoc({ visible: true, count: 1, text: "Nguyễn Minh Khôi", attrClass: "active" });
          },
          waitForResponse: async (pred: any) => {
            const thumbResp = {
              status: () => 200,
              url: () => "https://resources.mindx.edu.vn/api/v1/resources",
              request: () => ({ method: () => "POST", postData: () => "" }),
              json: async () => ({
                url: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-v3933.png",
              }),
            };
            if (pred(thumbResp)) return thumbResp;
            responded = true;
            const reqBody = {
              operationName: "UpdateStudentWork",
              variables: {
                payload: {
                  id: aidM,
                  payload: { classId: lmsClassId, classSessionId: slot14Id, classSessionNumber: 14, studentId: stuId },
                },
              },
            };
            const saveResp =
              mMode === "modal-html-401"
                ? {
                    status: () => 401,
                    url: () => "https://lms-api.mindx.edu.vn/",
                    request: () => ({ method: () => "POST", postData: () => JSON.stringify(reqBody), postDataJSON: () => reqBody }),
                    json: async () => {
                      throw new SyntaxError("Unexpected token '<'");
                    },
                  }
                : {
                    status: () => 200,
                    url: () => "https://lms-api.mindx.edu.vn/",
                    request: () => ({ method: () => "POST", postData: () => JSON.stringify(reqBody), postDataJSON: () => reqBody }),
                    json: async () => ({
                      data: {
                        studentWorks: {
                          update: {
                            id: aidM,
                            isDeleted: mMode === "modal-deleted" ? "true" : "false",
                            studentId: stuId,
                            classId: lmsClassId,
                            classSessionId: slot14Id,
                            classSessionNumber: 14,
                            latestData: {
                              title: sess.projectTitle,
                              comment: sess.teacherComment,
                              thumbnail: { url: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-v3933.png" },
                              relatedUrls: [
                                {
                                  name: mMode === "modal-name" ? "Other" : "Chơi game",
                                  url:
                                    mMode === "modal-case"
                                      ? "https://gx.games/games/V3933-A07/"
                                      : "https://gx.games/games/v3933-a07/",
                                },
                                ...(mMode === "modal-extra"
                                  ? [{ name: "Extra", url: "https://example.org/unapproved" }]
                                  : []),
                              ],
                              ...(mMode === "modal-stale-files"
                                ? {
                                    attachmentUrls: ["https://example.org/old.zip"],
                                    imageUrl: ["https://example.org/old.png"],
                                  }
                                : {}),
                              ...(mMode === "modal-wrong-video"
                                ? { videoUrls: ["https://www.youtube.com/watch?v=aaaaaaaaaaa"] }
                                : {}),
                            },
                          },
                        },
                      },
                    }),
                  };
            assert.strictEqual(pred(saveResp), true);
            return saveResp;
          },
          waitForTimeout: async () => {},
          keyboard: { press: async (k: string) => { if (k === "Escape") openFlag = false; } },
          on: () => {},
          off: () => {},
        };

        const modalRes = await SpckUploader.runUploadInternal({
          classId: classCode,
          sessionNumber: 14,
          studentIds: [stuId],
          forcePlaywright: true,
          customPage: fakePage,
        });
        const rcpt = spckLmsReceiptRepo.findOne(classCode, stuId, 14);
        if (mMode === "modal-control") {
          assert.strictEqual(modalRes.results[0]?.status, "VERIFIED");
          assert.strictEqual(rcpt?.status, "VERIFIED");
        } else {
          assert.notStrictEqual(modalRes.results[0]?.status, "VERIFIED", `F07(${mMode}): cấm chốt VERIFIED!`);
          assert.strictEqual(rcpt?.status, "UNVERIFIED", `F07(${mMode}): biên nhận phải giữ UNVERIFIED!`);
        }
      }
    } finally {
      (authService as any).ensureAuthenticated = origEnsureAuth;
      (LmsHelpers as any).openClassDrawer = origOpenDrawer;
      (LmsHelpers as any).switchDrawerTab = origSwitchTab;
    }
    console.log("  -> PASS F07 Modal matrix.");

    // =========================================================================
    // 6. Real Chromium E2E: F07 `chromium-extra` rejection + valid reused-modal control
    // =========================================================================
    console.log("6. [F07 Chromium E2E] Kiểm tra Chromium thật từ chối chromium-extra & chấp nhận bản hợp lệ...");
    {
      const { chromium } = await import("playwright");
      const findFallbackChromeExe = (): string | undefined => {
        const candidates = [
          "/usr/bin/google-chrome-stable",
          "/usr/bin/google-chrome",
          "/opt/google/chrome/google-chrome",
        ];
        if (fs.existsSync("/opt/ms-playwright")) {
          for (const entry of fs.readdirSync("/opt/ms-playwright")) {
            if (entry.startsWith("chromium-")) {
              candidates.unshift(
                path.join("/opt/ms-playwright", entry, "chrome-linux64", "chrome")
              );
            }
          }
        }
        return candidates.find((p) => fs.existsSync(p));
      };

      let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
      try {
        browser = await chromium.launch({ headless: true });
      } catch {
        const fallbackExe = findFallbackChromeExe();
        if (fallbackExe) {
          browser = await chromium.launch({ headless: true, executablePath: fallbackExe });
        }
      }
      assert.ok(browser, "Chromium binary must be launchable for F07 Chromium E2E check!");

      const keepDriveUrl = "https://drive.google.com/drive/folders/DRIVE_V3933_CASE_AaBb123";
      const keepYtUrl = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
      const staleOldUrl = "https://old-demo.example.com/v1";
      const newPagesUrl = "https://mindx.github.io/v3933/DemoApp/";
      const thumbSha = crypto.createHash("sha256").update(fs.readFileSync(tempThumbPath)).digest("hex");
      const uploadedThumbUrl = `https://resources.mindx.edu.vn/thumb-v3933-uploaded.png`;

      let tamperResponseMode: "none" | "chromium-extra" = "none";
      const modalServer = http.createServer((req, res) => {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        if (u.pathname === "/mock-lms-e2e") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!DOCTYPE html><html><body>
            <div class="MuiDrawer-paper MuiDrawer-paperAnchorRight" aria-labelledby="class-detail">
              <h2>${classCode}</h2>
              <div id="class-comments-slot-carousel-13" class="active"><div class="info-container">Buổi 14</div></div>
              <div class="comment-list-table"><table><tbody>
                <tr>
                  <td><span class="name-display">Nguyễn Minh Khôi</span></td>
                  <td><button type="button" id="btn-open-spck">Sản phẩm của học sinh</button></td>
                </tr>
              </tbody></table></div>
            </div>
            <div class="MuiDialog-root" id="spck-dialog-root" style="display:none;">
              <div class="MuiDialog-paper" role="dialog">
                <h2>Nguyễn Minh Khôi</h2>
                <button type="button" id="btn-expand-detail">Xem chi tiết</button>
                <input id="title" name="title" value="Old Title" />
                <div>
                  <img id="modal-thumb" src="https://resources.mindx.edu.vn/old-thumb.png" width="160" height="90" />
                  <button type="button" id="btn-change-thumb">Thay ảnh</button>
                  <input type="file" id="thumb-input" accept="image/*" style="display:none;" />
                </div>
                <div id="yt-list">
                  <div class="yt-row"><a href="${keepYtUrl}">Video Demo</a><button type="button" class="btn-del-yt">✕</button></div>
                </div>
                <div class="yt-add-wrap">
                  <div class="MuiFormControl-root"><input id="inputYoutube" placeholder="Nhập đường dẫn YouTube" /></div>
                  <button type="button" id="btn-add-yt">+ Thêm</button>
                </div>
                <div class="rel-add-wrap">
                  <input id="inputRelativeUrlName" placeholder="Đặt tên đường dẫn" />
                  <input id="inputRelativeUrl" placeholder="Nhập đường dẫn" />
                  <button type="button" id="btn-add-rel">+ Thêm</button>
                </div>
                <div id="rel-list">
                  <div class="rel-row"><a href="${staleOldUrl}">Link cũ</a><button type="button" class="btn-del-rel">✕</button></div>
                  <div class="rel-row"><a href="${keepDriveUrl}">Link Drive</a><button type="button" class="btn-del-rel">✕</button></div>
                </div>
                <textarea id="comment" name="comment">Old comment</textarea>
                <button type="submit" id="btn-save">Save</button>
              </div>
            </div>
            <script>
              document.getElementById('btn-open-spck').onclick = () => { document.getElementById('spck-dialog-root').style.display = 'block'; };
              document.addEventListener('keydown', (e) => { if (e.key === 'Escape') document.getElementById('spck-dialog-root').style.display = 'none'; });
              document.getElementById('btn-change-thumb').onclick = () => document.getElementById('thumb-input').click();
              document.getElementById('thumb-input').onchange = async () => {
                const r = await fetch('https://resources.mindx.edu.vn/upload', { method: 'POST', body: 'thumb' });
                const d = await r.json();
                document.getElementById('modal-thumb').src = d.url || ${JSON.stringify(uploadedThumbUrl)};
              };
              document.getElementById('btn-add-rel').onclick = () => {
                const name = document.getElementById('inputRelativeUrlName').value;
                const url = document.getElementById('inputRelativeUrl').value;
                const row = document.createElement('div');
                row.className = 'rel-row';
                row.innerHTML = '<a href="' + url + '">' + name + '</a><button type="button" class="btn-del-rel">✕</button>';
                row.querySelector('.btn-del-rel').onclick = () => row.remove();
                document.getElementById('rel-list').appendChild(row);
              };
              document.querySelectorAll('.btn-del-rel, .btn-del-yt').forEach((btn) => { btn.onclick = () => btn.parentElement.remove(); });
              document.getElementById('btn-save').onclick = async () => {
                const title = document.getElementById('title').value;
                const comment = document.getElementById('comment').value;
                const relativeUrls = Array.from(document.querySelectorAll('#rel-list a')).map((a) => ({
                  name: a.textContent,
                  url: a.getAttribute('href'),
                }));
                await fetch('/graphql', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    operationName: 'UpdateStudentWork',
                    variables: {
                      payload: {
                        id: '6b3933070000000000000e2e',
                        payload: {
                          classId: ${JSON.stringify(lmsClassId)},
                          classSessionId: ${JSON.stringify(slot14Id)},
                          classSessionNumber: 14,
                          studentId: ${JSON.stringify(stuId)},
                          latestData: { title, comment, relativeUrls },
                        },
                      },
                    },
                  }),
                });
              };
            </script>
          </body></html>`);
          return;
        }
        if (req.method === "POST" && u.pathname === "/graphql") {
          let raw = "";
          req.on("data", (c) => (raw += c));
          req.on("end", () => {
            const parsed = JSON.parse(raw);
            const outer = parsed.variables?.payload || {};
            const inner = outer.payload || {};
            const ld = inner.latestData || {};
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                data: {
                  studentWorks: {
                    update: {
                      id: outer.id,
                      classId: inner.classId,
                      studentId: inner.studentId,
                      classSessionId: inner.classSessionId,
                      classSessionNumber: inner.classSessionNumber,
                      latestData: {
                        title: ld.title,
                        comment: ld.comment,
                        thumbnail: { url: uploadedThumbUrl, byteSha256: thumbSha },
                        attachments:
                          tamperResponseMode === "chromium-extra"
                            ? [{ url: "https://example.org/old.zip" }]
                            : [],
                        screenshots: [],
                        ...(tamperResponseMode === "chromium-extra"
                          ? {
                              relativeUrls: [...ld.relativeUrls, { name: "OTHER", url: staleOldUrl }],
                              videoUrls: [],
                            }
                          : { relativeUrls: ld.relativeUrls }),
                      },
                    },
                  },
                },
              })
            );
          });
          return;
        }
        res.writeHead(404).end();
      });

      await new Promise<void>((resolve) => modalServer.listen(0, "127.0.0.1", () => resolve()));
      const mPort = (modalServer.address() as any).port;
      const ctx = await browser.newContext();
      await ctx.route(/^https:\/\/resources\.mindx\.edu\.vn\//i, async (route) => {
        if (route.request().method().toUpperCase() === "POST") {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ url: uploadedThumbUrl }),
          });
          return;
        }
        await route.fulfill({ status: 200, contentType: "image/png", body: fs.readFileSync(tempThumbPath) });
      });

      try {
        const linksApproved = [
          { name: "Link Google Drive SPCK (Nguyễn Minh Khôi)", url: keepDriveUrl },
          { name: "Link Web Chạy Thử (Nguyễn Minh Khôi)", url: newPagesUrl },
        ];

        // (a) chromium-extra: tampered server adds extra link + drops videoUrls + adds stale attachment -> MUST reject!
        resetCase();
        const sessExtra = approveDraft("chromium_extra_e2e", linksApproved);
        const recExtra = spckUploadRepo.findOne(classCode, stuId)!;
        tamperResponseMode = "chromium-extra";
        const pageExtra = await ctx.newPage();
        await pageExtra.goto(`http://127.0.0.1:${mPort}/mock-lms-e2e`, { waitUntil: "domcontentloaded" });
        await assert.rejects(
          () =>
            (SpckUploader as any).uploadSingleStudentViaRealLmsModal({
              page: pageExtra,
              interceptor: { dismissForbiddenToast: async () => {} },
              normalizedClassId: classCode,
              targetSessionNumber: 14,
              record: {
                ...recExtra,
                projectTitle: sessExtra.projectTitle,
                thumbnailPath: tempThumbPath,
                teacherComment: sessExtra.teacherComment,
                contentHash: sessExtra.approvedContentHash,
              },
              fullName: "Nguyễn Minh Khôi",
              studentsInClass: [{ studentId: stuId, fullName: "Nguyễn Minh Khôi" }],
              expectedHash: sessExtra.approvedContentHash,
              screenshots: [],
              attachments: [],
              youtubeUrls: [keepYtUrl],
              relatedLinks: linksApproved,
            }),
          /Read-after-Write/i,
          "F07 chromium-extra: bắt buộc phải từ chối khi phản hồi thừa file/link hoặc thiếu video!"
        );
        assert.strictEqual(
          spckLmsReceiptRepo.findOne(classCode, stuId, 14)?.status,
          "UNVERIFIED",
          "F07 chromium-extra: biên nhận phải giữ nguyên UNVERIFIED!"
        );
        await pageExtra.close();

        // (b) Clean reused-modal control (matching R353-04 behavior): MUST succeed VERIFIED with relatedLinksAddedCount === 1!
        resetCase();
        const sessOk = approveDraft("chromium_control_e2e", linksApproved);
        const recOk = spckUploadRepo.findOne(classCode, stuId)!;
        tamperResponseMode = "none";
        const pageOk = await ctx.newPage();
        await pageOk.goto(`http://127.0.0.1:${mPort}/mock-lms-e2e`, { waitUntil: "domcontentloaded" });
        const okRes = await (SpckUploader as any).uploadSingleStudentViaRealLmsModal({
          page: pageOk,
          interceptor: { dismissForbiddenToast: async () => {} },
          normalizedClassId: classCode,
          targetSessionNumber: 14,
          record: {
            ...recOk,
            projectTitle: sessOk.projectTitle,
            thumbnailPath: tempThumbPath,
            teacherComment: sessOk.teacherComment,
            contentHash: sessOk.approvedContentHash,
          },
          fullName: "Nguyễn Minh Khôi",
          studentsInClass: [{ studentId: stuId, fullName: "Nguyễn Minh Khôi" }],
          expectedHash: sessOk.approvedContentHash,
          screenshots: [],
          attachments: [],
          youtubeUrls: [keepYtUrl],
          relatedLinks: linksApproved,
        });
        assert.strictEqual(okRes.reusedExistingItem01, true);
        assert.strictEqual(okRes.relatedLinksAddedCount, 1);
        assert.strictEqual(spckLmsReceiptRepo.findOne(classCode, stuId, 14)?.status, "VERIFIED");
        await pageOk.close();
      } finally {
        await ctx.close();
        await browser.close();
        modalServer.close();
      }
    }
    console.log("  -> PASS F07 Chromium E2E.");

    // Ensure base record integrity
    const baseRec = spckUploadRepo.findOne(classCode, stuId);
    assert.ok(baseRec);
    console.log("\n=== ALL AUDIT v3.9.33 LMS & MODAL REGRESSION TESTS (F04, F05, F06, F07) PASSED 100% ===");
  } finally {
    setLmsHttpTransportForTest(null);
    setLmsBootstrapHandlerForTest(null);
    closeDb();
    server.close();
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  }
}

run().catch((err) => {
  console.error("[FAIL] test-audit-v3933-lms:", err);
  process.exit(1);
});
