/**
 * REGRESSION TEST — Audit v3.9.32 Finding F13 & Checkpoint Save Predicate Hardening (v3.9.33)
 *
 * Bao phủ đầy đủ:
 * - [F13-01] Unit tests cho `matchesSaveCommentMutationPayload`:
 *     + `cp-normal`, real MindX 24-hex nested `studentComment` (`content` / `byAreas` + `RATE`), case-insensitive 24-hex.
 *     + `cp-other`, `cp-other-nested`, `studentUid`/`userId`/`student.id`, xung đột outer vs nested `studentId`.
 *     + `cp-slot-only` (`{ slotNumber: 5 }`), thiếu `studentId`, thiếu lớp cho `slotNumber` trần, thiếu nội dung nhận xét.
 *     + `cp-distinct-ids` (`aaaa...`/`bbbb...`/`cccc...`), từng ID 24-hex giả đơn lẻ, lệch ID 24-hex khi đã ánh xạ ID thật,
 *       `studentAttendanceId` chưa xác minh đơn lẻ hoặc lệch ID thật.
 *     + Nội dung `studentComment.content` lệch dù `byAreas` khớp; kiểu dữ liệu dị dạng (`studentComment: null/[]`, `byAreas: {}`).
 * - [F13-02] Real Chromium Playwright E2E (cô lập hoàn toàn trong `os.tmpdir()`):
 *     + Tự động thu thập ánh xạ ID thật (`lmsClassId`, `slotId`, `lmsStudentId`, `studentAttendanceId`) từ gói tin `GetClassById`
 *       khi mở Class Drawer; bỏ qua sạch mọi gói nhiễu (`slot-only`, `other-nested`, `distinct-ids`), chỉ chốt đúng gói thật 24-hex
 *       kèm đối chiếu Read-after-Write đủ text + 9 ô `[ĐNL]` và `0` chạm ô điểm LT/TH.
 *     + Chặn fail-closed (`verifiedCount === 0`, `FAILED`) khi máy chủ chỉ phát gói giả mạo (`cp-other-nested` / `cp-distinct-ids`).
 *     + Chặn ánh xạ nhầm `lmsStudentId` khi có 2 học viên trùng tên trong `GetClassById`.
 * - [F13-03] Bảo toàn 100% các mốc chuỗi cho harness kiểm toán nguyên bản (`checkpoint.mjs` & `fixtures.mjs`) trong `test-checkpoint-auto-v370.ts`.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const isolatedTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3933-cp-"));
const tmpConfigDir = path.join(isolatedTmpRoot, "config");
const tmpDbPath = path.join(isolatedTmpRoot, "mindx_v3933_cp.db");
const tmpRunningClassesPath = path.join(isolatedTmpRoot, "running_classes.json");
fs.mkdirSync(tmpConfigDir, { recursive: true });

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
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "DUMMY_OFFLINE_ONLY";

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
  console.log("=== [v3.9.33] KIỂM THỬ HỒI QUY F13 — SAVE-COMMENTS CHECKPOINT PREDICATE & LMS ID MAPPING ===");

  const { chromium } = await import("playwright");
  const {
    classSessionRepo,
    closeDb,
    sessionFeedbackRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const {
    COMPETENCY_AREA_SPECS,
    calculateCompetencyAveragePure,
  } = await import("../src/lib/checkpoint/checkpoint-competency");
  const { BrowserManager } = await import("../src/lib/playwright/browser-manager");
  const { authService } = await import("../src/lib/playwright/auth");
  const { LmsHelpers } = await import("../src/lib/playwright/lms-helpers");
  const {
    CommentSaver,
    matchesSaveCommentMutationPayload,
  } = await import("../src/lib/playwright/save-comments");

  const sampleComment = [
    "📊 **Kết quả Checkpoint 1:** Lý thuyết **4.5/5.0** | Thực hành **5.0/5.0** | Điểm năng lực **4.56/5.0**",
    "- **Điểm mạnh của học viên:** Con hoàn thành xuất sắc phần **vòng lặp và hàm** trong bài kiểm tra.",
    "- **Điểm cần cải thiện:** Chú ý đọc kỹ yêu cầu biên trước khi nộp bài.",
    "- **Lời khuyên:** Ba mẹ tiếp tục động viên con phát huy ở chặng tiếp theo.",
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
    // [F13-01] Pure Predicate Security & Compatibility Matrix
    // =========================================================================
    console.log("\n[F13-01] Kiểm thử ma trận lọc mutation `matchesSaveCommentMutationPayload`...");

    // Valid controls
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
      "cp-normal phải được chấp nhận"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classId: "67a100000000000000000001",
          slotId: "67a100000000000000000005",
          sessionNumber: 5,
          studentComment: {
            studentAttendanceId: "67a1000000000000000000b1",
            studentId: "67a1000000000000000000a1",
            content: sampleHtml,
            byAreas: [
              { type: "CONTENT", content: sampleHtml },
              { type: "RATE", grade: 5, content: "Mức độ xuất sắc" },
            ],
          },
        }),
        mappedCtx
      ),
      true,
      "Payload MindX thật 24-hex khớp ánh xạ phải được chấp nhận"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classId: "67A100000000000000000001",
          slotId: "67A100000000000000000005",
          studentComment: {
            studentId: "67A1000000000000000000A1",
            content: "",
            byAreas: [
              { type: "CONTENT", content: sampleHtml },
              { type: "RATE", grade: 4, content: "Mức độ tốt" },
            ],
          },
        }),
        mappedCtx
      ),
      true,
      "Checkpoint với content rỗng nhưng byAreas khớp + ID 24-hex (hoa/thường) phải được chấp nhận"
    );

    // F13 Attack 1: cp-other & cp-other-nested (and all nested student fields)
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotNumber: 5,
          studentId: "ST_OTHER",
          comment: samplePlain,
        }),
        baseCtx
      ),
      false,
      "cp-other phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotNumber: 5,
          studentComment: {
            studentId: "ST_OTHER",
            content: samplePlain,
          },
        }),
        baseCtx
      ),
      false,
      "cp-other-nested phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotNumber: 5,
          studentComment: {
            studentUid: "ST_OTHER",
            content: samplePlain,
          },
        }),
        baseCtx
      ),
      false,
      "Nested studentComment.studentUid sai phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotNumber: 5,
          studentComment: {
            userId: "ST_OTHER",
            content: samplePlain,
          },
        }),
        baseCtx
      ),
      false,
      "Nested studentComment.userId sai phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotNumber: 5,
          studentComment: {
            student: { id: "ST_OTHER" },
            content: samplePlain,
          },
        }),
        baseCtx
      ),
      false,
      "Nested studentComment.student.id sai phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotNumber: 5,
          studentId: "ST_QA",
          studentComment: {
            studentId: "ST_OTHER",
            content: samplePlain,
          },
        }),
        baseCtx
      ),
      false,
      "Xung đột outer studentId đúng nhưng nested studentComment.studentId sai phải bị từ chối"
    );

    // F13 Attack 2: cp-slot-only & missing required identifiers / comment
    assert.equal(
      matchesSaveCommentMutationPayload(makeMutation({ slotNumber: 5 }), baseCtx),
      false,
      "cp-slot-only ({ slotNumber: 5 }) phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({ classCode: "VT-CSA04-HB", slotNumber: 5, comment: samplePlain }),
        baseCtx
      ),
      false,
      "Payload thiếu studentId phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({ slotNumber: 5, studentId: "ST_QA", comment: samplePlain }),
        baseCtx
      ),
      false,
      "Payload chỉ có slotNumber trần mà thiếu mã lớp phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({ classCode: "VT-CSA04-HB", slotNumber: 5, studentId: "ST_QA" }),
        baseCtx
      ),
      false,
      "Payload thiếu nội dung nhận xét phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotNumber: 5,
          studentComment: { studentId: "ST_QA" },
        }),
        baseCtx
      ),
      false,
      "Nested studentComment thiếu content/byAreas phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotNumber: 5,
          studentComment: {
            studentAttendanceId: "dddddddddddddddddddddddd",
            content: samplePlain,
          },
        }),
        baseCtx
      ),
      false,
      "studentAttendanceId chưa ánh xạ không được thay thế chứng minh studentId"
    );

    // F13 Attack 3: cp-distinct-ids & arbitrary / mismatched 24-hex ObjectIds
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classId: "aaaaaaaaaaaaaaaaaaaaaaaa",
          slotId: "bbbbbbbbbbbbbbbbbbbbbbbb",
          studentId: "cccccccccccccccccccccccc",
          comment: samplePlain,
        }),
        baseCtx
      ),
      false,
      "cp-distinct-ids (3 ID 24-hex chưa ánh xạ) phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classId: "aaaaaaaaaaaaaaaaaaaaaaaa",
          slotNumber: 5,
          studentId: "ST_QA",
          comment: samplePlain,
        }),
        baseCtx
      ),
      false,
      "classId 24-hex chưa ánh xạ phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotId: "bbbbbbbbbbbbbbbbbbbbbbbb",
          studentId: "ST_QA",
          comment: samplePlain,
        }),
        baseCtx
      ),
      false,
      "slotId 24-hex chưa ánh xạ phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotNumber: 5,
          studentId: "cccccccccccccccccccccccc",
          comment: samplePlain,
        }),
        baseCtx
      ),
      false,
      "studentId 24-hex chưa ánh xạ phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotNumber: 5,
          studentComment: {
            studentId: "cccccccccccccccccccccccc",
            content: samplePlain,
          },
        }),
        baseCtx
      ),
      false,
      "Nested studentComment.studentId 24-hex chưa ánh xạ phải bị từ chối"
    );
    // Even when mapped IDs ARE known, wrong 24-hex values MUST be rejected
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classId: "aaaaaaaaaaaaaaaaaaaaaaaa",
          slotId: mappedCtx.resolvedLmsSlotId,
          studentId: mappedCtx.resolvedLmsStudentId,
          comment: samplePlain,
        }),
        mappedCtx
      ),
      false,
      "classId 24-hex lệch với resolvedLmsClassId phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classId: mappedCtx.resolvedLmsClassId,
          slotId: "bbbbbbbbbbbbbbbbbbbbbbbb",
          studentId: mappedCtx.resolvedLmsStudentId,
          comment: samplePlain,
        }),
        mappedCtx
      ),
      false,
      "slotId 24-hex lệch với resolvedLmsSlotId phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classId: mappedCtx.resolvedLmsClassId,
          slotId: mappedCtx.resolvedLmsSlotId,
          studentId: "cccccccccccccccccccccccc",
          comment: samplePlain,
        }),
        mappedCtx
      ),
      false,
      "studentId 24-hex lệch với resolvedLmsStudentId phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classId: mappedCtx.resolvedLmsClassId,
          slotId: mappedCtx.resolvedLmsSlotId,
          studentComment: {
            studentAttendanceId: "dddddddddddddddddddddddd",
            studentId: mappedCtx.resolvedLmsStudentId,
            content: sampleHtml,
          },
        }),
        mappedCtx
      ),
      false,
      "studentAttendanceId lệch với resolvedLmsAttendanceId phải bị từ chối"
    );

    // Content mismatch & malformed structures
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotNumber: 5,
          studentComment: {
            studentId: "ST_QA",
            content: "<p>Nội dung sai hoàn toàn</p>",
            byAreas: [{ type: "CONTENT", content: sampleHtml }],
          },
        }),
        baseCtx
      ),
      false,
      "studentComment.content sai không được vượt qua nhờ byAreas"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotNumber: 5,
          studentId: "ST_QA",
          studentComment: null,
          comment: samplePlain,
        }),
        baseCtx
      ),
      false,
      "studentComment: null phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-CSA04-HB",
          slotNumber: 5,
          studentComment: {
            studentId: "ST_QA",
            content: sampleHtml,
            byAreas: { bad: true },
          },
        }),
        baseCtx
      ),
      false,
      "studentComment.byAreas không phải mảng phải bị từ chối"
    );

    // Verifier Round 1 Finding #2: generic non-class-bound sessionId (SESSION_5 / BUOI_5) MUST NOT bypass class proof
    const genericSessCtx = {
      classId: "VT-C4K-GI30",
      classCode: "VT-C4K-GI30",
      sessionId: "SESSION_5",
      slotNumber: 5,
      studentId: "ST01",
      commentText: "Good job",
      isCheckpointModal: true,
    };
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          sessionId: "SESSION_5",
          studentId: "ST01",
          comment: "Good job",
        }),
        genericSessCtx
      ),
      false,
      "F13-P2: sessionId chung chung 'SESSION_5' không kèm mã lớp phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          sessionId: "BUOI_5",
          studentId: "ST01",
          comment: "Good job",
        }),
        { ...genericSessCtx, sessionId: "BUOI_5" }
      ),
      false,
      "F13-P2: sessionId chung chung 'BUOI_5' không kèm mã lớp phải bị từ chối"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          sessionId: "VT-C4K-GI30-HB_SESS_05",
          studentId: "ST01",
          comment: "Good job",
        }),
        { ...genericSessCtx, sessionId: "VT-C4K-GI30-HB_SESS_05" }
      ),
      false,
      "F13-P2: sessionId mang mã lớp có hậu tố gạch nối khác ('VT-C4K-GI30-HB_SESS_05' vs 'VT-C4K-GI30') không được xem là gắn lớp đích"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          classCode: "VT-C4K-GI30",
          sessionId: "SESSION_5",
          studentId: "ST01",
          comment: "Good job",
        }),
        genericSessCtx
      ),
      true,
      "F13-P2: sessionId 'SESSION_5' đi kèm classCode khớp phải được chấp nhận"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          sessionId: "VT-C4K-GI30_SESS_05",
          studentId: "ST01",
          comment: "Good job",
        }),
        { ...genericSessCtx, sessionId: "VT-C4K-GI30_SESS_05" }
      ),
      true,
      "F13-P2: sessionId gắn chặt đúng mã lớp ('VT-C4K-GI30_SESS_05') phải được chấp nhận"
    );
    assert.equal(
      matchesSaveCommentMutationPayload(
        makeMutation({
          slotId: mappedCtx.resolvedLmsSlotId,
          studentId: mappedCtx.resolvedLmsStudentId,
          comment: samplePlain,
        }),
        mappedCtx
      ),
      true,
      "F13-P2: slotId 24-hex đã xác minh từ GetClassById phải được xem là gắn lớp"
    );
    console.log("  -> PASS [F13-01] (28/28 assertions).");

    // =========================================================================
    // [F13-02] Real Chromium E2E: Passive GetClassById ID Resolution + Decoy Rejection + 9 [ĐNL]
    // =========================================================================
    console.log("\n[F13-02] Kiểm thử Chromium thật: thu thập ID từ GetClassById, chặn gói giả mạo & giữ nguyên LT/TH...");
    const classCode = "VT-CSA04-HB";
    const sessionId = `${classCode}_SESS_05`;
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
      classId: classCode,
      className: classCode,
      sessionId,
      sessionNumber: 5,
      date: "22/11/2026",
      topic: "Checkpoint 1",
    });
    studentRepo.upsert({
      studentId: "ST_QA",
      classId: classCode,
      fullName: "Nguyễn Quang Anh",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "ST_DUP_1",
      classId: classCode,
      fullName: "Trần Minh Anh",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "ST_DUP_2",
      classId: classCode,
      fullName: "Trần Minh Anh",
      isActive: 1,
    });

    const seedApprovedCp = (sid: string) => {
      sessionFeedbackRepo.upsert({
        classId: classCode,
        sessionId,
        studentId: sid,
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
    };

    browser = await chromium.launch({ headless: true });
    const runChromiumCheckpointCase = async (scenario: "decoys-then-valid-24hex" | "only-spoofed" | "dup-name-no-alias") => {
      const targetStuId = scenario === "dup-name-no-alias" ? "ST_DUP_1" : "ST_QA";
      seedApprovedCp(targetStuId);

      const context = await browser.newContext();
      const page = await context.newPage();

      // Shorten waitForResponse 16s timeout to 500ms so negative scenarios complete fast
      const origWait = page.waitForResponse.bind(page);
      (page as any).waitForResponse = (pred: any, opts?: any) => {
        const nextOpts =
          opts && typeof opts.timeout === "number" && opts.timeout >= 10000
            ? { ...opts, timeout: 500 }
            : opts;
        return origWait(pred, nextOpts);
      };
      (page as any).screenshot = async () => Buffer.alloc(0);

      const seenMutations: any[] = [];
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
                  id: "67a100000000000000000001",
                  name: classCode,
                  students: [
                    { student: { id: "67a1000000000000000000a1", fullName: "Nguyễn Quang Anh" } },
                    { student: { id: "67a1000000000000000000d1", fullName: "Trần Minh Anh" } },
                    { student: { id: "67a1000000000000000000d2", fullName: "Trần Minh Anh" } },
                  ],
                  slots: [
                    { _id: "67a100000000000000000005", index: 4, studentAttendance: [
                      { _id: "67a1000000000000000000b1", student: { id: "67a1000000000000000000a1", fullName: "Nguyễn Quang Anh" } },
                      { _id: "67a1000000000000000000b2", student: { id: "67a1000000000000000000d1", fullName: "Trần Minh Anh" } },
                      { _id: "67a1000000000000000000b3", student: { id: "67a1000000000000000000d2", fullName: "Trần Minh Anh" } },
                    ] },
                  ],
                },
              },
            }),
          });
          return;
        }
        seenMutations.push(parsed);
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          headers: { "Access-Control-Allow-Origin": "*" },
          body: JSON.stringify({ data: { updateSlotComment: { id: "ok" } } }),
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
                <tr data-student-id="ST_DUP_1">
                  <td>Trần Minh Anh</td>
                  <td><button type="button" class="open-btn" data-stu="ST_DUP_1">Nhận xét học sinh</button></td>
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
            var scenario = ${JSON.stringify(scenario)};
            window.savedHtml = "";
            window.savedRadioVals = [];
            window.ltTouches = 0;

            document.addEventListener("keydown", function(e) {
              if (e.key === "Escape") {
                document.getElementById("modal-root").innerHTML = "";
              }
            });

            function postMutation(payload) {
              return fetch("https://lms-api.mindx.edu.vn/graphql", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ operationName: "UpdateSlotComment", variables: { payload: payload } }),
              });
            }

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

                if (scenario === "decoys-then-valid-24hex") {
                  await postMutation({ slotNumber: 5 });
                  await postMutation({
                    classId: "67a100000000000000000001",
                    slotId: "67a100000000000000000005",
                    studentComment: { studentId: "67a1000000000000000000ff", content: html }
                  });
                  await postMutation({
                    classId: "aaaaaaaaaaaaaaaaaaaaaaaa",
                    slotId: "bbbbbbbbbbbbbbbbbbbbbbbb",
                    studentId: "cccccccccccccccccccccccc",
                    comment: html
                  });
                  await postMutation({
                    classId: "67a100000000000000000001",
                    slotId: "67a100000000000000000005",
                    sessionNumber: 5,
                    studentComment: {
                      studentAttendanceId: "67a1000000000000000000b1",
                      studentId: "67a1000000000000000000a1",
                      content: html,
                      byAreas: [{ type: "CONTENT", content: html }]
                    }
                  });
                } else if (scenario === "only-spoofed") {
                  await postMutation({ slotNumber: 5 });
                  await postMutation({
                    classCode: "VT-CSA04-HB",
                    slotNumber: 5,
                    studentComment: { studentId: "ST_OTHER", content: html }
                  });
                  await postMutation({
                    classId: "aaaaaaaaaaaaaaaaaaaaaaaa",
                    slotId: "bbbbbbbbbbbbbbbbbbbbbbbb",
                    studentId: "cccccccccccccccccccccccc",
                    comment: html
                  });
                } else if (scenario === "dup-name-no-alias") {
                  await postMutation({
                    classId: "67a100000000000000000001",
                    slotId: "67a100000000000000000005",
                    sessionNumber: 5,
                    studentComment: {
                      studentId: "67a1000000000000000000d1",
                      content: html
                    }
                  });
                }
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
      };

      const res = await CommentSaver.saveComments({
        classId: classCode,
        classCode,
        sessionId,
        studentId: targetStuId,
        forcePlaywright: true,
      });
      const dbRow = sessionFeedbackRepo.findOne(classCode, sessionId, targetStuId);
      const ltTouches = await page.evaluate(() => (window as any).ltTouches as number);
      await context.close();
      return { res, dbRow, ltTouches, seenMutations };
    };

    const validCase = await runChromiumCheckpointCase("decoys-then-valid-24hex");
    assert.equal(validCase.res.verifiedCount, 1, `Gói 24-hex khớp ánh xạ phải VERIFIED: ${JSON.stringify(validCase.res)}`);
    assert.equal(validCase.dbRow?.status, "VERIFIED");
    assert.equal(validCase.ltTouches, 0, "Tuyệt đối 0 chạm ô LT/TH");
    assert.equal(validCase.seenMutations.length, 4, "Phải bỏ qua đủ 3 gói nhiễu rồi mới bắt đúng gói thật thứ 4");

    const spoofedCase = await runChromiumCheckpointCase("only-spoofed");
    assert.equal(spoofedCase.res.verifiedCount, 0, "Chỉ có gói giả mạo tuyệt đối không được VERIFIED");
    assert.equal(spoofedCase.dbRow?.status, "FAILED");
    assert.equal(spoofedCase.ltTouches, 0);

    const dupNameCase = await runChromiumCheckpointCase("dup-name-no-alias");
    assert.equal(
      dupNameCase.res.verifiedCount,
      0,
      "2 học viên trùng tên trong GetClassById tuyệt đối không được suy diễn ánh xạ 24-hex studentId"
    );
    assert.equal(dupNameCase.dbRow?.status, "FAILED");
    console.log("  -> PASS [F13-02] (3/3 Chromium E2E scenarios).");

    // =========================================================================
    // [F13-03] Verify test-checkpoint-auto-v370.ts preserves repro harness anchors
    // =========================================================================
    console.log("\n[F13-03] Kiểm tra mốc chuỗi tương thích harness `checkpoint.mjs` & `fixtures.mjs`...");
    const v370Src = fs
      .readFileSync(path.resolve(process.cwd(), "scripts", "test-checkpoint-auto-v370.ts"), "utf8")
      .replace(/\r\n/g, "\n");
    assert.ok(
      v370Src.includes("const sandbox: any = {\n        module:"),
      "test-checkpoint-auto-v370.ts phải giữ nguyên mốc `const sandbox: any = {\\n        module:`"
    );
    assert.ok(
      v370Src.includes("const okSave = await runMockSave({});"),
      "test-checkpoint-auto-v370.ts phải giữ nguyên mốc `const okSave = await runMockSave({});`"
    );
    assert.ok(
      v370Src.includes("assert.equal(waitOpts.requestPredicate(validPayload), true);"),
      "test-checkpoint-auto-v370.ts phải giữ nguyên mốc `assert.equal(waitOpts.requestPredicate(validPayload), true);`"
    );
    assert.ok(
      v370Src.includes("const f02Sandbox: any = {"),
      "test-checkpoint-auto-v370.ts phải giữ nguyên mốc `const f02Sandbox: any = {`"
    );
    assert.ok(
      v370Src.includes("normalizeLmsCommentHtmlForCompare") &&
        v370Src.includes("normalizeRawPlainTextForEval"),
      "test-checkpoint-auto-v370.ts phải nạp đủ 2 hàm chuẩn hóa HTML thật vào VM sandbox"
    );
    console.log("  -> PASS [F13-03].");

    console.log("\n✅ TẤT CẢ KIỂM THỬ HỒI QUY F13 (v3.9.33) ĐỀU PASS 100%!");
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
  console.error("❌ TEST F13 FAILED:", err);
  process.exit(1);
});
