/**
 * KIỂM THỬ TỰ ĐỘNG PHẦN 2 (`v3.8.9`) — ROBOTICS SPCK 3 BUỔI (1A) & PURE-NODE LMS WRITE API OVERWRITE (2A)
 *
 * Chạy 100% cô lập trong `os.tmpdir()` với mock HTTP server `/api/v1/resources` + `/graphql` trên `127.0.0.1:0`
 * — KHÔNG chạm dữ liệu thật trong `data/` hay gọi mạng MindX thật.
 *
 * Các nhóm kiểm thử:
 * - [ROB389-01] Scanner Robotics (`VT-ROB-ARMA13`): tách riêng ảnh chân dung làm `Thumbnail *`, chấp nhận 0 ảnh chụp Robot
 *               (`screenshots = []`) cho cả Buổi 12/13/14 không cảnh báo, nhận file gốc `.iqblocks/.goblocks/.vexblocks/.v5blocks/.v5python/.ino/.c/.cpp/.h`
 *               không đóng gói thừa `_robotics_package.zip`, vẫn gói `.ev3/.llsp3`, bỏ qua auto-screenshotter app Coding.
 * - [ROB389-02] `resolveRoboticsAwardRankGrade` (`1/2/3/5/0`), `formatRoboticsAwardRankingHtmlForLms` (giữ bản tự viết hoặc tự sinh 3 gạch),
 *               tương thích ngược `computeSession14EvalHash` khi `awardRankGrade` rỗng, và lưu/lọc qua `session14EvalRepo`.
 * - [API389-03] `uploadFileToMindxResources` (multipart `"files"` + SHA-256 `lmsResourceCacheRepo` `0` hit lần 2 + `assertPathAllowed`).
 * - [API389-04] `upsertClassSpckViaApi` qua 3 buổi (Buổi 12 Create -> Buổi 13 Create -> Buổi 12 Overwrite Item 01 không truyền `classSessionNumber` trong inner payload
 *               + dọn Item 02 trùng trên Buổi 12 mà không đụng Buổi 13 -> chạy lại giống hệt fast-skip `0` mutation -> `clearSessionSpck` chỉ xóa Buổi 12)
 *               + bắt lỗi Read-after-Write tamper (`FAILED`).
 * - [API389-05] `uploadSession14EvalViaApi` cho cả Robotics (`ARMA13` ID thứ 9 tuỳ biến + `Demo2024 | ROB` + mục `665e8440181e0e47f6c654c1` số `0..5` + HTML + `studentLetters`)
 *               lẫn Coding, và khóa bảo vệ `studentLetters.status === "APPROVED"` (giữ nguyên thư, vẫn xác minh bảng ĐNL/Demo).
 * - [API389-06] Công tắc `MINDX_LMS_API_WRITE=false` & Fallback tự động sang Playwright khi `/api/v1/resources` lỗi HTTP 502,
 *               cấm fallback khi lỗi vượt trần điểm / vi phạm `assertPathAllowed`.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v389-rob-api-"));
const configDir = path.join(tmpRoot, "config");
const tokenDir = path.join(tmpRoot, "tokens");
const spckRoot = path.join(tmpRoot, "spck_projects");
fs.mkdirSync(configDir, { recursive: true });
fs.mkdirSync(tokenDir, { recursive: true });
fs.mkdirSync(spckRoot, { recursive: true });

(process.env as Record<string, string | undefined>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = path.join(tmpRoot, "mindx_v389_test.db");
process.env.MINDX_CONFIG_DIR = configDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tmpRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(configDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = path.join(tmpRoot, "role-state");
process.env.MINDX_LMS_TOKEN_DIR = tokenDir;
process.env.ALLOWED_LOCAL_DIRS = `${tmpRoot};${path.join(process.cwd(), "data")}`;
process.env.MINDX_ALLOW_TEST_HOSTS = "1";
process.env.LMS_USERNAME = "teacher.rob@mindx.net.vn";
process.env.LMS_PASSWORD = "DummyRobPassword#389";
process.env.TEACHING_USERNAME = "teacher.rob";
process.env.TEACHING_PASSWORD = "DummyRobPassword#389";

const MINIMAL_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function makeJwt(email: string): string {
  const h = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
  const p = Buffer.from(
    JSON.stringify({ email, exp: Math.floor(Date.now() / 1000) + 7200, user_id: "uid_t" })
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

async function main() {
  console.log("=== TEST PART 2 v3.8.9 (ROBOTICS SPCK 1A + LMS WRITE API 2A) ===");

  fs.writeFileSync(
    path.join(tokenDir, "lms_token_teacher.json"),
    JSON.stringify({
      role: "TEACHER",
      username: "teacher.rob@mindx.net.vn",
      email: "teacher.rob@mindx.net.vn",
      userId: "uid_t",
      firebaseApiKey: "AIzaDummy389",
      idToken: makeJwt("teacher.rob@mindx.net.vn"),
      refreshToken: "refresh_t",
      expiresAtMs: Date.now() + 3600_000,
      updatedAt: new Date().toISOString(),
    }),
    "utf8"
  );

  // Mock LMS GraphQL + MindX Resource CDN Server on 127.0.0.1:0
  let resourceUploadCalls = 0;
  let forceResourceUploadErrorStatus = 0;
  let forceCreateWorkErrorStatus = 0;
  let tamperNextStudentWorkRead = false;
  let createWorkCalls = 0;
  let updateWorkCalls = 0;
  let deleteWorkCalls = 0;
  let updateSlotCommentCalls = 0;
  let lastUpdateSlotCommentPayload: any = null;
  let createLetterCalls = 0;
  let updateLetterCalls = 0;
  let lastUpdateWorkPayload: any = null;

  const studentWorksDb: any[] = [];
  const lettersDb = new Map<string, any>();
  const mockClassesDb = new Map<string, any>();

  function seedMockClass(params: {
    lmsClassId: string;
    classCode: string;
    isRobotics: boolean;
    custom9thRateId?: string;
    students: Array<{ id: string; fullName: string }>;
  }) {
    const slots: any[] = [];
    for (let sn = 1; sn <= 14; sn++) {
      slots.push({
        _id: `${params.lmsClassId}_slot_${sn}`,
        index: sn - 1,
        summary: "",
        homework: `<p>Homework Buổi ${sn}</p>`,
        studentAttendance: params.students.map((stu) => ({
          _id: `${params.lmsClassId}_sa_${sn}_${stu.id}`,
          status: "ATTENDED",
          comment: "",
          student: { id: stu.id, fullName: stu.fullName },
          commentByAreas: [],
        })),
      });
    }

    const rateAreas = [
      { id: "665e7d33181e0e47f6c63768", name: "[ĐNL] Kiến thức học viên tự học", type: "RATE" },
      { id: "668d69d8e71f90e7630ce16c", name: "[ĐNL] Kiến thức học viên đã được học tại lớp", type: "RATE" },
      { id: "668e2e7de71f90e7630d4316", name: "[ĐNL] Kỹ năng giao tiếp, hợp tác", type: "RATE" },
      { id: "668e5146e71f90e7630da552", name: "[ROB-ĐNL] Kỹ năng sử dụng máy tính", type: "RATE" },
      { id: "668e5005e71f90e7630da316", name: "[ROB-ĐNL] Kỹ năng giải quyết vấn đề", type: "RATE" },
      { id: "668e50ade71f90e7630da4b2", name: "[ROB-ĐNL] Tư duy sáng tạo mô hình", type: "RATE" },
      { id: "668e49ebe71f90e7630d9433", name: "Tư duy máy tính, tư duy thuật toán.ROB.ĐNL2024", type: "RATE" },
      { id: "668e2f5be71f90e7630d44c1", name: "[ĐNL] Thái độ luyện tập về nhà", type: "RATE" },
      {
        id: params.custom9thRateId || "668e2eaee71f90e7630d434f",
        name: "[ĐNL] Thái độ học tập trên lớp",
        type: "RATE",
      },
    ];
    if (params.isRobotics) {
      rateAreas.push({
        id: "665e8440181e0e47f6c654c1",
        name: "Xếp hạng học viên trên lớp",
        type: "CONTENT",
      });
    }

    mockClassesDb.set(params.lmsClassId, {
      id: params.lmsClassId,
      name: params.classCode,
      status: "RUNNING",
      course: { id: `c_${params.classCode}`, name: params.isRobotics ? "ARM A" : "CSI", shortName: params.classCode },
      centre: { id: "644346f794300678908f79bc" },
      courseProcesses: [
        {
          id: `cp_${params.classCode}`,
          name: params.isRobotics ? "ARM A Process" : "CSI Process",
          finalSession: {
            demoScore: {
              id: `demo_${params.classCode}`,
              commentAreas: [
                {
                  id: params.isRobotics ? "66c810fc6ae1a9fab63875fd" : "665e88ae181e0e47f6c65642",
                  name: params.isRobotics ? "Demo2024 | ROB" : "Demo2024 | CODING",
                  demoDetails: params.isRobotics
                    ? [
                        { id: "rb_1", title: "Tư duy máy tính, tư duy thuật toán", score: 1.25 },
                        { id: "rb_2", title: "Tư duy sáng tạo", score: 0.75 },
                        { id: "rb_3", title: "Kỹ năng giao tiếp, hợp tác", score: 1.0 },
                        { id: "rb_4", title: "Kỹ năng sử dụng máy tính", score: 0.5 },
                        { id: "rb_5", title: "Kỹ năng giải quyết vấn đề", score: 1.5 },
                      ]
                    : [
                        { id: "cd_1", title: "Tư duy máy tính, tư duy thuật toán", score: 2.0 },
                        { id: "cd_2", title: "Tư duy sáng tạo", score: 0.5 },
                        { id: "cd_3", title: "Kỹ năng giao tiếp, hợp tác", score: 0.5 },
                        { id: "cd_4", title: "Giải quyết vấn đề", score: 1.0 },
                        { id: "cd_5", title: "Kỹ năng sử dụng máy tính", score: 1.0 },
                      ],
                },
              ],
            },
            finalEvaluations: [
              {
                id: `fe_${params.classCode}`,
                title: "Final Evaluation",
                commentAreas: rateAreas,
              },
            ],
          },
        },
      ],
      students: params.students.map((s) => ({ activeInClass: true, student: s })),
      slots,
    });
  }

  seedMockClass({
    lmsClassId: "68a10000000000000000aa13",
    classCode: "VT-ROB-ARMA13",
    isRobotics: true,
    custom9thRateId: "66cbdc2ba0e600ba2dc0493c",
    students: [
      { id: "68a100000000000000000001", fullName: "Nguyễn Bảo Nam" },
      { id: "68a100000000000000000002", fullName: "Trần Gia Huy" },
    ],
  });

  const server = http.createServer(async (req, res) => {
    const rawBody = await readRequestBody(req);

    if (req.url === "/api/v1/resources" && req.method === "POST") {
      resourceUploadCalls++;
      if (forceResourceUploadErrorStatus > 0) {
        res.writeHead(forceResourceUploadErrorStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Forced upstream upload outage" }));
        return;
      }
      const bodyStr = rawBody.toString("latin1");
      assert.ok(bodyStr.includes('name="files"'), 'Multipart payload must use field name="files"');
      const m = bodyStr.match(/filename="([^"]+)"/);
      const fname = m ? m[1] : `f_${resourceUploadCalls}.bin`;
      const hash = crypto.createHash("sha256").update(rawBody).digest("hex").slice(0, 8);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ link: `/uploads/${hash}_${fname}` }));
      return;
    }

    if (req.url === "/graphql" && req.method === "POST") {
      const parsed = JSON.parse(rawBody.toString("utf8") || "{}");
      const op = String(parsed.operationName || "");
      const vars = parsed.variables || {};

      if (op === "GetClassWriteContext" || op === "GetClassById") {
        const cls = mockClassesDb.get(String(vars.id || ""));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { classesById: cls || null } }));
        return;
      }

      if (op === "FindAllStudentWorks") {
        const cid = String(vars.classId || "");
        let list = studentWorksDb.filter((w) => w.classId === cid && !w.isDeleted);
        if (tamperNextStudentWorkRead) {
          tamperNextStudentWorkRead = false;
          list = list.map((w) => ({
            ...w,
            latestData: { ...w.latestData, title: "TAMPERED TITLE ON SERVER" },
          }));
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { findAllStudentWorks: { data: list } } }));
        return;
      }

      if (op === "CreateStudentWork") {
        createWorkCalls++;
        if (forceCreateWorkErrorStatus > 0) {
          res.writeHead(forceCreateWorkErrorStatus, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "Forced CreateStudentWork 502" }));
          return;
        }
        const p = vars.payload;
        const created = {
          id: `work_${studentWorksDb.length + 1}`,
          status: "SUBMITTED",
          studentId: p.studentId,
          classSessionId: p.classSessionId,
          classSessionNumber: p.classSessionNumber,
          classId: p.classId,
          version: 1,
          displayOrder: p.displayOrder ?? 0,
          isDeleted: false,
          latestData: String(p.latestData?.title || "").includes("Xe Tamper")
            ? { ...p.latestData, title: "TAMPERED TITLE ON SERVER" }
            : p.latestData,
        };
        studentWorksDb.push(created);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { studentWorks: { create: created } } }));
        return;
      }

      if (op === "UpdateStudentWork") {
        updateWorkCalls++;
        lastUpdateWorkPayload = vars.payload;
        const target = studentWorksDb.find((w) => w.id === vars.payload?.id);
        assert.ok(target, `StudentWork ${vars.payload?.id} must exist for UpdateStudentWork`);
        assert.strictEqual(
          Object.prototype.hasOwnProperty.call(vars.payload?.payload || {}, "classSessionNumber"),
          false,
          "UpdateStudentWorkCommand.payload MUST omit classSessionNumber per MindX Z1 schema!"
        );
        target.latestData = vars.payload.payload.latestData;
        target.displayOrder = vars.payload.payload.displayOrder ?? 0;
        target.version = (target.version || 1) + 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { studentWorks: { update: target } } }));
        return;
      }

      if (op === "DeleteStudentWork") {
        deleteWorkCalls++;
        const target = studentWorksDb.find((w) => w.id === vars.payload?.id);
        if (target) {
          target.isDeleted = true;
          target.status = "DELETED";
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { studentWorks: { del: { id: vars.payload?.id } } } }));
        return;
      }

      if (op === "UpdateSlotComment") {
        updateSlotCommentCalls++;
        const p = vars.payload;
        lastUpdateSlotCommentPayload = p;
        const cls = mockClassesDb.get(String(p.classId || ""));
        const slot = cls?.slots?.find((s: any) => s._id === p.slotId);
        if (slot) {
          if (p.summary !== undefined) slot.summary = p.summary;
          if (p.homework !== undefined) slot.homework = p.homework;
          if (p.studentComment) {
            const stuAtt = slot.studentAttendance.find(
              (a: any) => a._id === p.studentComment.studentAttendanceId
            );
            if (stuAtt) {
              stuAtt.comment = p.studentComment.content;
              stuAtt.commentByAreas = p.studentComment.byAreas;
            }
          }
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { classes: { updateSlotComment: cls } } }));
        return;
      }

      if (op === "GetEmailTemplates") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              emailTemplates: {
                data: [
                  {
                    id: "tpl_student_letter_01",
                    systemCode: "STUDENT_LETTER",
                    name: "Student Letter",
                    content:
                      "<p>Gửi {{student_name}} ({{class_name}})</p><div>{{learned_from_mindx}}</div><div>{{suggestions_from_mindx}}</div><div>{{future_direction}}</div>",
                    isActive: true,
                  },
                ],
              },
            },
          })
        );
        return;
      }

      if (op === "FindOneByCriteria") {
        const key = `${vars.payload?.classId_equals}:${vars.payload?.studentId_equals}`;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { findOneByCriteria: lettersDb.get(key) || null } }));
        return;
      }

      if (op === "CreateStudentLetters") {
        createLetterCalls++;
        const p = vars.payload;
        const key = `${p.classId}:${p.studentId}`;
        const rec = {
          id: `ltr_${createLetterCalls}`,
          studentId: p.studentId,
          classId: p.classId,
          status: "DRAFT",
          content: p.content,
          approvedContent: "",
          emailTemplateId: p.emailTemplateId,
          sourceContent: p.sourceContent,
          macros: p.macros,
        };
        lettersDb.set(key, rec);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { studentLetters: { create: rec } } }));
        return;
      }

      if (op === "UpdateStudentLetters") {
        updateLetterCalls++;
        const p = vars.payload;
        for (const [k, v] of lettersDb.entries()) {
          if (v.id === p.id) {
            v.content = p.content;
            v.macros = p.macros;
            v.sourceContent = p.sourceContent;
            lettersDb.set(k, v);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ data: { studentLetters: { update: v } } }));
            return;
          }
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ errors: [{ message: "Letter not found" }] }));
        return;
      }
    }

    res.writeHead(404);
    res.end("Not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  process.env.MINDX_LMS_RESOURCE_UPLOAD_URL = `${baseUrl}/api/v1/resources`;
  process.env.MINDX_LMS_API_URL = `${baseUrl}/graphql`;

  try {
    const sqliteMod = await import("../src/lib/db/sqlite");
    const scannerMod = await import("../src/lib/local-files/spck-scanner");
    const writeMod = await import("../src/lib/lms/lms-write-client");
    const spckUpMod = await import("../src/lib/playwright/spck-uploader");
    const s14UpMod = await import("../src/lib/playwright/session14-eval-uploader");
    const lmsClassStore = await import("../src/lib/lms/lms-class-id-store");

    const {
      classSessionRepo,
      computeSession14EvalHash,
      computeSpckContentHash,
      formatRoboticsAwardRankingHtmlForLms,
      lmsResourceCacheRepo,
      resolveRoboticsAwardRankGrade,
      session14EvalRepo,
      spckSessionRepo,
      spckUploadRepo,
      studentRepo,
    } = sqliteMod;
    const { scanStudentSpckFolderAsync } = scannerMod;
    const { isLmsApiWriteEnabled, isRecoverableLmsApiWriteError, uploadFileToMindxResources } = writeMod;
    const { SpckUploader } = spckUpMod;
    const { Session14EvalUploader } = s14UpMod;

    // Seed class & sessions 12..14
    const cls = "VT-ROB-ARMA13";
    fs.writeFileSync(
      process.env.MINDX_LMS_CLASS_IDS_PATH!,
      JSON.stringify(
        {
          [cls]: "68a10000000000000000aa13",
          "VT-CSI99": "68a20000000000000000cc99",
          "VT-C4K-PTB99": "68a30000000000000000bb99",
        },
        null,
        2
      ),
      "utf8"
    );
    for (const sn of [12, 13, 14]) {
      classSessionRepo.upsert({
        classId: cls,
        className: cls,
        sessionId: `${cls}_${sn}`,
        sessionNumber: sn,
        date: "2026-11-25",
      });
    }
    const stu1 = { classId: cls, studentId: "68a100000000000000000001", fullName: "Nguyễn Bảo Nam", isActive: 1 };
    const stu2 = { classId: cls, studentId: "68a100000000000000000002", fullName: "Trần Gia Huy", isActive: 1 };
    studentRepo.upsert(stu1);
    studentRepo.upsert(stu2);

    // -----------------------------------------------------------------------
    // [ROB389-01] Robotics Scanner (`1A`): portrait thumb separation, 0 photos valid, native files
    // -----------------------------------------------------------------------
    console.log("\n[ROB389-01] Kiểm tra scanner Robotics (tách chân dung Thumbnail, 0 ảnh Robot hợp lệ, file gốc .iqblocks/.v5python/.ino)...");
    const namDir = path.join(spckRoot, cls, "Nguyễn Bảo Nam");
    const ownerUploadsDir = path.join(namDir, "_spck_owner_uploads");
    fs.mkdirSync(ownerUploadsDir, { recursive: true });
    const portraitPath = path.join(ownerUploadsDir, "chan_dung_nam.png");
    fs.writeFileSync(portraitPath, MINIMAL_1X1_PNG);
    const iqFile = path.join(namDir, "XeTuHanh.iqblocks");
    const v5PyFile = path.join(namDir, "arm_controller.v5python");
    const inoFile = path.join(namDir, "sensor_read.ino");
    const ev3File = path.join(namDir, "legacy_bot.ev3");
    fs.writeFileSync(iqFile, '{"blocks":true}', "utf8");
    fs.writeFileSync(v5PyFile, "import vex\nprint('ok')\n", "utf8");
    fs.writeFileSync(inoFile, "void setup() {}\nvoid loop() {}\n", "utf8");
    const ev3Zip = new AdmZip();
    ev3Zip.addFile("Project.lvprojx", Buffer.from("<Project/>", "utf8"));
    fs.writeFileSync(ev3File, ev3Zip.toBuffer());

    for (const sn of [12, 13, 14] as const) {
      const scanned = await scanStudentSpckFolderAsync(namDir, "Nguyễn Bảo Nam", {
        classId: cls,
        isRobotics: true,
        allowStreamlitAutoRender: true,
      });
      assert.strictEqual(path.resolve(scanned.thumbnailPath), path.resolve(portraitPath), "Thumbnail phải là ảnh chân dung!");
      assert.deepStrictEqual(scanned.screenshots, [], `Buổi ${sn} Robotics không có ảnh Robot thì screenshots phải là [] (không nhét chân dung vào!)`);
      assert.strictEqual(
        scanned.warnings.some((w) => /ảnh|screenshot|thumbnail/i.test(w)),
        false,
        `Buổi ${sn} Robotics 0 ảnh Robot KHÔNG được cảnh báo thiếu ảnh!`
      );
      const attBases = scanned.attachments.map((p) => path.basename(p));
      assert.ok(attBases.includes("XeTuHanh.iqblocks"), ".iqblocks phải giữ nguyên không bọc _robotics_package.zip");
      assert.ok(attBases.includes("arm_controller.v5python"), ".v5python phải giữ nguyên");
      assert.ok(attBases.includes("sensor_read.ino"), ".ino phải giữ nguyên");
      assert.ok(
        attBases.some((b) => b.endsWith("_robotics_package.zip")),
        ".ev3 không hỗ trợ trực tiếp vẫn phải đóng gói vào _robotics_package.zip"
      );
    }
    // Sub-case 1d (F04): `_spck_owner_uploads/owner_*.png` teacher-uploaded robot gallery photos must stay in gallery and NOT steal Thumbnail *
    const ownerGalleryRobDir = path.join(spckRoot, "VT-ROB-ARMA13", "OwnerGalleryOnly");
    const ownerGalleryUploadsDir = path.join(ownerGalleryRobDir, "_spck_owner_uploads");
    fs.mkdirSync(ownerGalleryUploadsDir, { recursive: true });
    fs.copyFileSync(
      path.join(process.cwd(), "data", "config", "default-spck-thumbnail.png"),
      path.join(ownerGalleryUploadsDir, "owner_17325_0_robot_car.png")
    );
    const pkgOwnerGallery = await scanStudentSpckFolderAsync(ownerGalleryRobDir, "Phạm Minh Đức", {
      classId: "VT-ROB-ARMA13",
      isRobotics: true,
    });
    assert.ok(
      pkgOwnerGallery.thumbnailPath.endsWith("default-spck-thumbnail.png"),
      `F04: owner_* gallery photo KHÔNG được chiếm mất Thumbnail * (phải fallback Logo MindX)! Thực tế=${pkgOwnerGallery.thumbnailPath}`
    );
    assert.ok(
      pkgOwnerGallery.screenshots.some((p) => path.basename(p) === "owner_17325_0_robot_car.png"),
      `F04: owner_* robot photo trong _spck_owner_uploads phải được giữ lại trong screenshots gallery!`
    );

    console.log("  -> PASS ROB389-01.");

    // -----------------------------------------------------------------------
    // [ROB389-02] Numeric 0..5 Rank Grade, 3-bullet HTML helper & hash compatibility
    // -----------------------------------------------------------------------
    console.log("\n[ROB389-02] Kiểm tra resolveRoboticsAwardRankGrade (0..5), HTML 3 gạch & hash tương thích ngược...");
    assert.strictEqual(resolveRoboticsAwardRankGrade({ awardRank: 1, demoTotalScore: 4.5 }), 1);
    assert.strictEqual(resolveRoboticsAwardRankGrade({ awardRank: 2, demoTotalScore: 4.0 }), 2);
    assert.strictEqual(resolveRoboticsAwardRankGrade({ awardRank: 3, demoTotalScore: 3.5 }), 3);
    assert.strictEqual(resolveRoboticsAwardRankGrade({ awardRank: 4, demoTotalScore: 3.0 }), 5);
    assert.strictEqual(resolveRoboticsAwardRankGrade({ isAbsent: true, demoTotalScore: 0 }), 0);
    assert.strictEqual(
      resolveRoboticsAwardRankGrade({ manualGrade: 2, awardRank: 1, demoTotalScore: 4.5 }),
      2,
      "Chỉnh tay manualGrade=2 phải ưu tiên cao nhất!"
    );

    const autoHtml = formatRoboticsAwardRankingHtmlForLms({
      awardRanking: "Giải Nhất (4.25/5.0 điểm)",
      demoScores: { algorithm: 1.25, creativity: 0.75, communication: 1.0, computerSkills: 0.5, problemSolving: 0.75 },
      demoTotalScore: 4.25,
      demoJudgeNote: "Cơ cấu tay kẹp chắc chắn",
    });
    assert.ok(autoHtml.includes("Điểm mạnh của học viên:"));
    assert.ok(autoHtml.includes("Điểm cần cải thiện:"));
    assert.ok(autoHtml.includes("Lời khuyên:"));

    // Backward hash invariant when awardRankGrade is null vs undefined
    const hUndefined = computeSession14EvalHash({
      classId: "VT-CSI02",
      studentId: "S1",
      learnedFromMindx: "- **Điểm Demo:** 4 điểm\n- **Điểm Năng lực:** 4 điểm\nTot",
      suggestionsFromMindx: "Can ren",
      futureDirection: "Tiep tuc",
      awardRanking: "",
      awardRankGrade: undefined,
    });
    const hNull = computeSession14EvalHash({
      classId: "VT-CSI02",
      studentId: "S1",
      learnedFromMindx: "- **Điểm Demo:** 4 điểm\n- **Điểm Năng lực:** 4 điểm\nTot",
      suggestionsFromMindx: "Can ren",
      futureDirection: "Tiep tuc",
      awardRanking: "",
      awardRankGrade: null,
    });
    assert.strictEqual(hUndefined, hNull, "awardRankGrade=null phải cho cùng SHA-256 với undefined!");
    console.log("  -> PASS ROB389-02.");

    // -----------------------------------------------------------------------
    // [API389-03] uploadFileToMindxResources + SHA-256 cache + Path Allowlist
    // -----------------------------------------------------------------------
    console.log("\n[API389-03] Kiểm tra Upload CDN Resources, SHA-256 Cache 0-hit lần 2 & chặn Path Allowlist...");
    const up1 = await uploadFileToMindxResources(iqFile);
    assert.strictEqual(up1.fromCache, false);
    assert.ok(up1.url.startsWith(`${baseUrl}/uploads/`));
    const callsAfterFirst = resourceUploadCalls;
    const up2 = await uploadFileToMindxResources(iqFile);
    assert.strictEqual(up2.fromCache, true);
    assert.strictEqual(up2.url, up1.url);
    assert.strictEqual(resourceUploadCalls, callsAfterFirst, "Lần upload thứ 2 cùng SHA-256 bắt buộc phải đánh cache (0 HTTP call)!");

    const outsideSecretFile = path.join(os.tmpdir(), `outside_secret_${Date.now()}.txt`);
    fs.writeFileSync(outsideSecretFile, "secret", "utf8");
    try {
      await assert.rejects(
        () => uploadFileToMindxResources(outsideSecretFile),
        /allowlist|Không được phép/i
      );
    } finally {
      fs.unlinkSync(outsideSecretFile);
    }
    console.log("  -> PASS API389-03.");

    // -----------------------------------------------------------------------
    // [API389-04] 3-Session Isolation, Overwrite Item 01, Prune Duplicate Item 02, Fast-skip, Clear & Tamper Fail-closed
    // -----------------------------------------------------------------------
    console.log("\n[API389-04] Kiểm tra API Write SPCK đa buổi (Create, Overwrite Item 01, Dọn Item 02, Fast-skip, Clear & Tamper Check)...");
    process.env.MINDX_LMS_API_WRITE = "true";

    const approveStudentSession = (sn: 12 | 13, title: string, comment: string) => {
      const formattedTitle = `${title} (Buổi ${sn})`;
      const baseRec = {
        classId: cls,
        studentId: stu1.studentId,
        localFolderPath: namDir,
        matchScore: 1.0,
        isConfirmedByTeacher: 1,
        projectTitle: formattedTitle,
        baseProjectTitle: title,
        thumbnailPath: portraitPath,
        screenshotsJson: "[]",
        attachmentsJson: JSON.stringify([iqFile, v5PyFile]),
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
        teacherComment: comment,
        contentHash: "",
        status: "APPROVED" as const,
        approvedSessionNumber: sn,
      };
      const hash = computeSpckContentHash({
        ...baseRec,
        screenshotsJson: "[]",
        attachmentsJson: JSON.stringify([iqFile, v5PyFile]),
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
      });
      spckUploadRepo.upsert({ ...baseRec, contentHash: hash });
      spckSessionRepo.saveSessionDraft({
        classId: cls,
        studentId: stu1.studentId,
        sessionNumber: sn,
        localFolderPath: namDir,
        isConfirmedByTeacher: 1,
        projectTitle: formattedTitle,
        thumbnailPath: portraitPath,
        screenshotsJson: "[]",
        attachmentsJson: JSON.stringify([iqFile, v5PyFile]),
        youtubeUrlsJson: "[]",
        relatedLinksJson: "[]",
        teacherComment: comment,
        draftStatus: "APPROVED",
      });
      const apRes = spckSessionRepo.approveSessionDraft(cls, stu1.studentId, sn);
      assert.strictEqual(apRes.success, true, apRes.reason || "approveSessionDraft must succeed");
    };

    // 1) Session 12 -> CreateStudentWork
    approveStudentSession(12, "Xe Tự Hành V1", "- **Điểm mạnh:** Lắp ráp tốt Buổi 12.\n- **Điểm cần cải thiện:** Test thêm.\n- **Lời khuyên:** Cố gắng.");
    const s12CreateRes = await SpckUploader.uploadApprovedSpck({ classId: cls, sessionNumber: 12 });
    assert.strictEqual(s12CreateRes.verifiedCount, 1);
    assert.strictEqual(s12CreateRes.results[0].clickedAddSpckButton, true);
    assert.strictEqual(createWorkCalls, 1);

    // 2) Session 13 -> CreateStudentWork (separate slot!)
    approveStudentSession(13, "Xe Tự Hành V2", "- **Điểm mạnh:** Hoàn thiện Buổi 13.\n- **Điểm cần cải thiện:** Thuyết trình to.\n- **Lời khuyên:** Giỏi.");
    const s13CreateRes = await SpckUploader.uploadApprovedSpck({ classId: cls, sessionNumber: 13 });
    assert.strictEqual(s13CreateRes.verifiedCount, 1);
    assert.strictEqual(createWorkCalls, 2);

    // Inject stray duplicate Item 02 on Session 12 ONLY
    studentWorksDb.push({
      id: "work_dup_s12",
      status: "SUBMITTED",
      studentId: stu1.studentId,
      classSessionId: "68a10000000000000000aa13_slot_12",
      classSessionNumber: 12,
      classId: "68a10000000000000000aa13",
      displayOrder: 1,
      isDeleted: false,
      latestData: { title: "Duplicate Card 02", comment: "dup", thumbnail: "", videoUrls: [], imageUrl: [], attachmentUrls: [], relatedUrls: [] },
    });

    // 3) Re-approve & overwrite Session 12 -> MUST call UpdateStudentWork on Item 01 + DeleteStudentWork on duplicate Item 02, WITHOUT touching Session 13!
    approveStudentSession(12, "Xe Tự Hành V1 Sửa", "- **Điểm mạnh:** Đã cập nhật Buổi 12.\n- **Điểm cần cải thiện:** Đọc kỹ đề.\n- **Lời khuyên:** Tốt.");
    const s12UpdRes = await SpckUploader.uploadApprovedSpck({ classId: cls, sessionNumber: 12 });
    assert.strictEqual(s12UpdRes.verifiedCount, 1);
    assert.strictEqual(s12UpdRes.results[0].reusedExistingItem01, true);
    assert.strictEqual(updateWorkCalls, 1);
    assert.strictEqual(deleteWorkCalls, 1);
    assert.ok(lastUpdateWorkPayload?.id === "work_1", "Phải ghi đè đúng lên Item 01!");
    assert.strictEqual(
      studentWorksDb.some((w) => w.classSessionId === "68a10000000000000000aa13_slot_13" && !w.isDeleted && w.latestData.title.includes("Xe Tự Hành V2")),
      true,
      "Ghi đè Buổi 12 tuyệt đối không được chạm vào Buổi 13!"
    );

    // 4) Re-upload identical Session 12 -> fast-skip (`updateWorkCalls` stays 1!)
    approveStudentSession(12, "Xe Tự Hành V1 Sửa", "- **Điểm mạnh:** Đã cập nhật Buổi 12.\n- **Điểm cần cải thiện:** Đọc kỹ đề.\n- **Lời khuyên:** Tốt.");
    const s12FastRes = await SpckUploader.uploadApprovedSpck({ classId: cls, sessionNumber: 12 });
    assert.strictEqual(s12FastRes.verifiedCount, 1);
    assert.strictEqual(updateWorkCalls, 1, "Nội dung y hệt phải fast-skip 0 mutation!");

    // 5) Clear Session 12 only -> Session 13 must remain!
    await SpckUploader.clearSessionSpck({ classId: cls, sessionNumber: 12, studentIds: [stu1.studentId] });
    assert.strictEqual(
      studentWorksDb.filter((w) => w.classSessionId === "68a10000000000000000aa13_slot_12" && !w.isDeleted).length,
      0,
      "Buổi 12 phải bị xóa sạch!"
    );
    assert.strictEqual(
      studentWorksDb.filter((w) => w.classSessionId === "68a10000000000000000aa13_slot_13" && !w.isDeleted).length,
      1,
      "Xóa Buổi 12 KHÔNG được xóa Buổi 13!"
    );

    // 6) Read-after-Write tamper failure -> MUST mark FAILED (never VERIFIED)
    approveStudentSession(12, "Xe Tamper", "- **Điểm mạnh:** Tốt.\n- **Điểm cần cải thiện:** Cố thêm.\n- **Lời khuyên:** Tiếp tục.");
    tamperNextStudentWorkRead = true;
    const tamperRes = await SpckUploader.uploadApprovedSpck({ classId: cls, sessionNumber: 12 });
    assert.strictEqual(tamperRes.verifiedCount, 0);
    assert.strictEqual(tamperRes.failedCount, 1);
    assert.strictEqual(tamperRes.results[0].status, "FAILED");
    console.log("  -> PASS API389-04.");

    // -----------------------------------------------------------------------
    // [API389-05] Session 14 Eval Robotics (`ARMA13` dynamic 9th ID, `665e8440181e0e47f6c654c1`, APPROVED letter guard)
    // -----------------------------------------------------------------------
    console.log("\n[API389-05] Kiểm tra uploadSession14EvalViaApi Robotics (ID ĐNL #9 tuỳ biến, Xếp hạng số 0..5 + HTML, và khóa StudentLetter APPROVED)...");
    session14EvalRepo.saveDraft({
      classId: cls,
      studentId: stu1.studentId,
      competencyScores: {
        knowledgeInClass: 5,
        knowledgeSelfStudy: 5,
        skillCommunication: 4,
        skillComputerUse: 5,
        skillProblemSolving: 4,
        skillCreativity: 5,
        skillComputational: 5,
        attitudeHomework: 4,
        attitudeInClass: 5,
      },
      demoScores: {
        algorithm: 1.25,
        creativity: 0.75,
        communication: 1.0,
        computerSkills: 0.5,
        problemSolving: 1.25,
      },
      learnedFromMindx: "- **Điểm Demo:** 4.75 điểm\n- **Điểm Năng lực:** 4.67 điểm\nCon hoàn thành tốt.",
      suggestionsFromMindx: "Con cần luyện thêm thuyết trình.",
      futureDirection: "Tiếp tục Robotics ARM.",
      awardRanking: "Giải Nhất (4.75/5.0 điểm)",
      awardRankGrade: 1,
    });
    assert.strictEqual(session14EvalRepo.approveDraft(cls, stu1.studentId).success, true);

    // Pre-lock stu2 letter as APPROVED on LMS server to test guard!
    session14EvalRepo.saveDraft({
      classId: cls,
      studentId: stu2.studentId,
      demoScores: { algorithm: 1.0, creativity: 0.5, communication: 0.75, computerSkills: 0.5, problemSolving: 1.0 },
      learnedFromMindx: "- **Điểm Demo:** 3.75 điểm\n- **Điểm Năng lực:** 4 điểm\nCon chăm chỉ.",
      suggestionsFromMindx: "Rèn thêm thuật toán.",
      futureDirection: "Lên lớp tiếp theo.",
      awardRanking: "Giải Nhì (3.75/5.0 điểm)",
      awardRankGrade: 2,
    });
    assert.strictEqual(session14EvalRepo.approveDraft(cls, stu2.studentId).success, true);
    lettersDb.set(`68a10000000000000000aa13:${stu2.studentId}`, {
      id: "ltr_locked_s2",
      studentId: stu2.studentId,
      classId: "68a10000000000000000aa13",
      status: "APPROVED",
      content: "<p>Thư quản lý đã duyệt khóa</p>",
      approvedContent: "<p>Thư quản lý đã duyệt khóa</p>",
      emailTemplateId: "tpl_student_letter_01",
      sourceContent: "",
      macros: [],
    });

    const s14Res: any = await Session14EvalUploader.uploadApprovedEvaluations({
      classId: cls,
      classSummaryHtml: "<p>Tổng kết Buổi 14 lớp Robotics ARMA13 xuất sắc</p>",
      uploadClassSummary: true,
    });
    assert.strictEqual(s14Res.classSummaryVerified, true, "Summary Buổi 14 phải VERIFIED");
    assert.strictEqual(s14Res.verifiedCount, 2, `Cả 2 học viên phải VERIFIED, thực tế=${s14Res.verifiedCount}`);
    assert.strictEqual(createLetterCalls, 1, "Chỉ tạo studentLetter cho stu1 (stu2 bị khóa APPROVED không được ghi đè!)");
    assert.strictEqual(updateLetterCalls, 0, "stu2 có studentLetter APPROVED nên cấm gọi UpdateStudentLetters!");
    assert.ok(
      Array.isArray(s14Res.warnings) && s14Res.warnings.some((w: string) => w.includes("APPROVED")),
      "Phải ghi nhận cảnh báo không ghi đè thư APPROVED của quản lý!"
    );

    const verifiedSlot14 = mockClassesDb.get("68a10000000000000000aa13")!.slots[13];
    const stu1Att = verifiedSlot14.studentAttendance.find((a: any) => a.student.id === stu1.studentId);
    const custom9Area = stu1Att.commentByAreas.find((a: any) => a.commentAreaId === "66cbdc2ba0e600ba2dc0493c");
    assert.ok(custom9Area && custom9Area.grade === 5, "Phải điền đúng điểm attitudeInClass=5 vào ID thứ 9 tuỳ biến của ARMA13!");
    const awardArea = stu1Att.commentByAreas.find((a: any) => a.commentAreaId === "665e8440181e0e47f6c654c1");
    assert.ok(awardArea && awardArea.grade === 1, "Mục Xếp hạng Robotics phải mang grade=1 (Giải Nhất)!");
    assert.ok(String(awardArea.content || "").includes("Điểm mạnh của học viên:"));
    assert.ok(verifiedSlot14.homework.includes("Homework Buổi 14"), "Không được làm mất trường homework khi cập nhật Summary!");
    console.log("  -> PASS API389-05.");

    // -----------------------------------------------------------------------
    // [API389-06] Kill-switch MINDX_LMS_API_WRITE=false & Fallback Playwright vs Fail-closed
    // -----------------------------------------------------------------------
    console.log("\n[API389-06] Kiểm tra công tắc MINDX_LMS_API_WRITE=false & Fallback sang Playwright khi API upload lỗi 502...");
    process.env.MINDX_LMS_API_WRITE = "false";
    assert.strictEqual(isLmsApiWriteEnabled(), false, "MINDX_LMS_API_WRITE=false phải tắt API Write!");
    assert.strictEqual(isLmsApiWriteEnabled({ forcePlaywright: true }), false);

    assert.strictEqual(
      isRecoverableLmsApiWriteError(new Error("Score Cap: vượt quá trần tối đa")),
      false,
      "Lỗi vượt trần điểm cấm fallback im lặng sang Playwright!"
    );
    assert.strictEqual(
      isRecoverableLmsApiWriteError(new Error("Upstream HTTP 502 Bad Gateway")),
      true,
      "Lỗi HTTP 502 hạ tầng phải cho phép fallback sang Playwright!"
    );

    process.env.MINDX_LMS_API_WRITE = "true";
    // Test automatic fallback to Playwright when /api/v1/resources throws HTTP 502 BEFORE any mutation!
    const fallbackImgPath = path.join(ownerUploadsDir, "fallback_test.png");
    fs.copyFileSync(
      path.join(process.cwd(), "data", "config", "default-spck-thumbnail.png"),
      fallbackImgPath
    );
    const fallbackHash = computeSpckContentHash({
      classId: cls,
      studentId: stu2.studentId,
      localFolderPath: path.join(spckRoot, cls, "Trần Gia Huy"),
      projectTitle: "Robot Fallback (Buổi 12)",
      thumbnailPath: fallbackImgPath,
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "Tốt",
    });
    fs.mkdirSync(path.join(spckRoot, cls, "Trần Gia Huy"), { recursive: true });
    spckUploadRepo.upsert({
      classId: cls,
      studentId: stu2.studentId,
      localFolderPath: path.join(spckRoot, cls, "Trần Gia Huy"),
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Robot Fallback (Buổi 12)",
      baseProjectTitle: "Robot Fallback",
      thumbnailPath: fallbackImgPath,
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "Tốt",
      contentHash: fallbackHash,
      status: "APPROVED",
      approvedSessionNumber: 12,
    });
    spckSessionRepo.saveSessionDraft({
      classId: cls,
      studentId: stu2.studentId,
      sessionNumber: 12,
      localFolderPath: path.join(spckRoot, cls, "Trần Gia Huy"),
      isConfirmedByTeacher: 1,
      projectTitle: "Robot Fallback (Buổi 12)",
      thumbnailPath: fallbackImgPath,
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "Tốt",
      draftStatus: "APPROVED",
    });
    assert.strictEqual(spckSessionRepo.approveSessionDraft(cls, stu2.studentId, 12).success, true);

    forceResourceUploadErrorStatus = 502;
    const fakeCustomPageForFallback: any = {};

    const fbRes = await SpckUploader.uploadApprovedSpck({
      classId: cls,
      sessionNumber: 12,
      studentIds: [stu2.studentId],
      customPage: fakeCustomPageForFallback,
      skipNavigation: true,
      preferApiWrite: true,
    });
    forceResourceUploadErrorStatus = 0;
    const fallbackLogs = sqliteMod
      .getDb()
      .prepare(`SELECT message FROM job_logs WHERE classId = ? AND message LIKE '%Fallback Playwright%'`)
      .all(cls) as Array<{ message: string }>;
    assert.ok(
      fallbackLogs.length >= 1,
      "Bắt buộc phải ghi log WARN '[LMS API Write -> Fallback Playwright]' khi API lỗi 502!"
    );
    assert.strictEqual(
      typeof fakeCustomPageForFallback.waitForResponse === "function",
      true,
      "Khi upload API gặp HTTP 502 trước lúc lưu, bắt buộc phải đi qua nhánh Playwright fallback!"
    );
    assert.strictEqual(
      fbRes.verifiedCount,
      1,
      `Nhánh Playwright fallback (synthetic stub) phải hoàn tất xác minh cho stu2, thực tế=${JSON.stringify(fbRes.results)}`
    );

    // [API389-07] F02 (Coding CONTENT guard & PTB/CSB exempt), LMS-2 (502 AFTER CreateStudentWork dispatch MUST NOT fall back to Playwright; pre-send 502 already verified in API389-06), F08 ($& in StudentLetter)
    // 1) LMS-2 (replaces legacy F03): HTTP 502 AFTER dispatching CreateStudentWork has ambiguous server commit outcome ->
    // MUST persist in-flight UNVERIFIED receipt, return PENDING_VERIFICATION, and NEVER invoke Playwright fallback!
    const fallback502WorkFolder = path.join(spckRoot, cls, "Tran_502_Work");
    fs.mkdirSync(fallback502WorkFolder, { recursive: true });
    spckUploadRepo.upsert({
      classId: cls,
      studentId: stu2.studentId,
      localFolderPath: fallback502WorkFolder,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Robot Retry 502 (Buổi 13)",
      baseProjectTitle: "Robot Retry 502",
      thumbnailPath: fallbackImgPath,
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "Tốt",
      contentHash: "",
      status: "APPROVED",
      approvedSessionNumber: 13,
    });
    spckSessionRepo.saveSessionDraft({
      classId: cls,
      studentId: stu2.studentId,
      sessionNumber: 13,
      localFolderPath: fallback502WorkFolder,
      isConfirmedByTeacher: 1,
      projectTitle: "Robot Retry 502 (Buổi 13)",
      thumbnailPath: fallbackImgPath,
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "Tốt",
      draftStatus: "WAITING_APPROVAL",
    });
    assert.strictEqual(spckSessionRepo.approveSessionDraft(cls, stu2.studentId, 13).success, true);

    forceCreateWorkErrorStatus = 502;
    const fakePageCreate502: any = {};
    const fbWork502Res = await SpckUploader.uploadApprovedSpck({
      classId: cls,
      sessionNumber: 13,
      studentIds: [stu2.studentId],
      customPage: fakePageCreate502,
      skipNavigation: true,
      preferApiWrite: true,
    });
    forceCreateWorkErrorStatus = 0;
    assert.strictEqual(
      typeof fakePageCreate502.waitForResponse,
      "undefined",
      "LMS-2: HTTP 502 SAU KHI phát CreateStudentWork tuyệt đối KHÔNG được kích hoạt Playwright fallback!"
    );
    assert.strictEqual(fbWork502Res.verifiedCount, 0);
    assert.strictEqual(fbWork502Res.pendingVerificationCount, 1);
    assert.strictEqual(fbWork502Res.results[0]?.status, "PENDING_VERIFICATION");
    assert.strictEqual(
      sqliteMod.spckLmsReceiptRepo.findUnverified(cls, stu2.studentId, 13)?.status,
      "UNVERIFIED",
      "LMS-2: phải giữ biên nhận in-flight UNVERIFIED sau HTTP 502 CreateStudentWork!"
    );
    // Clean up test receipt for stu2 Session 13
    sqliteMod.spckLmsReceiptRepo.clearSession(cls, stu2.studentId, 13);

    // 2) F02 + F08: Coding class CSI99 (no Robotics wording in CONTENT + preserve "$&" / "$$50" in StudentLetter) & SPCK-exempt PTB99
    const csiCls = "VT-CSI99";
    const csiLmsId = "68a20000000000000000cc99";
    seedMockClass({
      lmsClassId: csiLmsId,
      classCode: csiCls,
      isRobotics: false,
      students: [{ id: "68a20000000000000000c001", fullName: "Lê Quang Vinh" }],
    });
    const csiDoc = mockClassesDb.get(csiLmsId)!;
    // Add an unrelated Coding CONTENT area on LMS to ensure API write does NOT pollute it with Robotics criteria/1.25!
    csiDoc.courseProcesses[0].finalSession.finalEvaluations[0].commentAreas.push({
      id: "66000000000000000000c999",
      name: "Ghi chú thêm Coding",
      type: "CONTENT",
    });
    sqliteMod.studentRepo.upsert({
      classId: csiCls,
      studentId: "68a20000000000000000c001",
      fullName: "Lê Quang Vinh",
      isActive: 1,
    });
    session14EvalRepo.saveDraft({
      classId: csiCls,
      studentId: "68a20000000000000000c001",
      demoScores: { algorithm: 1.5, creativity: 0.5, communication: 0.5, computerSkills: 0.75, problemSolving: 0.75 },
      learnedFromMindx: "- **Điểm Demo:** 4.0 điểm\n- **Điểm Năng lực:** 4.0 điểm\nCon xử lý chuỗi $& và $$50 chính xác.",
      suggestionsFromMindx: "Tiếp tục rèn luyện.",
      futureDirection: "Phát triển sản phẩm Web/AI.",
    });
    assert.strictEqual(session14EvalRepo.approveDraft(csiCls, "68a20000000000000000c001").success, true);

    lastUpdateSlotCommentPayload = null;
    const csiEvalOut: any = await Session14EvalUploader.uploadApprovedEvaluations({
      classId: csiCls,
      studentIds: ["68a20000000000000000c001"],
      uploadClassSummary: false,
    });
    assert.strictEqual(csiEvalOut.verifiedCount, 1);
    const csiContentSent = (lastUpdateSlotCommentPayload?.studentComment?.byAreas || []).find(
      (a: any) => String(a?.type || "").toUpperCase() === "CONTENT"
    );
    assert.strictEqual(csiContentSent, undefined, "F02: Lớp Coding KHÔNG được tự ghi Robotics wording/maxes vào vùng CONTENT!");
    const vCsiLetter = lettersDb.get(`${csiLmsId}:68a20000000000000000c001`);
    assert.ok(
      vCsiLetter && vCsiLetter.content.includes("$&amp;") && vCsiLetter.content.includes("$$50"),
      `F08: '$&' và '$$50' trong StudentLetter phải giữ nguyên vẹn không bị String.replace corrupt! content=${vCsiLetter?.content}`
    );

    const ptbCls = "VT-C4K-PTB99";
    const ptbLmsId = "68a30000000000000000bb99";
    seedMockClass({
      lmsClassId: ptbLmsId,
      classCode: ptbCls,
      isRobotics: false,
      students: [{ id: "68a30000000000000000b001", fullName: "Ngô Minh Khôi" }],
    });
    mockClassesDb.get(ptbLmsId)!.courseProcesses[0].finalSession.demoScore = null;
    sqliteMod.studentRepo.upsert({
      classId: ptbCls,
      studentId: "68a30000000000000000b001",
      fullName: "Ngô Minh Khôi",
      isActive: 1,
    });
    session14EvalRepo.saveDraft({
      classId: ptbCls,
      studentId: "68a30000000000000000b001",
      demoScores: { algorithm: 0, creativity: 0, communication: 0, computerSkills: 0, problemSolving: 0 },
      learnedFromMindx: "- **Điểm Demo:** 0 điểm\n- **Điểm Năng lực:** 4 điểm\nCon hoàn thành tốt khóa Python Basic.",
      suggestionsFromMindx: "Giữ vững tinh thần.",
      futureDirection: "Tiếp tục PTA.",
    });
    assert.strictEqual(session14EvalRepo.approveDraft(ptbCls, "68a30000000000000000b001").success, true);
    const ptbOut: any = await Session14EvalUploader.uploadApprovedEvaluations({
      classId: ptbCls,
      studentIds: ["68a30000000000000000b001"],
      uploadClassSummary: false,
    });
    assert.strictEqual(ptbOut.verifiedCount, 1, "F02: Lớp miễn SPCK (PTB/CSB) không có vùng DEMO phải VERIFIED thành công qua API Write!");

    console.log("  -> PASS API389-06 & API389-07!");

    // -----------------------------------------------------------------------
    // [API393-08] Live MindX LMS Contract Regression (`VT-ROB-SEMIA05` Buổi 14):
    //   1) `StudentWork.isDeleted: "false"` / `"true"` (String scalar!) on Create / Fast-skip / Update / Clear
    //   2) Strict live GraphQL schema: `courseProcess` singular + `demo { maxScore }` + `rates`,
    //      `UpdateSlotComment` rejects `homework: ""`, `DemoQuestionsInput.result` MUST be Boolean,
    //      Float32 precision (`Math.fround`), `FindOneByCriteria` throws `"Not found"` when missing,
    //      `GetEmailTemplates` rejects `type_in` & uses `systemCode_eq: "StudentLetter"`,
    //      `@studentFullName`/`@studentName`/`@courseName` macro substitution.
    //   3) Playwright fallback `Session14EvalUploader` with live Robotics modal layout:
    //      `[rank(enabled), total(disabled), demo0..4]` + `Xếp hạng` `.ql-editor` before 3 Letter `.ql-editor`s.
    // -----------------------------------------------------------------------
    console.log(
      "\n[API393-08] Kiểm tra hồi quy hợp đồng MindX LMS thực tế (VT-ROB-SEMIA05: isDeleted string, homework null, Boolean result, FindOneByCriteria Not found, systemCode_eq, Playwright Robotics DOM)..."
    );
    const { isLmsStudentWorkDeleted } = writeMod;
    const {
      resolveSession14NumberInputLayout,
      resolveSession14QuillLayout,
    } = s14UpMod;
    const gqlMod = await import("../src/lib/lms/lms-graphql-queries");

    // 1) Pure unit checks for `isLmsStudentWorkDeleted` & layout resolvers
    assert.strictEqual(isLmsStudentWorkDeleted({ isDeleted: "false", status: "pending" }), false);
    assert.strictEqual(isLmsStudentWorkDeleted({ isDeleted: "FALSE", status: "SUBMITTED" }), false);
    assert.strictEqual(isLmsStudentWorkDeleted({ isDeleted: false, status: "pending" }), false);
    assert.strictEqual(isLmsStudentWorkDeleted({ isDeleted: null, status: "pending" }), false);
    assert.strictEqual(isLmsStudentWorkDeleted({ isDeleted: "true", status: "pending" }), true);
    assert.strictEqual(isLmsStudentWorkDeleted({ isDeleted: true, status: "pending" }), true);
    assert.strictEqual(isLmsStudentWorkDeleted({ isDeleted: "false", status: "DELETED" }), true);

    assert.ok(
      gqlMod.LMS_GET_CLASS_WRITE_CONTEXT_QUERY.includes("courseProcess {") &&
        !gqlMod.LMS_GET_CLASS_WRITE_CONTEXT_QUERY.includes("courseProcesses") &&
        gqlMod.LMS_GET_CLASS_WRITE_CONTEXT_QUERY.includes("demo {") &&
        !gqlMod.LMS_GET_CLASS_WRITE_CONTEXT_QUERY.includes("demoDetails"),
      "LMS_GET_CLASS_WRITE_CONTEXT_QUERY phải khớp schema thật của MindX LMS (`courseProcess` số ít + `demo { id title maxScore }`)"
    );

    const robBeforeLayout = resolveSession14NumberInputLayout(
      [
        { disabled: false }, // 0: Xếp hạng học viên trên lớp
        { disabled: true }, // 1: Demo2024 | ROB Tổng điểm (disabled)
        { disabled: false }, // 2..6: 5 tiêu chí Demo
        { disabled: false },
        { disabled: false },
        { disabled: false },
        { disabled: false },
      ],
      true
    );
    assert.deepStrictEqual(robBeforeLayout.demoIndices, [2, 3, 4, 5, 6]);
    assert.strictEqual(robBeforeLayout.rankInputIdx, 0);

    const codingLayout = resolveSession14NumberInputLayout(
      [
        { disabled: true },
        { disabled: false },
        { disabled: false },
        { disabled: false },
        { disabled: false },
        { disabled: false },
      ],
      false
    );
    assert.deepStrictEqual(codingLayout.demoIndices, [1, 2, 3, 4, 5]);
    assert.strictEqual(codingLayout.rankInputIdx, null);

    const robQuillLayout = resolveSession14QuillLayout(
      [
        "Xếp hạng học viên trên lớp",
        "Learned From Mindx",
        "Suggestions From Mindx",
        "Future Direction",
      ],
      true
    );
    assert.deepStrictEqual(robQuillLayout.letterIndices, [1, 2, 3]);
    assert.strictEqual(robQuillLayout.rankQuillIdx, 0);

    // 2) Strict live-contract GraphQL mock server for `VT-ROB-SEMIA05`
    const semiaCls = "VT-ROB-SEMIA05";
    const semiaLmsId = "c676dde505cf14f4ba0135d5";
    const semiaStuId = "67f76a0a2d900c66f1cda833";
    const semiaSlot14Id = "6a794549f38f87cfbb76bb05";
    const strictWorksDb: any[] = [];
    const strictLettersDb = new Map<string, any>();
    let strictCreateWorkCalls = 0;
    let strictUpdateWorkCalls = 0;
    let strictDeleteWorkCalls = 0;

    const semiaLiveClassDoc: any = {
      id: semiaLmsId,
      name: semiaCls,
      status: "RUNNING",
      course: { id: "64ad37c01d2b1773733c6bbf", name: "Semi Robotics Advanced", shortName: "ROB-SEMIA" },
      centre: { id: "644346f794300678908f79bc" },
      courseProcessId: "69b579ba63c93e1e6f992b94",
      courseProcess: {
        id: "69b579ba63c93e1e6f992b94",
        name: "[New] ROB (Version 2024)",
        finalSession: {
          id: "69b579ba63c93e1e6f992b81",
          demoScore: {
            id: "69b579ba63c93e1e6f992b82",
            commentAreas: [
              {
                id: "66c810fc6ae1a9fab63875fd",
                name: "Demo2024 | ROB",
                type: "DEMO",
                demo: [
                  { id: "66c810fc6ae1a9fab63875f8", title: "Tư duy máy tính, tư duy thuật toán", maxScore: 1.25 },
                  { id: "66c810fc6ae1a9fab63875f9", title: "Tư duy sáng tạo mô hình", maxScore: 0.75 },
                  { id: "66c810fc6ae1a9fab63875fa", title: "Kỹ năng giao tiếp, hợp tác", maxScore: 1 },
                  { id: "66c810fc6ae1a9fab63875fb", title: "Kỹ năng sử dụng máy tính", maxScore: 0.5 },
                  { id: "66c810fc6ae1a9fab63875fc", title: "Kỹ năng giải quyết vấn đề", maxScore: 1.5 },
                ],
              },
            ],
          },
          finalEvaluations: [
            {
              id: "69b579ba63c93e1e6f992b83",
              title: "KIẾN THỨC",
              commentAreas: [
                { id: "665e7d33181e0e47f6c63768", name: "[ĐNL] Kiến thức học viên tự học", type: "RATE", rates: [{ value: 4, commentSamples: ["- Tự học tốt"] }] },
                { id: "668d69d8e71f90e7630ce16c", name: "[ĐNL] Kiến thức học viên đã được học tại lớp", type: "RATE", rates: [{ value: 4, commentSamples: ["- Nắm vững kiến thức"] }] },
              ],
            },
            {
              id: "69b579ba63c93e1e6f992b84",
              title: "KỸ NĂNG",
              commentAreas: [
                { id: "668e5146e71f90e7630da552", name: "[ROB-ĐNL] Kỹ năng sử dụng máy tính", type: "RATE", rates: [{ value: 5, commentSamples: ["- Thành thạo máy tính"] }] },
                { id: "668e50ade71f90e7630da4b2", name: "[ROB-ĐNL] Tư duy sáng tạo mô hình", type: "RATE" },
                { id: "668e5005e71f90e7630da316", name: "[ROB-ĐNL] Kỹ năng giải quyết vấn đề", type: "RATE" },
                { id: "668e49ebe71f90e7630d9433", name: "Tư duy máy tính, tư duy thuật toán.ROB.ĐNL2024", type: "RATE" },
                { id: "668e2e7de71f90e7630d4316", name: "[ĐNL] Kỹ năng giao tiếp, hợp tác", type: "RATE" },
              ],
            },
            {
              id: "69b579ba63c93e1e6f992b85",
              title: "THÁI ĐỘ",
              commentAreas: [
                { id: "668e2f5be71f90e7630d44c1", name: "[ĐNL] Thái độ luyện tập về nhà", type: "RATE" },
                { id: "668e2ce1e71f90e7630d406f", name: "[ĐNL] Kỹ năng sử dụng máy tính", type: "RATE" },
              ],
            },
            {
              id: "69b579ba63c93e1e6f992b86",
              title: "XẾP HẠNG GIẢI CỦA HỌC VIÊN",
              commentAreas: [
                { id: "665e8440181e0e47f6c654c1", name: "Xếp hạng học viên trên lớp", type: "CONTENT" },
              ],
            },
          ],
        },
      },
      students: [{ activeInClass: true, student: { id: semiaStuId, fullName: "Tôn Thất Duy An" } }],
      slots: Array.from({ length: 14 }, (_, idx) => ({
        _id: idx === 13 ? semiaSlot14Id : `semia_slot_${idx + 1}`,
        index: idx,
        summary: null,
        homework: null,
        studentAttendance: [
          {
            _id: `semia_sa_${idx + 1}_${semiaStuId}`,
            status: "ATTENDED",
            comment: null,
            student: { id: semiaStuId, fullName: "Tôn Thất Duy An" },
            commentByAreas: [],
          },
        ],
      })),
    };

    const strictServer = http.createServer(async (req, res) => {
      const bodyBuf = await readRequestBody(req);
      if (req.url === "/graphql" && req.method === "POST") {
        const parsed = JSON.parse(bodyBuf.toString("utf8") || "{}");
        const op = String(parsed.operationName || "");
        const vars = parsed.variables || {};
        res.writeHead(200, { "content-type": "application/json" });

        if (op === "GetClassWriteContext") {
          const qStr = String(parsed.query || "");
          if (qStr.includes("courseProcesses") || qStr.includes("demoDetails")) {
            res.end(JSON.stringify({ errors: [{ message: "GRAPHQL_VALIDATION_FAILED: old field" }] }));
            return;
          }
          res.end(JSON.stringify({ data: { classesById: semiaLiveClassDoc } }));
          return;
        }
        if (op === "FindAllStudentWorks") {
          res.end(JSON.stringify({ data: { findAllStudentWorks: { data: strictWorksDb } } }));
          return;
        }
        if (op === "CreateStudentWork") {
          strictCreateWorkCalls++;
          const p = vars.payload;
          const created = {
            id: `sw_live_${strictCreateWorkCalls}`,
            status: "pending",
            studentId: p.studentId,
            classSessionId: p.classSessionId,
            classSessionNumber: null,
            classId: p.classId,
            version: 1,
            displayOrder: p.displayOrder ?? 0,
            isDeleted: "false", // Exact live MindX LMS String scalar!
            latestData: p.latestData,
          };
          strictWorksDb.push(created);
          res.end(JSON.stringify({ data: { studentWorks: { create: created } } }));
          return;
        }
        if (op === "UpdateStudentWork") {
          strictUpdateWorkCalls++;
          const target = strictWorksDb.find((w) => w.id === vars.payload?.id);
          assert.ok(target, "Strict UpdateStudentWork target must exist");
          target.latestData = vars.payload.payload.latestData;
          res.end(JSON.stringify({ data: { studentWorks: { update: target } } }));
          return;
        }
        if (op === "DeleteStudentWork") {
          strictDeleteWorkCalls++;
          const target = strictWorksDb.find((w) => w.id === vars.payload?.id);
          if (target) {
            target.isDeleted = "true"; // Exact live MindX LMS String scalar!
            target.status = "DELETED";
          }
          res.end(JSON.stringify({ data: { studentWorks: { del: { id: vars.payload?.id } } } }));
          return;
        }
        if (op === "UpdateSlotComment") {
          const p = vars.payload || {};
          if (p.homework !== undefined && String(p.homework).trim() === "") {
            res.end(JSON.stringify({ errors: [{ message: "homework cannot be empty" }] }));
            return;
          }
          const slot = semiaLiveClassDoc.slots.find((s: any) => s._id === p.slotId);
          if (slot) {
            if (p.summary !== undefined) slot.summary = p.summary;
            if (p.homework !== undefined) slot.homework = p.homework;
            if (p.studentComment) {
              if (
                typeof p.studentComment.content !== "string" ||
                p.studentComment.content.trim() === ""
              ) {
                res.end(JSON.stringify({ errors: [{ message: "content must not be empty" }] }));
                return;
              }
              const areas = p.studentComment.byAreas || [];
              for (const area of areas) {
                if (area?.content !== undefined && String(area.content).trim() === "") {
                  res.end(JSON.stringify({ errors: [{ message: "content must not be empty" }] }));
                  return;
                }
              }
              const demoArea = areas.find((a: any) => a.type === "DEMO");
              if (demoArea && Array.isArray(demoArea.demoQuestions)) {
                for (const dq of demoArea.demoQuestions) {
                  if (typeof dq.result !== "boolean") {
                    res.end(
                      JSON.stringify({
                        errors: [{ message: `Boolean cannot represent a non boolean value: ${JSON.stringify(dq.result)}` }],
                      })
                    );
                    return;
                  }
                  // Simulate MindX LMS backend Float32 precision storage
                  dq.score = Math.fround(Number(dq.score));
                }
              }
              const stuAtt = slot.studentAttendance.find(
                (a: any) => a._id === p.studentComment.studentAttendanceId
              );
              if (stuAtt) {
                stuAtt.comment = p.studentComment.content;
                stuAtt.commentByAreas = areas;
              }
            }
          }
          res.end(JSON.stringify({ data: { classes: { updateSlotComment: semiaLiveClassDoc } } }));
          return;
        }
        if (op === "FindOneByCriteria") {
          const key = `${vars.payload?.classId_equals}:${vars.payload?.studentId_equals}`;
          const hit = strictLettersDb.get(key) || null;
          if (!hit) {
            // Exact live MindX LMS response when letter does not exist yet!
            res.end(
              JSON.stringify({
                errors: [{ message: "Not found", path: ["findOneByCriteria"] }],
                data: { findOneByCriteria: null },
              })
            );
            return;
          }
          res.end(JSON.stringify({ data: { findOneByCriteria: hit } }));
          return;
        }
        if (op === "GetEmailTemplates") {
          if (vars.payload && Object.prototype.hasOwnProperty.call(vars.payload, "type_in")) {
            res.end(
              JSON.stringify({
                errors: [{ message: 'Field "type_in" is not defined by type "EmailTemplateQuery".' }],
              })
            );
            return;
          }
          res.end(
            JSON.stringify({
              data: {
                emailTemplates: {
                  data: [
                    {
                      id: "668d61652c6e5831186bffa7",
                      systemCode: "StudentLetter",
                      name: "Thư từ MindX",
                      content:
                        "<p>Kính gửi phụ huynh học viên @studentFullName (@studentName) khóa @courseName</p><div>@learnedFromMindx</div><div>@suggestionsFromMindx</div><div>@futureDirection</div>",
                      isActive: true,
                    },
                  ],
                },
              },
            })
          );
          return;
        }
        if (op === "CreateStudentLetters") {
          const p = vars.payload;
          const rec = { id: "ltr_semia_1", status: "DRAFT", ...p };
          strictLettersDb.set(`${p.classId}:${p.studentId}`, rec);
          res.end(JSON.stringify({ data: { studentLetters: { create: rec } } }));
          return;
        }
        res.end(JSON.stringify({ errors: [{ message: `Unexpected strict op ${op}` }] }));
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });

    await new Promise<void>((resolve) => strictServer.listen(0, "127.0.0.1", resolve));
    const strictAddr = strictServer.address() as { port: number };
    const strictGqlUrl = `http://127.0.0.1:${strictAddr.port}/graphql`;

    try {
      classSessionRepo.upsert({
        classId: semiaCls,
        className: semiaCls,
        sessionId: `${semiaCls}_SESS_14`,
        sessionNumber: 14,
        date: "2026-11-28",
      });
      studentRepo.upsert({
        classId: semiaCls,
        studentId: semiaStuId,
        fullName: "Tôn Thất Duy An",
        isActive: 1,
      });

      const semiaStuDir = path.join(spckRoot, semiaCls, "Tôn Thất Duy An");
      fs.mkdirSync(semiaStuDir, { recursive: true });
      const semiaCode = path.join(semiaStuDir, "RobotSemia.iqblocks");
      fs.writeFileSync(semiaCode, '{"semia":true}', "utf8");

      const approveSemiaS14 = (title: string) => {
        const base = {
          classId: semiaCls,
          studentId: semiaStuId,
          localFolderPath: semiaStuDir,
          matchScore: 1,
          isConfirmedByTeacher: 1,
          projectTitle: title,
          baseProjectTitle: title,
          thumbnailPath: portraitPath,
          screenshotsJson: "[]",
          attachmentsJson: JSON.stringify([semiaCode]),
          youtubeUrlsJson: "[]",
          relatedLinksJson: "[]",
          teacherComment: "Tôn Thất Duy An — Dự án: Robot SEMIA.\nHoàn thiện tốt.\n\n[ĐIỂM NỔI BẬT CỦA SẢN PHẨM]\n+ Cơ cấu chắc chắn.",
          contentHash: "",
          status: "APPROVED" as const,
          approvedSessionNumber: 14 as const,
        };
        const h = computeSpckContentHash(base);
        spckUploadRepo.upsert({ ...base, contentHash: h });
        spckSessionRepo.saveSessionDraft({
          classId: semiaCls,
          studentId: semiaStuId,
          sessionNumber: 14,
          localFolderPath: semiaStuDir,
          isConfirmedByTeacher: 1,
          projectTitle: title,
          thumbnailPath: portraitPath,
          screenshotsJson: "[]",
          attachmentsJson: JSON.stringify([semiaCode]),
          youtubeUrlsJson: "[]",
          relatedLinksJson: "[]",
          teacherComment: base.teacherComment,
          draftStatus: "WAITING_APPROVAL",
        });
        assert.strictEqual(spckSessionRepo.approveSessionDraft(semiaCls, semiaStuId, 14).success, true);
      };

      // A) Column 3 SPCK with String `isDeleted: "false"` -> Create, Fast-skip, Update in place, Clear!
      approveSemiaS14("SPCK Tôn Thất Duy An");
      const semiaCreate = await writeMod.upsertClassSpckViaApi({
        classId: semiaCls,
        sessionNumber: 14,
        lmsClassIdOverride: semiaLmsId,
        graphqlEndpoint: strictGqlUrl,
        uploadEndpoint: `${baseUrl}/api/v1/resources`,
      });
      assert.strictEqual(
        semiaCreate.verifiedCount,
        1,
        `isDeleted: "false" (String) phải Read-after-Write VERIFIED (không được đếm 0)! err=${semiaCreate.results[0]?.errorMessage}`
      );
      assert.strictEqual(strictCreateWorkCalls, 1);

      // Re-run identical -> fast-skip, 0 extra create/update!
      approveSemiaS14("SPCK Tôn Thất Duy An");
      const semiaFast = await writeMod.upsertClassSpckViaApi({
        classId: semiaCls,
        sessionNumber: 14,
        lmsClassIdOverride: semiaLmsId,
        graphqlEndpoint: strictGqlUrl,
        uploadEndpoint: `${baseUrl}/api/v1/resources`,
      });
      assert.strictEqual(semiaFast.verifiedCount, 1);
      assert.strictEqual(strictCreateWorkCalls, 1, "Bản ghi có isDeleted:'false' phải được nhận diện để fast-skip, không tạo trùng!");
      assert.strictEqual(strictUpdateWorkCalls, 0);

      // Edit title -> UpdateStudentWork in place (NOT CreateStudentWork!)
      approveSemiaS14("SPCK Tôn Thất Duy An v2");
      const semiaUpd = await writeMod.upsertClassSpckViaApi({
        classId: semiaCls,
        sessionNumber: 14,
        lmsClassIdOverride: semiaLmsId,
        graphqlEndpoint: strictGqlUrl,
        uploadEndpoint: `${baseUrl}/api/v1/resources`,
      });
      assert.strictEqual(semiaUpd.verifiedCount, 1);
      assert.strictEqual(strictCreateWorkCalls, 1);
      assert.strictEqual(strictUpdateWorkCalls, 1, "Ghi đè bản ghi isDeleted:'false' phải gọi UpdateStudentWork!");

      // Clear session 14 -> deletes `"false"` work & sees 0 active remaining when marked `"true"`!
      const semiaClr = await writeMod.clearSessionSpckViaApi({
        classId: semiaCls,
        sessionNumber: 14,
        studentIds: [semiaStuId],
        lmsClassIdOverride: semiaLmsId,
        graphqlEndpoint: strictGqlUrl,
      });
      assert.strictEqual(semiaClr.deletedCount, 1);
      assert.strictEqual(strictDeleteWorkCalls, 1);

      // B) Column 2 Eval + Summary on strict live SEMIA05 schema (homework=null, Boolean result, Float32, Not found letter, systemCode_eq)
      session14EvalRepo.saveDraft({
        classId: semiaCls,
        studentId: semiaStuId,
        competencyScores: {
          knowledgeInClass: 4,
          knowledgeSelfStudy: 4,
          skillCommunication: 4,
          skillComputerUse: 5,
          skillProblemSolving: 3,
          skillCreativity: 4,
          skillComputational: 4,
          attitudeHomework: 4,
          attitudeInClass: 3,
        },
        demoScores: {
          algorithm: 0.88,
          creativity: 0.63,
          communication: 1,
          problemSolving: 1.13,
          computerSkills: 0.38,
        },
        learnedFromMindx: "- **Điểm Demo:** 4.02 điểm\n- **Điểm Năng lực:** 3.89 điểm\nAn hoàn thiện robot SEMIA tốt.",
        suggestionsFromMindx: "An cần luyện thêm trình bày trước lớp.",
        futureDirection: "Tiếp tục Robotics nâng cao.",
        awardRanking: "Giải Nhất (4.02/5.0 điểm)",
        awardRankGrade: 1,
      });
      assert.strictEqual(session14EvalRepo.approveDraft(semiaCls, semiaStuId).success, true);

      const semiaEvalRes = await writeMod.uploadSession14EvalViaApi({
        classId: semiaCls,
        studentIds: [semiaStuId],
        classSummaryHtml: "<p><strong>BUỔI 14: TỔNG KẾT VT-ROB-SEMIA05</strong></p>",
        uploadClassSummary: true,
        lmsClassIdOverride: semiaLmsId,
        graphqlEndpoint: strictGqlUrl,
      });
      assert.strictEqual(semiaEvalRes.classSummaryVerified, true, `Summary khi homework=null phải VERIFIED! err=${semiaEvalRes.classSummaryError}`);
      assert.strictEqual(
        semiaEvalRes.verifiedCount,
        1,
        `Eval Buổi 14 SEMIA05 phải VERIFIED qua API thuần! err=${semiaEvalRes.results[0]?.errorMessage}`
      );
      const savedSemiaAtt = semiaLiveClassDoc.slots[13].studentAttendance[0];
      assert.ok(
        typeof savedSemiaAtt.comment === "string" &&
          savedSemiaAtt.comment.includes("Điểm Demo") &&
          savedSemiaAtt.comment.includes("Demo2024 | ROB") &&
          savedSemiaAtt.comment.includes("Điểm năng lực") &&
          savedSemiaAtt.comment.includes("XẾP HẠNG GIẢI CỦA HỌC VIÊN"),
        `studentComment.content Buổi 14 phải là HTML tổng hợp non-empty! actual=${savedSemiaAtt.comment}`
      );
      assert.strictEqual(
        savedSemiaAtt.commentByAreas.some((a: any) => a.content !== undefined && String(a.content).trim() === ""),
        false,
        "Không được phép gửi bất kỳ byAreas[].content rỗng nào lên MindX LMS!"
      );
      const savedDemo = savedSemiaAtt.commentByAreas.find((a: any) => a.type === "DEMO");
      assert.ok(savedDemo && savedDemo.content.includes("Demo2024 | ROB"), "DEMO area phải có HTML tóm tắt điểm Demo");
      assert.strictEqual(savedDemo.demoQuestions.every((q: any) => typeof q.result === "boolean"), true);
      const savedCompRate = savedSemiaAtt.commentByAreas.find((a: any) => a.commentAreaId === "668e5146e71f90e7630da552");
      const savedAttitude9 = savedSemiaAtt.commentByAreas.find((a: any) => a.commentAreaId === "668e2ce1e71f90e7630d406f");
      assert.strictEqual(savedCompRate?.grade, 5, "skillComputerUse=5 phải điền vào 668e5146e71f90e7630da552");
      assert.strictEqual(savedCompRate?.content, "- Thành thạo máy tính", "RATE area phải kèm commentSamples khi courseProcess trả về rates");
      assert.strictEqual(savedAttitude9?.grade, 3, "attitudeInClass=3 phải điền vào ô thứ 9 668e2ce1e71f90e7630d406f dưới THÁI ĐỘ");
      const savedSemiaLetter = strictLettersDb.get(`${semiaLmsId}:${semiaStuId}`);
      assert.ok(savedSemiaLetter, "Phải tạo mới StudentLetter sau khi FindOneByCriteria trả 'Not found'");
      assert.ok(
        savedSemiaLetter.content.includes("Tôn Thất Duy An") &&
          savedSemiaLetter.content.includes("(An)") &&
          savedSemiaLetter.content.includes("Semi Robotics Advanced") &&
          !/@studentFullName|@studentName|@courseName/.test(savedSemiaLetter.content),
        `StudentLetter phải thay thế đủ @studentFullName, @studentName và @courseName! content=${savedSemiaLetter.content}`
      );

      // C) Playwright fallback Robotics modal DOM test (rank BEFORE disabled total Demo + Xếp hạng Quill BEFORE 3 Letter Quills)
      session14EvalRepo.saveDraft({
        classId: semiaCls,
        studentId: semiaStuId,
        futureDirection: "Tiếp tục Robotics nâng cao (Playwright check).",
      });
      assert.strictEqual(session14EvalRepo.approveDraft(semiaCls, semiaStuId).success, true);

      const { chromium } = await import("playwright");
      const pwBrowser = await chromium.launch({ headless: true });
      try {
        const pwPage = await pwBrowser.newPage();
        const radiosHtml = Array.from({ length: 9 }, (_, g) =>
          Array.from({ length: 5 }, (__, r) => `<input type="radio" name="rg${g}" value="${r + 1}">`).join("")
        ).join("");
        await pwPage.setContent(`
          <body>
            <div class="MuiDrawer-root">
              <table>
                <tr data-student-id="${semiaStuId}">
                  <td>Tôn Thất Duy An</td>
                  <td><button id="openBtn">Nhận xét học sinh</button></td>
                </tr>
              </table>
            </div>
            <div role="dialog" style="display:none">
              <div class="section-rates">${radiosHtml}</div>
              <div class="section-rank">
                <h4>Xếp hạng học viên trên lớp</h4>
                <input id="rankNum" type="number" value="0" />
                <div class="quill-wrap"><div id="qRank" class="ql-editor" contenteditable="true"></div></div>
              </div>
              <div class="section-demo">
                <h4>Demo2024 | ROB</h4>
                <input id="demoTotal" type="number" disabled value="0" />
                <input id="d0" type="number" max="1.25" />
                <input id="d1" type="number" max="0.75" />
                <input id="d2" type="number" max="1" />
                <input id="d3" type="number" max="0.5" />
                <input id="d4" type="number" max="1.5" />
              </div>
              <div class="section-letter">
                <div><label>Learned From Mindx</label><div id="q0" class="ql-editor" contenteditable="true"></div></div>
                <div><label>Suggestions From Mindx</label><div id="q1" class="ql-editor" contenteditable="true"></div></div>
                <div><label>Future Direction</label><div id="q2" class="ql-editor" contenteditable="true"></div></div>
              </div>
              <button id="saveBtn">Save</button>
            </div>
            <script>
              document.getElementById("openBtn").onclick = () => {
                document.querySelector('[role="dialog"]').style.display = "block";
              };
            </script>
          </body>
        `);
        const pwRes = await Session14EvalUploader.uploadApprovedEvaluations({
          classId: semiaCls,
          studentIds: [semiaStuId],
          customPage: pwPage,
          skipNavigation: true,
          forcePlaywright: true,
        });
        assert.strictEqual(
          pwRes.verifiedCount,
          1,
          `Playwright fallback với DOM Robotics (rank trước total disabled) phải VERIFIED! err=${pwRes.results[0]?.errorMessage}`
        );
        const domSnapshot = await pwPage.evaluate(() => ({
          rankNum: (document.getElementById("rankNum") as HTMLInputElement).value,
          demoTotal: (document.getElementById("demoTotal") as HTMLInputElement).value,
          demos: ["d0", "d1", "d2", "d3", "d4"].map((id) => (document.getElementById(id) as HTMLInputElement).value),
          qRank: document.getElementById("qRank")!.textContent || "",
          q0: document.getElementById("q0")!.textContent || "",
          q1: document.getElementById("q1")!.textContent || "",
          q2: document.getElementById("q2")!.textContent || "",
        }));
        assert.strictEqual(domSnapshot.rankNum, "1", "Ô Xếp hạng #0 phải nhận đúng hạng 1!");
        assert.strictEqual(domSnapshot.demoTotal, "0", "Ô Tổng điểm disabled #1 không được đụng tới!");
        assert.deepStrictEqual(
          domSnapshot.demos,
          ["0.88", "0.63", "1", "0.38", "1.13"],
          "5 ô Demo Robotics (#2..#6) phải điền đúng thứ tự VEX ROB!"
        );
        assert.ok(domSnapshot.qRank.includes("Giải Nhất"), "Quill Xếp hạng phải nhận nội dung xếp hạng!");
        assert.ok(domSnapshot.q0.includes("An hoàn thiện robot SEMIA tốt"), "Quill Learned phải nhận đúng nội dung!");
        assert.ok(domSnapshot.q2.includes("Playwright check"), "Quill Future phải nhận đúng nội dung!");

        // F02 regression: Shared container heading "Đánh giá chung cuối khóa" must NOT hijack Letter Quill #0!
        const sharedHeadingLayout = resolveSession14QuillLayout(
          [
            "Đánh giá chung cuối khóa | Learned From Mindx",
            "Đánh giá chung cuối khóa | Suggestions From Mindx",
            "Đánh giá chung cuối khóa | Future Direction",
            "Đánh giá chung cuối khóa | Xếp hạng học viên trên lớp",
          ],
          true
        );
        assert.deepStrictEqual(sharedHeadingLayout.letterIndices, [0, 1, 2]);
        assert.strictEqual(sharedHeadingLayout.rankQuillIdx, 3);

        // F06 regression: Non-contiguous disabled box before rank must not pair non-contiguous enabled demo boxes
        const nonContigLayout = resolveSession14NumberInputLayout(
          [
            { disabled: true }, // stray disabled
            { disabled: false }, // 0: rank
            { disabled: true }, // 2: Demo total (disabled)
            { disabled: false },
            { disabled: false },
            { disabled: false },
            { disabled: false },
            { disabled: false },
          ],
          true
        );
        assert.deepStrictEqual(nonContigLayout.demoIndices, [3, 4, 5, 6, 7]);
        assert.strictEqual(nonContigLayout.rankInputIdx, 1);

        // F04 regression: When Robotics rank input disappears on reopen, Playwright Read-after-Write MUST FAIL!
        const pwPageF04 = await pwBrowser.newPage();
        try {
          session14EvalRepo.saveDraft({
            classId: semiaCls,
            studentId: semiaStuId,
            futureDirection: "Kiểm tra fail-closed F04.",
          });
          assert.strictEqual(session14EvalRepo.approveDraft(semiaCls, semiaStuId).success, true);
          await pwPageF04.setContent(`
            <body>
              <div class="MuiDrawer-root">
                <table>
                  <tr data-student-id="${semiaStuId}">
                    <td>Tôn Thất Duy An</td>
                    <td><button id="openBtn">Nhận xét học sinh</button></td>
                  </tr>
                </table>
              </div>
              <div role="dialog" style="display:none">
                <div class="section-rates">${radiosHtml}</div>
                <div class="section-rank">
                  <h4>Xếp hạng học viên trên lớp</h4>
                  <input id="rankNum" type="number" value="0" />
                  <div id="qRank" class="ql-editor" contenteditable="true"></div>
                </div>
                <div class="section-demo">
                  <h4>Demo2024 | ROB</h4>
                  <input id="demoTotal" type="number" disabled value="0" />
                  <input id="d0" type="number" max="1.25" />
                  <input id="d1" type="number" max="0.75" />
                  <input id="d2" type="number" max="1" />
                  <input id="d3" type="number" max="0.5" />
                  <input id="d4" type="number" max="1.5" />
                </div>
                <div class="section-letter">
                  <h3>Đánh giá chung cuối khóa</h3>
                  <div><label>Learned From Mindx</label><div id="q0" class="ql-editor" contenteditable="true"></div></div>
                  <div><label>Suggestions From Mindx</label><div id="q1" class="ql-editor" contenteditable="true"></div></div>
                  <div><label>Future Direction</label><div id="q2" class="ql-editor" contenteditable="true"></div></div>
                </div>
                <button id="saveBtn">Save</button>
              </div>
              <script>
                document.getElementById("openBtn").onclick = () => {
                  document.querySelector('[role="dialog"]').style.display = "block";
                };
                document.getElementById("saveBtn").onclick = () => {
                  const r = document.getElementById("rankNum");
                  if (r) r.remove();
                };
              </script>
            </body>
          `);
          const f04Res = await Session14EvalUploader.uploadApprovedEvaluations({
            classId: semiaCls,
            studentIds: [semiaStuId],
            customPage: pwPageF04,
            skipNavigation: true,
            forcePlaywright: true,
          });
          assert.strictEqual(f04Res.verifiedCount, 0, "F04: Mất ô số Xếp hạng Robotics lúc kiểm tra lại phải fail-closed!");
          assert.strictEqual(f04Res.failedCount, 1);
          assert.ok(
            String(f04Res.results[0]?.errorMessage || "").includes("Xếp hạng Robotics"),
            `F04: Thông báo lỗi phải chỉ rõ thiếu ô số Xếp hạng Robotics! err=${f04Res.results[0]?.errorMessage}`
          );
        } finally {
          await pwPageF04.close();
        }
      } finally {
        await pwBrowser.close();
      }

      // D) F01, F03, F05 adversarial regressions on strict live API contract
      let f01ForceOnlyResetTemplate = false;
      let f03ForceMissingDemoScore = false;
      const advServer = http.createServer(async (req, res) => {
        const b = await readRequestBody(req);
        const parsed = JSON.parse(b.toString("utf8") || "{}");
        const op = String(parsed.operationName || "");
        const vars = parsed.variables || {};
        res.writeHead(200, { "content-type": "application/json" });
        if (op === "GetClassWriteContext") {
          res.end(JSON.stringify({ data: { classesById: semiaLiveClassDoc } }));
          return;
        }
        if (op === "UpdateSlotComment") {
          const slot = semiaLiveClassDoc.slots[13];
          const stuAtt = slot.studentAttendance[0];
          if (vars.payload?.studentComment) {
            const clonedAreas = JSON.parse(JSON.stringify(vars.payload.studentComment.byAreas || []));
            if (f03ForceMissingDemoScore) {
              const d = clonedAreas.find((a: any) => a.type === "DEMO");
              if (d && Array.isArray(d.demoQuestions) && d.demoQuestions[0]) {
                delete d.demoQuestions[0].score;
              }
            }
            stuAtt.commentByAreas = clonedAreas;
          }
          res.end(JSON.stringify({ data: { classes: { updateSlotComment: semiaLiveClassDoc } } }));
          return;
        }
        if (op === "FindOneByCriteria") {
          const hit = strictLettersDb.get("ADV_LETTER") || null;
          res.end(JSON.stringify({ data: { findOneByCriteria: hit } }));
          return;
        }
        if (op === "GetEmailTemplates") {
          if (f01ForceOnlyResetTemplate) {
            if (vars.payload?.systemCode_eq) {
              res.end(JSON.stringify({ data: { emailTemplates: { data: [] } } }));
              return;
            }
            res.end(
              JSON.stringify({
                data: {
                  emailTemplates: {
                    data: [
                      {
                        id: "tpl_reset_pw_wrong",
                        systemCode: "ResetPassword",
                        name: "Đặt lại mật khẩu",
                        content: "<p>Bấm để đặt lại mật khẩu</p>",
                        isActive: true,
                      },
                    ],
                  },
                },
              })
            );
            return;
          }
          res.end(
            JSON.stringify({
              data: {
                emailTemplates: {
                  data: [
                    {
                      id: "668d61652c6e5831186bffa7",
                      systemCode: "StudentLetter",
                      name: "Thư từ MindX",
                      content:
                        "<p>Gửi @studentFullName (@studentName) - @courseName</p><div>@learnedFromMindx</div><div>@suggestionsFromMindx</div><div>@futureDirection</div>",
                      isActive: true,
                    },
                  ],
                },
              },
            })
          );
          return;
        }
        if (op === "CreateStudentLetters" || op === "UpdateStudentLetters") {
          const prev = op === "UpdateStudentLetters" ? strictLettersDb.get("ADV_LETTER") || {} : {};
          const rec = { id: "ltr_adv_1", status: "DRAFT", ...prev, ...vars.payload };
          strictLettersDb.set("ADV_LETTER", rec);
          res.end(
            JSON.stringify({
              data: {
                studentLetters: op === "CreateStudentLetters" ? { create: rec } : { update: rec },
              },
            })
          );
          return;
        }
        res.end(JSON.stringify({ errors: [{ message: `Unexpected adv op ${op}` }] }));
      });
      await new Promise<void>((resolve) => advServer.listen(0, "127.0.0.1", resolve));
      const advUrl = `http://127.0.0.1:${(advServer.address() as { port: number }).port}/graphql`;

      try {
        // F01: Unfiltered fallback MUST NOT select ResetPassword template!
        strictLettersDb.delete("ADV_LETTER");
        f01ForceOnlyResetTemplate = true;
        session14EvalRepo.saveDraft({
          classId: semiaCls,
          studentId: semiaStuId,
          futureDirection: "Kiểm tra F01 fail-closed template.",
        });
        assert.strictEqual(session14EvalRepo.approveDraft(semiaCls, semiaStuId).success, true);
        const f01Res = await writeMod.uploadSession14EvalViaApi({
          classId: semiaCls,
          studentIds: [semiaStuId],
          uploadClassSummary: false,
          lmsClassIdOverride: semiaLmsId,
          graphqlEndpoint: advUrl,
        });
        assert.strictEqual(f01Res.verifiedCount, 0, "F01: Không được phép chọn mẫu ResetPassword!");
        assert.strictEqual(strictLettersDb.get("ADV_LETTER"), undefined, "F01: Không được tạo thư với mẫu ResetPassword!");
        f01ForceOnlyResetTemplate = false;

        // F03: Missing/undefined Demo score on Read-after-Write MUST FAIL (never NaN > 1e-4 === false)!
        f03ForceMissingDemoScore = true;
        session14EvalRepo.saveDraft({
          classId: semiaCls,
          studentId: semiaStuId,
          futureDirection: "Kiểm tra F03 fail-closed undefined demo score.",
        });
        assert.strictEqual(session14EvalRepo.approveDraft(semiaCls, semiaStuId).success, true);
        const f03Res = await writeMod.uploadSession14EvalViaApi({
          classId: semiaCls,
          studentIds: [semiaStuId],
          uploadClassSummary: false,
          lmsClassIdOverride: semiaLmsId,
          graphqlEndpoint: advUrl,
        });
        assert.strictEqual(f03Res.verifiedCount, 0, "F03: Điểm Demo undefined trên LMS bắt buộc phải fail Read-after-Write!");
        assert.strictEqual(f03Res.failedCount, 1);
        f03ForceMissingDemoScore = false;

        // F05: Teacher comment with literal `{student_name}` & `{class_name}` + blank existing macro MUST NOT mutate/duplicate!
        strictLettersDb.set("ADV_LETTER", {
          id: "ltr_adv_existing",
          studentId: semiaStuId,
          classId: semiaLmsId,
          status: "DRAFT",
          emailTemplateId: "668d61652c6e5831186bffa7",
          sourceContent:
            "<p>Gửi @studentFullName (@studentName) - @courseName</p><div>@learnedFromMindx</div><div>@suggestionsFromMindx</div><div>@futureDirection</div>",
          macros: [{ key: "@studentName", value: "" }],
        });
        session14EvalRepo.saveDraft({
          classId: semiaCls,
          studentId: semiaStuId,
          learnedFromMindx:
            "- **Điểm Demo:** 4.02 điểm\n- **Điểm Năng lực:** 3.89 điểm\nAn biết in chuỗi mẫu {student_name} và {class_name} trong bài lập trình.",
          futureDirection: "Kiểm tra F05 single-pass macro.",
        });
        assert.strictEqual(session14EvalRepo.approveDraft(semiaCls, semiaStuId).success, true);
        const f05Res = await writeMod.uploadSession14EvalViaApi({
          classId: semiaCls,
          studentIds: [semiaStuId],
          uploadClassSummary: false,
          lmsClassIdOverride: semiaLmsId,
          graphqlEndpoint: advUrl,
        });
        assert.strictEqual(f05Res.verifiedCount, 1, `F05 phải VERIFIED! err=${f05Res.results[0]?.errorMessage}`);
        const f05Letter = strictLettersDb.get("ADV_LETTER");
        const occurrences = (String(f05Letter?.content || "").match(/biết in chuỗi mẫu \{student_name\} và \{class_name\}/g) || []).length;
        assert.strictEqual(occurrences, 1, `F05: Nội dung chứa {student_name}/{class_name} phải giữ nguyên đúng 1 lần, không bị thay hay nhân đôi! content=${f05Letter?.content}`);
        const macroStuName = (f05Letter?.macros || []).find((m: any) => m.key === "@studentName")?.value;
        assert.strictEqual(macroStuName, "An", "F05: Macro @studentName rỗng trước đó phải được điền lại thành 'An'!");
      } finally {
        await new Promise<void>((resolve) => advServer.close(() => resolve()));
      }

      // E1) Bug A1 regression: Absent Robotics student (no awardRanking, demoTotal=0, no judgeNote)
      //     MUST pass strict `content must not be empty` check and NEVER emit a CONTENT area with content: ""
      const semiaAbsentStuId = "69b579ba63c93e1e6f992b78";
      semiaLiveClassDoc.students.push({
        activeInClass: true,
        student: { id: semiaAbsentStuId, fullName: "Lê Gia Minh" },
      });
      semiaLiveClassDoc.slots[13].studentAttendance.push({
        _id: `semia_sa_14_${semiaAbsentStuId}`,
        status: "ABSENT",
        comment: null,
        student: { id: semiaAbsentStuId, fullName: "Lê Gia Minh" },
        commentByAreas: [],
      });
      studentRepo.upsert({
        classId: semiaCls,
        studentId: semiaAbsentStuId,
        fullName: "Lê Gia Minh",
        isActive: 1,
      });
      session14EvalRepo.saveDraft({
        classId: semiaCls,
        studentId: semiaAbsentStuId,
        competencyScores: {
          knowledgeInClass: 3,
          knowledgeSelfStudy: 3,
          skillCommunication: 3,
          skillComputerUse: 3,
          skillProblemSolving: 3,
          skillCreativity: 3,
          skillComputational: 3,
          attitudeHomework: 3,
          attitudeInClass: 3,
        },
        demoScores: {
          algorithm: 0,
          creativity: 0,
          communication: 0,
          problemSolving: 0,
          computerSkills: 0,
        },
        learnedFromMindx: "- **Điểm Demo:** 0 điểm\n- **Điểm Năng lực:** 3 điểm\nHọc viên nghỉ buổi báo cáo Demo.",
        suggestionsFromMindx: "Cần sắp xếp thi bù Demo.",
        futureDirection: "Tiếp tục Robotics sau khi hoàn thành đánh giá.",
        awardRanking: "",
        awardRankGrade: null,
        demoJudgeNote: "",
      });
      assert.strictEqual(session14EvalRepo.approveDraft(semiaCls, semiaAbsentStuId).success, true);
      const absentEvalRes = await writeMod.uploadSession14EvalViaApi({
        classId: semiaCls,
        studentIds: [semiaAbsentStuId],
        uploadClassSummary: false,
        lmsClassIdOverride: semiaLmsId,
        graphqlEndpoint: strictGqlUrl,
      });
      assert.strictEqual(
        absentEvalRes.verifiedCount,
        1,
        `A1: Học viên Robotics vắng mặt phải VERIFIED không lỗi empty content! err=${absentEvalRes.results[0]?.errorMessage}`
      );
      const savedAbsentAtt = semiaLiveClassDoc.slots[13].studentAttendance.find(
        (a: any) => a.student.id === semiaAbsentStuId
      );
      assert.ok(
        typeof savedAbsentAtt?.comment === "string" && savedAbsentAtt.comment.includes("Điểm năng lực"),
        "A1: Học viên Robotics vắng vẫn phải có studentComment.content non-empty HTML"
      );
      assert.strictEqual(
        savedAbsentAtt.commentByAreas.some((a: any) => String(a.type || "").toUpperCase() === "CONTENT"),
        false,
        "A1: Học viên Robotics vắng không được emit vùng CONTENT rỗng!"
      );

      // E2) Bug A8 regression: `GetClassByIdSafe` & `AdminGetClassFieldById` include `centre { id }`,
      //     AND `fetchClassWriteContext` tries `GetClassById` BEFORE `GetClassByIdSafe` preserving `classSiteId`
      const gqlQueriesMod = await import("../src/lib/lms/lms-graphql-queries");
      assert.ok(
        /\bcentre\s*\{\s*id\b/.test(gqlQueriesMod.LMS_GET_CLASS_BY_ID_SAFE_QUERY),
        "A8: LMS_GET_CLASS_BY_ID_SAFE_QUERY bắt buộc phải select `centre { id }`"
      );
      assert.ok(
        /\bcentre\s*\{\s*id\b/.test(gqlQueriesMod.LMS_CLASS_FIELD_BY_ID_QUERY),
        "A8: LMS_CLASS_FIELD_BY_ID_QUERY bắt buộc phải select `centre { id }`"
      );

      let fbFailGetClassById = false;
      const fbOps: string[] = [];
      let fbCapturedClassSiteId: string | undefined;
      const fbSafeDoc = JSON.parse(JSON.stringify(semiaLiveClassDoc));
      delete fbSafeDoc.courseProcess;
      delete fbSafeDoc.courseProcessId;
      const fbLetters = new Map<string, any>();
      const fallbackServer = http.createServer(async (req, res) => {
        const b = await readRequestBody(req);
        const parsed = JSON.parse(b.toString("utf8") || "{}");
        const op = String(parsed.operationName || "");
        const qStr = String(parsed.query || "");
        const vars = parsed.variables || {};
        res.writeHead(200, { "content-type": "application/json" });
        if (op === "GetClassWriteContext") {
          fbOps.push(op);
          res.end(JSON.stringify({ errors: [{ message: "Simulated write-context schema error" }] }));
          return;
        }
        if (op === "GetClassById") {
          fbOps.push(op);
          if (fbFailGetClassById) {
            res.end(JSON.stringify({ errors: [{ message: "Simulated GetClassById error" }] }));
            return;
          }
          res.end(JSON.stringify({ data: { classesById: fbSafeDoc } }));
          return;
        }
        if (op === "GetClassByIdSafe") {
          fbOps.push(op);
          const hasCentreId = /\bcentre\s*\{\s*id\b/.test(qStr);
          const outDoc = hasCentreId ? fbSafeDoc : { ...fbSafeDoc, centre: undefined };
          res.end(JSON.stringify({ data: { classesById: outDoc } }));
          return;
        }
        if (op === "UpdateSlotComment") {
          const p = vars.payload || {};
          fbCapturedClassSiteId = p.classSiteId;
          if (p.studentComment) {
            if (typeof p.studentComment.content !== "string" || p.studentComment.content.trim() === "") {
              res.end(JSON.stringify({ errors: [{ message: "content must not be empty" }] }));
              return;
            }
            for (const area of p.studentComment.byAreas || []) {
              if (area?.content !== undefined && String(area.content).trim() === "") {
                res.end(JSON.stringify({ errors: [{ message: "content must not be empty" }] }));
                return;
              }
            }
            const att = fbSafeDoc.slots[13].studentAttendance.find(
              (a: any) => a._id === p.studentComment.studentAttendanceId
            );
            if (att) {
              att.comment = p.studentComment.content;
              att.commentByAreas = p.studentComment.byAreas || [];
            }
          }
          res.end(JSON.stringify({ data: { classes: { updateSlotComment: fbSafeDoc } } }));
          return;
        }
        if (op === "FindOneByCriteria") {
          const hit = fbLetters.get("FB_LTR") || null;
          res.end(JSON.stringify({ data: { findOneByCriteria: hit } }));
          return;
        }
        if (op === "GetEmailTemplates") {
          res.end(
            JSON.stringify({
              data: {
                emailTemplates: {
                  data: [
                    {
                      id: "668d61652c6e5831186bffa7",
                      systemCode: "StudentLetter",
                      name: "Thư từ MindX",
                      content: "<div>@learnedFromMindx @suggestionsFromMindx @futureDirection</div>",
                      isActive: true,
                    },
                  ],
                },
              },
            })
          );
          return;
        }
        if (op === "CreateStudentLetters" || op === "UpdateStudentLetters") {
          const prev = op === "UpdateStudentLetters" ? fbLetters.get("FB_LTR") || {} : {};
          const rec = { id: "ltr_fb_1", status: "DRAFT", ...prev, ...vars.payload };
          fbLetters.set("FB_LTR", rec);
          res.end(
            JSON.stringify({
              data: {
                studentLetters: op === "CreateStudentLetters" ? { create: rec } : { update: rec },
              },
            })
          );
          return;
        }
        res.end(JSON.stringify({ errors: [{ message: `Unexpected fb op ${op}` }] }));
      });
      await new Promise<void>((resolve) => fallbackServer.listen(0, "127.0.0.1", resolve));
      const fbUrl = `http://127.0.0.1:${(fallbackServer.address() as { port: number }).port}/graphql`;
      try {
        // Case 1: GetClassWriteContext fails -> MUST try GetClassById BEFORE GetClassByIdSafe
        fbOps.length = 0;
        fbFailGetClassById = false;
        fbCapturedClassSiteId = undefined;
        session14EvalRepo.saveDraft({
          classId: semiaCls,
          studentId: semiaStuId,
          futureDirection: "Kiểm tra A8 fallback GetClassById ưu tiên trước Safe.",
        });
        assert.strictEqual(session14EvalRepo.approveDraft(semiaCls, semiaStuId).success, true);
        const fbRes1 = await writeMod.uploadSession14EvalViaApi({
          classId: semiaCls,
          studentIds: [semiaStuId],
          uploadClassSummary: false,
          lmsClassIdOverride: semiaLmsId,
          graphqlEndpoint: fbUrl,
        });
        assert.strictEqual(fbRes1.verifiedCount, 1, `A8 Case 1 phải VERIFIED! err=${fbRes1.results[0]?.errorMessage}`);
        assert.deepStrictEqual(
          fbOps.slice(0, 2),
          ["GetClassWriteContext", "GetClassById"],
          `A8: fetchClassWriteContext phải thử GetClassById trước GetClassByIdSafe! ops=${JSON.stringify(fbOps)}`
        );
        assert.strictEqual(fbCapturedClassSiteId, "644346f794300678908f79bc", "A8 Case 1: phải giữ nguyên classSiteId!");

        // Case 2: Both GetClassWriteContext & GetClassById fail -> GetClassByIdSafe MUST preserve centre.id (classSiteId)
        fbOps.length = 0;
        fbFailGetClassById = true;
        fbCapturedClassSiteId = undefined;
        session14EvalRepo.saveDraft({
          classId: semiaCls,
          studentId: semiaStuId,
          futureDirection: "Kiểm tra A8 fallback GetClassByIdSafe giữ centre.id.",
        });
        assert.strictEqual(session14EvalRepo.approveDraft(semiaCls, semiaStuId).success, true);
        const fbRes2 = await writeMod.uploadSession14EvalViaApi({
          classId: semiaCls,
          studentIds: [semiaStuId],
          uploadClassSummary: false,
          lmsClassIdOverride: semiaLmsId,
          graphqlEndpoint: fbUrl,
        });
        assert.strictEqual(fbRes2.verifiedCount, 1, `A8 Case 2 phải VERIFIED! err=${fbRes2.results[0]?.errorMessage}`);
        assert.deepStrictEqual(
          fbOps.slice(0, 3),
          ["GetClassWriteContext", "GetClassById", "GetClassByIdSafe"],
          `A8: Thứ tự fallback phải là WriteContext -> GetClassById -> GetClassByIdSafe! ops=${JSON.stringify(fbOps)}`
        );
        assert.strictEqual(
          fbCapturedClassSiteId,
          "644346f794300678908f79bc",
          "A8 Case 2: GetClassByIdSafe bắt buộc phải trả centre.id để gửi classSiteId!"
        );
      } finally {
        await new Promise<void>((resolve) => fallbackServer.close(() => resolve()));
      }
    } finally {
      await new Promise<void>((resolve) => strictServer.close(() => resolve()));
    }

    console.log("  -> PASS API393-08 (LIVE SEMIA05 CONTRACT + ROBOTICS PLAYWRIGHT FALLBACK)!");
    console.log("\nALL PART 2 v3.8.9 + v3.9.3 ROBOTICS SPCK & LMS WRITE API TESTS PASSED!");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      const sMod = await import("../src/lib/db/sqlite");
      sMod.getDb?.().close?.();
    } catch {}
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {}
  }
}

main().catch((err) => {
  console.error("TEST PART 2 V3.8.9 FAILED:", err);
  process.exit(1);
});
