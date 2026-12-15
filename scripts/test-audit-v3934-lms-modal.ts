/**
 * MINDX AUTOMATION BOT - AUDIT v3.9.33 REGRESSION SUITE FOR LMS & MODAL (G04, G05, G06, G12)
 * 100% isolated in `os.tmpdir()` (zero mutations to live `data/mindx_bot.db` or repo files):
 * - G04: Strict `isDefinitePreExecAuthRejection` rejecting non-array `errors` objects (`PARTIAL_WRITE`),
 *        post-write/partial-write/token-refresh ambiguity messages, and loose `token`/`auth` substrings
 *        while preserving legitimate pre-exec 401/403 controls.
 * - G05: Pre-delete duplicate freshness/identity snapshot verification (`dup-control` vs `dup-other-slot`,
 *        `dup-other-student`, `dup-new-title`, `dup-content-only`, `dup-bad-primary`).
 * - G12: Fail-closed non-empty `classId` enforcement across initial read, mutation responses, pre-delete
 *        readback, final Read-after-Write, and `clearSessionSpckViaApi`.
 * - G06: Real Chromium E2E modal link label replacement (`Bài cũ buổi 12` -> approved label, keeping
 *        net-new `relatedLinksAddedCount === 1`), strict post-save API label check, and independent
 *        reopened-modal DOM Read-after-Write checks for related links, labels, and YouTube URLs.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const ROOT = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3934-lms-modal-test-"));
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

process.env.MINDX_DB_PATH = path.join(tempRoot, "mindx_v3934_lms_modal.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = tempRoleDir;
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.LMS_USERNAME = "teacher_v3934@mindx.edu.vn";
process.env.GEMINI_API_KEY = "AIzaDummyTestKeyV3934_NeverLive";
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
  const {
    isDefinitePreExecAuthRejection,
    setLmsBootstrapHandlerForTest,
    setLmsHttpTransportForTest,
  } = await import("../src/lib/lms/lms-http-client");
  const {
    clearSessionSpckViaApi,
    isLmsStudentWorkDeleted,
    upsertClassSpckViaApi,
  } = await import("../src/lib/lms/lms-write-client");
  const { SpckUploader } = await import("../src/lib/playwright/spck-uploader");

  // =========================================================================
  // 1. G04 Unit Tests for isDefinitePreExecAuthRejection
  // =========================================================================
  console.log("1. [G04 Unit] Kiểm tra siết isDefinitePreExecAuthRejection (chống retry post-write / partial)...");
  assert.strictEqual(
    isDefinitePreExecAuthRejection(401, { message: "Response serialization failed" }),
    false,
    "auth-401-no-hint must be false"
  );
  assert.strictEqual(
    isDefinitePreExecAuthRejection(401, { message: "Work saved but token refresh failed" }),
    false,
    "auth-401-post must be false"
  );
  assert.strictEqual(
    isDefinitePreExecAuthRejection(403, {
      message: "Write completed, authorization to view response denied",
    }),
    false,
    "auth-403-post-direct must be false"
  );
  assert.strictEqual(
    isDefinitePreExecAuthRejection(403, {
      message: "Token refresh failed",
      errors: { code: "PARTIAL_WRITE" },
    }),
    false,
    "auth-403-partial (non-array errors object) must be false"
  );
  assert.strictEqual(
    isDefinitePreExecAuthRejection(401, {
      message: "Unauthorized",
      errors: { code: "PARTIAL_WRITE" },
    }),
    false,
    "non-array errors object must ALWAYS be false even with Unauthorized message"
  );
  assert.strictEqual(
    isDefinitePreExecAuthRejection(401, { message: "Unauthorized", errors: [] }),
    false,
    "empty errors array must be false"
  );
  assert.strictEqual(
    isDefinitePreExecAuthRejection(200, {
      data: { studentWorks: { create: null } },
      errors: [
        {
          message: "Saved work, but token refresh failed",
          extensions: { code: "UNAUTHENTICATED" },
        },
      ],
    }),
    false,
    "GraphQL error mentioning saved work/token refresh must be false"
  );
  assert.strictEqual(
    isDefinitePreExecAuthRejection(401, {
      code: "UNAUTHENTICATED",
      message: "Work created, authorization to read response denied",
    }),
    false,
    "REST 401 with post-write text must be false even with UNAUTHENTICATED code"
  );

  // Legitimate pre-exec auth controls MUST stay true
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
  assert.strictEqual(isDefinitePreExecAuthRejection(401, { message: "Unauthorized" }), true);
  assert.strictEqual(
    isDefinitePreExecAuthRejection(403, {
      statusCode: 403,
      message: "Forbidden",
      error: "Forbidden",
    }),
    true
  );
  assert.strictEqual(
    isDefinitePreExecAuthRejection(401, { message: "Authentication token is missing" }),
    true
  );
  console.log("  -> PASS G04 Unit.");

  // =========================================================================
  // 2. Seed Local Mock LMS GraphQL + CDN Server
  // =========================================================================
  const classCode = "VT-C4K-V3934";
  const lmsClassId = "6b3934000000000000000001";
  const slot13Id = "6b3934000000000000000013";
  const slot14Id = "6b3934000000000000000014";
  const stuId = "6b3934000000000000000101";
  const wrongClassId = "6b3999000000000000000bad";
  const wrongStuId = "6b3999000000000000000bbb";

  const db = getDb();
  db.prepare(
    `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, 13, '2026-12-08')`
  ).run(slot13Id, classCode, classCode);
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
    sessionNumber?: number;
    title: string;
    displayOrder?: number;
    version?: number;
    isDeleted?: string;
  }) => {
    const sn = opts.sessionNumber ?? 14;
    return {
      id: opts.id || `6b393400000000000000aa${String(seq++).padStart(2, "0")}`,
      status: "SUBMITTED",
      studentId: opts.studentId ?? stuId,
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
            url: `https://resources.mindx.edu.vn/api/v1/resources/v3934_${hash}.png`,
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
                  students: [
                    { student: { id: stuId, fullName: "Nguyễn Minh Khôi" }, activeInClass: true },
                  ],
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
              id_token: makeJwt(process.env.LMS_USERNAME!, "uid_v3934"),
              refresh_token: "mockRefreshV3934",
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
    userId: "uid_v3934",
    firebaseApiKey: "AIzaDummyV3934",
    idToken: makeJwt(process.env.LMS_USERNAME!, "uid_v3934"),
    refreshToken: "mockRefreshV3934",
    expiresAtMs: Date.now() + 3600_000,
    updatedAt: new Date().toISOString(),
  }));

  const approveDraft = (
    tag: string,
    relatedLinks = [{ name: "Chơi game", url: "https://gx.games/games/v3934-demo/" }]
  ) => {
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
    spckSessionRepo.clearSessionSubmissionHistory(classCode, stuId, 14, {
      clearUnverifiedReceipt: true,
    });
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
    // 2. G04 API Tests (control + auth-401-no-hint/post + auth-403-post-direct/partial + pre-exec retry control)
    // =========================================================================
    console.log("2. [G04 API] Kiểm tra 1 lần CreateStudentWork, 1 bài active, UNVERIFIED trên 4 ca post-write/partial...");

    // Control
    resetCase();
    approveDraft("g04_control");
    installTransport(async (_req, forward) => forward());
    const ctrlRes = await upsertClassSpckViaApi(defaultOpts);
    assert.strictEqual(createCalls, 1);
    assert.strictEqual(ctrlRes.results[0]?.status, "VERIFIED");
    assert.strictEqual(spckLmsReceiptRepo.findOne(classCode, stuId, 14)?.status, "VERIFIED");

    // 4 G04 post-write / partial auth failure modes
    for (const mode of [
      "auth-401-no-hint",
      "auth-401-post",
      "auth-403-post-direct",
      "auth-403-partial",
    ] as const) {
      resetCase();
      approveDraft(mode);
      installTransport(async (req, forward) => {
        const res = await forward();
        if (req.operationName === "CreateStudentWork" && createCalls === 1) {
          const status = mode.includes("401") ? 401 : 403;
          const body =
            mode === "auth-401-no-hint"
              ? { message: "Response serialization failed" }
              : mode === "auth-401-post"
              ? { message: "Work saved but token refresh failed" }
              : mode === "auth-403-post-direct"
              ? { message: "Write completed, authorization to view response denied" }
              : { message: "Token refresh failed", errors: { code: "PARTIAL_WRITE" } };
          return { ...withJsonBody(res, body), status };
        }
        return res;
      });
      const r = await upsertClassSpckViaApi(mode.endsWith("direct") ? directOpts : defaultOpts);
      const rcpt = spckLmsReceiptRepo.findOne(classCode, stuId, 14);
      assert.strictEqual(createCalls, 1, `G04(${mode}): chỉ được tạo 1 lần!`);
      assert.strictEqual(activeWorks().length, 1, `G04(${mode}): trên LMS chỉ có đúng 1 bài!`);
      assert.strictEqual(r.results[0]?.status, "PENDING_VERIFICATION", `G04(${mode}): phải chờ đối chiếu`);
      assert.strictEqual(rcpt?.status, "UNVERIFIED", `G04(${mode}): phải giữ biên nhận UNVERIFIED`);
    }

    // Legitimate pre-exec 401 retry control
    resetCase();
    approveDraft("g04_pre_exec_retry_control");
    let firstPreExecRejected = false;
    installTransport(async (req, forward) => {
      if (req.operationName === "CreateStudentWork" && !firstPreExecRejected) {
        firstPreExecRejected = true;
        return {
          status: 401,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              data: null,
              errors: [{ message: "Unauthorized", extensions: { code: "UNAUTHENTICATED" } }],
            })
          ),
        };
      }
      return forward();
    });
    const retryOk = await upsertClassSpckViaApi(defaultOpts);
    assert.strictEqual(createCalls, 1);
    assert.strictEqual(retryOk.results[0]?.status, "VERIFIED");
    assert.strictEqual(spckLmsReceiptRepo.findOne(classCode, stuId, 14)?.status, "VERIFIED");
    console.log("  -> PASS G04 API.");

    // =========================================================================
    // 3. G05 API Tests (dup-control vs dup-other-slot/other-student/new-title/content-only/bad-primary)
    // =========================================================================
    console.log("3. [G05 API] Kiểm tra đối chiếu lại bản trùng B trước khi gọi DeleteStudentWork...");
    const idA = "6b39340500000000000000a1";
    const idB = "6b39340500000000000000b2";

    for (const mode of [
      "dup-control",
      "dup-other-slot",
      "dup-other-student",
      "dup-new-title",
      "dup-content-only",
      "dup-bad-primary",
    ] as const) {
      resetCase();
      worksDb.push(
        makeWork({ id: idA, title: "A", displayOrder: 0, version: 1 }),
        makeWork({ id: idB, title: "B", displayOrder: 1, version: 1 })
      );
      approveDraft(mode);
      installTransport(async (req, forward) => {
        const b = worksDb.find((w) => w.id === idB);
        const a = worksDb.find((w) => w.id === idA);
        if (req.operationName === "FindAllStudentWorks" && updateCalls > 0 && !deleteCalls && b && a) {
          if (mode === "dup-other-slot") {
            b.classSessionNumber = 13;
            b.classSessionId = slot13Id;
          } else if (mode === "dup-other-student") {
            b.studentId = wrongStuId;
          } else if (mode === "dup-new-title") {
            b.latestData.title = "Fresh change by teacher 2";
            b.version = 2;
          } else if (mode === "dup-content-only") {
            b.latestData.comment = "Edited concurrently without version bump";
          } else if (mode === "dup-bad-primary") {
            a.latestData.title = "incorrect";
          }
        }
        return forward();
      });

      const r = await upsertClassSpckViaApi(defaultOpts);
      const rcpt = spckLmsReceiptRepo.findOne(classCode, stuId, 14);
      const b = worksDb.find((w) => w.id === idB)!;

      if (mode === "dup-control") {
        assert.strictEqual(deleteCalls, 1, "dup-control: phải dọn đúng 1 bản trùng B");
        assert.strictEqual(b.isDeleted, "true");
        assert.strictEqual(r.results[0]?.status, "VERIFIED");
        assert.strictEqual(rcpt?.status, "VERIFIED");
      } else {
        assert.strictEqual(deleteCalls, 0, `G05(${mode}): tuyệt đối 0 DeleteStudentWork!`);
        assert.strictEqual(b.isDeleted, "false", `G05(${mode}): bản B phải được bảo toàn!`);
        assert.strictEqual(r.results[0]?.status, "PENDING_VERIFICATION", `G05(${mode}): phải chờ đối chiếu`);
        assert.strictEqual(rcpt?.status, "UNVERIFIED", `G05(${mode}): phải giữ biên nhận UNVERIFIED`);
      }
    }
    console.log("  -> PASS G05 API.");

    // =========================================================================
    // 4. G12 API Tests (missing-class-read, other-class-read, dup-no-class, pre-delete no-class, create no-class, clear no-class)
    // =========================================================================
    console.log("4. [G12 API] Kiểm tra chặn tuyệt đối khi bản ghi LMS thiếu hoặc sai classId...");

    // (a) missing-class-read & other-class-read
    for (const mode of ["missing-class-read", "other-class-read"] as const) {
      resetCase();
      approveDraft(mode);
      installTransport(async (req, forward) => {
        const res = await forward();
        if (req.operationName === "FindAllStudentWorks" && createCalls > 0) {
          const obj = JSON.parse(res.body.toString("utf8"));
          for (const row of obj.data.findAllStudentWorks.data) {
            if (mode === "missing-class-read") delete row.classId;
            else row.classId = wrongClassId;
          }
          return withJsonBody(res, obj);
        }
        return res;
      });
      const r = await upsertClassSpckViaApi(defaultOpts);
      assert.strictEqual(deleteCalls, 0);
      assert.strictEqual(r.results[0]?.status, "PENDING_VERIFICATION", `G12(${mode}): phải PENDING_VERIFICATION`);
      assert.strictEqual(spckLmsReceiptRepo.findOne(classCode, stuId, 14)?.status, "UNVERIFIED");
    }

    // (b) dup-no-class (initial read drops classId)
    resetCase();
    worksDb.push(
      makeWork({ id: idA, title: "A", displayOrder: 0 }),
      makeWork({ id: idB, title: "B", displayOrder: 1 })
    );
    approveDraft("dup_no_class_initial");
    installTransport(async (req, forward) => {
      const res = await forward();
      if (req.operationName === "FindAllStudentWorks") {
        const obj = JSON.parse(res.body.toString("utf8"));
        for (const row of obj.data.findAllStudentWorks.data) delete row.classId;
        return withJsonBody(res, obj);
      }
      return res;
    });
    const resDupNoClass = await upsertClassSpckViaApi(defaultOpts);
    assert.strictEqual(updateCalls, 0, "G12 dup-no-class: chặn ngay từ đọc đầu, 0 update");
    assert.strictEqual(deleteCalls, 0, "G12 dup-no-class: 0 delete");
    assert.notStrictEqual(resDupNoClass.results[0]?.status, "VERIFIED");
    assert.notStrictEqual(spckLmsReceiptRepo.findOne(classCode, stuId, 14)?.status, "VERIFIED");

    // (c) dup-no-class ONLY on pre-delete readback
    resetCase();
    worksDb.push(
      makeWork({ id: idA, title: "A", displayOrder: 0 }),
      makeWork({ id: idB, title: "B", displayOrder: 1 })
    );
    approveDraft("dup_no_class_pre_delete");
    installTransport(async (req, forward) => {
      const res = await forward();
      if (req.operationName === "FindAllStudentWorks" && updateCalls > 0) {
        const obj = JSON.parse(res.body.toString("utf8"));
        for (const row of obj.data.findAllStudentWorks.data) delete row.classId;
        return withJsonBody(res, obj);
      }
      return res;
    });
    const resDupPreDelNoClass = await upsertClassSpckViaApi(defaultOpts);
    assert.strictEqual(updateCalls, 1);
    assert.strictEqual(deleteCalls, 0, "G12 dup-no-class pre-delete: 0 delete");
    assert.strictEqual(resDupPreDelNoClass.results[0]?.status, "PENDING_VERIFICATION");
    assert.strictEqual(spckLmsReceiptRepo.findOne(classCode, stuId, 14)?.status, "UNVERIFIED");

    // (d) CreateStudentWork response omits classId
    resetCase();
    approveDraft("create_missing_class");
    installTransport(async (req, forward) => {
      const res = await forward();
      if (req.operationName === "CreateStudentWork") {
        const obj = JSON.parse(res.body.toString("utf8"));
        delete obj.data.studentWorks.create.classId;
        return withJsonBody(res, obj);
      }
      return res;
    });
    const resCreateNoClass = await upsertClassSpckViaApi(defaultOpts);
    assert.strictEqual(resCreateNoClass.results[0]?.status, "PENDING_VERIFICATION");
    assert.strictEqual(spckLmsReceiptRepo.findOne(classCode, stuId, 14)?.status, "UNVERIFIED");
    assert.strictEqual(spckLmsReceiptRepo.findOne(classCode, stuId, 14)?.lmsWorkId, "");

    // (e) clearSessionSpckViaApi rejects missing classId
    resetCase();
    worksDb.push(makeWork({ id: "6b39341200000000000000c1", title: "WorkNoClass" }));
    installTransport(async (req, forward) => {
      const res = await forward();
      if (req.operationName === "FindAllStudentWorks") {
        const obj = JSON.parse(res.body.toString("utf8"));
        for (const row of obj.data.findAllStudentWorks.data) delete row.classId;
        return withJsonBody(res, obj);
      }
      return res;
    });
    await assert.rejects(() => clearSessionSpckViaApi(defaultOpts), /thiếu mã lớp LMS/i);
    assert.strictEqual(deleteCalls, 0, "G12 clear-no-class: 0 delete");
    console.log("  -> PASS G12 API.");

    // =========================================================================
    // 5. G06 Real Chromium E2E Modal Tests (label replacement, server label rejection, stale reopened DOM)
    // =========================================================================
    console.log("5. [G06 Chromium E2E] Kiểm tra thay nhãn link cũ & hậu kiểm DOM khi mở lại Modal...");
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
      assert.ok(browser, "Chromium binary must be launchable for G06 E2E checks!");

      const keepDriveUrl = "https://drive.google.com/drive/folders/DRIVE_V3934_CASE_AaBb123";
      const keepYtUrl = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
      const staleOldUrl = "https://old-demo.example.com/v1";
      const newPagesUrl = "https://mindx.github.io/v3934/DemoApp/";
      const thumbSha = crypto.createHash("sha256").update(fs.readFileSync(tempThumbPath)).digest("hex");
      const uploadedThumbUrl = "https://resources.mindx.edu.vn/thumb-v3934-uploaded.png";

      let serverReturnMode: "normal" | "stale-label-response" = "normal";
      const modalServer = http.createServer((req, res) => {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        if (u.pathname === "/mock-lms-g06") {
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
                  <div class="rel-row"><a href="${keepDriveUrl}">Bài cũ buổi 12</a><button type="button" class="btn-del-rel">✕</button></div>
                </div>
                <textarea id="comment" name="comment">Old comment</textarea>
                <button type="submit" id="btn-save">Save</button>
              </div>
            </div>
            <script>
              window.openCount = 0;
              const mode = new URLSearchParams(window.location.search).get('mode') || 'label';
              document.getElementById('btn-open-spck').onclick = () => {
                window.openCount++;
                if (window.openCount > 1 && mode === 'stale-link') {
                  document.querySelector('#rel-list').innerHTML = '<a href="https://example.org/wrong">Bài khác</a>';
                } else if (window.openCount > 1 && mode === 'stale-label') {
                  document.querySelector('#rel-list').innerHTML =
                    '<div class="rel-row"><a href="${keepDriveUrl}">Bài cũ buổi 12</a></div>' +
                    '<div class="rel-row"><a href="${newPagesUrl}">Link Web Chạy Thử (Nguyễn Minh Khôi)</a></div>';
                } else if (window.openCount > 1 && mode === 'stale-yt') {
                  document.querySelector('#yt-list').innerHTML =
                    '<div class="yt-row"><a href="https://www.youtube.com/watch?v=WRONG_VIDEO">Video Sai</a></div>';
                }
                document.getElementById('spck-dialog-root').style.display = 'block';
              };
              document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') document.getElementById('spck-dialog-root').style.display = 'none';
              });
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
              document.querySelectorAll('.btn-del-rel, .btn-del-yt').forEach((btn) => {
                btn.onclick = () => btn.parentElement.remove();
              });
              document.getElementById('btn-save').onclick = async () => {
                const title = document.getElementById('title').value;
                const comment = document.getElementById('comment').value;
                const relativeUrls = Array.from(document.querySelectorAll('#rel-list a')).map((a) => ({
                  name: a.textContent,
                  url: a.getAttribute('href'),
                }));
                window.lastSent = relativeUrls;
                document.getElementById('spck-dialog-root').style.display = 'none';
                await fetch('/graphql', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    operationName: 'UpdateStudentWork',
                    variables: {
                      payload: {
                        id: '6b3934060000000000000e2e',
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
            const returnedRels =
              serverReturnMode === "stale-label-response"
                ? ld.relativeUrls.map((item: any, idx: number) =>
                    idx === 0 ? { ...item, name: "Bài cũ buổi 12" } : item
                  )
                : ld.relativeUrls;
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
                        attachments: [],
                        screenshots: [],
                        relativeUrls: returnedRels,
                        videoUrls: [keepYtUrl],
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
        await route.fulfill({
          status: 200,
          contentType: "image/png",
          body: fs.readFileSync(tempThumbPath),
        });
      });

      try {
        const linksApproved = [
          { name: "Link Google Drive SPCK (Nguyễn Minh Khôi)", url: keepDriveUrl },
          { name: "Link Web Chạy Thử (Nguyễn Minh Khôi)", url: newPagesUrl },
        ];

        const runModalCase = async (mode: string, srvMode: "normal" | "stale-label-response") => {
          resetCase();
          serverReturnMode = srvMode;
          const sess = approveDraft(`g06_${mode}`, linksApproved);
          const rec = spckUploadRepo.findOne(classCode, stuId)!;
          const page = await ctx.newPage();
          await page.goto(`http://127.0.0.1:${mPort}/mock-lms-g06?mode=${mode}`, {
            waitUntil: "domcontentloaded",
          });
          let res: any = null;
          let err: any = null;
          try {
            res = await (SpckUploader as any).uploadSingleStudentViaRealLmsModal({
              page,
              interceptor: { dismissForbiddenToast: async () => {} },
              normalizedClassId: classCode,
              targetSessionNumber: 14,
              record: {
                ...rec,
                projectTitle: sess.projectTitle,
                thumbnailPath: tempThumbPath,
                teacherComment: sess.teacherComment,
                contentHash: sess.approvedContentHash,
              },
              fullName: "Nguyễn Minh Khôi",
              studentsInClass: [{ studentId: stuId, fullName: "Nguyễn Minh Khôi" }],
              expectedHash: sess.approvedContentHash,
              screenshots: [],
              attachments: [],
              youtubeUrls: [keepYtUrl],
              relatedLinks: linksApproved,
            });
          } catch (e) {
            err = e;
          }
          const dom = await page.evaluate(() => ({
            opens: (window as any).openCount,
            sent: (window as any).lastSent,
            read: Array.from(document.querySelectorAll("#rel-list a")).map((a) => ({
              name: a.textContent,
              url: a.getAttribute("href"),
            })),
          }));
          const receipt = spckLmsReceiptRepo.findOne(classCode, stuId, 14)?.status;
          await page.close();
          return { res, err, dom, receipt };
        };

        // (a) label: stale "Bài cũ buổi 12" is removed and replaced with exact approved name -> VERIFIED!
        const cLabel = await runModalCase("label", "normal");
        assert.strictEqual(cLabel.err, null, `G06(label) unexpected error: ${cLabel.err}`);
        assert.strictEqual(cLabel.res.reusedExistingItem01, true);
        assert.strictEqual(cLabel.res.relatedLinksAddedCount, 1);
        assert.strictEqual(cLabel.dom.opens, 2, "Modal phải được mở lại để hậu kiểm DOM!");
        assert.deepStrictEqual(cLabel.dom.sent, linksApproved, "Payload gửi lên phải mang tên đã duyệt!");
        assert.deepStrictEqual(cLabel.dom.read, linksApproved, "DOM mở lại phải mang tên đã duyệt!");
        assert.strictEqual(cLabel.receipt, "VERIFIED");

        // (b) server ignores label update & returns "Bài cũ buổi 12" -> REJECTED, UNVERIFIED!
        const cServerLabel = await runModalCase("label", "stale-label-response");
        assert.ok(cServerLabel.err, "G06(stale-label-response): phải từ chối khi API trả về nhãn cũ!");
        assert.match(String(cServerLabel.err), /Tên đường dẫn liên quan/i);
        assert.strictEqual(cServerLabel.receipt, "UNVERIFIED");

        // (c) stale-link: reopened modal shows wrong URL -> REJECTED with markPendingVerification, UNVERIFIED!
        const cStaleLink = await runModalCase("stale-link", "normal");
        assert.ok(cStaleLink.err, "G06(stale-link): phải từ chối khi Modal mở lại hiện link sai!");
        assert.strictEqual(cStaleLink.err.markPendingVerification, true);
        assert.strictEqual(cStaleLink.dom.opens, 2);
        assert.strictEqual(cStaleLink.receipt, "UNVERIFIED");

        // (d) stale-label: reopened modal reverts Drive link label to "Bài cũ buổi 12" -> REJECTED, UNVERIFIED!
        const cStaleLabel = await runModalCase("stale-label", "normal");
        assert.ok(cStaleLabel.err, "G06(stale-label): phải từ chối khi Modal mở lại hiện nhãn cũ!");
        assert.strictEqual(cStaleLabel.err.markPendingVerification, true);
        assert.strictEqual(cStaleLabel.receipt, "UNVERIFIED");

        // (e) stale-yt: reopened modal shows wrong YouTube URL -> REJECTED, UNVERIFIED!
        const cStaleYt = await runModalCase("stale-yt", "normal");
        assert.ok(cStaleYt.err, "G06(stale-yt): phải từ chối khi Modal mở lại hiện link YouTube sai!");
        assert.strictEqual(cStaleYt.err.markPendingVerification, true);
        assert.strictEqual(cStaleYt.receipt, "UNVERIFIED");
      } finally {
        await ctx.close();
        await browser.close();
        modalServer.close();
      }
    }
    console.log("  -> PASS G06 Chromium E2E.");

    console.log(
      "\n=== ALL AUDIT v3.9.34 LMS & MODAL REGRESSION TESTS (G04, G05, G06, G12) PASSED 100% ==="
    );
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
  console.error("[FAIL] test-audit-v3934-lms-modal:", err);
  process.exit(1);
});
