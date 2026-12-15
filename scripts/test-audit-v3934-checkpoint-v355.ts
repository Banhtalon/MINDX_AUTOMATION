/**
 * REGRESSION TEST — Audit v3.9.33 Findings G11 & G13 (v3.9.34)
 *
 * Bao phủ đầy đủ (100% cô lập trong `os.tmpdir()`):
 * - [G11-01] Unit matrix cho `matchesSaveCommentMutationPayload` & `validateSaveCommentApiResponseBody`:
 *     + Chặn `longer-text` (nối thêm câu ngoài bản duyệt, thêm tiền tố lạ, thiếu chữ); giữ exact match + tiền tố chuẩn MindX.
 *     + Chặn `mixed-attendance` (`studentAttendanceId` chưa ánh xạ dù `studentId` khớp, hoặc lệch `resolvedLmsAttendanceId`).
 *     + Chặn `html-200`, `null-data` (`{ data: null }`, `{ data: {} }`, `{ data: { updateSlotComment: null } }`, `{ ok: false }`),
 *       `graphql-errors`, và mọi trường phản hồi mâu thuẫn (`response-other`: `studentId`, `slotNumber`, `classCode`, `classId`,
 *       `slotId`, `studentAttendanceId`, `comment`, cả phẳng lẫn lồng `studentComment` và `classes.updateSlotComment { id, name, slots }`).
 * - [G11-02] Real `NetworkInterceptor.waitForApiResponse` + Real Chromium Playwright E2E (`CommentSaver.saveComments`):
 *     + Kiểm chứng `html-200`, `null-data`, `response-other`, `longer-text`, `mixed-attendance` đều trả `verifiedCount = 0`, `FAILED`, `0` chạm LT/TH.
 *     + Kiểm chứng đối chứng `normal` (phản hồi `classes.updateSlotComment` chuẩn MindX) trả `verifiedCount = 1`, `VERIFIED`, `0` chạm LT/TH.
 * - [G13-01] `spckSessionRepo.saveSessionDraft`: lưu nháp Buổi 12 trống thư mục (omitted hoặc `""`) KHÔNG xóa trắng `spck_uploads`
 *            khi Buổi 13/14 còn sở hữu thư mục; vẫn giữ nguyên xóa tường minh B4 khi không có buổi nào khác giữ thư mục.
 * - [G13-02] `captureClassAppScreenshotsAndSelectThumbnails` hai buổi độc lập:
 *     + Ca A (R355-05): S12 APPROVED thư mục rỗng (`spck_uploads.localFolderPath === ""`), S13 có thư mục -> chụp S13 thành công (HTTP 200),
 *       S12 APPROVED & chữ ký SHA-256 + ảnh trên đĩa nguyên vẹn 100%.
 *     + Ca B (Hai thư mục độc lập): S12 giữ `dir12` (và `spck_uploads` giữ `dir12`), S13 giữ `dir13` -> chụp S13 chỉ chụp & cập nhật
 *       đúng `dir13` trên dòng S13, giữ nguyên 100% `spck_uploads` & dòng S12 (`dir12`).
 *     + Ca C (Chống kế thừa ngược khi chụp S13): S12 DRAFT rỗng thư mục không bị kéo thư mục S13 về S12.
 *     + Ca D (Chống xung đột chủ thư mục): chặn chụp khi thư mục S13 thuộc học viên khác.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const isolatedTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3934-g11-g13-"));
const tmpConfigDir = path.join(isolatedTmpRoot, "config");
const tmpDbPath = path.join(isolatedTmpRoot, "mindx_v3934_g11_g13.db");
const tmpRunningClassesPath = path.join(isolatedTmpRoot, "running_classes.json");
const tmpSpckRoot = path.join(isolatedTmpRoot, "spck_projects");
fs.mkdirSync(tmpConfigDir, { recursive: true });
fs.mkdirSync(tmpSpckRoot, { recursive: true });

const realConfigDir = path.resolve(process.cwd(), "data", "config");
for (const cfgFile of ["courses_syllabus.json", "quick_tags.json"]) {
  const srcPath = path.join(realConfigDir, cfgFile);
  if (fs.existsSync(srcPath)) {
    fs.copyFileSync(srcPath, path.join(tmpConfigDir, cfgFile));
  }
}

(process.env as Record<string, string | undefined>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = tmpDbPath;
process.env.MINDX_CONFIG_DIR = tmpConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = tmpRunningClassesPath;
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tmpConfigDir, "lms_class_ids.json");
process.env.ALLOWED_LOCAL_DIRS = isolatedTmpRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = isolatedTmpRoot;
process.env.MINDX_LMS_API_WRITE = "false";
process.env.HEADLESS_MODE = "true";
if (process.platform !== "win32" && !process.env.QT_QPA_PLATFORM) {
  process.env.QT_QPA_PLATFORM = "offscreen";
}
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "DUMMY_OFFLINE_ONLY";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64"
);

function sha256(text: string): string {
  return crypto.createHash("sha256").update(String(text || "").trim(), "utf8").digest("hex");
}

function makeMutation(payload: Record<string, any>, op = "UpdateSlotComment"): string {
  return JSON.stringify({
    operationName: op,
    variables: { payload },
  });
}

async function main() {
  console.log("=== [v3.9.34] KIỂM THỬ HỒI QUY G11 (CHECKPOINT VERIFICATION) & G13 (DUAL-SESSION SPCK CAPTURE) ===");

  const { chromium } = await import("playwright");
  const {
    classSessionRepo,
    closeDb,
    sessionFeedbackRepo,
    spckSessionRepo,
    spckUploadRepo,
    studentRepo,
    verifySpckSessionIntegrity,
  } = await import("../src/lib/db/sqlite");
  const {
    COMPETENCY_AREA_SPECS,
    calculateCompetencyAveragePure,
  } = await import("../src/lib/checkpoint/checkpoint-competency");
  const { BrowserManager } = await import("../src/lib/playwright/browser-manager");
  const { authService } = await import("../src/lib/playwright/auth");
  const { LmsHelpers } = await import("../src/lib/playwright/lms-helpers");
  const { NetworkInterceptor } = await import("../src/lib/playwright/network-interceptor");
  const {
    CommentSaver,
    matchesSaveCommentMutationPayload,
    validateSaveCommentApiResponseBody,
  } = await import("../src/lib/playwright/save-comments");
  const { captureClassAppScreenshotsAndSelectThumbnails } = await import(
    "../src/lib/local-files/spck-app-screenshotter"
  );

  const sampleComment = [
    "📊 **Kết quả Checkpoint 1:** Lý thuyết **4.5/5.0** | Thực hành **5.0/5.0** | Điểm năng lực **4.56/5.0**",
    "- **Điểm mạnh của học viên:** Con nắm chắc vòng lặp và hoàn thành tốt bài thực hành.",
    "- **Điểm cần cải thiện:** Chú ý rà soát lại điều kiện biên trước khi nộp.",
    "- **Lời khuyên:** Ba mẹ tiếp tục đồng hành động viên con ở chặng tiếp theo.",
  ].join("\n");
  const samplePlain = sampleComment.replace(/\*\*([^*\n]+)\*\*/g, "$1");
  const sampleHtml = sampleComment
    .split("\n")
    .map((line) => `<p>${line.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")}</p>`)
    .join("");

  const baseCtx = {
    classId: "VT-CSA04-HB",
    classCode: "VT-CSA04-HB",
    sessionId: "VT-CSA04-HB_SESS_05",
    slotNumber: 5,
    studentId: "ST_QA",
    commentText: sampleComment,
    isCheckpointModal: true,
    resolvedLmsClassId: null as string | null,
    resolvedLmsSlotId: null as string | null,
    resolvedLmsStudentId: null as string | null,
    resolvedLmsAttendanceId: null as string | null,
  };

  const mappedCtx = {
    ...baseCtx,
    resolvedLmsClassId: "67a100000000000000000001",
    resolvedLmsSlotId: "67a100000000000000000005",
    resolvedLmsStudentId: "67a1000000000000000000a1",
    resolvedLmsAttendanceId: "67a1000000000000000000b1",
  };

  let browser: any = null;
  const bm = BrowserManager.getInstance();
  const origGetPage = bm.getPage.bind(bm);
  const origEnsureAuth = authService.ensureAuthenticated.bind(authService);
  const origOpenDrawer = LmsHelpers.openClassDrawer.bind(LmsHelpers);
  const origSwitchTab = LmsHelpers.switchDrawerTab.bind(LmsHelpers);
  const origEnsureClean = LmsHelpers.ensureCleanDialogAndToast.bind(LmsHelpers);
  const origEnsureSlotReady = LmsHelpers.ensureCommentsSlotReady.bind(LmsHelpers);

  try {
    // =========================================================================
    // [G11-01] Unit Matrix: matchesSaveCommentMutationPayload & validateSaveCommentApiResponseBody
    // =========================================================================
    console.log("\n[G11-01] Kiểm thử đơn vị G11 (`longer-text`, `mixed-attendance`, `null-data`, `response-other`)...");

    // Exact match + known structured label prefix pass
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotNumber: 5,
          studentId: "ST_QA",
          comment: samplePlain,
        }),
        baseCtx
      ),
      true,
      "G11: normal exact text phải được chấp nhận"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotNumber: 5,
          studentId: "ST_QA",
          comment: `- Đánh giá chung: ${samplePlain}`,
        }),
        baseCtx
      ),
      true,
      "G11: tiền tố cấu trúc '- Đánh giá chung:' chuẩn MindX phải được chấp nhận"
    );

    // longer-text attacks MUST fail (no arbitrary substring .includes()!)
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotNumber: 5,
          studentId: "ST_QA",
          comment: `${samplePlain}. Ghi chú sai học viên, không nộp bài.`,
        }),
        baseCtx
      ),
      false,
      "G11: longer-text nối thêm đuôi ngoài bản duyệt PHẢI bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotNumber: 5,
          studentId: "ST_QA",
          comment: `Ghi chú nhầm lớp: ${samplePlain}`,
        }),
        baseCtx
      ),
      false,
      "G11: longer-text chèn tiền tố lạ PHẢI bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotNumber: 5,
          studentComment: {
            studentId: "ST_QA",
            content: `${sampleHtml}<p>Ghi chú sai học viên, không nộp bài.</p>`,
          },
        }),
        baseCtx
      ),
      false,
      "G11: nested studentComment.content nối thêm đoạn HTML ngoài bản duyệt PHẢI bị từ chối"
    );

    // mixed-attendance attacks MUST fail
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotNumber: 5,
          studentId: "ST_QA",
          studentAttendanceId: "aaaaaaaaaaaaaaaaaaaaaaaa",
          comment: samplePlain,
        }),
        baseCtx
      ),
      false,
      "G11: mixed-attendance (có studentId khớp nhưng studentAttendanceId chưa ánh xạ) PHẢI bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classId: mappedCtx.resolvedLmsClassId,
          slotId: mappedCtx.resolvedLmsSlotId,
          studentId: mappedCtx.resolvedLmsStudentId,
          studentAttendanceId: "aaaaaaaaaaaaaaaaaaaaaaaa",
          comment: samplePlain,
        }),
        mappedCtx
      ),
      false,
      "G11: studentAttendanceId lệch resolvedLmsAttendanceId PHẢI bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classId: mappedCtx.resolvedLmsClassId,
          slotId: mappedCtx.resolvedLmsSlotId,
          studentId: mappedCtx.resolvedLmsStudentId,
          studentAttendanceId: mappedCtx.resolvedLmsAttendanceId,
          comment: samplePlain,
        }),
        mappedCtx
      ),
      true,
      "G11: studentAttendanceId khớp resolvedLmsAttendanceId phải được chấp nhận"
    );

    // Response body validator: non-JSON/null/empty/errors/mismatches
    assert.equal(validateSaveCommentApiResponseBody(null, baseCtx).valid, false);
    assert.equal(validateSaveCommentApiResponseBody("<html>ok</html>", baseCtx).valid, false);
    assert.equal(validateSaveCommentApiResponseBody([], baseCtx).valid, false);
    assert.equal(validateSaveCommentApiResponseBody({ data: null }, baseCtx).valid, false);
    assert.equal(validateSaveCommentApiResponseBody({ data: {} }, baseCtx).valid, false);
    assert.equal(
      validateSaveCommentApiResponseBody({ data: { updateSlotComment: null } }, baseCtx).valid,
      false
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        { data: { classes: { updateSlotComment: null } } },
        baseCtx
      ).valid,
      false
    );
    assert.equal(
      validateSaveCommentApiResponseBody({ data: { updateSlotComment: false } }, baseCtx).valid,
      false
    );
    assert.equal(
      validateSaveCommentApiResponseBody({ data: { updateSlotComment: { ok: false } } }, baseCtx)
        .valid,
      false
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        { data: null, errors: [{ message: "Unexpected error" }] },
        baseCtx
      ).valid,
      false
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        {
          data: {
            updateSlotComment: {
              id: "other",
              studentId: "ST_OTHER",
              slotNumber: 9,
              comment: "Nội dung khác",
            },
          },
        },
        baseCtx
      ).valid,
      false,
      "G11: response-other PHẢI bị từ chối"
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        { data: { updateSlotComment: { id: "ok", studentId: "ST_OTHER" } } },
        baseCtx
      ).valid,
      false,
      "G11: phản hồi chỉ sai studentId PHẢI bị từ chối"
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        { data: { updateSlotComment: { id: "ok", slotNumber: 9 } } },
        baseCtx
      ).valid,
      false,
      "G11: phản hồi chỉ sai slotNumber PHẢI bị từ chối"
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        { data: { updateSlotComment: { id: "ok", classCode: "VT-OTHER" } } },
        baseCtx
      ).valid,
      false,
      "G11: phản hồi sai classCode PHẢI bị từ chối"
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        {
          data: {
            updateSlotComment: {
              id: "ok",
              studentComment: { studentId: "ST_QA", comment: `${samplePlain}. Đuôi lạ.` },
            },
          },
        },
        baseCtx
      ).valid,
      false,
      "G11: phản hồi nested studentComment sai nội dung PHẢI bị từ chối"
    );

    // Valid responses: flat mock & real MindX class-shaped GraphQL response
    assert.equal(
      validateSaveCommentApiResponseBody({ data: { updateSlotComment: { id: "ok" } } }, baseCtx)
        .valid,
      true
    );
    assert.equal(
      validateSaveCommentApiResponseBody({ data: { updateSlotComment: { ok: true } } }, baseCtx)
        .valid,
      true
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        {
          data: {
            classes: {
              updateSlotComment: {
                id: mappedCtx.resolvedLmsClassId,
                name: "VT-CSA04-HB",
                slots: [
                  { _id: "67a100000000000000000001", index: 0, studentAttendance: [] },
                  {
                    _id: mappedCtx.resolvedLmsSlotId,
                    index: 4,
                    studentAttendance: [
                      {
                        _id: "67a1000000000000000000b9",
                        comment: "Nhận xét của bạn khác trong cùng lớp",
                        student: { id: "67a1000000000000000000a9", fullName: "Bạn Khác" },
                      },
                      {
                        _id: mappedCtx.resolvedLmsAttendanceId,
                        comment: sampleHtml,
                        student: { id: mappedCtx.resolvedLmsStudentId, fullName: "Nguyễn Quang Anh" },
                        commentByAreas: [{ type: "CONTENT", content: sampleHtml }],
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
        mappedCtx
      ).valid,
      true,
      "G11: phản hồi classes.updateSlotComment chuẩn MindX (kèm nhiều buổi & nhiều HV) phải được chấp nhận"
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        {
          data: {
            classes: {
              updateSlotComment: {
                id: mappedCtx.resolvedLmsClassId,
                name: "VT-OTHER-CLASS",
                slots: [{ _id: mappedCtx.resolvedLmsSlotId, index: 4, studentAttendance: [] }],
              },
            },
          },
        },
        mappedCtx
      ).valid,
      false,
      "G11: classes.updateSlotComment lệch tên lớp PHẢI bị từ chối"
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        {
          data: {
            classes: {
              updateSlotComment: {
                id: mappedCtx.resolvedLmsClassId,
                name: "VT-CSA04-HB",
                slots: [
                  {
                    _id: mappedCtx.resolvedLmsSlotId,
                    index: 4,
                    studentAttendance: [
                      {
                        _id: mappedCtx.resolvedLmsAttendanceId,
                        comment: "<p>Nhận xét bị sai lệch</p>",
                        student: { id: mappedCtx.resolvedLmsStudentId, fullName: "Nguyễn Quang Anh" },
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
        mappedCtx
      ).valid,
      false,
      "G11: classes.updateSlotComment sai nội dung nhận xét của học viên đích PHẢI bị từ chối"
    );

    // [P2-G11-NESTED-RESPONSE-DEPTH] Multi-level nested plain objects (up to depth 5) + nested slot/session/class/studentAttendance
    assert.equal(
      validateSaveCommentApiResponseBody(
        {
          data: {
            updateSlotComment: {
              result: {
                studentComment: {
                  studentId: "STU_WRONG",
                  slotNumber: 9,
                },
              },
            },
          },
        },
        baseCtx
      ).valid,
      false,
      "G11-P2: phản hồi lồng 2 tầng result.studentComment sai studentId/slotNumber PHẢI bị từ chối"
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        {
          data: {
            updateSlotComment: {
              lvl1: {
                lvl2: {
                  lvl3: {
                    lvl4: {
                      studentComment: {
                        studentId: "STU_WRONG",
                      },
                    },
                  },
                },
              },
            },
          },
        },
        baseCtx
      ).valid,
      false,
      "G11-P2: phản hồi lồng sâu 5 tầng sai studentId PHẢI bị từ chối"
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        {
          data: {
            updateSlotComment: {
              result: {
                slot: { slotNumber: 9 },
              },
            },
          },
        },
        baseCtx
      ).valid,
      false,
      "G11-P2: phản hồi lồng đối tượng slot.slotNumber lệch PHẢI bị từ chối"
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        {
          data: {
            updateSlotComment: {
              result: {
                session: { index: 8 },
              },
            },
          },
        },
        baseCtx
      ).valid,
      false,
      "G11-P2: phản hồi lồng đối tượng session.index lệch PHẢI bị từ chối"
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        {
          data: {
            updateSlotComment: {
              result: {
                class: { code: "VT-OTHER" },
              },
            },
          },
        },
        baseCtx
      ).valid,
      false,
      "G11-P2: phản hồi lồng đối tượng class.code lệch PHẢI bị từ chối"
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        {
          data: {
            updateSlotComment: {
              result: {
                studentAttendance: {
                  _id: "aaaaaaaaaaaaaaaaaaaaaaaa",
                  student: { id: "ST_OTHER" },
                },
              },
            },
          },
        },
        mappedCtx
      ).valid,
      false,
      "G11-P2: phản hồi lồng đối tượng studentAttendance lệch PHẢI bị từ chối"
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        {
          data: {
            updateSlotComment: {
              result: {
                class: { id: mappedCtx.resolvedLmsClassId, code: "VT-CSA04-HB" },
                slot: { _id: mappedCtx.resolvedLmsSlotId, slotNumber: 5, index: 4 },
                studentComment: {
                  studentId: mappedCtx.resolvedLmsStudentId,
                  studentAttendanceId: mappedCtx.resolvedLmsAttendanceId,
                  content: sampleHtml,
                },
              },
            },
          },
        },
        mappedCtx
      ).valid,
      true,
      "G11-P2: phản hồi lồng hợp lệ khớp đủ class/slot/studentComment phải được chấp nhận"
    );

    // Direct NetworkInterceptor.waitForApiResponse checks (html-200, null-data, graphql-errors, ok)
    const runInterceptorBodyCheck = async (
      respFactory: () => { status: () => number; json: () => Promise<any> }
    ) => {
      const fakeResp = {
        url: () => "https://lms-api.mindx.edu.vn/graphql",
        request: () => ({
          method: () => "POST",
          postData: () =>
            JSON.stringify({
              operationName: "UpdateSlotComment",
              variables: { payload: {} },
            }),
        }),
        ...respFactory(),
      };
      const ni = new NetworkInterceptor({
        waitForResponse: async () => fakeResp,
      } as any);
      return ni.waitForApiResponse(/lms-api\.mindx\.edu\.vn/i, {
        method: "POST",
        operationName: /^UpdateSlotComment$/i,
      });
    };
    await assert.rejects(
      () =>
        runInterceptorBodyCheck(() => ({
          status: () => 200,
          json: async () => {
            throw new SyntaxError("Unexpected token '<'");
          },
        })),
      /non-JSON|malformed/i,
      "NetworkInterceptor phải từ chối HTTP 200 HTML"
    );
    await assert.rejects(
      () =>
        runInterceptorBodyCheck(() => ({
          status: () => 200,
          json: async () => ({ data: { updateSlotComment: null } }),
        })),
      /empty or null GraphQL data/i,
      "NetworkInterceptor phải từ chối GraphQL null data"
    );
    await assert.rejects(
      () =>
        runInterceptorBodyCheck(() => ({
          status: () => 200,
          json: async () => ({ data: null, errors: [{ message: "Unexpected error" }] }),
        })),
      /GraphQL errors/i,
      "NetworkInterceptor phải từ chối GraphQL errors"
    );
    await runInterceptorBodyCheck(() => ({
      status: () => 200,
      json: async () => ({ data: { updateSlotComment: { id: "ok" } } }),
    }));
    console.log("  -> PASS [G11-01].");

    // =========================================================================
    // [G11-02] Real Chromium Playwright E2E through CommentSaver + NetworkInterceptor
    // =========================================================================
    console.log("\n[G11-02] Kiểm thử Chromium thật: html-200, null-data, response-other, longer-text, mixed-attendance & normal...");
    const cpClassCode = "VT-CSA04-HB";
    const cpSessionId = `${cpClassCode}_SESS_05`;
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

    classSessionRepo.upsert({
      classId: cpClassCode,
      className: cpClassCode,
      sessionId: cpSessionId,
      sessionNumber: 5,
      date: "22/11/2026",
      topic: "Checkpoint 1",
    });
    studentRepo.upsert({
      studentId: "ST_QA",
      classId: cpClassCode,
      fullName: "Nguyễn Quang Anh",
      isActive: 1,
    });

    browser = await chromium.launch({ headless: true });

    type G11E2eMode =
      | "normal"
      | "html-200"
      | "null-data"
      | "response-other"
      | "longer-text"
      | "mixed-attendance";

    const runChromiumG11Case = async (mode: G11E2eMode) => {
      sessionFeedbackRepo.upsert({
        classId: cpClassCode,
        sessionId: cpSessionId,
        studentId: "ST_QA",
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

      const context = await browser.newContext();
      const page = await context.newPage();
      const origWait = page.waitForResponse.bind(page);
      (page as any).waitForResponse = (pred: any, opts?: any) => {
        const nextOpts =
          opts && typeof opts.timeout === "number" && opts.timeout >= 10000
            ? { ...opts, timeout: 600 }
            : opts;
        return origWait(pred, nextOpts);
      };
      (page as any).screenshot = async () => Buffer.alloc(0);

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
        if (op === "GetClassById") {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: { "Access-Control-Allow-Origin": "*" },
            body: JSON.stringify({
              data: {
                classesById: {
                  id: mappedCtx.resolvedLmsClassId,
                  name: cpClassCode,
                  students: [
                    { student: { id: mappedCtx.resolvedLmsStudentId, fullName: "Nguyễn Quang Anh" } },
                  ],
                  slots: [
                    {
                      _id: mappedCtx.resolvedLmsSlotId,
                      index: 4,
                      studentAttendance: [
                        {
                          _id: mappedCtx.resolvedLmsAttendanceId,
                          student: {
                            id: mappedCtx.resolvedLmsStudentId,
                            fullName: "Nguyễn Quang Anh",
                          },
                        },
                      ],
                    },
                  ],
                },
              },
            }),
          });
          return;
        }
        if (mode === "html-200") {
          await route.fulfill({
            status: 200,
            contentType: "text/html",
            headers: { "Access-Control-Allow-Origin": "*" },
            body: "<html><body>SSO Login Redirect</body></html>",
          });
          return;
        }
        if (mode === "null-data") {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: { "Access-Control-Allow-Origin": "*" },
            body: JSON.stringify({ data: { updateSlotComment: null } }),
          });
          return;
        }
        if (mode === "response-other") {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: { "Access-Control-Allow-Origin": "*" },
            body: JSON.stringify({
              data: {
                updateSlotComment: {
                  id: "other",
                  studentId: "ST_OTHER",
                  slotNumber: 9,
                  comment: "Nội dung khác",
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
          body: JSON.stringify({
            data: {
              classes: {
                updateSlotComment: {
                  id: mappedCtx.resolvedLmsClassId,
                  name: cpClassCode,
                  slots: [
                    {
                      _id: mappedCtx.resolvedLmsSlotId,
                      index: 4,
                      studentAttendance: [
                        {
                          _id: mappedCtx.resolvedLmsAttendanceId,
                          comment: sampleHtml,
                          student: {
                            id: mappedCtx.resolvedLmsStudentId,
                            fullName: "Nguyễn Quang Anh",
                          },
                        },
                      ],
                    },
                  ],
                },
              },
            },
          }),
        });
      });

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

      await page.goto("https://lms.mindx.edu.vn/admin/classes");
      await page.setContent(`
        <html><body>
          <div aria-labelledby="class-detail" class="MuiDrawer-paperAnchorRight">
            <div id="class-comments-slot-carousel-4" class="slot-item active"><div class="info-container">#5</div></div>
            <div class="comment-list-table">
              <table><tbody>
                <tr data-student-id="ST_QA">
                  <td>Nguyễn Quang Anh</td>
                  <td><button type="button" class="open-btn" data-stu="ST_QA">Nhận xét học sinh</button></td>
                </tr>
              </tbody></table>
            </div>
          </div>
          <div id="modal-root"></div>
        </body></html>
      `);

      await page.addScriptTag({
        content: `
          (function() {
            var dnlBlocksHtml = ${JSON.stringify(dnlBlocksHtml)};
            var mode = ${JSON.stringify(mode)};
            var mapped = ${JSON.stringify(mappedCtx)};
            window.savedHtml = "";
            window.savedRadioVals = [];
            window.ltTouches = 0;

            document.addEventListener("keydown", function(e) {
              if (e.key === "Escape") {
                document.getElementById("modal-root").innerHTML = "";
              }
            });

            function buildEditDialog(initialHtml, initialRadios) {
              var modalRoot = document.getElementById("modal-root");
              modalRoot.innerHTML =
                '<div role="dialog">' +
                '<input type="number" id="lt-num" value="4.5" />' +
                '<input type="number" id="th-num" value="5.0" />' +
                dnlBlocksHtml +
                '<div class="ql-editor" contenteditable="true" id="cp-editor">' + initialHtml + '</div>' +
                '<button type="button" id="cp-save">Save</button>' +
                '</div>';
              document.getElementById("lt-num").addEventListener("input", function() { window.ltTouches++; });
              document.getElementById("th-num").addEventListener("input", function() { window.ltTouches++; });
              if (initialRadios.length === 9) {
                for (var idx = 0; idx < 9; idx++) {
                  var r = modalRoot.querySelector('input[name="dnl_' + idx + '"][value="' + initialRadios[idx] + '"]');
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
                window.savedHtml = html;
                window.savedRadioVals = vals;
                modalRoot.innerHTML = "";

                var payload = {
                  classId: mapped.resolvedLmsClassId,
                  slotId: mapped.resolvedLmsSlotId,
                  sessionNumber: 5,
                  studentComment: {
                    studentAttendanceId: mode === "mixed-attendance"
                      ? "aaaaaaaaaaaaaaaaaaaaaaaa"
                      : mapped.resolvedLmsAttendanceId,
                    studentId: mapped.resolvedLmsStudentId,
                    content: mode === "longer-text"
                      ? html + "<p>Ghi chú sai học viên, không nộp bài.</p>"
                      : html,
                  },
                };
                await fetch("https://lms-api.mindx.edu.vn/graphql", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    operationName: "UpdateSlotComment",
                    variables: { payload: payload },
                  }),
                });
              };
            }

            document.querySelectorAll(".open-btn").forEach(function(btn) {
              btn.addEventListener("click", function() {
                if (window.savedHtml) {
                  buildEditDialog(window.savedHtml, window.savedRadioVals);
                } else {
                  buildEditDialog("", []);
                }
              });
            });
          })();
        `,
      });

      bm.getPage = async () => page;
      authService.ensureAuthenticated = async () => {};
      LmsHelpers.switchDrawerTab = async () => {};
      LmsHelpers.ensureCleanDialogAndToast = async () => {};
      LmsHelpers.ensureCommentsSlotReady = async () => ({
        drawer: page.locator('[aria-labelledby="class-detail"]').first(),
        slotItem: page.locator("#class-comments-slot-carousel-4").first(),
        isSlotActive: true,
      });
      LmsHelpers.openClassDrawer = async () => {
        if (mode !== "mixed-attendance") {
          await page.evaluate(async () => {
            await fetch("https://lms-api.mindx.edu.vn/graphql", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                operationName: "GetClassById",
                variables: { id: "67a100000000000000000001" },
              }),
            });
          });
        }
      };

      const res = await CommentSaver.saveComments({
        classId: cpClassCode,
        classCode: cpClassCode,
        sessionId: cpSessionId,
        studentId: "ST_QA",
        forcePlaywright: true,
      });
      const dbRow = sessionFeedbackRepo.findOne(cpClassCode, cpSessionId, "ST_QA");
      const ltTouches = await page.evaluate(() => (window as any).ltTouches as number);
      await context.close();
      return { res, dbRow, ltTouches };
    };

    const g11Normal = await runChromiumG11Case("normal");
    assert.equal(g11Normal.res.verifiedCount, 1, `normal phải VERIFIED: ${JSON.stringify(g11Normal.res)}`);
    assert.equal(g11Normal.dbRow?.status, "VERIFIED");
    assert.equal(g11Normal.ltTouches, 0);

    for (const badMode of [
      "html-200",
      "null-data",
      "response-other",
      "longer-text",
      "mixed-attendance",
    ] as const) {
      const out = await runChromiumG11Case(badMode);
      assert.equal(
        out.res.verifiedCount,
        0,
        `G11 Chromium E2E mode='${badMode}' tuyệt đối không được VERIFIED (actual=${JSON.stringify(out.res)})`
      );
      assert.equal(out.dbRow?.status, "FAILED", `mode='${badMode}' phải về FAILED`);
      assert.equal(out.ltTouches, 0, `mode='${badMode}' phải giữ 0 chạm LT/TH`);
    }
    console.log("  -> PASS [G11-02] (6/6 Chromium E2E scenarios).");

    // =========================================================================
    // [G13-01] spckSessionRepo.saveSessionDraft shared pool preservation & B4 explicit clear
    // =========================================================================
    console.log("\n[G13-01] Kiểm thử G13 `saveSessionDraft` bảo toàn `spck_uploads` khi S12 trống thư mục + B4 clear...");
    const g13ClassId = "VT-JSB-G13";
    const mkStudentFolder = (name: string, htmlTitle: string) => {
      const dir = path.join(tmpSpckRoot, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "index.html"),
        `<html><body style="background:#0f172a;color:#fff;font-family:sans-serif"><h1>${htmlTitle}</h1></body></html>`,
        "utf8"
      );
      return dir;
    };

    studentRepo.upsert({ studentId: "STU_S13_KEEP", classId: g13ClassId, fullName: "Nguyễn Minh Nam", isActive: 1 });
    const dirKeep13 = mkStudentFolder("nam_b13", "Nam Session 13 App");
    const keepThumb13 = path.join(dirKeep13, "thumb_13.png");
    fs.writeFileSync(keepThumb13, TINY_PNG);

    // Seed Session 13 owning dirKeep13 + shared pool
    const s13Init = spckSessionRepo.saveSessionDraft({
      classId: g13ClassId,
      studentId: "STU_S13_KEEP",
      sessionNumber: 13,
      localFolderPath: dirKeep13,
      thumbnailPath: keepThumb13,
      attachmentsJson: JSON.stringify([path.join(dirKeep13, "index.html")]),
      relatedLinksJson: JSON.stringify([{ name: "Demo", url: "https://example.com/s13" }]),
      teacherComment: "Nhận xét B13",
      isConfirmedByTeacher: 1,
    });
    assert.equal(s13Init.success, true);
    assert.equal(spckUploadRepo.findOne(g13ClassId, "STU_S13_KEEP")?.localFolderPath, dirKeep13);

    // Save Session 12 WITHOUT localFolderPath -> S12 stays "" (no backward clone), spck_uploads keeps dirKeep13 & S13 resources!
    const s12Omitted = spckSessionRepo.saveSessionDraft({
      classId: g13ClassId,
      studentId: "STU_S13_KEEP",
      sessionNumber: 12,
      teacherComment: "Nhận xét B12 không truyền thư mục",
      thumbnailPath: keepThumb13,
      attachmentsJson: "[]",
      isConfirmedByTeacher: 1,
    });
    assert.equal(s12Omitted.success, true);
    assert.equal(s12Omitted.record.localFolderPath, "", "S12 không được kế thừa ngược thư mục từ S13");
    const sharedAfterOmitted = spckUploadRepo.findOne(g13ClassId, "STU_S13_KEEP")!;
    assert.equal(
      sharedAfterOmitted.localFolderPath,
      dirKeep13,
      "G13: saveSessionDraft S12 không truyền localFolderPath KHÔNG được xóa trắng spck_uploads.localFolderPath!"
    );
    assert.ok(
      String(sharedAfterOmitted.relatedLinksJson || "").includes("https://example.com/s13"),
      "G13: tài nguyên S13 trong spck_uploads phải được bảo toàn!"
    );

    // Save Session 12 with EXPLICIT localFolderPath: "" while S13 still owns dirKeep13 -> spck_uploads STILL keeps dirKeep13!
    const s12ExplicitEmpty = spckSessionRepo.saveSessionDraft({
      classId: g13ClassId,
      studentId: "STU_S13_KEEP",
      sessionNumber: 12,
      localFolderPath: "",
      teacherComment: "Nhận xét B12 chủ động rỗng",
    });
    assert.equal(s12ExplicitEmpty.success, true);
    assert.equal(
      spckUploadRepo.findOne(g13ClassId, "STU_S13_KEEP")?.localFolderPath,
      dirKeep13,
      "G13: S12 đặt localFolderPath='' khi S13 vẫn giữ thư mục KHÔNG được xóa spck_uploads.localFolderPath!"
    );

    // B4 Non-regression: explicit clear (`localFolderPath: ""`) when NO other session holds a folder MUST still clear spck_uploads!
    studentRepo.upsert({ studentId: "STU_B4_CLEAR", classId: g13ClassId, fullName: "Trần Bảo Anh", isActive: 1 });
    const dirB4 = mkStudentFolder("b4_only_s14", "B4 Clear Test");
    spckSessionRepo.saveSessionDraft({
      classId: g13ClassId,
      studentId: "STU_B4_CLEAR",
      sessionNumber: 14,
      localFolderPath: dirB4,
      teacherComment: "Có thư mục",
      isConfirmedByTeacher: 1,
    });
    assert.equal(spckUploadRepo.findOne(g13ClassId, "STU_B4_CLEAR")?.localFolderPath, dirB4);
    spckSessionRepo.saveSessionDraft({
      classId: g13ClassId,
      studentId: "STU_B4_CLEAR",
      sessionNumber: 14,
      localFolderPath: "",
      teacherComment: "Đã gỡ thư mục",
    });
    assert.equal(
      spckUploadRepo.findOne(g13ClassId, "STU_B4_CLEAR")?.localFolderPath,
      "",
      "B4: Xóa tường minh localFolderPath='' khi không còn buổi nào khác giữ thư mục phải xóa sạch spck_uploads.localFolderPath!"
    );
    console.log("  -> PASS [G13-01].");

    // =========================================================================
    // [G13-02] captureClassAppScreenshotsAndSelectThumbnails: Dual Independent Sessions & Ownership Guard
    // =========================================================================
    console.log("\n[G13-02] Kiểm thử G13 chụp ảnh S13 độc lập khi S12 rỗng / khác thư mục & khóa xung đột...");

    // Scenario A (R355-05 shape): S12 approved with empty folder (spck_uploads.localFolderPath becomes ""), S13 owns dirKeep13
    const s12ApprovedBeforeCap = spckSessionRepo.approveSessionDraft(
      g13ClassId,
      "STU_S13_KEEP",
      12
    );
    assert.equal(s12ApprovedBeforeCap.success, true);
    assert.equal(
      spckUploadRepo.findOne(g13ClassId, "STU_S13_KEEP")?.localFolderPath,
      "",
      "Setup Ca A: sau approveSessionDraft(12) với S12 rỗng, spck_uploads.localFolderPath tạm bằng ''"
    );

    const capCaseA = await captureClassAppScreenshotsAndSelectThumbnails({
      classId: g13ClassId,
      studentIds: ["STU_S13_KEEP"],
      sessionNumber: 13,
      useAiVision: false,
    });
    assert.equal(capCaseA.results.length, 1);
    assert.equal(
      capCaseA.results[0].error,
      undefined,
      `G13 Ca A: Chụp S13 phải thành công từ thư mục của S13 dù spck_uploads trống (actual=${JSON.stringify(capCaseA.results[0])})`
    );
    assert.ok(capCaseA.results[0].capturedCount >= 1);
    assert.equal(capCaseA.results[0].folderPath, dirKeep13);
    const s12AfterCapA = spckSessionRepo.findOne(g13ClassId, "STU_S13_KEEP", 12)!;
    const s13AfterCapA = spckSessionRepo.findOne(g13ClassId, "STU_S13_KEEP", 13)!;
    assert.equal(s12AfterCapA.draftStatus, "APPROVED", "Ca A: S12 APPROVED không được đổi trạng thái");
    assert.equal(
      verifySpckSessionIntegrity(s12AfterCapA, 12),
      true,
      "Ca A: Chữ ký SHA-256 của S12 APPROVED phải nguyên vẹn 100%"
    );
    assert.equal(fs.existsSync(keepThumb13), true, "Ca A: Ảnh của S12 APPROVED phải còn trên đĩa");
    assert.ok(
      s13AfterCapA.thumbnailPath.includes("_spck_app_shots") &&
        fs.existsSync(s13AfterCapA.thumbnailPath),
      "Ca A: S13 phải nhận được ảnh chụp mới trên đĩa"
    );

    // Scenario B (Dual independent non-empty folders): S12 owns dir12 (and spck_uploads owns dir12), S13 owns dir13
    studentRepo.upsert({ studentId: "STU_DUAL", classId: g13ClassId, fullName: "Lê Minh Khoa", isActive: 1 });
    const dirDual12 = mkStudentFolder("dual_s12", "Dual Session 12");
    const dirDual13 = mkStudentFolder("dual_s13", "Dual Session 13");
    const thumbDual12 = path.join(dirDual12, "thumb_s12.png");
    fs.writeFileSync(thumbDual12, TINY_PNG);

    spckSessionRepo.saveSessionDraft({
      classId: g13ClassId,
      studentId: "STU_DUAL",
      sessionNumber: 13,
      localFolderPath: dirDual13,
      teacherComment: "Nhận xét S13 độc lập",
      isConfirmedByTeacher: 1,
    });
    spckSessionRepo.saveSessionDraft({
      classId: g13ClassId,
      studentId: "STU_DUAL",
      sessionNumber: 12,
      localFolderPath: dirDual12,
      thumbnailPath: thumbDual12,
      attachmentsJson: JSON.stringify([path.join(dirDual12, "index.html")]),
      teacherComment: "Nhận xét S12 độc lập",
      isConfirmedByTeacher: 1,
    });
    assert.equal(spckUploadRepo.findOne(g13ClassId, "STU_DUAL")?.localFolderPath, dirDual12);

    const capCaseB = await captureClassAppScreenshotsAndSelectThumbnails({
      classId: g13ClassId,
      studentIds: ["STU_DUAL"],
      sessionNumber: 13,
      useAiVision: false,
    });
    assert.equal(capCaseB.results.length, 1);
    assert.equal(capCaseB.results[0].error, undefined, `Ca B lỗi: ${capCaseB.results[0].error}`);
    assert.equal(
      capCaseB.results[0].folderPath,
      dirDual13,
      "Ca B: Chụp S13 phải ưu tiên thư mục của S13 (dirDual13), KHÔNG chụp nhầm dirDual12 của spck_uploads!"
    );
    const s13DualAfter = spckSessionRepo.findOne(g13ClassId, "STU_DUAL", 13)!;
    const s12DualAfter = spckSessionRepo.findOne(g13ClassId, "STU_DUAL", 12)!;
    const sharedDualAfter = spckUploadRepo.findOne(g13ClassId, "STU_DUAL")!;
    assert.ok(
      s13DualAfter.thumbnailPath.startsWith(dirDual13) && fs.existsSync(s13DualAfter.thumbnailPath),
      "Ca B: S13 phải được cập nhật ảnh chụp thuộc dirDual13"
    );
    assert.equal(s12DualAfter.localFolderPath, dirDual12, "Ca B: S12 phải giữ nguyên dirDual12");
    assert.equal(s12DualAfter.thumbnailPath, thumbDual12, "Ca B: S12 phải giữ nguyên ảnh bìa riêng");
    assert.equal(sharedDualAfter.localFolderPath, dirDual12, "Ca B: spck_uploads (thuộc S12) không bị ghi đè chéo bởi dirDual13");
    assert.equal(sharedDualAfter.thumbnailPath, thumbDual12, "Ca B: spck_uploads.thumbnailPath không bị trộn ảnh S13");

    // Scenario C: Empty S12 DRAFT must NOT inherit S13 folder backwards during S13 capture
    studentRepo.upsert({ studentId: "STU_NO_BACKFILL", classId: g13ClassId, fullName: "Phạm Hải An", isActive: 1 });
    const dirNoBackfill13 = mkStudentFolder("nobackfill_s13", "No Backfill S13");
    spckSessionRepo.saveSessionDraft({
      classId: g13ClassId,
      studentId: "STU_NO_BACKFILL",
      sessionNumber: 13,
      localFolderPath: dirNoBackfill13,
      teacherComment: "Nhận xét S13",
      isConfirmedByTeacher: 1,
    });
    spckSessionRepo.saveSessionDraft({
      classId: g13ClassId,
      studentId: "STU_NO_BACKFILL",
      sessionNumber: 12,
      teacherComment: "Nhận xét S12 nháp rỗng",
    });
    assert.equal(spckSessionRepo.findOne(g13ClassId, "STU_NO_BACKFILL", 12)?.localFolderPath, "");

    const capCaseC = await captureClassAppScreenshotsAndSelectThumbnails({
      classId: g13ClassId,
      studentIds: ["STU_NO_BACKFILL"],
      sessionNumber: 13,
      useAiVision: false,
    });
    assert.equal(capCaseC.results[0].error, undefined);
    assert.equal(
      spckSessionRepo.findOne(g13ClassId, "STU_NO_BACKFILL", 12)?.localFolderPath,
      "",
      "Ca C: Chụp ảnh S13 tuyệt đối không được kéo ngược thư mục S13 vào S12 đang rỗng!"
    );

    // Scenario D: Folder ownership conflict at Session 13 MUST block capture
    studentRepo.upsert({ studentId: "STU_OWNER_1", classId: g13ClassId, fullName: "Chủ Thư Mục 1", isActive: 1 });
    studentRepo.upsert({ studentId: "STU_CONFLICT_2", classId: g13ClassId, fullName: "Học Viên Trùng 2", isActive: 1 });
    const dirConflict = mkStudentFolder("conflict_s13", "Conflict Folder");
    spckSessionRepo.saveSessionDraft({
      classId: g13ClassId,
      studentId: "STU_OWNER_1",
      sessionNumber: 13,
      localFolderPath: dirConflict,
      teacherComment: "Chủ 1",
      isConfirmedByTeacher: 1,
    });
    spckSessionRepo.saveSessionDraft({
      classId: g13ClassId,
      studentId: "STU_CONFLICT_2",
      sessionNumber: 13,
      localFolderPath: dirConflict,
      teacherComment: "Chủ 2 trùng",
      isConfirmedByTeacher: 1,
    });
    const capCaseD = await captureClassAppScreenshotsAndSelectThumbnails({
      classId: g13ClassId,
      studentIds: ["STU_CONFLICT_2"],
      sessionNumber: 13,
      useAiVision: false,
    });
    assert.equal(capCaseD.results.length, 1);
    assert.equal(capCaseD.results[0].capturedCount, 0, "Ca D: Thư mục xung đột chủ tại S13 phải bị chặn (0 ảnh)");
    assert.ok(
      String(capCaseD.results[0].error || "").includes("xung đột"),
      `Ca D: Phải báo rõ lỗi xung đột sở hữu (actual=${capCaseD.results[0].error})`
    );
    console.log("  -> PASS [G13-02] (4/4 dual-session screenshot capture scenarios).");

    console.log("\n✅ TẤT CẢ KIỂM THỬ HỒI QUY G11 & G13 (v3.9.34) ĐỀU PASS 100%!");
  } finally {
    bm.getPage = origGetPage;
    authService.ensureAuthenticated = origEnsureAuth;
    LmsHelpers.openClassDrawer = origOpenDrawer;
    LmsHelpers.switchDrawerTab = origSwitchTab;
    LmsHelpers.ensureCleanDialogAndToast = origEnsureClean;
    LmsHelpers.ensureCommentsSlotReady = origEnsureSlotReady;
    if (browser) await browser.close().catch(() => {});
    closeDb();
    try {
      fs.rmSync(isolatedTmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error("❌ TEST AUDIT v3.9.34 (G11 & G13) FAILED:", err);
  process.exit(1);
});
