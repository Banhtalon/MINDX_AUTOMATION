/**
 * KIỂM THỬ TỰ ĐỘNG (`v3.9.22`) — KHẮC PHỤC GIỚI HẠN CỨNG 20 BẢN GHI `findAllStudentWorks` TRÊN MINDX LMS
 *
 * Chạy 100% cô lập trong `os.tmpdir()` với máy chủ mock MindX LMS GraphQL + Resources trên `127.0.0.1:0`
 * áp dụng ĐÚNG trần cứng 20 phần tử (`slice(0, 20)`) cho `findAllStudentWorks` (tính cả bản ghi soft-deleted
 * `isDeleted: "true"`, không có tham số phân trang — y hệt hành vi thực tế của MindX LMS trên `VT-C4K-GI34`).
 * KHÔNG đọc/ghi dữ liệu thật trong `data/` hay gọi mạng MindX thật.
 *
 * Các kịch bản kiểm thử:
 * - [CAP20-01] Upload SPCK Buổi 14 cho học viên thứ #7 (`Võ Hải Nhật Khang` — mục #21) khi lớp đã có 20 bài
 *              (7×B12 + 7×B13 + 6×B14): `upsertClassSpckViaApi` thành công (`verifiedCount === 1`, `failedCount === 0`),
 *              tạo đúng 1 bản ghi (`CreateStudentWork === 1`, 0 trùng lặp), Read-after-Write đi qua truy vấn khoanh vùng
 *              (`classSessionId` + `studentId`), SQLite chuyển `VERIFIED` kèm `lastVerifiedLmsWorkId`.
 * - [CAP20-02] Bấm gửi lại (Retry) cho học viên #7 khi mục #21 (`6b1d3d0a7ec36658d7ca0d30`) ĐÃ tồn tại trên LMS
 *              (tổng 21 mục, ẩn khỏi truy vấn `classId_equals`):
 *              (2A) Nội dung thay đổi -> tái sử dụng & cập nhật tại chỗ (`CreateStudentWork === 0`, `UpdateStudentWork === 1`);
 *              (2B) Nội dung khớp 100% -> fast-skip (`CreateStudentWork === 0`, `UpdateStudentWork === 0`),
 *              `verifiedCount === 1`, tổng bản ghi hoạt động của Khang ở Buổi 14 === 1.
 * - [CAP20-03] Lớp sĩ số lớn & bản ghi soft-deleted qua `lmsHttpClient.findAllStudentWorks`:
 *              (3A) 25 học viên trong CÙNG 1 buổi (Buổi 14 = 25 mục + Buổi 12 = 5 mục -> 30/30 không sót, khử trùng theo `id`);
 *              (3B) 18 bản ghi soft-deleted (`isDeleted: "true"`) + 5 bản ghi hoạt động (`isDeleted: "false"`) = 23 mục
 *                   trong riêng Buổi 14 -> kích hoạt fan-out theo `studentId` lấy đủ 5/5 bài hoạt động & 23/23 tổng;
 *              (3C) Lớp 21 mục kiểu `VT-C4K-GI34` (có `classSessionIds + studentIds` và chỉ `studentIds`) -> 21/21;
 *              (3D) Fail-closed: khi 1 truy vấn fan-out gặp lỗi GraphQL hoặc HTTP 500 -> trả `{ works: null, error }`
 *                   (tuyệt đối không im lặng trả mảng thiếu một phần).
 * - [CAP20-04] `clearSessionSpckViaApi` cho mục #21+:
 *              (4A) Xóa đích danh 1 học viên (Khang — mục #21) -> xóa đúng 1 mục, giữ nguyên 20 mục còn lại;
 *              (4B) Xóa cả Buổi 14 ở lớp 22 học viên (22 bài B14 + 5 bài B13) -> xóa sạch 22/22 bài B14, giữ 5 bài B13;
 *              (4C) Read-after-Write fail-closed sau xóa: nếu mục #22 bị máy chủ bỏ qua không xóa (ẩn sau 21 mục
 *                   soft-deleted) -> ném lỗi `[Read-after-Write]`.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3922-cap20-"));
const configDir = path.join(tmpRoot, "config");
const tokenDir = path.join(tmpRoot, "tokens");
const spckRoot = path.join(tmpRoot, "spck_projects");
fs.mkdirSync(configDir, { recursive: true });
fs.mkdirSync(tokenDir, { recursive: true });
fs.mkdirSync(spckRoot, { recursive: true });

(process.env as Record<string, string | undefined>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = path.join(tmpRoot, "mindx_v3922_cap20.db");
process.env.MINDX_CONFIG_DIR = configDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tmpRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(configDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = path.join(tmpRoot, "role-state");
process.env.MINDX_LMS_TOKEN_DIR = tokenDir;
process.env.ALLOWED_LOCAL_DIRS = `${tmpRoot};${path.join(process.cwd(), "data")}`;
process.env.MINDX_ALLOW_TEST_HOSTS = "1";
process.env.MINDX_LMS_API_READ = "true";
process.env.MINDX_LMS_API_WRITE = "true";
process.env.LMS_USERNAME = "teacher.cap20@mindx.net.vn";
process.env.LMS_PASSWORD = "DummyCap20Password#3922";
process.env.ADMIN_LMS_USERNAME = "admin.cap20@mindx.net.vn";
process.env.ADMIN_LMS_PASSWORD = "DummyAdminCap20Password#3922";

const MINDX_LMS_HARD_WORKS_CAP = 20;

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
    req.on("timeout", () => {
      req.destroy(new Error(`Mock loopback timeout after ${params.timeoutMs}ms`));
    });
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

interface FindAllWorksQueryLogEntry {
  operationName: string;
  classId?: string;
  classSessionId?: string;
  studentId?: string;
  rawMatchedCount: number;
  returnedCount: number;
}

function makeHexId(prefixHex: string, index: number): string {
  const suffix = index.toString(16).padStart(24 - prefixHex.length, "0");
  return `${prefixHex}${suffix}`.slice(0, 24);
}

async function main() {
  console.log("=== [v3.9.22] TEST MINDX LMS 20-ITEM CAP ON findAllStudentWorks ===");

  // Seed TEACHER and ADMIN Firebase token caches in isolated tmpRoot
  fs.writeFileSync(
    path.join(tokenDir, "lms_token_teacher.json"),
    JSON.stringify({
      role: "TEACHER",
      username: process.env.LMS_USERNAME,
      email: process.env.LMS_USERNAME,
      userId: "uid_teacher_cap20",
      firebaseApiKey: "AIzaDummyCap20Teacher",
      idToken: makeJwt(process.env.LMS_USERNAME!, "uid_teacher_cap20"),
      refreshToken: "refresh_teacher_cap20",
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
      userId: "uid_admin_cap20",
      firebaseApiKey: "AIzaDummyCap20Admin",
      idToken: makeJwt(process.env.ADMIN_LMS_USERNAME!, "uid_admin_cap20"),
      refreshToken: "refresh_admin_cap20",
      expiresAtMs: Date.now() + 3600_000,
      updatedAt: new Date().toISOString(),
    }),
    "utf8"
  );

  // Mock LMS GraphQL + Resource CDN state
  let resourceUploadCalls = 0;
  let createWorkCalls = 0;
  let updateWorkCalls = 0;
  let deleteWorkCalls = 0;
  let nextWorkSeq = 1;
  let lastCreatedWorkId = "";
  let lastUpdatedWorkId = "";

  const studentWorksDb: MockStudentWork[] = [];
  const mockClassesDb = new Map<string, any>();
  const findAllWorksLog: FindAllWorksQueryLogEntry[] = [];
  const ignoreDeleteWorkIds = new Set<string>();
  let failFindAllWorksMatcher:
    | ((vars: {
        classId?: string;
        classSessionId?: string;
        studentId?: string;
      }) => { kind: "graphql" | "http500"; message: string } | null)
    | null = null;

  function seedMockClass(params: {
    lmsClassId: string;
    classCode: string;
    students: Array<{ id: string; fullName: string }>;
    numberOfStudents?: number;
  }) {
    const slots: any[] = [];
    for (let sn = 1; sn <= 14; sn++) {
      slots.push({
        _id: makeHexId(`6a${params.lmsClassId.slice(-6)}0000000000a`, sn),
        index: sn - 1,
        summary: "",
        homework: `<p>BTVN Buổi ${sn}</p>`,
        studentAttendance: params.students.map((stu, idx) => ({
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
        finalSession: {
          id: "fs_01",
          demoScore: null,
          finalEvaluations: [],
        },
      },
      students: params.students.map((s) => ({ activeInClass: true, student: s })),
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
    assert.ok(slot?._id, `Slot ${sessionNumber} must exist on ${lmsClassId}`);
    return String(slot._id);
  }

  function makeMockWork(params: {
    id?: string;
    classId: string;
    sessionNumber: number;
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
    const id = params.id || `6b1d3d0a00000000${String(nextWorkSeq++).padStart(8, "0")}`;
    return {
      id,
      status: params.isDeleted === "true" ? "DELETED" : "SUBMITTED",
      studentId: params.studentId,
      classSessionId: slotIdOf(params.classId, params.sessionNumber),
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
      resourceUploadCalls++;
      const bodyStr = rawBody.toString("latin1");
      assert.ok(bodyStr.includes('name="files"'), 'Multipart payload must use field name="files"');
      const m = bodyStr.match(/filename="([^"]+)"/);
      const fname = m ? m[1] : `res_${resourceUploadCalls}.bin`;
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
        const cls = mockClassesDb.get(String(vars.id || ""));
        // Field-aware GraphQL honesty: real MindX LMS `Class` schema does NOT expose `numberOfStudents`
        // (verified HTTP 400 GRAPHQL_VALIDATION_FAILED). Only include `numberOfStudents` if explicitly queried!
        const projectedCls = cls ? { ...cls } : null;
        if (projectedCls && !/\bnumberOfStudents\b/.test(queryStr)) {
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

        if (failFindAllWorksMatcher) {
          const injected = failFindAllWorksMatcher({ classId, classSessionId, studentId });
          if (injected) {
            if (injected.kind === "http500") {
              res.writeHead(500, { "content-type": "application/json" });
              res.end(JSON.stringify({ message: injected.message }));
              return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ data: null, errors: [{ message: injected.message }] }));
            return;
          }
        }

        // Exact real MindX LMS semantics:
        // 1) Filter by exact classId_equals / classSessionId_equals / studentId_equals (when provided)
        // 2) INCLUDE soft-deleted works (isDeleted: "true") in the candidate set (they count toward the 20-item cap!)
        // 3) Hard-slice to first 20 items (no pagination fields exist on MindX StudentWorkQuery!)
        const matched = studentWorksDb.filter((w) => {
          if (classId && w.classId !== classId) return false;
          if (classSessionId && w.classSessionId !== classSessionId) return false;
          if (studentId && w.studentId !== studentId) return false;
          return true;
        });
        const sliced = matched.slice(0, MINDX_LMS_HARD_WORKS_CAP);

        findAllWorksLog.push({
          operationName: op || "findAllStudentWorks",
          ...(classId ? { classId } : {}),
          ...(classSessionId ? { classSessionId } : {}),
          ...(studentId ? { studentId } : {}),
          rawMatchedCount: matched.length,
          returnedCount: sliced.length,
        });

        const worksConn: Record<string, any> = { data: sliced };
        // Field-aware GraphQL honesty: real MindX LMS `FindStudentWorkResult` does NOT expose `pagination.total`.
        // Only emit `pagination.total` if the incoming query explicitly selects `pagination`.
        if (/\bpagination\b/.test(queryStr)) {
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
          id: `6b1d3d0a99990000${String(nextWorkSeq++).padStart(8, "0")}`,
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
        lastCreatedWorkId = created.id;
        studentWorksDb.push(created);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { studentWorks: { create: created } } }));
        return;
      }

      if (op === "UpdateStudentWork") {
        updateWorkCalls++;
        const p = vars.payload;
        const target = studentWorksDb.find((w) => w.id === String(p?.id || ""));
        assert.ok(target, `UpdateStudentWork target '${p?.id}' must exist`);
        assert.strictEqual(
          Object.prototype.hasOwnProperty.call(p?.payload || {}, "classSessionNumber"),
          false,
          "UpdateStudentWorkCommand.payload must omit classSessionNumber"
        );
        target.latestData = p.payload.latestData;
        target.displayOrder = Number(p.payload.displayOrder ?? 0);
        target.version = (target.version || 1) + 1;
        lastUpdatedWorkId = target.id;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { studentWorks: { update: target } } }));
        return;
      }

      if (op === "DeleteStudentWork") {
        deleteWorkCalls++;
        const targetId = String(vars.payload?.id || "");
        const target = studentWorksDb.find((w) => w.id === targetId);
        if (target && !ignoreDeleteWorkIds.has(targetId)) {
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
    lmsHttpMod = await import("../src/lib/lms/lms-http-client");

    const {
      classSessionRepo,
      computeSpckContentHash,
      spckSessionRepo,
      spckUploadRepo,
      studentRepo,
    } = sqliteMod;
    const {
      clearSessionSpckViaApi,
      isLmsStudentWorkDeleted,
      uploadFileToMindxResources,
      upsertClassSpckViaApi,
    } = writeMod;
    const {
      lmsHttpClient,
      setLmsBootstrapHandlerForTest,
      setLmsHttpTransportForTest,
    } = lmsHttpMod;

    // Guardrail: never allow Playwright bootstrap in this isolated test
    setLmsBootstrapHandlerForTest(async (role) => {
      throw new Error(`Unexpected Playwright bootstrap attempted for role=${role}`);
    });

    // Helper: create & approve a valid local SPCK record for a student/session
    function prepareAndApproveSpck(params: {
      classId: string;
      studentId: string;
      fullName: string;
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
      if (!fs.existsSync(params.attachPath)) fs.writeFileSync(params.attachPath, "print('spck')\n", "utf8");

      const screenshotsJson = JSON.stringify([params.shotPath]);
      const attachmentsJson = JSON.stringify([params.attachPath]);
      const youtubeUrlsJson = "[]";
      const relatedLinksJson = JSON.stringify([
        { name: "Chơi game trên GX.games", url: "https://gx.games/games/cap20-khang-demo/" },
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

      spckUploadRepo.upsert({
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
    }

    // Seed VT-C4K-GI34 (exact 7-student class shape)
    const gi34ClassCode = "VT-C4K-GI34";
    const gi34LmsId = "69c400000000000000009134";
    const khangId = "6b1d3d0a7ec36658d7ca0d30";
    const gi34Students = [
      { id: "6b1d3d0a7ec36658d7ca0d01", fullName: "Nguyễn Minh An" },
      { id: "6b1d3d0a7ec36658d7ca0d02", fullName: "Trần Gia Bảo" },
      { id: "6b1d3d0a7ec36658d7ca0d03", fullName: "Lê Thế Khải" },
      { id: "6b1d3d0a7ec36658d7ca0d04", fullName: "Phạm Quốc Huy" },
      { id: "6b1d3d0a7ec36658d7ca0d05", fullName: "Đặng Hoàng Minh" },
      { id: "6b1d3d0a7ec36658d7ca0d06", fullName: "Hoàng Bảo Long" },
      { id: khangId, fullName: "Võ Hải Nhật Khang" },
    ];
    seedMockClass({ lmsClassId: gi34LmsId, classCode: gi34ClassCode, students: gi34Students });
    const gi34Slot12 = slotIdOf(gi34LmsId, 12);
    const gi34Slot13 = slotIdOf(gi34LmsId, 13);
    const gi34Slot14 = slotIdOf(gi34LmsId, 14);

    // Seed big classes for [CAP20-03] and [CAP20-04]
    const big25ClassCode = "VT-C4K-BIG25";
    const big25LmsId = "69c40000000000000000b025";
    const big25Students = Array.from({ length: 25 }, (_, i) => ({
      id: makeHexId("6b2500000000000000", i + 1),
      fullName: `Học Viên Big ${String(i + 1).padStart(2, "0")}`,
    }));
    seedMockClass({ lmsClassId: big25LmsId, classCode: big25ClassCode, students: big25Students });

    const softDelClassCode = "VT-C4K-SDEL23";
    const softDelLmsId = "69c400000000000000005d23";
    const softDelStudents = Array.from({ length: 10 }, (_, i) => ({
      id: makeHexId("6b2300000000000000", i + 1),
      fullName: `Học Viên SoftDel ${String(i + 1).padStart(2, "0")}`,
    }));
    seedMockClass({
      lmsClassId: softDelLmsId,
      classCode: softDelClassCode,
      students: softDelStudents,
    });

    const del22ClassCode = "VT-C4K-DEL22";
    const del22LmsId = "69c40000000000000000d022";
    const del22Students = Array.from({ length: 22 }, (_, i) => ({
      id: makeHexId("6b2200000000000000", i + 1),
      fullName: `Học Viên Del ${String(i + 1).padStart(2, "0")}`,
    }));
    seedMockClass({
      lmsClassId: del22LmsId,
      classCode: del22ClassCode,
      students: del22Students,
      numberOfStudents: del22Students.length,
    });

    fs.writeFileSync(
      process.env.MINDX_LMS_CLASS_IDS_PATH!,
      JSON.stringify(
        {
          [gi34ClassCode]: gi34LmsId,
          [big25ClassCode]: big25LmsId,
          [softDelClassCode]: softDelLmsId,
          [del22ClassCode]: del22LmsId,
        },
        null,
        2
      ),
      "utf8"
    );

    for (const [code, stuList] of [
      [gi34ClassCode, gi34Students],
      [del22ClassCode, del22Students],
    ] as const) {
      for (const sn of [12, 13, 14]) {
        classSessionRepo.upsert({
          classId: code,
          className: code,
          sessionId: `${code}_${sn}`,
          sessionNumber: sn,
          date: "2026-12-13",
        });
      }
      for (const s of stuList) {
        studentRepo.upsert({ classId: code, studentId: s.id, fullName: s.fullName, isActive: 1 });
      }
    }

    const khangDir = path.join(spckRoot, gi34ClassCode, "Võ Hải Nhật Khang");
    const khangThumb = path.join(khangDir, "thumb.png");
    const khangShot = path.join(khangDir, "screen_01.png");
    const khangAttach = path.join(khangDir, "game_logic.py");

    function seedGi34First20Works(): void {
      // Remove any existing GI34 works first
      for (let i = studentWorksDb.length - 1; i >= 0; i--) {
        if (studentWorksDb[i].classId === gi34LmsId) {
          studentWorksDb.splice(i, 1);
        }
      }
      // 7 students x Session 12 = 7 works
      for (const s of gi34Students) {
        studentWorksDb.push(
          makeMockWork({
            classId: gi34LmsId,
            sessionNumber: 12,
            studentId: s.id,
            title: `SPCK ${s.fullName} (Buổi 12)`,
          })
        );
      }
      // 7 students x Session 13 = 7 works (total 14)
      for (const s of gi34Students) {
        studentWorksDb.push(
          makeMockWork({
            classId: gi34LmsId,
            sessionNumber: 13,
            studentId: s.id,
            title: `SPCK ${s.fullName} (Buổi 13)`,
          })
        );
      }
      // First 6 students x Session 14 = 6 works (total 20 — hard cap boundary!)
      for (const s of gi34Students.slice(0, 6)) {
        studentWorksDb.push(
          makeMockWork({
            classId: gi34LmsId,
            sessionNumber: 14,
            studentId: s.id,
            title: `SPCK ${s.fullName} (Buổi 14)`,
          })
        );
      }
      assert.strictEqual(
        studentWorksDb.filter((w) => w.classId === gi34LmsId).length,
        20,
        "Seeded GI34 works must be exactly 20 before student #7 Session 14 upload"
      );
    }

    // =========================================================================
    // [CAP20-01] Upload Session 14 for Student #7 (Item #21) past the 20-item cap
    // =========================================================================
    console.log(
      "\n[CAP20-01] Upload Buổi 14 cho học viên #7 (Võ Hải Nhật Khang — mục #21) vượt trần cứng 20 mục..."
    );
    seedGi34First20Works();
    prepareAndApproveSpck({
      classId: gi34ClassCode,
      studentId: khangId,
      fullName: "Võ Hải Nhật Khang",
      sessionNumber: 14,
      title: "Phi Thuyền Đại Chiến (Buổi 14)",
      comment:
        "- **Điểm mạnh của học viên:** Con hoàn thành tốt sản phẩm cuối khóa với đủ màn chơi và hiệu ứng.\n- **Điểm cần cải thiện:** Con có thể bổ sung thêm màn hướng dẫn thao tác.\n- **Lời khuyên:** Thầy khuyến khích con tiếp tục luyện tư duy lập trình game ở khóa kế tiếp.",
      folderPath: khangDir,
      thumbPath: khangThumb,
      shotPath: khangShot,
      attachPath: khangAttach,
    });

    createWorkCalls = 0;
    updateWorkCalls = 0;
    deleteWorkCalls = 0;
    lastCreatedWorkId = "";
    findAllWorksLog.length = 0;

    const cap01Res = await upsertClassSpckViaApi({
      classId: gi34ClassCode,
      sessionNumber: 14,
      studentIds: [khangId],
      lmsClassIdOverride: gi34LmsId,
      graphqlEndpoint: gqlUrl,
      uploadEndpoint: uploadUrl,
    });

    assert.strictEqual(
      cap01Res.verifiedCount,
      1,
      `CAP20-01: phải VERIFIED 1/1 cho Khang (item #21), thực tế=${JSON.stringify(cap01Res)}`
    );
    assert.strictEqual(cap01Res.failedCount, 0, "CAP20-01: failedCount phải === 0");
    assert.strictEqual(cap01Res.demotedCount, 0, "CAP20-01: demotedCount phải === 0");
    assert.strictEqual(cap01Res.results[0]?.status, "VERIFIED");
    assert.strictEqual(cap01Res.results[0]?.clickedAddSpckButton, true);
    assert.strictEqual(cap01Res.results[0]?.reusedExistingItem01, false);
    assert.strictEqual(createWorkCalls, 1, "CAP20-01: phải gọi CreateStudentWork đúng 1 lần (0 trùng lặp)");
    assert.strictEqual(updateWorkCalls, 0, "CAP20-01: chưa có bài B14 nên UpdateStudentWork phải === 0");
    assert.strictEqual(deleteWorkCalls, 0, "CAP20-01: DeleteStudentWork phải === 0");

    const khangS14ActiveWorks01 = studentWorksDb.filter(
      (w) =>
        w.classId === gi34LmsId &&
        w.classSessionId === gi34Slot14 &&
        w.studentId === khangId &&
        !isLmsStudentWorkDeleted(w)
    );
    assert.strictEqual(khangS14ActiveWorks01.length, 1, "CAP20-01: phải tồn tại đúng 1 bài hoạt động cho Khang B14");
    assert.strictEqual(
      studentWorksDb.filter((w) => w.classId === gi34LmsId && !isLmsStudentWorkDeleted(w)).length,
      21,
      "CAP20-01: tổng bài toàn lớp GI34 phải là 21"
    );

    // Assert scoped Read-after-Write query (`classSessionId` + `studentId`) was used
    const scopedQueries01 = findAllWorksLog.filter(
      (e) => e.classId === gi34LmsId && e.classSessionId === gi34Slot14 && e.studentId === khangId
    );
    assert.ok(
      scopedQueries01.length >= 2,
      `CAP20-01: cả bước tra cứu trước ghi lẫn Read-after-Write phải dùng truy vấn khoanh vùng (classSessionId + studentId), thực tế=${JSON.stringify(findAllWorksLog)}`
    );

    // Assert SQLite DB transitioned cleanly to VERIFIED with lastVerifiedLmsWorkId
    const khangUploadRow01 = spckUploadRepo.findOne(gi34ClassCode, khangId);
    const khangSessRow01 = spckSessionRepo.findOne(gi34ClassCode, khangId, 14);
    assert.strictEqual(khangUploadRow01?.status, "VERIFIED", "CAP20-01: spck_uploads phải ở trạng thái VERIFIED");
    assert.strictEqual(khangSessRow01?.draftStatus, "VERIFIED", "CAP20-01: spck_session_submissions phải ở VERIFIED");
    assert.strictEqual(
      khangSessRow01?.lastVerifiedLmsWorkId,
      lastCreatedWorkId,
      `CAP20-01: lastVerifiedLmsWorkId phải lưu đúng ID mục #21 (${lastCreatedWorkId}), thực tế=${khangSessRow01?.lastVerifiedLmsWorkId}`
    );

    // Verify our mock really drops item #21 on an unfiltered classId-only query
    const unfilteredResp = await forwardHttpToLocalServer({
      port: addr.port,
      pathName: "/graphql",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        operationName: "FindAllStudentWorks",
        query: "query FindAllStudentWorks($classId: String) { findAllStudentWorks(payload: { classId_equals: $classId }) { data { id } } }",
        variables: { classId: gi34LmsId },
      }),
      timeoutMs: 5000,
    });
    const unfilteredItems: any[] =
      JSON.parse(unfilteredResp.body.toString("utf8"))?.data?.findAllStudentWorks?.data || [];
    assert.strictEqual(unfilteredItems.length, 20, "Mock LMS phải cắt cứng đúng 20 mục khi không lọc");
    assert.strictEqual(
      unfilteredItems.some((w) => w.id === lastCreatedWorkId),
      false,
      "Mục #21 của Khang phải bị ẩn khỏi truy vấn không lọc (đúng lỗi thực tế VT-C4K-GI34)"
    );
    console.log("  -> PASS [CAP20-01].");

    // =========================================================================
    // [CAP20-02] Retry Student #7 when Work #21 ALREADY exists on LMS (0 duplicate Create!)
    // =========================================================================
    console.log(
      "\n[CAP20-02] Bấm gửi lại cho Võ Hải Nhật Khang khi mục #21 (6b1d3d0a7ec36658d7ca0d30) ĐÃ có trên LMS..."
    );
    seedGi34First20Works();
    const existingKhangWorkId = "6b1d3d0a7ec36658d7ca0d30";

    // Pre-upload local files to get exact CDN URLs so 2B can test exact-match fast-skip too
    const preThumb = await uploadFileToMindxResources(khangThumb, { uploadEndpoint: uploadUrl });
    const preShot = await uploadFileToMindxResources(khangShot, { uploadEndpoint: uploadUrl });
    const preAttach = await uploadFileToMindxResources(khangAttach, { uploadEndpoint: uploadUrl });

    studentWorksDb.push(
      makeMockWork({
        id: existingKhangWorkId,
        classId: gi34LmsId,
        sessionNumber: 14,
        studentId: khangId,
        title: "Phi Thuyền Đại Chiến Bản Cũ (Buổi 14)",
        comment: "Nhận xét bản cũ trên LMS trước khi bấm gửi lại.",
        thumbnail: preThumb.url,
        imageUrl: [preShot.url],
        attachmentUrls: [preAttach.url],
        relatedUrls: [{ name: "Chơi game trên GX.games", url: "https://gx.games/games/cap20-khang-demo/" }],
      })
    );
    assert.strictEqual(
      studentWorksDb.filter((w) => w.classId === gi34LmsId).length,
      21,
      "CAP20-02: phải có đúng 21 mục trên LMS trước khi retry"
    );

    // Sub-case 2A: Retry with updated content -> MUST update work #21 in place, CreateStudentWork === 0!
    const updatedTitle02 = "Phi Thuyền Đại Chiến V2 (Buổi 14)";
    const updatedComment02 =
      "- **Điểm mạnh của học viên:** Con hoàn thiện rất tốt bản cập nhật game cuối khóa.\n- **Điểm cần cải thiện:** Cần kiểm tra lại âm thanh nút bấm.\n- **Lời khuyên:** Tiếp tục phát huy nhé con.";
    prepareAndApproveSpck({
      classId: gi34ClassCode,
      studentId: khangId,
      fullName: "Võ Hải Nhật Khang",
      sessionNumber: 14,
      title: updatedTitle02,
      comment: updatedComment02,
      folderPath: khangDir,
      thumbPath: khangThumb,
      shotPath: khangShot,
      attachPath: khangAttach,
    });

    createWorkCalls = 0;
    updateWorkCalls = 0;
    deleteWorkCalls = 0;
    lastUpdatedWorkId = "";

    const cap02aRes = await upsertClassSpckViaApi({
      classId: gi34ClassCode,
      sessionNumber: 14,
      studentIds: [khangId],
      lmsClassIdOverride: gi34LmsId,
      graphqlEndpoint: gqlUrl,
      uploadEndpoint: uploadUrl,
    });

    assert.strictEqual(createWorkCalls, 0, "CAP20-02A: TUYỆT ĐỐI không được gọi CreateStudentWork (0 bản trùng #22)!");
    assert.strictEqual(updateWorkCalls, 1, "CAP20-02A: phải tái sử dụng & gọi UpdateStudentWork đúng 1 lần trên mục #21");
    assert.strictEqual(lastUpdatedWorkId, existingKhangWorkId, "CAP20-02A: phải cập nhật đúng ID 6b1d3d0a7ec36658d7ca0d30");
    assert.strictEqual(cap02aRes.verifiedCount, 1);
    assert.strictEqual(cap02aRes.failedCount, 0);
    assert.strictEqual(cap02aRes.results[0]?.reusedExistingItem01, true);
    assert.strictEqual(cap02aRes.results[0]?.clickedAddSpckButton, false);

    const activeKhang02a = studentWorksDb.filter(
      (w) =>
        w.classId === gi34LmsId &&
        w.classSessionId === gi34Slot14 &&
        w.studentId === khangId &&
        !isLmsStudentWorkDeleted(w)
    );
    assert.strictEqual(activeKhang02a.length, 1, "CAP20-02A: tổng bản ghi hoạt động của Khang ở B14 phải === 1");
    assert.strictEqual(activeKhang02a[0].id, existingKhangWorkId);
    assert.strictEqual(
      spckSessionRepo.findOne(gi34ClassCode, khangId, 14)?.lastVerifiedLmsWorkId,
      existingKhangWorkId
    );

    // Sub-case 2B: Re-approve IDENTICAL content & retry -> MUST fast-skip (Create === 0, Update === 0!)
    prepareAndApproveSpck({
      classId: gi34ClassCode,
      studentId: khangId,
      fullName: "Võ Hải Nhật Khang",
      sessionNumber: 14,
      title: updatedTitle02,
      comment: updatedComment02,
      folderPath: khangDir,
      thumbPath: khangThumb,
      shotPath: khangShot,
      attachPath: khangAttach,
    });

    createWorkCalls = 0;
    updateWorkCalls = 0;
    deleteWorkCalls = 0;

    const cap02bRes = await upsertClassSpckViaApi({
      classId: gi34ClassCode,
      sessionNumber: 14,
      studentIds: [khangId],
      lmsClassIdOverride: gi34LmsId,
      graphqlEndpoint: gqlUrl,
      uploadEndpoint: uploadUrl,
    });

    assert.strictEqual(createWorkCalls, 0, "CAP20-02B: retry khớp 100% phải CreateStudentWork === 0");
    assert.strictEqual(updateWorkCalls, 0, "CAP20-02B: retry khớp 100% phải fast-skip UpdateStudentWork === 0");
    assert.strictEqual(deleteWorkCalls, 0);
    assert.strictEqual(cap02bRes.verifiedCount, 1);
    assert.strictEqual(cap02bRes.failedCount, 0);
    assert.strictEqual(cap02bRes.results[0]?.reusedExistingItem01, true);
    assert.strictEqual(
      studentWorksDb.filter(
        (w) =>
          w.classId === gi34LmsId &&
          w.classSessionId === gi34Slot14 &&
          w.studentId === khangId &&
          !isLmsStudentWorkDeleted(w)
      ).length,
      1,
      "CAP20-02B: vẫn phải duy trì đúng 1 bài hoạt động duy nhất cho Khang ở B14"
    );
    assert.strictEqual(
      spckSessionRepo.findOne(gi34ClassCode, khangId, 14)?.lastVerifiedLmsWorkId,
      existingKhangWorkId
    );
    console.log("  -> PASS [CAP20-02].");

    // =========================================================================
    // [CAP20-03] lmsHttpClient.findAllStudentWorks: 25-student single session,
    //            18 soft-deleted + 5 active = 23 in Session 14, GI34 21/21, & fail-closed
    // =========================================================================
    console.log(
      "\n[CAP20-03] Kiểm tra lmsHttpClient.findAllStudentWorks fan-out (25 HS/1 buổi, 18 soft-deleted + 5 active, GI34 21/21, & fail-closed)..."
    );

    // Route singleton `lmsHttpClient` requests strictly to our local 20-cap mock GraphQL server
    setLmsHttpTransportForTest(async ({ url, method, headers, body, timeoutMs }) => {
      const parsedUrl = new URL(url);
      if (parsedUrl.hostname !== "lms-api.mindx.edu.vn" && parsedUrl.hostname !== "127.0.0.1") {
        throw new Error(`Blocked unexpected outbound host in isolated CAP20 test: ${url}`);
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

    // Sub-case 3A: 25 students in Session 14 alone + 5 works in Session 12 = 30 active works
    const big25Slot12 = slotIdOf(big25LmsId, 12);
    const big25Slot13 = slotIdOf(big25LmsId, 13);
    const big25Slot14 = slotIdOf(big25LmsId, 14);
    for (let i = 0; i < 5; i++) {
      studentWorksDb.push(
        makeMockWork({
          classId: big25LmsId,
          sessionNumber: 12,
          studentId: big25Students[i].id,
          title: `Big25 S12 #${i + 1}`,
        })
      );
    }
    for (let i = 0; i < 25; i++) {
      studentWorksDb.push(
        makeMockWork({
          classId: big25LmsId,
          sessionNumber: 14,
          studentId: big25Students[i].id,
          title: `Big25 S14 #${i + 1}`,
        })
      );
    }

    findAllWorksLog.length = 0;
    const big25Res = await lmsHttpClient.findAllStudentWorks("ADMIN", big25LmsId, {
      classSessionIds: [big25Slot12, big25Slot13, big25Slot14],
      studentIds: big25Students.map((s) => s.id),
    });
    assert.strictEqual(big25Res.error, undefined, `CAP20-03A error: ${big25Res.error}`);
    assert.ok(Array.isArray(big25Res.works), "CAP20-03A: works phải là mảng");
    const big25Ids = big25Res.works!.map((w: any) => String(w.id));
    assert.strictEqual(
      new Set(big25Ids).size,
      big25Ids.length,
      "CAP20-03A: kết quả trả về phải khử trùng tuyệt đối theo id"
    );
    assert.strictEqual(big25Res.works!.length, 30, `CAP20-03A: phải lấy đủ 30/30 bài, thực tế=${big25Res.works!.length}`);
    const big25S14Active = big25Res.works!.filter(
      (w: any) => w.classSessionId === big25Slot14 && !isLmsStudentWorkDeleted(w)
    );
    assert.strictEqual(
      big25S14Active.length,
      25,
      `CAP20-03A: riêng Buổi 14 phải lấy đủ 25/25 học viên, thực tế=${big25S14Active.length}`
    );
    // Verify student #25 (index 24) is present
    assert.ok(
      big25S14Active.some((w: any) => w.studentId === big25Students[24].id),
      "CAP20-03A: phải chứa bài của học viên #25 trong Buổi 14"
    );
    assert.ok(
      findAllWorksLog.some((e) => e.classId === big25LmsId && e.classSessionId === big25Slot14 && Boolean(e.studentId)),
      "CAP20-03A: khi Buổi 14 chạm ngưỡng 20, bắt buộc phải fan-out theo studentId"
    );

    // Sub-case 3B: 18 soft-deleted + 5 active = 23 works in Session 14 ALONE
    // Seed 18 soft-deleted FIRST so the raw 20-item slice contains 18 deleted + only 2 active (hiding 3 active works!)
    const softDelSlot14 = slotIdOf(softDelLmsId, 14);
    for (let i = 0; i < 18; i++) {
      const stu = softDelStudents[i % 5]; // students 1..5 had old deleted submissions
      studentWorksDb.push(
        makeMockWork({
          classId: softDelLmsId,
          sessionNumber: 14,
          studentId: stu.id,
          title: `Deleted Draft #${i + 1}`,
          isDeleted: "true",
        })
      );
    }
    const expectedActiveSoftDelIds: string[] = [];
    for (let i = 5; i < 10; i++) {
      const w = makeMockWork({
        classId: softDelLmsId,
        sessionNumber: 14,
        studentId: softDelStudents[i].id,
        title: `Active Work #${i + 1}`,
        isDeleted: "false",
      });
      expectedActiveSoftDelIds.push(w.id);
      studentWorksDb.push(w);
    }

    findAllWorksLog.length = 0;
    const softDelRes = await lmsHttpClient.findAllStudentWorks("TEACHER", softDelLmsId, {
      classSessionIds: [softDelSlot14],
      studentIds: softDelStudents.map((s) => s.id),
    });
    assert.strictEqual(softDelRes.error, undefined, `CAP20-03B error: ${softDelRes.error}`);
    assert.ok(Array.isArray(softDelRes.works), "CAP20-03B: works phải là mảng");
    const softDelActive = softDelRes.works!.filter((w: any) => !isLmsStudentWorkDeleted(w));
    assert.strictEqual(
      softDelActive.length,
      5,
      `CAP20-03B: phải lấy đủ 5/5 bài hoạt động bị 18 bản ghi soft-deleted đẩy quá ngưỡng 20, thực tế=${softDelActive.length}`
    );
    for (const expectedId of expectedActiveSoftDelIds) {
      assert.ok(
        softDelActive.some((w: any) => w.id === expectedId),
        `CAP20-03B: thiếu bài hoạt động ${expectedId}`
      );
    }
    const softDelAllIds = softDelRes.works!.map((w: any) => String(w.id));
    assert.strictEqual(
      new Set(softDelAllIds).size,
      softDelAllIds.length,
      "CAP20-03B: phải khử trùng sạch theo id"
    );
    assert.strictEqual(softDelRes.works!.length, 23, "CAP20-03B: tổng bản ghi (18 xóa + 5 hoạt động) phải đủ 23/23");

    // Sub-case 3C: Exact 21-item VT-C4K-GI34 (both with classSessionIds+studentIds and studentIds-only)
    const gi34AllBySlots = await lmsHttpClient.findAllStudentWorks("ADMIN", gi34LmsId, {
      classSessionIds: [gi34Slot12, gi34Slot13, gi34Slot14],
      studentIds: gi34Students.map((s) => s.id),
    });
    assert.strictEqual(gi34AllBySlots.error, undefined);
    assert.strictEqual(gi34AllBySlots.works?.length, 21, "CAP20-03C: phải đọc đủ 21/21 bài của VT-C4K-GI34");
    assert.ok(
      gi34AllBySlots.works?.some((w: any) => w.id === existingKhangWorkId && w.classSessionId === gi34Slot14),
      "CAP20-03C: phải đọc thấy mục #21 của Võ Hải Nhật Khang"
    );

    const gi34AllByStudentsOnly = await lmsHttpClient.findAllStudentWorks("TEACHER", gi34LmsId, {
      studentIds: gi34Students.map((s) => s.id),
    });
    assert.strictEqual(gi34AllByStudentsOnly.error, undefined);
    assert.strictEqual(
      gi34AllByStudentsOnly.works?.length,
      21,
      "CAP20-03C: truyền mỗi studentIds (không có classSessionIds) cũng phải lấy đủ 21/21 bài"
    );

    // Sub-case 3D: Fail-closed when ONE fan-out sub-query returns GraphQL error OR HTTP 500
    const poisonStudentId = big25Students[14].id; // student #15
    failFindAllWorksMatcher = (v) =>
      v.classId === big25LmsId && v.studentId === poisonStudentId
        ? { kind: "graphql", message: "Simulated GraphQL sub-query outage on student #15" }
        : null;
    const failGqlRes = await lmsHttpClient.findAllStudentWorks("ADMIN", big25LmsId, {
      classSessionIds: [big25Slot12, big25Slot13, big25Slot14],
      studentIds: big25Students.map((s) => s.id),
    });
    assert.strictEqual(
      failGqlRes.works,
      null,
      `CAP20-03D (GraphQL error): phải fail-closed trả works === null (không trả mảng thiếu!), thực tế=${JSON.stringify(failGqlRes)}`
    );
    assert.ok(
      typeof failGqlRes.error === "string" && failGqlRes.error.includes("student #15"),
      `CAP20-03D (GraphQL error): phải trả thông điệp lỗi rõ ràng, thực tế=${failGqlRes.error}`
    );

    // Also test HTTP 500 network/upstream failure on one fan-out sub-query
    failFindAllWorksMatcher = (v) =>
      v.classId === big25LmsId && v.studentId === big25Students[15].id
        ? { kind: "http500", message: "Simulated HTTP 500 upstream failure on student #16" }
        : null;
    let http500FailedClosed = false;
    try {
      const failHttpRes = await lmsHttpClient.findAllStudentWorks("ADMIN", big25LmsId, {
        classSessionIds: [big25Slot12, big25Slot13, big25Slot14],
        studentIds: big25Students.map((s) => s.id),
      });
      assert.strictEqual(
        failHttpRes.works,
        null,
        `CAP20-03D (HTTP 500): phải fail-closed trả works === null, thực tế=${JSON.stringify(failHttpRes)}`
      );
      assert.ok(Boolean(failHttpRes.error), "CAP20-03D (HTTP 500): phải có error");
      http500FailedClosed = true;
    } catch (err: any) {
      assert.ok(
        /500|upstream|Simulated/i.test(String(err?.message || "")),
        `CAP20-03D (HTTP 500): lỗi ném ra phải phản ánh HTTP 500, thực tế=${err?.message}`
      );
      http500FailedClosed = true;
    }
    assert.strictEqual(http500FailedClosed, true);
    failFindAllWorksMatcher = null;

    // Restore normal Node loopback transport before [CAP20-04]
    setLmsHttpTransportForTest(null);
    console.log("  -> PASS [CAP20-03].");

    // =========================================================================
    // [CAP20-04] clearSessionSpckViaApi on Item #21+ (Targeted & Whole-Session 22 Students)
    // =========================================================================
    console.log(
      "\n[CAP20-04] Kiểm tra clearSessionSpckViaApi cho mục #21+ (xóa đích danh 1 HS & xóa cả Buổi 14 lớp 22 HS + Read-after-Write)..."
    );

    // Sub-case 4A: Targeted single-student delete on item #21 (Khang on VT-C4K-GI34)
    deleteWorkCalls = 0;
    const del4a = await clearSessionSpckViaApi({
      classId: gi34ClassCode,
      sessionNumber: 14,
      studentIds: [khangId],
      lmsClassIdOverride: gi34LmsId,
      graphqlEndpoint: gqlUrl,
    });
    assert.strictEqual(del4a.deletedCount, 1, `CAP20-04A: phải xóa đúng 1 bài (mục #21), thực tế=${del4a.deletedCount}`);
    assert.strictEqual(deleteWorkCalls, 1);
    assert.strictEqual(
      studentWorksDb.filter(
        (w) =>
          w.classId === gi34LmsId &&
          w.classSessionId === gi34Slot14 &&
          w.studentId === khangId &&
          !isLmsStudentWorkDeleted(w)
      ).length,
      0,
      "CAP20-04A: mục #21 của Khang ở Buổi 14 phải đã bị xóa sạch"
    );
    assert.strictEqual(
      studentWorksDb.filter((w) => w.classId === gi34LmsId && !isLmsStudentWorkDeleted(w)).length,
      20,
      "CAP20-04A: 20 bài còn lại (S12/S13 + 6 bạn B14) phải còn nguyên vẹn!"
    );
    assert.strictEqual(
      spckSessionRepo.findOne(gi34ClassCode, khangId, 14)?.lastVerifiedLmsWorkId ?? null,
      null,
      "CAP20-04A: lịch sử SQLite Buổi 14 của Khang (lastVerifiedLmsWorkId) phải được dọn sạch sau khi xóa"
    );

    // Sub-case 4B: Whole-session delete in a 22-student session (22 active works on B14 + 5 on B13)
    const del22Slot13 = slotIdOf(del22LmsId, 13);
    const del22Slot14 = slotIdOf(del22LmsId, 14);
    function seedDel22Works(): string[] {
      for (let i = studentWorksDb.length - 1; i >= 0; i--) {
        if (studentWorksDb[i].classId === del22LmsId) {
          studentWorksDb.splice(i, 1);
        }
      }
      // 5 active works on Session 13 (must NOT be touched!)
      for (let i = 0; i < 5; i++) {
        studentWorksDb.push(
          makeMockWork({
            classId: del22LmsId,
            sessionNumber: 13,
            studentId: del22Students[i].id,
            title: `Del22 S13 #${i + 1}`,
          })
        );
      }
      // 22 active works on Session 14 (exceeds the 20-item cap within a SINGLE session!)
      const s14Ids: string[] = [];
      for (let i = 0; i < 22; i++) {
        const w = makeMockWork({
          classId: del22LmsId,
          sessionNumber: 14,
          studentId: del22Students[i].id,
          title: `Del22 S14 #${i + 1}`,
        });
        s14Ids.push(w.id);
        studentWorksDb.push(w);
      }
      return s14Ids;
    }

    seedDel22Works();
    // Sub-case 4B-1 (A2 field-aware honesty): Current production GraphQL queries do NOT receive
    // server totals (`pagination.total` / `numberOfStudents` do not exist on real MindX LMS).
    // Untargeted whole-session delete on a 22-work class MUST fail closed before the first delete!
    deleteWorkCalls = 0;
    await assert.rejects(
      () =>
        clearSessionSpckViaApi({
          classId: del22ClassCode,
          sessionNumber: 14,
          lmsClassIdOverride: del22LmsId,
          graphqlEndpoint: gqlUrl,
        }),
      /không cung cấp tổng số bản ghi độc lập|chọn xóa đích danh|Read-after-Write/i,
      "CAP20-04B (untargeted): khi truy vấn thật không có total/numberOfStudents và chạm trần 20, xóa cả buổi phải dừng fail-closed!"
    );
    assert.strictEqual(deleteWorkCalls, 0, "CAP20-04B (untargeted): 0 DeleteStudentWork khi fail-closed!");
    assert.strictEqual(
      studentWorksDb.filter(
        (w) => w.classId === del22LmsId && w.classSessionId === del22Slot14 && !isLmsStudentWorkDeleted(w)
      ).length,
      22,
      "CAP20-04B (untargeted): cả 22 bài phải còn nguyên vẹn"
    );

    // Sub-case 4B-2: Targeted multi-student delete (`studentIds` explicit) deletes all 22/22 cleanly!
    const del4b = await clearSessionSpckViaApi({
      classId: del22ClassCode,
      sessionNumber: 14,
      studentIds: del22Students.map((s) => s.id),
      lmsClassIdOverride: del22LmsId,
      graphqlEndpoint: gqlUrl,
    });
    assert.strictEqual(
      del4b.deletedCount,
      22,
      `CAP20-04B: xóa đích danh đủ 22 HS Buổi 14 phải xóa đủ 22/22 bài (kể cả #21 & #22), thực tế=${del4b.deletedCount}`
    );
    assert.strictEqual(deleteWorkCalls, 22);
    assert.strictEqual(
      studentWorksDb.filter(
        (w) => w.classId === del22LmsId && w.classSessionId === del22Slot14 && !isLmsStudentWorkDeleted(w)
      ).length,
      0,
      "CAP20-04B: Buổi 14 phải còn đúng 0 bài hoạt động"
    );
    assert.strictEqual(
      studentWorksDb.filter(
        (w) => w.classId === del22LmsId && w.classSessionId === del22Slot13 && !isLmsStudentWorkDeleted(w)
      ).length,
      5,
      "CAP20-04B: 5 bài ở Buổi 13 tuyệt đối không được bị xóa!"
    );

    // Sub-case 4C: Post-delete Read-after-Write fail-closed when item #22 survives deletion
    // (hidden behind 21 soft-deleted works in Session 14!)
    const seeded4cIds = seedDel22Works();
    const stubbornWork22Id = seeded4cIds[21];
    ignoreDeleteWorkIds.add(stubbornWork22Id);
    try {
      await assert.rejects(
        () =>
          clearSessionSpckViaApi({
            classId: del22ClassCode,
            sessionNumber: 14,
            studentIds: del22Students.map((s) => s.id),
            lmsClassIdOverride: del22LmsId,
            graphqlEndpoint: gqlUrl,
          }),
        /Read-after-Write/i,
        "CAP20-04C: khi mục #22 không bị xóa (ẩn sau 21 mục soft-deleted), post-delete Read-after-Write bắt buộc phải phát hiện và fail-closed!"
      );
    } finally {
      ignoreDeleteWorkIds.delete(stubbornWork22Id);
    }
    console.log("  -> PASS [CAP20-04].");

    console.log("\n=== ALL [CAP20-01..04] TESTS PASSED 100%! ===");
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
