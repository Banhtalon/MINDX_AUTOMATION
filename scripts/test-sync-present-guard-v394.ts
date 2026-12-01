/**
 * KIỂM THỬ HỒI QUY BUG A2 (`v3.9.4`) — BẢO VỆ ĐIỂM DANH `PRESENT`/`LATE` KHI QUÉT TUẦN (`preferLmsVerified: true`)
 *
 * Chạy 100% cô lập trong `os.tmpdir()` — KHÔNG chạm `data/` thật.
 *
 * Kịch bản kiểm thử:
 * - [A2-01] Buổi thường (Buổi 3): 1 HV đã có nhận xét (`VERIFIED`), 1 HV `PRESENT` chưa có nhận xét,
 *           1 HV `LATE` chưa có nhận xét, 1 HV `ABSENT` thật, 1 HV vắng mặt khỏi mảng điểm danh LMS (fallback `ABSENT`),
 *           1 HV khóa tay `PRESENT` (`versionMetaJson.fields.attendanceStatus`).
 *           Chạy `syncLmsSlotCompletionToSqlite(..., { preferLmsVerified: true })`:
 *           -> `PRESENT` giữ `PRESENT` (`DRAFT`), `LATE` giữ `LATE` (`DRAFT`), `ABSENT` giữ `ABSENT`,
 *              omitted -> `ABSENT`, manually locked -> giữ `PRESENT`.
 *           -> `getDashboardTodayTodoCards` bắt buộc trả `allDone: false` (vẫn còn nhận xét chưa hoàn thành).
 * - [A2-02] Sau khi bổ sung nhận xét LMS cho 2 HV `PRESENT` & `LATE` và chạy lại `syncLmsSlotCompletionToSqlite`
 *           với `preferLmsVerified: true`:
 *           -> Cả 2 nâng lên `VERIFIED` (giữ đúng `PRESENT` & `LATE`), `ABSENT` giữ `ABSENT`,
 *              `getDashboardTodayTodoCards` chuyển sang `allDone: true`.
 * - [A2-03] Buổi Checkpoint (Buổi 5) với `preferLmsVerified: true`:
 *           1 HV `VERIFIED`, 1 HV `PRESENT` có điểm LT/TH nhưng chưa có nhận xét, 1 HV `LATE` chưa có nhận xét,
 *           1 HV `ABSENT` thật -> `PRESENT` & `LATE` tuyệt đối không bị lật thành `ABSENT`.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-sync-a2-v394-"));
const configDir = path.join(tmpRoot, "config");
fs.mkdirSync(configDir, { recursive: true });

const realConfigDir = path.join(process.cwd(), "data", "config");
for (const cfgFile of ["courses_syllabus.json", "quick_tags.json"]) {
  const src = path.join(realConfigDir, cfgFile);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(configDir, cfgFile));
  }
}

(process.env as Record<string, string | undefined>).NODE_ENV = "test";
process.env.MINDX_DB_PATH = path.join(tmpRoot, "mindx_sync_a2.db");
process.env.MINDX_CONFIG_DIR = configDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tmpRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(configDir, "lms_class_ids.json");
process.env.ALLOWED_LOCAL_DIRS = tmpRoot;

async function main() {
  console.log("=== TEST SYNC PRESENT/LATE GUARD (BUG A2 - v3.9.4) ===");

  const {
    classSessionRepo,
    closeDb,
    getDb,
    sessionFeedbackRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const { saveRunningClasses } = await import("../src/lib/db/json-config");
  const { ClassSyncer } = await import("../src/lib/playwright/sync-class");
  const { getDashboardTodayTodoCards } = await import("../src/lib/dashboard/today-tasks");

  try {
    // =========================================================================
    // [A2-01] Regular session with preferLmsVerified: true
    // =========================================================================
    console.log("\n[A2-01] Kiểm tra preferLmsVerified=true giữ nguyên PRESENT & LATE chưa nhận xét...");
    const classId = "VT-C4K-GI91";
    const sessionId = `${classId}_SESS_03`;
    const todayDate = new Date().toISOString().slice(0, 10);

    saveRunningClasses([
      {
        classCode: classId,
        courseName: "GameMaker Intensive",
        status: "Running",
        startDate: "2026-10-01",
        endDate: "2027-02-01",
        currentSessionNumber: 3,
      } as any,
    ]);

    classSessionRepo.upsert({
      sessionId,
      classId,
      className: classId,
      sessionNumber: 3,
      date: todayDate,
      topic: "Buổi 3: Lập trình va chạm",
    });

    const roster = [
      { studentId: "A2_VERIFIED", classId, fullName: "Nguyễn Minh Anh", isActive: 1 },
      { studentId: "A2_PRESENT", classId, fullName: "Trần Gia Bảo", isActive: 1 },
      { studentId: "A2_LATE", classId, fullName: "Lê Hoàng Nam", isActive: 1 },
      { studentId: "A2_ABSENT", classId, fullName: "Phạm Khánh Linh", isActive: 1 },
      { studentId: "A2_OMITTED", classId, fullName: "Vũ Đức Thịnh", isActive: 1 },
      { studentId: "A2_LOCKED", classId, fullName: "Đặng Minh Khôi", isActive: 1 },
    ];
    for (const st of roster) {
      studentRepo.upsert(st);
    }

    // Seed manually locked PRESENT row for A2_LOCKED (omitted from LMS attendance to verify manual lock guard stays intact)
    sessionFeedbackRepo.upsert({
      classId,
      sessionId,
      studentId: "A2_LOCKED",
      attendanceStatus: "PRESENT",
      status: "DRAFT",
      finalText: "",
      versionMetaJson: JSON.stringify({
        rowVer: 2,
        fields: { attendanceStatus: { ver: 1, cid: "ui_lock", rev: 1 } },
      }),
    });

    const validComment =
      "- **Điểm mạnh của học viên:** Con hoàn thành tốt bài thực hành trên lớp.\n- **Điểm cần cải thiện:** Cần kiểm tra lại điều kiện va chạm.\n- **Lời khuyên:** Tiếp tục phát huy.";

    ClassSyncer.syncLmsSlotCompletionToSqlite({
      db: getDb(),
      classId,
      students: studentRepo.findByClass(classId, true),
      preferLmsVerified: true,
      slots: [
        { index: 0, studentAttendance: [] },
        { index: 1, studentAttendance: [] },
        {
          index: 2, // Session 3
          studentAttendance: [
            {
              student: { id: "A2_VERIFIED", fullName: "Nguyễn Minh Anh" },
              status: "ATTENDED",
              comment: validComment,
              commentByAreas: [
                {
                  type: "CONTENT",
                  commentAreaId: "67b54307f79c7bc326e017ff",
                  grade: 0,
                  content: `<p>${validComment}</p>`,
                },
              ],
            },
            {
              student: { id: "A2_PRESENT", fullName: "Trần Gia Bảo" },
              status: "ATTENDED",
              comment: "",
              commentByAreas: [],
            },
            {
              student: { id: "A2_LATE", fullName: "Lê Hoàng Nam" },
              status: "LATE",
              comment: "",
              commentByAreas: [],
            },
            {
              student: { id: "A2_ABSENT", fullName: "Phạm Khánh Linh" },
              status: "ABSENT",
              comment: "",
              commentByAreas: [],
            },
            // A2_OMITTED & A2_LOCKED intentionally omitted from LMS studentAttendance
          ],
        },
      ],
    });

    const fbVerified = sessionFeedbackRepo.findOne(classId, sessionId, "A2_VERIFIED");
    const fbPresent = sessionFeedbackRepo.findOne(classId, sessionId, "A2_PRESENT");
    const fbLate = sessionFeedbackRepo.findOne(classId, sessionId, "A2_LATE");
    const fbAbsent = sessionFeedbackRepo.findOne(classId, sessionId, "A2_ABSENT");
    const fbOmitted = sessionFeedbackRepo.findOne(classId, sessionId, "A2_OMITTED");
    const fbLocked = sessionFeedbackRepo.findOne(classId, sessionId, "A2_LOCKED");

    assert.strictEqual(fbVerified?.status, "VERIFIED");
    assert.strictEqual(fbVerified?.attendanceStatus, "PRESENT");

    assert.strictEqual(
      fbPresent?.attendanceStatus,
      "PRESENT",
      "A2-01: Học sinh ATTENDED/PRESENT chưa có nhận xét KHÔNG được bị ghi đè thành ABSENT!"
    );
    assert.strictEqual(fbPresent?.status, "DRAFT");

    assert.strictEqual(
      fbLate?.attendanceStatus,
      "LATE",
      "A2-01: Học sinh LATE chưa có nhận xét KHÔNG được bị ghi đè thành ABSENT!"
    );
    assert.strictEqual(fbLate?.status, "DRAFT");

    assert.strictEqual(
      fbAbsent?.attendanceStatus,
      "ABSENT",
      "A2-01: Học sinh ABSENT thật vẫn phải giữ nguyên ABSENT"
    );
    assert.strictEqual(
      fbOmitted?.attendanceStatus,
      "ABSENT",
      "A2-01: Học sinh vắng khỏi mảng điểm danh LMS ở buổi đã có VERIFIED vẫn áp dụng fallback ABSENT"
    );
    assert.strictEqual(
      fbLocked?.attendanceStatus,
      "PRESENT",
      "A2-01: Học sinh đã khóa tay điểm danh PRESENT không bị fallback ghi đè"
    );

    const cardsBefore = getDashboardTodayTodoCards({ limit: 24 });
    const cardBefore = cardsBefore.find((c) => c.classId === classId);
    assert.ok(cardBefore, "A2-01: Phải tìm thấy thẻ Dashboard cho lớp VT-C4K-GI91");
    assert.strictEqual(
      cardBefore!.allDone,
      false,
      "A2-01: Còn học sinh PRESENT & LATE chưa nhận xét -> Dashboard bắt buộc allDone=false!"
    );
    console.log("  -> PASS A2-01.");

    // =========================================================================
    // [A2-02] Once PRESENT, LATE & LOCKED receive LMS comments -> allDone flips to true
    // =========================================================================
    console.log("\n[A2-02] Kiểm tra khi bổ sung đủ nhận xét LMS thì Dashboard chuyển allDone=true...");
    ClassSyncer.syncLmsSlotCompletionToSqlite({
      db: getDb(),
      classId,
      students: studentRepo.findByClass(classId, true),
      preferLmsVerified: true,
      slots: [
        { index: 0, studentAttendance: [] },
        { index: 1, studentAttendance: [] },
        {
          index: 2,
          studentAttendance: [
            {
              student: { id: "A2_VERIFIED", fullName: "Nguyễn Minh Anh" },
              status: "ATTENDED",
              comment: validComment,
              commentByAreas: [
                {
                  type: "CONTENT",
                  commentAreaId: "67b54307f79c7bc326e017ff",
                  grade: 0,
                  content: `<p>${validComment}</p>`,
                },
              ],
            },
            {
              student: { id: "A2_PRESENT", fullName: "Trần Gia Bảo" },
              status: "ATTENDED",
              comment: validComment,
              commentByAreas: [
                {
                  type: "CONTENT",
                  commentAreaId: "67b54307f79c7bc326e017ff",
                  grade: 0,
                  content: `<p>${validComment}</p>`,
                },
              ],
            },
            {
              student: { id: "A2_LATE", fullName: "Lê Hoàng Nam" },
              status: "LATE_ARRIVED",
              comment: validComment,
              commentByAreas: [
                {
                  type: "CONTENT",
                  commentAreaId: "67b54307f79c7bc326e017ff",
                  grade: 0,
                  content: `<p>${validComment}</p>`,
                },
              ],
            },
            {
              student: { id: "A2_ABSENT", fullName: "Phạm Khánh Linh" },
              status: "ABSENT",
              comment: "",
              commentByAreas: [],
            },
            {
              student: { id: "A2_LOCKED", fullName: "Đặng Minh Khôi" },
              status: "PRESENT",
              comment: validComment,
              commentByAreas: [
                {
                  type: "CONTENT",
                  commentAreaId: "67b54307f79c7bc326e017ff",
                  grade: 0,
                  content: `<p>${validComment}</p>`,
                },
              ],
            },
          ],
        },
      ],
    });

    assert.strictEqual(sessionFeedbackRepo.findOne(classId, sessionId, "A2_PRESENT")?.status, "VERIFIED");
    assert.strictEqual(sessionFeedbackRepo.findOne(classId, sessionId, "A2_PRESENT")?.attendanceStatus, "PRESENT");
    assert.strictEqual(sessionFeedbackRepo.findOne(classId, sessionId, "A2_LATE")?.status, "VERIFIED");
    assert.strictEqual(sessionFeedbackRepo.findOne(classId, sessionId, "A2_LATE")?.attendanceStatus, "LATE");
    assert.strictEqual(sessionFeedbackRepo.findOne(classId, sessionId, "A2_ABSENT")?.attendanceStatus, "ABSENT");
    assert.strictEqual(sessionFeedbackRepo.findOne(classId, sessionId, "A2_OMITTED")?.attendanceStatus, "ABSENT");

    const cardsAfter = getDashboardTodayTodoCards({ limit: 24 });
    const cardAfter = cardsAfter.find((c) => c.classId === classId);
    assert.ok(cardAfter);
    assert.strictEqual(
      cardAfter!.allDone,
      true,
      "A2-02: Khi mọi học sinh đi học (PRESENT/LATE) đều đã VERIFIED và chỉ còn ABSENT -> Dashboard phải allDone=true!"
    );
    console.log("  -> PASS A2-02.");

    // =========================================================================
    // [A2-03] Checkpoint session (Buổi 5) with preferLmsVerified: true
    // =========================================================================
    console.log("\n[A2-03] Kiểm tra Checkpoint Buổi 5 với preferLmsVerified=true giữ PRESENT/LATE...");
    const cpClassId = "VT-C4K-GA92";
    const cpSessionId = `${cpClassId}_SESS_05`;
    for (const st of [
      { studentId: "CP_VERIFIED", classId: cpClassId, fullName: "Nguyễn Hải An", isActive: 1 },
      { studentId: "CP_PRESENT", classId: cpClassId, fullName: "Trần Minh Đức", isActive: 1 },
      { studentId: "CP_LATE", classId: cpClassId, fullName: "Lê Bảo Trâm", isActive: 1 },
      { studentId: "CP_ABSENT", classId: cpClassId, fullName: "Phạm Quốc Anh", isActive: 1 },
    ]) {
      studentRepo.upsert(st);
    }

    ClassSyncer.syncLmsSlotCompletionToSqlite({
      db: getDb(),
      classId: cpClassId,
      students: studentRepo.findByClass(cpClassId, true),
      preferLmsVerified: true,
      slots: [
        { index: 0, studentAttendance: [] },
        { index: 1, studentAttendance: [] },
        { index: 2, studentAttendance: [] },
        { index: 3, studentAttendance: [] },
        {
          index: 4, // Session 5 (Checkpoint 1)
          studentAttendance: [
            {
              student: { id: "CP_VERIFIED", fullName: "Nguyễn Hải An" },
              status: "ATTENDED",
              comment: "",
              commentByAreas: [
                { type: "CHECKPOINT", checkpoint: { checkpointScore: 4.5, practiceScore: 4.5 } },
                { type: "CONTENT", content: `<p>${validComment}</p>` },
              ],
            },
            {
              student: { id: "CP_PRESENT", fullName: "Trần Minh Đức" },
              status: "ATTENDED",
              comment: "",
              commentByAreas: [
                { type: "CHECKPOINT", checkpoint: { checkpointScore: 4.0, practiceScore: 3.5 } },
              ],
            },
            {
              student: { id: "CP_LATE", fullName: "Lê Bảo Trâm" },
              status: "LATE",
              comment: "",
              commentByAreas: [],
            },
            {
              student: { id: "CP_ABSENT", fullName: "Phạm Quốc Anh" },
              status: "ABSENT",
              comment: "",
              commentByAreas: [],
            },
          ],
        },
      ],
    });

    assert.strictEqual(sessionFeedbackRepo.findOne(cpClassId, cpSessionId, "CP_VERIFIED")?.status, "VERIFIED");
    assert.strictEqual(sessionFeedbackRepo.findOne(cpClassId, cpSessionId, "CP_PRESENT")?.attendanceStatus, "PRESENT");
    assert.strictEqual(sessionFeedbackRepo.findOne(cpClassId, cpSessionId, "CP_PRESENT")?.status, "DRAFT");
    assert.strictEqual(sessionFeedbackRepo.findOne(cpClassId, cpSessionId, "CP_LATE")?.attendanceStatus, "LATE");
    assert.strictEqual(sessionFeedbackRepo.findOne(cpClassId, cpSessionId, "CP_LATE")?.status, "DRAFT");
    assert.strictEqual(sessionFeedbackRepo.findOne(cpClassId, cpSessionId, "CP_ABSENT")?.attendanceStatus, "ABSENT");
    console.log("  -> PASS A2-03.");

    // =========================================================================
    // [A2-04] Regular session outer-only comment (commentByAreas: []) demotes VERIFIED -> APPROVED
    // =========================================================================
    console.log("\n[A2-04] Kiểm tra nhận xét buổi thường thiếu commentByAreas bị hạ VERIFIED -> APPROVED...");
    ClassSyncer.syncLmsSlotCompletionToSqlite({
      db: getDb(),
      classId,
      students: studentRepo.findByClass(classId, true),
      preferLmsVerified: true,
      slots: [
        { index: 0, studentAttendance: [] },
        { index: 1, studentAttendance: [] },
        {
          index: 2,
          studentAttendance: [
            {
              student: { id: "A2_VERIFIED", fullName: "Nguyễn Minh Anh" },
              status: "ATTENDED",
              comment: validComment,
              commentByAreas: [
                {
                  type: "CONTENT",
                  commentAreaId: "67b54307f79c7bc326e017ff",
                  grade: 0,
                  content: `<p>${validComment}</p>`,
                },
              ],
            },
            {
              student: { id: "A2_PRESENT", fullName: "Trần Gia Bảo" },
              status: "ATTENDED",
              comment: validComment,
              commentByAreas: [],
            },
            {
              student: { id: "A2_LATE", fullName: "Lê Hoàng Nam" },
              status: "LATE_ARRIVED",
              comment: validComment,
              commentByAreas: [],
            },
            {
              student: { id: "A2_ABSENT", fullName: "Phạm Khánh Linh" },
              status: "ABSENT",
              comment: "",
              commentByAreas: [],
            },
            {
              student: { id: "A2_LOCKED", fullName: "Đặng Minh Khôi" },
              status: "PRESENT",
              comment: validComment,
              commentByAreas: [
                {
                  type: "CONTENT",
                  commentAreaId: "67b54307f79c7bc326e017ff",
                  grade: 0,
                  content: `<p>${validComment}</p>`,
                },
              ],
            },
          ],
        },
      ],
    });

    const a24Present = sessionFeedbackRepo.findOne(classId, sessionId, "A2_PRESENT");
    const a24Late = sessionFeedbackRepo.findOne(classId, sessionId, "A2_LATE");
    assert.strictEqual(
      a24Present?.status,
      "APPROVED",
      "A2-04: VERIFIED thiếu ô CONTENT bên trong phải bị hạ về APPROVED để bấm Lưu lại"
    );
    assert.strictEqual(a24Present?.verifiedAt ?? null, null, "A2-04: verifiedAt phải bị xóa khi hạ trạng thái");
    assert.strictEqual(a24Present?.attendanceStatus, "PRESENT", "A2-04: Phải giữ nguyên PRESENT (không lật ABSENT)");
    assert.ok(
      String(a24Present?.errorMessage || "").includes("Đánh giá chung"),
      "A2-04: Phải gắn thông báo giải thích thiếu ô 'Đánh giá chung'"
    );
    assert.strictEqual(a24Late?.status, "APPROVED");
    assert.strictEqual(a24Late?.attendanceStatus, "LATE", "A2-04: Phải giữ nguyên LATE (không lật ABSENT)");

    const cardsA24 = getDashboardTodayTodoCards({ limit: 24 });
    const cardA24 = cardsA24.find((c) => c.classId === classId);
    assert.ok(cardA24);
    assert.strictEqual(
      cardA24!.allDone,
      false,
      "A2-04: Khi còn HV bị hạ APPROVED do thiếu commentByAreas -> Dashboard phải báo allDone=false!"
    );
    console.log("  -> PASS A2-04.");

    console.log("\n=== ALL BUG A2 SYNC PRESENT/LATE GUARD TESTS PASSED [A2-01..04]! ===");
  } finally {
    try {
      closeDb();
    } catch {}
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {}
  }
}

main().catch((err) => {
  console.error("TEST SYNC PRESENT GUARD V394 FAILED:", err);
  process.exit(1);
});
