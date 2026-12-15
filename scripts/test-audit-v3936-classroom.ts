/**
 * KIỂM THỬ HỒI QUY I21 (v3.9.36) — QUẢN LÝ GIỜ HỌC (/classroom-manager)
 *
 * Bao phủ:
 * - [I21-01] `stale-apply`: Từ chối HTTP 409 + `staleIgnoredCount > 0` + 0 ghi DB (cả lô đơn lẫn lô trộn fresh+stale,
 *            đua ghi đầu expectedRowVer=0 và expectedRowVer>0 khi chưa có log) — đối xứng với `save-control`.
 * - [I21-02] `roster-added`: Áp dụng chỉ đụng đúng học viên trong `items` được chấp nhận; tuyệt đối không tự tạo
 *            PRESENT / Quick Tags / ghi chú mẫu, không xóa ghi chú riêng hay hạ APPROVED -> DRAFT cho học viên mới
 *            thêm hoặc ngoài phạm vi (cả Buổi 1..13 lẫn Buổi 14).
 * - [I21-03] Chế độ bỏ qua `items` ("Nạp Nhật ký Giờ học" từ `/session-comments`): chỉ nạp học viên thực sự có
 *            bản ghi trong `classroom_session_logs`, không bịa dữ liệu cho học viên chưa có nhật ký.
 * - [I21-04] Chế độ `requireFullRoster: true` (dùng bởi giao diện `/classroom-manager`): chặn HTTP 409 khi có
 *            học viên mới thêm, tổ hợp stale + roster_changed, báo `rosterChanged: true` khi HV vừa ngừng học,
 *            và validate chặt đầu vào (HTTP 400).
 * - [I21-05] Bảo toàn quy tắc Huy hiệu Top 3 (tối đa 3 bạn có stars >= 1), bảo vệ VERIFIED / SAVING,
 *            và kiểm toán 0 non-route exports trên `apply-to-comments/route.ts`.
 *
 * Chạy 100% cô lập trong `os.tmpdir()` — KHÔNG bao giờ chạm dữ liệu thật trong `data/`.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3936-cls-"));
  const tmpConfigDir = path.join(tmpRoot, "config");
  const tmpDbPath = path.join(tmpRoot, "test_v3936_cls.db");
  const tmpRunningClassesPath = path.join(tmpRoot, "running_classes.json");
  const tmpLmsIdsPath = path.join(tmpRoot, "lms_class_ids.json");
  fs.mkdirSync(tmpConfigDir, { recursive: true });
  fs.writeFileSync(tmpLmsIdsPath, "{}", "utf8");

  const realConfigDir = path.join(process.cwd(), "data", "config");
  for (const cfgFile of ["courses_syllabus.json", "quick_tags.json"]) {
    const srcPath = path.join(realConfigDir, cfgFile);
    if (fs.existsSync(srcPath)) {
      fs.copyFileSync(srcPath, path.join(tmpConfigDir, cfgFile));
    }
  }

  process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
  process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
  process.env.MINDX_DB_PATH = tmpDbPath;
  process.env.MINDX_CONFIG_DIR = tmpConfigDir;
  process.env.MINDX_RUNNING_CLASSES_PATH = tmpRunningClassesPath;
  process.env.MINDX_LMS_CLASS_IDS_PATH = tmpLmsIdsPath;

  const {
    classSessionRepo,
    classroomSessionLogRepo,
    closeDb,
    session14EvalRepo,
    sessionFeedbackRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const { saveRunningClasses } = await import("../src/lib/db/json-config");
  const saveRouteMod = await import("../src/app/api/classroom-manager/save/route");
  const applyRouteMod = await import("../src/app/api/classroom-manager/apply-to-comments/route");
  const { POST: savePOST } = saveRouteMod;
  const { POST: applyPOST } = applyRouteMod;

  const localHeaders = {
    host: "127.0.0.1:3000",
    "content-type": "application/json",
  };

  const postRoute = async (route: typeof savePOST, urlPath: string, payload: Record<string, unknown>) => {
    const res = await route(
      new Request(`http://127.0.0.1:3000${urlPath}`, {
        method: "POST",
        headers: localHeaders,
        body: JSON.stringify(payload),
      })
    );
    const json = await res.json();
    return { status: res.status, json };
  };

  const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");

  try {
    console.log("🚀 BẮT ĐẦU KIỂM THỬ HỒI QUY I21 (v3.9.36):", tmpRoot);

    const classId = "VT-C4K-JSA36";
    const sessionNumber = 3;
    const sessionId = `${classId}_SESS_03`;

    saveRunningClasses([
      {
        classCode: classId,
        courseName: "JS App Producer (Test I21)",
        status: "Running",
      },
    ]);

    classSessionRepo.upsert({
      classId,
      className: classId,
      sessionId,
      sessionNumber,
      topic: "Kiểm thử phạm vi & phiên bản Quản lý Giờ học",
      date: "2026-12-15",
    });

    const seedStudentAndFeedback = (
      sid: string,
      opts: {
        status?: "DRAFT" | "APPROVED" | "VERIFIED" | "SAVING";
        att?: "PRESENT" | "LATE" | "ABSENT";
        isActive?: 0 | 1;
        targetSessId?: string;
      } = {}
    ) => {
      const status = opts.status ?? "DRAFT";
      const att = opts.att ?? "ABSENT";
      const isActive = opts.isActive ?? 1;
      const targetSessId = opts.targetSessId ?? sessionId;
      studentRepo.upsert({
        classId,
        studentId: sid,
        fullName: `Học viên ${sid}`,
        isActive,
      });
      const finalText = `Nhận xét riêng đã soạn cho ${sid}`;
      sessionFeedbackRepo.upsert({
        classId,
        sessionId: targetSessId,
        studentId: sid,
        attendanceStatus: att,
        status,
        teacherNote: `Ghi chú riêng cho ${sid}`,
        quickTagsJson: JSON.stringify(["Tập trung"]),
        finalText,
        contentHash: status === "DRAFT" ? "" : sha256(finalText),
        verifiedAt: status === "VERIFIED" ? "2026-12-15T08:00:00Z" : null,
      });
    };

    const readFbSnapshot = (sid: string, targetSessId = sessionId) => {
      const fb = sessionFeedbackRepo.findOne(classId, targetSessId, sid);
      return {
        studentId: sid,
        attendanceStatus: fb?.attendanceStatus,
        teacherNote: fb?.teacherNote,
        quickTagsJson: fb?.quickTagsJson,
        status: fb?.status,
        hasHash: Boolean(fb?.contentHash),
        contentHash: fb?.contentHash || "",
      };
    };

    // =========================================================================
    // [I21-01] `stale-apply` & atomic conflict guard
    // =========================================================================
    console.log("\n[I21-01] Kiểm tra stale-apply (đơn lẻ, lô trộn, đua ghi đầu & phantom rowVer)...");
    seedStudentAndFeedback("A", { status: "DRAFT", att: "PRESENT" });

    const save1 = await postRoute(savePOST, "/api/classroom-manager/save", {
      classId,
      sessionNumber,
      items: [
        {
          studentId: "A",
          attendanceStatus: "PRESENT",
          stars: 2,
          medals: 0,
          praiseCounts: {},
          issueCounts: {},
          teacherQuickNote: "Ghi chú lần đầu",
          expectedRowVer: 0,
        },
      ],
    });
    assert.equal(save1.status, 200);
    assert.equal(save1.json.staleIgnoredCount, 0);
    const v1 = Number(classroomSessionLogRepo.findOne(classId, sessionNumber, "A")?.rowVer || 0);
    assert.equal(v1, 1);

    const save2 = await postRoute(savePOST, "/api/classroom-manager/save", {
      classId,
      sessionNumber,
      items: [
        {
          studentId: "A",
          attendanceStatus: "PRESENT",
          stars: 3,
          medals: 0,
          praiseCounts: {},
          issueCounts: {},
          teacherQuickNote: "Ghi chú mới nhất từ Tab 2",
          expectedRowVer: v1,
        },
      ],
    });
    assert.equal(save2.status, 200);
    assert.equal(save2.json.staleIgnoredCount, 0);
    const v2 = Number(classroomSessionLogRepo.findOne(classId, sessionNumber, "A")?.rowVer || 0);
    assert.ok(v2 > v1);

    // Save control rejects stale expectedRowVer
    const saveControl = await postRoute(savePOST, "/api/classroom-manager/save", {
      classId,
      sessionNumber,
      items: [
        {
          studentId: "A",
          attendanceStatus: "PRESENT",
          stars: 1,
          medals: 0,
          praiseCounts: {},
          issueCounts: {},
          teacherQuickNote: "Bản cũ từ Tab 1",
          expectedRowVer: v1,
        },
      ],
    });
    assert.equal(saveControl.status, 200);
    assert.equal(saveControl.json.staleIgnoredCount, 1);
    assert.equal(
      classroomSessionLogRepo.findOne(classId, sessionNumber, "A")?.teacherQuickNote,
      "Ghi chú mới nhất từ Tab 2"
    );

    // Apply with stale expectedRowVer MUST return 409, success=false, staleIgnoredCount=1, and 0 DB writes
    const fbABeforeStale = readFbSnapshot("A");
    const staleApply = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
      classId,
      sessionNumber,
      items: [
        {
          studentId: "A",
          attendanceStatus: "PRESENT",
          stars: 1,
          medals: 0,
          praiseCounts: {},
          issueCounts: {},
          teacherQuickNote: "Bản cũ từ Tab 1",
          expectedRowVer: v1,
        },
      ],
    });
    assert.equal(staleApply.status, 409, "[I21-01] stale-apply phải trả HTTP 409");
    assert.equal(staleApply.json.success, false, "[I21-01] stale-apply phải trả success=false");
    assert.equal(staleApply.json.conflict, true);
    assert.equal(staleApply.json.conflictReason, "stale");
    assert.equal(staleApply.json.staleIgnoredCount, 1);
    assert.deepEqual(staleApply.json.staleStudentIds, ["A"]);
    assert.equal(staleApply.json.appliedCount, 0);
    assert.equal(staleApply.json.skippedVerifiedCount, 0);
    assert.deepEqual(
      readFbSnapshot("A"),
      fbABeforeStale,
      "[I21-01] stale-apply TUYỆT ĐỐI không được ghi đè session_feedbacks của A bằng bản cũ lẫn bản DB mới"
    );
    const logAAfterStale = classroomSessionLogRepo.findOne(classId, sessionNumber, "A");
    assert.equal(logAAfterStale?.rowVer, v2);
    assert.equal(logAAfterStale?.teacherQuickNote, "Ghi chú mới nhất từ Tab 2");
    assert.equal(logAAfterStale?.appliedToCommentAt, null);

    // First-write race: expectedRowVer=0 when DB already has rowVer=2 -> 409
    const firstWriteRace = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
      classId,
      sessionNumber,
      items: [
        {
          studentId: "A",
          attendanceStatus: "PRESENT",
          stars: 1,
          medals: 0,
          praiseCounts: {},
          issueCounts: {},
          teacherQuickNote: "Đua ghi đầu expectedRowVer=0",
          expectedRowVer: 0,
        },
      ],
    });
    assert.equal(firstWriteRace.status, 409);
    assert.equal(firstWriteRace.json.staleIgnoredCount, 1);
    assert.deepEqual(readFbSnapshot("A"), fbABeforeStale);

    // Mixed batch: B is fresh (expectedRowVer=0, no log yet) + A is stale (expectedRowVer=v1) -> atomic 0 writes!
    seedStudentAndFeedback("B", { status: "DRAFT", att: "ABSENT" });
    const fbBBeforeMixed = readFbSnapshot("B");
    const mixedStaleApply = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
      classId,
      sessionNumber,
      items: [
        {
          studentId: "B",
          attendanceStatus: "PRESENT",
          stars: 4,
          medals: 0,
          praiseCounts: {},
          issueCounts: {},
          teacherQuickNote: "Không được ghi khi cùng lô có bản cũ",
          expectedRowVer: 0,
        },
        {
          studentId: "A",
          attendanceStatus: "PRESENT",
          stars: 1,
          medals: 0,
          praiseCounts: {},
          issueCounts: {},
          teacherQuickNote: "Bản cũ của A",
          expectedRowVer: v1,
        },
      ],
    });
    assert.equal(mixedStaleApply.status, 409);
    assert.equal(mixedStaleApply.json.staleIgnoredCount, 1);
    assert.equal(
      classroomSessionLogRepo.findOne(classId, sessionNumber, "B"),
      undefined,
      "[I21-01] Lô trộn có bản cũ KHÔNG được ghi log dở dang cho B"
    );
    assert.deepEqual(
      readFbSnapshot("B"),
      fbBBeforeMixed,
      "[I21-01] Lô trộn có bản cũ KHÔNG được đụng session_feedbacks của B"
    );

    // Phantom expectedRowVer > 0 when B has no log row -> 409
    const phantomVerApply = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
      classId,
      sessionNumber,
      items: [
        {
          studentId: "B",
          attendanceStatus: "PRESENT",
          stars: 2,
          medals: 0,
          praiseCounts: {},
          issueCounts: {},
          teacherQuickNote: "Phantom rowVer",
          expectedRowVer: 3,
        },
      ],
    });
    assert.equal(phantomVerApply.status, 409);
    assert.equal(phantomVerApply.json.staleIgnoredCount, 1);
    assert.equal(classroomSessionLogRepo.findOne(classId, sessionNumber, "B"), undefined);
    console.log("  -> PASS [I21-01].");

    // =========================================================================
    // [I21-02] `roster-added`: Out-of-scope & newly added students untouched (S1..13 & S14)
    // =========================================================================
    console.log("\n[I21-02] Kiểm tra roster-added không đụng học viên mới thêm / ngoài lượt gửi...");
    seedStudentAndFeedback("C", { status: "APPROVED", att: "LATE" });
    seedStudentAndFeedback("D", { status: "VERIFIED", att: "PRESENT" });
    seedStudentAndFeedback("E_INACTIVE", { status: "DRAFT", att: "ABSENT", isActive: 0 });

    const beforeOutOfScope = ["B", "C", "D", "E_INACTIVE"].map((id) => readFbSnapshot(id));
    const applyAOnly = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
      classId,
      sessionNumber,
      items: [
        {
          studentId: "A",
          attendanceStatus: "PRESENT",
          stars: 3,
          medals: 0,
          praiseCounts: { phat_bieu: 3 },
          issueCounts: {},
          teacherQuickNote: "Chỉ áp dụng cho A",
          expectedRowVer: v2,
        },
      ],
    });
    assert.equal(applyAOnly.status, 200);
    assert.equal(applyAOnly.json.success, true);
    assert.equal(applyAOnly.json.appliedCount, 1, "[I21-02] Chỉ áp dụng đúng 1 học viên A");
    assert.equal(
      applyAOnly.json.skippedVerifiedCount,
      0,
      "[I21-02] Không đếm VERIFIED ngoài phạm vi (D)"
    );
    assert.equal(applyAOnly.json.staleIgnoredCount, 0);
    assert.equal(applyAOnly.json.rosterChanged, true);
    assert.deepEqual(
      [...applyAOnly.json.missingActiveStudentIds].sort(),
      ["B", "C", "D"]
    );

    const afterOutOfScope = ["B", "C", "D", "E_INACTIVE"].map((id) => readFbSnapshot(id));
    assert.deepEqual(
      afterOutOfScope,
      beforeOutOfScope,
      "[I21-02] B (ABSENT/DRAFT), C (LATE/APPROVED+hash), D (VERIFIED), E_INACTIVE phải giữ nguyên 100%"
    );
    for (const untouchedId of ["B", "C", "D", "E_INACTIVE"]) {
      assert.equal(
        classroomSessionLogRepo.findOne(classId, sessionNumber, untouchedId),
        undefined,
        `[I21-02] Không được tạo log giả cho học viên ngoài phạm vi ${untouchedId}`
      );
    }

    const fbAAfter = sessionFeedbackRepo.findOne(classId, sessionId, "A");
    assert.ok(fbAAfter?.teacherNote?.includes("Chỉ áp dụng cho A"));
    assert.ok(
      fbAAfter?.teacherNote?.includes("Huy hiệu Top 3"),
      "[I21-02] A (3 sao) vẫn nhận đúng Huy hiệu Top 3 khi áp dụng"
    );

    // Session 14 out-of-scope protection
    session14EvalRepo.saveDraft({
      classId,
      studentId: "B",
      teacherNote: "Ghi chú B14 riêng của B",
    });
    session14EvalRepo.saveDraft({
      classId,
      studentId: "C",
      teacherNote: "Ghi chú B14 riêng của C",
    });
    const apply14AOnly = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
      classId,
      sessionNumber: 14,
      items: [
        {
          studentId: "A",
          attendanceStatus: "PRESENT",
          stars: 5,
          medals: 0,
          praiseCounts: { phat_bieu: 5 },
          issueCounts: {},
          teacherQuickNote: "Demo A rất tốt",
          expectedRowVer: 0,
        },
      ],
    });
    assert.equal(apply14AOnly.status, 200);
    assert.equal(apply14AOnly.json.appliedCount, 1);
    assert.equal(session14EvalRepo.findOne(classId, "B")?.teacherNote, "Ghi chú B14 riêng của B");
    assert.equal(session14EvalRepo.findOne(classId, "C")?.teacherNote, "Ghi chú B14 riêng của C");
    assert.equal(classroomSessionLogRepo.findOne(classId, 14, "B"), undefined);
    assert.ok(session14EvalRepo.findOne(classId, "A")?.teacherNote?.includes("[Giờ học B14]"));
    console.log("  -> PASS [I21-02].");

    // =========================================================================
    // [I21-03] Omitted `items` ("Nạp Nhật ký Giờ học"): only students with saved logs
    // =========================================================================
    console.log("\n[I21-03] Kiểm tra chế độ bỏ qua items chỉ nạp học viên có nhật ký đã lưu...");
    const sess4Id = `${classId}_SESS_04`;
    classSessionRepo.upsert({
      classId,
      className: classId,
      sessionId: sess4Id,
      sessionNumber: 4,
      topic: "Buổi 4 kiểm thử bỏ qua items",
      date: "2026-12-22",
    });
    seedStudentAndFeedback("A", { status: "DRAFT", att: "PRESENT", targetSessId: sess4Id });
    seedStudentAndFeedback("B", { status: "DRAFT", att: "ABSENT", targetSessId: sess4Id });
    seedStudentAndFeedback("C", { status: "APPROVED", att: "LATE", targetSessId: sess4Id });

    // First, zero logs in session 4 -> applying without items must be a clean no-op
    const beforeSess4Empty = ["A", "B", "C"].map((id) => readFbSnapshot(id, sess4Id));
    const emptyOmittedApply = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
      classId,
      sessionNumber: 4,
    });
    assert.equal(emptyOmittedApply.status, 200);
    assert.equal(emptyOmittedApply.json.success, true);
    assert.equal(emptyOmittedApply.json.appliedCount, 0);
    assert.deepEqual(
      ["A", "B", "C"].map((id) => readFbSnapshot(id, sess4Id)),
      beforeSess4Empty,
      "[I21-03] Buổi chưa có log -> apply không items không được tổng hợp dữ liệu giả"
    );

    // Save log ONLY for A in session 4, then apply without items -> ONLY A applied, B & C untouched!
    await postRoute(savePOST, "/api/classroom-manager/save", {
      classId,
      sessionNumber: 4,
      items: [
        {
          studentId: "A",
          attendanceStatus: "PRESENT",
          stars: 2,
          medals: 0,
          praiseCounts: { phat_bieu: 2 },
          issueCounts: {},
          teacherQuickNote: "Log buổi 4 của A",
          expectedRowVer: 0,
        },
      ],
    });
    const beforeSess4BC = ["B", "C"].map((id) => readFbSnapshot(id, sess4Id));
    const omittedApplyWithA = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
      classId,
      sessionNumber: 4,
    });
    assert.equal(omittedApplyWithA.status, 200);
    assert.equal(omittedApplyWithA.json.appliedCount, 1);
    assert.deepEqual(
      ["B", "C"].map((id) => readFbSnapshot(id, sess4Id)),
      beforeSess4BC,
      "[I21-03] B & C không có log buổi 4 phải được giữ nguyên 100%"
    );
    assert.equal(classroomSessionLogRepo.findOne(classId, 4, "B"), undefined);
    assert.equal(classroomSessionLogRepo.findOne(classId, 4, "C"), undefined);
    assert.ok(sessionFeedbackRepo.findOne(classId, sess4Id, "A")?.teacherNote?.includes("Log buổi 4 của A"));
    console.log("  -> PASS [I21-03].");

    // =========================================================================
    // [I21-04] `requireFullRoster: true` strict UI conflict guard & validation
    // =========================================================================
    console.log("\n[I21-04] Kiểm tra requireFullRoster: true (roster_changed, stale+roster, deactivated)...");
    const v3A = Number(classroomSessionLogRepo.findOne(classId, sessionNumber, "A")?.rowVer || 0);
    const rosterConflict = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
      classId,
      sessionNumber,
      requireFullRoster: true,
      items: [
        {
          studentId: "A",
          attendanceStatus: "PRESENT",
          stars: 4,
          medals: 0,
          praiseCounts: {},
          issueCounts: {},
          teacherQuickNote: "Không được ghi khi thiếu B, C, D",
          expectedRowVer: v3A,
        },
      ],
    });
    assert.equal(rosterConflict.status, 409, "[I21-04] requireFullRoster thiếu HV mới phải trả HTTP 409");
    assert.equal(rosterConflict.json.success, false);
    assert.equal(rosterConflict.json.conflict, true);
    assert.equal(rosterConflict.json.conflictReason, "roster_changed");
    assert.equal(rosterConflict.json.rosterChanged, true);
    assert.equal(rosterConflict.json.staleIgnoredCount, 0);
    assert.equal(rosterConflict.json.appliedCount, 0);
    assert.deepEqual([...rosterConflict.json.missingActiveStudentIds].sort(), ["B", "C", "D"]);
    assert.equal(
      classroomSessionLogRepo.findOne(classId, sessionNumber, "A")?.rowVer,
      v3A,
      "[I21-04] Khi conflict roster_changed, ngay cả log của A cũng không bị ghi thêm"
    );

    // Combined stale + roster_changed
    const combinedConflict = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
      classId,
      sessionNumber,
      requireFullRoster: true,
      items: [
        {
          studentId: "A",
          attendanceStatus: "PRESENT",
          stars: 1,
          medals: 0,
          praiseCounts: {},
          issueCounts: {},
          teacherQuickNote: "Vừa cũ vừa thiếu danh sách",
          expectedRowVer: 1,
        },
      ],
    });
    assert.equal(combinedConflict.status, 409);
    assert.equal(combinedConflict.json.conflictReason, "stale_and_roster_changed");
    assert.equal(combinedConflict.json.staleIgnoredCount, 1);
    assert.equal(combinedConflict.json.rosterChanged, true);

    // Deactivated student from same class -> 400 with rosterChanged: true
    const deactivatedRes = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
      classId,
      sessionNumber,
      requireFullRoster: true,
      items: [
        {
          studentId: "E_INACTIVE",
          attendanceStatus: "PRESENT",
          stars: 1,
          medals: 0,
          praiseCounts: {},
          issueCounts: {},
          teacherQuickNote: "",
          expectedRowVer: 0,
        },
      ],
    });
    assert.equal(deactivatedRes.status, 400);
    assert.equal(deactivatedRes.json.rosterChanged, true);

    // Invalid requireFullRoster / empty items -> 400
    const badFlag = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
      classId,
      sessionNumber,
      requireFullRoster: "true",
      items: [],
    });
    assert.equal(badFlag.status, 400);

    const missingItemsWithFullFlag = await postRoute(
      applyPOST,
      "/api/classroom-manager/apply-to-comments",
      {
        classId,
        sessionNumber,
        requireFullRoster: true,
      }
    );
    assert.equal(missingItemsWithFullFlag.status, 400);
    console.log("  -> PASS [I21-04].");

    // =========================================================================
    // [I21-05] Top 3 badge rule, VERIFIED/SAVING protection & 0 non-route exports
    // =========================================================================
    console.log("\n[I21-05] Kiểm tra Top 3 (tối đa 3 bạn >= 1 sao), bảo vệ VERIFIED/SAVING & route exports...");
    const sess5Id = `${classId}_SESS_05`;
    classSessionRepo.upsert({
      classId,
      className: classId,
      sessionId: sess5Id,
      sessionNumber: 5,
      topic: "Buổi 5 kiểm thử Top 3 & VERIFIED/SAVING",
      date: "2026-12-29",
    });
    seedStudentAndFeedback("F", { status: "SAVING", att: "PRESENT", targetSessId: sess5Id });
    seedStudentAndFeedback("A", { status: "DRAFT", att: "PRESENT", targetSessId: sess5Id });
    seedStudentAndFeedback("B", { status: "DRAFT", att: "PRESENT", targetSessId: sess5Id });
    seedStudentAndFeedback("C", { status: "APPROVED", att: "PRESENT", targetSessId: sess5Id });
    seedStudentAndFeedback("D", { status: "VERIFIED", att: "PRESENT", targetSessId: sess5Id });

    const beforeLockedDF = [readFbSnapshot("D", sess5Id), readFbSnapshot("F", sess5Id)];
    const fullApply5 = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
      classId,
      sessionNumber: 5,
      requireFullRoster: true,
      items: [
        { studentId: "A", attendanceStatus: "PRESENT", stars: 6, medals: 0, praiseCounts: { phat_bieu: 6 }, issueCounts: {}, teacherQuickNote: "", expectedRowVer: 0 },
        { studentId: "B", attendanceStatus: "PRESENT", stars: 5, medals: 0, praiseCounts: { phat_bieu: 5 }, issueCounts: {}, teacherQuickNote: "", expectedRowVer: 0 },
        { studentId: "C", attendanceStatus: "PRESENT", stars: 4, medals: 0, praiseCounts: { phat_bieu: 4 }, issueCounts: {}, teacherQuickNote: "", expectedRowVer: 0 },
        { studentId: "D", attendanceStatus: "PRESENT", stars: 3, medals: 0, praiseCounts: { phat_bieu: 3 }, issueCounts: {}, teacherQuickNote: "", expectedRowVer: 0 },
        { studentId: "F", attendanceStatus: "PRESENT", stars: 0, medals: 0, praiseCounts: {}, issueCounts: {}, teacherQuickNote: "", expectedRowVer: 0 },
      ],
    });
    assert.equal(fullApply5.status, 200);
    assert.equal(fullApply5.json.success, true);
    assert.equal(fullApply5.json.appliedCount, 3, "[I21-05] Áp dụng 3 bạn chưa khóa (A, B, C)");
    assert.equal(fullApply5.json.skippedVerifiedCount, 2, "[I21-05] Giữ nguyên 2 bạn VERIFIED/SAVING (D, F)");
    assert.deepEqual(
      [readFbSnapshot("D", sess5Id), readFbSnapshot("F", sess5Id)],
      beforeLockedDF,
      "[I21-05] VERIFIED (D) và SAVING (F) không bị đụng"
    );

    const logsSess5 = classroomSessionLogRepo.findBySession(classId, 5);
    const medalWinners = logsSess5.filter((l) => Number(l.medals || 0) > 0);
    assert.equal(medalWinners.length, 3, "[I21-05] Quy tắc Top 3 chỉ trao đúng 3 huy hiệu");
    assert.deepEqual(
      medalWinners.map((l) => l.studentId).sort(),
      ["A", "B", "C"],
      "[I21-05] Top 3 phải là A(6), B(5), C(4)"
    );
    assert.equal(
      logsSess5.find((l) => l.studentId === "F")?.medals,
      0,
      "[I21-05] Học viên 0 sao không nhận Huy hiệu"
    );
    // C (explicitly targeted APPROVED) was properly demoted to DRAFT with hash cleared
    const fbCAfter5 = sessionFeedbackRepo.findOne(classId, sess5Id, "C");
    assert.equal(fbCAfter5?.status, "DRAFT");
    assert.equal(fbCAfter5?.contentHash, "");

    // Route exports check: 0 non-route exports on apply-to-comments/route.ts
    const applyExports = Object.keys(applyRouteMod).filter((k) => k !== "default" && k !== "__esModule");
    assert.deepEqual(
      applyExports,
      ["POST"],
      `[I21-05] apply-to-comments/route.ts chỉ được export POST (thực tế: ${applyExports.join(", ")})`
    );
    console.log("  -> PASS [I21-05].");

    console.log("\n✅ TẤT CẢ KIỂM THỬ HỒI QUY I21 [I21-01..I21-05] ĐỀU PASS 100%!");
  } finally {
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("❌ KIỂM THỬ I21 THẤT BẠI:", err);
  process.exit(1);
});
