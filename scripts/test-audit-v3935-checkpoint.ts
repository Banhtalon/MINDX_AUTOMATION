/**
 * REGRESSION TEST — Audit v3.9.34 Finding H03 (H03a..H03h + H03control) (v3.9.35)
 *
 * Bao phủ đầy đủ (100% cô lập trong `os.tmpdir()`, KHÔNG đụng dữ liệu thật):
 * - [H03-01] Unit matrix cho `validateSaveCommentApiResponseBody`:
 *     + H03f & H03g: Bỏ qua `__typename` ở mọi tầng, KHÔNG BAO GIỜ coi boolean `false` là truthy,
 *       từ chối ngay mọi mutation key (`updateSlotComment`, `createSlotComment`, `saveSlotComment`,
 *       `commentMakeup` hoặc trường con trong `classes`) khi bằng `null`/`false`/rỗng/`{ __typename }`,
 *       nhưng vẫn chấp nhận phản hồi hợp lệ có kèm `__typename`.
 *     + H03a, H03b, H03d, H03e: Mọi định danh có mặt trên CÙNG một bản ghi `slot` hoặc
 *       `studentAttendance` khớp ít nhất 1 định danh đích đều PHẢI nhất quán 100%; đồng thời vẫn
 *       bỏ qua an toàn các buổi học khác và học viên khác trong danh sách lớp (`slots` / `studentAttendance` / `students` / `teachers`).
 *     + H03c: Chuỗi nhận xét rỗng (`""`, `"   "`, `"<p></p>"`, `commentByAreas` CONTENT rỗng) khi
 *       bản đã duyệt có nội dung PHẢI thất bại xác minh (cả trên `matchedAtt` lẫn `scope`).
 *     + H03h: Mảng không phải danh sách lớp bên trong kết quả mutation (`results`, `items`, `comments`,
 *       mảng lồng sâu hoặc mảng ở gốc mutation) kèm `ok: true` PHẢI bị kiểm tra mọi phần tử và từ chối
 *       khi chứa học viên/nội dung/cờ sai lệch.
 * - [H03-02] Real Chromium Playwright E2E (`CommentSaver.saveComments`):
 *     + `H03control` & `H03rosterControl`: `verifiedCount === 1`, SQLite `VERIFIED`, `ltTouches === 0`.
 *     + `H03a`..`H03h`: `verifiedCount === 0`, SQLite `FAILED` (!== `VERIFIED`), `ltTouches === 0`.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const isolatedTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3935-h03-"));
const tmpConfigDir = path.join(isolatedTmpRoot, "config");
const tmpDbPath = path.join(isolatedTmpRoot, "mindx_v3935_h03.db");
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
process.env.HEADLESS_MODE = "true";
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "DUMMY_OFFLINE_ONLY";

function sha256(text: string): string {
  return crypto.createHash("sha256").update(String(text || "").trim(), "utf8").digest("hex");
}

async function main() {
  console.log("=== [v3.9.35] KIỂM THỬ HỒI QUY H03 (CHECKPOINT RESPONSE VERIFICATION HARDENING) ===");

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
    validateSaveCommentApiResponseBody,
  } = await import("../src/lib/playwright/save-comments");

  const sampleComment = [
    "📊 **Kết quả Checkpoint 1:** Lý thuyết **4.5/5.0** | Thực hành **5.0/5.0** | Điểm năng lực **4.56/5.0**",
    "- **Điểm mạnh của học viên:** Con nắm chắc vòng lặp và hoàn thành tốt bài thực hành.",
    "- **Điểm cần cải thiện:** Chú ý rà soát lại điều kiện biên trước khi nộp.",
    "- **Lời khuyên:** Ba mẹ tiếp tục đồng hành động viên con ở chặng tiếp theo.",
  ].join("\n");
  const sampleHtml = sampleComment
    .split("\n")
    .map((line) => `<p>${line.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")}</p>`)
    .join("");

  const cpClassCode = "VT-CSA04-HB";
  const cpSessionId = `${cpClassCode}_SESS_05`;
  const mappedCtx = {
    classId: cpClassCode,
    classCode: cpClassCode,
    sessionId: cpSessionId,
    slotNumber: 5,
    studentId: "ST_QA",
    commentText: sampleComment,
    isCheckpointModal: true,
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
    // [H03-01] Comprehensive Unit Matrix for validateSaveCommentApiResponseBody
    // =========================================================================
    console.log("\n[H03-01] Kiểm thử đơn vị H03a..H03h + H03control + biến thể đối kháng...");

    const makeClassResult = (overrides?: {
      att?: Record<string, any>;
      slot?: Record<string, any>;
      extraAtts?: Record<string, any>[];
      extraSlots?: Record<string, any>[];
      extraClassFields?: Record<string, any>;
    }) => {
      const att = {
        _id: mappedCtx.resolvedLmsAttendanceId,
        comment: sampleHtml,
        student: { id: mappedCtx.resolvedLmsStudentId, fullName: "Nguyễn Quang Anh" },
        ...(overrides?.att || {}),
      };
      const slot = {
        _id: mappedCtx.resolvedLmsSlotId,
        index: 4,
        studentAttendance: [...(overrides?.extraAtts || []), att],
        ...(overrides?.slot || {}),
      };
      return {
        data: {
          classes: {
            __typename: "ClassMutation",
            updateSlotComment: {
              __typename: "Class",
              id: mappedCtx.resolvedLmsClassId,
              name: cpClassCode,
              slots: [...(overrides?.extraSlots || []), slot],
              ...(overrides?.extraClassFields || {}),
            },
          },
        },
      };
    };

    // Controls MUST pass
    assert.equal(
      validateSaveCommentApiResponseBody(makeClassResult(), mappedCtx).valid,
      true,
      "H03control: phản hồi classes.updateSlotComment chuẩn kèm __typename phải PASS"
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        makeClassResult({
          extraSlots: [
            { _id: "67a100000000000000000001", index: 0, studentAttendance: [] },
            { _id: "67a100000000000000000002", index: 1, studentAttendance: [] },
          ],
          extraAtts: [
            {
              _id: "67a1000000000000000000b9",
              comment: "",
              student: { id: "67a1000000000000000000a9", fullName: "Bạn Chưa Nhận Xét" },
            },
            {
              _id: "67a1000000000000000000b8",
              comment: "<p>Nhận xét bạn khác</p>",
              student: { id: "67a1000000000000000000a8", fullName: "Bạn Khác" },
            },
          ],
          att: {
            comment: sampleHtml,
            commentByAreas: [
              { type: "CONTENT", content: sampleHtml },
              { type: "CONTENT", content: "" },
              { type: "RATE", grade: 5, content: "" },
            ],
          },
          extraClassFields: {
            teachers: [{ isActive: true, teacher: { id: "T1", userId: "TEACHER_USER_1" } }],
            students: [
              { activeInClass: true, student: { id: "67a1000000000000000000a9", fullName: "Bạn Chưa Nhận Xét" } },
              { activeInClass: true, student: { id: mappedCtx.resolvedLmsStudentId, fullName: "Nguyễn Quang Anh" } },
            ],
          },
        }),
        mappedCtx
      ).valid,
      true,
      "Control roster nhiều buổi & nhiều học viên (kèm bạn khác comment rỗng, teachers/students roster, RATE + blank comp note) phải PASS"
    );

    // H03f & H03g: __typename + null / false / empty mutation results MUST fail
    const h03fgPayloads: Array<[string, unknown]> = [
      ["H03f: classes.__typename + updateSlotComment: null", { data: { classes: { __typename: "ClassMutation", updateSlotComment: null } } }],
      ["H03g: classes.updateSlotComment: false", { data: { classes: { updateSlotComment: false } } }],
      ["H03f+g: classes.__typename + updateSlotComment: false", { data: { classes: { __typename: "ClassMutation", updateSlotComment: false } } }],
      ["classes chỉ có __typename", { data: { classes: { __typename: "ClassMutation" } } }],
      ["data chỉ có __typename", { data: { __typename: "Mutation" } }],
      ["data.__typename + updateSlotComment: null", { data: { __typename: "Mutation", updateSlotComment: null } }],
      ["data.__typename + updateSlotComment: false", { data: { __typename: "Mutation", updateSlotComment: false } }],
      ["updateSlotComment chỉ có __typename", { data: { updateSlotComment: { __typename: "SlotCommentPayload" } } }],
      ["classes.updateSlotComment chỉ có __typename", { data: { classes: { __typename: "ClassMutation", updateSlotComment: { __typename: "Class" } } } }],
      ["classes.createSlotComment: null", { data: { classes: { __typename: "ClassMutation", createSlotComment: null } } }],
      ["classes.saveSlotComment: false", { data: { classes: { __typename: "ClassMutation", saveSlotComment: false } } }],
      ["classes.commentMakeup: null", { data: { classes: { __typename: "ClassMutation", commentMakeup: null } } }],
      ["classes.updateSlotComment: ''", { data: { classes: { updateSlotComment: "" } } }],
      ["classes.updateSlotComment: { updated: false }", { data: { classes: { updateSlotComment: { updated: false } } } }],
      ["classes.updateSlotComment: { id: 'ok', ok: false }", { data: { classes: { updateSlotComment: { id: "ok", ok: false } } } }],
      ["nested result.success: false", { data: { classes: { updateSlotComment: { id: "ok", result: { success: false } } } } }],
      ["nested userErrors non-empty", { data: { classes: { updateSlotComment: { id: "ok", userErrors: [{ message: "Denied" }] } } } }],
    ];
    for (const [label, payload] of h03fgPayloads) {
      assert.equal(
        validateSaveCommentApiResponseBody(payload, mappedCtx).valid,
        false,
        `${label} PHẢI thất bại`
      );
    }

    // H03a, H03b, H03d, H03e: Contradictory identifiers on same slot or attendance record MUST fail
    assert.equal(
      validateSaveCommentApiResponseBody(
        makeClassResult({
          att: {
            _id: mappedCtx.resolvedLmsAttendanceId,
            student: { id: "67a100000000000000000099" },
          },
        }),
        mappedCtx
      ).valid,
      false,
      "H03a: đúng att._id nhưng sai student.id PHẢI thất bại"
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        makeClassResult({
          slot: {
            _id: "67a100000000000000000099",
            index: 4,
          },
        }),
        mappedCtx
      ).valid,
      false,
      "H03b: đúng slot.index nhưng sai slot._id PHẢI thất bại"
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        makeClassResult({
          att: {
            _id: "67a100000000000000000099",
            student: { id: mappedCtx.resolvedLmsStudentId },
          },
        }),
        mappedCtx
      ).valid,
      false,
      "H03d: đúng student.id nhưng sai att._id PHẢI thất bại"
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        makeClassResult({
          slot: {
            _id: mappedCtx.resolvedLmsSlotId,
            index: 10,
          },
        }),
        mappedCtx
      ).valid,
      false,
      "H03e: đúng slot._id nhưng sai slot.index PHẢI thất bại"
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        makeClassResult({
          slot: {
            _id: mappedCtx.resolvedLmsSlotId,
            index: 4,
            slotNumber: 9,
          },
        }),
        mappedCtx
      ).valid,
      false,
      "H03e-variant: đúng slot._id & index nhưng sai slotNumber PHẢI thất bại"
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        makeClassResult({
          att: {
            _id: mappedCtx.resolvedLmsAttendanceId,
            studentId: mappedCtx.resolvedLmsStudentId,
            student: { id: "67a100000000000000000099" },
          },
        }),
        mappedCtx
      ).valid,
      false,
      "H03a-variant: đúng att._id & studentId nhưng sai student.id PHẢI thất bại"
    );
    assert.equal(
      validateSaveCommentApiResponseBody(
        makeClassResult({
          extraAtts: [
            {
              _id: "67a100000000000000000099",
              comment: sampleHtml,
              student: { id: mappedCtx.resolvedLmsStudentId },
            },
          ],
        }),
        mappedCtx
      ).valid,
      false,
      "H03d-variant: bản ghi mâu thuẫn đứng cạnh bản ghi hợp lệ trong studentAttendance PHẢI thất bại"
    );

    // H03c: Empty returned comment string when approved comment is non-empty MUST fail
    const h03cPayloads: Array<[string, unknown]> = [
      ["H03c: att.comment = ''", makeClassResult({ att: { comment: "" } })],
      ["H03c: att.comment = '   '", makeClassResult({ att: { comment: "   " } })],
      ["H03c: att.comment = '<p></p>'", makeClassResult({ att: { comment: "<p></p>" } })],
      ["H03c: att.comment = '<p><br/></p>'", makeClassResult({ att: { comment: "<p><br/></p>" } })],
      [
        "H03c: att.commentByAreas CONTENT rỗng duy nhất",
        makeClassResult({
          att: {
            comment: sampleHtml,
            commentByAreas: [{ type: "CONTENT", content: "" }],
          },
        }),
      ],
      [
        "H03c: scope.comment = ''",
        { data: { updateSlotComment: { id: "ok", comment: "" } } },
      ],
      [
        "H03c: scope.content = '  '",
        { data: { updateSlotComment: { studentComment: { studentId: mappedCtx.resolvedLmsStudentId, content: "  " } } } },
      ],
      [
        "H03c: scope.note = ''",
        { data: { updateSlotComment: { id: "ok", note: "" } } },
      ],
      [
        "H03c: scope.feedback = '<p>  </p>'",
        { data: { updateSlotComment: { id: "ok", feedback: "<p>  </p>" } } },
      ],
      [
        "H03c: scope.byAreas CONTENT rỗng",
        { data: { updateSlotComment: { id: "ok", byAreas: [{ type: "CONTENT", content: "" }] } } },
      ],
    ];
    for (const [label, payload] of h03cPayloads) {
      assert.equal(
        validateSaveCommentApiResponseBody(payload, mappedCtx).valid,
        false,
        `${label} PHẢI thất bại`
      );
    }

    // H03h: Non-roster arrays inside mutation result alongside ok: true MUST fail when contradictory
    const h03hPayloads: Array<[string, unknown]> = [
      [
        "H03h: ok: true + results: [{ studentId: 'WRONG', comment: 'Other' }]",
        { data: { classes: { updateSlotComment: { ok: true, results: [{ studentId: "WRONG", comment: "Other" }] } } } },
      ],
      [
        "H03h: ok: true + items: [{ student: { id: 'WRONG' } }]",
        { data: { classes: { updateSlotComment: { ok: true, items: [{ student: { id: "WRONG" } }] } } } },
      ],
      [
        "H03h: ok: true + comments: [{ studentId: target, comment: '' }]",
        {
          data: {
            classes: {
              updateSlotComment: {
                ok: true,
                comments: [{ studentId: mappedCtx.resolvedLmsStudentId, comment: "" }],
              },
            },
          },
        },
      ],
      [
        "H03h: ok: true + results chứa 1 đúng + 1 sai",
        {
          data: {
            classes: {
              updateSlotComment: {
                ok: true,
                results: [
                  { studentId: mappedCtx.resolvedLmsStudentId, comment: sampleHtml },
                  { studentId: "WRONG", comment: "Other" },
                ],
              },
            },
          },
        },
      ],
      [
        "H03h: ok: true + results: [{ ok: false }]",
        { data: { classes: { updateSlotComment: { ok: true, results: [{ ok: false }] } } } },
      ],
      [
        "H03h: lồng sâu payload.results[0].studentComment sai",
        {
          data: {
            classes: {
              updateSlotComment: {
                ok: true,
                payload: { results: [{ studentComment: { studentId: "WRONG", comment: "Other" } }] },
              },
            },
          },
        },
      ],
      [
        "H03h: gốc mutation trả trực tiếp mảng chứa phần tử sai",
        { data: { updateSlotComment: [{ studentId: "WRONG", comment: "Other" }] } },
      ],
    ];
    for (const [label, payload] of h03hPayloads) {
      assert.equal(
        validateSaveCommentApiResponseBody(payload, mappedCtx).valid,
        false,
        `${label} PHẢI thất bại`
      );
    }

    // Valid results array matching target student & comment MUST pass
    assert.equal(
      validateSaveCommentApiResponseBody(
        {
          data: {
            classes: {
              updateSlotComment: {
                ok: true,
                results: [{ studentId: mappedCtx.resolvedLmsStudentId, comment: sampleHtml }],
              },
            },
          },
        },
        mappedCtx
      ).valid,
      true,
      "H03h-control: results khớp đúng học viên và nội dung phải PASS"
    );

    // [Round 1 P2-H03-EMPTY-OR-UNIDED-ARRAYS] Empty or multi-item un-ID'd slots/studentAttendance MUST fail closed
    const h03p2ArrayPayloads: Array<[string, unknown]> = [
      [
        "P2-H03: classes.updateSlotComment slots: []",
        {
          data: {
            classes: {
              updateSlotComment: {
                id: mappedCtx.resolvedLmsClassId,
                name: cpClassCode,
                slots: [],
              },
            },
          },
        },
      ],
      [
        "P2-H03: matchedSlot.studentAttendance: []",
        {
          data: {
            classes: {
              updateSlotComment: {
                id: mappedCtx.resolvedLmsClassId,
                name: cpClassCode,
                slots: [
                  {
                    _id: mappedCtx.resolvedLmsSlotId,
                    index: 4,
                    studentAttendance: [],
                  },
                ],
              },
            },
          },
        },
      ],
      [
        "P2-H03: multi-item un-ID'd slots: [{ comment: 'WRONG1' }, { comment: 'WRONG2' }]",
        {
          data: {
            classes: {
              updateSlotComment: {
                id: mappedCtx.resolvedLmsClassId,
                name: cpClassCode,
                slots: [{ comment: "WRONG1" }, { comment: "WRONG2" }],
              },
            },
          },
        },
      ],
      [
        "P2-H03: multi-item un-ID'd studentAttendance: [{ comment: 'WRONG1' }, { comment: 'WRONG2' }]",
        {
          data: {
            classes: {
              updateSlotComment: {
                id: mappedCtx.resolvedLmsClassId,
                name: cpClassCode,
                slots: [
                  {
                    _id: mappedCtx.resolvedLmsSlotId,
                    index: 4,
                    studentAttendance: [{ comment: "WRONG1" }, { comment: "WRONG2" }],
                  },
                ],
              },
            },
          },
        },
      ],
      [
        "P2-H03: slots: [null]",
        {
          data: {
            classes: {
              updateSlotComment: {
                id: mappedCtx.resolvedLmsClassId,
                name: cpClassCode,
                slots: [null],
              },
            },
          },
        },
      ],
      [
        "P2-H03: matchedSlot.studentAttendance: [null]",
        {
          data: {
            classes: {
              updateSlotComment: {
                id: mappedCtx.resolvedLmsClassId,
                name: cpClassCode,
                slots: [
                  {
                    _id: mappedCtx.resolvedLmsSlotId,
                    index: 4,
                    studentAttendance: [null],
                  },
                ],
              },
            },
          },
        },
      ],
      [
        "P2-H03: malformed non-array slots: { slotNumber: 9 }",
        {
          data: {
            classes: {
              updateSlotComment: {
                id: mappedCtx.resolvedLmsClassId,
                name: cpClassCode,
                slots: { slotNumber: 9 },
              },
            },
          },
        },
      ],
      [
        "P2-H03: direct top-level studentAttendance: []",
        {
          data: {
            updateSlotComment: {
              id: "ok",
              studentAttendance: [],
            },
          },
        },
      ],
      [
        "P2-H03: direct top-level multi-item un-ID'd studentAttendance",
        {
          data: {
            updateSlotComment: {
              id: "ok",
              studentAttendance: [{ comment: "WRONG1" }, { comment: "WRONG2" }],
            },
          },
        },
      ],
    ];
    for (const [label, payload] of h03p2ArrayPayloads) {
      assert.equal(
        validateSaveCommentApiResponseBody(payload, mappedCtx).valid,
        false,
        `${label} PHẢI thất bại`
      );
    }

    // Minimal mocks omitting `slots` entirely MUST continue to pass
    assert.equal(
      validateSaveCommentApiResponseBody({ data: { updateSlotComment: { id: "ok" } } }, mappedCtx).valid,
      true,
      "Control mock tối giản không có slots ({ id: 'ok' }) phải PASS"
    );
    assert.equal(
      validateSaveCommentApiResponseBody({ data: { updateSlotComment: { ok: true } } }, mappedCtx).valid,
      true,
      "Control mock tối giản không có slots ({ ok: true }) phải PASS"
    );
    console.log("  -> PASS [H03-01].");

    // =========================================================================
    // [H03-02] Real Chromium Playwright E2E (H03control, H03rosterControl, H03a..H03h + P2-H03)
    // =========================================================================
    console.log("\n[H03-02] Kiểm thử Chromium thật: H03control, H03rosterControl, H03a..H03h & P2-H03...");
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

    type H03Mode =
      | "H03control"
      | "H03rosterControl"
      | "H03a"
      | "H03b"
      | "H03c"
      | "H03d"
      | "H03e"
      | "H03f"
      | "H03g"
      | "H03h"
      | "H03p2EmptySlots"
      | "H03p2EmptyAtt"
      | "H03p2UnidedSlots"
      | "H03p2UnidedAtt";

    const runChromiumH03Case = async (mode: H03Mode) => {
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

        const att: any = {
          _id: mappedCtx.resolvedLmsAttendanceId,
          comment: sampleHtml,
          student: { id: mappedCtx.resolvedLmsStudentId },
        };
        const slot: any = {
          _id: mappedCtx.resolvedLmsSlotId,
          index: 4,
          studentAttendance:
            mode === "H03rosterControl"
              ? [
                  {
                    _id: "67a1000000000000000000b9",
                    comment: "",
                    student: { id: "67a1000000000000000000a9", fullName: "Bạn Khác" },
                  },
                  att,
                ]
              : [att],
        };
        const result: any = {
          id: mappedCtx.resolvedLmsClassId,
          name: cpClassCode,
          slots:
            mode === "H03rosterControl"
              ? [{ _id: "67a100000000000000000001", index: 0, studentAttendance: [] }, slot]
              : [slot],
        };
        if (mode === "H03a") att.student.id = "67a100000000000000000099";
        if (mode === "H03b") slot._id = "67a100000000000000000099";
        if (mode === "H03c") att.comment = "";
        if (mode === "H03d") att._id = "67a100000000000000000099";
        if (mode === "H03e") slot.index = 10;
        if (mode === "H03p2EmptySlots") result.slots = [];
        if (mode === "H03p2EmptyAtt") slot.studentAttendance = [];
        if (mode === "H03p2UnidedSlots") result.slots = [{ comment: "WRONG1" }, { comment: "WRONG2" }];
        if (mode === "H03p2UnidedAtt") slot.studentAttendance = [{ comment: "WRONG1" }, { comment: "WRONG2" }];

        const response =
          mode === "H03f"
            ? { data: { classes: { __typename: "ClassMutation", updateSlotComment: null } } }
            : mode === "H03g"
            ? { data: { classes: { updateSlotComment: false } } }
            : mode === "H03h"
            ? {
                data: {
                  classes: {
                    updateSlotComment: {
                      ok: true,
                      results: [{ studentId: "WRONG", comment: "Other" }],
                    },
                  },
                },
              }
            : { data: { classes: { updateSlotComment: result } } };

        await route.fulfill({
          status: 200,
          contentType: "application/json",
          headers: { "Access-Control-Allow-Origin": "*" },
          body: JSON.stringify(response),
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

                await fetch("https://lms-api.mindx.edu.vn/graphql", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    operationName: "UpdateSlotComment",
                    variables: {
                      payload: {
                        classId: mapped.resolvedLmsClassId,
                        slotId: mapped.resolvedLmsSlotId,
                        sessionNumber: 5,
                        studentComment: {
                          studentAttendanceId: mapped.resolvedLmsAttendanceId,
                          studentId: mapped.resolvedLmsStudentId,
                          content: html,
                        },
                      },
                    },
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
      LmsHelpers.openClassDrawer = async (p: any) => {
        await p.evaluate(async () => {
          await fetch("https://lms-api.mindx.edu.vn/graphql", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ operationName: "GetClassById", variables: { id: "67a100000000000000000001" } }),
          });
        });
      };
      LmsHelpers.switchDrawerTab = async () => {};
      LmsHelpers.ensureCleanDialogAndToast = async () => {};
      LmsHelpers.ensureCommentsSlotReady = async () => ({
        drawer: page.locator('[aria-labelledby="class-detail"]').first(),
        slotItem: page.locator("#class-comments-slot-carousel-4").first(),
        isSlotActive: true,
      });

      const res = await CommentSaver.saveComments({
        classId: cpClassCode,
        classCode: cpClassCode,
        sessionId: cpSessionId,
        studentId: "ST_QA",
        forcePlaywright: true,
      });
      const ltTouches = await page.evaluate(() => (window as any).ltTouches);
      const dbRow = sessionFeedbackRepo.findOne(cpClassCode, cpSessionId, "ST_QA");
      await context.close();
      return { res, ltTouches, dbRow };
    };

    for (const okMode of ["H03control", "H03rosterControl"] as const) {
      const out = await runChromiumH03Case(okMode);
      assert.equal(out.res.verifiedCount, 1, `${okMode}: phải VERIFIED`);
      assert.equal(out.dbRow?.status, "VERIFIED", `${okMode}: SQLite phải VERIFIED`);
      assert.equal(out.ltTouches, 0, `${okMode}: 0 chạm LT/TH`);
    }

    for (const badMode of [
      "H03a",
      "H03b",
      "H03c",
      "H03d",
      "H03e",
      "H03f",
      "H03g",
      "H03h",
      "H03p2EmptySlots",
      "H03p2EmptyAtt",
      "H03p2UnidedSlots",
      "H03p2UnidedAtt",
    ] as const) {
      const out = await runChromiumH03Case(badMode);
      assert.equal(out.res.verifiedCount, 0, `${badMode}: verifiedCount PHẢI = 0`);
      assert.notEqual(out.dbRow?.status, "VERIFIED", `${badMode}: SQLite KHÔNG được VERIFIED`);
      assert.equal(out.dbRow?.status, "FAILED", `${badMode}: SQLite phải chuyển FAILED`);
      assert.equal(out.ltTouches, 0, `${badMode}: 0 chạm LT/TH`);
    }

    console.log("  -> PASS [H03-02] (14/14 Chromium E2E cases, 0 LT/TH touches).");
    console.log("\n=== TẤT CẢ KIỂM THỬ HỒI QUY v3.9.35 H03 ĐỀU ĐẠT 100%! ===");
  } finally {
    bm.getPage = origGetPage;
    authService.ensureAuthenticated = origEnsureAuth;
    LmsHelpers.openClassDrawer = origOpenDrawer;
    LmsHelpers.switchDrawerTab = origSwitchTab;
    LmsHelpers.ensureCleanDialogAndToast = origEnsureClean;
    LmsHelpers.ensureCommentsSlotReady = origEnsureSlotReady;
    if (browser) {
      await browser.close().catch(() => {});
    }
    try {
      closeDb();
    } catch {}
    fs.rmSync(isolatedTmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("FAIL test-audit-v3935-checkpoint:", err);
  process.exit(1);
});
