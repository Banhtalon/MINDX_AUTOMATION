/**
 * KIỂM THỬ TỰ ĐỘNG (`v3.9.23`) — ĐÓNG TRỌN P1.1, P1.2, P1.3 & HỢP ĐỒNG `findAllStudentWorks`
 *
 * Chạy 100% cô lập trong `os.tmpdir()` với máy chủ mock MindX LMS GraphQL + Resources trên `127.0.0.1:0`
 * áp dụng ĐÚNG trần cứng 20 phần tử (`slice(0, 20)`) cho `findAllStudentWorks` (tính cả bản ghi soft-deleted
 * `isDeleted: "true"`, không có phân trang).
 * KHÔNG đọc/ghi dữ liệu thật trong `data/` hay gọi mạng MindX thật.
 *
 * Các cụm kiểm thử:
 * - [V3923-CONTRACT] `lmsHttpClient.findAllStudentWorks`: leaf >= 20 fail-closed (Cases 1..4),
 *                    `usedMinimalSchema`, `truncated`, và `sessionScopeIncomplete` (P2.2).
 * - [V3923-P1.1-SINGLE] 1 học viên có 18, 19, 20, và 21 bản ghi soft-deleted phía trước 1 bài đang hoạt động:
 *                    18 (+1 active = 19 < 20) thành công lũy đẳng (gửi + gửi lại + xóa);
 *                    19/20/21 (+1 active >= 20) fail-closed tuyệt đối (0 Create trùng, 0 xóa giả sạch,
 *                    bảo toàn 100% lịch sử VERIFIED cục bộ trong SQLite).
 * - [V3923-P1.1-WHOLE] Xóa cả buổi (`clearSessionSpckViaApi`) với 22 bài / 22 học sinh:
 *                    (a) đủ 22 HS trên LMS -> xóa đủ 22/22;
 *                    (b) `classDoc` chỉ có 21 HS nhưng SQLite có HS #22 -> hợp nhất & xóa đủ 22/22;
 *                    (c) danh sách lớp rỗng trên LMS -> fail-closed, 0 xóa, bảo toàn SQLite;
 *                    (d) danh sách thiếu HS bị lộ trong 20 mục đầu -> fail-closed, 0 xóa, bảo toàn SQLite;
 *                    (e) mã `lastVerifiedLmsWorkId` đã xác minh không thấy trong kết quả quét vượt trần -> fail-closed.
 * - [V3923-P1.2-RACE] Sửa / duyệt lại bản ghi SPCK trong SQLite ĐÚNG LÚC đang `await fetchStudentWorksScoped`:
 *                    Cả nhánh Update, nhánh Create lẫn nhánh nâng `draftVersion` cùng nội dung ->
 *                    0 lệnh `CreateStudentWork` / `UpdateStudentWork` / `DeleteStudentWork`,
 *                    và bảo toàn 100% bản mới hơn trong SQLite!
 * - [V3923-P1.3-BROWSER] Đủ 5 kịch bản xóa dự phòng Playwright (`SpckUploader.clearSessionSpck`) + 20-cap lá:
 *                    (1) Mã buổi khớp -> xóa 1, dọn lịch sử;
 *                    (2) Bài chỉ có `classSessionNumber: 14`, thiếu `classSessionId` -> tìm & xóa 1;
 *                    (3) Mã buổi trên máy đã cũ (lệch LMS slot & khi thiếu GetClassSlots) -> dừng fail-closed, 0 xóa, giữ SQLite;
 *                    (4) Hai `classSessionId` khác nhau cùng ghi `classSessionNumber: 14` -> dừng fail-closed, giữ cả 2 bài & SQLite;
 *                    (5) Lỗi mạng khi đọc danh sách -> dừng fail-closed, giữ SQLite;
 *                    (6) 1 học viên có 20 bản xóa mềm trước bài đang hoạt động -> dừng fail-closed `[Truncated]`.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3923-spck-lms-"));
const configDir = path.join(tmpRoot, "config");
const tokenDir = path.join(tmpRoot, "tokens");
const spckRoot = path.join(tmpRoot, "spck_projects");
fs.mkdirSync(configDir, { recursive: true });
fs.mkdirSync(tokenDir, { recursive: true });
fs.mkdirSync(spckRoot, { recursive: true });

(process.env as Record<string, string | undefined>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = path.join(tmpRoot, "mindx_v3923_spck_lms.db");
process.env.MINDX_CONFIG_DIR = configDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tmpRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(configDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = path.join(tmpRoot, "role-state");
process.env.MINDX_LMS_TOKEN_DIR = tokenDir;
process.env.ALLOWED_LOCAL_DIRS = `${tmpRoot};${path.join(process.cwd(), "data")}`;
process.env.MINDX_ALLOW_TEST_HOSTS = "1";
process.env.MINDX_LMS_API_READ = "true";
process.env.MINDX_LMS_API_WRITE = "true";
process.env.LMS_USERNAME = "teacher.v3923@mindx.net.vn";
process.env.LMS_PASSWORD = "DummyV3923Password#1";
process.env.ADMIN_LMS_USERNAME = "admin.v3923@mindx.net.vn";
process.env.ADMIN_LMS_PASSWORD = "DummyAdminV3923Password#1";

const MINDX_HARD_CAP = 20;

const MINIMAL_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function makeJwt(email: string, userId: string): string {
  const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(
    JSON.stringify({ email, exp: Math.floor(Date.now() / 1000) + 7200, user_id: userId })
  ).toString("base64url");
  return `${h}.${p}.${crypto.randomBytes(8).toString("base64url")}`;
}

function makeHexId(prefixHex: string, index: number): string {
  const suffix = index.toString(16).padStart(24 - prefixHex.length, "0");
  return `${prefixHex}${suffix}`.slice(0, 24);
}

function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function forwardHttpToLocalServer(params: {
  port: number;
  pathName: string;
  method: string;
  headers: Record<string, string>;
  body?: string | Buffer;
  timeoutMs: number;
}): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
  return new Promise((resolve, reject) => {
    const cleanHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(params.headers || {})) {
      if (k.toLowerCase() === "host") continue;
      cleanHeaders[k] = v;
    }
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: params.port,
        path: params.pathName,
        method: params.method,
        headers: cleanHeaders,
        timeout: params.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: Number(res.statusCode || 0),
            headers: res.headers as Record<string, string | string[] | undefined>,
            body: Buffer.concat(chunks),
          });
        });
        res.on("error", reject);
      }
    );
    req.on("timeout", () => req.destroy(new Error(`Mock timeout ${params.timeoutMs}ms`)));
    req.on("error", reject);
    if (params.body !== undefined && params.body !== null) {
      req.write(params.body);
    }
    req.end();
  });
}

interface MockStudentWork {
  id: string;
  status: string;
  studentId: string;
  classSessionId: string;
  classSessionNumber: number;
  classId: string;
  version: number;
  displayOrder: number;
  isDeleted: "true" | "false" | boolean;
  latestData: {
    title: string;
    thumbnail: string;
    videoUrls: string[];
    imageUrl: string[];
    attachmentUrls: string[];
    relatedUrls: Array<{ name: string; url: string }>;
    comment: string;
    rejectReason: string;
  };
}

async function main() {
  console.log("=== [v3.9.23] TEST AUDIT P1.1, P1.2, P1.3 & LMS HTTP CONTRACT ===");

  fs.writeFileSync(
    path.join(tokenDir, "lms_token_teacher.json"),
    JSON.stringify({
      role: "TEACHER",
      username: process.env.LMS_USERNAME,
      email: process.env.LMS_USERNAME,
      userId: "uid_teacher_v3923",
      firebaseApiKey: "AIzaDummyV3923Teacher",
      idToken: makeJwt(process.env.LMS_USERNAME!, "uid_teacher_v3923"),
      refreshToken: "refresh_teacher_v3923",
      expiresAtMs: Date.now() + 3600_000,
      updatedAt: new Date().toISOString(),
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(tokenDir, "lms_token_admin.json"),
    JSON.stringify({
      role: "ADMIN",
      username: process.env.ADMIN_LMS_USERNAME,
      email: process.env.ADMIN_LMS_USERNAME,
      userId: "uid_admin_v3923",
      firebaseApiKey: "AIzaDummyV3923Admin",
      idToken: makeJwt(process.env.ADMIN_LMS_USERNAME!, "uid_admin_v3923"),
      refreshToken: "refresh_admin_v3923",
      expiresAtMs: Date.now() + 3600_000,
      updatedAt: new Date().toISOString(),
    }),
    "utf8"
  );

  let createWorkCalls = 0;
  let updateWorkCalls = 0;
  let deleteWorkCalls = 0;
  let nextWorkSeq = 1;
  let forceFullWorksSchemaFailure = false;
  let failPostCreateSlotReadMode: "none" | "graphql" | "invalid_payload" | "corrupt_title" = "none";
  let failPostCreateUnscopedReadNetwork = false;
  let forcePartialCreateGraphqlError = false;
  let forcePartialUpdateGraphqlError = false;
  let rewritePostCreateReadWorkId: string | null = null;
  let onFindAllWorksHook:
    | ((vars: { classId?: string; classSessionId?: string; studentId?: string }) => Promise<void> | void)
    | null = null;
  let onGetClassWriteContextHook: ((lmsClassId: string) => Promise<void> | void) | null = null;

  const studentWorksDb: MockStudentWork[] = [];
  const mockClassesDb = new Map<string, any>();
  const includePaginationTotalClassIds = new Set<string>();
  // Field-aware GraphQL honesty: default `false` mirrors real MindX LMS (which rejects `numberOfStudents`
  // & `pagination { total }` with HTTP 400 GRAPHQL_VALIDATION_FAILED). Flip to `true` ONLY inside the
  // explicitly isolated synthetic future-schema test block to verify completeness logic without local ID padding!
  let allowSyntheticFutureSchemaFields = false;

  function seedMockClass(params: {
    lmsClassId: string;
    classCode: string;
    students: Array<{ id: string; fullName: string; activeInClass?: boolean }>;
    attendanceStudents?: Array<{ id: string; fullName: string }>;
    numberOfStudents?: number;
  }) {
    const attList = params.attendanceStudents ?? params.students;
    const slots: any[] = [];
    for (let sn = 1; sn <= 14; sn++) {
      slots.push({
        _id: makeHexId(`6a${params.lmsClassId.slice(-6)}0000000000b`, sn),
        index: sn - 1,
        summary: "",
        homework: `<p>BTVN Buổi ${sn}</p>`,
        studentAttendance: attList.map((stu, idx) => ({
          _id: `${params.lmsClassId}_sa_${sn}_${idx + 1}`,
          status: "ATTENDED",
          comment: "",
          student: { id: stu.id, fullName: stu.fullName },
          commentByAreas: [],
        })),
      });
    }
    mockClassesDb.set(params.lmsClassId, {
      id: params.lmsClassId,
      name: params.classCode,
      status: "RUNNING",
      course: { id: `course_${params.classCode}`, name: "Game Creator Intensive", shortName: "GI" },
      centre: { id: "644346f794300678908f79bc" },
      courseProcessId: "69b579ba63c93e1e6f992b94",
      courseProcess: {
        id: "69b579ba63c93e1e6f992b94",
        name: "[New] CODING (Version 2024)",
        finalSession: { id: "fs_01", demoScore: null, finalEvaluations: [] },
      },
      students: params.students.map((s) => ({
        activeInClass: s.activeInClass !== undefined ? s.activeInClass : true,
        student: { id: s.id, fullName: s.fullName },
      })),
      ...(typeof params.numberOfStudents === "number"
        ? { numberOfStudents: params.numberOfStudents }
        : {}),
      slots,
    });
    return mockClassesDb.get(params.lmsClassId)!;
  }

  function slotIdOf(lmsClassId: string, sessionNumber: number): string {
    const cls = mockClassesDb.get(lmsClassId);
    assert.ok(cls, `Mock class ${lmsClassId} must exist`);
    const slot = cls.slots.find((s: any) => Number(s.index) === sessionNumber - 1);
    assert.ok(slot?._id, `Slot ${sessionNumber} must exist`);
    return String(slot._id);
  }

  function makeMockWork(params: {
    id?: string;
    classId: string;
    sessionNumber: number;
    classSessionId?: string;
    studentId: string;
    title: string;
    comment?: string;
    thumbnail?: string;
    imageUrl?: string[];
    attachmentUrls?: string[];
    videoUrls?: string[];
    relatedUrls?: Array<{ name: string; url: string }>;
    isDeleted?: "true" | "false";
    displayOrder?: number;
  }): MockStudentWork {
    const id = params.id || `6b39230000000000${String(nextWorkSeq++).padStart(8, "0")}`;
    return {
      id,
      status: params.isDeleted === "true" ? "DELETED" : "SUBMITTED",
      studentId: params.studentId,
      classSessionId:
        params.classSessionId !== undefined
          ? params.classSessionId
          : slotIdOf(params.classId, params.sessionNumber),
      classSessionNumber: params.sessionNumber,
      classId: params.classId,
      version: 1,
      displayOrder: params.displayOrder ?? 0,
      isDeleted: params.isDeleted ?? "false",
      latestData: {
        title: params.title,
        thumbnail: params.thumbnail ?? "http://127.0.0.1/uploads/seed_thumb.png",
        videoUrls: params.videoUrls ?? [],
        imageUrl: params.imageUrl ?? [],
        attachmentUrls: params.attachmentUrls ?? [],
        relatedUrls: params.relatedUrls ?? [],
        comment: params.comment ?? "Nhận xét mẫu",
        rejectReason: "",
      },
    };
  }

  const server = http.createServer(async (req, res) => {
    const rawBody = await readRequestBody(req);

    if (req.url === "/api/v1/resources" && req.method === "POST") {
      const bodyStr = rawBody.toString("latin1");
      const m = bodyStr.match(/filename="([^"]+)"/);
      const fname = m ? m[1] : "res.bin";
      const hash = crypto.createHash("sha256").update(rawBody).digest("hex").slice(0, 10);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ link: `/uploads/${hash}_${fname}` }));
      return;
    }

    if (req.url === "/graphql" && req.method === "POST") {
      const parsed = JSON.parse(rawBody.toString("utf8") || "{}");
      const op = String(parsed.operationName || "");
      const queryStr = String(parsed.query || "");
      const vars = parsed.variables || {};

      if (op === "GetClassWriteContext" || op === "GetClassById" || op === "GetClassByIdSafe") {
        if (onGetClassWriteContextHook) {
          await onGetClassWriteContextHook(String(vars.id || ""));
        }
        const cls = mockClassesDb.get(String(vars.id || ""));
        // Field-aware GraphQL honesty: only return `numberOfStudents` if explicitly selected by query
        // OR inside the explicitly isolated synthetic future-schema test block.
        const projectedCls = cls ? { ...cls } : null;
        if (
          projectedCls &&
          !allowSyntheticFutureSchemaFields &&
          !/\bnumberOfStudents\b/.test(queryStr)
        ) {
          delete projectedCls.numberOfStudents;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { classesById: projectedCls } }));
        return;
      }

      if (
        op === "FindAllStudentWorks" ||
        op === "AdminFindWorks" ||
        op === "AdminFindWorksMinimal" ||
        queryStr.includes("findAllStudentWorks")
      ) {
        if (forceFullWorksSchemaFailure && op === "AdminFindWorks") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              data: null,
              errors: [{ message: 'Cannot query field "thumbnail" on type "StudentWorkData".' }],
            })
          );
          return;
        }

        const classId =
          typeof (vars.classId ?? vars.payload?.classId_equals) === "string"
            ? String(vars.classId ?? vars.payload?.classId_equals).trim()
            : undefined;
        const classSessionId =
          typeof (vars.classSessionId ?? vars.payload?.classSessionId_equals) === "string"
            ? String(vars.classSessionId ?? vars.payload?.classSessionId_equals).trim()
            : undefined;
        const studentId =
          typeof (vars.studentId ?? vars.payload?.studentId_equals) === "string"
            ? String(vars.studentId ?? vars.payload?.studentId_equals).trim()
            : undefined;

        if (failPostCreateSlotReadMode !== "none" && classSessionId && createWorkCalls > 0) {
          if (failPostCreateSlotReadMode === "graphql") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ data: null, errors: [{ message: "Simulated read unavailable" }] }));
            return;
          }
          if (failPostCreateSlotReadMode === "invalid_payload") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ data: { findAllStudentWorks: { data: null } } }));
            return;
          }
        }
        if (failPostCreateUnscopedReadNetwork && !classSessionId && createWorkCalls > 0) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "Simulated post-write read 503" }));
          return;
        }
        if (onFindAllWorksHook) {
          await onFindAllWorksHook({ classId, classSessionId, studentId });
        }

        const matched = studentWorksDb.filter((w) => {
          if (classId && w.classId !== classId) return false;
          if (classSessionId && w.classSessionId !== classSessionId) return false;
          if (studentId && w.studentId !== studentId) return false;
          return true;
        });
        const sliced = matched.slice(0, MINDX_HARD_CAP).map((w) => {
          if (rewritePostCreateReadWorkId && createWorkCalls > 0 && w.isDeleted !== "true") {
            return { ...w, id: rewritePostCreateReadWorkId };
          }
          if (failPostCreateSlotReadMode === "corrupt_title" && classSessionId && createWorkCalls > 0 && w.isDeleted !== "true") {
            return { ...w, latestData: { ...w.latestData, title: "MISMATCHED_LMS_TITLE" } };
          }
          return op === "AdminFindWorksMinimal"
            ? {
                id: w.id,
                status: w.status,
                studentId: w.studentId,
                classSessionId: w.classSessionId,
                classSessionNumber: w.classSessionNumber,
                classId: w.classId,
                isDeleted: w.isDeleted,
                latestData: {
                  title: w.latestData.title,
                  comment: w.latestData.comment,
                },
              }
            : w;
        });

        const worksConn: Record<string, any> = { data: sliced };
        // Field-aware GraphQL honesty: only emit `pagination.total` when explicitly selected by query
        // OR inside the explicitly isolated synthetic future-schema test block.
        if (
          /\bpagination\b/.test(queryStr) ||
          (allowSyntheticFutureSchemaFields && classId && includePaginationTotalClassIds.has(classId))
        ) {
          worksConn.pagination = { total: matched.length };
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { findAllStudentWorks: worksConn } }));
        return;
      }

      if (op === "CreateStudentWork") {
        createWorkCalls++;
        const p = vars.payload;
        const created: MockStudentWork = {
          id: `6b39239900000000${String(nextWorkSeq++).padStart(8, "0")}`,
          status: "SUBMITTED",
          studentId: String(p.studentId),
          classSessionId: String(p.classSessionId),
          classSessionNumber: Number(p.classSessionNumber),
          classId: String(p.classId),
          version: 1,
          displayOrder: Number(p.displayOrder ?? 0),
          isDeleted: "false",
          latestData: p.latestData,
        };
        studentWorksDb.push(created);
        res.writeHead(200, { "content-type": "application/json" });
        if (forcePartialCreateGraphqlError) {
          res.end(
            JSON.stringify({
              data: { studentWorks: { create: created } },
              errors: [{ message: "Simulated partial GraphQL warning after create" }],
            })
          );
          return;
        }
        res.end(JSON.stringify({ data: { studentWorks: { create: created } } }));
        return;
      }

      if (op === "UpdateStudentWork") {
        updateWorkCalls++;
        const p = vars.payload;
        const target = studentWorksDb.find((w) => w.id === String(p?.id || ""));
        assert.ok(target, `UpdateStudentWork target '${p?.id}' must exist`);
        target.latestData = p.payload.latestData;
        target.displayOrder = Number(p.payload.displayOrder ?? 0);
        target.version = (target.version || 1) + 1;
        res.writeHead(200, { "content-type": "application/json" });
        if (forcePartialUpdateGraphqlError) {
          res.end(
            JSON.stringify({
              data: { studentWorks: { update: target } },
              errors: [{ message: "Simulated partial GraphQL warning after update" }],
            })
          );
          return;
        }
        res.end(JSON.stringify({ data: { studentWorks: { update: target } } }));
        return;
      }

      if (op === "DeleteStudentWork") {
        deleteWorkCalls++;
        const targetId = String(vars.payload?.id || "");
        const target = studentWorksDb.find((w) => w.id === targetId);
        if (target) {
          target.isDeleted = "true";
          target.status = "DELETED";
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { studentWorks: { del: { id: targetId } } } }));
        return;
      }
    }

    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const gqlUrl = `${baseUrl}/graphql`;
  const uploadUrl = `${baseUrl}/api/v1/resources`;
  process.env.MINDX_LMS_API_URL = gqlUrl;
  process.env.MINDX_LMS_RESOURCE_UPLOAD_URL = uploadUrl;

  let lmsHttpMod: typeof import("../src/lib/lms/lms-http-client") | null = null;

  try {
    const sqliteMod = await import("../src/lib/db/sqlite");
    const writeMod = await import("../src/lib/lms/lms-write-client");
    const uploaderMod = await import("../src/lib/playwright/spck-uploader");
    lmsHttpMod = await import("../src/lib/lms/lms-http-client");

    const {
      classSessionRepo,
      closeDb,
      computeSpckContentHash,
      findSpckFolderOwnersAtSession,
      getDb,
      isSharedFolderOwnedByOtherInSession,
      parseSpckSessionResults,
      spckLmsReceiptRepo,
      spckSessionRepo,
      spckUploadRepo,
      studentRepo,
    } = sqliteMod;
    const {
      clearSessionSpckViaApi,
      fetchStudentWorksScoped,
      isLmsStudentWorkDeleted,
      uploadFileToMindxResources,
      upsertClassSpckViaApi,
    } = writeMod;
    const { SpckUploader } = uploaderMod;
    const {
      lmsHttpClient,
      setLmsBootstrapHandlerForTest,
      setLmsHttpTransportForTest,
    } = lmsHttpMod;

    setLmsBootstrapHandlerForTest(async (role) => {
      throw new Error(`Unexpected Playwright bootstrap attempted for role=${role}`);
    });

    function clearWorksForClass(lmsClassId: string): void {
      for (let i = studentWorksDb.length - 1; i >= 0; i--) {
        if (studentWorksDb[i].classId === lmsClassId) studentWorksDb.splice(i, 1);
      }
    }

    function prepareAndApproveSpck(params: {
      classId: string;
      studentId: string;
      sessionNumber: 12 | 13 | 14;
      title: string;
      comment: string;
      folderPath: string;
      thumbPath: string;
      shotPath: string;
      attachPath: string;
    }) {
      fs.mkdirSync(params.folderPath, { recursive: true });
      if (!fs.existsSync(params.thumbPath)) fs.writeFileSync(params.thumbPath, MINIMAL_1X1_PNG);
      if (!fs.existsSync(params.shotPath)) fs.writeFileSync(params.shotPath, MINIMAL_1X1_PNG);
      if (!fs.existsSync(params.attachPath)) fs.writeFileSync(params.attachPath, "print('ok')\n", "utf8");

      const screenshotsJson = JSON.stringify([params.shotPath]);
      const attachmentsJson = JSON.stringify([params.attachPath]);
      const youtubeUrlsJson = "[]";
      const relatedLinksJson = JSON.stringify([
        { name: "Chơi game trên GX.games", url: "https://gx.games/games/v3923-demo/" },
      ]);
      const hash = computeSpckContentHash({
        classId: params.classId,
        studentId: params.studentId,
        localFolderPath: params.folderPath,
        projectTitle: params.title,
        thumbnailPath: params.thumbPath,
        screenshotsJson,
        attachmentsJson,
        youtubeUrlsJson,
        relatedLinksJson,
        teacherComment: params.comment,
      });

      const existingUpload = spckUploadRepo.findOne(params.classId, params.studentId);
      spckUploadRepo.upsert({
        ...(existingUpload || {}),
        classId: params.classId,
        studentId: params.studentId,
        localFolderPath: params.folderPath,
        matchScore: 1,
        isConfirmedByTeacher: 1,
        projectTitle: params.title,
        baseProjectTitle: params.title.replace(/\s*\(Buổi\s+\d+\)\s*$/i, "").trim(),
        thumbnailPath: params.thumbPath,
        screenshotsJson,
        attachmentsJson,
        youtubeUrlsJson,
        relatedLinksJson,
        teacherComment: params.comment,
        contentHash: hash,
        status: "APPROVED",
        approvedSessionNumber: params.sessionNumber,
      });

      spckSessionRepo.saveSessionDraft({
        classId: params.classId,
        studentId: params.studentId,
        sessionNumber: params.sessionNumber,
        localFolderPath: params.folderPath,
        isConfirmedByTeacher: 1,
        projectTitle: params.title,
        thumbnailPath: params.thumbPath,
        screenshotsJson,
        attachmentsJson,
        youtubeUrlsJson,
        relatedLinksJson,
        teacherComment: params.comment,
        draftStatus: "WAITING_APPROVAL",
      });
      const ap = spckSessionRepo.approveSessionDraft(
        params.classId,
        params.studentId,
        params.sessionNumber
      );
      assert.strictEqual(ap.success, true, `approveSessionDraft failed: ${ap.reason || "unknown"}`);
      return ap.record;
    }

    function seedVerifiedHistoryInSqlite(params: {
      classId: string;
      studentId: string;
      sessionNumber: 12 | 13 | 14;
      lmsWorkId: string;
      folderPath: string;
      thumbPath: string;
      shotPath: string;
      attachPath: string;
    }) {
      const rec = prepareAndApproveSpck({
        classId: params.classId,
        studentId: params.studentId,
        sessionNumber: params.sessionNumber,
        title: "Bài Đã Xác Minh (Buổi 14)",
        comment: "- **Điểm mạnh:** Hoàn thành tốt.\n- **Điểm cần cải thiện:** Rà lại test.\n- **Lời khuyên:** Tiếp tục phát huy.",
        folderPath: params.folderPath,
        thumbPath: params.thumbPath,
        shotPath: params.shotPath,
        attachPath: params.attachPath,
      });
      const mRes = spckUploadRepo.markVerified(
        params.classId,
        params.studentId,
        rec.approvedContentHash,
        params.sessionNumber,
        params.lmsWorkId
      );
      assert.ok(mRes.changes >= 1, "seedVerifiedHistoryInSqlite markVerified must succeed");
      const verifyRow = spckSessionRepo.findOne(params.classId, params.studentId, params.sessionNumber)!;
      assert.strictEqual(verifyRow.lastVerifiedLmsWorkId, params.lmsWorkId);
      assert.ok(Boolean(verifyRow.lastVerifiedAt), "seedVerifiedHistoryInSqlite must set lastVerifiedAt");
    }

    // =========================================================================
    // [V3923-CONTRACT] Shared `lmsHttpClient.findAllStudentWorks` contract
    // =========================================================================
    console.log("\n[V3923-CONTRACT] Kiểm tra hợp đồng lmsHttpClient.findAllStudentWorks (leaf >= 20, usedMinimalSchema, sessionScopeIncomplete)...");

    setLmsHttpTransportForTest(async ({ url, method, headers, body, timeoutMs }) => {
      const parsedUrl = new URL(url);
      if (parsedUrl.hostname !== "lms-api.mindx.edu.vn" && parsedUrl.hostname !== "127.0.0.1") {
        throw new Error(`Blocked unexpected outbound host: ${url}`);
      }
      return await forwardHttpToLocalServer({
        port: addr.port,
        pathName: "/graphql",
        method,
        headers,
        body,
        timeoutMs,
      });
    });

    const contractClassCode = "VT-C4K-CTR23";
    const contractLmsId = "69c40000000000000000c023";
    const contractStudents = Array.from({ length: 7 }, (_, i) => ({
      id: makeHexId("6bc230000000000000", i + 1),
      fullName: `Học Viên Contract ${i + 1}`,
    }));
    seedMockClass({ lmsClassId: contractLmsId, classCode: contractClassCode, students: contractStudents });
    const ctrSlot12 = slotIdOf(contractLmsId, 12);
    const ctrSlot13 = slotIdOf(contractLmsId, 13);
    const ctrSlot14 = slotIdOf(contractLmsId, 14);

    // 1A: Leaf 20-cap truncation across Cases 1, 2, 3, 4
    clearWorksForClass(contractLmsId);
    for (let i = 0; i < 20; i++) {
      studentWorksDb.push(
        makeMockWork({
          classId: contractLmsId,
          sessionNumber: 14,
          studentId: contractStudents[0].id,
          title: `SoftDel #${i + 1}`,
          isDeleted: "true",
        })
      );
    }
    studentWorksDb.push(
      makeMockWork({
        classId: contractLmsId,
        sessionNumber: 14,
        studentId: contractStudents[0].id,
        title: "Hidden Active #21",
        isDeleted: "false",
      })
    );

    const c1 = await lmsHttpClient.findAllStudentWorks("ADMIN", contractLmsId, {
      classSessionId: ctrSlot14,
      studentId: contractStudents[0].id,
    });
    assert.strictEqual(c1.works, null, "Contract Case 1 leaf >= 20 must fail-closed");
    assert.strictEqual(c1.truncated, true);
    assert.strictEqual(c1.usedMinimalSchema, false);
    assert.match(String(c1.error || ""), /Truncated/i);

    const c2NoSlots = await lmsHttpClient.findAllStudentWorks("ADMIN", contractLmsId, {
      studentId: contractStudents[0].id,
    });
    assert.strictEqual(c2NoSlots.works, null, "Contract Case 2 (no slots) leaf >= 20 must fail-closed");
    assert.strictEqual(c2NoSlots.truncated, true);

    const c2WithSlots = await lmsHttpClient.findAllStudentWorks("ADMIN", contractLmsId, {
      studentId: contractStudents[0].id,
      classSessionIds: [ctrSlot12, ctrSlot14],
    });
    assert.strictEqual(c2WithSlots.works, null, "Contract Case 2 (with slots) leaf >= 20 must fail-closed");
    assert.strictEqual(c2WithSlots.truncated, true);

    const c3NoStudents = await lmsHttpClient.findAllStudentWorks("ADMIN", contractLmsId, {
      classSessionId: ctrSlot14,
    });
    assert.strictEqual(c3NoStudents.works, null, "Contract Case 3 (no studentIds) >= 20 must fail-closed");
    assert.strictEqual(c3NoStudents.truncated, true);

    const c3WithStudents = await lmsHttpClient.findAllStudentWorks("ADMIN", contractLmsId, {
      classSessionId: ctrSlot14,
      studentIds: contractStudents.map((s) => s.id),
    });
    assert.strictEqual(c3WithStudents.works, null, "Contract Case 3 (student leaf >= 20) must fail-closed");
    assert.strictEqual(c3WithStudents.truncated, true);

    const c4NoHints = await lmsHttpClient.findAllStudentWorks("ADMIN", contractLmsId, {});
    assert.strictEqual(c4NoHints.works, null, "Contract Case 4 (no hints) >= 20 must fail-closed");
    assert.strictEqual(c4NoHints.truncated, true);

    const c4OverflowNoStudents = await lmsHttpClient.findAllStudentWorks("ADMIN", contractLmsId, {
      classSessionIds: [ctrSlot12, ctrSlot13, ctrSlot14],
    });
    assert.strictEqual(c4OverflowNoStudents.works, null, "Contract Case 4 (overflowed slot, no studentIds) must fail-closed");
    assert.strictEqual(c4OverflowNoStudents.truncated, true);

    const c4LeafOverflow = await lmsHttpClient.findAllStudentWorks("ADMIN", contractLmsId, {
      classSessionIds: [ctrSlot12, ctrSlot13, ctrSlot14],
      studentIds: contractStudents.map((s) => s.id),
    });
    assert.strictEqual(c4LeafOverflow.works, null, "Contract Case 4 (leaf (slot,stu) >= 20) must fail-closed");
    assert.strictEqual(c4LeafOverflow.truncated, true);

    const c4StuOnlyOverflow = await lmsHttpClient.findAllStudentWorks("ADMIN", contractLmsId, {
      studentIds: contractStudents.map((s) => s.id),
    });
    assert.strictEqual(c4StuOnlyOverflow.works, null, "Contract Case 4 (student-only >= 20) must fail-closed");
    assert.strictEqual(c4StuOnlyOverflow.truncated, true);

    // 1B & 1C: 7 students x 3 sessions = 21 works -> test usedMinimalSchema & sessionScopeIncomplete (P2.2)
    clearWorksForClass(contractLmsId);
    for (const sn of [12, 13, 14]) {
      for (const stu of contractStudents) {
        studentWorksDb.push(
          makeMockWork({
            classId: contractLmsId,
            sessionNumber: sn,
            studentId: stu.id,
            title: `CTR S${sn} ${stu.fullName}`,
          })
        );
      }
    }

    // A8: 21 works (7 B12 + 7 B13 + 7 B14) where work #21 has `classSessionId: ""` & `classSessionNumber: 14`,
    // while ALL 3 slot IDs (12/13/14) are present (`sessionScopeIncomplete: false`) -> MUST still fetch all 21/21 (7/7 B14)!
    {
      const lastCtrWork = studentWorksDb[studentWorksDb.length - 1];
      const savedSid = lastCtrWork.classSessionId;
      lastCtrWork.classSessionId = "";
      try {
        const a8Res = await lmsHttpClient.findAllStudentWorks("ADMIN", contractLmsId, {
          classSessionIds: [ctrSlot12, ctrSlot13, ctrSlot14],
          studentIds: contractStudents.map((s) => s.id),
          sessionScopeIncomplete: false,
        });
        assert.strictEqual(a8Res.error, undefined, `A8: không được lỗi, thực tế=${a8Res.error}`);
        assert.strictEqual(a8Res.truncated, false, "A8: truncated phải === false");
        assert.strictEqual(a8Res.works?.length, 21, `A8: phải đọc đủ 21/21 bài kể cả bài #21 thiếu classSessionId, thực tế=${a8Res.works?.length}`);
        assert.strictEqual(
          a8Res.works?.some((w: any) => w.id === lastCtrWork.id),
          true,
          "A8: bắt buộc phải thấy bài #21 thiếu classSessionId!"
        );
        assert.strictEqual(
          a8Res.works?.filter((w: any) => w.classSessionNumber === 14).length,
          7,
          "A8: phải đọc đủ 7/7 bài Buổi 14!"
        );
      } finally {
        lastCtrWork.classSessionId = savedSid;
      }
    }

    // Incomplete session scope (missing slot 14!) WITH studentIds -> MUST get all 21/21!
    const p22Ok = await lmsHttpClient.findAllStudentWorks("ADMIN", contractLmsId, {
      classSessionIds: [ctrSlot12, ctrSlot13],
      studentIds: contractStudents.map((s) => s.id),
      sessionScopeIncomplete: true,
    });
    assert.strictEqual(p22Ok.error, undefined);
    assert.strictEqual(p22Ok.truncated, false);
    assert.strictEqual(p22Ok.usedMinimalSchema, false);
    assert.strictEqual(p22Ok.works?.length, 21, `sessionScopeIncomplete + studentIds phải lấy đủ 21/21, thực tế=${p22Ok.works?.length}`);
    assert.strictEqual(
      p22Ok.works!.filter((w: any) => w.classSessionNumber === 14).length,
      7,
      "sessionScopeIncomplete phải lấy đủ 7/7 bài Buổi 14 dù thiếu slot14 ID!"
    );

    // Incomplete session scope WITHOUT studentIds when initial >= 20 -> MUST fail-closed!
    const p22FailClosed = await lmsHttpClient.findAllStudentWorks("ADMIN", contractLmsId, {
      classSessionIds: [ctrSlot12, ctrSlot13],
      studentIds: [],
      sessionScopeIncomplete: true,
    });
    assert.strictEqual(p22FailClosed.works, null);
    assert.strictEqual(p22FailClosed.truncated, true);

    // Minimal schema fallback sets usedMinimalSchema: true
    forceFullWorksSchemaFailure = true;
    const minRes = await lmsHttpClient.findAllStudentWorks("ADMIN", contractLmsId, {
      classSessionIds: [ctrSlot12, ctrSlot13, ctrSlot14],
      studentIds: contractStudents.map((s) => s.id),
    });
    forceFullWorksSchemaFailure = false;
    assert.strictEqual(minRes.error, undefined);
    assert.strictEqual(minRes.usedMinimalSchema, true, "Fallback sang minimal query phải trả usedMinimalSchema === true");
    assert.strictEqual(minRes.truncated, false);
    assert.strictEqual(minRes.works?.length, 21);

    // Fast-path < 20 with sessionScopeIncomplete === true is still safe!
    clearWorksForClass(contractLmsId);
    for (let i = 0; i < 6; i++) {
      studentWorksDb.push(
        makeMockWork({
          classId: contractLmsId,
          sessionNumber: 14,
          studentId: contractStudents[i].id,
          title: `Small S14 #${i + 1}`,
        })
      );
    }
    const smallIncomplete = await lmsHttpClient.findAllStudentWorks("ADMIN", contractLmsId, {
      classSessionIds: [ctrSlot12, ctrSlot13],
      studentIds: [],
      sessionScopeIncomplete: true,
    });
    assert.strictEqual(smallIncomplete.error, undefined);
    assert.strictEqual(smallIncomplete.truncated, false);
    assert.strictEqual(smallIncomplete.works?.length, 6);

    setLmsHttpTransportForTest(null);
    console.log("  -> PASS [V3923-CONTRACT].");

    // =========================================================================
    // [V3923-P1.1-SINGLE] Single student with 18, 19, 20, and 21 soft-deleted rows ahead of active work
    // =========================================================================
    console.log("\n[V3923-P1.1-SINGLE] Kiểm tra 1 học viên có 18, 19, 20, và 21 bản ghi soft-deleted phía trước 1 bài đang hoạt động...");

    const p11ClassCode = "VT-C4K-P11S";
    const p11LmsId = "69c400000000000000001101";
    const p11StuId = "6b1101000000000000000001";
    seedMockClass({
      lmsClassId: p11LmsId,
      classCode: p11ClassCode,
      students: [{ id: p11StuId, fullName: "Nguyễn Minh Khôi" }],
    });
    const p11Slot14 = slotIdOf(p11LmsId, 14);
    classSessionRepo.upsert({
      classId: p11ClassCode,
      className: p11ClassCode,
      sessionId: p11Slot14,
      sessionNumber: 14,
      date: "2026-12-13",
    });
    studentRepo.upsert({ classId: p11ClassCode, studentId: p11StuId, fullName: "Nguyễn Minh Khôi", isActive: 1 });

    const p11Dir = path.join(spckRoot, p11ClassCode, "Nguyen_Minh_Khoi");
    const p11Thumb = path.join(p11Dir, "thumb.png");
    const p11Shot = path.join(p11Dir, "shot.png");
    const p11Attach = path.join(p11Dir, "main.py");
    fs.mkdirSync(p11Dir, { recursive: true });
    fs.writeFileSync(p11Thumb, MINIMAL_1X1_PNG);
    fs.writeFileSync(p11Shot, MINIMAL_1X1_PNG);
    fs.writeFileSync(p11Attach, "print('p11')\n", "utf8");

    const preThumbUrl = (await uploadFileToMindxResources(p11Thumb, { uploadEndpoint: uploadUrl })).url;
    const preShotUrl = (await uploadFileToMindxResources(p11Shot, { uploadEndpoint: uploadUrl })).url;
    const preAttachUrl = (await uploadFileToMindxResources(p11Attach, { uploadEndpoint: uploadUrl })).url;

    // 18 soft-deleted + 1 active = 19 raw (< 20): MUST succeed idempotently (update + fast-skip re-send + delete)!
    clearWorksForClass(p11LmsId);
    for (let i = 0; i < 18; i++) {
      studentWorksDb.push(
        makeMockWork({
          classId: p11LmsId,
          sessionNumber: 14,
          studentId: p11StuId,
          title: `Old Del #${i + 1}`,
          isDeleted: "true",
        })
      );
    }
    const active18Id = "6b110100000000000000a018";
    studentWorksDb.push(
      makeMockWork({
        id: active18Id,
        classId: p11LmsId,
        sessionNumber: 14,
        studentId: p11StuId,
        title: "Old Title (Buổi 14)",
        comment: "Old comment",
        thumbnail: preThumbUrl,
        imageUrl: [preShotUrl],
        attachmentUrls: [preAttachUrl],
        relatedUrls: [{ name: "Chơi game trên GX.games", url: "https://gx.games/games/v3923-demo/" }],
        isDeleted: "false",
      })
    );

    const newTitle18 = "Bắn Súng Không Gian (Buổi 14)";
    const newComment18 = "- **Điểm mạnh:** Game mượt.\n- **Điểm cần cải thiện:** Thêm màn mới.\n- **Lời khuyên:** Cố gắng nhé con.";
    prepareAndApproveSpck({
      classId: p11ClassCode,
      studentId: p11StuId,
      sessionNumber: 14,
      title: newTitle18,
      comment: newComment18,
      folderPath: p11Dir,
      thumbPath: p11Thumb,
      shotPath: p11Shot,
      attachPath: p11Attach,
    });

    createWorkCalls = 0;
    updateWorkCalls = 0;
    deleteWorkCalls = 0;
    const r18Send = await upsertClassSpckViaApi({
      classId: p11ClassCode,
      sessionNumber: 14,
      studentIds: [p11StuId],
      lmsClassIdOverride: p11LmsId,
      graphqlEndpoint: gqlUrl,
      uploadEndpoint: uploadUrl,
    });
    assert.strictEqual(r18Send.verifiedCount, 1, "18 deleted + 1 active (=19 < 20): gửi phải VERIFIED");
    assert.strictEqual(createWorkCalls, 0, "18 deleted + 1 active: không được Create trùng");
    assert.strictEqual(updateWorkCalls, 1, "18 deleted + 1 active: phải Update tại chỗ");

    // Re-send identical -> fast-skip
    prepareAndApproveSpck({
      classId: p11ClassCode,
      studentId: p11StuId,
      sessionNumber: 14,
      title: newTitle18,
      comment: newComment18,
      folderPath: p11Dir,
      thumbPath: p11Thumb,
      shotPath: p11Shot,
      attachPath: p11Attach,
    });
    createWorkCalls = 0;
    updateWorkCalls = 0;
    const r18Resend = await upsertClassSpckViaApi({
      classId: p11ClassCode,
      sessionNumber: 14,
      studentIds: [p11StuId],
      lmsClassIdOverride: p11LmsId,
      graphqlEndpoint: gqlUrl,
      uploadEndpoint: uploadUrl,
    });
    assert.strictEqual(r18Resend.verifiedCount, 1);
    assert.strictEqual(createWorkCalls, 0);
    assert.strictEqual(updateWorkCalls, 0, "18 deleted + 1 active: gửi lại nội dung y hệt phải fast-skip");

    // Delete -> 1 deleted, 0 active remaining, 19 total soft-deleted (< 20) -> succeeds cleanly!
    deleteWorkCalls = 0;
    const r18Del = await clearSessionSpckViaApi({
      classId: p11ClassCode,
      sessionNumber: 14,
      studentIds: [p11StuId],
      lmsClassIdOverride: p11LmsId,
      graphqlEndpoint: gqlUrl,
    });
    assert.strictEqual(r18Del.deletedCount, 1);
    assert.strictEqual(deleteWorkCalls, 1);
    assert.strictEqual(spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)?.lastVerifiedLmsWorkId ?? null, null);

    // A1: Work with `classSessionNumber: 14` and `classSessionId: ""` ->
    // (1) clearSessionSpckViaApi MUST find & delete it (never leave active work while wiping SQLite history!)
    // (2) upsertClassSpckViaApi directly against active missing-sessionId work MUST reuse/update it in place (0 duplicate CreateStudentWork!)
    // (3) missing locally verified `lastVerifiedLmsWorkId` on early-return (<20) path MUST fail-closed before wiping SQLite!
    {
      clearWorksForClass(p11LmsId);
      const missingSidWorkId = "6b110100000000000000b012";
      studentWorksDb.push(
        makeMockWork({
          id: missingSidWorkId,
          classId: p11LmsId,
          sessionNumber: 14,
          classSessionId: "",
          studentId: p11StuId,
          title: "Old Missing SessionId (Buổi 14)",
          isDeleted: "false",
        })
      );
      const activeS14Ids = () =>
        studentWorksDb
          .filter((w) => w.classId === p11LmsId && w.classSessionNumber === 14 && !isLmsStudentWorkDeleted(w))
          .map((w) => w.id);

      // (A1-direct-upsert) Reuse/update active missing-classSessionId work in place (0 duplicates!)
      prepareAndApproveSpck({
        classId: p11ClassCode,
        studentId: p11StuId,
        sessionNumber: 14,
        title: "Cập Nhật Bài Thiếu SessionId (Buổi 14)",
        comment: newComment18,
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });
      createWorkCalls = 0;
      updateWorkCalls = 0;
      const a1Upd = await upsertClassSpckViaApi({
        classId: p11ClassCode,
        sessionNumber: 14,
        studentIds: [p11StuId],
        lmsClassIdOverride: p11LmsId,
        graphqlEndpoint: gqlUrl,
        uploadEndpoint: uploadUrl,
      });
      assert.strictEqual(a1Upd.verifiedCount, 1, "A1: phải VERIFIED 1/1 khi cập nhật bài thiếu classSessionId");
      assert.strictEqual(createWorkCalls, 0, "A1: TUYỆT ĐỐI 0 CreateStudentWork trùng lặp!");
      assert.strictEqual(updateWorkCalls, 1, "A1: phải tái sử dụng & UpdateStudentWork đúng bài cũ!");
      assert.deepStrictEqual(activeS14Ids(), [missingSidWorkId], "A1: chỉ được có đúng 1 bài hoạt động!");

      // (A1-clear) Clear MUST find & delete the missing-classSessionId work cleanly before clearing SQLite history
      deleteWorkCalls = 0;
      const a1Clr = await clearSessionSpckViaApi({
        classId: p11ClassCode,
        sessionNumber: 14,
        studentIds: [p11StuId],
        lmsClassIdOverride: p11LmsId,
        graphqlEndpoint: gqlUrl,
      });
      assert.strictEqual(a1Clr.deletedCount, 1, "A1: clearSessionSpckViaApi phải tìm & xóa bài thiếu classSessionId!");
      assert.strictEqual(deleteWorkCalls, 1);
      assert.deepStrictEqual(activeS14Ids(), [], "A1: không được để sót bài active sau khi xóa!");
      assert.strictEqual(spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)?.lastVerifiedLmsWorkId ?? null, null);

      // (A1-send-after-clear) Sending after clean clear creates exactly 1 active work
      prepareAndApproveSpck({
        classId: p11ClassCode,
        studentId: p11StuId,
        sessionNumber: 14,
        title: newTitle18,
        comment: newComment18,
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });
      createWorkCalls = 0;
      const a1Send = await upsertClassSpckViaApi({
        classId: p11ClassCode,
        sessionNumber: 14,
        studentIds: [p11StuId],
        lmsClassIdOverride: p11LmsId,
        graphqlEndpoint: gqlUrl,
        uploadEndpoint: uploadUrl,
      });
      assert.strictEqual(a1Send.verifiedCount, 1);
      assert.strictEqual(createWorkCalls, 1);
      assert.strictEqual(activeS14Ids().length, 1, "A1: một học viên một buổi chỉ có đúng 1 bài hoạt động!");

      // (A1-missing-verified-id-guard) If locally verified lmsWorkId is absent on early-return (<20) path -> MUST fail-closed!
      clearWorksForClass(p11LmsId);
      seedVerifiedHistoryInSqlite({
        classId: p11ClassCode,
        studentId: p11StuId,
        sessionNumber: 14,
        lmsWorkId: "6b1101000000000000009999",
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });
      await assert.rejects(
        () =>
          clearSessionSpckViaApi({
            classId: p11ClassCode,
            sessionNumber: 14,
            studentIds: [p11StuId],
            lmsClassIdOverride: p11LmsId,
            graphqlEndpoint: gqlUrl,
          }),
        /mã bài SPCK đã từng xác minh|Read-after-Write/i,
        "A1: thiếu lastVerifiedLmsWorkId trên nhánh trả sớm (<20) phải fail-closed, không được xóa lịch sử!"
      );
      assert.strictEqual(
        spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)?.lastVerifiedLmsWorkId,
        "6b1101000000000000009999"
      );
    }

    // Boundaries 19, 20, and 21 soft-deleted ahead of 1 active (= 20, 21, 22 raw total >= 20):
    // ALL MUST fail-closed on BOTH upsertClassSpckViaApi AND clearSessionSpckViaApi!
    for (const softDelCount of [19, 20, 21]) {
      clearWorksForClass(p11LmsId);
      for (let i = 0; i < softDelCount; i++) {
        studentWorksDb.push(
          makeMockWork({
            classId: p11LmsId,
            sessionNumber: 14,
            studentId: p11StuId,
            title: `SoftDel_${softDelCount}_${i + 1}`,
            isDeleted: "true",
          })
        );
      }
      const hiddenActiveId = `6b110100000000000000f0${softDelCount}`;
      studentWorksDb.push(
        makeMockWork({
          id: hiddenActiveId,
          classId: p11LmsId,
          sessionNumber: 14,
          studentId: p11StuId,
          title: `Active Behind ${softDelCount}`,
          isDeleted: "false",
        })
      );

      // Seed verified SQLite history first, then prepare a new approved draft for upsert test
      seedVerifiedHistoryInSqlite({
        classId: p11ClassCode,
        studentId: p11StuId,
        sessionNumber: 14,
        lmsWorkId: hiddenActiveId,
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });
      const verifiedAtBefore = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!.lastVerifiedAt;

      prepareAndApproveSpck({
        classId: p11ClassCode,
        studentId: p11StuId,
        sessionNumber: 14,
        title: `Cập Nhật Sau ${softDelCount} Xóa Mềm (Buổi 14)`,
        comment: "- **Điểm mạnh:** Hoàn thành.\n- **Điểm cần cải thiện:** Kiểm tra.\n- **Lời khuyên:** Tốt.",
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });

      createWorkCalls = 0;
      updateWorkCalls = 0;
      deleteWorkCalls = 0;
      const upRes = await upsertClassSpckViaApi({
        classId: p11ClassCode,
        sessionNumber: 14,
        studentIds: [p11StuId],
        lmsClassIdOverride: p11LmsId,
        graphqlEndpoint: gqlUrl,
        uploadEndpoint: uploadUrl,
      });
      assert.strictEqual(upRes.verifiedCount, 0, `softDel=${softDelCount}: MUST fail-closed (verifiedCount === 0)`);
      assert.strictEqual(upRes.failedCount, 1, `softDel=${softDelCount}: MUST record failure`);
      assert.strictEqual(createWorkCalls, 0, `softDel=${softDelCount}: TUYỆT ĐỐI 0 CreateStudentWork trùng lặp!`);
      assert.strictEqual(updateWorkCalls, 0, `softDel=${softDelCount}: 0 UpdateStudentWork!`);
      assert.strictEqual(deleteWorkCalls, 0, `softDel=${softDelCount}: 0 DeleteStudentWork!`);

      const rowAfterFailedUpsert = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!;
      assert.strictEqual(
        rowAfterFailedUpsert.lastVerifiedLmsWorkId,
        hiddenActiveId,
        `softDel=${softDelCount}: lastVerifiedLmsWorkId phải được bảo toàn 100%`
      );
      assert.strictEqual(
        rowAfterFailedUpsert.lastVerifiedAt,
        verifiedAtBefore,
        `softDel=${softDelCount}: lastVerifiedAt phải được bảo toàn 100%`
      );

      // Clear session MUST ALSO fail-closed, 0 DeleteStudentWork, and preserve SQLite verified history!
      await assert.rejects(
        () =>
          clearSessionSpckViaApi({
            classId: p11ClassCode,
            sessionNumber: 14,
            studentIds: [p11StuId],
            lmsClassIdOverride: p11LmsId,
            graphqlEndpoint: gqlUrl,
          }),
        /chạm trần cứng 20|Read-after-Write/i,
        `softDel=${softDelCount}: clearSessionSpckViaApi phải fail-closed!`
      );
      assert.strictEqual(deleteWorkCalls, 0, `softDel=${softDelCount}: 0 DeleteStudentWork khi bị cắt 20!`);
      assert.strictEqual(
        studentWorksDb.filter((w) => w.id === hiddenActiveId && !isLmsStudentWorkDeleted(w)).length,
        1,
        `softDel=${softDelCount}: bài active trên LMS vẫn nguyên vẹn`
      );
      const rowAfterFailedClear = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!;
      assert.strictEqual(
        rowAfterFailedClear.lastVerifiedLmsWorkId,
        hiddenActiveId,
        `softDel=${softDelCount}: lịch sử VERIFIED cục bộ tuyệt đối không bị xóa trắng!`
      );
      assert.strictEqual(rowAfterFailedClear.lastVerifiedAt, verifiedAtBefore);
    }

    // [V3925-A1.1] Create hits 20-item hard cap on post-write Read-after-Write (18 vs 19 vs 20 old soft-deleted rows)
    {
      const optsA11 = {
        classId: p11ClassCode,
        sessionNumber: 14 as const,
        studentIds: [p11StuId],
        lmsClassIdOverride: p11LmsId,
        graphqlEndpoint: gqlUrl,
        uploadEndpoint: uploadUrl,
      };
      const approveA11 = (titleSuffix: string) =>
        prepareAndApproveSpck({
          classId: p11ClassCode,
          studentId: p11StuId,
          sessionNumber: 14,
          title: `A11 ${titleSuffix} (Buổi 14)`,
          comment: newComment18,
          folderPath: p11Dir,
          thumbPath: p11Thumb,
          shotPath: p11Shot,
          attachPath: p11Attach,
        });
      const activeP11 = () =>
        studentWorksDb.filter((w) => w.classId === p11LmsId && !isLmsStudentWorkDeleted(w));

      // (a) 18 old soft-deleted rows in S12 -> create #19 -> verified cleanly!
      clearWorksForClass(p11LmsId);
      spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14);
      for (let k = 0; k < 18; k++) {
        studentWorksDb.push(
          makeMockWork({ classId: p11LmsId, sessionNumber: 12, studentId: p11StuId, title: `Old18_${k}`, isDeleted: "true" })
        );
      }
      approveA11("18old");
      createWorkCalls = 0;
      updateWorkCalls = 0;
      const res18Old = await upsertClassSpckViaApi(optsA11);
      assert.deepStrictEqual(
        [createWorkCalls, activeP11().length, res18Old.verifiedCount, res18Old.pendingVerificationCount ?? 0, res18Old.failedCount],
        [1, 1, 1, 0, 0],
        "A1.1 (18 old): phải create 1, verified 1, pending 0, failed 0!"
      );
      assert.strictEqual(spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)?.draftStatus, "VERIFIED");

      // (b) 19 old soft-deleted rows in S12 -> create #20 -> post-write unscoped hits 20 ->
      // targeted slot-14 check confirms created work -> mark PENDING_VERIFICATION (NOT fake VERIFIED, NOT lost FAILED)!
      clearWorksForClass(p11LmsId);
      spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14);
      for (let k = 0; k < 19; k++) {
        studentWorksDb.push(
          makeMockWork({ classId: p11LmsId, sessionNumber: 12, studentId: p11StuId, title: `Old19_${k}`, isDeleted: "true" })
        );
      }
      approveA11("19old");
      createWorkCalls = 0;
      updateWorkCalls = 0;
      const res19Old = await upsertClassSpckViaApi(optsA11);
      const created19Id = activeP11()[0]?.id || "";
      assert.ok(Boolean(created19Id), "A1.1 (19 old): bài #20 phải được tạo trên LMS");
      assert.deepStrictEqual(
        [createWorkCalls, activeP11().length, res19Old.verifiedCount, res19Old.pendingVerificationCount ?? 0, res19Old.failedCount],
        [1, 1, 0, 1, 0],
        "A1.1 (19 old): phải trả pendingVerificationCount=1, verified=0, failed=0!"
      );
      assert.strictEqual(res19Old.results[0]?.status, "PENDING_VERIFICATION");
      assert.strictEqual(res19Old.results[0]?.lmsWorkId, created19Id);
      const sessAfter19 = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!;
      assert.strictEqual(sessAfter19.draftStatus, "PENDING_VERIFICATION");
      assert.strictEqual(sessAfter19.lastAttemptStatus, "PENDING_VERIFICATION");
      assert.strictEqual(sessAfter19.lastVerifiedLmsWorkId, created19Id, "A1.1: phải lưu lại mã bài vừa ghi!");
      assert.strictEqual(sessAfter19.lastVerifiedAt, null, "A1.1: không được đánh dấu giả lastVerifiedAt!");
      assert.strictEqual(spckUploadRepo.findOne(p11ClassCode, p11StuId)?.status, "PENDING_VERIFICATION");

      // Retry #1 WITHOUT re-approving -> preserves PENDING_VERIFICATION, 0 duplicate creates!
      const retryNoReapprove = await upsertClassSpckViaApi(optsA11);
      assert.deepStrictEqual(
        [createWorkCalls, activeP11().length, retryNoReapprove.verifiedCount, retryNoReapprove.pendingVerificationCount ?? 0, retryNoReapprove.failedCount],
        [1, 1, 0, 1, 0],
        "A1.1 (retry không duyệt lại): phải giữ nguyên PENDING_VERIFICATION và 0 tạo trùng!"
      );
      assert.strictEqual(spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)?.draftStatus, "PENDING_VERIFICATION");

      // Retry #2 WITH re-approving -> durable UNVERIFIED receipt blocks BEFORE CreateStudentWork (0 duplicates, preserves lmsWorkId)!
      approveA11("19old_retry");
      const retryReapproved = await upsertClassSpckViaApi(optsA11);
      assert.deepStrictEqual(
        [createWorkCalls, activeP11().length, retryReapproved.verifiedCount, retryReapproved.pendingVerificationCount ?? 0, retryReapproved.failedCount],
        [1, 1, 0, 1, 0],
        "A1.1 (retry sau duyệt lại): biên nhận UNVERIFIED phải chặn trước CreateStudentWork với PENDING_VERIFICATION và 0 tạo trùng!"
      );
      assert.strictEqual(retryReapproved.results[0]?.status, "PENDING_VERIFICATION");
      assert.strictEqual(retryReapproved.results[0]?.lmsWorkId, created19Id);
      assert.strictEqual(
        spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)?.lastVerifiedLmsWorkId,
        created19Id,
        "A1.1 (retry): vẫn bảo toàn lastVerifiedLmsWorkId vừa tạo!"
      );

      // (b2) 19 old soft-deleted rows IN SESSION 14 ITSELF -> both unscoped AND slot14 hit 20 after create ->
      // still marks PENDING_VERIFICATION from CreateStudentWork mutation response (0 duplicate on retry)!
      clearWorksForClass(p11LmsId);
      spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, { clearUnverifiedReceipt: true });
      for (let k = 0; k < 19; k++) {
        studentWorksDb.push(
          makeMockWork({ classId: p11LmsId, sessionNumber: 14, studentId: p11StuId, title: `Old19S14_${k}`, isDeleted: "true" })
        );
      }
      approveA11("19old_s14");
      createWorkCalls = 0;
      const res19S14 = await upsertClassSpckViaApi(optsA11);
      assert.deepStrictEqual(
        [createWorkCalls, activeP11().length, res19S14.verifiedCount, res19S14.pendingVerificationCount ?? 0, res19S14.failedCount],
        [1, 1, 0, 1, 0],
        "A1.1 (19 old ngay tại Buổi 14): vẫn phải đánh dấu PENDING_VERIFICATION từ phản hồi CreateStudentWork!"
      );
      assert.strictEqual(spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)?.draftStatus, "PENDING_VERIFICATION");

      // (b3) [V3926-B6] Post-create cap + slot-scoped read GraphQL error ("Simulated read unavailable"):
      // MUST persist PENDING_VERIFICATION with saved `lastVerifiedLmsWorkId` (NOT FAILED with null ID),
      // keep `lastVerifiedAt === null`, and block subsequent retries with 0 duplicate creates!
      {
        clearWorksForClass(p11LmsId);
        spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, { clearUnverifiedReceipt: true });
        for (let k = 0; k < 19; k++) {
          studentWorksDb.push(
            makeMockWork({ classId: p11LmsId, sessionNumber: 12, studentId: p11StuId, title: `B6Del_${k}`, isDeleted: "true" })
          );
        }
        approveA11("b6_slot_gql_err");
        createWorkCalls = 0;
        failPostCreateSlotReadMode = "graphql";
        let resB6: any;
        try {
          resB6 = await upsertClassSpckViaApi(optsA11);
        } finally {
          failPostCreateSlotReadMode = "none";
        }
        const liveIdB6 = activeP11()[0]?.id || "";
        const rowB6 = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!;
        assert.strictEqual(createWorkCalls, 1, "B6 (slot GQL err): đúng 1 CreateStudentWork");
        assert.strictEqual(activeP11().length, 1, "B6 (slot GQL err): đúng 1 bài hoạt động trên LMS");
        assert.ok(Boolean(liveIdB6), "B6: bài tạo trên LMS phải có ID");
        assert.strictEqual(rowB6.lastVerifiedLmsWorkId, liveIdB6, "B6: phải lưu lastVerifiedLmsWorkId vừa tạo!");
        assert.strictEqual(rowB6.lastVerifiedAt, null, "B6: không được giả mạo lastVerifiedAt!");
        assert.strictEqual(rowB6.draftStatus, "PENDING_VERIFICATION");
        assert.strictEqual(rowB6.lastAttemptStatus, "PENDING_VERIFICATION");
        assert.strictEqual(resB6.results[0]?.status, "PENDING_VERIFICATION");
        assert.strictEqual(resB6.results[0]?.lmsWorkId, liveIdB6);
        assert.strictEqual(resB6.pendingVerificationCount, 1);
        assert.strictEqual(resB6.failedCount, 0);
        assert.strictEqual(resB6.verifiedCount, 0);
        assert.strictEqual(spckUploadRepo.findOne(p11ClassCode, p11StuId)?.status, "PENDING_VERIFICATION");

        // Subsequent direct retry MUST keep 0 duplicate creates and preserve PENDING_VERIFICATION
        const retryB6Direct = await upsertClassSpckViaApi(optsA11);
        assert.strictEqual(createWorkCalls, 1, "B6 retry trực tiếp: 0 tạo trùng!");
        assert.strictEqual(activeP11().length, 1);
        assert.strictEqual(retryB6Direct.pendingVerificationCount, 1);
        assert.strictEqual(retryB6Direct.failedCount, 0);

        // Subsequent re-approved retry MUST be blocked by durable UNVERIFIED receipt (0 duplicates, preserves savedId)
        approveA11("b6_retry_reapproved");
        const retryB6Reapproved = await upsertClassSpckViaApi(optsA11);
        assert.strictEqual(createWorkCalls, 1, "B6 retry sau duyệt lại: 0 tạo trùng!");
        assert.strictEqual(activeP11().length, 1);
        assert.strictEqual(retryB6Reapproved.pendingVerificationCount, 1);
        assert.strictEqual(retryB6Reapproved.failedCount, 0);
        assert.strictEqual(retryB6Reapproved.results[0]?.lmsWorkId, liveIdB6);
        assert.strictEqual(spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)?.lastVerifiedLmsWorkId, liveIdB6);
      }

      // (b4) [V3926-B6] Post-create unscoped readback HTTP 503 + slot read invalid payload -> PENDING_VERIFICATION with savedId!
      {
        clearWorksForClass(p11LmsId);
        spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, { clearUnverifiedReceipt: true });
        approveA11("b6_unscoped_503");
        createWorkCalls = 0;
        failPostCreateUnscopedReadNetwork = true;
        failPostCreateSlotReadMode = "invalid_payload";
        let resB6Net: any;
        try {
          resB6Net = await upsertClassSpckViaApi(optsA11);
        } finally {
          failPostCreateUnscopedReadNetwork = false;
          failPostCreateSlotReadMode = "none";
        }
        const liveIdNet = activeP11()[0]?.id || "";
        const rowNet = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!;
        assert.strictEqual(createWorkCalls, 1);
        assert.strictEqual(activeP11().length, 1);
        assert.strictEqual(rowNet.draftStatus, "PENDING_VERIFICATION");
        assert.strictEqual(rowNet.lastVerifiedLmsWorkId, liveIdNet);
        assert.strictEqual(rowNet.lastVerifiedAt, null);
        assert.strictEqual(resB6Net.pendingVerificationCount, 1);
        assert.strictEqual(resB6Net.failedCount, 0);
        // Clean test receipt after (b4) so subsequent subcases & verbatim lms.inc start fresh
        spckLmsReceiptRepo.clearSession(p11ClassCode, p11StuId, 14);
      }

      // (b5) [V3926-B6] Genuine slot readback data mismatch (corrupted title on LMS) MUST still fail strictly (`FAILED`, NOT `PENDING_VERIFICATION`)!
      {
        clearWorksForClass(p11LmsId);
        spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, { clearUnverifiedReceipt: true });
        for (let k = 0; k < 19; k++) {
          studentWorksDb.push(
            makeMockWork({ classId: p11LmsId, sessionNumber: 12, studentId: p11StuId, title: `B6Mis_${k}`, isDeleted: "true" })
          );
        }
        approveA11("b6_genuine_mismatch");
        createWorkCalls = 0;
        failPostCreateSlotReadMode = "corrupt_title";
        let resB6Mis: any;
        try {
          resB6Mis = await upsertClassSpckViaApi(optsA11);
        } finally {
          failPostCreateSlotReadMode = "none";
        }
        assert.strictEqual(resB6Mis.failedCount, 1, "B6 genuine mismatch: phải FAILED, không được đánh dấu PENDING_VERIFICATION!");
        assert.strictEqual(resB6Mis.pendingVerificationCount, 0);
        assert.strictEqual(resB6Mis.results[0]?.status, "FAILED");
        assert.match(String(resB6Mis.results[0]?.errorMessage || ""), /không khớp 100%/i);
        assert.strictEqual(spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)?.draftStatus, "FAILED");
      }

      // (b6) [V3927-R4] Durable LMS write receipt survives concurrent Tab B edit + simulated app restart (closeDb/getDb):
      // 1) Immediately persists UNVERIFIED receipt & job_logs entry on CreateStudentWork,
      // 2) Keeps Tab B's newer draft untouched (NEVER marked VERIFIED) while surfacing lmsWorkId in result, job_logs & spck_lms_write_receipts,
      // 3) Across simulated restart + re-approval: blocks blind CreateStudentWork (0 duplicates) on 20-cap AND on missing live work,
      // 4) Reconciles cleanly to VERIFIED when sole live work matches receipt ID, and clears cleanly via clearSessionSpckViaApi!
      {
        clearWorksForClass(p11LmsId);
        spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, { clearUnverifiedReceipt: true });
        for (let k = 0; k < 19; k++) {
          studentWorksDb.push(
            makeMockWork({ classId: p11LmsId, sessionNumber: 12, studentId: p11StuId, title: `R4Old_${k}`, isDeleted: "true" })
          );
        }
        approveA11("r4_race_after_create");
        const submittedVerBeforeRace = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!.draftVersion;
        const submittedHashBeforeRace = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!.approvedContentHash;
        createWorkCalls = 0;
        updateWorkCalls = 0;
        failPostCreateSlotReadMode = "graphql";
        const { POST: saveDraftPost } = await import("../src/app/api/spck/save-draft/route");
        let tabBEdited = false;
        let tabBStatus = 0;
        onFindAllWorksHook = async () => {
          if (!createWorkCalls || tabBEdited) return;
          tabBEdited = true;
          const row = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!;
          const editRes = await saveDraftPost(
            new Request("http://127.0.0.1:3000/api/spck/save-draft", {
              method: "POST",
              headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
              body: JSON.stringify({
                classId: p11ClassCode,
                studentId: p11StuId,
                sessionNumber: 14,
                expectedVersion: row.draftVersion,
                teacherComment: "Bản mới của tab B (R4)",
              }),
            })
          );
          tabBStatus = editRes.status;
        };
        let r4Res: any;
        try {
          r4Res = await upsertClassSpckViaApi(optsA11);
        } finally {
          onFindAllWorksHook = null;
          failPostCreateSlotReadMode = "none";
        }
        assert.strictEqual(tabBEdited, true, "R4: Tab B phải sửa sau CreateStudentWork");
        assert.strictEqual(tabBStatus, 200, "R4: Tab B save-draft phải trả HTTP 200");
        assert.strictEqual(createWorkCalls, 1, "R4: đúng 1 CreateStudentWork");
        const r4RemoteId = activeP11()[0]?.id || "";
        assert.ok(Boolean(r4RemoteId), "R4: phải có mã bài đã tạo trên LMS");

        const draftAfterRace = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!;
        assert.strictEqual(draftAfterRace.teacherComment, "Bản mới của tab B (R4)", "R4: phải giữ nguyên 100% nháp mới của Tab B!");
        assert.strictEqual(draftAfterRace.draftStatus, "WAITING_APPROVAL", "R4: không được đánh dấu VERIFIED cho nháp mới của Tab B!");
        assert.strictEqual(draftAfterRace.lastVerifiedAt, null, "R4: không được giả mạo lastVerifiedAt!");
        assert.strictEqual(r4Res.results[0]?.lmsWorkId, r4RemoteId, "R4: kết quả trả về phải có lmsWorkId vừa tạo!");
        assert.ok(
          String(r4Res.results[0]?.errorMessage || "").includes(r4RemoteId),
          "R4: errorMessage phải ghi rõ lmsWorkId vừa tạo!"
        );
        const r4Logs = getDb()
          .prepare(`SELECT level, message FROM job_logs WHERE classId = ? AND studentId = ?`)
          .all(p11ClassCode, p11StuId) as Array<{ level: string; message: string }>;
        assert.ok(
          r4Logs.some((l) => l.level === "WARN" && l.message.includes(r4RemoteId)),
          "R4: job_logs phải có mục WARN chứa lmsWorkId vừa tạo!"
        );
        const r4Receipt = spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14);
        assert.ok(r4Receipt, "R4: phải tồn tại biên nhận UNVERIFIED trong spck_lms_write_receipts!");
        assert.strictEqual(r4Receipt!.lmsWorkId, r4RemoteId);
        assert.strictEqual(r4Receipt!.operation, "CREATE");
        assert.strictEqual(r4Receipt!.status, "UNVERIFIED");
        assert.strictEqual(r4Receipt!.submittedDraftVersion, submittedVerBeforeRace);
        assert.strictEqual(r4Receipt!.submittedContentHash, submittedHashBeforeRace);

        // Simulate app restart (close SQLite connection & reopen cleanly)
        closeDb();
        const receiptAfterRestart = spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14);
        assert.strictEqual(receiptAfterRestart?.lmsWorkId, r4RemoteId, "R4 (restart): biên nhận UNVERIFIED phải sống qua restart!");
        assert.strictEqual(spckLmsReceiptRepo.findByClass(p11ClassCode, 14).length >= 1, true);

        // Re-approve Tab B's newer draft and retry while 20-cap still blocks unscoped read -> 0 duplicate CreateStudentWork!
        const verTabB = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!.draftVersion;
        const appTabB = spckSessionRepo.approveSessionDraft(p11ClassCode, p11StuId, 14, verTabB);
        assert.strictEqual(appTabB.success, true);
        const retryAfterRestartCap = await upsertClassSpckViaApi(optsA11);
        assert.strictEqual(createWorkCalls, 1, "R4 (restart retry 20-cap): tuyệt đối 0 CreateStudentWork trùng lặp!");
        assert.strictEqual(activeP11().length, 1);
        assert.strictEqual(retryAfterRestartCap.pendingVerificationCount, 1);
        assert.strictEqual(retryAfterRestartCap.failedCount, 0);
        assert.strictEqual(retryAfterRestartCap.results[0]?.status, "PENDING_VERIFICATION");
        assert.strictEqual(retryAfterRestartCap.results[0]?.lmsWorkId, r4RemoteId);
        assert.strictEqual(spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)?.teacherComment, "Bản mới của tab B (R4)");

        // Even when LMS returns < 20 items WITHOUT r4RemoteId (eventual consistency lag / hidden work),
        // durable receipt MUST STILL block blind CreateStudentWork (0 duplicates)!
        const savedCreatedWork = activeP11()[0];
        clearWorksForClass(p11LmsId);
        const retryMissingLive = await upsertClassSpckViaApi(optsA11);
        assert.strictEqual(createWorkCalls, 1, "R4 (<20 thiếu mã biên nhận): vẫn phải chặn 0 CreateStudentWork trùng!");
        assert.strictEqual(retryMissingLive.pendingVerificationCount, 1);
        assert.strictEqual(retryMissingLive.results[0]?.lmsWorkId, r4RemoteId);
        assert.strictEqual(spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14)?.lmsWorkId, r4RemoteId);

        // Once LMS < 20 returns r4RemoteId as the sole active work, retry safely updates in-place (0 creates!) & marks receipt VERIFIED!
        studentWorksDb.push(savedCreatedWork);
        const retryReconcile = await upsertClassSpckViaApi(optsA11);
        assert.strictEqual(createWorkCalls, 1, "R4 (reconcile): phải update in-place, 0 CreateStudentWork mới!");
        assert.strictEqual(updateWorkCalls, 1, "R4 (reconcile): phải gọi 1 UpdateStudentWork trên đúng mã biên nhận!");
        assert.strictEqual(retryReconcile.verifiedCount, 1);
        assert.strictEqual(retryReconcile.failedCount, 0);
        assert.strictEqual(spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14), undefined);
        assert.strictEqual(spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14)?.status, "VERIFIED");

        // Clear session -> marks receipt CLEARED so subsequent fresh upload creates cleanly!
        await clearSessionSpckViaApi({
          classId: p11ClassCode,
          sessionNumber: 14,
          studentIds: [p11StuId],
          lmsClassIdOverride: p11LmsId,
          graphqlEndpoint: gqlUrl,
        });
        assert.strictEqual(spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14)?.status, "CLEARED");
      }

      // [V3928-FINDINGS-01-02-03-04] Comprehensive tests for Audit v3.9.27 Findings #01, #02, #03, #04
      {
        // #01A: Partial GraphQL error on CreateStudentWork returning work ID -> durable UNVERIFIED receipt,
        // PENDING_VERIFICATION (no Playwright fallback), job_logs entry, restart retry blocked (0 duplicates)!
        clearWorksForClass(p11LmsId);
        spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, { clearUnverifiedReceipt: true });
        approveA11("v3928_01_create_partial");
        createWorkCalls = 0;
        forcePartialCreateGraphqlError = true;
        let res01Create: any;
        try {
          res01Create = await upsertClassSpckViaApi(optsA11);
        } finally {
          forcePartialCreateGraphqlError = false;
        }
        const created01Id = activeP11()[0]?.id || "";
        assert.ok(Boolean(created01Id), "#01A: CreateStudentWork partial error must have created ID on LMS");
        assert.strictEqual(createWorkCalls, 1);
        assert.strictEqual(res01Create.pendingVerificationCount, 1);
        assert.strictEqual(res01Create.failedCount, 0);
        assert.strictEqual(res01Create.results[0]?.status, "PENDING_VERIFICATION");
        assert.strictEqual(res01Create.results[0]?.lmsWorkId, created01Id);
        assert.strictEqual(spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14)?.lmsWorkId, created01Id);
        assert.strictEqual(spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14)?.operation, "CREATE");
        const logs01 = getDb()
          .prepare(`SELECT message FROM job_logs WHERE classId = ? AND studentId = ?`)
          .all(p11ClassCode, p11StuId) as Array<{ message: string }>;
        assert.ok(logs01.some((l) => l.message.includes(created01Id)), "#01A: job_logs must contain created ID");

        // Restart + clear LMS visibility (simulate hidden work) + re-approve -> 0 duplicate CreateStudentWork!
        closeDb();
        clearWorksForClass(p11LmsId);
        approveA11("v3928_01_create_retry_after_restart");
        const retry01AfterRestart = await upsertClassSpckViaApi(optsA11);
        assert.strictEqual(createWorkCalls, 1, "#01A (restart retry): 0 duplicate CreateStudentWork!");
        assert.strictEqual(retry01AfterRestart.pendingVerificationCount, 1);
        assert.strictEqual(retry01AfterRestart.results[0]?.lmsWorkId, created01Id);

        // #01B: Partial GraphQL error on UpdateStudentWork returning work ID -> durable UNVERIFIED receipt + PENDING_VERIFICATION!
        clearWorksForClass(p11LmsId);
        spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, { clearUnverifiedReceipt: true });
        const existingUpdWork = makeMockWork({
          id: "6b39280100000000000000b1",
          classId: p11LmsId,
          sessionNumber: 14,
          studentId: p11StuId,
          title: "Old Title Before Partial Update",
        });
        studentWorksDb.push(existingUpdWork);
        approveA11("v3928_01_update_partial");
        updateWorkCalls = 0;
        forcePartialUpdateGraphqlError = true;
        let res01Update: any;
        try {
          res01Update = await upsertClassSpckViaApi(optsA11);
        } finally {
          forcePartialUpdateGraphqlError = false;
        }
        assert.strictEqual(updateWorkCalls, 1);
        assert.strictEqual(res01Update.pendingVerificationCount, 1);
        assert.strictEqual(res01Update.failedCount, 0);
        assert.strictEqual(res01Update.results[0]?.status, "PENDING_VERIFICATION");
        assert.strictEqual(res01Update.results[0]?.lmsWorkId, existingUpdWork.id);
        const rcpt01Upd = spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14);
        assert.strictEqual(rcpt01Upd?.lmsWorkId, existingUpdWork.id);
        assert.strictEqual(rcpt01Upd?.operation, "UPDATE");

        // #02: Clearing 0 works (LMS returns empty list) MUST NOT unlock an UNVERIFIED receipt!
        clearWorksForClass(p11LmsId);
        spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, { clearUnverifiedReceipt: true });
        const unprovedId02 = "6b39280200000000000000a2";
        approveA11("v3928_02_clear_zero");
        spckLmsReceiptRepo.recordUnverified({
          classId: p11ClassCode,
          studentId: p11StuId,
          sessionNumber: 14,
          lmsWorkId: unprovedId02,
          operation: "CREATE",
          submittedDraftVersion: spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!.draftVersion,
          submittedContentHash: spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!.approvedContentHash,
        });
        // Calling clearSessionSubmissionHistory WITHOUT { clearUnverifiedReceipt: true } MUST preserve UNVERIFIED receipt!
        spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14);
        assert.strictEqual(
          spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14)?.lmsWorkId,
          unprovedId02,
          "#02: clearSessionSubmissionHistory mặc định không được xóa biên nhận UNVERIFIED!"
        );
        // Re-approve teacher draft, then clearSessionSpckViaApi against empty LMS (0 works) -> MUST FAIL CLOSED!
        approveA11("v3928_02_keep_draft");
        const commentBeforeClear02 = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!.teacherComment;
        await assert.rejects(
          () =>
            clearSessionSpckViaApi({
              classId: p11ClassCode,
              sessionNumber: 14,
              studentIds: [p11StuId],
              lmsClassIdOverride: p11LmsId,
              graphqlEndpoint: gqlUrl,
            }),
          /Unverified Write Receipt|Không tìm thấy.*mã bài SPCK|chưa có bằng chứng/i,
          "#02: xóa 0 bài trên LMS phải dừng fail-closed, không được mở khóa biên nhận UNVERIFIED!"
        );
        assert.strictEqual(
          spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14)?.lmsWorkId,
          unprovedId02,
          "#02: biên nhận UNVERIFIED vẫn phải giữ nguyên sau lệnh xóa 0 bài!"
        );
        assert.strictEqual(
          spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)?.teacherComment,
          commentBeforeClear02,
          "#02: nháp của giáo viên phải giữ nguyên!"
        );
        // Subsequent upload MUST STILL be blocked with 0 duplicate CreateStudentWork!
        createWorkCalls = 0;
        const blockedAfterEmptyClear = await upsertClassSpckViaApi(optsA11);
        assert.strictEqual(createWorkCalls, 0, "#02: sau lệnh xóa 0 bài, gửi lại vẫn phải chặn 0 CreateStudentWork!");
        assert.strictEqual(blockedAfterEmptyClear.pendingVerificationCount, 1);
        assert.strictEqual(blockedAfterEmptyClear.results[0]?.lmsWorkId, unprovedId02);

        // Once the exact unprovedId02 IS active on LMS and deleted (deletedCount=1), clearSessionSpckViaApi unlocks it cleanly!
        studentWorksDb.push(
          makeMockWork({
            id: unprovedId02,
            classId: p11LmsId,
            sessionNumber: 14,
            studentId: p11StuId,
            title: "Actual Work To Delete",
          })
        );
        const realClear02 = await clearSessionSpckViaApi({
          classId: p11ClassCode,
          sessionNumber: 14,
          studentIds: [p11StuId],
          lmsClassIdOverride: p11LmsId,
          graphqlEndpoint: gqlUrl,
        });
        assert.strictEqual(realClear02.deletedCount, 1);
        assert.strictEqual(spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14)?.status, "CLEARED");

        // #03: Read-after-Write matching content with DIFFERENT work ID (written A vs read-back B):
        // MUST NOT mark VERIFIED, MUST NOT overwrite receipt A with B, MUST log BOTH A & B, return PENDING_VERIFICATION!
        clearWorksForClass(p11LmsId);
        spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, { clearUnverifiedReceipt: true });
        approveA11("v3928_03_id_mismatch");
        createWorkCalls = 0;
        const bogusReadIdB = "6b39280300000000000000bb";
        rewritePostCreateReadWorkId = bogusReadIdB;
        let res03: any;
        try {
          res03 = await upsertClassSpckViaApi(optsA11);
        } finally {
          rewritePostCreateReadWorkId = null;
        }
        const writtenIdA = activeP11()[0]?.id || "";
        assert.ok(Boolean(writtenIdA) && writtenIdA !== bogusReadIdB);
        assert.strictEqual(res03.verifiedCount, 0, "#03: không được đánh dấu VERIFIED khi lệch ID A vs B!");
        assert.strictEqual(res03.pendingVerificationCount, 1);
        assert.strictEqual(res03.failedCount, 0);
        assert.strictEqual(res03.results[0]?.status, "PENDING_VERIFICATION");
        assert.strictEqual(res03.results[0]?.lmsWorkId, writtenIdA);
        const rcpt03 = spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14);
        assert.strictEqual(rcpt03?.lmsWorkId, writtenIdA, "#03: biên nhận phải giữ nguyên mã A, cấm ghi đè bằng mã B!");
        assert.strictEqual(rcpt03?.status, "UNVERIFIED");
        assert.ok(
          String(rcpt03?.errorReason || "").includes(writtenIdA) &&
            String(rcpt03?.errorReason || "").includes(bogusReadIdB),
          "#03: errorReason phải ghi đủ cả mã A và mã B!"
        );
        const logs03 = getDb()
          .prepare(`SELECT level, message FROM job_logs WHERE classId = ? AND studentId = ?`)
          .all(p11ClassCode, p11StuId) as Array<{ level: string; message: string }>;
        assert.ok(
          logs03.some((l) => l.level === "WARN" && l.message.includes(writtenIdA) && l.message.includes(bogusReadIdB)),
          "#03: job_logs WARN phải chứa cả mã A và mã B!"
        );
        // Direct repo guard: markVerified with different ID B MUST refuse to overwrite UNVERIFIED receipt A!
        const refuseMark03 = spckLmsReceiptRepo.markVerified(p11ClassCode, p11StuId, 14, bogusReadIdB);
        assert.strictEqual(refuseMark03.changes, 0, "#03: spckLmsReceiptRepo.markVerified phải từ chối ghi đè A bằng B!");
        assert.strictEqual(spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14)?.lmsWorkId, writtenIdA);

        // #04: Playwright modal fallback records durable UNVERIFIED receipt IMMEDIATELY on HTTP 200
        // BEFORE Read-after-Write title check -> survives restart & blocks subsequent retries!
        clearWorksForClass(p11LmsId);
        spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, { clearUnverifiedReceipt: true });
        approveA11("v3928_04_modal_receipt");
        const modalRec04 = spckUploadRepo.findOne(p11ClassCode, p11StuId)!;
        const modalSess04 = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!;
        const modalWorkId04 = "6b3928040000000000000044";
        let modalOpen = false;
        const makeFakeModalLocator = (opts: {
          count?: number | (() => number);
          visible?: boolean | (() => boolean);
          text?: string;
          inputVal?: string;
          enabled?: boolean;
          evalResult?: any;
          onClick?: () => void;
        }): any => {
          const resolveCount = () => (typeof opts.count === "function" ? opts.count() : (opts.count ?? 1));
          const resolveVisible = () => (typeof opts.visible === "function" ? opts.visible() : (opts.visible ?? true));
          const loc: any = {
            count: async () => resolveCount(),
            first: () => loc,
            last: () => loc,
            nth: () => loc,
            isVisible: async () => resolveVisible(),
            isEnabled: async () => opts.enabled ?? true,
            waitFor: async () => {},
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
            getAttribute: async () => "",
            evaluate: async () => (opts.evalResult !== undefined ? opts.evalResult : true),
            locator: (sel: string) => {
              if (sel.includes("0?2") || sel.includes("02")) {
                return makeFakeModalLocator({ visible: false, count: 0 });
              }
              if (sel.includes("Sản phẩm của học sinh") || sel.includes("Sản phẩm học viên")) {
                return makeFakeModalLocator({
                  visible: true,
                  count: 1,
                  onClick: () => {
                    modalOpen = true;
                  },
                });
              }
              if (sel.includes("Xem chi tiết") || sel.includes("Thêm sản phẩm") || sel.includes("add")) {
                return makeFakeModalLocator({ visible: false, count: 0 });
              }
              if (sel.includes('type="file"')) {
                return makeFakeModalLocator({ visible: true, count: 1 });
              }
              if (sel.includes("youtube") || sel.includes("video")) {
                return makeFakeModalLocator({ visible: false, count: 0 });
              }
              if (sel.includes("input#title") || sel.includes('name="title"') || sel.includes("Tiêu đề")) {
                return makeFakeModalLocator({ visible: true, count: 1, inputVal: modalSess04.projectTitle });
              }
              if (sel.includes("textarea") || sel.includes("comment") || sel.includes("Nhận xét")) {
                return makeFakeModalLocator({ visible: true, count: 1, inputVal: modalSess04.teacherComment });
              }
              if (sel.includes("Lưu") || sel.includes("Save") || sel.includes("submit")) {
                return makeFakeModalLocator({ visible: true, count: 1, enabled: true });
              }
              return makeFakeModalLocator({ visible: true, count: 1, text: "Nguyễn Minh Khôi", evalResult: true });
            },
          };
          return loc;
        };
        const fakeModalPage: any = {
          locator: (sel: string) => {
            if (sel.includes("MuiSnackbar") || sel.includes("toast") || sel.includes("Forbidden") || sel.includes("MuiAlert")) {
              return makeFakeModalLocator({ visible: false, count: 0 });
            }
            if (sel.includes("MuiDialog-root") || sel.includes('role="dialog"') || sel.includes("MuiDialog-paper")) {
              return makeFakeModalLocator({
                visible: () => modalOpen,
                count: () => (modalOpen ? 1 : 0),
                text: "Nguyễn Minh Khôi",
              });
            }
            return makeFakeModalLocator({ visible: true, count: 1, text: "Nguyễn Minh Khôi", evalResult: true });
          },
          waitForResponse: async (predicate: any) => {
            const thumbResp = {
              status: () => 200,
              url: () => "https://resources.mindx.edu.vn/api/v1/resources",
              request: () => ({ method: () => "POST", postData: () => "" }),
              json: async () => ({
                url: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-04.png",
                data: { url: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-04.png" },
              }),
            };
            const saveResp = {
              status: () => 200,
              url: () => "https://lms-api.mindx.edu.vn/",
              request: () => ({ method: () => "POST", postData: () => "CreateStudentWork" }),
              json: async () => ({
                data: {
                  studentWorks: {
                    create: {
                      id: modalWorkId04,
                      latestData: {
                        title: "MISMATCHED_MODAL_TITLE",
                        comment: modalSess04.teacherComment,
                      },
                    },
                  },
                },
              }),
            };
            if (typeof predicate === "function") {
              try {
                if (await predicate(saveResp)) return saveResp;
              } catch {}
              try {
                if (await predicate(thumbResp)) return thumbResp;
              } catch {}
            }
            return saveResp;
          },
          waitForTimeout: async () => {},
          keyboard: {
            press: async (key: string) => {
              if (key === "Escape") modalOpen = false;
            },
          },
          on: () => {},
          off: () => {},
        };
        let modalErrCaught: any = null;
        try {
          await (SpckUploader as any).uploadSingleStudentViaRealLmsModal({
            page: fakeModalPage,
            interceptor: {
              reset: () => {},
              getLastError: () => null,
              dismissForbiddenToast: async () => {},
            },
            normalizedClassId: p11ClassCode,
            targetSessionNumber: 14,
            record: {
              ...modalRec04,
              projectTitle: modalSess04.projectTitle,
              teacherComment: modalSess04.teacherComment,
              thumbnailPath: "",
            },
            fullName: "Nguyễn Minh Khôi",
            studentsInClass: [{ studentId: p11StuId, fullName: "Nguyễn Minh Khôi" }],
            expectedHash: modalSess04.approvedContentHash,
            screenshots: [],
            attachments: [],
            youtubeUrls: [],
            relatedLinks: [],
          });
        } catch (err) {
          modalErrCaught = err;
        }
        assert.ok(modalErrCaught, "#04: modal title mismatch must still fail Read-after-Write");
        assert.strictEqual(
          modalErrCaught.savedWorkId,
          modalWorkId04,
          `#04: thrown error must carry savedWorkId (caught=${modalErrCaught?.message})`
        );
        // Simulate app restart & verify receipt persisted BEFORE Read-after-Write failure!
        closeDb();
        const modalRcptAfterRestart = spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14);
        assert.strictEqual(
          modalRcptAfterRestart?.lmsWorkId,
          modalWorkId04,
          "#04: Playwright modal phải lưu biên nhận UNVERIFIED ngay khi nhận HTTP 200 trước kiểm tra tiêu đề và sống qua restart!"
        );
        const modalLogs04 = getDb()
          .prepare(`SELECT message FROM job_logs WHERE classId = ? AND studentId = ?`)
          .all(p11ClassCode, p11StuId) as Array<{ message: string }>;
        assert.ok(
          modalLogs04.some((l) => l.message.includes(modalWorkId04)),
          "#04: job_logs phải chứa mã bài modal vừa lưu!"
        );
        // Both Playwright fallback AND API retry MUST now block duplicate creation!
        const pwRetry04 = await SpckUploader.uploadApprovedSpck({
          classId: p11ClassCode,
          sessionNumber: 14,
          studentIds: [p11StuId],
          forcePlaywright: true,
        });
        assert.strictEqual(pwRetry04.pendingVerificationCount, 1, "#04: retry Playwright sau restart phải bị chặn!");
        assert.strictEqual(pwRetry04.results[0]?.status, "PENDING_VERIFICATION");
        assert.strictEqual(pwRetry04.results[0]?.lmsWorkId, modalWorkId04);

        createWorkCalls = 0;
        const apiRetry04 = await upsertClassSpckViaApi(optsA11);
        assert.strictEqual(createWorkCalls, 0, "#04: retry API sau modal receipt phải chặn 0 CreateStudentWork!");
        assert.strictEqual(apiRetry04.pendingVerificationCount, 1);
        assert.strictEqual(apiRetry04.results[0]?.lmsWorkId, modalWorkId04);

        spckLmsReceiptRepo.clearSession(p11ClassCode, p11StuId, 14);

        // #04-R2 [P1-F04-MODAL-FINALLY-RACE]: Concurrent POST /api/spck/save-draft during
        // uploadSingleStudentViaRealLmsModal's `finally` (`await page.waitForTimeout(300)`):
        // receipt MUST stay UNVERIFIED (NOT flipped to VERIFIED before `finally` + `spckUploadRepo.markVerified`),
        // Tab B's draft MUST survive untouched, and after restart + re-approve + empty LMS search,
        // BOTH API and Playwright retry MUST block with 0 duplicate CreateStudentWork!
        {
          const { authService } = await import("../src/lib/playwright/auth");
          const { LmsHelpers } = await import("../src/lib/playwright/lms-helpers");
          const { POST: saveDraftPost } = await import("../src/app/api/spck/save-draft/route");
          const { NextRequest } = await import("next/server");

          clearWorksForClass(p11LmsId);
          spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
            clearUnverifiedReceipt: true,
          });
          const raceTitle = "SPCK Race Modal Buổi 14";
          const raceCommentV1 =
            "- **Điểm mạnh của học viên:** Hoàn thành sản phẩm đúng tiến độ (bản duyệt V1).\n" +
            "- **Điểm cần cải thiện:** Bổ sung mô tả ngắn gọn.\n" +
            "- **Lời khuyên:** Tiếp tục hoàn thiện thêm tính năng mới.";
          const raceCommentTabB =
            "- **Điểm mạnh của học viên:** Bản chỉnh sửa song song từ Tab B trong lúc modal đang finally.\n" +
            "- **Điểm cần cải thiện:** Kiểm tra lại âm thanh.\n" +
            "- **Lời khuyên:** Giữ vững phong độ.";

          spckSessionRepo.saveSessionDraft({
            classId: p11ClassCode,
            studentId: p11StuId,
            sessionNumber: 14,
            localFolderPath: p11Dir,
            isConfirmedByTeacher: 1,
            projectTitle: raceTitle,
            thumbnailPath: p11Thumb,
            screenshotsJson: "[]",
            attachmentsJson: "[]",
            youtubeUrlsJson: "[]",
            relatedLinksJson: "[]",
            teacherComment: raceCommentV1,
            draftStatus: "WAITING_APPROVAL",
            updateSharedPool: true,
          });
          const approvedRaceRes = spckSessionRepo.approveSessionDraft(p11ClassCode, p11StuId, 14);
          assert.ok(approvedRaceRes.success && approvedRaceRes.record.draftStatus === "APPROVED");
          const approvedRaceSess = approvedRaceRes.record;

          const raceModalWorkId = "6b3928040000000000000099";
          const thumbSha256 = crypto
            .createHash("sha256")
            .update(fs.readFileSync(p11Thumb))
            .digest("hex");
          let raceModalOpen = false;
          let raceEscapeCount = 0;
          let raceSaveResponded = false;
          let tabBMutatedDuringFinally = false;
          let tabBHttpStatus = 0;

          const makeRaceModalLocator = (opts: {
            count?: number | (() => number);
            visible?: boolean | (() => boolean);
            text?: string;
            inputVal?: string;
            enabled?: boolean;
            attrClass?: string;
            evalResult?: any;
            onClick?: () => void;
          }): any => {
            const resolveCount = () =>
              typeof opts.count === "function" ? opts.count() : (opts.count ?? 1);
            const resolveVisible = () =>
              typeof opts.visible === "function" ? opts.visible() : (opts.visible ?? true);
            const loc: any = {
              count: async () => resolveCount(),
              first: () => loc,
              last: () => loc,
              nth: () => loc,
              isVisible: async () => resolveVisible(),
              isEnabled: async () => opts.enabled ?? true,
              waitFor: async () => {},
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
              getAttribute: async (name: string) =>
                name === "class" ? (opts.attrClass ?? "active") : "",
              evaluate: async (fn?: any) => {
                if (opts.evalResult !== undefined) return opts.evalResult;
                if (typeof fn === "function") {
                  try {
                    return fn({
                      classList: { contains: (cls: string) => cls === "active" },
                      naturalWidth: 500,
                      src: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-race.png",
                    });
                  } catch {
                    return true;
                  }
                }
                return true;
              },
              locator: (sel: string) => {
                if (sel.includes("0?2") || sel.includes("02")) {
                  return makeRaceModalLocator({ visible: false, count: 0 });
                }
                if (sel.includes("Sản phẩm của học sinh") || sel.includes("Sản phẩm học viên")) {
                  return makeRaceModalLocator({
                    visible: true,
                    count: 1,
                    onClick: () => {
                      raceModalOpen = true;
                    },
                  });
                }
                if (
                  sel.includes("Xem chi tiết") ||
                  sel.includes("Thêm sản phẩm") ||
                  sel.includes("add")
                ) {
                  return makeRaceModalLocator({ visible: false, count: 0 });
                }
                if (sel.includes('type="file"')) {
                  return makeRaceModalLocator({ visible: true, count: 1 });
                }
                if (sel.includes("youtube") || sel.includes("video")) {
                  return makeRaceModalLocator({ visible: false, count: 0 });
                }
                if (
                  sel.includes("input#title") ||
                  sel.includes('name="title"') ||
                  sel.includes("Tiêu đề")
                ) {
                  return makeRaceModalLocator({ visible: true, count: 1, inputVal: raceTitle });
                }
                if (
                  sel.includes("textarea") ||
                  sel.includes("comment") ||
                  sel.includes("Nhận xét")
                ) {
                  return makeRaceModalLocator({
                    visible: true,
                    count: 1,
                    inputVal: raceCommentV1,
                  });
                }
                if (sel.includes("Lưu") || sel.includes("Save") || sel.includes("submit")) {
                  return makeRaceModalLocator({ visible: true, count: 1, enabled: true });
                }
                return makeRaceModalLocator({
                  visible: true,
                  count: 1,
                  text: "Nguyễn Minh Khôi",
                });
              },
            };
            return loc;
          };

          const raceModalPage: any = {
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
                return makeRaceModalLocator({ visible: false, count: 0 });
              }
              if (
                sel.includes("MuiDialog-root") ||
                sel.includes('role="dialog"') ||
                sel.includes("MuiDialog-paper")
              ) {
                return makeRaceModalLocator({
                  visible: () => raceModalOpen,
                  count: () => (raceModalOpen ? 1 : 0),
                  text: "Nguyễn Minh Khôi",
                });
              }
              return makeRaceModalLocator({
                visible: true,
                count: 1,
                text: "Nguyễn Minh Khôi",
                attrClass: "active",
              });
            },
            waitForResponse: async (predicate: any) => {
              const thumbResp = {
                status: () => 200,
                url: () => "https://resources.mindx.edu.vn/api/v1/resources",
                request: () => ({ method: () => "POST", postData: () => "" }),
                json: async () => ({
                  url: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-race.png",
                  data: {
                    url: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-race.png",
                  },
                }),
              };
              const saveResp = {
                status: () => 200,
                url: () => "https://lms-api.mindx.edu.vn/",
                request: () => ({ method: () => "POST", postData: () => "CreateStudentWork" }),
                json: async () => ({
                  data: {
                    studentWorks: {
                      create: {
                        id: raceModalWorkId,
                        latestData: {
                          title: raceTitle,
                          comment: raceCommentV1,
                          thumbnail: {
                            name: path.basename(p11Thumb),
                            url: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-race.png",
                            byteSha256: thumbSha256,
                          },
                        },
                      },
                    },
                  },
                }),
              };
              if (typeof predicate === "function") {
                try {
                  if (await predicate(saveResp)) {
                    raceSaveResponded = true;
                    return saveResp;
                  }
                } catch {}
                try {
                  if (await predicate(thumbResp)) return thumbResp;
                } catch {}
              }
              raceSaveResponded = true;
              return saveResp;
            },
            waitForTimeout: async (ms: number) => {
              // Trigger concurrent Tab B edit STRICTLY during modal's `finally` (`waitForTimeout(300)`)!
              if (ms === 300 && raceSaveResponded && !tabBMutatedDuringFinally) {
                tabBMutatedDuringFinally = true;
                const req = new NextRequest("http://127.0.0.1:3000/api/spck/save-draft", {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    origin: "http://127.0.0.1:3000",
                    host: "127.0.0.1:3000",
                  },
                  body: JSON.stringify({
                    classId: p11ClassCode,
                    studentId: p11StuId,
                    sessionNumber: 14,
                    expectedVersion: approvedRaceSess.draftVersion,
                    teacherComment: raceCommentTabB,
                  }),
                });
                const res = await saveDraftPost(req);
                tabBHttpStatus = res.status;
              }
            },
            keyboard: {
              press: async (key: string) => {
                if (key === "Escape") {
                  raceEscapeCount++;
                  // Keep modal open after the first Escape inside `try` so `finally` executes its
                  // real `modal.isVisible() -> Escape -> waitForTimeout(300)` cleanup branch!
                  if (raceEscapeCount >= 2) {
                    raceModalOpen = false;
                  }
                }
              },
            },
            on: () => {},
            off: () => {},
          };

          const origEnsureAuth = authService.ensureAuthenticated.bind(authService);
          const origOpenDrawer = LmsHelpers.openClassDrawer;
          const origSwitchTab = LmsHelpers.switchDrawerTab;
          let raceRes: any;
          try {
            (authService as any).ensureAuthenticated = async () => {};
            (LmsHelpers as any).openClassDrawer = async () => {};
            (LmsHelpers as any).switchDrawerTab = async () => {};
            raceRes = await SpckUploader.runUploadInternal({
              classId: p11ClassCode,
              sessionNumber: 14,
              studentIds: [p11StuId],
              forcePlaywright: true,
              customPage: raceModalPage,
            });
          } finally {
            (authService as any).ensureAuthenticated = origEnsureAuth;
            (LmsHelpers as any).openClassDrawer = origOpenDrawer;
            (LmsHelpers as any).switchDrawerTab = origSwitchTab;
          }

          assert.strictEqual(
            tabBMutatedDuringFinally,
            true,
            "#04-R2: test harness MUST fire Tab B edit during modal finally waitForTimeout(300)!"
          );
          assert.strictEqual(tabBHttpStatus, 200, "#04-R2: Tab B save-draft phải trả HTTP 200!");
          assert.strictEqual(raceRes.verifiedCount, 0, "#04-R2: không được chốt VERIFIED khi Tab B sửa trong finally!");
          assert.strictEqual(raceRes.failedCount, 1);
          assert.strictEqual(raceRes.results[0]?.status, "FAILED");
          assert.strictEqual(raceRes.results[0]?.lmsWorkId, raceModalWorkId);
          assert.match(String(raceRes.results[0]?.errorMessage || ""), /Integrity Guard/i);

          // Tab B's draft MUST be 100% preserved (never clobbered by recordSessionFailure or markVerified)!
          const sessAfterRace = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!;
          assert.strictEqual(sessAfterRace.draftStatus, "WAITING_APPROVAL");
          assert.strictEqual(sessAfterRace.teacherComment, raceCommentTabB);
          assert.strictEqual(sessAfterRace.lastVerifiedLmsWorkId, null);

          // Receipt MUST remain UNVERIFIED (NOT prematurely flipped to VERIFIED before finally)!
          const rcptBeforeRestart = spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14);
          assert.strictEqual(rcptBeforeRestart?.status, "UNVERIFIED", "#04-R2: biên nhận phải giữ nguyên UNVERIFIED!");
          assert.strictEqual(rcptBeforeRestart?.lmsWorkId, raceModalWorkId);
          assert.match(String(rcptBeforeRestart?.errorReason || ""), /Integrity Guard/i);

          const raceLogs = getDb()
            .prepare(`SELECT level, message FROM job_logs WHERE classId = ? AND studentId = ?`)
            .all(p11ClassCode, p11StuId) as Array<{ level: string; message: string }>;
          assert.ok(
            raceLogs.some((l) => l.level === "WARN" && l.message.includes(raceModalWorkId)),
            "#04-R2: job_logs WARN phải ghi lại mã bài modal khi gặp Integrity Guard drift!"
          );

          // Simulate restart + re-approve Tab B's draft + empty LMS search -> 0 duplicate CreateStudentWork!
          closeDb();
          assert.strictEqual(
            spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14)?.lmsWorkId,
            raceModalWorkId,
            "#04-R2: biên nhận UNVERIFIED phải sống qua restart!"
          );
          spckSessionRepo.approveSessionDraft(p11ClassCode, p11StuId, 14);
          clearWorksForClass(p11LmsId);

          createWorkCalls = 0;
          const apiAfterRace = await upsertClassSpckViaApi(optsA11);
          assert.strictEqual(
            createWorkCalls,
            0,
            "#04-R2: sau restart + duyệt lại Tab B, API retry PHẢI chặn 0 CreateStudentWork!"
          );
          assert.strictEqual(apiAfterRace.pendingVerificationCount, 1);
          assert.strictEqual(apiAfterRace.results[0]?.status, "PENDING_VERIFICATION");
          assert.strictEqual(apiAfterRace.results[0]?.lmsWorkId, raceModalWorkId);

          const pwAfterRace = await SpckUploader.uploadApprovedSpck({
            classId: p11ClassCode,
            sessionNumber: 14,
            studentIds: [p11StuId],
            forcePlaywright: true,
          });
          assert.strictEqual(
            pwAfterRace.pendingVerificationCount,
            1,
            "#04-R2: sau restart + duyệt lại Tab B, Playwright retry PHẢI chặn!"
          );
          assert.strictEqual(pwAfterRace.results[0]?.status, "PENDING_VERIFICATION");
          assert.strictEqual(pwAfterRace.results[0]?.lmsWorkId, raceModalWorkId);

          spckLmsReceiptRepo.clearSession(p11ClassCode, p11StuId, 14);
        }

        // [V3929-LMS-MODAL] Regression tests for Audit v3.9.28 LMS-1, LMS-2, LMS-3, LMS-4 & Modal-1
        {
          const defaultApiOpts = { ...optsA11, graphqlEndpoint: undefined };
          const withJsonBody = (res: any, obj: any) => ({
            ...res,
            body: Buffer.from(JSON.stringify(obj)),
          });
          const installV3929MockTransport = (
            handler: (req: any, forward: () => Promise<any>) => Promise<any>
          ) => {
            setLmsHttpTransportForTest(async ({ url, method, headers, body, timeoutMs }) => {
              if (url.includes("securetoken")) {
                return {
                  status: 200,
                  headers: {},
                  body: Buffer.from(
                    JSON.stringify({
                      id_token: makeJwt(process.env.LMS_USERNAME!, "uid_teacher_v3923"),
                      refresh_token: "mockTeacherV3929",
                      expires_in: 3600,
                    })
                  ),
                };
              }
              if (url.includes("/api/v1/resources")) {
                return forwardHttpToLocalServer({
                  port: addr.port,
                  pathName: "/api/v1/resources",
                  method,
                  headers,
                  body,
                  timeoutMs,
                });
              }
              const parsedReq = JSON.parse(String(body));
              const forward = async () =>
                forwardHttpToLocalServer({
                  port: addr.port,
                  pathName: "/graphql",
                  method,
                  headers,
                  body,
                  timeoutMs,
                });
              return handler(parsedReq, forward);
            });
          };

          const prevEnvApiUrl = process.env.MINDX_LMS_API_URL;
          delete process.env.MINDX_LMS_API_URL;
          try {
            // LMS-1: Committed CreateStudentWork returning HTTP 200 + field-level UNAUTHENTICATED/Unauthorized
            // MUST NOT trigger token-refresh/bootstrap retry -> exactly 1 create, UNVERIFIED receipt, PENDING_VERIFICATION!
            clearWorksForClass(p11LmsId);
            spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
              clearUnverifiedReceipt: true,
            });
            approveA11("v3929_lms1_auth_partial");
            createWorkCalls = 0;
            installV3929MockTransport(async (req, forward) => {
              const res = await forward();
              if (req.operationName === "CreateStudentWork" && createWorkCalls === 1) {
                const bodyObj = JSON.parse(res.body.toString("utf8"));
                bodyObj.data.studentWorks.create.latestData.thumbnail = null;
                bodyObj.errors = [
                  {
                    message: "Unauthorized",
                    path: ["studentWorks", "create", "latestData", "thumbnail"],
                    extensions: { code: "UNAUTHENTICATED" },
                  },
                ];
                return withJsonBody(res, bodyObj);
              }
              return res;
            });
            const lms1Res = await upsertClassSpckViaApi(defaultApiOpts);
            const lms1ActiveIds = activeP11().map((w) => w.id);
            const lms1Rcpt = spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14);
            assert.strictEqual(createWorkCalls, 1, "LMS-1: tuyệt đối không retry CreateStudentWork khi đã có id!");
            assert.strictEqual(lms1ActiveIds.length, 1);
            assert.strictEqual(lms1Res.pendingVerificationCount, 1);
            assert.strictEqual(lms1Res.results[0]?.status, "PENDING_VERIFICATION");
            assert.strictEqual(lms1Rcpt?.status, "UNVERIFIED");
            assert.strictEqual(lms1Rcpt?.lmsWorkId, lms1ActiveIds[0]);

            // LMS-2: Response lost ("socket hang up") AFTER server commit ->
            // durable in-flight UNVERIFIED receipt (lmsWorkId = '') persists before send, blocks Playwright fallback,
            // blocks direct & post-restart/re-approve retries on delayed empty reads, blocks clear-0 unlock,
            // and reconciles cleanly to VERIFIED once sole committed work becomes visible!
            clearWorksForClass(p11LmsId);
            spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
              clearUnverifiedReceipt: true,
            });
            approveA11("v3929_lms2_lost_response");
            createWorkCalls = 0;
            updateWorkCalls = 0;
            let delayedEmptyReads = 0;
            installV3929MockTransport(async (req, forward) => {
              const res = await forward();
              if (req.operationName === "CreateStudentWork" && createWorkCalls === 1) {
                throw new Error("socket hang up after server commit");
              }
              if (delayedEmptyReads > 0 && req.operationName === "FindAllStudentWorks") {
                delayedEmptyReads--;
                return withJsonBody(res, { data: { findAllStudentWorks: { data: [] } } });
              }
              return res;
            });
            const lms2First = await upsertClassSpckViaApi(defaultApiOpts);
            assert.strictEqual(createWorkCalls, 1, "LMS-2: lần 1 đã tạo đúng 1 bài trên server trước khi đứt kết nối");
            assert.strictEqual(activeP11().length, 1);
            assert.strictEqual(lms2First.pendingVerificationCount, 1);
            assert.strictEqual(lms2First.results[0]?.status, "PENDING_VERIFICATION");
            const lms2RcptAfterDrop = spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14);
            assert.strictEqual(lms2RcptAfterDrop?.status, "UNVERIFIED", "LMS-2: biên nhận in-flight UNVERIFIED phải được lưu!");
            assert.strictEqual(lms2RcptAfterDrop?.lmsWorkId, "");

            // Restart + re-approve + delayed empty reads -> BOTH API & Playwright MUST block with 0 duplicate creates!
            closeDb();
            assert.strictEqual(
              spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14)?.status,
              "UNVERIFIED",
              "LMS-2: biên nhận in-flight UNVERIFIED phải sống qua restart!"
            );
            approveA11("v3929_lms2_reapproved_retry");
            delayedEmptyReads = 2;
            const lms2RetryApi = await upsertClassSpckViaApi(defaultApiOpts);
            assert.strictEqual(createWorkCalls, 1, "LMS-2: sau restart + duyệt lại khi LMS trả [] phải chặn 0 CreateStudentWork!");
            assert.strictEqual(lms2RetryApi.pendingVerificationCount, 1);
            assert.strictEqual(lms2RetryApi.results[0]?.status, "PENDING_VERIFICATION");

            const lms2RetryPw = await SpckUploader.uploadApprovedSpck({
              classId: p11ClassCode,
              sessionNumber: 14,
              studentIds: [p11StuId],
              forcePlaywright: true,
            });
            assert.strictEqual(lms2RetryPw.pendingVerificationCount, 1, "LMS-2: Playwright fallback cũng phải bị chặn!");
            assert.strictEqual(lms2RetryPw.results[0]?.status, "PENDING_VERIFICATION");

            // Clearing 0 works against delayed empty LMS MUST NOT unlock unknown-ID in-flight receipt!
            delayedEmptyReads = 2;
            await assert.rejects(
              () => clearSessionSpckViaApi(defaultApiOpts),
              /Unverified Write Receipt/i,
              "LMS-2: xóa 0 bài không được mở khóa biên nhận in-flight chưa rõ ID!"
            );
            assert.strictEqual(
              spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14)?.status,
              "UNVERIFIED"
            );

            // Once LMS readback returns the 1 real committed work -> retry reconciles in place (0 duplicate creates) -> VERIFIED!
            delayedEmptyReads = 0;
            const committedLms2Id = activeP11()[0].id;
            const lms2Recover = await upsertClassSpckViaApi(defaultApiOpts);
            assert.strictEqual(createWorkCalls, 1, "LMS-2 recover: phải cập nhật tại chỗ, 0 tạo trùng!");
            assert.strictEqual(lms2Recover.verifiedCount, 1);
            const lms2RcptVerified = spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14);
            assert.strictEqual(lms2RcptVerified?.status, "VERIFIED");
            assert.strictEqual(lms2RcptVerified?.lmsWorkId, committedLms2Id);

            // Definite pre-execution HTTP 400 validation error with data=null cleanly clears unknown-ID in-flight receipt
            clearWorksForClass(p11LmsId);
            spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
              clearUnverifiedReceipt: true,
            });
            approveA11("v3929_lms2_http400_preexec");
            installV3929MockTransport(async (req, forward) => {
              if (req.operationName === "CreateStudentWork") {
                return {
                  status: 400,
                  headers: { "content-type": "application/json" },
                  body: Buffer.from(
                    JSON.stringify({
                      data: null,
                      errors: [{ message: "GRAPHQL_VALIDATION_FAILED: bad field" }],
                    })
                  ),
                };
              }
              return forward();
            });
            const lms2Http400 = await upsertClassSpckViaApi(defaultApiOpts);
            assert.strictEqual(lms2Http400.failedCount, 1);
            assert.strictEqual(
              spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14),
              undefined,
              "LMS-2: lỗi HTTP 400 validation (data=null) được phép giải phóng in-flight receipt!"
            );

            // [P1-LMS2-401-DEADLOCK] Pre-execution 401/403 / UNAUTHENTICATED / FORBIDDEN (data=null)
            // MUST clear unknown-ID in-flight receipt so teacher can re-login & upload cleanly (0 permanent deadlock),
            // while Attempt 2 socket-hangup AFTER 401 refresh MUST keep UNVERIFIED receipt!
            // 401A: Direct authTokenOverride HTTP 401 data:null -> clears in-flight -> re-login retry succeeds VERIFIED!
            clearWorksForClass(p11LmsId);
            spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
              clearUnverifiedReceipt: true,
            });
            approveA11("v3929_p1_401_deadlock_direct");
            createWorkCalls = 0;
            let rejectCreate401 = true;
            installV3929MockTransport(async (req, forward) => {
              if (req.operationName === "CreateStudentWork" && rejectCreate401) {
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
            const res401Direct = await upsertClassSpckViaApi({
              ...defaultApiOpts,
              authTokenOverride: "expired_direct_token",
            });
            assert.strictEqual(res401Direct.failedCount, 1, "401A: 401 pre-exec phải báo FAILED (không khóa PENDING_VERIFICATION)!");
            assert.strictEqual(res401Direct.pendingVerificationCount, 0);
            assert.strictEqual(
              spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14),
              undefined,
              "401A: phải xóa biên nhận in-flight rỗng sau 401 data=null!"
            );
            // Re-login succeeded -> re-approve & retry upload completes VERIFIED!
            rejectCreate401 = false;
            assert.strictEqual(spckSessionRepo.approveSessionDraft(p11ClassCode, p11StuId, 14).success, true);
            const res401Recovered = await upsertClassSpckViaApi({
              ...defaultApiOpts,
              authTokenOverride: "fresh_relogin_token",
            });
            assert.strictEqual(res401Recovered.verifiedCount, 1, "401A: sau khi đăng nhập lại phải gửi thành công VERIFIED!");
            assert.strictEqual(createWorkCalls, 1);

            // 401B: GraphQL HTTP 200 FORBIDDEN with all-null data ({ studentWorks: { create: null } }) -> clears in-flight!
            clearWorksForClass(p11LmsId);
            spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
              clearUnverifiedReceipt: true,
            });
            approveA11("v3929_p1_403_gql_forbidden");
            installV3929MockTransport(async (req, forward) => {
              if (req.operationName === "CreateStudentWork") {
                return {
                  status: 200,
                  headers: { "content-type": "application/json" },
                  body: Buffer.from(
                    JSON.stringify({
                      data: { studentWorks: { create: null } },
                      errors: [{ message: "Forbidden resource", extensions: { code: "FORBIDDEN" } }],
                    })
                  ),
                };
              }
              return forward();
            });
            const res403Gql = await upsertClassSpckViaApi(defaultApiOpts);
            assert.strictEqual(res403Gql.failedCount, 1, "401B: GraphQL FORBIDDEN data=null phải báo FAILED!");
            assert.strictEqual(res403Gql.pendingVerificationCount, 0);
            assert.strictEqual(
              spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14),
              undefined,
              "401B: GraphQL FORBIDDEN all-null data phải xóa in-flight receipt!"
            );

            // 401C: lmsHttpClient.gql Attempt 1 gets 401 data:null -> refresh fails -> Playwright bootstrap throws
            // BEFORE Attempt 2 is sent -> clears in-flight receipt -> subsequent retry after re-login succeeds!
            clearWorksForClass(p11LmsId);
            spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
              clearUnverifiedReceipt: true,
            });
            approveA11("v3929_p1_401_bootstrap_throw");
            createWorkCalls = 0;
            setLmsHttpTransportForTest(async ({ url, method, headers, body, timeoutMs }) => {
              if (url.includes("securetoken")) {
                return {
                  status: 400,
                  headers: { "content-type": "application/json" },
                  body: Buffer.from(JSON.stringify({ error: { message: "TOKEN_EXPIRED" } })),
                };
              }
              if (url.includes("/api/v1/resources")) {
                return forwardHttpToLocalServer({
                  port: addr.port,
                  pathName: "/api/v1/resources",
                  method,
                  headers,
                  body,
                  timeoutMs,
                });
              }
              const parsedReq = JSON.parse(String(body));
              if (parsedReq.operationName === "CreateStudentWork") {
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
              return forwardHttpToLocalServer({
                port: addr.port,
                pathName: "/graphql",
                method,
                headers,
                body,
                timeoutMs,
              });
            });
            lmsHttpMod.setLmsBootstrapHandlerForTest(async () => {
              throw new Error("Simulated SSO bootstrap failed after 401");
            });
            try {
              const res401Boot = await upsertClassSpckViaApi(defaultApiOpts);
              assert.strictEqual(res401Boot.failedCount, 1, "401C: bootstrap lỗi sau 401 data=null phải báo FAILED!");
              assert.strictEqual(res401Boot.pendingVerificationCount, 0);
              assert.strictEqual(
                spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14),
                undefined,
                "401C: bootstrap lỗi sau 401 data=null phải xóa in-flight receipt!"
              );
            } finally {
              lmsHttpMod.setLmsBootstrapHandlerForTest(async (role: "TEACHER" | "ADMIN") => ({
                role,
                username: process.env.LMS_USERNAME!,
                email: process.env.LMS_USERNAME!,
                userId: "uid_teacher_v3923",
                firebaseApiKey: "AIzaSyDummyKeyV3923",
                idToken: makeJwt(process.env.LMS_USERNAME!, "uid_teacher_v3923"),
                refreshToken: "mockTeacherRefreshTokenV3923",
                expiresAtMs: Date.now() + 3600_000,
                updatedAt: new Date().toISOString(),
              }));
            }
            installV3929MockTransport(async (_req, forward) => forward());
            assert.strictEqual(spckSessionRepo.approveSessionDraft(p11ClassCode, p11StuId, 14).success, true);
            const res401BootRecover = await upsertClassSpckViaApi(defaultApiOpts);
            assert.strictEqual(res401BootRecover.verifiedCount, 1, "401C: sau khi phục hồi phiên phải gửi thành công VERIFIED!");
            assert.strictEqual(createWorkCalls, 1);
            lmsHttpMod.setLmsBootstrapHandlerForTest(async (role: "TEACHER" | "ADMIN") => {
              throw new Error(`Unexpected Playwright bootstrap attempted for role=${role}`);
            });

            // 401D: Precision guard — Attempt 1 gets 401 data:null, token refresh SUCCEEDS, Attempt 2 IS dispatched
            // and commits on server, THEN hits "socket hang up" -> MUST keep UNVERIFIED receipt (NEVER clearInFlight)!
            clearWorksForClass(p11LmsId);
            spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
              clearUnverifiedReceipt: true,
            });
            approveA11("v3929_p1_401_then_attempt2_hangup");
            createWorkCalls = 0;
            let createAttempts401D = 0;
            installV3929MockTransport(async (req, forward) => {
              if (req.operationName === "CreateStudentWork") {
                createAttempts401D++;
                if (createAttempts401D === 1) {
                  return {
                    status: 401,
                    headers: { "content-type": "application/json" },
                    body: Buffer.from(JSON.stringify({ data: null, errors: [{ message: "Unauthorized" }] })),
                  };
                }
                // Attempt 2 commits on mock server, then response drops!
                await forward();
                throw new Error("socket hang up on attempt 2 after refresh");
              }
              return forward();
            });
            const res401D = await upsertClassSpckViaApi(defaultApiOpts);
            assert.strictEqual(createAttempts401D, 2, "401D: phải thực sự phát Attempt 2 sau khi refresh token!");
            assert.strictEqual(createWorkCalls, 1);
            assert.strictEqual(activeP11().length, 1);
            assert.strictEqual(res401D.pendingVerificationCount, 1, "401D: Attempt 2 rớt mạng PHẢI trả PENDING_VERIFICATION!");
            assert.strictEqual(
              spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14)?.status,
              "UNVERIFIED",
              "401D: Attempt 2 rớt mạng PHẢI giữ nguyên biên nhận in-flight UNVERIFIED!"
            );
            spckLmsReceiptRepo.clearSession(p11ClassCode, p11StuId, 14);

            // LMS-3: Read-after-Write returns DIFFERENT ID B AND DIFFERENT title ->
            // MUST check ID mismatch FIRST -> PENDING_VERIFICATION, keep receipt A UNVERIFIED, log BOTH A & B!
            clearWorksForClass(p11LmsId);
            spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
              clearUnverifiedReceipt: true,
            });
            approveA11("v3929_lms3_id_and_content_mismatch");
            createWorkCalls = 0;
            const lms3OtherId = "6b392903000000000000bbbb";
            installV3929MockTransport(async (req, forward) => {
              const res = await forward();
              if (req.operationName === "FindAllStudentWorks" && createWorkCalls > 0) {
                const payload = JSON.parse(res.body.toString("utf8"));
                const firstWork = payload?.data?.findAllStudentWorks?.data?.[0];
                if (firstWork) {
                  firstWork.id = lms3OtherId;
                  firstWork.latestData.title = "B - completely different title";
                }
                return withJsonBody(res, payload);
              }
              return res;
            });
            const lms3Res = await upsertClassSpckViaApi(defaultApiOpts);
            const lms3WrittenA = activeP11()[0].id;
            const lms3Rcpt = spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14);
            assert.strictEqual(lms3Res.pendingVerificationCount, 1, "LMS-3: lệch ID + lệch nội dung vẫn phải là PENDING_VERIFICATION!");
            assert.strictEqual(lms3Res.failedCount, 0);
            assert.strictEqual(lms3Res.results[0]?.status, "PENDING_VERIFICATION");
            assert.strictEqual(lms3Res.results[0]?.lmsWorkId, lms3WrittenA);
            assert.strictEqual(lms3Rcpt?.status, "UNVERIFIED");
            assert.strictEqual(lms3Rcpt?.lmsWorkId, lms3WrittenA);
            assert.ok(
              String(lms3Rcpt?.errorReason || "").includes(lms3WrittenA) &&
                String(lms3Rcpt?.errorReason || "").includes(lms3OtherId),
              "LMS-3: errorReason phải ghi đủ cả A và B!"
            );
            const lms3Logs = getDb()
              .prepare(`SELECT message FROM job_logs WHERE classId = ? AND studentId = ? AND level = 'WARN'`)
              .all(p11ClassCode, p11StuId) as Array<{ message: string }>;
            assert.ok(
              lms3Logs.some((r) => r.message.includes(lms3WrittenA) && r.message.includes(lms3OtherId)),
              "LMS-3: job_logs WARN phải chứa đồng thời cả A và B!"
            );

            // LMS-4: DeleteStudentWork returns WRONG del.id even though subsequent read returns [] ->
            // MUST fail closed and preserve UNVERIFIED receipt & local SQLite history!
            clearWorksForClass(p11LmsId);
            spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
              clearUnverifiedReceipt: true,
            });
            approveA11("v3929_lms4_wrong_del_id");
            const lms4Work = makeMockWork({
              classId: p11LmsId,
              sessionNumber: 14,
              studentId: p11StuId,
              title: "LMS-4 Original Active Work",
            });
            studentWorksDb.push(lms4Work);
            spckLmsReceiptRepo.recordUnverified({
              classId: p11ClassCode,
              studentId: p11StuId,
              sessionNumber: 14,
              lmsWorkId: lms4Work.id,
              operation: "CREATE",
              submittedDraftVersion: spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!.draftVersion,
              submittedContentHash: spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!.approvedContentHash,
            });
            const lms4WrongDelId = "6b392904000000000000bad0";
            let lms4DelCalled = false;
            installV3929MockTransport(async (req, forward) => {
              if (req.operationName === "DeleteStudentWork") {
                lms4DelCalled = true;
                return withJsonBody(
                  { status: 200, headers: {} },
                  { data: { studentWorks: { del: { id: lms4WrongDelId } } } }
                );
              }
              const res = await forward();
              if (lms4DelCalled && req.operationName === "FindAllStudentWorks") {
                return withJsonBody(res, { data: { findAllStudentWorks: { data: [] } } });
              }
              return res;
            });
            await assert.rejects(
              () => clearSessionSpckViaApi(defaultApiOpts),
              /Delete Verification Failed/i,
              "LMS-4: del.id sai phải fail-closed kể cả khi đọc lại trả về []!"
            );
            assert.strictEqual(
              spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14)?.status,
              "UNVERIFIED",
              "LMS-4: phải giữ nguyên biên nhận UNVERIFIED khi del.id không khớp!"
            );
            assert.strictEqual(activeP11().length, 1);

            // Modal-1: Unrelated UpdateSlotComment & wrong-student/wrong-session responses arriving BEFORE
            // target CreateStudentWork MUST be rejected by waitForResponse predicate; ONLY target Save matches!
            clearWorksForClass(p11LmsId);
            spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
              clearUnverifiedReceipt: true,
            });
            approveA11("v3929_modal1_strict_predicate");
            const modal1Rec = spckUploadRepo.findOne(p11ClassCode, p11StuId)!;
            const modal1Sess = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!;
            const modal1WorkId = "6b3929050000000000000055";
            let modal1Open = false;
            let modal1RejectedUnrelated = false;
            let modal1RejectedWrongStudent = false;
            let modal1RejectedWrongSession = false;
            let modal1MatchedTarget = false;
            const makeModal1Loc = (opts: {
              count?: number | (() => number);
              visible?: boolean | (() => boolean);
              text?: string;
              inputVal?: string;
              enabled?: boolean;
              evalResult?: any;
              onClick?: () => void;
            }): any => {
              const resolveCount = () => (typeof opts.count === "function" ? opts.count() : (opts.count ?? 1));
              const resolveVisible = () => (typeof opts.visible === "function" ? opts.visible() : (opts.visible ?? true));
              const loc: any = {
                count: async () => resolveCount(),
                first: () => loc,
                last: () => loc,
                nth: () => loc,
                isVisible: async () => resolveVisible(),
                isEnabled: async () => opts.enabled ?? true,
                waitFor: async () => {},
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
                getAttribute: async () => "",
                evaluate: async () => (opts.evalResult !== undefined ? opts.evalResult : true),
                locator: (sel: string) => {
                  if (sel.includes("0?2") || sel.includes("02")) {
                    return makeModal1Loc({ visible: false, count: 0 });
                  }
                  if (sel.includes("Sản phẩm của học sinh") || sel.includes("Sản phẩm học viên")) {
                    return makeModal1Loc({
                      visible: true,
                      count: 1,
                      onClick: () => {
                        modal1Open = true;
                      },
                    });
                  }
                  if (sel.includes("Xem chi tiết") || sel.includes("Thêm sản phẩm") || sel.includes("add")) {
                    return makeModal1Loc({ visible: false, count: 0 });
                  }
                  if (sel.includes('type="file"')) {
                    return makeModal1Loc({ visible: true, count: 1 });
                  }
                  if (sel.includes("youtube") || sel.includes("video")) {
                    return makeModal1Loc({ visible: false, count: 0 });
                  }
                  if (sel.includes("input#title") || sel.includes('name="title"') || sel.includes("Tiêu đề")) {
                    return makeModal1Loc({ visible: true, count: 1, inputVal: modal1Sess.projectTitle });
                  }
                  if (sel.includes("textarea") || sel.includes("comment") || sel.includes("Nhận xét")) {
                    return makeModal1Loc({ visible: true, count: 1, inputVal: modal1Sess.teacherComment });
                  }
                  if (sel.includes("Lưu") || sel.includes("Save") || sel.includes("submit")) {
                    return makeModal1Loc({ visible: true, count: 1, enabled: true });
                  }
                  return makeModal1Loc({ visible: true, count: 1, text: "Nguyễn Minh Khôi", evalResult: true });
                },
              };
              return loc;
            };
            const modal1Page: any = {
              locator: (sel: string) => {
                if (sel.includes("MuiSnackbar") || sel.includes("toast") || sel.includes("Forbidden") || sel.includes("MuiAlert")) {
                  return makeModal1Loc({ visible: false, count: 0 });
                }
                if (sel.includes("MuiDialog-root") || sel.includes('role="dialog"') || sel.includes("MuiDialog-paper")) {
                  return makeModal1Loc({
                    visible: () => modal1Open,
                    count: () => (modal1Open ? 1 : 0),
                    text: "Nguyễn Minh Khôi",
                  });
                }
                return makeModal1Loc({ visible: true, count: 1, text: "Nguyễn Minh Khôi", evalResult: true });
              },
              waitForResponse: async (pred: any) => {
                const thumbResp = {
                  status: () => 200,
                  url: () => "https://resources.mindx.edu.vn/api/v1/resources",
                  request: () => ({ method: () => "POST", postData: () => "" }),
                  json: async () => ({
                    url: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-modal1.png",
                    data: { url: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-modal1.png" },
                  }),
                };
                if (pred(thumbResp)) return thumbResp;
                const unrelatedResp = {
                  status: () => 200,
                  url: () => "https://lms-api.mindx.edu.vn/",
                  request: () => ({
                    method: () => "POST",
                    postData: () =>
                      JSON.stringify({
                        operationName: "UpdateSlotComment",
                        query: "mutation UpdateSlotComment { updateSlotComment { id } }",
                      }),
                  }),
                  json: async () => ({ data: { updateSlotComment: { id: "unrelated-1" } } }),
                };
                const wrongStuBody = {
                  operationName: "CreateStudentWork",
                  variables: {
                    payload: {
                      classId: p11LmsId,
                      classSessionId: p11Slot14,
                      classSessionNumber: 14,
                      studentId: "6b9999999999999999999999",
                    },
                  },
                };
                const wrongStuResp = {
                  status: () => 200,
                  url: () => "https://lms-api.mindx.edu.vn/",
                  request: () => ({
                    method: () => "POST",
                    postData: () => JSON.stringify(wrongStuBody),
                    postDataJSON: () => wrongStuBody,
                  }),
                  json: async () => ({ data: { studentWorks: { create: { id: "wrong-stu-work" } } } }),
                };
                const wrongSessBody = {
                  operationName: "CreateStudentWork",
                  variables: {
                    payload: {
                      classId: p11LmsId,
                      classSessionNumber: 12,
                      studentId: p11StuId,
                    },
                  },
                };
                const wrongSessResp = {
                  status: () => 200,
                  url: () => "https://lms-api.mindx.edu.vn/",
                  request: () => ({
                    method: () => "POST",
                    postData: () => JSON.stringify(wrongSessBody),
                    postDataJSON: () => wrongSessBody,
                  }),
                  json: async () => ({ data: { studentWorks: { create: { id: "wrong-sess-work" } } } }),
                };
                const targetBody = {
                  operationName: "CreateStudentWork",
                  variables: {
                    payload: {
                      classId: p11LmsId,
                      classSessionId: p11Slot14,
                      classSessionNumber: 14,
                      studentId: p11StuId,
                    },
                  },
                };
                const targetResp = {
                  status: () => 200,
                  url: () => "https://lms-api.mindx.edu.vn/",
                  request: () => ({
                    method: () => "POST",
                    postData: () => JSON.stringify(targetBody),
                    postDataJSON: () => targetBody,
                  }),
                  json: async () => ({
                    data: {
                      studentWorks: {
                        create: {
                          id: modal1WorkId,
                          latestData: {
                            title: "MISMATCHED_TO_KEEP_UNVERIFIED_RECEIPT",
                            comment: modal1Sess.teacherComment,
                          },
                        },
                      },
                    },
                  }),
                };
                if (!pred(unrelatedResp)) modal1RejectedUnrelated = true;
                else return unrelatedResp;
                if (!pred(wrongStuResp)) modal1RejectedWrongStudent = true;
                else return wrongStuResp;
                if (!pred(wrongSessResp)) modal1RejectedWrongSession = true;
                else return wrongSessResp;
                if (pred(targetResp)) {
                  modal1MatchedTarget = true;
                  return targetResp;
                }
                throw new Error("Modal-1 target CreateStudentWork response was unexpectedly rejected!");
              },
              waitForTimeout: async () => {},
              keyboard: {
                press: async (key: string) => {
                  if (key === "Escape") modal1Open = false;
                },
              },
              on: () => {},
              off: () => {},
            };
            let modal1Caught: any = null;
            try {
              await (SpckUploader as any).uploadSingleStudentViaRealLmsModal({
                page: modal1Page,
                interceptor: {
                  reset: () => {},
                  getLastError: () => null,
                  dismissForbiddenToast: async () => {},
                },
                normalizedClassId: p11ClassCode,
                targetSessionNumber: 14,
                record: {
                  ...modal1Rec,
                  projectTitle: modal1Sess.projectTitle,
                  teacherComment: modal1Sess.teacherComment,
                  thumbnailPath: "",
                },
                fullName: "Nguyễn Minh Khôi",
                studentsInClass: [{ studentId: p11StuId, fullName: "Nguyễn Minh Khôi" }],
                expectedHash: modal1Sess.approvedContentHash,
                screenshots: [],
                attachments: [],
                youtubeUrls: [],
                relatedLinks: [],
              });
            } catch (e) {
              modal1Caught = e;
            }
            assert.ok(modal1Caught, "Modal-1: mismatched title still fails Read-after-Write");
            assert.strictEqual(modal1RejectedUnrelated, true, "Modal-1: phải loại bỏ UpdateSlotComment!");
            assert.strictEqual(modal1RejectedWrongStudent, true, "Modal-1: phải loại bỏ CreateStudentWork khác học viên!");
            assert.strictEqual(modal1RejectedWrongSession, true, "Modal-1: phải loại bỏ CreateStudentWork khác buổi!");
            assert.strictEqual(modal1MatchedTarget, true, "Modal-1: phải khớp đúng CreateStudentWork mục tiêu!");
            assert.strictEqual(
              spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14)?.lmsWorkId,
              modal1WorkId,
              "Modal-1: phải ghi đúng biên nhận UNVERIFIED của modal1WorkId!"
            );
            spckLmsReceiptRepo.clearSession(p11ClassCode, p11StuId, 14);

            // =================================================================
            // [V3930-AUDIT-P1-1..P2-1] Regression tests for v3.9.30:
            // P1-1 (non-2xx committed mutations + 503 auth text), P1-2 (modal in-flight receipt),
            // P1-3 (positive request proof + response ownership guard), P2-1 (dup cleanup del.id check)
            // =================================================================
            {
              // P1-1A: HTTP 503 with committed CreateStudentWork id + UNAUTHENTICATED -> 1 create, UNVERIFIED receipt, PENDING_VERIFICATION!
              clearWorksForClass(p11LmsId);
              spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
                clearUnverifiedReceipt: true,
              });
              approveA11("v3930_p11a_503_committed");
              createWorkCalls = 0;
              installV3929MockTransport(async (req, forward) => {
                const res = await forward();
                if (req.operationName === "CreateStudentWork" && createWorkCalls === 1) {
                  const bodyObj = JSON.parse(res.body.toString("utf8"));
                  bodyObj.errors = [
                    {
                      message: "Unauthorized",
                      extensions: { code: "UNAUTHENTICATED" },
                    },
                  ];
                  return { ...withJsonBody(res, bodyObj), status: 503 };
                }
                return res;
              });
              const p11aRes = await upsertClassSpckViaApi(defaultApiOpts);
              const p11aId = activeP11()[0]?.id || "";
              const p11aRcpt = spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14);
              assert.strictEqual(createWorkCalls, 1, "P1-1A: HTTP 503 có id đã ghi tuyệt đối không được retry!");
              assert.strictEqual(p11aRes.pendingVerificationCount, 1);
              assert.strictEqual(p11aRes.results[0]?.lmsWorkId, p11aId);
              assert.strictEqual(p11aRcpt?.status, "UNVERIFIED");
              assert.strictEqual(p11aRcpt?.lmsWorkId, p11aId);

              // P1-1B: HTTP 401 with committed CreateStudentWork id (even WITHOUT errors array) -> 1 create, UNVERIFIED receipt, PENDING_VERIFICATION!
              for (const useDirectEndpoint of [false, true]) {
                clearWorksForClass(p11LmsId);
                spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
                  clearUnverifiedReceipt: true,
                });
                approveA11(useDirectEndpoint ? "v3930_p11b_401_direct" : "v3930_p11b_401_default");
                createWorkCalls = 0;
                installV3929MockTransport(async (req, forward) => {
                  const res = await forward();
                  if (req.operationName === "CreateStudentWork" && createWorkCalls === 1) {
                    const bodyObj = JSON.parse(res.body.toString("utf8"));
                    return { ...withJsonBody(res, bodyObj), status: 401 };
                  }
                  return res;
                });
                const p11bRes = await upsertClassSpckViaApi(
                  useDirectEndpoint ? optsA11 : defaultApiOpts
                );
                const p11bId = activeP11()[0]?.id || "";
                const p11bRcpt = spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14);
                assert.strictEqual(
                  createWorkCalls,
                  1,
                  `P1-1B (${useDirectEndpoint ? "direct" : "default"}): HTTP 401 có id đã ghi tuyệt đối không được retry!`
                );
                assert.strictEqual(p11bRes.pendingVerificationCount, 1);
                assert.strictEqual(p11bRes.results[0]?.lmsWorkId, p11bId);
                assert.strictEqual(p11bRcpt?.status, "UNVERIFIED");
                assert.strictEqual(p11bRcpt?.lmsWorkId, p11bId);
              }

              // P1-1C: HTTP 503 with data:null + "Unauthorized" message -> NEVER treated as pre-exec auth rejection!
              // 0 auth retries, keeps durable in-flight UNVERIFIED receipt (''), returns PENDING_VERIFICATION!
              clearWorksForClass(p11LmsId);
              spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
                clearUnverifiedReceipt: true,
              });
              approveA11("v3930_p11c_503_unauth_null");
              let p11cAttempts = 0;
              installV3929MockTransport(async (req, forward) => {
                if (req.operationName === "CreateStudentWork") {
                  p11cAttempts++;
                  return {
                    status: 503,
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
              const p11cRes = await upsertClassSpckViaApi(defaultApiOpts);
              assert.strictEqual(p11cAttempts, 1, "P1-1C: HTTP 503 trên mutation tuyệt đối không được retry auth!");
              assert.strictEqual(p11cRes.pendingVerificationCount, 1);
              assert.strictEqual(p11cRes.results[0]?.status, "PENDING_VERIFICATION");
              assert.strictEqual(
                spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14)?.status,
                "UNVERIFIED",
                "P1-1C: HTTP 503 kể cả chứa chữ Unauthorized vẫn phải giữ biên nhận UNVERIFIED!"
              );

              // P2-1: Duplicate cleanup DeleteStudentWork returns WRONG del.id in upsertClassSpckViaApi ->
              // MUST NOT mark VERIFIED, keeps receipt UNVERIFIED, logs WARN with both IDs, returns PENDING_VERIFICATION!
              clearWorksForClass(p11LmsId);
              spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
                clearUnverifiedReceipt: true,
              });
              const p21Primary = makeMockWork({
                id: "6b3930210000000000000001",
                classId: p11LmsId,
                sessionNumber: 14,
                studentId: p11StuId,
                title: "P2-1 Primary",
                displayOrder: 0,
              });
              const p21Dup = makeMockWork({
                id: "6b3930210000000000000002",
                classId: p11LmsId,
                sessionNumber: 14,
                studentId: p11StuId,
                title: "P2-1 Duplicate",
                displayOrder: 1,
              });
              studentWorksDb.push(p21Primary, p21Dup);
              approveA11("v3930_p21_dup_del_mismatch");
              const p21WrongDelId = "6b393021000000000000bad2";
              let p21DupDelCalled = false;
              installV3929MockTransport(async (req, forward) => {
                if (req.operationName === "DeleteStudentWork") {
                  p21DupDelCalled = true;
                  return withJsonBody(
                    { status: 200, headers: {} },
                    { data: { studentWorks: { del: { id: p21WrongDelId } } } }
                  );
                }
                const res = await forward();
                if (p21DupDelCalled && req.operationName === "FindAllStudentWorks") {
                  // Even if server readback masked the duplicate, P2-1 MUST already have blocked VERIFIED!
                  const payload = JSON.parse(res.body.toString("utf8"));
                  payload.data.findAllStudentWorks.data = payload.data.findAllStudentWorks.data.filter(
                    (w: any) => w.id !== p21Dup.id
                  );
                  return withJsonBody(res, payload);
                }
                return res;
              });
              const p21Res = await upsertClassSpckViaApi(defaultApiOpts);
              assert.strictEqual(p21DupDelCalled, true, "P2-1: phải gọi DeleteStudentWork dọn bản trùng");
              assert.strictEqual(p21Res.verifiedCount, 0, "P2-1: del.id sai khi dọn bản trùng cấm đánh dấu VERIFIED!");
              assert.strictEqual(p21Res.pendingVerificationCount, 1);
              assert.strictEqual(p21Res.results[0]?.status, "PENDING_VERIFICATION");
              assert.strictEqual(p21Res.results[0]?.lmsWorkId, p21Primary.id);
              const p21Rcpt = spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14);
              assert.strictEqual(p21Rcpt?.status, "UNVERIFIED");
              assert.strictEqual(p21Rcpt?.lmsWorkId, p21Primary.id);
              const p21Logs = getDb()
                .prepare(`SELECT message FROM job_logs WHERE classId = ? AND studentId = ? AND level = 'WARN'`)
                .all(p11ClassCode, p11StuId) as Array<{ message: string }>;
              assert.ok(
                p21Logs.some((r) => r.message.includes(p21Dup.id) && r.message.includes(p21WrongDelId)),
                "P2-1: job_logs WARN phải ghi đủ cả requested dup.id và returned del.id!"
              );

              // P1-2 (A, B, C) & P1-3 (A, B): Modal in-flight receipt, positive request matching & response ownership guard
              const { authService } = await import("../src/lib/playwright/auth");
              const { LmsHelpers } = await import("../src/lib/playwright/lms-helpers");
              const origEnsureAuth30 = authService.ensureAuthenticated.bind(authService);
              const origOpenDrawer30 = LmsHelpers.openClassDrawer;
              const origSwitchTab30 = LmsHelpers.switchDrawerTab;

              const buildSimpleModalPage30 = (
                sess: { projectTitle: string; teacherComment: string },
                waitHandler: (pred: any) => Promise<any>
              ) => {
                let openFlag = false;
                const makeLoc30 = (opts: {
                  count?: number | (() => number);
                  visible?: boolean | (() => boolean);
                  text?: string;
                  inputVal?: string;
                  enabled?: boolean;
                  attrClass?: string;
                  onClick?: () => void;
                }): any => {
                  const rc = () => (typeof opts.count === "function" ? opts.count() : (opts.count ?? 1));
                  const rv = () => (typeof opts.visible === "function" ? opts.visible() : (opts.visible ?? true));
                  const loc: any = {
                    count: async () => rc(),
                    first: () => loc,
                    last: () => loc,
                    nth: () => loc,
                    isVisible: async () => rv(),
                    isEnabled: async () => opts.enabled ?? true,
                    waitFor: async () => {},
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
                    getAttribute: async (n: string) => (n === "class" ? (opts.attrClass ?? "active") : ""),
                    evaluate: async () => true,
                    locator: (sel: string) => {
                      if (sel.includes("0?2") || sel.includes("02")) return makeLoc30({ visible: false, count: 0 });
                      if (sel.includes("Sản phẩm của học sinh") || sel.includes("Sản phẩm học viên")) {
                        return makeLoc30({ visible: true, count: 1, onClick: () => { openFlag = true; } });
                      }
                      if (sel.includes("Xem chi tiết") || sel.includes("Thêm sản phẩm") || sel.includes("add")) {
                        return makeLoc30({ visible: false, count: 0 });
                      }
                      if (sel.includes('type="file"')) return makeLoc30({ visible: true, count: 1 });
                      if (sel.includes("youtube") || sel.includes("video")) return makeLoc30({ visible: false, count: 0 });
                      if (sel.includes("input#title") || sel.includes('name="title"') || sel.includes("Tiêu đề")) {
                        return makeLoc30({ visible: true, count: 1, inputVal: sess.projectTitle });
                      }
                      if (sel.includes("textarea") || sel.includes("comment") || sel.includes("Nhận xét")) {
                        return makeLoc30({ visible: true, count: 1, inputVal: sess.teacherComment });
                      }
                      if (sel.includes("Lưu") || sel.includes("Save") || sel.includes("submit")) {
                        return makeLoc30({ visible: true, count: 1, enabled: true });
                      }
                      return makeLoc30({ visible: true, count: 1, text: "Nguyễn Minh Khôi" });
                    },
                  };
                  return loc;
                };
                return {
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
                      return makeLoc30({ visible: false, count: 0 });
                    }
                    if (sel.includes("MuiDialog-root") || sel.includes('role="dialog"') || sel.includes("MuiDialog-paper")) {
                      return makeLoc30({ visible: () => openFlag, count: () => (openFlag ? 1 : 0), text: "Nguyễn Minh Khôi" });
                    }
                    return makeLoc30({ visible: true, count: 1, text: "Nguyễn Minh Khôi", attrClass: "active" });
                  },
                  waitForResponse: async (pred: any) => {
                    const thumbResp = {
                      status: () => 200,
                      url: () => "https://resources.mindx.edu.vn/api/v1/resources",
                      request: () => ({ method: () => "POST", postData: () => "" }),
                      json: async () => ({
                        url: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-30.png",
                        data: { url: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-30.png" },
                      }),
                    };
                    if (pred(thumbResp)) return thumbResp;
                    return waitHandler(pred);
                  },
                  waitForTimeout: async () => {},
                  keyboard: { press: async (k: string) => { if (k === "Escape") openFlag = false; } },
                  on: () => {},
                  off: () => {},
                };
              };

              const seedCleanModalDraft30 = (tag: string) => {
                clearWorksForClass(p11LmsId);
                spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
                  clearUnverifiedReceipt: true,
                });
                const t = `SPCK ${tag} (Buổi 14)`;
                const c = `- **Điểm mạnh của học viên:** Hoàn thành tốt (${tag}).\n- **Điểm cần cải thiện:** Kiểm thử thêm.\n- **Lời khuyên:** Duy trì phong độ.`;
                spckSessionRepo.saveSessionDraft({
                  classId: p11ClassCode,
                  studentId: p11StuId,
                  sessionNumber: 14,
                  localFolderPath: p11Dir,
                  isConfirmedByTeacher: 1,
                  projectTitle: t,
                  thumbnailPath: p11Thumb,
                  screenshotsJson: "[]",
                  attachmentsJson: "[]",
                  youtubeUrlsJson: "[]",
                  relatedLinksJson: "[]",
                  teacherComment: c,
                  draftStatus: "WAITING_APPROVAL",
                  updateSharedPool: true,
                });
                const ap = spckSessionRepo.approveSessionDraft(p11ClassCode, p11StuId, 14);
                assert.strictEqual(ap.success, true);
                return ap.record;
              };

              try {
                (authService as any).ensureAuthenticated = async () => {};
                (LmsHelpers as any).openClassDrawer = async () => {};
                (LmsHelpers as any).switchDrawerTab = async () => {};

                // P1-2A & P1-2B: Modal response lost (timeout) AND HTTP 502 ->
                // persists durable UNVERIFIED in-flight receipt, survives closeDb() + re-approve, blocks API & Playwright!
                for (const mode of ["timeout", "http502"] as const) {
                  const sess30 = seedCleanModalDraft30(`v3930_p12_${mode}`);
                  const modalPage30 = buildSimpleModalPage30(sess30, async () => {
                    if (mode === "timeout") {
                      throw new Error("page.waitForResponse: Timeout 30000ms exceeded");
                    }
                    return {
                      status: () => 502,
                      url: () => "https://lms-api.mindx.edu.vn/",
                      request: () => ({ method: () => "POST", postData: () => "CreateStudentWork" }),
                      json: async () => ({ message: "Bad Gateway" }),
                    };
                  });
                  const resP12 = await SpckUploader.runUploadInternal({
                    classId: p11ClassCode,
                    sessionNumber: 14,
                    studentIds: [p11StuId],
                    forcePlaywright: true,
                    customPage: modalPage30 as any,
                  });
                  assert.strictEqual(resP12.verifiedCount, 0, `P1-2 (${mode}): không được đánh dấu VERIFIED!`);
                  assert.strictEqual(resP12.pendingVerificationCount, 1, `P1-2 (${mode}): phải trả PENDING_VERIFICATION!`);
                  assert.strictEqual(resP12.results[0]?.status, "PENDING_VERIFICATION");
                  const rcptP12 = spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14);
                  assert.strictEqual(rcptP12?.status, "UNVERIFIED", `P1-2 (${mode}): phải lưu biên nhận in-flight UNVERIFIED!`);
                  assert.strictEqual(rcptP12?.lmsWorkId, "");

                  // Restart + re-approve + empty LMS -> BOTH API and Playwright MUST block with 0 duplicate creates!
                  closeDb();
                  assert.strictEqual(
                    spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14)?.status,
                    "UNVERIFIED",
                    `P1-2 (${mode}): biên nhận in-flight phải sống qua closeDb() restart!`
                  );
                  assert.strictEqual(spckSessionRepo.approveSessionDraft(p11ClassCode, p11StuId, 14).success, true);
                  installV3929MockTransport(async (_req, forward) => forward());
                  createWorkCalls = 0;
                  const apiBlockedP12 = await upsertClassSpckViaApi(defaultApiOpts);
                  assert.strictEqual(createWorkCalls, 0, `P1-2 (${mode}): retry API sau restart phải chặn 0 CreateStudentWork!`);
                  assert.strictEqual(apiBlockedP12.pendingVerificationCount, 1);

                  const pwBlockedP12 = await SpckUploader.uploadApprovedSpck({
                    classId: p11ClassCode,
                    sessionNumber: 14,
                    studentIds: [p11StuId],
                    forcePlaywright: true,
                  });
                  assert.strictEqual(pwBlockedP12.pendingVerificationCount, 1, `P1-2 (${mode}): retry Playwright phải bị chặn!`);
                }

                // P1-2C: Definite pre-execution HTTP 400 validation error (data=null) clears in-flight receipt cleanly!
                {
                  const sess400 = seedCleanModalDraft30("v3930_p12c_400");
                  const modalPage400 = buildSimpleModalPage30(sess400, async () => ({
                    status: () => 400,
                    url: () => "https://lms-api.mindx.edu.vn/",
                    request: () => ({ method: () => "POST", postData: () => "CreateStudentWork" }),
                    json: async () => ({ data: null, errors: [{ message: "Validation failed" }] }),
                  }));
                  const res400 = await SpckUploader.runUploadInternal({
                    classId: p11ClassCode,
                    sessionNumber: 14,
                    studentIds: [p11StuId],
                    forcePlaywright: true,
                    customPage: modalPage400 as any,
                  });
                  assert.strictEqual(res400.failedCount, 1);
                  assert.strictEqual(res400.pendingVerificationCount, 0);
                  assert.strictEqual(
                    spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14),
                    undefined,
                    "P1-2C: HTTP 400 pre-exec phải giải phóng in-flight receipt!"
                  );
                }

                // P1-3A & P1-3B: Positive request proof (reject session-only Create & id-only Update)
                // AND response ownership validation (refuse binding Student B's work ID to Student A!)
                {
                  const sessP13 = seedCleanModalDraft30("v3930_p13_ownership");
                  const otherStudentHex = "6b393099999999999999000b";
                  const otherStudentWorkId = "6b393088888888888888000b";
                  let rejectedSessionOnlyCreate = false;
                  let rejectedIdOnlyUpdate = false;
                  const modalPageP13 = buildSimpleModalPage30(sessP13, async (pred) => {
                    // 1) Session-only CreateStudentWork missing studentId/classId -> MUST be rejected!
                    const sessionOnlyBody = {
                      operationName: "CreateStudentWork",
                      variables: { payload: { classSessionNumber: 14 } },
                    };
                    const sessionOnlyResp = {
                      status: () => 200,
                      url: () => "https://lms-api.mindx.edu.vn/",
                      request: () => ({
                        method: () => "POST",
                        postData: () => JSON.stringify(sessionOnlyBody),
                        postDataJSON: () => sessionOnlyBody,
                      }),
                      json: async () => ({
                        data: { studentWorks: { create: { id: "should_not_match_session_only", studentId: otherStudentHex } } },
                      }),
                    };
                    if (!pred(sessionOnlyResp)) rejectedSessionOnlyCreate = true;
                    else return sessionOnlyResp;

                    // 2) UpdateStudentWork carrying ONLY { id: otherWorkId } (no studentId/classId/session) -> MUST be rejected!
                    const idOnlyUpdateBody = {
                      operationName: "UpdateStudentWork",
                      variables: { payload: { id: otherStudentWorkId } },
                    };
                    const idOnlyUpdateResp = {
                      status: () => 200,
                      url: () => "https://lms-api.mindx.edu.vn/",
                      request: () => ({
                        method: () => "POST",
                        postData: () => JSON.stringify(idOnlyUpdateBody),
                        postDataJSON: () => idOnlyUpdateBody,
                      }),
                      json: async () => ({
                        data: { studentWorks: { update: { id: otherStudentWorkId, studentId: otherStudentHex } } },
                      }),
                    };
                    if (!pred(idOnlyUpdateResp)) rejectedIdOnlyUpdate = true;
                    else return idOnlyUpdateResp;

                    // 3) Request matches target shape, BUT server response body returns Student B's work!
                    // Response ownership check MUST refuse to bind Student B's ID or mark Student A VERIFIED!
                    const reqBody = {
                      operationName: "CreateStudentWork",
                      variables: {
                        payload: {
                          classId: p11LmsId,
                          classSessionId: p11Slot14,
                          classSessionNumber: 14,
                          studentId: p11StuId,
                        },
                      },
                    };
                    const wrongOwnerResp = {
                      status: () => 200,
                      url: () => "https://lms-api.mindx.edu.vn/",
                      request: () => ({
                        method: () => "POST",
                        postData: () => JSON.stringify(reqBody),
                        postDataJSON: () => reqBody,
                      }),
                      json: async () => ({
                        data: {
                          studentWorks: {
                            create: {
                              id: otherStudentWorkId,
                              studentId: otherStudentHex,
                              classId: p11LmsId,
                              classSessionNumber: 14,
                              latestData: {
                                title: sessP13.projectTitle,
                                comment: sessP13.teacherComment,
                              },
                            },
                          },
                        },
                      }),
                    };
                    assert.strictEqual(pred(wrongOwnerResp), true);
                    return wrongOwnerResp;
                  });
                  const resP13 = await SpckUploader.runUploadInternal({
                    classId: p11ClassCode,
                    sessionNumber: 14,
                    studentIds: [p11StuId],
                    forcePlaywright: true,
                    customPage: modalPageP13 as any,
                  });
                  assert.strictEqual(rejectedSessionOnlyCreate, true, "P1-3A: phải từ chối CreateStudentWork chỉ có classSessionNumber!");
                  assert.strictEqual(rejectedIdOnlyUpdate, true, "P1-3A: phải từ chối UpdateStudentWork chỉ có { id }!");
                  assert.strictEqual(resP13.verifiedCount, 0, "P1-3B: phản hồi mang studentId của bạn B tuyệt đối cấm đánh dấu VERIFIED!");
                  assert.strictEqual(resP13.pendingVerificationCount, 1);
                  assert.strictEqual(resP13.results[0]?.status, "PENDING_VERIFICATION");
                  assert.notStrictEqual(resP13.results[0]?.lmsWorkId, otherStudentWorkId);
                  const rcptP13 = spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14);
                  assert.strictEqual(rcptP13?.status, "UNVERIFIED");
                  assert.strictEqual(rcptP13?.lmsWorkId, "", "P1-3B: tuyệt đối không gắn mã bài bạn B vào biên nhận bạn A!");
                  const sessP13After = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!;
                  assert.notStrictEqual(sessP13After.lastVerifiedLmsWorkId, otherStudentWorkId);
                  const logsP13 = getDb()
                    .prepare(`SELECT message FROM job_logs WHERE classId = ? AND studentId = ? AND level = 'WARN'`)
                    .all(p11ClassCode, p11StuId) as Array<{ message: string }>;
                  assert.ok(
                    logsP13.some(
                      (r) => r.message.includes(otherStudentWorkId) && r.message.includes(otherStudentHex)
                    ),
                    "P1-3B: job_logs WARN phải ghi lại mã bài và studentId lệch!"
                  );
                  spckLmsReceiptRepo.clearSession(p11ClassCode, p11StuId, 14);
                }

                // [P1-MODAL-CLEARED-RECEIPT] A CLEARED receipt from an earlier session deletion MUST NOT
                // pin expectedBoundWorkId to the stale deleted work ID on a subsequent UpdateStudentWork!
                {
                  const sessClr = seedCleanModalDraft30("v3930_r1_cleared_receipt");
                  const oldDeletedWorkId = "6b3930770000000000000001";
                  const brandNewWorkId = "6b3930770000000000000002";
                  spckLmsReceiptRepo.recordUnverified({
                    classId: p11ClassCode,
                    studentId: p11StuId,
                    sessionNumber: 14,
                    lmsWorkId: oldDeletedWorkId,
                    operation: "CREATE",
                    submittedDraftVersion: sessClr.draftVersion,
                    submittedContentHash: sessClr.approvedContentHash,
                  });
                  spckLmsReceiptRepo.clearSession(p11ClassCode, p11StuId, 14);
                  const clearedRow = spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14);
                  assert.strictEqual(clearedRow?.status, "CLEARED");
                  assert.strictEqual(clearedRow?.lmsWorkId, oldDeletedWorkId);

                  let matchedNewUpdateAfterCleared = false;
                  const modalPageClr = buildSimpleModalPage30(sessClr, async (pred) => {
                    const reqBody = {
                      operationName: "UpdateStudentWork",
                      variables: {
                        payload: {
                          id: brandNewWorkId,
                          payload: {
                            classId: p11LmsId,
                            classSessionId: p11Slot14,
                            classSessionNumber: 14,
                            studentId: p11StuId,
                          },
                        },
                      },
                    };
                    const okResp = {
                      status: () => 200,
                      url: () => "https://lms-api.mindx.edu.vn/",
                      request: () => ({
                        method: () => "POST",
                        postData: () => JSON.stringify(reqBody),
                        postDataJSON: () => reqBody,
                      }),
                      json: async () => ({
                        data: {
                          studentWorks: {
                            update: {
                              id: brandNewWorkId,
                              studentId: p11StuId,
                              classId: p11LmsId,
                              classSessionId: p11Slot14,
                              classSessionNumber: 14,
                              latestData: {
                                title: sessClr.projectTitle,
                                comment: sessClr.teacherComment,
                                thumbnail: {
                                  url: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-30.png",
                                },
                              },
                            },
                          },
                        },
                      }),
                    };
                    assert.strictEqual(
                      pred(okResp),
                      true,
                      "[P1-MODAL-CLEARED-RECEIPT] Biên nhận CLEARED cũ cấm khóa expectedBoundWorkId làm từ chối UpdateStudentWork cho mã bài mới!"
                    );
                    matchedNewUpdateAfterCleared = true;
                    return okResp;
                  });
                  const resClr = await SpckUploader.runUploadInternal({
                    classId: p11ClassCode,
                    sessionNumber: 14,
                    studentIds: [p11StuId],
                    forcePlaywright: true,
                    customPage: modalPageClr as any,
                  });
                  assert.strictEqual(matchedNewUpdateAfterCleared, true);
                  assert.strictEqual(resClr.verifiedCount, 1, "[P1-MODAL-CLEARED-RECEIPT] Phải VERIFIED sau khi biên nhận cũ đã CLEARED!");
                  assert.strictEqual(resClr.failedCount, 0);
                  assert.strictEqual(resClr.pendingVerificationCount, 0);
                  assert.strictEqual(
                    spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14)?.status,
                    "VERIFIED"
                  );
                  assert.strictEqual(
                    spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14)?.lmsWorkId,
                    brandNewWorkId
                  );
                  assert.strictEqual(
                    spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)?.lastVerifiedLmsWorkId,
                    brandNewWorkId
                  );
                  spckLmsReceiptRepo.clearSession(p11ClassCode, p11StuId, 14);
                }

                // [P1-MODAL-PARTIAL-GQL-DESYNC] Post-dispatch HTTP 200 GraphQL responses carrying partial
                // errors OR missing latestData MUST mark PENDING_VERIFICATION (NOT FAILED) in sync with UNVERIFIED receipt!
                {
                  // Subcase A: data.studentWorks.create + errors[]
                  const sessPartialA = seedCleanModalDraft30("v3930_r1_partial_gql_errors");
                  const partialWorkIdA = "6b3930770000000000000201";
                  const modalPagePartialA = buildSimpleModalPage30(sessPartialA, async (pred) => {
                    const reqBody = {
                      operationName: "CreateStudentWork",
                      variables: {
                        payload: {
                          classId: p11LmsId,
                          classSessionId: p11Slot14,
                          classSessionNumber: 14,
                          studentId: p11StuId,
                        },
                      },
                    };
                    const partialResp = {
                      status: () => 200,
                      url: () => "https://lms-api.mindx.edu.vn/",
                      request: () => ({
                        method: () => "POST",
                        postData: () => JSON.stringify(reqBody),
                        postDataJSON: () => reqBody,
                      }),
                      json: async () => ({
                        data: {
                          studentWorks: {
                            create: {
                              id: partialWorkIdA,
                              studentId: p11StuId,
                              classId: p11LmsId,
                              classSessionId: p11Slot14,
                              classSessionNumber: 14,
                              latestData: {
                                title: sessPartialA.projectTitle,
                                comment: sessPartialA.teacherComment,
                              },
                            },
                          },
                        },
                        errors: [{ message: "Secondary post-save notification hook failed" }],
                      }),
                    };
                    assert.strictEqual(pred(partialResp), true);
                    return partialResp;
                  });
                  const resPartialA = await SpckUploader.runUploadInternal({
                    classId: p11ClassCode,
                    sessionNumber: 14,
                    studentIds: [p11StuId],
                    forcePlaywright: true,
                    customPage: modalPagePartialA as any,
                  });
                  assert.strictEqual(
                    resPartialA.pendingVerificationCount,
                    1,
                    "[P1-MODAL-PARTIAL-GQL-DESYNC-A] Partial GraphQL errors sau khi lưu phải trả PENDING_VERIFICATION!"
                  );
                  assert.strictEqual(resPartialA.failedCount, 0);
                  assert.strictEqual(resPartialA.verifiedCount, 0);
                  assert.strictEqual(resPartialA.results[0]?.status, "PENDING_VERIFICATION");
                  assert.strictEqual(resPartialA.results[0]?.lmsWorkId, partialWorkIdA);
                  const sessAfterPartialA = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!;
                  assert.strictEqual(sessAfterPartialA.draftStatus, "PENDING_VERIFICATION");
                  assert.strictEqual(sessAfterPartialA.lastVerifiedLmsWorkId, partialWorkIdA);
                  const rcptPartialA = spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14);
                  assert.strictEqual(rcptPartialA?.status, "UNVERIFIED");
                  assert.strictEqual(rcptPartialA?.lmsWorkId, partialWorkIdA);
                  spckLmsReceiptRepo.clearSession(p11ClassCode, p11StuId, 14);

                  // Subcase B: data.studentWorks.create with id but missing latestData
                  const sessPartialB = seedCleanModalDraft30("v3930_r1_missing_latest_data");
                  const partialWorkIdB = "6b3930770000000000000202";
                  const modalPagePartialB = buildSimpleModalPage30(sessPartialB, async (pred) => {
                    const reqBody = {
                      operationName: "CreateStudentWork",
                      variables: {
                        payload: {
                          classId: p11LmsId,
                          classSessionId: p11Slot14,
                          classSessionNumber: 14,
                          studentId: p11StuId,
                        },
                      },
                    };
                    const missingDataResp = {
                      status: () => 200,
                      url: () => "https://lms-api.mindx.edu.vn/",
                      request: () => ({
                        method: () => "POST",
                        postData: () => JSON.stringify(reqBody),
                        postDataJSON: () => reqBody,
                      }),
                      json: async () => ({
                        data: {
                          studentWorks: {
                            create: {
                              id: partialWorkIdB,
                              studentId: p11StuId,
                              classId: p11LmsId,
                              classSessionId: p11Slot14,
                              classSessionNumber: 14,
                            },
                          },
                        },
                      }),
                    };
                    assert.strictEqual(pred(missingDataResp), true);
                    return missingDataResp;
                  });
                  const resPartialB = await SpckUploader.runUploadInternal({
                    classId: p11ClassCode,
                    sessionNumber: 14,
                    studentIds: [p11StuId],
                    forcePlaywright: true,
                    customPage: modalPagePartialB as any,
                  });
                  assert.strictEqual(
                    resPartialB.pendingVerificationCount,
                    1,
                    "[P1-MODAL-PARTIAL-GQL-DESYNC-B] Phản hồi thiếu latestData sau khi lưu phải trả PENDING_VERIFICATION!"
                  );
                  assert.strictEqual(resPartialB.failedCount, 0);
                  assert.strictEqual(resPartialB.verifiedCount, 0);
                  assert.strictEqual(resPartialB.results[0]?.status, "PENDING_VERIFICATION");
                  assert.strictEqual(resPartialB.results[0]?.lmsWorkId, partialWorkIdB);
                  const sessAfterPartialB = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!;
                  assert.strictEqual(sessAfterPartialB.draftStatus, "PENDING_VERIFICATION");
                  assert.strictEqual(sessAfterPartialB.lastVerifiedLmsWorkId, partialWorkIdB);
                  const rcptPartialB = spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14);
                  assert.strictEqual(rcptPartialB?.status, "UNVERIFIED");
                  assert.strictEqual(rcptPartialB?.lmsWorkId, partialWorkIdB);
                  spckLmsReceiptRepo.clearSession(p11ClassCode, p11StuId, 14);
                }

                // [V3931-F01] Nested GraphQL child-field execution error (non-null bubbling to create: null)
                // MUST NOT be treated as definite pre-exec auth rejection and MUST NOT trigger auth/bootstrap retry!
                {
                  // Direct helper unit assertions
                  const nestedPayload = {
                    data: { studentWorks: { create: null } },
                    errors: [
                      {
                        message: "Unauthorized",
                        path: ["studentWorks", "create", "latestData", "thumbnail"],
                        extensions: { code: "UNAUTHENTICATED" },
                      },
                    ],
                  };
                  const flatChildPayload = {
                    data: { createStudentWork: null },
                    errors: [
                      {
                        message: "Unauthorized",
                        path: ["createStudentWork", "latestData"],
                        extensions: { code: "UNAUTHENTICATED" },
                      },
                    ],
                  };
                  const rootPreExecPayload = {
                    data: { studentWorks: { create: null } },
                    errors: [
                      {
                        message: "Unauthorized",
                        path: ["studentWorks", "create"],
                        extensions: { code: "UNAUTHENTICATED" },
                      },
                    ],
                  };
                  assert.strictEqual(lmsHttpMod.hasNestedMutationExecutionError(nestedPayload), true);
                  assert.strictEqual(lmsHttpMod.hasNestedMutationExecutionError(flatChildPayload), true);
                  assert.strictEqual(lmsHttpMod.hasNestedMutationExecutionError(rootPreExecPayload), false);
                  assert.strictEqual(lmsHttpMod.isDefinitePreExecAuthRejection(200, nestedPayload), false);
                  assert.strictEqual(lmsHttpMod.isDefinitePreExecAuthRejection(401, nestedPayload), false);
                  assert.strictEqual(lmsHttpMod.isDefinitePreExecAuthRejection(403, nestedPayload), false);
                  assert.strictEqual(lmsHttpMod.isDefinitePreExecAuthRejection(200, flatChildPayload), false);
                  assert.strictEqual(lmsHttpMod.isDefinitePreExecAuthRejection(401, rootPreExecPayload), true);

                  // F01A: API CreateStudentWork commits Work A, then child field thumbnail fails UNAUTHENTICATED
                  // and bubbles studentWorks.create to null (HTTP 200) -> 1 create, PENDING_VERIFICATION, UNVERIFIED receipt!
                  clearWorksForClass(p11LmsId);
                  spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
                    clearUnverifiedReceipt: true,
                  });
                  approveA11("v3931_f01a_nested_child_200");
                  createWorkCalls = 0;
                  installV3929MockTransport(async (req, forward) => {
                    const resp = await forward();
                    if (req.operationName === "CreateStudentWork" && createWorkCalls === 1) {
                      return withJsonBody(resp, nestedPayload);
                    }
                    return resp;
                  });
                  const f01aRes = await upsertClassSpckViaApi(defaultApiOpts);
                  assert.strictEqual(createWorkCalls, 1, "F01A: tuyệt đối cấm retry tạo trùng sau lỗi field con!");
                  assert.strictEqual(activeP11().length, 1);
                  assert.strictEqual(f01aRes.pendingVerificationCount, 1);
                  assert.strictEqual(f01aRes.failedCount, 0);
                  assert.strictEqual(f01aRes.verifiedCount, 0);
                  assert.strictEqual(f01aRes.results[0]?.status, "PENDING_VERIFICATION");
                  assert.strictEqual(spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14)?.status, "UNVERIFIED");
                  assert.strictEqual(
                    spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)?.draftStatus,
                    "PENDING_VERIFICATION"
                  );

                  // F01B: Same nested child error on HTTP 401 -> STILL 1 create, NO auth retry, UNVERIFIED receipt!
                  clearWorksForClass(p11LmsId);
                  spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
                    clearUnverifiedReceipt: true,
                  });
                  approveA11("v3931_f01b_nested_child_401");
                  createWorkCalls = 0;
                  installV3929MockTransport(async (req, forward) => {
                    const resp = await forward();
                    if (req.operationName === "CreateStudentWork" && createWorkCalls === 1) {
                      return {
                        status: 401,
                        headers: { "content-type": "application/json" },
                        body: Buffer.from(JSON.stringify(nestedPayload)),
                      };
                    }
                    return resp;
                  });
                  const f01bRes = await upsertClassSpckViaApi(defaultApiOpts);
                  assert.strictEqual(createWorkCalls, 1, "F01B: HTTP 401 kèm path con tuyệt đối cấm retry!");
                  assert.strictEqual(f01bRes.pendingVerificationCount, 1);
                  assert.strictEqual(f01bRes.failedCount, 0);
                  assert.strictEqual(spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14)?.status, "UNVERIFIED");

                  // F01C: Modal receives HTTP 401 + nested child path -> MUST NOT clear in-flight receipt!
                  const sessF01c = seedCleanModalDraft30("v3931_f01c_modal_nested_child");
                  const modalPageF01c = buildSimpleModalPage30(sessF01c, async (pred) => {
                    const reqBody = {
                      operationName: "CreateStudentWork",
                      variables: {
                        payload: {
                          classId: p11LmsId,
                          classSessionId: p11Slot14,
                          classSessionNumber: 14,
                          studentId: p11StuId,
                        },
                      },
                    };
                    const nestedModalResp = {
                      status: () => 401,
                      url: () => "https://lms-api.mindx.edu.vn/",
                      request: () => ({
                        method: () => "POST",
                        postData: () => JSON.stringify(reqBody),
                        postDataJSON: () => reqBody,
                      }),
                      json: async () => nestedPayload,
                    };
                    assert.strictEqual(pred(nestedModalResp), true);
                    return nestedModalResp;
                  });
                  const resF01c = await SpckUploader.runUploadInternal({
                    classId: p11ClassCode,
                    sessionNumber: 14,
                    studentIds: [p11StuId],
                    forcePlaywright: true,
                    customPage: modalPageF01c as any,
                  });
                  assert.strictEqual(resF01c.pendingVerificationCount, 1);
                  assert.strictEqual(resF01c.failedCount, 0);
                  assert.strictEqual(spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14)?.status, "UNVERIFIED");
                  spckLmsReceiptRepo.clearSession(p11ClassCode, p11StuId, 14);
                  installV3929MockTransport(async (_req, forward) => forward());
                }

                // [V3931-F02] Playwright Modal UpdateStudentWork response returning different work ID B !== A
                // MUST refuse B, keep UNVERIFIED receipt pinned to A, log BOTH A & B, and park PENDING_VERIFICATION!
                {
                  // F02A: Bound VERIFIED receipt A, request updates A, response returns B !== A
                  const sessF02a = seedCleanModalDraft30("v3931_f02a_update_id_mismatch");
                  const existingWorkIdA = "6b39310200000000000000a1";
                  const wrongReturnedIdB = "6b39310200000000000000b2";
                  spckLmsReceiptRepo.recordUnverified({
                    classId: p11ClassCode,
                    studentId: p11StuId,
                    sessionNumber: 14,
                    lmsWorkId: existingWorkIdA,
                    operation: "UPDATE",
                    submittedDraftVersion: sessF02a.draftVersion,
                    submittedContentHash: sessF02a.approvedContentHash,
                  });
                  spckLmsReceiptRepo.markVerified(p11ClassCode, p11StuId, 14, existingWorkIdA, {
                    expectedWorkId: existingWorkIdA,
                  });
                  const modalPageF02a = buildSimpleModalPage30(sessF02a, async (pred) => {
                    const reqBody = {
                      operationName: "UpdateStudentWork",
                      variables: {
                        payload: {
                          id: existingWorkIdA,
                          payload: {
                            classId: p11LmsId,
                            classSessionId: p11Slot14,
                            classSessionNumber: 14,
                            studentId: p11StuId,
                          },
                        },
                      },
                    };
                    const wrongIdResp = {
                      status: () => 200,
                      url: () => "https://lms-api.mindx.edu.vn/",
                      request: () => ({
                        method: () => "POST",
                        postData: () => JSON.stringify(reqBody),
                        postDataJSON: () => reqBody,
                      }),
                      json: async () => ({
                        data: {
                          studentWorks: {
                            update: {
                              id: wrongReturnedIdB,
                              studentId: p11StuId,
                              classId: p11LmsId,
                              classSessionId: p11Slot14,
                              classSessionNumber: 14,
                              latestData: {
                                title: sessF02a.projectTitle,
                                comment: sessF02a.teacherComment,
                                thumbnail: {
                                  url: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-30.png",
                                },
                              },
                            },
                          },
                        },
                      }),
                    };
                    assert.strictEqual(pred(wrongIdResp), true);
                    return wrongIdResp;
                  });
                  const resF02a = await SpckUploader.runUploadInternal({
                    classId: p11ClassCode,
                    sessionNumber: 14,
                    studentIds: [p11StuId],
                    forcePlaywright: true,
                    customPage: modalPageF02a as any,
                  });
                  assert.strictEqual(resF02a.verifiedCount, 0, "F02A: UpdateStudentWork trả về ID B !== A cấm đánh dấu VERIFIED!");
                  assert.strictEqual(resF02a.pendingVerificationCount, 1);
                  assert.strictEqual(resF02a.failedCount, 0);
                  assert.strictEqual(resF02a.results[0]?.status, "PENDING_VERIFICATION");
                  assert.strictEqual(resF02a.results[0]?.lmsWorkId, existingWorkIdA);
                  const rcptF02a = spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14);
                  assert.strictEqual(rcptF02a?.status, "UNVERIFIED");
                  assert.strictEqual(rcptF02a?.lmsWorkId, existingWorkIdA, "F02A: biên nhận phải giữ nguyên mã A, tuyệt đối không ghi B!");
                  const sessAfterF02a = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!;
                  assert.strictEqual(sessAfterF02a.draftStatus, "PENDING_VERIFICATION");
                  assert.strictEqual(sessAfterF02a.lastVerifiedLmsWorkId, existingWorkIdA);
                  const logsF02a = getDb()
                    .prepare(`SELECT message FROM job_logs WHERE classId = ? AND studentId = ? AND level = 'WARN'`)
                    .all(p11ClassCode, p11StuId) as Array<{ message: string }>;
                  assert.ok(
                    logsF02a.some(
                      (r) => r.message.includes(existingWorkIdA) && r.message.includes(wrongReturnedIdB)
                    ),
                    "F02A: job_logs WARN phải ghi đồng thời cả A và B!"
                  );
                  spckLmsReceiptRepo.clearSession(p11ClassCode, p11StuId, 14);

                  // F02B: Unbound (no prior receipt), request sends UpdateStudentWork(id: A) with full innerPayload,
                  // server responds with id: B !== A -> MUST STILL reject B and preserve UNVERIFIED(A)!
                  const sessF02b = seedCleanModalDraft30("v3931_f02b_unbound_update_id_mismatch");
                  const reqWorkIdA2 = "6b39310200000000000000c1";
                  const wrongReturnedIdB2 = "6b39310200000000000000d2";
                  const modalPageF02b = buildSimpleModalPage30(sessF02b, async (pred) => {
                    const reqBody = {
                      operationName: "UpdateStudentWork",
                      variables: {
                        payload: {
                          id: reqWorkIdA2,
                          payload: {
                            classId: p11LmsId,
                            classSessionId: p11Slot14,
                            classSessionNumber: 14,
                            studentId: p11StuId,
                          },
                        },
                      },
                    };
                    const wrongIdResp = {
                      status: () => 200,
                      url: () => "https://lms-api.mindx.edu.vn/",
                      request: () => ({
                        method: () => "POST",
                        postData: () => JSON.stringify(reqBody),
                        postDataJSON: () => reqBody,
                      }),
                      json: async () => ({
                        data: {
                          studentWorks: {
                            update: {
                              id: wrongReturnedIdB2,
                              studentId: p11StuId,
                              classId: p11LmsId,
                              classSessionId: p11Slot14,
                              classSessionNumber: 14,
                              latestData: {
                                title: sessF02b.projectTitle,
                                comment: sessF02b.teacherComment,
                                thumbnail: {
                                  url: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-30.png",
                                },
                              },
                            },
                          },
                        },
                      }),
                    };
                    assert.strictEqual(pred(wrongIdResp), true);
                    return wrongIdResp;
                  });
                  const resF02b = await SpckUploader.runUploadInternal({
                    classId: p11ClassCode,
                    sessionNumber: 14,
                    studentIds: [p11StuId],
                    forcePlaywright: true,
                    customPage: modalPageF02b as any,
                  });
                  assert.strictEqual(resF02b.verifiedCount, 0);
                  assert.strictEqual(resF02b.pendingVerificationCount, 1);
                  const rcptF02b = spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14);
                  assert.strictEqual(rcptF02b?.status, "UNVERIFIED");
                  assert.strictEqual(rcptF02b?.lmsWorkId, reqWorkIdA2);
                  assert.notStrictEqual(
                    spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)?.lastVerifiedLmsWorkId,
                    wrongReturnedIdB2
                  );
                  spckLmsReceiptRepo.clearSession(p11ClassCode, p11StuId, 14);
                }

                // [V3932-A03] API UpdateStudentWork returned ID mismatch (wrong_ok, wrong_partial, wrong_dup, wrong_read, no_id, null_update)
                // & API CreateStudentWork missing ID -> refuse B/empty, 0 DeleteStudentWork, pin receipt & session to A, PENDING_VERIFICATION!
                {
                  const aidA03 = "6b39320300000000000000a1";
                  const bidA03 = "6b39320300000000000000b2";
                  for (const a03Mode of ["wrong_ok", "wrong_partial", "wrong_dup", "wrong_read", "no_id", "null_update"] as const) {
                    clearWorksForClass(p11LmsId);
                    spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
                      clearUnverifiedReceipt: true,
                    });
                    studentWorksDb.push(
                      makeMockWork({ id: aidA03, classId: p11LmsId, sessionNumber: 14, studentId: p11StuId, title: "A03 Alfa", displayOrder: 0 })
                    );
                    if (a03Mode === "wrong_dup") {
                      studentWorksDb.push(
                        makeMockWork({ id: bidA03, classId: p11LmsId, sessionNumber: 14, studentId: p11StuId, title: "A03 Beta Dup", displayOrder: 1 })
                      );
                    }
                    approveA11(`v3932_a03_${a03Mode}`);
                    createWorkCalls = 0;
                    updateWorkCalls = 0;
                    deleteWorkCalls = 0;
                    installV3929MockTransport(async (req, forward) => {
                      const res = await forward();
                      const obj = JSON.parse(res.body.toString("utf8"));
                      if (req.operationName === "UpdateStudentWork") {
                        if (a03Mode.startsWith("wrong")) obj.data.studentWorks.update.id = bidA03;
                        if (a03Mode === "wrong_partial") {
                          obj.errors = [{ message: "Partial update error", path: ["studentWorks", "update", "latestData", "thumbnail"] }];
                        }
                        if (a03Mode === "no_id") delete obj.data.studentWorks.update.id;
                        if (a03Mode === "null_update") obj.data.studentWorks.update = null;
                        return withJsonBody(res, obj);
                      }
                      if (req.operationName === "FindAllStudentWorks" && updateWorkCalls > 0 && a03Mode === "wrong_read") {
                        obj.data.findAllStudentWorks.data[0].id = bidA03;
                        return withJsonBody(res, obj);
                      }
                      return res;
                    });
                    const resA03 = await upsertClassSpckViaApi(defaultApiOpts);
                    const rcptA03 = spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14);
                    const sessA03 = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14);
                    assert.strictEqual(deleteWorkCalls, 0, `A03(${a03Mode}): tuyệt đối cấm gọi DeleteStudentWork khi lệch/thiếu mã cập nhật!`);
                    assert.strictEqual(resA03.verifiedCount, 0, `A03(${a03Mode}): cấm đánh dấu VERIFIED!`);
                    assert.strictEqual(resA03.pendingVerificationCount, 1, `A03(${a03Mode}): phải đưa vào PENDING_VERIFICATION!`);
                    assert.strictEqual(resA03.results[0]?.status, "PENDING_VERIFICATION");
                    assert.strictEqual(rcptA03?.status, "UNVERIFIED");
                    assert.strictEqual(rcptA03?.lmsWorkId, aidA03, `A03(${a03Mode}): biên nhận phải ghim vào A, cấm ghi B!`);
                    assert.strictEqual(sessA03?.lastVerifiedLmsWorkId, aidA03);
                    if (a03Mode.startsWith("wrong")) {
                      assert.ok(
                        String(rcptA03?.errorReason || "").includes(aidA03) &&
                          String(rcptA03?.errorReason || "").includes(bidA03),
                        `A03(${a03Mode}): errorReason phải ghi đủ cả A và B!`
                      );
                    }
                  }

                  // API CreateStudentWork returning id: null without errors -> PENDING_VERIFICATION, UNVERIFIED receipt (empty ID)
                  clearWorksForClass(p11LmsId);
                  spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, { clearUnverifiedReceipt: true });
                  approveA11("v3932_a05_api_create_noid");
                  createWorkCalls = 0;
                  installV3929MockTransport(async (req, forward) => {
                    const res = await forward();
                    if (req.operationName === "CreateStudentWork") {
                      const obj = JSON.parse(res.body.toString("utf8"));
                      obj.data.studentWorks.create.id = null;
                      return withJsonBody(res, obj);
                    }
                    return res;
                  });
                  const resCreateNoIdApi = await upsertClassSpckViaApi(defaultApiOpts);
                  assert.strictEqual(createWorkCalls, 1);
                  assert.strictEqual(resCreateNoIdApi.verifiedCount, 0);
                  assert.strictEqual(resCreateNoIdApi.pendingVerificationCount, 1);
                  assert.strictEqual(spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14)?.status, "UNVERIFIED");
                  assert.strictEqual(spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14)?.lmsWorkId, "");
                  installV3929MockTransport(async (_req, forward) => forward());
                }

                // [V3932-A04] Ambiguous partial-data auth errors (id: null + non-null latestData + UNAUTHENTICATED, NO path)
                // across HTTP 200 / 401 / 403 and BOTH default lmsHttpClient & direct endpoint ->
                // MUST NEVER retry a 2nd CreateStudentWork (createWorkCalls === 1, active === 1, UNVERIFIED, PENDING_VERIFICATION)!
                {
                  for (const a04Mode of [
                    "partial_auth",
                    "partial_auth_direct",
                    "partial_401",
                    "partial_401_direct",
                    "partial_403",
                    "partial_403_direct",
                  ] as const) {
                    clearWorksForClass(p11LmsId);
                    spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
                      clearUnverifiedReceipt: true,
                    });
                    approveA11(`v3932_a04_${a04Mode}`);
                    createWorkCalls = 0;
                    installV3929MockTransport(async (req, forward) => {
                      const res = await forward();
                      if (req.operationName === "CreateStudentWork" && createWorkCalls === 1) {
                        const obj = JSON.parse(res.body.toString("utf8"));
                        obj.data.studentWorks.create.id = null;
                        obj.errors = [{ message: "Unauthorized", extensions: { code: "UNAUTHENTICATED" } }];
                        const status = a04Mode.includes("401") ? 401 : a04Mode.includes("403") ? 403 : 200;
                        return withJsonBody({ ...res, status }, obj);
                      }
                      return res;
                    });
                    const resA04 = await upsertClassSpckViaApi(
                      a04Mode.endsWith("_direct") ? optsA11 : defaultApiOpts
                    );
                    const rcptA04 = spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14);
                    assert.strictEqual(createWorkCalls, 1, `A04(${a04Mode}): cấm tạo lần 2 khi phản hồi xác thực có dữ liệu từng phần!`);
                    assert.strictEqual(activeP11().length, 1, `A04(${a04Mode}): trên LMS chỉ được tồn tại đúng 1 bài!`);
                    assert.strictEqual(resA04.verifiedCount, 0);
                    assert.strictEqual(resA04.pendingVerificationCount, 1, `A04(${a04Mode}): phải chuyển PENDING_VERIFICATION!`);
                    assert.strictEqual(resA04.results[0]?.status, "PENDING_VERIFICATION");
                    assert.strictEqual(rcptA04?.status, "UNVERIFIED", `A04(${a04Mode}): phải giữ nguyên biên nhận UNVERIFIED!`);
                  }
                  installV3929MockTransport(async (_req, forward) => forward());
                }

                // [V3932-A01-A02-A05] Modal Stop Bot (pre-click & post-click), Pinned DraftVersion (presave & postsave),
                // relatedUrls empty/missing rejection, CreateStudentWork missing ID, and UpsertStudentWork ID mismatch!
                {
                  const { POST: saveDraftApiPost } = await import("../src/app/api/spck/save-draft/route");
                  const { POST: queueCtrlPost } = await import("../src/app/api/queue/control/route");
                  const { taskQueue: liveTaskQueue } = await import("../src/lib/queue/task-queue");
                  const { NextRequest } = await import("next/server");
                  const aidM = "6b39320500000000000000a1";
                  const bidM = "6b39320500000000000000b2";

                  const makeHookedModalPage = (
                    sess: any,
                    opts: {
                      onPreSaveInputValue?: () => Promise<void>;
                      onSaveClick?: () => void;
                      responseBuilder: () => Promise<any>;
                    }
                  ) => {
                    let triggeredPre = false;
                    const basePage = buildSimpleModalPage30(sess, async (pred) => {
                      const ans = await opts.responseBuilder();
                      assert.strictEqual(pred(ans), true);
                      return ans;
                    });
                    const origLoc = basePage.locator;
                    basePage.locator = (sel: string) => {
                      const l = origLoc(sel);
                      if (sel.includes("MuiDialog-root") || sel.includes('role="dialog"') || sel.includes("MuiDialog-paper")) {
                        const rawSub = l.locator;
                        l.locator = (s: string) => {
                          const sub = rawSub(s);
                          if (s.includes("Save") || s.includes("Lưu") || s.includes("submit")) {
                            const origClick = sub.click;
                            sub.click = async () => {
                              opts.onSaveClick?.();
                              return origClick();
                            };
                          }
                          if (s.includes("textarea") || s.includes("comment")) {
                            const origVal = sub.inputValue;
                            sub.inputValue = async () => {
                              if (!triggeredPre && opts.onPreSaveInputValue) {
                                triggeredPre = true;
                                await opts.onPreSaveInputValue();
                              }
                              return origVal();
                            };
                          }
                          return sub;
                        };
                      }
                      return l;
                    };
                    return basePage;
                  };

                  // A01-pre: Stop Bot triggered during pre-save await -> 0 clicks, 0 receipts, NEVER VERIFIED!
                  {
                    const sessStopPre = seedCleanModalDraft30("v3932_a01_stop_pre");
                    let saveClicked = false;
                    const pageStopPre = makeHookedModalPage(sessStopPre, {
                      onPreSaveInputValue: async () => {
                        const r = await queueCtrlPost(
                          new NextRequest("http://127.0.0.1:3000/api/queue/control", {
                            method: "POST",
                            headers: { "content-type": "application/json", origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000" },
                            body: JSON.stringify({ action: "stop" }),
                          })
                        );
                        assert.strictEqual(r.status, 200);
                      },
                      onSaveClick: () => {
                        saveClicked = true;
                      },
                      responseBuilder: async () => {
                        throw new Error("Should never reach waitForResponse after pre-click Stop Bot");
                      },
                    });
                    try {
                      const resStopPre = await SpckUploader.runUploadInternal({
                        classId: p11ClassCode,
                        sessionNumber: 14,
                        studentIds: [p11StuId],
                        forcePlaywright: true,
                        customPage: pageStopPre as any,
                      });
                      assert.strictEqual(saveClicked, false, "A01-pre: cấm bấm nút Lưu sau khi Stop Bot đã xác nhận!");
                      assert.strictEqual(resStopPre.verifiedCount, 0);
                      const rcptStopPre = spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14);
                      assert.ok(
                        !rcptStopPre || rcptStopPre.status === "CLEARED",
                        `A01-pre: không được tạo biên nhận UNVERIFIED/VERIFIED khi đã hủy trước lúc bấm Lưu! Got: ${rcptStopPre?.status}`
                      );
                      assert.notStrictEqual(rcptStopPre?.submittedContentHash, sessStopPre.approvedContentHash);
                      assert.strictEqual(spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14), undefined);
                    } finally {
                      liveTaskQueue.resumeQueue();
                    }
                  }

                  // A01-post: Stop Bot fires AFTER saveBtn.click() -> keep UNVERIFIED receipt & PENDING_VERIFICATION (NEVER VERIFIED!)
                  {
                    const sessStopPost = seedCleanModalDraft30("v3932_a01_stop_post");
                    const pageStopPost = makeHookedModalPage(sessStopPost, {
                      responseBuilder: async () => {
                        const reqBody = {
                          operationName: "UpdateStudentWork",
                          variables: {
                            payload: {
                              id: aidM,
                              payload: { classId: p11LmsId, classSessionId: p11Slot14, classSessionNumber: 14, studentId: p11StuId },
                            },
                          },
                        };
                        return {
                          status: () => 200,
                          url: () => "https://lms-api.mindx.edu.vn/",
                          request: () => ({ method: () => "POST", postData: () => JSON.stringify(reqBody), postDataJSON: () => reqBody }),
                          json: async () => {
                            liveTaskQueue.stopQueue();
                            return {
                              data: {
                                studentWorks: {
                                  update: {
                                    id: aidM,
                                    studentId: p11StuId,
                                    classId: p11LmsId,
                                    classSessionId: p11Slot14,
                                    classSessionNumber: 14,
                                    latestData: {
                                      title: sessStopPost.projectTitle,
                                      comment: sessStopPost.teacherComment,
                                      thumbnail: { url: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-30.png" },
                                    },
                                  },
                                },
                              },
                            };
                          },
                        };
                      },
                    });
                    try {
                      const resStopPost = await SpckUploader.runUploadInternal({
                        classId: p11ClassCode,
                        sessionNumber: 14,
                        studentIds: [p11StuId],
                        forcePlaywright: true,
                        customPage: pageStopPost as any,
                      });
                      assert.strictEqual(resStopPost.verifiedCount, 0, "A01-post: cấm chốt VERIFIED sau khi Stop Bot bật sau click!");
                      assert.strictEqual(resStopPost.pendingVerificationCount, 1);
                      assert.strictEqual(spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14)?.status, "UNVERIFIED");
                      assert.strictEqual(spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14)?.lmsWorkId, aidM);
                    } finally {
                      liveTaskQueue.resumeQueue();
                      spckLmsReceiptRepo.clearSession(p11ClassCode, p11StuId, 14);
                    }
                  }

                  // A02-presave: Teacher saves new edit BEFORE click -> 0 clicks, 0 receipts, newer WAITING_APPROVAL preserved untouched!
                  {
                    const sessPreEdit = seedCleanModalDraft30("v3932_a02_presave");
                    const verBeforeEdit = sessPreEdit.draftVersion;
                    let saveClicked = false;
                    const pagePreEdit = makeHookedModalPage(sessPreEdit, {
                      onPreSaveInputValue: async () => {
                        const r = await saveDraftApiPost(
                          new NextRequest("http://127.0.0.1:3000/api/spck/save-draft", {
                            method: "POST",
                            headers: { "content-type": "application/json", origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000" },
                            body: JSON.stringify({
                              classId: p11ClassCode,
                              studentId: p11StuId,
                              sessionNumber: 14,
                              expectedVersion: verBeforeEdit,
                              teacherComment: "Nhận xét mới chỉnh ở Tab B trước khi bấm Lưu.",
                            }),
                          })
                        );
                        assert.strictEqual(r.status, 200);
                      },
                      onSaveClick: () => {
                        saveClicked = true;
                      },
                      responseBuilder: async () => {
                        throw new Error("Should never reach waitForResponse after pre-click teacher edit");
                      },
                    });
                    const resPreEdit = await SpckUploader.runUploadInternal({
                      classId: p11ClassCode,
                      sessionNumber: 14,
                      studentIds: [p11StuId],
                      forcePlaywright: true,
                      customPage: pagePreEdit as any,
                    });
                    assert.strictEqual(saveClicked, false, "A02-presave: cấm gửi bài cũ khi giáo viên đã sửa trước click!");
                    assert.strictEqual(resPreEdit.demotedCount, 1);
                    assert.strictEqual(resPreEdit.verifiedCount, 0);
                    assert.strictEqual(resPreEdit.results[0]?.status, "WAITING_APPROVAL");
                    const rcptPreEdit = spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14);
                    assert.ok(
                      !rcptPreEdit || rcptPreEdit.status === "CLEARED",
                      `A02-presave: không được tạo biên nhận UNVERIFIED/VERIFIED khi đã hủy trước click! Got: ${rcptPreEdit?.status}`
                    );
                    assert.notStrictEqual(rcptPreEdit?.submittedContentHash, sessPreEdit.approvedContentHash);
                    assert.strictEqual(spckLmsReceiptRepo.findUnverified(p11ClassCode, p11StuId, 14), undefined);
                    const sessAfterPreEdit = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!;
                    assert.strictEqual(sessAfterPreEdit.draftStatus, "WAITING_APPROVAL");
                    assert.strictEqual(sessAfterPreEdit.draftVersion, verBeforeEdit + 1);
                    assert.strictEqual(sessAfterPreEdit.teacherComment, "Nhận xét mới chỉnh ở Tab B trước khi bấm Lưu.");
                  }

                  // A02-postsave: Teacher edits AFTER click -> newer edit stays WAITING_APPROVAL AND receipt records PINNED old draftVersion!
                  {
                    const sessPostEdit = seedCleanModalDraft30("v3932_a02_postsave");
                    const pinnedVer = sessPostEdit.draftVersion;
                    const pagePostEdit = makeHookedModalPage(sessPostEdit, {
                      responseBuilder: async () => {
                        const reqBody = {
                          operationName: "UpdateStudentWork",
                          variables: {
                            payload: {
                              id: aidM,
                              payload: { classId: p11LmsId, classSessionId: p11Slot14, classSessionNumber: 14, studentId: p11StuId },
                            },
                          },
                        };
                        return {
                          status: () => 200,
                          url: () => "https://lms-api.mindx.edu.vn/",
                          request: () => ({ method: () => "POST", postData: () => JSON.stringify(reqBody), postDataJSON: () => reqBody }),
                          json: async () => {
                            const r = await saveDraftApiPost(
                              new NextRequest("http://127.0.0.1:3000/api/spck/save-draft", {
                                method: "POST",
                                headers: { "content-type": "application/json", origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000" },
                                body: JSON.stringify({
                                  classId: p11ClassCode,
                                  studentId: p11StuId,
                                  sessionNumber: 14,
                                  expectedVersion: pinnedVer,
                                  teacherComment: "Nhận xét mới chỉnh sau khi bấm Lưu.",
                                }),
                              })
                            );
                            assert.strictEqual(r.status, 200);
                            return {
                              data: {
                                studentWorks: {
                                  update: {
                                    id: aidM,
                                    studentId: p11StuId,
                                    classId: p11LmsId,
                                    classSessionId: p11Slot14,
                                    classSessionNumber: 14,
                                    latestData: {
                                      title: sessPostEdit.projectTitle,
                                      comment: sessPostEdit.teacherComment,
                                      thumbnail: { url: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-30.png" },
                                    },
                                  },
                                },
                              },
                            };
                          },
                        };
                      },
                    });
                    const resPostEdit = await SpckUploader.runUploadInternal({
                      classId: p11ClassCode,
                      sessionNumber: 14,
                      studentIds: [p11StuId],
                      forcePlaywright: true,
                      customPage: pagePostEdit as any,
                    });
                    assert.strictEqual(resPostEdit.verifiedCount, 0);
                    const rcptPost = spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14)!;
                    assert.strictEqual(rcptPost.status, "UNVERIFIED");
                    assert.strictEqual(rcptPost.lmsWorkId, aidM);
                    assert.strictEqual(
                      rcptPost.submittedDraftVersion,
                      pinnedVer,
                      `A02-postsave: biên nhận phải ghi đúng phiên bản đã gửi (${pinnedVer}), cấm ghi phiên bản mới (${pinnedVer + 1})!`
                    );
                    const sessAfterPost = spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)!;
                    assert.strictEqual(sessAfterPost.draftStatus, "WAITING_APPROVAL");
                    assert.strictEqual(sessAfterPost.draftVersion, pinnedVer + 1);
                    spckLmsReceiptRepo.clearSession(p11ClassCode, p11StuId, 14);
                  }

                  // A05-links: relatedUrls: [] AND missing relatedUrls/relativeUrls field -> MUST FAIL (never VERIFIED!)
                  for (const linkMode of ["empty_relatedUrls", "missing_field"] as const) {
                    seedCleanModalDraft30(`v3932_a05_${linkMode}`);
                    spckSessionRepo.saveSessionDraft({
                      classId: p11ClassCode,
                      studentId: p11StuId,
                      sessionNumber: 14,
                      relatedLinksJson: JSON.stringify([{ name: "Chơi game", url: "https://gx.games/games/v3932-a05/" }]),
                      draftStatus: "WAITING_APPROVAL",
                      updateSharedPool: true,
                    });
                    const sessLinks = spckSessionRepo.approveSessionDraft(p11ClassCode, p11StuId, 14).record;
                    const pageLinks = buildSimpleModalPage30(sessLinks, async (pred) => {
                      const reqBody = {
                        operationName: "UpdateStudentWork",
                        variables: {
                          payload: {
                            id: aidM,
                            payload: { classId: p11LmsId, classSessionId: p11Slot14, classSessionNumber: 14, studentId: p11StuId },
                          },
                        },
                      };
                      const resp = {
                        status: () => 200,
                        url: () => "https://lms-api.mindx.edu.vn/",
                        request: () => ({ method: () => "POST", postData: () => JSON.stringify(reqBody), postDataJSON: () => reqBody }),
                        json: async () => ({
                          data: {
                            studentWorks: {
                              update: {
                                id: aidM,
                                studentId: p11StuId,
                                classId: p11LmsId,
                                classSessionId: p11Slot14,
                                classSessionNumber: 14,
                                latestData: {
                                  title: sessLinks.projectTitle,
                                  comment: sessLinks.teacherComment,
                                  thumbnail: { url: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-30.png" },
                                  ...(linkMode === "empty_relatedUrls" ? { relatedUrls: [] } : {}),
                                },
                              },
                            },
                          },
                        }),
                      };
                      assert.strictEqual(pred(resp), true);
                      return resp;
                    });
                    const resLinks = await SpckUploader.runUploadInternal({
                      classId: p11ClassCode,
                      sessionNumber: 14,
                      studentIds: [p11StuId],
                      forcePlaywright: true,
                      customPage: pageLinks as any,
                    });
                    assert.strictEqual(resLinks.verifiedCount, 0, `A05(${linkMode}): cấm chốt VERIFIED khi thiếu đường dẫn liên quan!`);
                    assert.strictEqual(resLinks.failedCount, 1);
                    assert.match(String(resLinks.results[0]?.errorMessage || ""), /đường dẫn liên quan/i);
                    spckLmsReceiptRepo.clearSession(p11ClassCode, p11StuId, 14);
                  }

                  // A05-create_noid: CreateStudentWork returning id: null with NO errors -> PENDING_VERIFICATION & UNVERIFIED empty-ID receipt!
                  {
                    const sessNoId = seedCleanModalDraft30("v3932_a05_create_noid");
                    const pageNoId = buildSimpleModalPage30(sessNoId, async (pred) => {
                      const reqBody = {
                        operationName: "CreateStudentWork",
                        variables: {
                          payload: { classId: p11LmsId, classSessionId: p11Slot14, classSessionNumber: 14, studentId: p11StuId },
                        },
                      };
                      const resp = {
                        status: () => 200,
                        url: () => "https://lms-api.mindx.edu.vn/",
                        request: () => ({ method: () => "POST", postData: () => JSON.stringify(reqBody), postDataJSON: () => reqBody }),
                        json: async () => ({
                          data: {
                            studentWorks: {
                              create: {
                                id: null,
                                studentId: p11StuId,
                                classId: p11LmsId,
                                classSessionId: p11Slot14,
                                classSessionNumber: 14,
                                latestData: {
                                  title: sessNoId.projectTitle,
                                  comment: sessNoId.teacherComment,
                                  thumbnail: { url: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-30.png" },
                                },
                              },
                            },
                          },
                        }),
                      };
                      assert.strictEqual(pred(resp), true);
                      return resp;
                    });
                    const resNoId = await SpckUploader.runUploadInternal({
                      classId: p11ClassCode,
                      sessionNumber: 14,
                      studentIds: [p11StuId],
                      forcePlaywright: true,
                      customPage: pageNoId as any,
                    });
                    assert.strictEqual(resNoId.verifiedCount, 0, "A05-create_noid: cấm chốt VERIFIED khi CreateStudentWork trả id=null!");
                    assert.strictEqual(resNoId.pendingVerificationCount, 1);
                    assert.strictEqual(resNoId.results[0]?.status, "PENDING_VERIFICATION");
                    const rcptNoId = spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14)!;
                    assert.strictEqual(rcptNoId.status, "UNVERIFIED");
                    assert.strictEqual(rcptNoId.lmsWorkId, "");
                    spckLmsReceiptRepo.clearSession(p11ClassCode, p11StuId, 14);
                  }

                  // Bonus upsert_mismatch: UpsertStudentWork(id: A) returning id: B !== A -> refuse B, pin UNVERIFIED(A), PENDING_VERIFICATION!
                  {
                    const sessUpsert = seedCleanModalDraft30("v3932_upsert_mismatch");
                    const pageUpsert = buildSimpleModalPage30(sessUpsert, async (pred) => {
                      const reqBody = {
                        operationName: "UpsertStudentWork",
                        variables: {
                          payload: {
                            id: aidM,
                            payload: { classId: p11LmsId, classSessionId: p11Slot14, classSessionNumber: 14, studentId: p11StuId },
                          },
                        },
                      };
                      const resp = {
                        status: () => 200,
                        url: () => "https://lms-api.mindx.edu.vn/",
                        request: () => ({ method: () => "POST", postData: () => JSON.stringify(reqBody), postDataJSON: () => reqBody }),
                        json: async () => ({
                          data: {
                            studentWorks: {
                              upsert: {
                                id: bidM,
                                studentId: p11StuId,
                                classId: p11LmsId,
                                classSessionId: p11Slot14,
                                classSessionNumber: 14,
                                latestData: {
                                  title: sessUpsert.projectTitle,
                                  comment: sessUpsert.teacherComment,
                                  thumbnail: { url: "https://resources.mindx.edu.vn/api/v1/resources/mock-thumb-30.png" },
                                },
                              },
                            },
                          },
                        }),
                      };
                      assert.strictEqual(pred(resp), true);
                      return resp;
                    });
                    const resUpsert = await SpckUploader.runUploadInternal({
                      classId: p11ClassCode,
                      sessionNumber: 14,
                      studentIds: [p11StuId],
                      forcePlaywright: true,
                      customPage: pageUpsert as any,
                    });
                    assert.strictEqual(resUpsert.verifiedCount, 0);
                    assert.strictEqual(resUpsert.pendingVerificationCount, 1);
                    assert.strictEqual(resUpsert.results[0]?.status, "PENDING_VERIFICATION");
                    const rcptUpsert = spckLmsReceiptRepo.findOne(p11ClassCode, p11StuId, 14)!;
                    assert.strictEqual(rcptUpsert.status, "UNVERIFIED");
                    assert.strictEqual(rcptUpsert.lmsWorkId, aidM);
                    assert.notStrictEqual(
                      spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)?.lastVerifiedLmsWorkId,
                      bidM
                    );
                    spckLmsReceiptRepo.clearSession(p11ClassCode, p11StuId, 14);
                  }
                }
              } finally {
                (authService as any).ensureAuthenticated = origEnsureAuth30;
                (LmsHelpers as any).openClassDrawer = origOpenDrawer30;
                (LmsHelpers as any).switchDrawerTab = origSwitchTab30;
              }
            }
          } finally {
            setLmsHttpTransportForTest(null);
            if (prevEnvApiUrl !== undefined) {
              process.env.MINDX_LMS_API_URL = prevEnvApiUrl;
            } else {
              process.env.MINDX_LMS_API_URL = gqlUrl;
            }
            clearWorksForClass(p11LmsId);
            spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, {
              clearUnverifiedReceipt: true,
            });
            createWorkCalls = 0;
            updateWorkCalls = 0;
            deleteWorkCalls = 0;
          }
        }
      }

      // (c) 20 old soft-deleted rows in S12 -> stops BEFORE CreateStudentWork (`create: 0, live: 0, failed: 1`)!
      clearWorksForClass(p11LmsId);
      spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14, { clearUnverifiedReceipt: true });
      for (let k = 0; k < 20; k++) {
        studentWorksDb.push(
          makeMockWork({ classId: p11LmsId, sessionNumber: 12, studentId: p11StuId, title: `Old20_${k}`, isDeleted: "true" })
        );
      }
      approveA11("20old");
      createWorkCalls = 0;
      const res20Old = await upsertClassSpckViaApi(optsA11);
      assert.deepStrictEqual(
        [createWorkCalls, activeP11().length, res20Old.verifiedCount, res20Old.pendingVerificationCount ?? 0, res20Old.failedCount],
        [0, 0, 0, 0, 1],
        "A1.1 (20 old): phải dừng trước khi tạo mới (create=0, live=0, failed=1)!"
      );
    }

    // [V3925-A1.2] Local verified lmsWorkId for Session 14 appears ONLY on Session 13 (or another student) ->
    // clearSessionSpckViaApi MUST fail-closed (0 deletes, local SQLite history 100% preserved)!
    {
      clearWorksForClass(p11LmsId);
      const priorWrongSession = "6b1101000000000000002222";
      seedVerifiedHistoryInSqlite({
        classId: p11ClassCode,
        studentId: p11StuId,
        sessionNumber: 14,
        lmsWorkId: priorWrongSession,
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });
      studentWorksDb.push(
        makeMockWork({
          id: priorWrongSession,
          classId: p11LmsId,
          sessionNumber: 13,
          studentId: p11StuId,
          title: "Verified ID sitting in Session 13",
        })
      );
      deleteWorkCalls = 0;
      await assert.rejects(
        () =>
          clearSessionSpckViaApi({
            classId: p11ClassCode,
            sessionNumber: 14,
            studentIds: [p11StuId],
            lmsClassIdOverride: p11LmsId,
            graphqlEndpoint: gqlUrl,
          }),
        /xuất hiện ở buổi học khác trên LMS|Read-after-Write/i,
        "A1.2 (wrong session): mã bài đã xác minh Buổi 14 nhưng chỉ nằm ở Buổi 13 phải dừng fail-closed!"
      );
      assert.strictEqual(deleteWorkCalls, 0, "A1.2 (wrong session): 0 DeleteStudentWork!");
      assert.strictEqual(
        spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)?.lastVerifiedLmsWorkId,
        priorWrongSession,
        "A1.2 (wrong session): tuyệt đối không xóa lịch sử cục bộ!"
      );

      // A1.2b: Verified lmsWorkId appears on Session 14 BUT belongs to ANOTHER student on LMS -> fail-closed!
      clearWorksForClass(p11LmsId);
      const priorWrongStudent = "6b1101000000000000002223";
      seedVerifiedHistoryInSqlite({
        classId: p11ClassCode,
        studentId: p11StuId,
        sessionNumber: 14,
        lmsWorkId: priorWrongStudent,
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });
      studentWorksDb.push(
        makeMockWork({
          id: priorWrongStudent,
          classId: p11LmsId,
          sessionNumber: 14,
          studentId: "6b1101000000000000009999",
          title: "Verified ID belonging to another student",
        })
      );
      deleteWorkCalls = 0;
      await assert.rejects(
        () =>
          clearSessionSpckViaApi({
            classId: p11ClassCode,
            sessionNumber: 14,
            lmsClassIdOverride: p11LmsId,
            graphqlEndpoint: gqlUrl,
          }),
        /thuộc học viên khác|Read-after-Write/i,
        "A1.2 (wrong student): mã bài đã xác minh nhưng thuộc học viên khác trên LMS phải dừng fail-closed!"
      );
      assert.strictEqual(deleteWorkCalls, 0);
      assert.strictEqual(
        spckSessionRepo.findOne(p11ClassCode, p11StuId, 14)?.lastVerifiedLmsWorkId,
        priorWrongStudent
      );
    }

    // [V3925-A1.3] Soft-deleted historical work with conflicting session info MUST NOT block updating valid active work!
    {
      clearWorksForClass(p11LmsId);
      spckSessionRepo.clearSessionSubmissionHistory(p11ClassCode, p11StuId, 14);
      studentWorksDb.push(
        makeMockWork({
          classId: p11LmsId,
          sessionNumber: 13,
          classSessionId: p11Slot14,
          studentId: p11StuId,
          title: "Historical Deleted Conflict",
          isDeleted: "true",
        })
      );
      const validActiveA13 = makeMockWork({
        classId: p11LmsId,
        sessionNumber: 14,
        studentId: p11StuId,
        title: "Valid Active S14",
        isDeleted: "false",
      });
      studentWorksDb.push(validActiveA13);
      prepareAndApproveSpck({
        classId: p11ClassCode,
        studentId: p11StuId,
        sessionNumber: 14,
        title: "Updated Valid Active (Buổi 14)",
        comment: newComment18,
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });
      createWorkCalls = 0;
      updateWorkCalls = 0;
      const resA13 = await upsertClassSpckViaApi({
        classId: p11ClassCode,
        sessionNumber: 14,
        studentIds: [p11StuId],
        lmsClassIdOverride: p11LmsId,
        graphqlEndpoint: gqlUrl,
        uploadEndpoint: uploadUrl,
      });
      assert.strictEqual(resA13.verifiedCount, 1, "A1.3: bản xóa mềm lịch sử lỗi mã buổi không được chặn cập nhật bài active hợp lệ!");
      assert.strictEqual(resA13.failedCount, 0);
      assert.strictEqual(updateWorkCalls, 1);
      assert.strictEqual(createWorkCalls, 0);
      assert.strictEqual(validActiveA13.latestData.title, "Updated Valid Active (Buổi 14)");
    }
    console.log("  -> PASS [V3923-P1.1-SINGLE].");

    // =========================================================================
    // [V3923-P1.1-WHOLE] Whole-session delete with 22 works & roster completeness checks
    // =========================================================================
    console.log("\n[V3923-P1.1-WHOLE] Kiểm tra xóa cả buổi 22 học viên (field-aware production queries + synthetic future-schema A2 anti-padding)...");

    const wholeStudents22 = Array.from({ length: 22 }, (_, i) => ({
      id: makeHexId("6b2200000000000000", i + 1),
      fullName: `Học Viên Whole ${String(i + 1).padStart(2, "0")}`,
    }));

    // -------------------------------------------------------------------------
    // PART A: Current Production Queries (Field-Aware Mock — NO server totals)
    // Real MindX LMS rejects `pagination.total` & `numberOfStudents` (HTTP 400).
    // Whole-session untargeted delete on >= 20 works MUST fail closed & require explicit `studentIds`.
    // -------------------------------------------------------------------------
    {
      const prodCode = "VT-C4K-PROD22";
      const prodLmsId = "69c400000000000000002201";
      seedMockClass({
        lmsClassId: prodLmsId,
        classCode: prodCode,
        students: wholeStudents22,
        numberOfStudents: 22, // Deliberately seeded — field-aware mock MUST NOT emit it on production queries!
      });
      for (const s of wholeStudents22) {
        studentRepo.upsert({ classId: prodCode, studentId: s.id, fullName: s.fullName, isActive: 1 });
        studentWorksDb.push(makeMockWork({ classId: prodLmsId, sessionNumber: 14, studentId: s.id, title: `PROD22 ${s.fullName}` }));
      }
      deleteWorkCalls = 0;
      await assert.rejects(
        () =>
          clearSessionSpckViaApi({
            classId: prodCode,
            sessionNumber: 14,
            lmsClassIdOverride: prodLmsId,
            graphqlEndpoint: gqlUrl,
          }),
        /không cung cấp tổng số bản ghi độc lập|chọn xóa đích danh/i,
        "PROD22 (field-aware): truy vấn thật không trả total/numberOfStudents nên xóa cả buổi vượt 20 phải fail-closed!"
      );
      assert.strictEqual(deleteWorkCalls, 0, "PROD22 (field-aware): 0 DeleteStudentWork!");
      assert.strictEqual(
        studentWorksDb.filter((w) => w.classId === prodLmsId && !isLmsStudentWorkDeleted(w)).length,
        22
      );

      // Targeted explicit `studentIds` delete works cleanly on production queries!
      const prodTargeted = await clearSessionSpckViaApi({
        classId: prodCode,
        sessionNumber: 14,
        studentIds: wholeStudents22.map((s) => s.id),
        lmsClassIdOverride: prodLmsId,
        graphqlEndpoint: gqlUrl,
      });
      assert.strictEqual(prodTargeted.deletedCount, 22, "PROD22 (targeted): truyền đủ 22 studentIds phải xóa sạch 22/22!");
      assert.strictEqual(deleteWorkCalls, 22);
    }

    // 3C: Empty remote roster (`classDoc.students = []`, `attendance = []`) -> MUST fail-closed & preserve local SQLite history!
    const wholeCCode = "VT-C4K-W22C";
    const wholeCLmsId = "69c40000000000000000220c";
    seedMockClass({
      lmsClassId: wholeCLmsId,
      classCode: wholeCCode,
      students: [],
      attendanceStudents: [],
    });
    for (const s of wholeStudents22) {
      studentWorksDb.push(makeMockWork({ classId: wholeCLmsId, sessionNumber: 14, studentId: s.id, title: `W22C ${s.fullName}` }));
    }
    const w3cWork0Id = studentWorksDb.find((w) => w.classId === wholeCLmsId)!.id;
    studentRepo.upsert({ classId: wholeCCode, studentId: wholeStudents22[0].id, fullName: wholeStudents22[0].fullName, isActive: 1 });
    seedVerifiedHistoryInSqlite({
      classId: wholeCCode,
      studentId: wholeStudents22[0].id,
      sessionNumber: 14,
      lmsWorkId: w3cWork0Id,
      folderPath: p11Dir,
      thumbPath: p11Thumb,
      shotPath: p11Shot,
      attachPath: p11Attach,
    });
    deleteWorkCalls = 0;
    await assert.rejects(
      () =>
        clearSessionSpckViaApi({
          classId: wholeCCode,
          sessionNumber: 14,
          lmsClassIdOverride: wholeCLmsId,
          graphqlEndpoint: gqlUrl,
        }),
      /chạm trần cứng 20|danh sách học viên/i,
      "3C: danh sách lớp rỗng trên LMS khi chạm trần 20 phải fail-closed!"
    );
    assert.strictEqual(deleteWorkCalls, 0, "3C: 0 DeleteStudentWork khi fail-closed!");
    assert.strictEqual(
      spckSessionRepo.findOne(wholeCCode, wholeStudents22[0].id, 14)?.lastVerifiedLmsWorkId,
      w3cWork0Id,
      "3C: lịch sử SQLite phải được bảo toàn 100%"
    );

    // 3D: Incomplete roster detected (unlisted student #22 appears in initialRaw[0..19]) -> MUST fail-closed!
    const wholeDCode = "VT-C4K-W22D";
    const wholeDLmsId = "69c40000000000000000220d";
    seedMockClass({
      lmsClassId: wholeDLmsId,
      classCode: wholeDCode,
      students: wholeStudents22.slice(0, 21),
      attendanceStudents: wholeStudents22.slice(0, 21),
    });
    studentWorksDb.push(makeMockWork({ classId: wholeDLmsId, sessionNumber: 14, studentId: wholeStudents22[21].id, title: "Unlisted #22" }));
    for (const s of wholeStudents22.slice(0, 21)) {
      studentRepo.upsert({ classId: wholeDCode, studentId: s.id, fullName: s.fullName, isActive: 1 });
      studentWorksDb.push(makeMockWork({ classId: wholeDLmsId, sessionNumber: 14, studentId: s.id, title: `W22D ${s.fullName}` }));
    }
    const w3dWork0Id = studentWorksDb.find((w) => w.classId === wholeDLmsId && w.studentId === wholeStudents22[0].id)!.id;
    seedVerifiedHistoryInSqlite({
      classId: wholeDCode,
      studentId: wholeStudents22[0].id,
      sessionNumber: 14,
      lmsWorkId: w3dWork0Id,
      folderPath: p11Dir,
      thumbPath: p11Thumb,
      shotPath: p11Shot,
      attachPath: p11Attach,
    });
    deleteWorkCalls = 0;
    await assert.rejects(
      () =>
        clearSessionSpckViaApi({
          classId: wholeDCode,
          sessionNumber: 14,
          lmsClassIdOverride: wholeDLmsId,
          graphqlEndpoint: gqlUrl,
        }),
      /không nằm trong danh sách|chưa đầy đủ/i,
      "3D: phát hiện HS ngoài danh sách khi chạm trần 20 phải fail-closed!"
    );
    assert.strictEqual(deleteWorkCalls, 0);
    assert.strictEqual(
      spckSessionRepo.findOne(wholeDCode, wholeStudents22[0].id, 14)?.lastVerifiedLmsWorkId,
      w3dWork0Id
    );

    // 3F (A2 - PROBE roster): 22 active works, 20 remote, 0 local -> fail-closed (0 deletes, 22 active)!
    {
      const w22zCode = "VT-C4K-W22Z";
      const w22zLmsId = "69c400000000000000002210";
      seedMockClass({
        lmsClassId: w22zLmsId,
        classCode: w22zCode,
        students: wholeStudents22.slice(0, 20),
        attendanceStudents: wholeStudents22.slice(0, 20),
      });
      for (const s of wholeStudents22) {
        studentWorksDb.push(
          makeMockWork({ classId: w22zLmsId, sessionNumber: 14, studentId: s.id, title: `W22Z ${s.fullName}` })
        );
      }
      deleteWorkCalls = 0;
      await assert.rejects(
        () =>
          clearSessionSpckViaApi({
            classId: w22zCode,
            sessionNumber: 14,
            lmsClassIdOverride: w22zLmsId,
            graphqlEndpoint: gqlUrl,
          }),
        /không cung cấp tổng số bản ghi độc lập|Read-after-Write/i,
        "3F (A2): khi chạm trần 20 và chưa có chứng cứ danh sách đầy đủ, phải dừng trước lệnh xóa đầu tiên!"
      );
      assert.strictEqual(deleteWorkCalls, 0);
      assert.strictEqual(
        studentWorksDb.filter((w) => w.classId === w22zLmsId && !isLmsStudentWorkDeleted(w)).length,
        22
      );
    }

    // 3G (A1 - PROBE conflict): ACTIVE work has `classSessionId = slot14` BUT `classSessionNumber = 13` -> fail-closed!
    {
      const cfCode = "VT-C4K-CF";
      const cfLmsId = "69c40000000000000000220f";
      seedMockClass({ lmsClassId: cfLmsId, classCode: cfCode, students: wholeStudents22 });
      const conflictWork = makeMockWork({
        classId: cfLmsId,
        sessionNumber: 13,
        classSessionId: slotIdOf(cfLmsId, 14),
        studentId: wholeStudents22[0].id,
        title: "Conflicting SessionNumber 13 on Slot 14",
      });
      studentWorksDb.push(conflictWork);
      deleteWorkCalls = 0;
      await assert.rejects(
        () =>
          clearSessionSpckViaApi({
            classId: cfCode,
            sessionNumber: 14,
            lmsClassIdOverride: cfLmsId,
            graphqlEndpoint: gqlUrl,
          }),
        /xung đột định danh buổi học/i,
        "3G (A1 conflict): bài active mang classSessionId=slot14 nhưng classSessionNumber=13 phải dừng fail-closed!"
      );
      assert.strictEqual(deleteWorkCalls, 0);
      assert.strictEqual(conflictWork.isDeleted, "false");
    }

    // 3H (A2 strict — ADV-A2-BOTH20): BOTH classDoc.students AND SQLite have the SAME 20/22 students -> fail-closed!
    {
      const both20Code = "VT-C4K-BOTH20";
      const both20LmsId = "69c400000000000000002211";
      seedMockClass({
        lmsClassId: both20LmsId,
        classCode: both20Code,
        students: wholeStudents22.slice(0, 20),
        attendanceStudents: wholeStudents22.slice(0, 20),
      });
      for (const s of wholeStudents22.slice(0, 20)) {
        studentRepo.upsert({ classId: both20Code, studentId: s.id, fullName: s.fullName, isActive: 1 });
      }
      for (const s of wholeStudents22) {
        studentWorksDb.push(
          makeMockWork({ classId: both20LmsId, sessionNumber: 14, studentId: s.id, title: `BOTH20 ${s.fullName}` })
        );
      }
      const wBoth0 = studentWorksDb.find((w) => w.classId === both20LmsId && w.studentId === wholeStudents22[0].id)!;
      seedVerifiedHistoryInSqlite({
        classId: both20Code,
        studentId: wholeStudents22[0].id,
        sessionNumber: 14,
        lmsWorkId: wBoth0.id,
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });
      deleteWorkCalls = 0;
      await assert.rejects(
        () =>
          clearSessionSpckViaApi({
            classId: both20Code,
            sessionNumber: 14,
            lmsClassIdOverride: both20LmsId,
            graphqlEndpoint: gqlUrl,
          }),
        /không cung cấp tổng số bản ghi độc lập|Read-after-Write/i,
        "3H (ADV-A2-BOTH20): SQLite 20 == remote 20 nhưng thiếu total/numberOfStudents phải fail-closed!"
      );
      assert.strictEqual(deleteWorkCalls, 0);
      assert.strictEqual(
        studentWorksDb.filter((w) => w.classId === both20LmsId && !isLmsStudentWorkDeleted(w)).length,
        22
      );
      assert.strictEqual(
        spckSessionRepo.findOne(both20Code, wholeStudents22[0].id, 14)?.lastVerifiedLmsWorkId,
        wBoth0.id
      );
    }

    // -------------------------------------------------------------------------
    // PART B: Synthetic Future-Schema Server Totals & Direct `fetchStudentWorksScoped` Unit Tests
    // Explicitly verifies that EVEN IF a future MindX LMS schema supplies `numberOfStudents` or `pagination.total`,
    // local/inactive SQLite IDs (`isActive=0` or `isActive=1`) and `activeInClass=false` remote students
    // can NEVER pad `expectedMinStudentCount`, while true authoritative completeness works cleanly.
    // -------------------------------------------------------------------------
    allowSyntheticFutureSchemaFields = true;
    try {
      // 3A-FUTURE: Full 22 active remote students on classDoc + synthetic numberOfStudents=22 -> deletes 22/22!
      const wholeACode = "VT-C4K-W22A";
      const wholeALmsId = "69c40000000000000000220a";
      seedMockClass({
        lmsClassId: wholeALmsId,
        classCode: wholeACode,
        students: wholeStudents22,
        numberOfStudents: 22,
      });
      const wholeASlot14 = slotIdOf(wholeALmsId, 14);
      for (const s of wholeStudents22) {
        studentRepo.upsert({ classId: wholeACode, studentId: s.id, fullName: s.fullName, isActive: 1 });
        studentWorksDb.push(makeMockWork({ classId: wholeALmsId, sessionNumber: 14, studentId: s.id, title: `W22A ${s.fullName}` }));
      }
      deleteWorkCalls = 0;
      const w3a = await clearSessionSpckViaApi({
        classId: wholeACode,
        sessionNumber: 14,
        lmsClassIdOverride: wholeALmsId,
        graphqlEndpoint: gqlUrl,
      });
      assert.strictEqual(w3a.deletedCount, 22, "3A-FUTURE: đủ 22 HS active trên LMS khớp numberOfStudents=22 phải xóa đủ 22/22");
      assert.strictEqual(
        studentWorksDb.filter((w) => w.classId === wholeALmsId && w.classSessionId === wholeASlot14 && !isLmsStudentWorkDeleted(w)).length,
        0
      );

      // 3B-FUTURE: classDoc has 21 students + SQLite has genuine 22nd student -> verified by `pagination.total = 22`
      // (`merged.length === 22 === total`) -> merges & deletes all 22/22!
      const wholeBCode = "VT-C4K-W22B";
      const wholeBLmsId = "69c40000000000000000220b";
      includePaginationTotalClassIds.add(wholeBLmsId);
      seedMockClass({
        lmsClassId: wholeBLmsId,
        classCode: wholeBCode,
        students: wholeStudents22.slice(0, 21),
        attendanceStudents: wholeStudents22.slice(0, 21),
      });
      const wholeBSlot14 = slotIdOf(wholeBLmsId, 14);
      for (const s of wholeStudents22) {
        studentRepo.upsert({ classId: wholeBCode, studentId: s.id, fullName: s.fullName, isActive: 1 });
        studentWorksDb.push(makeMockWork({ classId: wholeBLmsId, sessionNumber: 14, studentId: s.id, title: `W22B ${s.fullName}` }));
      }
      deleteWorkCalls = 0;
      const w3b = await clearSessionSpckViaApi({
        classId: wholeBCode,
        sessionNumber: 14,
        lmsClassIdOverride: wholeBLmsId,
        graphqlEndpoint: gqlUrl,
      });
      assert.strictEqual(w3b.deletedCount, 22, `3B-FUTURE: pagination.total=22 xác nhận đủ 22/22 khi hợp nhất HS #22 từ SQLite, thực tế=${w3b.deletedCount}`);
      assert.strictEqual(
        studentWorksDb.filter((w) => w.classId === wholeBLmsId && w.classSessionId === wholeBSlot14 && !isLmsStudentWorkDeleted(w)).length,
        0
      );

      // 3E-FUTURE: Unmapped locally verified lmsWorkId hidden past item #20 under numberOfStudents=21 -> MUST fail-closed!
      const wholeECode = "VT-C4K-W22E";
      const wholeELmsId = "69c40000000000000000220e";
      seedMockClass({
        lmsClassId: wholeELmsId,
        classCode: wholeECode,
        students: wholeStudents22.slice(0, 21),
        attendanceStudents: wholeStudents22.slice(0, 21),
        numberOfStudents: 21,
      });
      for (const s of wholeStudents22.slice(0, 21)) {
        studentRepo.upsert({ classId: wholeECode, studentId: s.id, fullName: s.fullName, isActive: 1 });
        studentWorksDb.push(makeMockWork({ classId: wholeELmsId, sessionNumber: 14, studentId: s.id, title: `W22E ${s.fullName}` }));
      }
      const hiddenWork22 = makeMockWork({
        id: "6b220e000000000000000022",
        classId: wholeELmsId,
        sessionNumber: 14,
        studentId: wholeStudents22[21].id,
        title: "Hidden #22 past cap",
      });
      studentWorksDb.push(hiddenWork22);
      seedVerifiedHistoryInSqlite({
        classId: wholeECode,
        studentId: "LOCAL_SLUG_STU_22",
        sessionNumber: 14,
        lmsWorkId: hiddenWork22.id,
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });
      deleteWorkCalls = 0;
      await assert.rejects(
        () =>
          clearSessionSpckViaApi({
            classId: wholeECode,
            sessionNumber: 14,
            lmsClassIdOverride: wholeELmsId,
            graphqlEndpoint: gqlUrl,
          }),
        /mã bài SPCK đã từng xác minh|thiếu học viên/i,
        "3E-FUTURE: mã lmsWorkId đã xác minh bị ẩn sau trần 20 phải fail-closed!"
      );
      assert.strictEqual(deleteWorkCalls, 0);
      assert.strictEqual(
        spckSessionRepo.findOne(wholeECode, "LOCAL_SLUG_STU_22", 14)?.lastVerifiedLmsWorkId,
        hiddenWork22.id
      );

      // 3I-FUTURE (pagination.total mismatch & verified 22/22 success)
      {
        const totFailCode = "VT-C4K-TOTFAIL";
        const totFailLmsId = "69c400000000000000002212";
        includePaginationTotalClassIds.add(totFailLmsId);
        seedMockClass({
          lmsClassId: totFailLmsId,
          classCode: totFailCode,
          students: wholeStudents22.slice(0, 20),
          attendanceStudents: wholeStudents22.slice(0, 20),
        });
        for (let i = 1; i <= 2; i++) {
          studentRepo.upsert({ classId: totFailCode, studentId: `aaaaaaaaaaaaaaaaaaaaaaa${i}`, fullName: `Old ${i}`, isActive: 0 });
        }
        for (const s of wholeStudents22) {
          studentWorksDb.push(
            makeMockWork({ classId: totFailLmsId, sessionNumber: 14, studentId: s.id, title: `TOTFAIL ${s.fullName}` })
          );
        }
        deleteWorkCalls = 0;
        await assert.rejects(
          () =>
            clearSessionSpckViaApi({
              classId: totFailCode,
              sessionNumber: 14,
              lmsClassIdOverride: totFailLmsId,
              graphqlEndpoint: gqlUrl,
            }),
          /20\/22|không khớp tổng số bản ghi độc lập/i,
          "3I-1: khi pagination.total=22 nhưng fan-out chỉ thu được 20 bản ghi (dù SQLite có 2 ID cũ), phải fail-closed!"
        );
        assert.strictEqual(deleteWorkCalls, 0);
        assert.strictEqual(
          studentWorksDb.filter((w) => w.classId === totFailLmsId && !isLmsStudentWorkDeleted(w)).length,
          22
        );

        const totOkCode = "VT-C4K-TOTOK";
        const totOkLmsId = "69c400000000000000002213";
        includePaginationTotalClassIds.add(totOkLmsId);
        seedMockClass({
          lmsClassId: totOkLmsId,
          classCode: totOkCode,
          students: wholeStudents22,
        });
        for (const s of wholeStudents22) {
          studentWorksDb.push(
            makeMockWork({ classId: totOkLmsId, sessionNumber: 14, studentId: s.id, title: `TOTOK ${s.fullName}` })
          );
        }
        deleteWorkCalls = 0;
        const totOkRes = await clearSessionSpckViaApi({
          classId: totOkCode,
          sessionNumber: 14,
          lmsClassIdOverride: totOkLmsId,
          graphqlEndpoint: gqlUrl,
        });
        assert.strictEqual(totOkRes.deletedCount, 22, "3I-2: pagination.total=22 khớp merged.length=22 phải xóa đủ 22/22!");
        assert.strictEqual(deleteWorkCalls, 22);
      }

      // 3J-FUTURE (A2 exact Audit v3.9.24 PADHEX + local active padding + remote inactiveInClass=false defense):
      // Even when LMS supplies `numberOfStudents=22`, NEITHER valid hex24 inactive (`isActive=0`) SQLite IDs,
      // NOR valid hex24 active (`isActive=1`) local SQLite IDs, NOR `activeInClass: false` remote students,
      // NOR `LOCAL_SLUG_*` IDs may EVER pad `authoritativeRemoteCount` from 20 to 22!
      {
        // (1) Exact Audit v3.9.24 PADHEX repro: 20 remote, numberOfStudents=22, 2 former hex24 SQLite students (isActive=0)
        const padHexCode = "VT-C4K-PADHEX";
        const padHexLmsId = "69c400000000000000002999";
        seedMockClass({
          lmsClassId: padHexLmsId,
          classCode: padHexCode,
          students: wholeStudents22.slice(0, 20),
          attendanceStudents: wholeStudents22.slice(0, 20),
          numberOfStudents: 22,
        });
        for (let i = 1; i <= 2; i++) {
          studentRepo.upsert({
            classId: padHexCode,
            studentId: `aaaaaaaaaaaaaaaaaaaaaaa${i}`,
            fullName: `Old ${i}`,
            isActive: 0,
          });
        }
        for (const s of wholeStudents22) {
          studentWorksDb.push(makeMockWork({ classId: padHexLmsId, sessionNumber: 14, studentId: s.id, title: `PADHEX ${s.fullName}` }));
        }
        deleteWorkCalls = 0;
        await assert.rejects(
          () =>
            clearSessionSpckViaApi({
              classId: padHexCode,
              sessionNumber: 14,
              lmsClassIdOverride: padHexLmsId,
              graphqlEndpoint: gqlUrl,
            }),
          /ít hơn sĩ số lớp trên LMS \(22\)/i,
          "3J-1 (PADHEX isActive=0): 2 ID hex24 cũ trong SQLite tuyệt đối không được độn quân số lên 22!"
        );
        assert.strictEqual(deleteWorkCalls, 0, "3J-1 (PADHEX): 0 DeleteStudentWork!");
        assert.strictEqual(
          studentWorksDb.filter((w) => w.classId === padHexLmsId && !isLmsStudentWorkDeleted(w)).length,
          22
        );

        // Direct unit test on `fetchStudentWorksScoped` confirming the same anti-padding guard!
        await assert.rejects(
          () =>
            fetchStudentWorksScoped({
              lmsClassId: padHexLmsId,
              slotId: slotIdOf(padHexLmsId, 14),
              targetSessionNumber: 14,
              fallbackClassStudentIds: [
                ...wholeStudents22.slice(0, 20).map((s) => s.id),
                "aaaaaaaaaaaaaaaaaaaaaaa1",
                "aaaaaaaaaaaaaaaaaaaaaaa2",
              ],
              requireTrustedRosterOnCap: true,
              hasRemoteRoster: true,
              remoteRosterIds: wholeStudents22.slice(0, 20).map((s) => s.id),
              activeRemoteRosterIds: wholeStudents22.slice(0, 20).map((s) => s.id),
              expectedMinStudentCount: 22,
              graphqlEndpoint: gqlUrl,
            }),
          /ít hơn sĩ số lớp trên LMS \(22\)/i,
          "3J-1b (direct fetchStudentWorksScoped): không được cộng local hex24 ID vào expectedMinStudentCount!"
        );

        // (2) 20 active remote + 2 active (`isActive=1`) local SQLite hex24 IDs + numberOfStudents=22 -> STILL fail-closed!
        const padActCode = "VT-C4K-PADACT";
        const padActLmsId = "69c400000000000000002998";
        seedMockClass({
          lmsClassId: padActLmsId,
          classCode: padActCode,
          students: wholeStudents22.slice(0, 20),
          attendanceStudents: wholeStudents22.slice(0, 20),
          numberOfStudents: 22,
        });
        for (let i = 1; i <= 2; i++) {
          studentRepo.upsert({
            classId: padActCode,
            studentId: `bbbbbbbbbbbbbbbbbbbbbbb${i}`,
            fullName: `LocalExtra ${i}`,
            isActive: 1,
          });
        }
        for (const s of wholeStudents22) {
          studentWorksDb.push(makeMockWork({ classId: padActLmsId, sessionNumber: 14, studentId: s.id, title: `PADACT ${s.fullName}` }));
        }
        deleteWorkCalls = 0;
        await assert.rejects(
          () =>
            clearSessionSpckViaApi({
              classId: padActCode,
              sessionNumber: 14,
              lmsClassIdOverride: padActLmsId,
              graphqlEndpoint: gqlUrl,
            }),
          /ít hơn sĩ số lớp trên LMS \(22\)/i,
          "3J-2 (PADACT isActive=1): ID cục bộ SQLite (dù isActive=1) không được độn quân số lên 22!"
        );
        assert.strictEqual(deleteWorkCalls, 0);

        // (3) 20 activeInClass=true + 2 activeInClass=false remote students + numberOfStudents=22 -> STILL fail-closed!
        const padRemInactCode = "VT-C4K-REMINACT";
        const padRemInactLmsId = "69c400000000000000002997";
        seedMockClass({
          lmsClassId: padRemInactLmsId,
          classCode: padRemInactCode,
          students: [
            ...wholeStudents22.slice(0, 20).map((s) => ({ ...s, activeInClass: true })),
            { id: "ccccccccccccccccccccccc1", fullName: "Remote Inactive 1", activeInClass: false },
            { id: "ccccccccccccccccccccccc2", fullName: "Remote Inactive 2", activeInClass: false },
          ],
          attendanceStudents: wholeStudents22.slice(0, 20),
          numberOfStudents: 22,
        });
        for (const s of wholeStudents22) {
          studentWorksDb.push(makeMockWork({ classId: padRemInactLmsId, sessionNumber: 14, studentId: s.id, title: `REMINACT ${s.fullName}` }));
        }
        deleteWorkCalls = 0;
        await assert.rejects(
          () =>
            clearSessionSpckViaApi({
              classId: padRemInactCode,
              sessionNumber: 14,
              lmsClassIdOverride: padRemInactLmsId,
              graphqlEndpoint: gqlUrl,
            }),
          /ít hơn sĩ số lớp trên LMS \(22\)/i,
          "3J-3 (activeInClass=false): học viên đã nghỉ trên LMS không được độn quân số lên 22!"
        );
        assert.strictEqual(deleteWorkCalls, 0);
      }
    } finally {
      allowSyntheticFutureSchemaFields = false;
    }
    console.log("  -> PASS [V3923-P1.1-WHOLE].");

    // =========================================================================
    // [V3923-P1.2-RACE] CAS drift DURING awaited `fetchStudentWorksScoped`
    // =========================================================================
    console.log("\n[V3923-P1.2-RACE] Kiểm tra chống gửi bản cũ khi sửa/duyệt lại ĐÚNG LÚC đang await fetchStudentWorksScoped...");

    const raceClassCode = "VT-C4K-RACE";
    const raceLmsId = "69c400000000000000009a01";
    const raceStuId = "6b9a01000000000000000001";
    seedMockClass({
      lmsClassId: raceLmsId,
      classCode: raceClassCode,
      students: [{ id: raceStuId, fullName: "Lê Minh Quân" }],
    });
    studentRepo.upsert({ classId: raceClassCode, studentId: raceStuId, fullName: "Lê Minh Quân", isActive: 1 });

    // 4A: Update path — existing work on LMS; mutate & re-approve V2 DURING FindAllStudentWorks!
    clearWorksForClass(raceLmsId);
    const existingRaceWork = makeMockWork({
      id: "6b9a0100000000000000e001",
      classId: raceLmsId,
      sessionNumber: 14,
      studentId: raceStuId,
      title: "Bản LMS Ban Đầu (Buổi 14)",
      comment: "Nhận xét ban đầu trên LMS",
    });
    studentWorksDb.push(existingRaceWork);

    prepareAndApproveSpck({
      classId: raceClassCode,
      studentId: raceStuId,
      sessionNumber: 14,
      title: "Phiên Bản V1 Cũ (Buổi 14)",
      comment: "- **Điểm mạnh:** V1.\n- **Điểm cần cải thiện:** V1.\n- **Lời khuyên:** V1.",
      folderPath: p11Dir,
      thumbPath: p11Thumb,
      shotPath: p11Shot,
      attachPath: p11Attach,
    });

    let hookTriggered4a = false;
    let v2ApprovedHash = "";
    let v2DraftVersion = 0;
    onFindAllWorksHook = async () => {
      if (hookTriggered4a) return;
      hookTriggered4a = true;
      const v2 = prepareAndApproveSpck({
        classId: raceClassCode,
        studentId: raceStuId,
        sessionNumber: 14,
        title: "Phiên Bản V2 Mới Hơn (Buổi 14)",
        comment: "- **Điểm mạnh:** V2 mới nhất.\n- **Điểm cần cải thiện:** V2.\n- **Lời khuyên:** V2.",
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });
      v2ApprovedHash = v2.approvedContentHash;
      v2DraftVersion = v2.draftVersion;
    };

    createWorkCalls = 0;
    updateWorkCalls = 0;
    deleteWorkCalls = 0;
    const race4a = await upsertClassSpckViaApi({
      classId: raceClassCode,
      sessionNumber: 14,
      studentIds: [raceStuId],
      lmsClassIdOverride: raceLmsId,
      graphqlEndpoint: gqlUrl,
      uploadEndpoint: uploadUrl,
    });
    onFindAllWorksHook = null;

    assert.strictEqual(hookTriggered4a, true, "4A: hook phải chạy trong lúc await fetchStudentWorksScoped");
    assert.strictEqual(updateWorkCalls, 0, "4A (Update path): TUYỆT ĐỐI 0 lệnh UpdateStudentWork!");
    assert.strictEqual(createWorkCalls, 0, "4A (Update path): TUYỆT ĐỐI 0 lệnh CreateStudentWork!");
    assert.strictEqual(deleteWorkCalls, 0, "4A (Update path): TUYỆT ĐỐI 0 lệnh DeleteStudentWork!");
    assert.strictEqual(race4a.verifiedCount, 0);
    assert.strictEqual(race4a.failedCount, 1);
    assert.match(String(race4a.results[0]?.errorMessage || ""), /Integrity Guard/i);
    assert.strictEqual(existingRaceWork.latestData.title, "Bản LMS Ban Đầu (Buổi 14)", "4A: LMS không được bị ghi bản V1 cũ!");
    const rowAfter4a = spckSessionRepo.findOne(raceClassCode, raceStuId, 14)!;
    assert.strictEqual(rowAfter4a.draftStatus, "APPROVED", "4A: bản V2 APPROVED mới hơn trong SQLite phải còn nguyên!");
    assert.strictEqual(rowAfter4a.approvedContentHash, v2ApprovedHash);
    assert.strictEqual(rowAfter4a.draftVersion, v2DraftVersion);

    // 4B: Create path — 0 works on LMS; demote draft to WAITING_APPROVAL DURING FindAllStudentWorks!
    clearWorksForClass(raceLmsId);
    prepareAndApproveSpck({
      classId: raceClassCode,
      studentId: raceStuId,
      sessionNumber: 14,
      title: "Tạo Mới V1 (Buổi 14)",
      comment: "- **Điểm mạnh:** Create V1.\n- **Điểm cần cải thiện:** V1.\n- **Lời khuyên:** V1.",
      folderPath: p11Dir,
      thumbPath: p11Thumb,
      shotPath: p11Shot,
      attachPath: p11Attach,
    });

    let hookTriggered4b = false;
    onFindAllWorksHook = async () => {
      if (hookTriggered4b) return;
      hookTriggered4b = true;
      spckSessionRepo.saveSessionDraft({
        classId: raceClassCode,
        studentId: raceStuId,
        sessionNumber: 14,
        projectTitle: "Đang Sửa Lại Chưa Duyệt (Buổi 14)",
        teacherComment: "Giáo viên đang sửa dở...",
        draftStatus: "WAITING_APPROVAL",
      });
    };

    createWorkCalls = 0;
    updateWorkCalls = 0;
    deleteWorkCalls = 0;
    const race4b = await upsertClassSpckViaApi({
      classId: raceClassCode,
      sessionNumber: 14,
      studentIds: [raceStuId],
      lmsClassIdOverride: raceLmsId,
      graphqlEndpoint: gqlUrl,
      uploadEndpoint: uploadUrl,
    });
    onFindAllWorksHook = null;

    assert.strictEqual(hookTriggered4b, true);
    assert.strictEqual(createWorkCalls, 0, "4B (Create path): TUYỆT ĐỐI 0 lệnh CreateStudentWork!");
    assert.strictEqual(updateWorkCalls, 0);
    assert.strictEqual(deleteWorkCalls, 0);
    assert.strictEqual(race4b.verifiedCount, 0);
    assert.strictEqual(race4b.failedCount, 1);
    assert.match(String(race4b.results[0]?.errorMessage || ""), /Integrity Guard/i);
    const rowAfter4b = spckSessionRepo.findOne(raceClassCode, raceStuId, 14)!;
    assert.strictEqual(rowAfter4b.draftStatus, "WAITING_APPROVAL", "4B: bản nháp WAITING_APPROVAL mới sửa phải còn nguyên!");
    assert.strictEqual(rowAfter4b.teacherComment, "Giáo viên đang sửa dở...");

    // 4C: Same-content re-approve (draftVersion bump only!) DURING FindAllStudentWorks -> STILL 0 mutations!
    clearWorksForClass(raceLmsId);
    const dupWork1 = makeMockWork({ id: "6b9a0100000000000000d001", classId: raceLmsId, sessionNumber: 14, studentId: raceStuId, title: "Dup 1", displayOrder: 0 });
    const dupWork2 = makeMockWork({ id: "6b9a0100000000000000d002", classId: raceLmsId, sessionNumber: 14, studentId: raceStuId, title: "Dup 2", displayOrder: 1 });
    studentWorksDb.push(dupWork1, dupWork2);
    const sameTitle = "Cùng Nội Dung (Buổi 14)";
    const sameComment = "- **Điểm mạnh:** Giữ nguyên.\n- **Điểm cần cải thiện:** Giữ nguyên.\n- **Lời khuyên:** Giữ nguyên.";
    prepareAndApproveSpck({
      classId: raceClassCode,
      studentId: raceStuId,
      sessionNumber: 14,
      title: sameTitle,
      comment: sameComment,
      folderPath: p11Dir,
      thumbPath: p11Thumb,
      shotPath: p11Shot,
      attachPath: p11Attach,
    });
    let hookTriggered4c = false;
    onFindAllWorksHook = async () => {
      if (hookTriggered4c) return;
      hookTriggered4c = true;
      prepareAndApproveSpck({
        classId: raceClassCode,
        studentId: raceStuId,
        sessionNumber: 14,
        title: sameTitle,
        comment: sameComment,
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });
    };
    createWorkCalls = 0;
    updateWorkCalls = 0;
    deleteWorkCalls = 0;
    const race4c = await upsertClassSpckViaApi({
      classId: raceClassCode,
      sessionNumber: 14,
      studentIds: [raceStuId],
      lmsClassIdOverride: raceLmsId,
      graphqlEndpoint: gqlUrl,
      uploadEndpoint: uploadUrl,
    });
    onFindAllWorksHook = null;
    assert.strictEqual(hookTriggered4c, true);
    assert.strictEqual(createWorkCalls, 0);
    assert.strictEqual(updateWorkCalls, 0, "4C: bump draftVersion cùng nội dung phải 0 UpdateStudentWork!");
    assert.strictEqual(deleteWorkCalls, 0, "4C: bump draftVersion cùng nội dung phải 0 DeleteStudentWork!");
    assert.strictEqual(race4c.verifiedCount, 0);
    assert.strictEqual(spckSessionRepo.findOne(raceClassCode, raceStuId, 14)!.draftStatus, "APPROVED");

    // 4D (Round 1 P1-A): Early P1.2 race DURING fetchClassWriteContext — teacher edits & re-approves v3 BEFORE student loop starts!
    // MUST abort with 0 LMS mutations AND MUST NOT demote newer v3 APPROVED back to WAITING_APPROVAL!
    clearWorksForClass(raceLmsId);
    prepareAndApproveSpck({
      classId: raceClassCode,
      studentId: raceStuId,
      sessionNumber: 14,
      title: "Bản Cũ Trước Context (Buổi 14)",
      comment: "- **Điểm mạnh:** V1 early.\n- **Điểm cần cải thiện:** V1.\n- **Lời khuyên:** V1.",
      folderPath: p11Dir,
      thumbPath: p11Thumb,
      shotPath: p11Shot,
      attachPath: p11Attach,
    });
    let hookTriggered4d = false;
    let v3ApprovedHash = "";
    let v3DraftVersion = 0;
    onGetClassWriteContextHook = async () => {
      if (hookTriggered4d) return;
      hookTriggered4d = true;
      const v3 = prepareAndApproveSpck({
        classId: raceClassCode,
        studentId: raceStuId,
        sessionNumber: 14,
        title: "Bản Mới V3 Duyệt Lại (Buổi 14)",
        comment: "- **Điểm mạnh:** V3 mới nhất.\n- **Điểm cần cải thiện:** V3.\n- **Lời khuyên:** V3.",
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });
      v3ApprovedHash = v3.approvedContentHash;
      v3DraftVersion = v3.draftVersion;
    };
    createWorkCalls = 0;
    updateWorkCalls = 0;
    deleteWorkCalls = 0;
    const race4d = await upsertClassSpckViaApi({
      classId: raceClassCode,
      sessionNumber: 14,
      studentIds: [raceStuId],
      lmsClassIdOverride: raceLmsId,
      graphqlEndpoint: gqlUrl,
      uploadEndpoint: uploadUrl,
    });
    onGetClassWriteContextHook = null;
    assert.strictEqual(hookTriggered4d, true, "4D: hook phải chạy trong lúc await fetchClassWriteContext");
    assert.strictEqual(createWorkCalls, 0, "4D: 0 CreateStudentWork!");
    assert.strictEqual(updateWorkCalls, 0, "4D: 0 UpdateStudentWork!");
    assert.strictEqual(deleteWorkCalls, 0, "4D: 0 DeleteStudentWork!");
    assert.strictEqual(race4d.verifiedCount, 0);
    assert.strictEqual(race4d.failedCount, 1);
    assert.strictEqual(race4d.demotedCount, 0, "4D: tuyệt đối không demote bản v3 mới hơn!");
    const sessAfter4d = spckSessionRepo.findOne(raceClassCode, raceStuId, 14)!;
    const uploadAfter4d = spckUploadRepo.findOne(raceClassCode, raceStuId)!;
    assert.strictEqual(sessAfter4d.draftStatus, "APPROVED", "4D: spck_session_submissions phải giữ nguyên APPROVED v3!");
    assert.strictEqual(sessAfter4d.approvedContentHash, v3ApprovedHash, "4D: approvedContentHash v3 phải còn nguyên!");
    assert.strictEqual(sessAfter4d.draftVersion, v3DraftVersion);
    assert.strictEqual(uploadAfter4d.status, "APPROVED", "4D: spck_uploads phải giữ nguyên APPROVED v3!");
    assert.ok(Boolean(uploadAfter4d.contentHash), "4D: spck_uploads.contentHash không được bị xóa rỗng!");

    // 4E (A4 - PROBE late): Re-approve "Version Two" INSIDE `lmsHttpClient.getValidTokenRecord(...)`
    // (AFTER post-fetch CAS check, BEFORE HTTP UpdateStudentWork leaves the process on default lmsHttpClient.gql path!)
    // MUST abort synchronously via `beforeDispatch` with 0 HTTP writes dispatched and preserve "Version Two"!
    {
      clearWorksForClass(raceLmsId);
      delete process.env.MINDX_LMS_API_URL;
      setLmsHttpTransportForTest(async ({ method, headers, body, timeoutMs }) =>
        forwardHttpToLocalServer({ port: addr.port, pathName: "/graphql", method, headers, body, timeoutMs })
      );
      const originalWork = makeMockWork({
        id: "6b9a0100000000000000f001",
        classId: raceLmsId,
        sessionNumber: 14,
        studentId: raceStuId,
        title: "Original (Buổi 14)",
      });
      studentWorksDb.push(originalWork);
      const approveLabel = (label: string) =>
        prepareAndApproveSpck({
          classId: raceClassCode,
          studentId: raceStuId,
          sessionNumber: 14,
          title: `${label} (Buổi 14)`,
          comment: `Nhận xét SPCK của bản ${label}`,
          folderPath: p11Dir,
          thumbPath: p11Thumb,
          shotPath: p11Shot,
          attachPath: p11Attach,
        });
      approveLabel("Version One");

      const origGetValidToken = lmsHttpClient.getValidTokenRecord;
      let pendingLateRace = false;
      let lateChanged = false;
      let writesBefore = -1;
      createWorkCalls = 0;
      updateWorkCalls = 0;
      deleteWorkCalls = 0;
      onFindAllWorksHook = () => {
        if (!lateChanged) pendingLateRace = true;
      };
      (lmsHttpClient as any).getValidTokenRecord = async function (...args: any[]) {
        if (pendingLateRace && !lateChanged) {
          pendingLateRace = false;
          await new Promise((r) => setTimeout(r, 5));
          writesBefore = updateWorkCalls;
          approveLabel("Version Two");
          lateChanged = true;
        }
        return origGetValidToken.apply(this, args as any);
      };
      try {
        const lateRes = await upsertClassSpckViaApi({
          classId: raceClassCode,
          sessionNumber: 14,
          studentIds: [raceStuId],
          lmsClassIdOverride: raceLmsId,
          uploadEndpoint: uploadUrl,
        });
        const dbAfterLate = spckSessionRepo.findOne(raceClassCode, raceStuId, 14)!;
        assert.strictEqual(lateChanged, true, "4E (A4): hook getValidTokenRecord phải kích hoạt!");
        assert.strictEqual(writesBefore, 0);
        assert.strictEqual(updateWorkCalls, 0, "4E (A4): TUYỆT ĐỐI 0 lệnh HTTP UpdateStudentWork được phát ra!");
        assert.strictEqual(createWorkCalls, 0, "4E (A4): 0 CreateStudentWork!");
        assert.strictEqual(deleteWorkCalls, 0, "4E (A4): 0 DeleteStudentWork!");
        assert.strictEqual(
          studentWorksDb.find((w) => w.id === originalWork.id)?.latestData.title,
          "Original (Buổi 14)",
          "4E (A4): LMS không được nhận Version One cũ!"
        );
        assert.strictEqual(dbAfterLate.draftStatus, "APPROVED");
        assert.strictEqual(dbAfterLate.projectTitle, "Version Two (Buổi 14)");
        assert.strictEqual(lateRes.verifiedCount, 0);
        assert.strictEqual(lateRes.failedCount, 1);
      } finally {
        setLmsHttpTransportForTest(null);
        process.env.MINDX_LMS_API_URL = gqlUrl;
        lmsHttpClient.getValidTokenRecord = origGetValidToken;
        onFindAllWorksHook = null;
      }
    }
    console.log("  -> PASS [V3923-P1.2-RACE].");

    // =========================================================================
    // [V3923-P1.3-BROWSER] All 5 Playwright browser-fallback `clearSessionSpck` scenarios + 20-cap leaf
    // =========================================================================
    console.log("\n[V3923-P1.3-BROWSER] Kiểm tra đủ 5 kịch bản xóa dự phòng Playwright + leaf 20-cap...");

    const prevApiWriteEnv = process.env.MINDX_LMS_API_WRITE;
    process.env.MINDX_LMS_API_WRITE = "false";

    function createFakeBrowserClearPage(fakeFetchImpl: (url: any, init: any) => Promise<Response>) {
      const dummyLoc = (): any => {
        const loc: any = {
          first: () => loc,
          nth: () => loc,
          locator: () => loc,
          waitFor: async () => {},
          evaluate: async () => true,
          evaluateAll: async () => false,
          isVisible: async () => false,
          scrollIntoViewIfNeeded: async () => {},
          click: async () => {},
          count: async () => 0,
        };
        return loc;
      };
      return {
        on: () => {},
        off: () => {},
        url: () => "https://lms.mindx.edu.vn/admin/classes",
        waitForTimeout: async () => {},
        keyboard: { press: async () => {} },
        reload: async () => {},
        locator: () => dummyLoc(),
        evaluate: async (fn: any, arg?: any) => {
          if (typeof fn === "string") return;
          return vm.runInNewContext(`(${fn.toString()})(arg)`, {
            arg,
            __name: (f: any) => f,
            fetch: fakeFetchImpl,
            console,
            URL,
            URLSearchParams,
            setTimeout,
            clearTimeout,
          });
        },
      } as any;
    }

    const p13StuId = "6b1300000000000000000001";
    const liveSlot14Hex = "6a1300000000000000000014";
    const staleSlot14Hex = "6a1300000000000000000099";
    const conflictSlot14Hex = "6a1300000000000000000088";

    function buildP13MockFetch(opts: {
      classCode: string;
      lmsClassId: string;
      works: any[];
      liveSlots?: Array<{ _id: string; index?: number }> | null;
      remoteStudents?: Array<{ id: string; activeInClass?: boolean }>;
      numberOfStudents?: number;
      includePaginationTotal?: boolean;
      /**
       * Field-aware honesty: real MindX LMS rejects `numberOfStudents` and `pagination { total }`.
       * When `false` (default), ONLY emits those fields if explicitly requested by the GraphQL query string.
       * Set `true` ONLY in explicitly labeled synthetic future-schema test cases (`5.12A..D`).
       */
      syntheticFutureSchema?: boolean;
      networkFailOnWorks?: boolean;
      deletedIdsOut: string[];
    }) {
      return async (_url: any, init: any) => {
        const parsed = JSON.parse(String(init?.body || "{}"));
        const query = String(parsed.query || "");
        const variables = parsed.variables || {};

        if (query.includes("FindClass")) {
          return new Response(
            JSON.stringify({ data: { classes: { data: [{ id: opts.lmsClassId, name: opts.classCode }] } } }),
            { status: 200 }
          );
        }
        if (query.includes("GetClassSlots")) {
          if (opts.liveSlots === null) {
            return new Response(JSON.stringify({ data: {} }), { status: 200 });
          }
          const slotsPayload =
            opts.liveSlots ||
            Array.from({ length: 14 }, (_, i) => ({
              _id: i === 13 ? liveSlot14Hex : makeHexId("6a13000000000000000000", i + 1),
              index: i,
            }));
          if (query.includes("classesById")) {
            return new Response(JSON.stringify({ data: { classesById: { slots: slotsPayload } } }), { status: 200 });
          }
          return new Response(JSON.stringify({ data: { class: { slots: slotsPayload } } }), { status: 200 });
        }
        if (query.includes("GetClassStudents")) {
          const stus = (opts.remoteStudents || [{ id: p13StuId }]).map((s) => ({
            activeInClass: s.activeInClass !== undefined ? s.activeInClass : true,
            student: { id: s.id },
          }));
          const includeNumStu =
            typeof opts.numberOfStudents === "number" &&
            (opts.syntheticFutureSchema === true || /\bnumberOfStudents\b/.test(query));
          const clsObj: Record<string, any> = {
            students: stus,
            slots: [],
            ...(includeNumStu ? { numberOfStudents: opts.numberOfStudents } : {}),
          };
          if (query.includes("classesById")) {
            return new Response(JSON.stringify({ data: { classesById: clsObj } }), { status: 200 });
          }
          return new Response(JSON.stringify({ data: { class: clsObj } }), { status: 200 });
        }
        if (query.includes("FindWorks") || query.includes("VerifyWorks")) {
          if (opts.networkFailOnWorks) {
            throw new Error("Simulated ECONNRESET reading FindWorks");
          }
          const matched = opts.works.filter((w) => {
            if (variables.classId && w.classId !== variables.classId) return false;
            if (variables.classSessionId && w.classSessionId !== variables.classSessionId) return false;
            if (variables.studentId && w.studentId !== variables.studentId) return false;
            return true;
          });
          const conn: Record<string, any> = { data: matched.slice(0, MINDX_HARD_CAP) };
          if (
            /\bpagination\b/.test(query) ||
            (opts.syntheticFutureSchema === true && opts.includePaginationTotal)
          ) {
            conn.pagination = { total: matched.length };
          }
          return new Response(
            JSON.stringify({ data: { findAllStudentWorks: conn } }),
            { status: 200 }
          );
        }
        if (query.includes("DeleteWork")) {
          const targetId = String(variables?.payload?.id || "");
          opts.deletedIdsOut.push(targetId);
          for (const w of opts.works) {
            if (w.id === targetId) w.isDeleted = "true";
          }
          return new Response(
            JSON.stringify({
              data: { studentWorks: { del: { id: targetId, isDeleted: true, deletedAt: new Date().toISOString() } } },
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ data: {} }), { status: 200 });
      };
    }

    function setupP13ClassState(classCode: string, cachedLocalSlot14Id: string, verifiedWorkId: string) {
      if (cachedLocalSlot14Id) {
        classSessionRepo.upsert({
          classId: classCode,
          className: classCode,
          sessionId: cachedLocalSlot14Id,
          sessionNumber: 14,
          date: "2026-12-13",
        });
      }
      studentRepo.upsert({ classId: classCode, studentId: p13StuId, fullName: "Học Viên P13", isActive: 1 });
      seedVerifiedHistoryInSqlite({
        classId: classCode,
        studentId: p13StuId,
        sessionNumber: 14,
        lmsWorkId: verifiedWorkId,
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });
    }

    // Scenario 5.1: Matching session ID -> deletes 1, verifies 0, clears local SQLite history
    {
      const cls = "VT-C4K-P13-1";
      const lmsId = "69c400000000000000001301";
      setupP13ClassState(cls, liveSlot14Hex, "w_p13_1");
      const deleted: string[] = [];
      const works = [
        { id: "w_p13_1", classId: lmsId, studentId: p13StuId, classSessionId: liveSlot14Hex, classSessionNumber: 14, isDeleted: "false", latestData: { title: "Match" } },
      ];
      const page = createFakeBrowserClearPage(buildP13MockFetch({ classCode: cls, lmsClassId: lmsId, works, deletedIdsOut: deleted }));
      const res = await SpckUploader.clearSessionSpck({ classId: cls, sessionNumber: 14, customPage: page, forcePlaywright: true });
      assert.strictEqual(res.deletedCount, 1);
      assert.deepStrictEqual(deleted, ["w_p13_1"]);
      assert.strictEqual(spckSessionRepo.findOne(cls, p13StuId, 14)?.lastVerifiedLmsWorkId ?? null, null, "5.1: phải xóa lịch sử sau khi xác minh 0 bài");
    }

    // Scenario 5.2: Work has ONLY `classSessionNumber: 14`, missing `classSessionId: ""` -> finds & deletes 1!
    {
      const cls = "VT-C4K-P13-2";
      const lmsId = "69c400000000000000001302";
      setupP13ClassState(cls, liveSlot14Hex, "w_p13_2");
      const deleted: string[] = [];
      const works = [
        { id: "w_p13_2", classId: lmsId, studentId: p13StuId, classSessionId: "", classSessionNumber: 14, isDeleted: "false", latestData: { title: "Missing SessionId" } },
      ];
      const page = createFakeBrowserClearPage(buildP13MockFetch({ classCode: cls, lmsClassId: lmsId, works, deletedIdsOut: deleted }));
      const res = await SpckUploader.clearSessionSpck({ classId: cls, sessionNumber: 14, customPage: page, forcePlaywright: true });
      assert.strictEqual(res.deletedCount, 1, "5.2: bài thiếu classSessionId nhưng có classSessionNumber=14 phải được tìm & xóa!");
      assert.deepStrictEqual(deleted, ["w_p13_2"]);
      assert.strictEqual(spckSessionRepo.findOne(cls, p13StuId, 14)?.lastVerifiedLmsWorkId ?? null, null);
    }

    // Scenario 5.3A: Stale local sessionId vs LIVE LMS slot -> STOPS fail-closed, 0 deletes, preserves SQLite!
    {
      const cls = "VT-C4K-P13-3A";
      const lmsId = "69c40000000000000000133a";
      setupP13ClassState(cls, staleSlot14Hex, "w_p13_3a");
      const deleted: string[] = [];
      const works = [
        { id: "w_p13_3a", classId: lmsId, studentId: p13StuId, classSessionId: liveSlot14Hex, classSessionNumber: 14, isDeleted: "false", latestData: { title: "Live Slot Work" } },
      ];
      const page = createFakeBrowserClearPage(buildP13MockFetch({ classCode: cls, lmsClassId: lmsId, works, deletedIdsOut: deleted }));
      await assert.rejects(
        () => SpckUploader.clearSessionSpck({ classId: cls, sessionNumber: 14, customPage: page, forcePlaywright: true }),
        /không khớp với mã buổi mới nhất trên LMS/i,
        "5.3A: mã buổi cục bộ cũ khác LMS live slot phải dừng fail-closed!"
      );
      assert.deepStrictEqual(deleted, [], "5.3A: 0 xóa trên LMS!");
      assert.strictEqual(spckSessionRepo.findOne(cls, p13StuId, 14)?.lastVerifiedLmsWorkId, "w_p13_3a", "5.3A: bảo toàn lịch sử SQLite!");
      assert.strictEqual(parseSpckSessionResults(spckUploadRepo.findOne(cls, p13StuId)!.sessionResultsJson)["14"]?.status, "VERIFIED");
    }

    // Scenario 5.3B: Stale local sessionId when GetClassSlots returns empty `{}` (caught by unscoped FindWorks conflict!)
    {
      const cls = "VT-C4K-P13-3B";
      const lmsId = "69c40000000000000000133b";
      setupP13ClassState(cls, staleSlot14Hex, "w_p13_3b");
      const deleted: string[] = [];
      const works = [
        { id: "w_p13_3b", classId: lmsId, studentId: p13StuId, classSessionId: liveSlot14Hex, classSessionNumber: 14, isDeleted: "false", latestData: { title: "Real Session Work" } },
      ];
      const page = createFakeBrowserClearPage(buildP13MockFetch({ classCode: cls, lmsClassId: lmsId, works, liveSlots: null, deletedIdsOut: deleted }));
      await assert.rejects(
        () => SpckUploader.clearSessionSpck({ classId: cls, sessionNumber: 14, customPage: page, forcePlaywright: true }),
        /xung đột định danh buổi học/i,
        "5.3B: ngay cả khi GetClassSlots rỗng, truy vấn không lọc classSessionId phải bắt được xung đột mã buổi cũ!"
      );
      assert.deepStrictEqual(deleted, []);
      assert.strictEqual(spckSessionRepo.findOne(cls, p13StuId, 14)?.lastVerifiedLmsWorkId, "w_p13_3b");
    }

    // Scenario 5.4: Two DIFFERENT classSessionIds both claiming classSessionNumber: 14 -> STOPS fail-closed, 0 deletes, preserves both works & SQLite!
    for (const withLiveSlots of [true, false]) {
      const cls = withLiveSlots ? "VT-C4K-P13-4A" : "VT-C4K-P13-4B";
      const lmsId = withLiveSlots ? "69c40000000000000000134a" : "69c40000000000000000134b";
      setupP13ClassState(cls, withLiveSlots ? liveSlot14Hex : "", "w_p13_4_1");
      const deleted: string[] = [];
      const works = [
        { id: "w_p13_4_1", classId: lmsId, studentId: p13StuId, classSessionId: liveSlot14Hex, classSessionNumber: 14, isDeleted: "false", latestData: { title: "Slot A" } },
        { id: "w_p13_4_2", classId: lmsId, studentId: p13StuId, classSessionId: conflictSlot14Hex, classSessionNumber: 14, isDeleted: "false", latestData: { title: "Slot B" } },
      ];
      const page = createFakeBrowserClearPage(
        buildP13MockFetch({
          classCode: cls,
          lmsClassId: lmsId,
          works,
          liveSlots: withLiveSlots ? undefined : null,
          deletedIdsOut: deleted,
        })
      );
      await assert.rejects(
        () => SpckUploader.clearSessionSpck({ classId: cls, sessionNumber: 14, customPage: page, forcePlaywright: true }),
        /xung đột định danh buổi học/i,
        `5.4 (${withLiveSlots ? "with live slots" : "no live slots"}): 2 classSessionId khác nhau cùng Buổi 14 phải dừng fail-closed!`
      );
      assert.deepStrictEqual(deleted, [], "5.4: bảo toàn cả 2 bài (0 xóa)!");
      assert.strictEqual(works.filter((w) => w.isDeleted === "false").length, 2);
      assert.strictEqual(spckSessionRepo.findOne(cls, p13StuId, 14)?.lastVerifiedLmsWorkId, "w_p13_4_1");
    }

    // Scenario 5.5: Network error reading FindWorks -> STOPS fail-closed, 0 deletes, preserves SQLite!
    {
      const cls = "VT-C4K-P13-5";
      const lmsId = "69c400000000000000001305";
      setupP13ClassState(cls, liveSlot14Hex, "w_p13_5");
      const deleted: string[] = [];
      const works = [
        { id: "w_p13_5", classId: lmsId, studentId: p13StuId, classSessionId: liveSlot14Hex, classSessionNumber: 14, isDeleted: "false", latestData: { title: "Net Fail" } },
      ];
      const page = createFakeBrowserClearPage(
        buildP13MockFetch({ classCode: cls, lmsClassId: lmsId, works, networkFailOnWorks: true, deletedIdsOut: deleted })
      );
      await assert.rejects(
        () => SpckUploader.clearSessionSpck({ classId: cls, sessionNumber: 14, customPage: page, forcePlaywright: true }),
        /ECONNRESET|Lỗi truy vấn/i,
        "5.5: lỗi mạng khi đọc danh sách phải dừng fail-closed!"
      );
      assert.deepStrictEqual(deleted, []);
      assert.strictEqual(spckSessionRepo.findOne(cls, p13StuId, 14)?.lastVerifiedLmsWorkId, "w_p13_5");
    }

    // Scenario 5.6: Browser fallback with 20 soft-deleted rows ahead of active work -> STOPS fail-closed [Truncated]!
    {
      const cls = "VT-C4K-P13-6";
      const lmsId = "69c400000000000000001306";
      setupP13ClassState(cls, liveSlot14Hex, "w_p13_6_active");
      const deleted: string[] = [];
      const works: any[] = [];
      for (let i = 0; i < 20; i++) {
        works.push({
          id: `w_p13_6_del_${i}`,
          classId: lmsId,
          studentId: p13StuId,
          classSessionId: liveSlot14Hex,
          classSessionNumber: 14,
          isDeleted: "true",
          latestData: { title: `Del ${i}` },
        });
      }
      works.push({
        id: "w_p13_6_active",
        classId: lmsId,
        studentId: p13StuId,
        classSessionId: liveSlot14Hex,
        classSessionNumber: 14,
        isDeleted: "false",
        latestData: { title: "Hidden Active #21" },
      });
      const page = createFakeBrowserClearPage(buildP13MockFetch({ classCode: cls, lmsClassId: lmsId, works, deletedIdsOut: deleted }));
      await assert.rejects(
        () => SpckUploader.clearSessionSpck({ classId: cls, sessionNumber: 14, studentIds: [p13StuId], customPage: page, forcePlaywright: true }),
        /Truncated|chạm trần 20/i,
        "5.6: 20 bản xóa mềm trên nhánh dự phòng Playwright phải fail-closed [Truncated]!"
      );
      assert.deepStrictEqual(deleted, []);
      assert.strictEqual(spckSessionRepo.findOne(cls, p13StuId, 14)?.lastVerifiedLmsWorkId, "w_p13_6_active");
    }

    // Scenario 5.7 (Round 1 P1-B): 1-based 12-slot class (`index: 1..12`) clearing Session 12 MUST resolve slot #12 (index=12), NEVER delete Session 11!
    {
      const cls = "VT-C4K-P13-7";
      const lmsId = "69c400000000000000001307";
      const slot11Hex = "6a1307000000000000000011";
      const slot12Hex = "6a1307000000000000000012";
      studentRepo.upsert({ classId: cls, studentId: p13StuId, fullName: "Học Viên P13-7", isActive: 1 });
      seedVerifiedHistoryInSqlite({
        classId: cls,
        studentId: p13StuId,
        sessionNumber: 12,
        lmsWorkId: "work_s12_target",
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });
      const oneBased12Slots = Array.from({ length: 12 }, (_, i) => ({
        _id: i === 10 ? slot11Hex : i === 11 ? slot12Hex : makeHexId("6a13070000000000000000", i + 1),
        index: i + 1, // 1-based: 1..12 (NO index 0 and NO index 14!)
      }));
      const deleted: string[] = [];
      const works = [
        { id: "work_s11_no_num", classId: lmsId, studentId: p13StuId, classSessionId: slot11Hex, isDeleted: "false", latestData: { title: "S11 Innocent" } },
        { id: "work_s12_target", classId: lmsId, studentId: p13StuId, classSessionId: slot12Hex, isDeleted: "false", latestData: { title: "S12 Target" } },
      ];
      const page = createFakeBrowserClearPage(
        buildP13MockFetch({ classCode: cls, lmsClassId: lmsId, works, liveSlots: oneBased12Slots, deletedIdsOut: deleted })
      );
      const res = await SpckUploader.clearSessionSpck({ classId: cls, sessionNumber: 12, customPage: page, forcePlaywright: true });
      assert.strictEqual(res.effectiveSessionId, slot12Hex, "5.7: lớp 1-based 12 buổi phải phân giải đúng slot 12!");
      assert.deepStrictEqual(deleted, ["work_s12_target"], "5.7: chỉ được xóa work_s12_target, TUYỆT ĐỐI không xóa work_s11_no_num!");
      assert.strictEqual(works.find((w) => w.id === "work_s11_no_num")!.isDeleted, "false");
    }

    // Scenario 5.8A (Round 1 P1-C part a): Stale local providedSessionId (= slot13Id) when GetClassSlots returns `{ data: { class: null } }` and GetClassSlotsById errors -> MUST fail-closed, 0 deletes!
    {
      const cls = "VT-C4K-P13-8A";
      const lmsId = "69c40000000000000000138a";
      const slot13Hex = "6a138a000000000000000013";
      setupP13ClassState(cls, slot13Hex, "work_s14_verified_8a");
      const deleted: string[] = [];
      const works = [
        { id: "work_s13_innocent", classId: lmsId, studentId: p13StuId, classSessionId: slot13Hex, isDeleted: "false", latestData: { title: "Innocent S13" } },
      ];
      const baseFetch = buildP13MockFetch({ classCode: cls, lmsClassId: lmsId, works, deletedIdsOut: deleted });
      const customFetch = async (url: any, init: any) => {
        const parsed = JSON.parse(String(init?.body || "{}"));
        const q = String(parsed.query || "");
        if (q.includes("GetClassSlotsById")) {
          return new Response(JSON.stringify({ errors: [{ message: "Simulated classesById error" }] }), { status: 200 });
        }
        if (q.includes("GetClassSlots")) {
          return new Response(JSON.stringify({ data: { class: null } }), { status: 200 });
        }
        return await baseFetch(url, init);
      };
      const page = createFakeBrowserClearPage(customFetch);
      await assert.rejects(
        () => SpckUploader.clearSessionSpck({ classId: cls, sessionNumber: 14, customPage: page, forcePlaywright: true }),
        /Không thể đối chiếu mã buổi học trên máy/i,
        "5.8A: khi class(id)=null và classesById lỗi, không được dùng providedSessionId cũ để xóa nhầm Buổi 13!"
      );
      assert.deepStrictEqual(deleted, [], "5.8A: 0 xóa trên LMS!");
      assert.strictEqual(works[0].isDeleted, "false");
      assert.strictEqual(spckSessionRepo.findOne(cls, p13StuId, 14)?.lastVerifiedLmsWorkId, "work_s14_verified_8a");
    }

    // Scenario 5.8B (Round 1 P1-C part b): Stale local providedSessionId (= slot13Id) when live slots only contain slots 1..13 (slot 14 missing) -> MUST fail-closed, 0 deletes!
    {
      const cls = "VT-C4K-P13-8B";
      const lmsId = "69c40000000000000000138b";
      const slot13Hex = "6a138b000000000000000013";
      setupP13ClassState(cls, slot13Hex, "work_s14_verified_8b");
      const deleted: string[] = [];
      const works = [
        { id: "work_s13_innocent_8b", classId: lmsId, studentId: p13StuId, classSessionId: slot13Hex, isDeleted: "false", latestData: { title: "Innocent S13" } },
      ];
      const only13Slots = Array.from({ length: 13 }, (_, i) => ({
        _id: i === 12 ? slot13Hex : makeHexId("6a138b0000000000000000", i + 1),
        index: i,
      }));
      const page = createFakeBrowserClearPage(
        buildP13MockFetch({ classCode: cls, lmsClassId: lmsId, works, liveSlots: only13Slots, deletedIdsOut: deleted })
      );
      await assert.rejects(
        () => SpckUploader.clearSessionSpck({ classId: cls, sessionNumber: 14, customPage: page, forcePlaywright: true }),
        /Không tìm thấy mã buổi hợp lệ cho Buổi 14/i,
        "5.8B: khi LMS chỉ có buổi 1..13 (thiếu buổi 14), không được dùng providedSessionId (=slot13) để xóa nhầm Buổi 13!"
      );
      assert.deepStrictEqual(deleted, [], "5.8B: 0 xóa trên LMS!");
      assert.strictEqual(works[0].isDeleted, "false");
      assert.strictEqual(spckSessionRepo.findOne(cls, p13StuId, 14)?.lastVerifiedLmsWorkId, "work_s14_verified_8b");
    }

    // Scenario 5.9 (Round 1 P1-D): Browser fallback 20-cap when BOTH GetClassStudentsById & GetClassStudents error (local SQLite only knows 20 of 22 students) -> MUST fail-closed, 0 deletes, preserve SQLite!
    {
      const cls = "VT-C4K-P13-9";
      const lmsId = "69c400000000000000001309";
      const stus22 = Array.from({ length: 22 }, (_, i) => makeHexId("6b1309000000000000", i + 1));
      classSessionRepo.upsert({
        classId: cls,
        className: cls,
        sessionId: liveSlot14Hex,
        sessionNumber: 14,
        date: "2026-12-13",
      });
      // Seed ONLY 20 students in local SQLite (students 0..19)
      for (let i = 0; i < 20; i++) {
        studentRepo.upsert({ classId: cls, studentId: stus22[i], fullName: `HS P13-9 #${i + 1}`, isActive: 1 });
      }
      seedVerifiedHistoryInSqlite({
        classId: cls,
        studentId: stus22[0],
        sessionNumber: 14,
        lmsWorkId: "w_p13_9_0",
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });
      const deleted: string[] = [];
      const works = stus22.map((sid, idx) => ({
        id: `w_p13_9_${idx}`,
        classId: lmsId,
        studentId: sid,
        classSessionId: liveSlot14Hex,
        classSessionNumber: 14,
        isDeleted: "false",
        latestData: { title: `Work #${idx}` },
      }));
      const baseFetch = buildP13MockFetch({ classCode: cls, lmsClassId: lmsId, works, deletedIdsOut: deleted });
      const customFetch = async (url: any, init: any) => {
        const parsed = JSON.parse(String(init?.body || "{}"));
        const q = String(parsed.query || "");
        if (q.includes("GetClassStudents")) {
          return new Response(JSON.stringify({ errors: [{ message: "Simulated remote roster failure" }] }), { status: 200 });
        }
        return await baseFetch(url, init);
      };
      const page = createFakeBrowserClearPage(customFetch);
      await assert.rejects(
        () => SpckUploader.clearSessionSpck({ classId: cls, sessionNumber: 14, customPage: page, forcePlaywright: true }),
        /Truncated|không thể tải đầy đủ danh sách học viên/i,
        "5.9: khi cả 2 truy vấn danh sách học viên LMS đều lỗi ở ngưỡng 20-cap, phải fail-closed (không được chỉ xóa 20/22 rồi xóa lịch sử)!"
      );
      assert.deepStrictEqual(deleted, [], "5.9: 0 xóa trên LMS!");
      assert.strictEqual(works.filter((w) => w.isDeleted === "false").length, 22, "5.9: giữ nguyên cả 22 bài!");
      assert.strictEqual(spckSessionRepo.findOne(cls, stus22[0], 14)?.lastVerifiedLmsWorkId, "w_p13_9_0", "5.9: bảo toàn 100% lịch sử SQLite!");
    }

    // Scenario 5.10 (A3 - PROBE browser): Single student has 19 soft-deleted (S13) + `visible` (S14, liveSlot14Hex) + `hidden` (S14, classSessionId: "") = 21 total!
    // Unscoped student query truncates at 20 -> MUST fail-closed immediately (NEVER narrow to classSessionId and hide `hidden`, 0 deletes, preserve SQLite history)!
    {
      const cls = "VT-C4K-P13-21";
      const lmsId = "69c400000000000000001321";
      setupP13ClassState(cls, liveSlot14Hex, "visible");
      const deleted: string[] = [];
      const base = { classId: lmsId, studentId: p13StuId, latestData: { title: "work" } };
      const works: any[] = Array.from({ length: 19 }, (_, i) => ({
        ...base,
        id: `del_${i}`,
        classSessionId: staleSlot14Hex,
        classSessionNumber: 13,
        isDeleted: "true",
      }));
      works.push(
        { ...base, id: "visible", classSessionId: liveSlot14Hex, classSessionNumber: 14, isDeleted: "false" },
        { ...base, id: "hidden", classSessionId: "", classSessionNumber: 14, isDeleted: "false" }
      );
      const page = createFakeBrowserClearPage(buildP13MockFetch({ classCode: cls, lmsClassId: lmsId, works, deletedIdsOut: deleted }));
      await assert.rejects(
        () => SpckUploader.clearSessionSpck({ classId: cls, sessionNumber: 14, studentIds: [p13StuId], customPage: page, forcePlaywright: true }),
        /Truncated|chạm trần 20/i,
        "5.10 (A3): 19 xóa mềm S13 + visible + hidden (thiếu classSessionId) chạm trần 20 phải fail-closed ngay!"
      );
      assert.deepStrictEqual(deleted, [], "5.10 (A3): TUYỆT ĐỐI 0 lệnh xóa!");
      assert.deepStrictEqual(
        works.filter((w) => w.isDeleted === "false").map((w) => w.id),
        ["visible", "hidden"],
        "5.10 (A3): cả visible và hidden còn nguyên vẹn!"
      );
      assert.strictEqual(
        spckSessionRepo.findOne(cls, p13StuId, 14)?.lastVerifiedLmsWorkId,
        "visible",
        "5.10 (A3): bảo toàn 100% lịch sử cục bộ!"
      );
    }

    // Scenario 5.11 (P1-F1 + P1-F2 — ADV-A2-BROWSER):
    // Both W22Z (20 remote, 0 local) AND BOTH20 (20 remote, 20 local SQLite) on browser fallback
    // with 22 active works and NO authoritative pagination.total / numberOfStudents ->
    // MUST fail-closed BEFORE first DeleteWork (0 deletes, 22 active intact, SQLite verified history preserved)!
    for (const seedLocal20 of [false, true]) {
      const cls = seedLocal20 ? "VT-C4K-P13-B20" : "VT-C4K-P13-W22Z";
      const lmsId = seedLocal20 ? "69c4000000000000000013b2" : "69c4000000000000000013b1";
      const stus22 = Array.from({ length: 22 }, (_, i) => makeHexId("6b13b0000000000000", i + 1));
      classSessionRepo.upsert({
        classId: cls,
        className: cls,
        sessionId: liveSlot14Hex,
        sessionNumber: 14,
        date: "2026-12-13",
      });
      if (seedLocal20) {
        for (let i = 0; i < 20; i++) {
          studentRepo.upsert({ classId: cls, studentId: stus22[i], fullName: `HS B20 #${i + 1}`, isActive: 1 });
        }
      }
      seedVerifiedHistoryInSqlite({
        classId: cls,
        studentId: stus22[0],
        sessionNumber: 14,
        lmsWorkId: `w_b20_${seedLocal20 ? "1" : "0"}_0`,
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });
      const deleted: string[] = [];
      const works = stus22.map((sid, idx) => ({
        id: `w_b20_${seedLocal20 ? "1" : "0"}_${idx}`,
        classId: lmsId,
        studentId: sid,
        classSessionId: liveSlot14Hex,
        classSessionNumber: 14,
        isDeleted: "false",
        latestData: { title: `Work #${idx}` },
      }));
      const page = createFakeBrowserClearPage(
        buildP13MockFetch({
          classCode: cls,
          lmsClassId: lmsId,
          works,
          remoteStudents: stus22.slice(0, 20).map((id) => ({ id })),
          deletedIdsOut: deleted,
        })
      );
      await assert.rejects(
        () => SpckUploader.clearSessionSpck({ classId: cls, sessionNumber: 14, customPage: page, forcePlaywright: true }),
        /không cung cấp tổng số bản ghi độc lập|Truncated/i,
        `5.11 (${seedLocal20 ? "BOTH20" : "W22Z"} browser): thiếu total/numberOfStudents ở ngưỡng 20 phải fail-closed trước lệnh xóa đầu tiên!`
      );
      assert.deepStrictEqual(deleted, [], `5.11 (${seedLocal20 ? "BOTH20" : "W22Z"} browser): TUYỆT ĐỐI 0 DeleteWork!`);
      assert.strictEqual(works.filter((w) => w.isDeleted === "false").length, 22);
      assert.strictEqual(
        spckSessionRepo.findOne(cls, stus22[0], 14)?.lastVerifiedLmsWorkId,
        `w_b20_${seedLocal20 ? "1" : "0"}_0`,
        `5.11 (${seedLocal20 ? "BOTH20" : "W22Z"} browser): bảo toàn 100% lịch sử SQLite!`
      );
    }

    // Scenario 5.12 (P1-F1 browser fallback parity):
    // 5.12A: pagination.total = 22 mismatch with 20 remote students -> fail-closed (0 deletes, history preserved)
    // 5.12B: pagination.total = 22 with all 22 remote students -> deletes 22/22, Read-after-Write passes, clears history
    // 5.12C: locally verified lastVerifiedLmsWorkId missing from FindWorks -> fail-closed (0 deletes, history preserved)
    {
      const stus22 = Array.from({ length: 22 }, (_, i) => makeHexId("6b13c0000000000000", i + 1));

      // 5.12A: pagination.total mismatch (20/22)
      const clsA = "VT-C4K-P13-12A";
      const lmsIdA = "69c4000000000000000013ca";
      classSessionRepo.upsert({ classId: clsA, className: clsA, sessionId: liveSlot14Hex, sessionNumber: 14, date: "2026-12-13" });
      seedVerifiedHistoryInSqlite({
        classId: clsA,
        studentId: stus22[0],
        sessionNumber: 14,
        lmsWorkId: "w_12a_0",
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });
      const delA: string[] = [];
      const worksA = stus22.map((sid, idx) => ({
        id: `w_12a_${idx}`,
        classId: lmsIdA,
        studentId: sid,
        classSessionId: liveSlot14Hex,
        classSessionNumber: 14,
        isDeleted: "false",
        latestData: { title: `12A #${idx}` },
      }));
      const pageA = createFakeBrowserClearPage(
        buildP13MockFetch({
          classCode: clsA,
          lmsClassId: lmsIdA,
          works: worksA,
          remoteStudents: stus22.slice(0, 20).map((id) => ({ id })),
          includePaginationTotal: true,
          syntheticFutureSchema: true,
          deletedIdsOut: delA,
        })
      );
      await assert.rejects(
        () => SpckUploader.clearSessionSpck({ classId: clsA, sessionNumber: 14, customPage: pageA, forcePlaywright: true }),
        /20\/22|không khớp tổng số bản ghi độc lập/i,
        "5.12A (browser): pagination.total=22 nhưng chỉ gom được 20 phải fail-closed!"
      );
      assert.deepStrictEqual(delA, []);
      assert.strictEqual(worksA.filter((w) => w.isDeleted === "false").length, 22);
      assert.strictEqual(spckSessionRepo.findOne(clsA, stus22[0], 14)?.lastVerifiedLmsWorkId, "w_12a_0");

      // 5.12B: pagination.total = 22 with full 22 students -> deletes 22/22 cleanly!
      const clsB = "VT-C4K-P13-12B";
      const lmsIdB = "69c4000000000000000013cb";
      classSessionRepo.upsert({ classId: clsB, className: clsB, sessionId: liveSlot14Hex, sessionNumber: 14, date: "2026-12-13" });
      seedVerifiedHistoryInSqlite({
        classId: clsB,
        studentId: stus22[0],
        sessionNumber: 14,
        lmsWorkId: "w_12b_0",
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });
      const delB: string[] = [];
      const worksB = stus22.map((sid, idx) => ({
        id: `w_12b_${idx}`,
        classId: lmsIdB,
        studentId: sid,
        classSessionId: liveSlot14Hex,
        classSessionNumber: 14,
        isDeleted: "false",
        latestData: { title: `12B #${idx}` },
      }));
      const pageB = createFakeBrowserClearPage(
        buildP13MockFetch({
          classCode: clsB,
          lmsClassId: lmsIdB,
          works: worksB,
          remoteStudents: stus22.map((id) => ({ id })),
          includePaginationTotal: true,
          syntheticFutureSchema: true,
          deletedIdsOut: delB,
        })
      );
      const resB = await SpckUploader.clearSessionSpck({ classId: clsB, sessionNumber: 14, customPage: pageB, forcePlaywright: true });
      assert.strictEqual(resB.deletedCount, 22, "5.12B (browser): pagination.total=22 khớp 22/22 phải xóa sạch 22 bài!");
      assert.strictEqual(delB.length, 22);
      assert.strictEqual(worksB.filter((w) => w.isDeleted === "false").length, 0);
      assert.strictEqual(spckSessionRepo.findOne(clsB, stus22[0], 14)?.lastVerifiedLmsWorkId ?? null, null);

      // 5.12C: locally verified lastVerifiedLmsWorkId hidden past 20-cap under numberOfStudents=21 -> fail-closed!
      const clsC = "VT-C4K-P13-12C";
      const lmsIdC = "69c4000000000000000013cc";
      classSessionRepo.upsert({ classId: clsC, className: clsC, sessionId: liveSlot14Hex, sessionNumber: 14, date: "2026-12-13" });
      seedVerifiedHistoryInSqlite({
        classId: clsC,
        studentId: "LOCAL_SLUG_BROWSER_22",
        sessionNumber: 14,
        lmsWorkId: "w_12c_21",
        folderPath: p11Dir,
        thumbPath: p11Thumb,
        shotPath: p11Shot,
        attachPath: p11Attach,
      });
      const delC: string[] = [];
      const worksC = stus22.map((sid, idx) => ({
        id: `w_12c_${idx}`,
        classId: lmsIdC,
        studentId: sid,
        classSessionId: liveSlot14Hex,
        classSessionNumber: 14,
        isDeleted: "false",
        latestData: { title: `12C #${idx}` },
      }));
      const pageC = createFakeBrowserClearPage(
        buildP13MockFetch({
          classCode: clsC,
          lmsClassId: lmsIdC,
          works: worksC,
          remoteStudents: stus22.slice(0, 21).map((id) => ({ id })),
          numberOfStudents: 21,
          syntheticFutureSchema: true,
          deletedIdsOut: delC,
        })
      );
      await assert.rejects(
        () => SpckUploader.clearSessionSpck({ classId: clsC, sessionNumber: 14, customPage: pageC, forcePlaywright: true }),
        /mã bài SPCK đã từng xác minh/i,
        "5.12C (browser): thiếu knownVerifiedWorkId trong kết quả FindWorks phải fail-closed trước lệnh xóa!"
      );
      assert.deepStrictEqual(delC, []);
      assert.strictEqual(worksC.filter((w) => w.isDeleted === "false").length, 22);
      assert.strictEqual(spckSessionRepo.findOne(clsC, "LOCAL_SLUG_BROWSER_22", 14)?.lastVerifiedLmsWorkId, "w_12c_21");

      // 5.12D (browser A2 PADHEX anti-padding): 20 remote students + numberOfStudents=22 + 2 former hex24 SQLite IDs -> MUST fail-closed!
      const clsD = "VT-C4K-P13-12D";
      const lmsIdD = "69c4000000000000000013cd";
      classSessionRepo.upsert({ classId: clsD, className: clsD, sessionId: liveSlot14Hex, sessionNumber: 14, date: "2026-12-13" });
      studentRepo.upsert({ classId: clsD, studentId: "aaaaaaaaaaaaaaaaaaaaaaa1", fullName: "Old 1", isActive: 0 });
      studentRepo.upsert({ classId: clsD, studentId: "aaaaaaaaaaaaaaaaaaaaaaa2", fullName: "Old 2", isActive: 0 });
      const delD: string[] = [];
      const worksD = stus22.map((sid, idx) => ({
        id: `w_12d_${idx}`,
        classId: lmsIdD,
        studentId: sid,
        classSessionId: liveSlot14Hex,
        classSessionNumber: 14,
        isDeleted: "false",
        latestData: { title: `12D #${idx}` },
      }));
      const pageD = createFakeBrowserClearPage(
        buildP13MockFetch({
          classCode: clsD,
          lmsClassId: lmsIdD,
          works: worksD,
          remoteStudents: stus22.slice(0, 20).map((id) => ({ id })),
          numberOfStudents: 22,
          syntheticFutureSchema: true,
          deletedIdsOut: delD,
        })
      );
      await assert.rejects(
        () => SpckUploader.clearSessionSpck({ classId: clsD, sessionNumber: 14, customPage: pageD, forcePlaywright: true }),
        /ít hơn sĩ số lớp trên LMS \(22\)/i,
        "5.12D (browser PADHEX): 2 ID hex24 cũ trong SQLite không được độn quân số lên 22!"
      );
      assert.deepStrictEqual(delD, []);
      assert.strictEqual(worksD.filter((w) => w.isDeleted === "false").length, 22);
    }

    // Scenario 5.13 (browser A1.2 & A1.3 parity):
    // 5.13A: Verified Session 14 workId appears ONLY in Session 13 -> fail-closed (0 deletes, SQLite preserved)
    // 5.13B: Verified Session 14 workId appears on Session 14 under another student -> fail-closed (0 deletes, SQLite preserved)
    // 5.13C: Soft-deleted historical work with conflicting session info does NOT block clearing valid active work!
    {
      const cls13A = "VT-C4K-P13-13A";
      const lms13A = "69c4000000000000000013da";
      setupP13ClassState(cls13A, liveSlot14Hex, "w_wrong_sess_13");
      const del13A: string[] = [];
      const works13A = [
        { id: "w_wrong_sess_13", classId: lms13A, studentId: p13StuId, classSessionId: staleSlot14Hex, classSessionNumber: 13, isDeleted: "false", latestData: { title: "S13 Work" } },
      ];
      const page13A = createFakeBrowserClearPage(
        buildP13MockFetch({ classCode: cls13A, lmsClassId: lms13A, works: works13A, deletedIdsOut: del13A })
      );
      await assert.rejects(
        () => SpckUploader.clearSessionSpck({ classId: cls13A, sessionNumber: 14, studentIds: [p13StuId], customPage: page13A, forcePlaywright: true }),
        /xuất hiện ở buổi học khác trên LMS/i,
        "5.13A (browser A1.2): mã bài đã xác minh B14 nhưng chỉ có ở B13 phải fail-closed!"
      );
      assert.deepStrictEqual(del13A, []);
      assert.strictEqual(spckSessionRepo.findOne(cls13A, p13StuId, 14)?.lastVerifiedLmsWorkId, "w_wrong_sess_13");

      const cls13B = "VT-C4K-P13-13B";
      const lms13B = "69c4000000000000000013db";
      setupP13ClassState(cls13B, liveSlot14Hex, "w_wrong_stu_14");
      const del13B: string[] = [];
      const works13B = [
        { id: "w_wrong_stu_14", classId: lms13B, studentId: "6b1300000000000000009999", classSessionId: liveSlot14Hex, classSessionNumber: 14, isDeleted: "false", latestData: { title: "Other Student" } },
      ];
      const page13B = createFakeBrowserClearPage(
        buildP13MockFetch({ classCode: cls13B, lmsClassId: lms13B, works: works13B, deletedIdsOut: del13B })
      );
      await assert.rejects(
        () => SpckUploader.clearSessionSpck({ classId: cls13B, sessionNumber: 14, customPage: page13B, forcePlaywright: true }),
        /thuộc học viên khác/i,
        "5.13B (browser A1.2): mã bài đã xác minh nhưng thuộc học viên khác phải fail-closed!"
      );
      assert.deepStrictEqual(del13B, []);
      assert.strictEqual(spckSessionRepo.findOne(cls13B, p13StuId, 14)?.lastVerifiedLmsWorkId, "w_wrong_stu_14");

      const cls13C = "VT-C4K-P13-13C";
      const lms13C = "69c4000000000000000013dc";
      setupP13ClassState(cls13C, liveSlot14Hex, "w_active_valid_14");
      const del13C: string[] = [];
      const works13C = [
        { id: "w_deleted_conflict", classId: lms13C, studentId: p13StuId, classSessionId: liveSlot14Hex, classSessionNumber: 13, isDeleted: "true", latestData: { title: "Deleted Conflict" } },
        { id: "w_active_valid_14", classId: lms13C, studentId: p13StuId, classSessionId: liveSlot14Hex, classSessionNumber: 14, isDeleted: "false", latestData: { title: "Valid Active" } },
      ];
      const page13C = createFakeBrowserClearPage(
        buildP13MockFetch({ classCode: cls13C, lmsClassId: lms13C, works: works13C, deletedIdsOut: del13C })
      );
      const res13C = await SpckUploader.clearSessionSpck({ classId: cls13C, sessionNumber: 14, studentIds: [p13StuId], customPage: page13C, forcePlaywright: true });
      assert.strictEqual(res13C.deletedCount, 1, "5.13C (browser A1.3): bài xóa mềm lịch sử xung đột mã buổi không được chặn xóa bài active hợp lệ!");
      assert.deepStrictEqual(del13C, ["w_active_valid_14"]);

      // 5.14 (browser #02): Clearing 0 works MUST fail closed and preserve UNVERIFIED receipt!
      const cls14Pw = "VT-C4K-P13-14PW";
      const lms14Pw = "69c4000000000000000014dd";
      setupP13ClassState(cls14Pw, liveSlot14Hex, "w_unverified_pw_02");
      spckLmsReceiptRepo.recordUnverified({
        classId: cls14Pw,
        studentId: p13StuId,
        sessionNumber: 14,
        lmsWorkId: "w_unverified_pw_02",
        operation: "CREATE",
      });
      const del14Pw: string[] = [];
      const page14Pw = createFakeBrowserClearPage(
        buildP13MockFetch({ classCode: cls14Pw, lmsClassId: lms14Pw, works: [], deletedIdsOut: del14Pw })
      );
      await assert.rejects(
        () => SpckUploader.clearSessionSpck({ classId: cls14Pw, sessionNumber: 14, studentIds: [p13StuId], customPage: page14Pw, forcePlaywright: true }),
        /Unverified Write Receipt|Không tìm thấy.*mã bài SPCK|chưa có bằng chứng/i,
        "5.14 (browser #02): xóa 0 bài phải dừng fail-closed và giữ nguyên biên nhận UNVERIFIED!"
      );
      assert.strictEqual(
        spckLmsReceiptRepo.findUnverified(cls14Pw, p13StuId, 14)?.lmsWorkId,
        "w_unverified_pw_02"
      );

      // 5.15A (browser LMS-4): DeleteWork returning wrong del.id (even with isDeleted: true and post-read []) ->
      // MUST reject deletion & preserve UNVERIFIED receipt!
      const cls15Pw = "VT-C4K-P13-15PW";
      const lms15Pw = "69c4000000000000000015dd";
      setupP13ClassState(cls15Pw, liveSlot14Hex, "w_pw_lms4_real");
      spckLmsReceiptRepo.recordUnverified({
        classId: cls15Pw,
        studentId: p13StuId,
        sessionNumber: 14,
        lmsWorkId: "w_pw_lms4_real",
        operation: "CREATE",
      });
      const del15Pw: string[] = [];
      const works15Pw = [
        {
          id: "w_pw_lms4_real",
          classId: lms15Pw,
          studentId: p13StuId,
          classSessionId: liveSlot14Hex,
          classSessionNumber: 14,
          isDeleted: "false",
          latestData: { title: "Real Work PW LMS-4" },
        },
      ];
      const baseFetch15 = buildP13MockFetch({
        classCode: cls15Pw,
        lmsClassId: lms15Pw,
        works: works15Pw,
        deletedIdsOut: del15Pw,
      });
      let pw15DelFired = false;
      const page15Pw = createFakeBrowserClearPage((async (url: string, init?: any) => {
        const parsed = JSON.parse(String(init?.body || "{}"));
        const q = String(parsed.query || "");
        if (q.includes("DeleteWork")) {
          pw15DelFired = true;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: { studentWorks: { del: { id: "w_pw_lms4_WRONG_ID", isDeleted: true } } },
            }),
          };
        }
        if (pw15DelFired && q.includes("findAllStudentWorks")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ data: { findAllStudentWorks: { data: [] } } }),
          };
        }
        return baseFetch15(url, init);
      }) as any);
      await assert.rejects(
        () =>
          SpckUploader.clearSessionSpck({
            classId: cls15Pw,
            sessionNumber: 14,
            studentIds: [p13StuId],
            customPage: page15Pw,
            forcePlaywright: true,
          }),
        /Unverified Write Receipt|từ chối xóa|Verification Failed/i,
        "5.15A (browser LMS-4): del.id sai phải dừng fail-closed và giữ nguyên biên nhận UNVERIFIED!"
      );
      assert.strictEqual(
        spckLmsReceiptRepo.findUnverified(cls15Pw, p13StuId, 14)?.lmsWorkId,
        "w_pw_lms4_real"
      );

      // 5.15B (browser LMS-2): Unknown-ID in-flight UNVERIFIED receipt (lmsWorkId === '') MUST NOT be cleared by 0-work delete!
      const cls15bPw = "VT-C4K-P13-15BPW";
      const lms15bPw = "69c4000000000000000015bd";
      studentRepo.upsert({ classId: cls15bPw, studentId: p13StuId, fullName: "Học Viên P13-15B", isActive: 1 });
      spckLmsReceiptRepo.recordInFlight({
        classId: cls15bPw,
        studentId: p13StuId,
        sessionNumber: 14,
        operation: "CREATE",
      });
      const del15bPw: string[] = [];
      const page15bPw = createFakeBrowserClearPage(
        buildP13MockFetch({ classCode: cls15bPw, lmsClassId: lms15bPw, works: [], deletedIdsOut: del15bPw })
      );
      await assert.rejects(
        () =>
          SpckUploader.clearSessionSpck({
            classId: cls15bPw,
            sessionNumber: 14,
            studentIds: [p13StuId],
            customPage: page15bPw,
            forcePlaywright: true,
          }),
        /Unverified Write Receipt/i,
        "5.15B (browser LMS-2): xóa 0 bài không được mở khóa biên nhận in-flight chưa rõ ID!"
      );
      assert.strictEqual(
        spckLmsReceiptRepo.findUnverified(cls15bPw, p13StuId, 14)?.status,
        "UNVERIFIED"
      );
    }

    process.env.MINDX_LMS_API_WRITE = prevApiWriteEnv;
    console.log("  -> PASS [V3923-P1.3-BROWSER].");

    // =========================================================================
    // [V3926-P1-R1-DB] getOrInitSessionDraft: no backward clone (S14 -> S12/13)
    // & no ghost duplicate owner at target session
    // =========================================================================
    console.log("\n[V3926-P1-R1-DB] Testing getOrInitSessionDraft forward-only & duplicate-owner guard...");
    {
      const r1Cls = "VT-C4K-P1R1-DB";
      const bothDir = path.join(tmpRoot, "p1r1_both");
      const soloDir = path.join(tmpRoot, "p1r1_solo");
      const q12Dir = path.join(tmpRoot, "p1r1_q12");
      const q14Dir = path.join(tmpRoot, "p1r1_q14");
      const splitDir = path.join(tmpRoot, "p1r1_split");
      const fwdDir = path.join(tmpRoot, "p1r1_fwd");
      const legDir = path.join(tmpRoot, "p1r1_legacy");
      for (const d of [bothDir, soloDir, q12Dir, q14Dir, splitDir, fwdDir, legDir]) {
        fs.mkdirSync(d, { recursive: true });
      }
      const s12File = path.join(bothDir, "s12.py");
      const s14File = path.join(bothDir, "s14.py");
      const q12File = path.join(q12Dir, "q12.py");
      const q14File = path.join(q14Dir, "q14.py");
      const soloFile = path.join(soloDir, "solo14.py");
      const fwdFile = path.join(fwdDir, "fwd12.py");
      const legFile = path.join(legDir, "leg.py");
      for (const f of [s12File, s14File, q12File, q14File, soloFile, fwdFile, legFile]) {
        fs.writeFileSync(f, "print('ok')\n", "utf8");
      }

      for (const [sid, fullName] of [
        ["SRC", "Nguyen Nguon"],
        ["DST", "Tran Dich"],
        ["SOLO", "Le MotMinh"],
        ["Q_MID", "Pham Giua"],
        ["Z1_FWD", "Hoang Truoc"],
        ["Z2_S14", "Vu Buoi14"],
        ["A1_LEG", "Dang CuA1"],
        ["B1_S14", "Bui MoiB1"],
        ["FWD_OK", "Do Tien"],
        ["LEG_OK", "Ly DiSan"],
      ]) {
        studentRepo.upsert({ classId: r1Cls, studentId: sid, fullName, isActive: 1 });
      }

      // Case 1: B2 post-transfer state (SRC owns S12=both, DST owns S14=both & spck_uploads(DST)=both)
      spckSessionRepo.saveSessionDraft({
        classId: r1Cls,
        studentId: "SRC",
        sessionNumber: 12,
        localFolderPath: bothDir,
        isConfirmedByTeacher: 1,
        projectTitle: "SPCK S12 SRC",
        attachmentsJson: JSON.stringify([s12File]),
        updateSharedPool: false,
      });
      spckSessionRepo.saveSessionDraft({
        classId: r1Cls,
        studentId: "DST",
        sessionNumber: 14,
        localFolderPath: bothDir,
        isConfirmedByTeacher: 1,
        projectTitle: "SPCK S14 DST",
        thumbnailPath: p11Thumb,
        attachmentsJson: JSON.stringify([s14File]),
        youtubeUrlsJson: JSON.stringify(["https://youtu.be/dst14"]),
        relatedLinksJson: JSON.stringify(["https://example.com/dst14"]),
        updateSharedPool: true,
      });
      const dst12 = spckSessionRepo.getOrInitSessionDraft(r1Cls, "DST", 12, "Tran Dich");
      assert.strictEqual(dst12.localFolderPath, "", "P1-R1(1): DST S12 must NOT clone S14 folder backwards");
      assert.strictEqual(dst12.isConfirmedByTeacher, 0, "P1-R1(1): DST S12 must NOT inherit confirmed flag");
      assert.strictEqual(dst12.thumbnailPath, "", "P1-R1(1): DST S12 must NOT clone S14 thumbnail");
      assert.strictEqual(dst12.attachmentsJson, "[]", "P1-R1(1): DST S12 must NOT clone S14 attachments");
      assert.strictEqual(dst12.youtubeUrlsJson, "[]", "P1-R1(1): DST S12 must NOT clone S14 youtubeUrls");
      assert.strictEqual(dst12.relatedLinksJson, "[]", "P1-R1(1): DST S12 must NOT clone S14 relatedLinks");
      const dst13 = spckSessionRepo.getOrInitSessionDraft(r1Cls, "DST", 13, "Tran Dich");
      assert.strictEqual(dst13.localFolderPath, "", "P1-R1(1): DST S13 must NOT clone S14 folder backwards");
      assert.strictEqual(dst13.attachmentsJson, "[]", "P1-R1(1): DST S13 must NOT clone S14 attachments");
      assert.strictEqual(spckSessionRepo.findOne(r1Cls, "SRC", 12)?.localFolderPath, bothDir);

      // Case 2: Solo student with ONLY S14 -> S12 must NOT clone backwards even if folder is uncontested at S12
      spckSessionRepo.saveSessionDraft({
        classId: r1Cls,
        studentId: "SOLO",
        sessionNumber: 14,
        localFolderPath: soloDir,
        isConfirmedByTeacher: 1,
        attachmentsJson: JSON.stringify([soloFile]),
        updateSharedPool: true,
      });
      const solo12 = spckSessionRepo.getOrInitSessionDraft(r1Cls, "SOLO", 12, "Le MotMinh");
      assert.strictEqual(solo12.localFolderPath, "", "P1-R1(2): SOLO S12 must NOT clone S14 backwards");
      assert.strictEqual(solo12.attachmentsJson, "[]", "P1-R1(2): SOLO S12 attachments must be empty");

      // Case 3: Student with S12 & S14 (shared mirrors S14) -> initializing S13 must inherit strictly from S12
      spckSessionRepo.saveSessionDraft({
        classId: r1Cls,
        studentId: "Q_MID",
        sessionNumber: 12,
        localFolderPath: q12Dir,
        isConfirmedByTeacher: 1,
        projectTitle: "Du an S12",
        attachmentsJson: JSON.stringify([q12File]),
        updateSharedPool: true,
      });
      spckSessionRepo.saveSessionDraft({
        classId: r1Cls,
        studentId: "Q_MID",
        sessionNumber: 14,
        localFolderPath: q14Dir,
        isConfirmedByTeacher: 1,
        projectTitle: "Du an S14",
        attachmentsJson: JSON.stringify([q14File]),
        updateSharedPool: true,
      });
      const qMid13 = spckSessionRepo.getOrInitSessionDraft(r1Cls, "Q_MID", 13, "Pham Giua");
      assert.strictEqual(qMid13.localFolderPath, q12Dir, "P1-R1(3): S13 must inherit forward from S12, not backwards from S14");
      assert.strictEqual(qMid13.attachmentsJson, JSON.stringify([q12File]));

      // Case 4A: Forward inheritance blocked when another student already owns normalized folder at target session (S14)
      spckSessionRepo.saveSessionDraft({
        classId: r1Cls,
        studentId: "Z1_FWD",
        sessionNumber: 12,
        localFolderPath: splitDir,
        isConfirmedByTeacher: 1,
        attachmentsJson: JSON.stringify([s12File]),
        updateSharedPool: true,
      });
      spckSessionRepo.saveSessionDraft({
        classId: r1Cls,
        studentId: "Z2_S14",
        sessionNumber: 14,
        localFolderPath: splitDir + path.sep, // trailing slash / canonicalization check
        isConfirmedByTeacher: 1,
        attachmentsJson: JSON.stringify([s14File]),
        updateSharedPool: true,
      });
      const z1S14 = spckSessionRepo.getOrInitSessionDraft(r1Cls, "Z1_FWD", 14, "Hoang Truoc");
      assert.strictEqual(z1S14.localFolderPath, "", "P1-R1(4A): Z1 S14 must NOT create ghost duplicate owner when Z2 owns folder at S14");
      assert.strictEqual(z1S14.isConfirmedByTeacher, 0);
      assert.strictEqual(z1S14.attachmentsJson, "[]");

      // Case 4B: Pure legacy split-table (A1 only in spck_uploads, B1 owns splitDir at S14)
      spckUploadRepo.upsert({
        classId: r1Cls,
        studentId: "A1_LEG",
        localFolderPath: splitDir,
        matchScore: 1,
        isConfirmedByTeacher: 1,
        projectTitle: "Legacy A1",
        baseProjectTitle: "Legacy A1",
        thumbnailPath: p11Thumb,
        screenshotsJson: "[]",
        attachmentsJson: JSON.stringify([legFile]),
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
        teacherComment: "Legacy comment A1",
        contentHash: "",
        status: "DRAFT",
      });
      spckSessionRepo.saveSessionDraft({
        classId: r1Cls,
        studentId: "B1_S14",
        sessionNumber: 14,
        localFolderPath: splitDir,
        isConfirmedByTeacher: 1,
        updateSharedPool: false,
      });
      const a1S14 = spckSessionRepo.getOrInitSessionDraft(r1Cls, "A1_LEG", 14, "Dang CuA1");
      assert.strictEqual(a1S14.localFolderPath, "", "P1-R1(4B): legacy A1 init at S14 must NOT create ghost duplicate owner");
      assert.strictEqual(a1S14.isConfirmedByTeacher, 0);
      assert.strictEqual(a1S14.attachmentsJson, "[]");
      assert.strictEqual(a1S14.teacherComment, "");
      assert.strictEqual(
        spckUploadRepo.findOne(r1Cls, "A1_LEG")?.localFolderPath,
        splitDir,
        "P1-R1(4B): spck_uploads(A1_LEG) stays untouched so save-draft split-table conflict stays detected"
      );

      // Case 5: Normal forward (12 -> 13 -> 14) & uncontested pure legacy still inherit cleanly
      spckSessionRepo.saveSessionDraft({
        classId: r1Cls,
        studentId: "FWD_OK",
        sessionNumber: 12,
        localFolderPath: fwdDir,
        isConfirmedByTeacher: 1,
        projectTitle: "Game Tien",
        attachmentsJson: JSON.stringify([fwdFile]),
        updateSharedPool: true,
      });
      const fwd13 = spckSessionRepo.getOrInitSessionDraft(r1Cls, "FWD_OK", 13, "Do Tien");
      assert.strictEqual(fwd13.localFolderPath, fwdDir, "P1-R1(5): normal forward 12->13 must inherit");
      assert.strictEqual(fwd13.attachmentsJson, JSON.stringify([fwdFile]));

      spckUploadRepo.upsert({
        classId: r1Cls,
        studentId: "LEG_OK",
        localFolderPath: legDir,
        matchScore: 1,
        isConfirmedByTeacher: 1,
        projectTitle: "SPCK Di San",
        baseProjectTitle: "SPCK Di San",
        thumbnailPath: p11Thumb,
        screenshotsJson: "[]",
        attachmentsJson: JSON.stringify([legFile]),
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
        teacherComment: "Nhan xet di san",
        contentHash: "",
        status: "WAITING_APPROVAL",
      });
      const leg14 = spckSessionRepo.getOrInitSessionDraft(r1Cls, "LEG_OK", 14, "Ly DiSan");
      assert.strictEqual(leg14.localFolderPath, legDir, "P1-R1(5): uncontested legacy student must still inherit");
      assert.strictEqual(leg14.attachmentsJson, JSON.stringify([legFile]));
      assert.strictEqual(leg14.teacherComment, "Nhan xet di san");

      // [V3927-R1-SYNC-DB] Transactional folder ownership & expectedVersion guard inside syncLatestSharedResourcesToSessionDraft
      assert.deepStrictEqual(findSpckFolderOwnersAtSession(r1Cls, 12, bothDir), ["SRC"]);
      assert.deepStrictEqual(findSpckFolderOwnersAtSession(r1Cls, 14, bothDir), ["DST"]);
      assert.strictEqual(isSharedFolderOwnedByOtherInSession(r1Cls, "DST", 12, bothDir), true);
      assert.strictEqual(isSharedFolderOwnedByOtherInSession(r1Cls, "SRC", 12, bothDir), false);
      assert.strictEqual(
        spckSessionRepo.hasNewerSharedResources(
          spckUploadRepo.findOne(r1Cls, "DST"),
          spckSessionRepo.findOne(r1Cls, "DST", 12)
        ),
        false,
        "R1: hasNewerSharedResources phải tắt cho DST ở Buổi 12 vì SRC đang giữ same-dir ở Buổi 12!"
      );

      const dst12BeforeSync = spckSessionRepo.findOne(r1Cls, "DST", 12)!;
      const blockedSyncDst12 = spckSessionRepo.syncLatestSharedResourcesToSessionDraft(
        r1Cls,
        "DST",
        12,
        dst12BeforeSync.draftVersion
      );
      assert.strictEqual(blockedSyncDst12.success, false, "R1: syncLatestSharedResourcesToSessionDraft phải từ chối khi bạn khác giữ thư mục ở Buổi 12!");
      assert.strictEqual(blockedSyncDst12.conflict, true);
      assert.strictEqual(blockedSyncDst12.conflictReason, "FOLDER_CONFLICT");
      assert.deepStrictEqual(blockedSyncDst12.conflictingStudentIds, ["SRC"]);
      assert.deepStrictEqual(blockedSyncDst12.conflictingStudentNames, ["Nguyen Nguon"]);
      const dst12AfterSync = spckSessionRepo.findOne(r1Cls, "DST", 12)!;
      assert.strictEqual(dst12AfterSync.localFolderPath, "", "R1: 0 ghi DB — DST Buổi 12 vẫn rỗng!");
      assert.strictEqual(dst12AfterSync.attachmentsJson, "[]");
      assert.strictEqual(dst12AfterSync.draftVersion, dst12BeforeSync.draftVersion);

      // Stale expectedVersion guard (0 DB writes)
      const staleSyncRes = spckSessionRepo.syncLatestSharedResourcesToSessionDraft(
        r1Cls,
        "FWD_OK",
        13,
        999
      );
      assert.strictEqual(staleSyncRes.success, false);
      assert.strictEqual(staleSyncRes.conflict, true);
      assert.strictEqual(staleSyncRes.conflictReason, "STALE_CONFLICT");

      // Uncontested sync for FWD_OK at S13 with matching expectedVersion succeeds cleanly
      spckUploadRepo.updateSharedResources({
        classId: r1Cls,
        studentId: "FWD_OK",
        relatedLinksJson: JSON.stringify(["https://example.com/fwd-new"]),
      });
      const fwd13BeforeSync = spckSessionRepo.findOne(r1Cls, "FWD_OK", 13)!;
      assert.strictEqual(
        spckSessionRepo.hasNewerSharedResources(
          spckUploadRepo.findOne(r1Cls, "FWD_OK"),
          fwd13BeforeSync
        ),
        true
      );
      const okSyncRes = spckSessionRepo.syncLatestSharedResourcesToSessionDraft(
        r1Cls,
        "FWD_OK",
        13,
        fwd13BeforeSync.draftVersion
      );
      assert.strictEqual(okSyncRes.success, true);
      assert.strictEqual(okSyncRes.record.relatedLinksJson, JSON.stringify(["https://example.com/fwd-new"]));

      // [V3928-FINDING-07-DB] updateSharedResources MUST atomically reject claiming another student's folder
      // across BOTH spck_uploads AND spck_session_submissions with 0 writes to either table!
      {
        const drvCls = "VT-C4K-V3928-07";
        const ownerDir = path.join(tmpRoot, "v3928_07_owner_dir");
        fs.mkdirSync(ownerDir, { recursive: true });
        studentRepo.upsert({ classId: drvCls, studentId: "STU_A_07", fullName: "Nguyen Chu A", isActive: 1 });
        studentRepo.upsert({ classId: drvCls, studentId: "STU_B_07", fullName: "Tran Nguoi B", isActive: 1 });
        // Case 7A: A owns ownerDir ONLY in spck_session_submissions (Session 12), spck_uploads(A) is empty!
        spckUploadRepo.upsert({
          classId: drvCls,
          studentId: "STU_A_07",
          localFolderPath: "",
          matchScore: 0,
          isConfirmedByTeacher: 0,
          projectTitle: "SPCK A",
          baseProjectTitle: "SPCK A",
          thumbnailPath: "",
          screenshotsJson: "[]",
          attachmentsJson: "[]",
          youtubeUrlsJson: "[]",
          relatedLinksJson: "[]",
          teacherComment: "",
          contentHash: "",
          status: "DRAFT",
        });
        spckSessionRepo.saveSessionDraft({
          classId: drvCls,
          studentId: "STU_A_07",
          sessionNumber: 12,
          localFolderPath: ownerDir,
          isConfirmedByTeacher: 1,
          updateSharedPool: false,
        });
        spckUploadRepo.upsert({
          classId: drvCls,
          studentId: "STU_B_07",
          localFolderPath: "",
          matchScore: 0,
          isConfirmedByTeacher: 0,
          projectTitle: "SPCK B",
          baseProjectTitle: "SPCK B",
          thumbnailPath: "",
          screenshotsJson: "[]",
          attachmentsJson: "[]",
          youtubeUrlsJson: "[]",
          relatedLinksJson: "[]",
          teacherComment: "",
          contentHash: "",
          status: "DRAFT",
        });
        const bBefore07 = spckUploadRepo.findOne(drvCls, "STU_B_07")!;
        const updRes07 = spckUploadRepo.updateSharedResources({
          classId: drvCls,
          studentId: "STU_B_07",
          localFolderPath: ownerDir,
          thumbnailPath: p11Thumb,
          syncSessionNumber: 12,
        });
        assert.strictEqual(updRes07.updated, false, "#07 DB: updateSharedResources phải từ chối cướp thư mục của A!");
        assert.strictEqual(updRes07.conflict, true);
        assert.strictEqual(updRes07.conflictReason, "FOLDER_CONFLICT");
        assert.deepStrictEqual(updRes07.conflictingStudentIds, ["STU_A_07"]);
        assert.deepStrictEqual(updRes07.conflictingStudentNames, ["Nguyen Chu A"]);
        const bAfter07 = spckUploadRepo.findOne(drvCls, "STU_B_07")!;
        assert.strictEqual(bAfter07.localFolderPath, "", "#07 DB: 0 ghi vào spck_uploads(B)!");
        assert.strictEqual(bAfter07.thumbnailPath, "", "#07 DB: không ghi thumbnail vào spck_uploads(B)!");
        assert.strictEqual(bAfter07.draftSeq, bBefore07.draftSeq, "#07 DB: draftSeq của B không đổi!");
        assert.strictEqual(
          spckSessionRepo.findOne(drvCls, "STU_B_07", 12),
          undefined,
          "#07 DB: 0 ghi vào spck_session_submissions(B, 12)!"
        );
      }
    }
    console.log("  -> PASS [V3926-P1-R1-DB + V3927-R1-SYNC-DB + V3928-07-DB].");

    console.log("\n=== ALL [V3923-CONTRACT, P1.1..P1.3, V3927-R1+R4, V3928-01..04+07] TESTS PASSED 100%! ===");
  } finally {
    if (lmsHttpMod) {
      lmsHttpMod.setLmsHttpTransportForTest(null);
      lmsHttpMod.setLmsBootstrapHandlerForTest(null);
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // Ignore Windows SQLite handle release delay on temp dir cleanup
    }
  }
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
