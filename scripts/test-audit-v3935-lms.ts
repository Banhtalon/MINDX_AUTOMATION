/**
 * MINDX AUTOMATION BOT - AUDIT v3.9.35 REGRESSION SUITE FOR LMS & MODAL (H01, H02, H05, H11, H14)
 * 100% isolated in `os.tmpdir()` (zero mutations to live `data/mindx_bot.db` or repo files):
 * - H01: Recursive post-write ambiguity inspection (`parsed.extensions`, `errors[i].extensions`,
 *        broadened `POST_WRITE_AMBIGUITY_SIGNAL_REGEX`) across H01a/H01b/H01c/H01d (HTTP 403 & 200,
 *        default + direct endpoints) while keeping pre-exec 401A-401D controls green.
 * - H02: Fresh `fetchStudentWorksScoped` + primary `A` & remaining candidate duplicate verification
 *        BEFORE EACH `DeleteStudentWork` call (`H02control`, `H02a`, `H02b`, plus version-only &
 *        content-only drift variants).
 * - H05: Explicit empty/whitespace-only `studentIds` fail-closed across `POST /api/spck/upload-lms`
 *        (HTTP 400), `upsertClassSpckViaApi`, `clearSessionSpckViaApi`, `SpckUploader.uploadApprovedSpck`,
 *        `SpckUploader.runUploadInternal`, and `SpckUploader.clearSessionSpck` with 3 approved students.
 * - H11: Real Chromium E2E multi-container attachment scanning + identity check (`H11a` `.row-attachments`,
 *        `H11b` `#att-list`, same-count wrong-filename identity check) and fail-closed hidden comment
 *        check (`H11c` hidden permanently, hidden behind expand revealing stale, hidden behind expand
 *        revealing valid).
 * - H14: Real Chromium E2E modal response `classId` fail-closed guard (`H14a` omitted, `H14b` empty `""`,
 *        `H14c` wrong `"OTHER"`, and valid control).
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const ROOT = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3935-lms-test-"));
const tempConfigDir = path.join(tempRoot, "config");
const tempSpckDir1 = path.join(tempRoot, "spck_stu1");
const tempSpckDir2 = path.join(tempRoot, "spck_stu2");
const tempSpckDir3 = path.join(tempRoot, "spck_stu3");
const tempRoleDir = path.join(tempRoot, "role-state");

for (const d of [tempConfigDir, tempSpckDir1, tempSpckDir2, tempSpckDir3, tempRoleDir]) {
  fs.mkdirSync(d, { recursive: true });
}

const defaultThumbSrc = path.join(ROOT, "data", "config", "default-spck-thumbnail.png");
const tempThumbPath = path.join(tempSpckDir1, "thumb.png");
const tempThumbPath2 = path.join(tempSpckDir2, "thumb2.png");
const tempThumbPath3 = path.join(tempSpckDir3, "thumb3.png");
fs.copyFileSync(defaultThumbSrc, path.join(tempConfigDir, "default-spck-thumbnail.png"));
fs.copyFileSync(defaultThumbSrc, tempThumbPath);
fs.copyFileSync(defaultThumbSrc, tempThumbPath2);
fs.copyFileSync(defaultThumbSrc, tempThumbPath3);

const tempAttPath = path.join(tempSpckDir1, "new_report.pdf");
fs.writeFileSync(tempAttPath, "%PDF-1.4\n%MindX test report\n", "utf8");

process.env.MINDX_DB_PATH = path.join(tempRoot, "mindx_v3935_lms.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = tempRoleDir;
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.LMS_USERNAME = "teacher_v3935@mindx.edu.vn";
process.env.GEMINI_API_KEY = "AIzaDummyTestKeyV3935_NeverLive";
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

function makeLocalReq(url: string, bodyObj: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      host: "127.0.0.1:3000",
      origin: "http://127.0.0.1:3000",
      "content-type": "application/json",
    },
    body: JSON.stringify(bodyObj),
  });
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
    session14ClassSummaryRepo,
    session14EvalRepo,
    spckLmsReceiptRepo,
    spckSessionRepo,
    spckUploadRepo,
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
    upsertClassSpckViaApi,
  } = await import("../src/lib/lms/lms-write-client");
  const { SpckUploader } = await import("../src/lib/playwright/spck-uploader");
  const { Session14EvalUploader } = await import("../src/lib/playwright/session14-eval-uploader");
  const { POST: uploadLmsRoutePost } = await import("../src/app/api/spck/upload-lms/route");
  const { POST: s14EvalUploadLmsRoutePost } = await import(
    "../src/app/api/spck/session14-eval/upload-lms/route"
  );

  // =========================================================================
  // 1. H01 Unit Tests: Recursive extensions & broadened post-write signal regex
  // =========================================================================
  console.log("1. [H01 Unit] Kiểm tra phân tích đệ quy extensions & regex tín hiệu hậu ghi...");
  // H01a..H01d
  assert.strictEqual(
    isDefinitePreExecAuthRejection(403, {
      data: null,
      errors: [{ message: "Unauthorized", extensions: { code: "UNAUTHENTICATED", writeCommitted: true } }],
    }),
    false,
    "H01a: errors[0].extensions.writeCommitted=true MUST return false"
  );
  assert.strictEqual(
    isDefinitePreExecAuthRejection(403, {
      data: null,
      errors: [
        {
          message: "Insert succeeded but permission denied on response",
          extensions: { code: "FORBIDDEN" },
        },
      ],
    }),
    false,
    "H01b: 'Insert succeeded but permission denied on response' MUST return false"
  );
  assert.strictEqual(
    isDefinitePreExecAuthRejection(403, {
      data: null,
      code: "PARTIAL_WRITE",
      errors: [{ message: "Forbidden", extensions: { code: "FORBIDDEN" } }],
    }),
    false,
    "H01c: top-level code PARTIAL_WRITE MUST return false"
  );
  assert.strictEqual(
    isDefinitePreExecAuthRejection(403, {
      data: null,
      errors: [{ message: "Permission denied", extensions: { code: "FORBIDDEN" } }],
      extensions: { writeStatus: "COMMITTED" },
    }),
    false,
    "H01d: top-level extensions.writeStatus=COMMITTED MUST return false"
  );
  // Deep nested extensions & additional post-write phrasing
  assert.strictEqual(
    isDefinitePreExecAuthRejection(401, {
      data: null,
      errors: [
        {
          message: "Unauthorized",
          extensions: { code: "UNAUTHENTICATED", meta: { nested: { persisted: true } } },
        },
      ],
    }),
    false,
    "Deep nested extensions.meta.nested.persisted=true MUST return false"
  );
  assert.strictEqual(
    isDefinitePreExecAuthRejection(403, {
      data: null,
      errors: [{ message: "Operation succeeded, denied on response", extensions: { code: "FORBIDDEN" } }],
    }),
    false
  );
  assert.strictEqual(
    isDefinitePreExecAuthRejection(200, {
      data: { studentWorks: { create: null } },
      errors: [{ message: "Forbidden", extensions: { code: "FORBIDDEN" } }],
      extensions: { trace: { mutated: 1 } },
    }),
    false
  );
  // Cycle-safe check
  const cyclic: any = {
    data: null,
    errors: [{ message: "Unauthorized", extensions: { code: "UNAUTHENTICATED" } }],
    extensions: {},
  };
  cyclic.extensions.self = cyclic.extensions;
  assert.strictEqual(hasPostWriteAmbiguitySignal(cyclic), false);

  // Explicit falsy key MUST still allow legitimate pre-exec auth rejection
  assert.strictEqual(
    isDefinitePreExecAuthRejection(401, {
      data: null,
      errors: [{ message: "Unauthorized", extensions: { code: "UNAUTHENTICATED", writeCommitted: false } }],
    }),
    true
  );
  // Legitimate pre-exec 401A-401D controls MUST stay true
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
    isDefinitePreExecAuthRejection(403, { statusCode: 403, message: "Forbidden", error: "Forbidden" }),
    true
  );
  console.log("  -> PASS H01 Unit.");

  // =========================================================================
  // 2. Seed Local Mock LMS GraphQL + CDN Server with 3 Students
  // =========================================================================
  const classCode = "VT-C4K-V3935";
  const lmsClassId = "6b3935000000000000000001";
  const slot13Id = "6b3935000000000000000013";
  const slot14Id = "6b3935000000000000000014";
  const stu1Id = "6b3935000000000000000101";
  const stu2Id = "6b3935000000000000000102";
  const stu3Id = "6b3935000000000000000103";

  const db = getDb();
  db.prepare(
    `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, 13, '2026-12-08')`
  ).run(slot13Id, classCode, classCode);
  db.prepare(
    `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, 14, '2026-12-15')`
  ).run(slot14Id, classCode, classCode);

  const rosterSeed = [
    { id: stu1Id, name: "Nguyễn Minh Khôi", dir: tempSpckDir1, thumb: tempThumbPath },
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
      id: opts.id || `6b393500000000000000aa${String(seq++).padStart(2, "0")}`,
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
            url: `https://resources.mindx.edu.vn/api/v1/resources/v3935_${hash}.png`,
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
              id_token: makeJwt(process.env.LMS_USERNAME!, "uid_v3935"),
              refresh_token: "mockRefreshV3935",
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
    userId: "uid_v3935",
    firebaseApiKey: "AIzaDummyV3935",
    idToken: makeJwt(process.env.LMS_USERNAME!, "uid_v3935"),
    refreshToken: "mockRefreshV3935",
    expiresAtMs: Date.now() + 3600_000,
    updatedAt: new Date().toISOString(),
  }));

  const approveStudentDraft = (
    studentObj: (typeof rosterSeed)[number],
    tag: string,
    opts?: {
      relatedLinks?: Array<{ name: string; url: string }>;
      attachments?: string[];
    }
  ) => {
    spckSessionRepo.saveSessionDraft({
      classId: classCode,
      studentId: studentObj.id,
      sessionNumber: 14,
      localFolderPath: studentObj.dir,
      isConfirmedByTeacher: 1,
      projectTitle: `SPCK ${tag} (${studentObj.name})`,
      thumbnailPath: studentObj.thumb,
      screenshotsJson: "[]",
      attachmentsJson: JSON.stringify(opts?.attachments ?? []),
      youtubeUrlsJson: "[]",
      relatedLinksJson: JSON.stringify(
        opts?.relatedLinks ?? [{ name: "Chơi game", url: "https://gx.games/games/v3935-demo/" }]
      ),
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
      spckSessionRepo.clearSessionSubmissionHistory(classCode, s.id, 14, {
        clearUnverifiedReceipt: true,
      });
    }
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
    // 2. H01 API Tests (H01a/H01b/H01c/H01d across HTTP 403 & 200, default + direct)
    // =========================================================================
    console.log("2. [H01 API] Kiểm tra H01a..H01d (HTTP 403 & 200, default + direct): 1 create, 1 active, UNVERIFIED...");
    const h01Cases = [
      [
        "H01a",
        {
          data: null,
          errors: [
            { message: "Unauthorized", extensions: { code: "UNAUTHENTICATED", writeCommitted: true } },
          ],
        },
      ],
      [
        "H01b",
        {
          data: null,
          errors: [
            {
              message: "Insert succeeded but permission denied on response",
              extensions: { code: "FORBIDDEN" },
            },
          ],
        },
      ],
      [
        "H01c",
        {
          data: null,
          code: "PARTIAL_WRITE",
          errors: [{ message: "Forbidden", extensions: { code: "FORBIDDEN" } }],
        },
      ],
      [
        "H01d",
        {
          data: null,
          errors: [{ message: "Permission denied", extensions: { code: "FORBIDDEN" } }],
          extensions: { writeStatus: "COMMITTED" },
        },
      ],
    ] as const;

    for (const httpCode of [403, 200] as const) {
      for (const useDirect of [false, true] as const) {
        for (const [id, body] of h01Cases) {
          resetAll();
          approveStudentDraft(rosterSeed[0], `${id}_${httpCode}_${useDirect ? "direct" : "def"}`);
          installTransport(async (req, forward) => {
            const r = await forward();
            if (req.operationName === "CreateStudentWork" && createCalls === 1) {
              return { ...withJsonBody(r, body), status: httpCode };
            }
            return r;
          });
          const res = await upsertClassSpckViaApi(useDirect ? directOpts : defaultOpts);
          const rcpt = spckLmsReceiptRepo.findOne(classCode, stu1Id, 14);
          assert.strictEqual(createCalls, 1, `${id}(${httpCode},direct=${useDirect}): chỉ được tạo đúng 1 lần!`);
          assert.strictEqual(activeWorks().length, 1, `${id}: trên LMS chỉ có đúng 1 bài!`);
          assert.strictEqual(
            res.results[0]?.status,
            "PENDING_VERIFICATION",
            `${id}(${httpCode},direct=${useDirect}): phải ở PENDING_VERIFICATION!`
          );
          assert.strictEqual(
            rcpt?.status,
            "UNVERIFIED",
            `${id}(${httpCode},direct=${useDirect}): biên nhận phải giữ UNVERIFIED (cấm CLEARED)!`
          );
        }
      }
    }

    // Legitimate pre-exec 401 retry control
    resetAll();
    approveStudentDraft(rosterSeed[0], "h01_pre_exec_control");
    let rejectedOnce = false;
    installTransport(async (req, forward) => {
      if (req.operationName === "CreateStudentWork" && !rejectedOnce) {
        rejectedOnce = true;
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
    const ctrlPreExec = await upsertClassSpckViaApi(defaultOpts);
    assert.strictEqual(createCalls, 1);
    assert.strictEqual(ctrlPreExec.results[0]?.status, "VERIFIED");
    assert.strictEqual(spckLmsReceiptRepo.findOne(classCode, stu1Id, 14)?.status, "VERIFIED");
    console.log("  -> PASS H01 API.");

    // =========================================================================
    // 3. H02 API Tests: Fresh readback BEFORE EACH DeleteStudentWork
    // =========================================================================
    console.log("3. [H02 API] Kiểm tra đọc đối chiếu lại A và từng bản trùng TRƯỚC MỖI DeleteStudentWork...");
    const idA = "6b39350200000000000000a1";
    const idB = "6b39350200000000000000b2";
    const idC = "6b39350200000000000000c3";

    for (const mode of [
      "H02control",
      "H02a",
      "H02b",
      "H02c-version-only-primary",
      "H02d-content-only-dup",
    ] as const) {
      resetAll();
      worksDb.push(
        makeWork({ id: idA, title: "A", displayOrder: 0, version: 1 }),
        makeWork({ id: idB, title: "B", displayOrder: 1, version: 1 }),
        makeWork({ id: idC, title: "C", displayOrder: 2, version: 1 })
      );
      approveStudentDraft(rosterSeed[0], mode);
      const ops: string[] = [];
      let mutatedAfterFirstDelete = false;
      installTransport(async (req, forward) => {
        ops.push(req.operationName);
        const r = await forward();
        if (
          req.operationName === "DeleteStudentWork" &&
          deleteCalls === 1 &&
          mode !== "H02control" &&
          !mutatedAfterFirstDelete
        ) {
          mutatedAfterFirstDelete = true;
          const workA = worksDb.find((w) => w.id === idA)!;
          const workC = worksDb.find((w) => w.id === idC)!;
          if (mode === "H02a") {
            workC.version++;
            workC.latestData.title = "Edited during delete";
          } else if (mode === "H02b") {
            workA.version++;
            workA.latestData.title = "Edited during delete";
          } else if (mode === "H02c-version-only-primary") {
            workA.version++;
          } else if (mode === "H02d-content-only-dup") {
            workC.latestData.comment = "Edited comment without version bump";
          }
          ops.push(`edit:${mode}`);
        }
        return r;
      });

      const r = await upsertClassSpckViaApi(defaultOpts);
      const rcpt = spckLmsReceiptRepo.findOne(classCode, stu1Id, 14);
      const workC = worksDb.find((w) => w.id === idC)!;
      const workB = worksDb.find((w) => w.id === idB)!;

      if (mode === "H02control") {
        assert.strictEqual(deleteCalls, 2, "H02control: phải dọn đủ B và C!");
        assert.strictEqual(workB.isDeleted, "true");
        assert.strictEqual(workC.isDeleted, "true");
        assert.strictEqual(r.results[0]?.status, "VERIFIED");
        assert.strictEqual(rcpt?.status, "VERIFIED");
        // Verify a FindAllStudentWorks occurred BETWEEN Delete #1 and Delete #2!
        const firstDel = ops.indexOf("DeleteStudentWork");
        const secondDel = ops.indexOf("DeleteStudentWork", firstDel + 1);
        assert.ok(
          ops.slice(firstDel + 1, secondDel).includes("FindAllStudentWorks"),
          `H02control: bắt buộc phải có FindAllStudentWorks chen giữa 2 lệnh DeleteStudentWork! ops=${JSON.stringify(ops)}`
        );
      } else {
        assert.strictEqual(deleteCalls, 1, `${mode}: chỉ được xóa B, cấm gọi DeleteStudentWork(C)!`);
        assert.strictEqual(workB.isDeleted, "true");
        assert.strictEqual(workC.isDeleted, "false", `${mode}: bản C phải được bảo toàn 100%!`);
        assert.strictEqual(
          r.results[0]?.status,
          "PENDING_VERIFICATION",
          `${mode}: phải đỗ ở PENDING_VERIFICATION (cấm VERIFIED/FAILED)!`
        );
        assert.strictEqual(
          rcpt?.status,
          "UNVERIFIED",
          `${mode}: biên nhận phải giữ UNVERIFIED!`
        );
      }
    }
    console.log("  -> PASS H02 API.");

    // =========================================================================
    // 4. H05 Tests: 3 Approved Students + Explicit Empty/Whitespace studentIds
    // =========================================================================
    console.log("4. [H05 API + Route + Uploader] Kiểm tra 3 học viên đã duyệt với studentIds rỗng/khoảng trắng...");
    resetAll();
    for (const s of rosterSeed) {
      approveStudentDraft(s, "h05_3_approved");
    }
    const snapshotsBeforeH05 = rosterSeed.map((s) => ({
      id: s.id,
      sess: spckSessionRepo.findOne(classCode, s.id, 14)!,
    }));

    installTransport(async (_req, forward) => forward());

    // 4a. POST /api/spck/upload-lms HTTP 400 on explicit empty/whitespace/invalid studentIds & studentId
    for (const badBody of [
      { classId: classCode, sessionNumber: 14, studentIds: [] },
      { classId: classCode, sessionNumber: 14, studentIds: ["   ", ""] },
      { classId: classCode, sessionNumber: 14, studentIds: null },
      { classId: classCode, sessionNumber: 14, studentId: "   " },
      { classId: classCode, sessionNumber: 14, action: "clear", studentIds: [] },
      { classId: classCode, sessionNumber: 14, action: "clear", studentIds: ["  "] },
    ]) {
      const httpRes = await uploadLmsRoutePost(
        makeLocalReq("http://127.0.0.1:3000/api/spck/upload-lms", badBody)
      );
      assert.strictEqual(
        httpRes.status,
        400,
        `POST /api/spck/upload-lms(${JSON.stringify(badBody)}) MUST return HTTP 400!`
      );
    }
    assert.strictEqual(createCalls, 0);
    assert.strictEqual(updateCalls, 0);
    assert.strictEqual(deleteCalls, 0);

    // 4b. Service-level H05a: upsertClassSpckViaApi, SpckUploader.uploadApprovedSpck, SpckUploader.runUploadInternal
    for (const emptyIds of [[], ["   ", ""]] as string[][]) {
      const rApi = await upsertClassSpckViaApi({ ...defaultOpts, studentIds: emptyIds });
      assert.strictEqual(rApi.totalRequested, 0);
      assert.strictEqual(rApi.verifiedCount, 0);
      assert.strictEqual(rApi.results.length, 0);

      const rPub = await SpckUploader.uploadApprovedSpck({
        classId: classCode,
        sessionNumber: 14,
        studentIds: emptyIds,
      });
      assert.strictEqual(rPub.totalRequested, 0);
      assert.strictEqual(rPub.results.length, 0);

      const rInt = await SpckUploader.runUploadInternal({
        classId: classCode,
        sessionNumber: 14,
        studentIds: emptyIds,
      });
      assert.strictEqual(rInt.totalRequested, 0);
      assert.strictEqual(rInt.results.length, 0);
    }
    assert.strictEqual(createCalls, 0, "H05a: 0 CreateStudentWork với 3 học viên đã duyệt!");
    assert.strictEqual(updateCalls, 0, "H05a: 0 UpdateStudentWork!");
    assert.strictEqual(deleteCalls, 0, "H05a: 0 DeleteStudentWork!");
    // Confirm 0 local DB changes
    for (const snap of snapshotsBeforeH05) {
      const after = spckSessionRepo.findOne(classCode, snap.id, 14)!;
      assert.strictEqual(after.draftStatus, "APPROVED");
      assert.strictEqual(after.draftVersion, snap.sess.draftVersion);
    }

    // 4c. Service-level H05b: clearSessionSpckViaApi & SpckUploader.clearSessionSpck with 3 active works
    for (const [idx, s] of rosterSeed.entries()) {
      worksDb.push(
        makeWork({
          id: `6b39350500000000000000c${idx + 1}`,
          studentId: s.id,
          title: `Work ${idx + 1}`,
        })
      );
    }
    for (const emptyIds of [[], ["  ", ""]] as string[][]) {
      const cApi = await clearSessionSpckViaApi({ ...defaultOpts, studentIds: emptyIds });
      assert.strictEqual(cApi.deletedCount, 0);
      assert.strictEqual(cApi.clearedLocalRows, 0);

      const cUp = await SpckUploader.clearSessionSpck({
        classId: classCode,
        sessionNumber: 14,
        studentIds: emptyIds,
      });
      assert.strictEqual(cUp.deletedCount, 0);
      assert.strictEqual(cUp.clearedLocalRows, 0);
    }
    assert.strictEqual(deleteCalls, 0, "H05b: 0 DeleteStudentWork khi studentIds rỗng!");
    assert.strictEqual(activeWorks().length, 3, "H05b: cả 3 bài trên LMS phải còn nguyên!");

    // 4d. Positive control: omitted studentIds (undefined) still clears all 3 works cleanly!
    const cAll = await clearSessionSpckViaApi({
      classId: classCode,
      sessionNumber: 14,
      lmsClassIdOverride: lmsClassId,
    });
    assert.strictEqual(cAll.deletedCount, 3, "Omitted studentIds MUST still clear all 3 works!");
    assert.strictEqual(activeWorks().length, 0);

    // 4e. [P2-H05-S14-EVAL-EMPTY-IDS] Session 14 Eval upload (Route + API + Playwright Uploader)
    // With 3 approved Session 14 evaluation records + saved Slot 14 Class Summary, explicit empty /
    // whitespace / invalid `studentIds` MUST return HTTP 400 on route and 0-work / 0 LMS calls
    // (0 UpdateSlotComment, 0 studentLetters, 0 DB changes) across all service entrypoints!
    for (const s of rosterSeed) {
      const preS14 = session14EvalRepo.saveDraft({
        classId: classCode,
        studentId: s.id,
        demoRawTotalScore: 4.5,
        demoScores: {
          algorithm: 1.8,
          creativity: 0.9,
          communication: 0.45,
          problemSolving: 0.45,
          computerSkills: 0.9,
        },
        teacherNote: `Hoàn thành dự án tốt (${s.name}).`,
      });
      session14EvalRepo.saveDraft({
        classId: classCode,
        studentId: s.id,
        learnedFromMindx: `Con đã hoàn thành tốt các nội dung học tập và dự án cuối khóa (${s.name}).\nĐiểm Demo: ${preS14.record.demoTotalScore.toFixed(1)}/5.0\nĐiểm Năng lực: ${preS14.record.competencyTotalScore.toFixed(2)}/5.0`,
        suggestionsFromMindx: "Con cần luyện tập thêm kỹ năng thuyết trình tự tin hơn.",
        futureDirection: "Con có thể tiếp tục phát triển dự án lên khóa học kế tiếp.",
      });
      const apS14 = session14EvalRepo.approveDraft(classCode, s.id);
      assert.strictEqual(
        apS14.success,
        true,
        `Seed approveDraft S14 cho ${s.id} phải thành công: ${apS14.error || ""}`
      );
    }
    session14ClassSummaryRepo.saveTeacherDraft({
      classId: classCode,
      title: `Tổng kết Buổi 14 ${classCode}`,
      bodyText: "Tổng kết Buổi 14 lớp thử nghiệm.",
      summaryHtml: "<p>Tổng kết Buổi 14 lớp thử nghiệm.</p>",
      approve: true,
    });
    const s14OpsDispatched: string[] = [];
    installTransport(async (req, forward) => {
      s14OpsDispatched.push(String(req.operationName || "unknown"));
      return forward();
    });

    for (const badS14Body of [
      { classId: classCode, studentIds: [] },
      { classId: classCode, studentIds: ["   ", ""] },
      { classId: classCode, studentIds: null },
      { classId: classCode, studentId: "   " },
      {
        classId: classCode,
        studentIds: [],
        uploadClassSummary: true,
        classSummaryHtml: "<p>Should not mutate</p>",
      },
    ]) {
      const httpRes = await s14EvalUploadLmsRoutePost(
        makeLocalReq("http://127.0.0.1:3000/api/spck/session14-eval/upload-lms", badS14Body)
      );
      assert.strictEqual(
        httpRes.status,
        400,
        `POST /api/spck/session14-eval/upload-lms(${JSON.stringify(badS14Body)}) MUST return HTTP 400!`
      );
    }

    for (const emptyIds of [[], ["   ", ""]] as string[][]) {
      const apiRes = await uploadSession14EvalViaApi({
        classId: classCode,
        studentIds: emptyIds,
        classSummaryHtml: "<p>Should not trigger UpdateSlotComment</p>",
        uploadClassSummary: true,
        lmsClassIdOverride: lmsClassId,
      });
      assert.strictEqual(apiRes.totalRequested, 0);
      assert.strictEqual(apiRes.verifiedCount, 0);
      assert.strictEqual(apiRes.results.length, 0);

      const upPub = await Session14EvalUploader.uploadApprovedEvaluations({
        classId: classCode,
        studentIds: emptyIds,
        classSummaryHtml: "<p>Should not trigger UpdateSlotComment</p>",
        uploadClassSummary: true,
      });
      assert.strictEqual(upPub.totalRequested, 0);
      assert.strictEqual(upPub.verifiedCount, 0);
      assert.strictEqual(upPub.results.length, 0);

      const upPw = await Session14EvalUploader.runUploadInternal({
        classId: classCode,
        studentIds: emptyIds,
        forcePlaywright: true,
        classSummaryHtml: "<p>Should not open browser or mutate Summary</p>",
        uploadClassSummary: true,
      });
      assert.strictEqual(upPw.totalRequested, 0);
      assert.strictEqual(upPw.verifiedCount, 0);
      assert.strictEqual(upPw.results.length, 0);
    }
    assert.strictEqual(
      s14OpsDispatched.length,
      0,
      `[P2-H05-S14-EVAL-EMPTY-IDS] Tuyệt đối 0 lệnh GraphQL (kể cả UpdateSlotComment) khi studentIds rỗng! Thực tế: ${JSON.stringify(s14OpsDispatched)}`
    );
    for (const s of rosterSeed) {
      assert.strictEqual(
        session14EvalRepo.findOne(classCode, s.id)?.status,
        "APPROVED",
        `Bản ghi đánh giá S14 của ${s.id} phải còn nguyên APPROVED!`
      );
    }
    assert.notStrictEqual(
      session14ClassSummaryRepo.findOne(classCode)?.status,
      "VERIFIED",
      "Class Summary Buổi 14 không được bị đẩy/đổi trạng thái khi studentIds rỗng!"
    );
    console.log("  -> PASS H05 API + Route + Uploader (SPCK + Session 14 Eval).");

    // =========================================================================
    // 5. H11 & H14 Real Chromium E2E Modal Tests
    // =========================================================================
    console.log("5. [H11 & H14 Chromium E2E] Kiểm tra tệp cũ ngoài #att-list, bình luận ẩn & thiếu/rỗng classId...");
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
      assert.ok(browser, "Chromium binary must be launchable for H11 & H14 E2E checks!");

      const keepDriveUrl = "https://drive.google.com/drive/folders/DRIVE_V3935_CASE_AaBb123";
      const keepYtUrl = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
      const newPagesUrl = "https://mindx.github.io/v3935/DemoApp/";
      const thumbSha = crypto.createHash("sha256").update(fs.readFileSync(tempThumbPath)).digest("hex");
      const attSha = crypto.createHash("sha256").update(fs.readFileSync(tempAttPath)).digest("hex");
      const uploadedThumbUrl = "https://resources.mindx.edu.vn/thumb-v3935-uploaded.png";
      const uploadedAttUrl = "https://resources.mindx.edu.vn/new_report.pdf";

      let serverClassMode: "normal" | "H14a" | "H14b" | "H14c" = "normal";
      let serverIncludeAtt = false;

      const modalServer = http.createServer((req, res) => {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        if (u.pathname === "/mock-lms-v3935") {
          const withAttBox = u.searchParams.get("withAtt") === "1";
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
                ${
                  withAttBox
                    ? `<div class="row-attachments">
                         <div>Tài liệu đính kèm</div>
                         <input type="file" id="att-input" multiple />
                         <div id="att-list"></div>
                       </div>`
                    : ""
                }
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
                  <div class="rel-row"><a href="${keepDriveUrl}">Link Google Drive SPCK (Nguyễn Minh Khôi)</a><button type="button" class="btn-del-rel">✕</button></div>
                </div>
                <textarea id="comment" name="comment">Old comment</textarea>
                <button type="submit" id="btn-save">Save</button>
              </div>
            </div>
            <script>
              window.openCount = 0;
              window.expandClicks = 0;
              const mode = new URLSearchParams(window.location.search).get('mode') || 'normal';
              document.getElementById('btn-expand-detail').onclick = () => {
                window.expandClicks++;
                if (window.openCount > 1 && (mode === 'H11c-expand-stale' || mode === 'H11c-expand-valid')) {
                  document.getElementById('comment').style.display = 'block';
                }
              };
              document.getElementById('btn-open-spck').onclick = () => {
                window.openCount++;
                if (window.openCount > 1 && mode === 'H11a') {
                  document.querySelector('[role=dialog]').insertAdjacentHTML(
                    'beforeend',
                    '<div class="row-attachments"><div class="lms-file-card"><a href="https://resources.mindx.edu.vn/old.pdf">old.pdf</a></div></div>'
                  );
                }
                if (window.openCount > 1 && mode === 'H11b') {
                  document.querySelector('[role=dialog]').insertAdjacentHTML(
                    'beforeend',
                    '<div id="att-list"><div class="lms-file-card"><a href="https://resources.mindx.edu.vn/old.pdf">old.pdf</a></div></div>'
                  );
                }
                if (window.openCount > 1 && mode === 'H11-wrong-att-id') {
                  const list = document.getElementById('att-list');
                  if (list) {
                    list.innerHTML = '<div class="lms-file-card"><a href="https://resources.mindx.edu.vn/old.pdf">old.pdf</a></div>';
                  }
                }
                if (window.openCount > 1 && mode === 'H11c') {
                  document.getElementById('comment').value = 'OLD COMMENT';
                  document.getElementById('comment').style.display = 'none';
                }
                if (window.openCount > 1 && mode === 'H11c-expand-stale') {
                  document.getElementById('comment').value = 'OLD COMMENT';
                  document.getElementById('comment').style.display = 'none';
                }
                if (window.openCount > 1 && mode === 'H11c-expand-valid') {
                  document.getElementById('comment').style.display = 'none';
                }
                document.getElementById('spck-dialog-root').style.display = 'block';
              };
              document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') document.getElementById('spck-dialog-root').style.display = 'none';
              });
              document.getElementById('btn-change-thumb').onclick = () => document.getElementById('thumb-input').click();
              document.getElementById('thumb-input').onchange = async () => {
                const r = await fetch('https://resources.mindx.edu.vn/upload?kind=thumb', { method: 'POST', body: 'thumb' });
                const d = await r.json();
                document.getElementById('modal-thumb').src = d.url || ${JSON.stringify(uploadedThumbUrl)};
              };
              const attInputEl = document.getElementById('att-input');
              if (attInputEl) {
                attInputEl.onchange = async (e) => {
                  for (const f of Array.from(e.target.files || [])) {
                    const r = await fetch('https://resources.mindx.edu.vn/upload?kind=att&name=' + encodeURIComponent(f.name), { method: 'POST', body: 'att' });
                    const d = await r.json();
                    const card = document.createElement('div');
                    card.className = 'lms-file-card';
                    card.innerHTML = '<a href="' + d.url + '">' + f.name + '</a>';
                    document.getElementById('att-list').appendChild(card);
                  }
                };
              }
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
                document.getElementById('spck-dialog-root').style.display = 'none';
                await fetch('/graphql', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    operationName: 'UpdateStudentWork',
                    variables: {
                      payload: {
                        id: '6b3935110000000000000e2e',
                        payload: {
                          classId: ${JSON.stringify(lmsClassId)},
                          classSessionId: ${JSON.stringify(slot14Id)},
                          classSessionNumber: 14,
                          studentId: ${JSON.stringify(stu1Id)},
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
            const updateObj: any = {
              id: outer.id,
              studentId: inner.studentId,
              classSessionId: inner.classSessionId,
              classSessionNumber: inner.classSessionNumber,
              latestData: {
                title: ld.title,
                comment: ld.comment,
                thumbnail: { url: uploadedThumbUrl, byteSha256: thumbSha },
                attachments: serverIncludeAtt
                  ? [{ name: "new_report.pdf", url: uploadedAttUrl, byteSha256: attSha }]
                  : [],
                screenshots: [],
                relativeUrls: ld.relativeUrls,
                videoUrls: [keepYtUrl],
              },
            };
            if (serverClassMode === "normal") updateObj.classId = inner.classId;
            else if (serverClassMode === "H14b") updateObj.classId = "";
            else if (serverClassMode === "H14c") updateObj.classId = "OTHER";
            // H14a omits classId completely!

            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ data: { studentWorks: { update: updateObj } } }));
          });
          return;
        }
        res.writeHead(404).end();
      });

      await new Promise<void>((resolve) => modalServer.listen(0, "127.0.0.1", () => resolve()));
      const mPort = (modalServer.address() as any).port;
      const ctx = await browser.newContext();
      await ctx.route(/^https:\/\/resources\.mindx\.edu\.vn\//i, async (route) => {
        const reqUrl = route.request().url();
        if (route.request().method().toUpperCase() === "POST") {
          const isAtt = reqUrl.includes("kind=att");
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ url: isAtt ? uploadedAttUrl : uploadedThumbUrl }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "image/png",
          body: fs.readFileSync(tempThumbPath),
        });
      });

      const linksApproved = [
        { name: "Link Google Drive SPCK (Nguyễn Minh Khôi)", url: keepDriveUrl },
        { name: "Link Web Chạy Thử (Nguyễn Minh Khôi)", url: newPagesUrl },
      ];

      const runModal = async (
        mode: string,
        clsMode: "normal" | "H14a" | "H14b" | "H14c",
        withAtt = false
      ) => {
        resetAll();
        serverClassMode = clsMode;
        serverIncludeAtt = withAtt;
        const sess = approveStudentDraft(rosterSeed[0], `${mode}_${clsMode}`, {
          relatedLinks: linksApproved,
          attachments: withAtt ? [tempAttPath] : [],
        });
        const rec = spckUploadRepo.findOne(classCode, stu1Id)!;
        const page = await ctx.newPage();
        await page.goto(
          `http://127.0.0.1:${mPort}/mock-lms-v3935?mode=${mode}${withAtt ? "&withAtt=1" : ""}`,
          { waitUntil: "domcontentloaded" }
        );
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
            studentsInClass: [{ studentId: stu1Id, fullName: "Nguyễn Minh Khôi" }],
            expectedHash: sess.approvedContentHash,
            screenshots: [],
            attachments: withAtt ? [tempAttPath] : [],
            youtubeUrls: [keepYtUrl],
            relatedLinks: linksApproved,
          });
        } catch (e) {
          err = e;
        }
        const opens = await page.evaluate(() => (window as any).openCount);
        const receipt = spckLmsReceiptRepo.findOne(classCode, stu1Id, 14);
        await page.close();
        return { res, err, opens, receipt };
      };

      try {
        // Control: normal valid response + clean DOM -> VERIFIED
        const ctrl = await runModal("normal", "normal");
        assert.strictEqual(ctrl.err, null, `Control unexpected error: ${ctrl.err}`);
        assert.strictEqual(ctrl.receipt?.status, "VERIFIED");
        assert.strictEqual(ctrl.opens, 2);

        // H11a: stale old.pdf inside .row-attachments .lms-file-card -> UNVERIFIED
        const h11a = await runModal("H11a", "normal");
        assert.ok(h11a.err, "H11a: phải từ chối old.pdf trong .row-attachments .lms-file-card!");
        assert.strictEqual(h11a.err.markPendingVerification, true);
        assert.strictEqual(h11a.receipt?.status, "UNVERIFIED");

        // H11b: stale old.pdf inside #att-list .lms-file-card -> UNVERIFIED
        const h11b = await runModal("H11b", "normal");
        assert.ok(h11b.err, "H11b: phải từ chối old.pdf trong #att-list .lms-file-card!");
        assert.strictEqual(h11b.err.markPendingVerification, true);
        assert.strictEqual(h11b.receipt?.status, "UNVERIFIED");

        // H11 identity mismatch: 1 expected attachment (new_report.pdf) vs 1 DOM card (old.pdf) -> UNVERIFIED
        const h11Id = await runModal("H11-wrong-att-id", "normal", true);
        assert.ok(h11Id.err, "H11-identity: cùng số lượng 1 nhưng sai tên tệp (old.pdf != new_report.pdf) phải từ chối!");
        assert.strictEqual(h11Id.err.markPendingVerification, true);
        assert.strictEqual(h11Id.receipt?.status, "UNVERIFIED");

        // H11c: hidden comment (display:none) staying hidden after expand -> UNVERIFIED
        const h11c = await runModal("H11c", "normal");
        assert.ok(h11c.err, "H11c: không được bỏ qua ô bình luận bị ẩn!");
        assert.strictEqual(h11c.err.markPendingVerification, true);
        assert.strictEqual(h11c.receipt?.status, "UNVERIFIED");

        // H11c-expand-stale: collapsed comment revealed by expand button shows 'OLD COMMENT' -> UNVERIFIED
        const h11cStale = await runModal("H11c-expand-stale", "normal");
        assert.ok(h11cStale.err, "H11c-expand-stale: phải mở chi tiết và phát hiện 'OLD COMMENT'!");
        assert.strictEqual(h11cStale.err.markPendingVerification, true);
        assert.strictEqual(h11cStale.receipt?.status, "UNVERIFIED");

        // H11c-expand-valid: collapsed comment revealed by expand button matches expectedComment -> VERIFIED
        const h11cValid = await runModal("H11c-expand-valid", "normal");
        assert.strictEqual(h11cValid.err, null, `H11c-expand-valid unexpected error: ${h11cValid.err}`);
        assert.strictEqual(h11cValid.receipt?.status, "VERIFIED");

        // H14a (missing classId), H14b (empty classId: ""), H14c (wrong classId: "OTHER") -> ALL UNVERIFIED!
        for (const h14Id of ["H14a", "H14b", "H14c"] as const) {
          const r14 = await runModal("normal", h14Id);
          assert.ok(r14.err, `${h14Id}: phải từ chối khi phản hồi lưu thiếu/rỗng/sai classId!`);
          assert.strictEqual(r14.err.markPendingVerification, true);
          assert.strictEqual(r14.receipt?.status, "UNVERIFIED", `${h14Id}: biên nhận phải giữ UNVERIFIED!`);
          assert.strictEqual(r14.opens, 1, `${h14Id}: dừng trước khi mở lại Modal chốt VERIFIED!`);
          if (h14Id === "H14c") {
            assert.strictEqual(r14.receipt?.lmsWorkId, "", "H14c: cấm gắn mã bài khi classId sai!");
          }
        }
      } finally {
        await ctx.close();
        await browser.close();
        modalServer.close();
      }
    }
    console.log("  -> PASS H11 & H14 Chromium E2E.");

    console.log(
      "\n=== ALL AUDIT v3.9.35 LMS & MODAL REGRESSION TESTS (H01, H02, H05, H11, H14) PASSED 100% ==="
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
  console.error("[FAIL] test-audit-v3935-lms:", err);
  process.exit(1);
});
