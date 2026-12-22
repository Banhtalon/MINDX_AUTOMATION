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
import vm from "node:vm";
import esbuild from "esbuild";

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
    getDb,
    reportCardRepo,
    scoreMatrixRepo,
    session14EvalRepo,
    sessionFeedbackRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const { saveRunningClasses } = await import("../src/lib/db/json-config");
  const saveRouteMod = await import("../src/app/api/classroom-manager/save/route");
  const applyRouteMod = await import("../src/app/api/classroom-manager/apply-to-comments/route");
  const listRouteMod = await import("../src/app/api/session-comments/list/route");
  const cpSyncRouteMod = await import("../src/app/api/session-comments/checkpoint-sync/route");
  const { computeCheckpointDataForSession } = await import(
    "../src/lib/checkpoint/checkpoint-history-loader"
  );
  const { ClassSyncer } = await import("../src/lib/playwright/sync-class");
  const { ScoreScraper } = await import("../src/lib/playwright/scrape-scores");
  const { POST: savePOST } = saveRouteMod;
  const { POST: applyPOST } = applyRouteMod;
  const { GET: listGET } = listRouteMod;
  const { POST: cpSyncPOST } = cpSyncRouteMod;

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

    const beforeLockedCDF = [
      readFbSnapshot("C", sess5Id),
      readFbSnapshot("D", sess5Id),
      readFbSnapshot("F", sess5Id),
    ];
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
    assert.equal(fullApply5.json.appliedCount, 2, "[I21-05] Áp dụng 2 bạn chưa khóa (A, B)");
    assert.equal(fullApply5.json.skippedVerifiedCount, 3, "[I21-05] Giữ nguyên 3 bạn APPROVED/VERIFIED/SAVING (C, D, F)");
    assert.equal(fullApply5.json.skippedLockedCount, 3, "[I21-05] skippedLockedCount phải bằng 3 (C, D, F)");
    assert.equal(fullApply5.json.skippedApprovedCount, 1, "[I21-05] skippedApprovedCount phải bằng 1 (C)");
    assert.deepEqual(
      [readFbSnapshot("C", sess5Id), readFbSnapshot("D", sess5Id), readFbSnapshot("F", sess5Id)],
      beforeLockedCDF,
      "[I21-05] APPROVED (C), VERIFIED (D) và SAVING (F) không bị đụng, giữ nguyên contentHash"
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
    // C (APPROVED) MUST stay locked with intact contentHash (never demoted to DRAFT)
    const fbCAfter5 = sessionFeedbackRepo.findOne(classId, sess5Id, "C");
    assert.equal(fbCAfter5?.status, "APPROVED");
    assert.equal(fbCAfter5?.contentHash, beforeLockedCDF[0].contentHash);

    // Route exports check: 0 non-route exports on apply-to-comments/route.ts & list/route.ts
    const applyExports = Object.keys(applyRouteMod).filter((k) => k !== "default" && k !== "__esModule");
    assert.deepEqual(
      applyExports,
      ["POST"],
      `[I21-05] apply-to-comments/route.ts chỉ được export POST (thực tế: ${applyExports.join(", ")})`
    );
    const listExports = Object.keys(listRouteMod).filter((k) => k !== "default" && k !== "__esModule");
    assert.deepEqual(
      listExports,
      ["GET"],
      `[I21-05] session-comments/list/route.ts chỉ được export GET (thực tế: ${listExports.join(", ")})`
    );
    console.log("  -> PASS [I21-05].");

    // =========================================================================
    // [I21-06] Wave 2 (v3.9.60): APPROVED lock (B1-13 & B14), onlyPending,
    //          preserveManualEdits, and second-boundary infinite-pending fix
    // =========================================================================
    console.log("\n[I21-06] Kiểm tra Wave 2: khóa APPROVED (B1-13 & B14), onlyPending, preserveManualEdits & markAppliedStmt...");
    const getList = async (targetClass: string, targetSessId: string) => {
      const res = await listGET(
        new Request(
          `http://127.0.0.1:3000/api/session-comments/list?classId=${encodeURIComponent(targetClass)}&sessionId=${encodeURIComponent(targetSessId)}`,
          { method: "GET", headers: { host: "127.0.0.1:3000" } }
        )
      );
      const json = await res.json();
      return { status: res.status, json };
    };

    // Strict boolean validation for onlyPending & preserveManualEdits -> HTTP 400
    const badOnlyPending = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
      classId,
      sessionNumber: 5,
      onlyPending: "true",
    });
    assert.equal(badOnlyPending.status, 400, "[I21-06] onlyPending không phải boolean phải trả 400");

    const badPreserveManual = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
      classId,
      sessionNumber: 5,
      preserveManualEdits: 1,
    });
    assert.equal(badPreserveManual.status, 400, "[I21-06] preserveManualEdits không phải boolean phải trả 400");

    // APPROVED student C on Session 5 MUST NOT inflate pendingClassroomLogsCount
    const listSess5 = await getList(classId, sess5Id);
    assert.equal(listSess5.status, 200);
    assert.equal(
      listSess5.json.data.pendingClassroomLogsCount,
      0,
      "[I21-06] Học viên APPROVED (C), VERIFIED (D), SAVING (F) không được làm pendingClassroomLogsCount > 0"
    );

    // B14 APPROVED protection: approve student C on Session 14, then try applying classroom log
    const draft14Init = session14EvalRepo.saveDraft({
      classId,
      studentId: "C",
      teacherNote: "Ghi chú B14 đã duyệt của C",
    });
    const demoScoreC = Number(draft14Init.record.demoTotalScore || 0);
    const compScoreC = Number(draft14Init.record.competencyTotalScore || 0);
    session14EvalRepo.saveDraft({
      classId,
      studentId: "C",
      teacherNote: "Ghi chú B14 đã duyệt của C",
      learnedFromMindx: `Con học tốt cấu trúc lập trình web.\n- Điểm Demo: ${demoScoreC}\n- Điểm Năng lực: ${compScoreC}`,
      suggestionsFromMindx: "Tiếp tục rèn luyện thêm dự án thực tế.",
      futureDirection: "Phát triển kỹ năng JS nâng cao.",
      awardRanking: "Học viên xuất sắc",
      awardRankGrade: 5,
    });
    const approved14Res = session14EvalRepo.approveDraft(classId, "C");
    assert.equal(approved14Res.success, true, `[I21-06] approveDraft B14 cho C thất bại: ${approved14Res.error}`);
    const approved14C = approved14Res.record;
    assert.equal(approved14C.status, "APPROVED");
    const approved14Hash = approved14C.contentHash;
    assert.ok(approved14Hash && approved14Hash.length > 10);

    const apply14Approved = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
      classId,
      sessionNumber: 14,
      items: [
        {
          studentId: "C",
          attendanceStatus: "PRESENT",
          stars: 8,
          medals: 0,
          praiseCounts: { phat_bieu: 8 },
          issueCounts: {},
          teacherQuickNote: "Không được đè B14 APPROVED",
          expectedRowVer: 0,
        },
      ],
    });
    assert.equal(apply14Approved.status, 200);
    assert.equal(apply14Approved.json.appliedCount, 0, "[I21-06] B14 APPROVED không được áp dụng đè");
    assert.equal(apply14Approved.json.skippedLockedCount, 1, "[I21-06] B14 APPROVED phải được đếm vào skippedLockedCount");
    const eval14CAfter = session14EvalRepo.findOne(classId, "C");
    assert.equal(eval14CAfter?.status, "APPROVED", "[I21-06] B14 APPROVED không được hạ trạng thái");
    assert.equal(eval14CAfter?.contentHash, approved14Hash, "[I21-06] B14 APPROVED phải giữ nguyên contentHash");
    assert.equal(eval14CAfter?.teacherNote, "Ghi chú B14 đã duyệt của C");

    // Session 6: Test onlyPending + preserveManualEdits + second-boundary timestamp stability
    const sess6Id = `${classId}_SESS_06`;
    classSessionRepo.upsert({
      classId,
      className: classId,
      sessionId: sess6Id,
      sessionNumber: 6,
      topic: "Buổi 6 kiểm thử onlyPending & preserveManualEdits",
      date: "2026-12-30",
    });

    // Seed A (already-applied unchanged), B (manual edits to preserve), D (UNKNOWN + empty -> fill from CM), C (APPROVED -> locked)
    sessionFeedbackRepo.upsert({
      classId,
      sessionId: sess6Id,
      studentId: "A",
      attendanceStatus: "PRESENT",
      quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
      teacherNote: "Ghi chú sau khi đã nạp A",
      finalText: "Nháp riêng của A",
      status: "DRAFT",
      versionMetaJson: JSON.stringify({
        rowVer: 2,
        fields: {
          attendanceStatus: { ver: 1, cid: "classroom-manager", rev: 1 },
          quickTags: { ver: 1, cid: "classroom-manager", rev: 1 },
          teacherNote: { ver: 2, cid: "teacher-ui", rev: 2 },
        },
      }),
    });
    sessionFeedbackRepo.upsert({
      classId,
      sessionId: sess6Id,
      studentId: "B",
      attendanceStatus: "EXCUSED",
      quickTagsJson: JSON.stringify(["💪 Nỗ lực cao"]),
      teacherNote: "Phụ huynh xin phép con nghỉ có lý do.",
      finalText: "Bản nháp GV đã viết tay cho B.",
      status: "DRAFT",
      versionMetaJson: JSON.stringify({
        rowVer: 3,
        fields: {
          attendanceStatus: { ver: 1, cid: "teacher-ui", rev: 1 },
          quickTags: { ver: 1, cid: "teacher-ui", rev: 1 },
          teacherNote: { ver: 1, cid: "teacher-ui", rev: 1 },
        },
      }),
    });
    sessionFeedbackRepo.upsert({
      classId,
      sessionId: sess6Id,
      studentId: "D",
      attendanceStatus: "UNKNOWN",
      quickTagsJson: "[]",
      teacherNote: "",
      finalText: "",
      status: "DRAFT",
    });
    const cSess6Text = "Nhận xét đã duyệt của C ở Buổi 6";
    const cSess6Hash = sha256(cSess6Text);
    sessionFeedbackRepo.upsert({
      classId,
      sessionId: sess6Id,
      studentId: "C",
      attendanceStatus: "PRESENT",
      quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
      teacherNote: "Ghi chú đã duyệt C B6",
      finalText: cSess6Text,
      contentHash: cSess6Hash,
      status: "APPROVED",
    });

    // Save classroom logs for A, B, C, D in Session 6
    await postRoute(savePOST, "/api/classroom-manager/save", {
      classId,
      sessionNumber: 6,
      items: [
        { studentId: "A", attendanceStatus: "PRESENT", stars: 4, medals: 0, praiseCounts: { phat_bieu: 4 }, issueCounts: {}, teacherQuickNote: "Log A cũ", expectedRowVer: 0 },
        { studentId: "B", attendanceStatus: "PRESENT", stars: 3, medals: 0, praiseCounts: { phat_bieu: 2, lam_tot: 1 }, issueCounts: { noi_chuyen: 1 }, teacherQuickNote: "Log B mới", expectedRowVer: 0 },
        { studentId: "C", attendanceStatus: "PRESENT", stars: 5, medals: 0, praiseCounts: { phat_bieu: 5 }, issueCounts: {}, teacherQuickNote: "Log C khóa", expectedRowVer: 0 },
        { studentId: "D", attendanceStatus: "LATE", stars: 1, medals: 0, praiseCounts: { phat_bieu: 1 }, issueCounts: { di_muon: 1 }, teacherQuickNote: "Log D đi muộn", expectedRowVer: 0 },
      ],
    });

    // Mark A as already applied BEFORE B/D so only B, D (and locked C) are pending
    const db = getDb();
    db.prepare(
      `UPDATE classroom_session_logs
       SET updatedAt = '2026-12-30 10:00:00', appliedToCommentAt = '2026-12-30T10:00:01.000Z'
       WHERE classId = ? AND sessionNumber = 6 AND studentId = 'A'`
    ).run(classId);

    // Check list pendingClassroomLogsCount: A is already applied, C is APPROVED -> ONLY B & D = 2!
    const list6Before = await getList(classId, sess6Id);
    assert.equal(list6Before.json.data.pendingClassroomLogsCount, 2, "[I21-06] Chỉ đếm B và D (bỏ qua A đã nạp và C APPROVED)");

    // Record updatedAt of B and D before apply to prove markAppliedStmt NEVER bumps updatedAt
    const logBBefore = classroomSessionLogRepo.findOne(classId, 6, "B");
    const logDBefore = classroomSessionLogRepo.findOne(classId, 6, "D");
    assert.ok(logBBefore?.updatedAt && logDBefore?.updatedAt);

    // Simulate second-boundary edge: set B's updatedAt to 2 seconds in the past local string and run apply
    const fbASnapBefore = readFbSnapshot("A", sess6Id);
    const fbCSnapBefore = readFbSnapshot("C", sess6Id);

    const safeApply6 = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
      classId,
      sessionNumber: 6,
      onlyPending: true,
      preserveManualEdits: true,
    });
    assert.equal(safeApply6.status, 200);
    assert.equal(safeApply6.json.success, true);
    assert.equal(safeApply6.json.appliedCount, 2, "[I21-06] onlyPending chỉ áp dụng B và D");
    assert.equal(safeApply6.json.skippedUnchangedCount, 1, "[I21-06] onlyPending phải bỏ qua A chưa thay đổi");
    assert.equal(safeApply6.json.skippedLockedCount, 1, "[I21-06] Phải giữ nguyên C (APPROVED)");
    assert.equal(safeApply6.json.mergedManualCount, 1, "[I21-06] Phải báo gộp chỉnh sửa tay cho B");

    // Verify A (unchanged already-applied) & C (APPROVED) are 100% untouched
    assert.deepEqual(readFbSnapshot("A", sess6Id), fbASnapBefore, "[I21-06] onlyPending không được chạm A đã nạp trước đó");
    assert.deepEqual(readFbSnapshot("C", sess6Id), fbCSnapBefore, "[I21-06] C (APPROVED) phải giữ nguyên 100%");

    // Verify B preserved manual attendanceStatus (EXCUSED), union-merged quickTags, preserved manual teacherNote + appended [Giờ học] block, and preserved finalText!
    const fbBAfter6 = sessionFeedbackRepo.findOne(classId, sess6Id, "B");
    assert.equal(fbBAfter6?.attendanceStatus, "EXCUSED", "[I21-06] preserveManualEdits không được đè EXCUSED thủ công của B");
    const bTagsAfter = JSON.parse(fbBAfter6?.quickTagsJson || "[]") as string[];
    assert.ok(bTagsAfter.includes("💪 Nỗ lực cao"), "[I21-06] Phải giữ lại Quick Tag thủ công của B");
    assert.ok(bTagsAfter.includes("🙋 Hăng hái phát biểu"), "[I21-06] Phải gộp thêm Quick Tag từ Giờ học cho B");
    assert.ok(
      fbBAfter6?.teacherNote?.includes("Phụ huynh xin phép con nghỉ có lý do.") &&
        fbBAfter6?.teacherNote?.includes("[Giờ học]") &&
        fbBAfter6?.teacherNote?.includes("[/Giờ học]") &&
        fbBAfter6?.teacherNote?.includes("Log B mới"),
      `[I21-06] Phải giữ ghi chú tay của B và gắn khối [Giờ học]...[/Giờ học]: ${fbBAfter6?.teacherNote}`
    );
    assert.equal(fbBAfter6?.finalText, "Bản nháp GV đã viết tay cho B.", "[I21-06] Không được xóa finalText hiện có của B");

    // Verify D (UNKNOWN / empty) was filled cleanly from Classroom Manager
    const fbDAfter6 = sessionFeedbackRepo.findOne(classId, sess6Id, "D");
    assert.equal(fbDAfter6?.attendanceStatus, "LATE", "[I21-06] UNKNOWN của D phải được điền LATE từ Giờ học");
    assert.ok(fbDAfter6?.teacherNote?.includes("Log D đi muộn"));

    // Verify markAppliedStmt NEVER mutated updatedAt and pendingClassroomLogsCount drops reliably to 0
    const logBAfter = classroomSessionLogRepo.findOne(classId, 6, "B");
    const logDAfter = classroomSessionLogRepo.findOne(classId, 6, "D");
    assert.equal(logBAfter?.updatedAt, logBBefore?.updatedAt, "[I21-06] markAppliedStmt không được sửa updatedAt của B");
    assert.equal(logDAfter?.updatedAt, logDBefore?.updatedAt, "[I21-06] markAppliedStmt không được sửa updatedAt của D");
    assert.ok(logBAfter?.appliedToCommentAt && logDAfter?.appliedToCommentAt);

    const list6After = await getList(classId, sess6Id);
    assert.equal(
      list6After.json.data.pendingClassroomLogsCount,
      0,
      "[I21-06] Sau khi nạp xong, pendingClassroomLogsCount phải về đúng 0"
    );

    // Re-apply idempotency for B: teacher adds text AFTER [/Giờ học], updates B's classroom log with newer updatedAt
    sessionFeedbackRepo.upsert({
      classId,
      sessionId: sess6Id,
      studentId: "B",
      attendanceStatus: fbBAfter6!.attendanceStatus,
      quickTagsJson: fbBAfter6!.quickTagsJson,
      teacherNote: `${fbBAfter6!.teacherNote}\nGhi chú thêm sau khối giờ học.`,
      finalText: fbBAfter6!.finalText,
      status: "DRAFT",
      versionMetaJson: fbBAfter6!.versionMetaJson,
    });
    db.prepare(
      `UPDATE classroom_session_logs
       SET stars = 6, teacherQuickNote = 'Log B cập nhật lần 2', updatedAt = '2099-01-01 10:00:00'
       WHERE classId = ? AND sessionNumber = 6 AND studentId = 'B'`
    ).run(classId);

    const list6PendingAgain = await getList(classId, sess6Id);
    assert.equal(list6PendingAgain.json.data.pendingClassroomLogsCount, 1, "[I21-06] Cập nhật mới hơn appliedToCommentAt phải kích hoạt lại pending = 1");

    const safeApply6Second = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
      classId,
      sessionNumber: 6,
      onlyPending: true,
      preserveManualEdits: true,
    });
    assert.equal(safeApply6Second.status, 200);
    assert.equal(safeApply6Second.json.appliedCount, 1);
    const fbBAfterSecond = sessionFeedbackRepo.findOne(classId, sess6Id, "B");
    assert.equal(fbBAfterSecond?.attendanceStatus, "EXCUSED", "[I21-06] Lần nạp 2 vẫn phải giữ nguyên EXCUSED");
    assert.ok(
      (JSON.parse(fbBAfterSecond?.quickTagsJson || "[]") as string[]).includes("💪 Nỗ lực cao"),
      "[I21-06] Lần nạp 2 vẫn phải giữ nguyên Quick Tag thủ công"
    );
    assert.equal(
      (fbBAfterSecond?.teacherNote || "").split("[Giờ học]").length - 1,
      1,
      "[I21-06] Lần nạp 2 không được nhân đôi khối [Giờ học]"
    );
    assert.ok(
      fbBAfterSecond?.teacherNote?.includes("Phụ huynh xin phép con nghỉ có lý do.") &&
        fbBAfterSecond?.teacherNote?.includes("Ghi chú thêm sau khối giờ học.") &&
        fbBAfterSecond?.teacherNote?.includes("Log B cập nhật lần 2"),
      "[I21-06] Lần nạp 2 phải giữ cả ghi chú tay trước lẫn sau khối [Giờ học]"
    );
    // Even with a far-future updatedAt ('2099-01-01 10:00:00'), appliedToCommentAt >= updatedMs -> pending drops to 0!
    const list6AfterSecond = await getList(classId, sess6Id);
    assert.equal(
      list6AfterSecond.json.data.pendingClassroomLogsCount,
      0,
      "[I21-06] Chống vòng lặp lệch ranh giới giây: pendingClassroomLogsCount phải về đúng 0 ngay cả khi đồng hồ lệch"
    );

    // Static UI contract assertions for Wave 2 /session-comments/page.tsx cleanups
    const scPageSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src", "app", "session-comments", "page.tsx"),
      "utf8"
    );
    assert.ok(
      scPageSrc.includes(': "Đồng bộ lớp này"'),
      "[I21-06] Hero sync button trên /session-comments phải mang nhãn 'Đồng bộ lớp này'"
    );
    assert.equal(
      scPageSrc.includes('data-testid="btvn-cache-miss-fetch-btn"'),
      false,
      "[I21-06] Phải gỡ nút trùng 'btvn-cache-miss-fetch-btn' khỏi btvn-cache-miss-banner"
    );
    assert.ok(
      scPageSrc.includes('data-testid="fetch-btvn-lms-btn"') &&
        scPageSrc.includes('data-testid="btvn-preview-refresh-btn"') &&
        scPageSrc.includes('data-testid="checkpoint-sync-btn"') &&
        scPageSrc.includes('data-testid="checkpoint-recalc-btn"'),
      "[I21-06] Giữ nguyên các nút BTVN toolbar/preview và thanh Checkpoint hiện hữu"
    );
    console.log("  -> PASS [I21-06].");

    // =========================================================================
    // [I21-07] Wave 2 UI Behavioral Suite: loadClassData(): Promise<boolean>,
    //          handleGenerateAi() safe Classroom auto-ingest & Checkpoint guard
    // =========================================================================
    console.log("\n[I21-07] Kiểm tra hành vi runtime /session-comments/page.tsx (loadClassData, auto-ingest & Checkpoint guard)...");
    const zaloMod = await import("../src/lib/zalo/zalo-summary");
    const qcGuardMod = await import("../src/lib/comments/comment-qc-guard");
    const quickTagMod = await import("../src/lib/quick-tags");
    const cpCompMod = await import("../src/lib/checkpoint/checkpoint-competency");
    const lmsClassUrlMod = await import("../src/lib/lms/lms-class-url");
    const hwCompMod = await import("../src/lib/report-card/homework-completion-helpers");

    const pageSource = scPageSrc.replaceAll("\r\n", "\n");
    const returnMarker = '\n  return (\n    <div className="space-y-6">';
    assert.ok(pageSource.includes(returnMarker), "[I21-07] Phải có marker return chuẩn trong session-comments/page.tsx");
    const instrumentedPageSource = pageSource.replace(
      returnMarker,
      `\n  (globalThis as any).__w2ScApi = {
    classCode, classId, setClassCode, setClassId,
    sessions, setSessions, selectedSessionId, setSelectedSessionId,
    students, setStudents, syllabusList, setSyllabusList,
    pendingClassroomLogsCount, setPendingClassroomLogsCount,
    isSyncingCheckpoint, setIsSyncingCheckpoint,
    isGeneratingAi, setIsGeneratingAi,
    isApplyingClassroomLogs, setIsApplyingClassroomLogs,
    statusMessage,
    loadClassData, handleGenerateAi, handleApplyClassroomLogsInline,
    handleApproveAndSaveLms, handleApproveAndSaveSingle,
    handleCommitManualCpScore, handleResetManualCpScore, handleToggleTheoryQuestion,
  };\n${returnMarker}`
    );
    const transpiledPage = esbuild.transformSync(instrumentedPageSource, {
      loader: "tsx",
      jsx: "transform",
      format: "cjs",
      target: "es2022",
      sourcefile: "page.tsx",
    }).code;

    const createScHarness = (opts: {
      fetchImpl: (url: string, init?: any) => Promise<any>;
      confirmImpl?: (msg: string) => boolean;
    }) => {
      const slots: any[] = [];
      const effects: any[] = [];
      let cursor = 0;
      let dirty = true;
      let pendingEffects: Array<() => void> = [];
      const ReactStub = {
        Fragment: Symbol("Fragment"),
        createElement: (type: any, props: any, ...children: any[]) => ({ type, props, children }),
        useState(initial: any) {
          const i = cursor++;
          if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
          return [
            slots[i],
            (value: any) => {
              const next = typeof value === "function" ? value(slots[i]) : value;
              if (!Object.is(next, slots[i])) {
                slots[i] = next;
                dirty = true;
              }
            },
          ];
        },
        useRef(initial: any) {
          const i = cursor++;
          if (!(i in slots)) slots[i] = { current: initial };
          return slots[i];
        },
        useEffect(fn: any, deps: any) {
          const i = cursor++;
          if (!effects[i] || !deps || deps.some((v: any, j: number) => !Object.is(v, effects[i][j]))) {
            effects[i] = deps;
            pendingEffects.push(fn);
          }
        },
      };
      const lucideProxy = new Proxy({}, { get: (_t, prop: string) => (props: any) => ({ type: "svg", props: { ...props, "data-icon": String(prop) }, children: [] }) });
      const moduleRegistry: Record<string, any> = {
        react: { __esModule: true, default: ReactStub, ...ReactStub },
        "next/link": { __esModule: true, default: (props: any) => ({ type: "a", props, children: [] }) },
        "lucide-react": lucideProxy,
        "@/components/class-picker": { ClassPicker: (props: any) => ({ type: "div", props, children: [] }) },
        "@/lib/lms/lms-class-url": lmsClassUrlMod,
        "@/lib/zalo/zalo-summary": zaloMod,
        "@/lib/comments/comment-qc-guard": qcGuardMod,
        "@/lib/quick-tags": quickTagMod,
        "@/lib/checkpoint/checkpoint-competency": cpCompMod,
        "@/lib/report-card/homework-completion-helpers": hwCompMod,
      };
      const modObj: any = { exports: {} };
      const sandbox: any = {
        exports: modObj.exports,
        module: modObj,
        require: (id: string) => {
          if (id in moduleRegistry) return moduleRegistry[id];
          throw new Error(`Unexpected require: ${id}`);
        },
        fetch: opts.fetchImpl,
        window: {
          localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
          location: { search: "", href: "http://127.0.0.1:3000/session-comments" },
          confirm: opts.confirmImpl || (() => true),
          addEventListener: () => {},
          removeEventListener: () => {},
          history: { replaceState: () => {} },
        },
        document: { documentElement: { classList: { contains: () => false } } },
        navigator: { clipboard: { writeText: async () => {} } },
        console,
        setTimeout,
        clearTimeout,
        URL,
        URLSearchParams,
      };
      sandbox.globalThis = sandbox;
      vm.runInNewContext(transpiledPage, sandbox, { filename: "session-comments-page-w2.js" });
      const PageComp = modObj.exports.default;
      let lastTree: any = null;
      const renderOnce = () => {
        cursor = 0;
        dirty = false;
        pendingEffects = [];
        lastTree = PageComp();
        const effs = pendingEffects.slice();
        pendingEffects = [];
        for (const fn of effs) fn();
      };
      const flush = async () => {
        for (let i = 0; i < 6; i++) {
          if (dirty || i === 0) renderOnce();
          await new Promise((r) => setTimeout(r, 0));
        }
        renderOnce();
      };
      renderOnce();
      return { getApi: () => sandbox.__w2ScApi, getTree: () => lastTree, flush };
    };

    // 7a: loadClassData returns true on success and false on HTTP 500
    {
      let failList = false;
      const h = createScHarness({
        fetchImpl: async (url: string) => {
          if (url.includes("/api/session-comments/list")) {
            if (failList) return { ok: false, status: 500, json: async () => ({ success: false, error: "DB down" }) };
            return {
              ok: true,
              status: 200,
              json: async () => ({
                success: true,
                data: {
                  sessions: [{ sessionId: "VT-C4K-JSA36_SESS_02", sessionNumber: 2, topic: "T" }],
                  students: [{ studentId: "S1", classId: "VT-C4K-JSA36", fullName: "Nguyễn A", isActive: 1 }],
                  feedbacks: [{ studentId: "S1", attendanceStatus: "PRESENT", quickTagsJson: '["✅ Tiếp thu tốt"]', teacherNote: "N", status: "DRAFT" }],
                  pendingClassroomLogsCount: 0,
                },
              }),
            };
          }
          return { ok: true, status: 200, json: async () => ({ success: true, data: {} }) };
        },
      });
      await h.flush();
      h.getApi().setClassCode("VT-C4K-JSA36");
      h.getApi().setClassId("VT-C4K-JSA36");
      h.getApi().setSelectedSessionId("VT-C4K-JSA36_SESS_02");
      await h.flush();
      const okLoad = await h.getApi().loadClassData("VT-C4K-JSA36", "VT-C4K-JSA36_SESS_02");
      assert.equal(okLoad, true, "[I21-07a] loadClassData phải trả true khi tải thành công");
      failList = true;
      const badLoad = await h.getApi().loadClassData("VT-C4K-JSA36", "VT-C4K-JSA36_SESS_02");
      assert.equal(badLoad, false, "[I21-07a] loadClassData phải trả false khi HTTP 500");
    }

    // 7b: Auto-ingest pending Classroom logs BEFORE unknownStudents confirm + fail-closed on reload failure
    {
      const calls: string[] = [];
      let applyPayload: any = null;
      let confirmCount = 0;
      let applied = false;
      let failReloadAfterApply = false;
      const h = createScHarness({
        confirmImpl: () => {
          confirmCount++;
          return true;
        },
        fetchImpl: async (url: string, init?: any) => {
          calls.push(url.split("?")[0]);
          if (url.includes("/api/classroom-manager/apply-to-comments")) {
            applyPayload = JSON.parse(init?.body || "{}");
            applied = true;
            return {
              ok: true,
              status: 200,
              json: async () => ({ success: true, appliedCount: 1, skippedLockedCount: 0, mergedManualCount: 0 }),
            };
          }
          if (url.includes("/api/session-comments/list")) {
            if (failReloadAfterApply && applied) {
              return { ok: false, status: 500, json: async () => ({ success: false, error: "Reload failed" }) };
            }
            return {
              ok: true,
              status: 200,
              json: async () => ({
                success: true,
                data: {
                  sessions: [{ sessionId: "VT-C4K-JSA36_SESS_02", sessionNumber: 2, topic: "T" }],
                  students: [{ studentId: "S1", classId: "VT-C4K-JSA36", fullName: "Nguyễn A", isActive: 1 }],
                  feedbacks: [
                    {
                      studentId: "S1",
                      attendanceStatus: applied ? "PRESENT" : "UNKNOWN",
                      quickTagsJson: applied ? '["✅ Tiếp thu tốt"]' : "[]",
                      teacherNote: applied ? "Trong giờ: đạt 2 sao." : "",
                      status: "DRAFT",
                    },
                  ],
                  pendingClassroomLogsCount: applied ? 0 : 1,
                },
              }),
            };
          }
          if (url.includes("/api/session-comments/generate-ai")) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                success: true,
                data: [{ studentId: "S1", status: "DRAFT", strengths: "Tốt", improvements: "Không", actionPlan: "Tiếp tục", formattedFullComment: "- **Điểm mạnh của học viên:** Tốt" }],
              }),
            };
          }
          return { ok: true, status: 200, json: async () => ({ success: true, data: {} }) };
        },
      });
      await h.flush();
      h.getApi().setClassCode("VT-C4K-JSA36");
      h.getApi().setClassId("VT-C4K-JSA36");
      h.getApi().setSelectedSessionId("VT-C4K-JSA36_SESS_02");
      await h.flush();

      // First test fail-closed on reload failure: 0 generate-ai calls!
      failReloadAfterApply = true;
      calls.length = 0;
      await h.getApi().handleGenerateAi();
      await h.flush();
      assert.equal(applyPayload?.onlyPending, true, "[I21-07b] Auto-ingest phải truyền onlyPending: true");
      assert.equal(applyPayload?.preserveManualEdits, true, "[I21-07b] Auto-ingest phải truyền preserveManualEdits: true");
      assert.equal(calls.filter((u) => u.includes("/generate-ai")).length, 0, "[I21-07b] Reload lỗi sau auto-ingest PHẢI dừng fail-closed (0 gọi AI)");
      assert.equal(h.getApi().statusMessage?.type, "error");

      // Now test clean reload -> S1 becomes PRESENT before unknownStudents check -> 0 confirm popups + 1 AI call!
      failReloadAfterApply = false;
      applied = false;
      confirmCount = 0;
      await h.getApi().loadClassData("VT-C4K-JSA36", "VT-C4K-JSA36_SESS_02");
      await h.flush();
      calls.length = 0;
      await h.getApi().handleGenerateAi();
      await h.flush();
      assert.equal(confirmCount, 0, "[I21-07b] Auto-ingest chạy TRƯỚC unknownStudents -> S1 đã PRESENT nên không hỏi confirm thừa");
      assert.equal(calls.filter((u) => u.includes("/apply-to-comments")).length, 1);
      assert.equal(calls.filter((u) => u.includes("/generate-ai")).length, 1);

      // Normal session with 0 pending logs -> 0 extra network calls!
      calls.length = 0;
      await h.getApi().handleGenerateAi();
      await h.flush();
      assert.equal(calls.filter((u) => u.includes("/apply-to-comments")).length, 0, "[I21-07b] Buổi thường 0 pending -> 0 gọi apply-to-comments");
      assert.equal(calls.filter((u) => u.includes("/checkpoint-sync")).length, 0, "[I21-07b] Buổi thường -> 0 gọi checkpoint-sync");
      assert.equal(calls.filter((u) => u.includes("/generate-ai")).length, 1);
    }

    // 7c: Checkpoint guards — 0 valid vs null missing, LEGO skips LT/TH, Robotics stops fail-closed, Coding locked vs unlocked + scoreScrapeWarning
    {
      const runCpCase = async (cfg: {
        classCode: string;
        sessNum: number;
        isLego?: boolean;
        students: any[];
        cpSyncResponse?: any;
        afterSyncStudents?: any[];
      }) => {
        const calls: Array<{ url: string; body?: any }> = [];
        let synced = false;
        const sessId = `${cfg.classCode}_SESS_${String(cfg.sessNum).padStart(2, "0")}`;
        const h = createScHarness({
          fetchImpl: async (url: string, init?: any) => {
            const parsedBody = init?.body ? JSON.parse(init.body) : undefined;
            calls.push({ url: url.split("?")[0], body: parsedBody });
            if (url.includes("/api/session-comments/list")) {
              const curList = synced && cfg.afterSyncStudents ? cfg.afterSyncStudents : cfg.students;
              return {
                ok: true,
                status: 200,
                json: async () => ({
                  success: true,
                  data: {
                    sessions: [{ sessionId: sessId, sessionNumber: cfg.sessNum, topic: "Checkpoint" }],
                    students: curList.map((s) => ({ studentId: s.studentId, classId: cfg.classCode, fullName: s.fullName, isActive: 1 })),
                    feedbacks: curList.map((s) => ({
                      studentId: s.studentId,
                      attendanceStatus: s.attendanceStatus || "PRESENT",
                      quickTagsJson: '["✅ Tiếp thu tốt"]',
                      teacherNote: "OK",
                      status: s.status || "DRAFT",
                      checkpointDataJson: s.checkpointData ? JSON.stringify(s.checkpointData) : null,
                    })),
                    pendingClassroomLogsCount: 0,
                    checkpointStageInfo: { isCheckpoint: true, isLego: Boolean(cfg.isLego), cpStage: 1 },
                  },
                }),
              };
            }
            if (url.includes("/api/session-comments/checkpoint-sync")) {
              synced = true;
              return {
                ok: true,
                status: 200,
                json: async () => cfg.cpSyncResponse || { success: true, updatedCount: 1, ungradedPracticeStudents: [] },
              };
            }
            if (url.includes("/api/session-comments/generate-ai")) {
              return {
                ok: true,
                status: 200,
                json: async () => ({ success: true, data: [] }),
              };
            }
            return { ok: true, status: 200, json: async () => ({ success: true, data: {} }) };
          },
        });
        await h.flush();
        h.getApi().setClassCode(cfg.classCode);
        h.getApi().setClassId(cfg.classCode);
        h.getApi().setSelectedSessionId(sessId);
        await h.flush();
        calls.length = 0;
        await h.getApi().handleGenerateAi();
        await h.flush();
        return { calls, statusMessage: h.getApi().statusMessage };
      };

      // Robotics B4 with explicit 0/0 scores -> VALID -> 0 cp-sync, 1 generate-ai
      const robZero = await runCpCase({
        classCode: "VT-ROB-ARMI13",
        sessNum: 4,
        students: [{ studentId: "R1", fullName: "Bé Zero", checkpointData: { cpStage: 1, theoryScore: 0, practiceScore: 0 } }],
      });
      assert.equal(robZero.calls.filter((c) => c.url.includes("/checkpoint-sync")).length, 0, "[I21-07c] Robotics 0/0 hợp lệ -> 0 gọi checkpoint-sync");
      assert.equal(robZero.calls.filter((c) => c.url.includes("/generate-ai")).length, 1, "[I21-07c] Robotics 0/0 hợp lệ -> cho gọi AI");

      // Robotics B4 with practiceScore: null -> STOP fail-closed naming student, 0 cp-sync, 0 AI
      const robMissing = await runCpCase({
        classCode: "VT-ROB-ARMI13",
        sessNum: 4,
        students: [{ studentId: "R2", fullName: "Trần Thiếu TH", checkpointData: { cpStage: 1, theoryScore: 4, practiceScore: null } }],
      });
      assert.equal(robMissing.calls.filter((c) => c.url.includes("/checkpoint-sync")).length, 0);
      assert.equal(robMissing.calls.filter((c) => c.url.includes("/generate-ai")).length, 0, "[I21-07c] Robotics thiếu TH phải chặn gọi AI");
      assert.ok(robMissing.statusMessage?.text?.includes("Trần Thiếu TH") && robMissing.statusMessage?.text?.includes("TH"));

      // LEGO B5 with null LT/TH -> skips LT/TH requirement -> 0 cp-sync, 1 AI
      const legoRes = await runCpCase({
        classCode: "VT-ROB4B01",
        sessNum: 5,
        isLego: true,
        students: [{ studentId: "L1", fullName: "Bé LEGO", checkpointData: { cpStage: 1, isLego: true, theoryScore: null, practiceScore: null } }],
      });
      assert.equal(legoRes.calls.filter((c) => c.url.includes("/checkpoint-sync")).length, 0, "[I21-07c] LEGO không yêu cầu LT/TH");
      assert.equal(legoRes.calls.filter((c) => c.url.includes("/generate-ai")).length, 1);

      // Coding B5 with an APPROVED student in session + DRAFT missing LT -> NEVER calls persisting checkpoint-sync!
      const codingLocked = await runCpCase({
        classCode: "VT-C4K-PTI12",
        sessNum: 5,
        students: [
          { studentId: "C1", fullName: "Đã Duyệt", status: "APPROVED", checkpointData: { cpStage: 1, theoryScore: 4, practiceScore: 4 } },
          { studentId: "C2", fullName: "Chưa Có LT", status: "DRAFT", checkpointData: { cpStage: 1, theoryScore: null, practiceScore: 3.5 } },
        ],
      });
      assert.equal(codingLocked.calls.filter((c) => c.url.includes("/checkpoint-sync")).length, 0, "[I21-07c] Coding có HV APPROVED -> cấm tự chạy checkpoint-sync");
      assert.equal(codingLocked.calls.filter((c) => c.url.includes("/generate-ai")).length, 0);
      assert.ok(codingLocked.statusMessage?.text?.includes("Chưa Có LT"));

      // Coding B5 with 0 locked rows + scoreScrapeWarning -> auto-syncs once, then STOPS fail-closed (0 AI)
      const codingWarn = await runCpCase({
        classCode: "VT-C4K-PTI12",
        sessNum: 5,
        students: [{ studentId: "C3", fullName: "Thiếu Điểm", status: "DRAFT", checkpointData: { cpStage: 1, theoryScore: 4, practiceScore: null } }],
        cpSyncResponse: { success: true, updatedCount: 1, scoreScrapeWarning: "Mục Chấm bài lỗi mạng", ungradedPracticeStudents: [] },
        afterSyncStudents: [{ studentId: "C3", fullName: "Thiếu Điểm", status: "DRAFT", checkpointData: { cpStage: 1, theoryScore: 4, practiceScore: 4 } }],
      });
      assert.equal(codingWarn.calls.filter((c) => c.url.includes("/checkpoint-sync")).length, 1);
      assert.equal(codingWarn.calls.find((c) => c.url.includes("/checkpoint-sync"))?.body?.forceRecalculate, false);
      assert.equal(codingWarn.calls.filter((c) => c.url.includes("/generate-ai")).length, 0, "[I21-07c] Có scoreScrapeWarning phải dừng fail-closed (0 AI)");
      assert.ok(codingWarn.statusMessage?.text?.includes("Mục Chấm bài lỗi mạng"));

      // Coding B5 with 0 locked rows -> auto-sync succeeds cleanly with full scores -> proceeds to AI!
      const codingClean = await runCpCase({
        classCode: "VT-C4K-PTI12",
        sessNum: 5,
        students: [{ studentId: "C4", fullName: "Đủ Điểm Sau Sync", status: "DRAFT", checkpointData: { cpStage: 1, theoryScore: null, practiceScore: null } }],
        cpSyncResponse: { success: true, readOnly: true, updatedCount: 0, ungradedPracticeStudents: [], lockedScoreDriftStudents: [] },
        afterSyncStudents: [{ studentId: "C4", fullName: "Đủ Điểm Sau Sync", status: "DRAFT", checkpointData: { cpStage: 1, theoryScore: 4.5, practiceScore: 4.0 } }],
      });
      assert.equal(codingClean.calls.filter((c) => c.url.includes("/checkpoint-sync")).length, 1);
      assert.equal(
        codingClean.calls.find((c) => c.url.includes("/checkpoint-sync"))?.body?.readOnly,
        true,
        "[I21-07c] AI auto-check PHẢI gửi readOnly: true tới /checkpoint-sync"
      );
      assert.equal(codingClean.calls.filter((c) => c.url.includes("/generate-ai")).length, 1, "[I21-07c] Coding auto-sync đủ điểm sạch -> cho gọi AI");

      // Coding B5 with readOnly auto-check detecting lockedScoreDriftStudents (e.g. Tab 2 approved 4/5 while LMS returned 2/5) -> STOP fail-closed (0 AI)
      const codingDrift = await runCpCase({
        classCode: "VT-C4K-PTI12",
        sessNum: 5,
        students: [{ studentId: "C5", fullName: "Đang Soạn", status: "DRAFT", checkpointData: { cpStage: 1, theoryScore: null, practiceScore: null } }],
        cpSyncResponse: {
          success: true,
          readOnly: true,
          updatedCount: 0,
          ungradedPracticeStudents: [],
          lockedScoreDriftStudents: [
            {
              studentId: "C1",
              fullName: "Nguyễn Đã Duyệt",
              status: "APPROVED",
              storedTheoryScore: 4,
              storedPracticeScore: 5,
              freshTheoryScore: 2,
              freshPracticeScore: 5,
            },
          ],
        },
        afterSyncStudents: [{ studentId: "C5", fullName: "Đang Soạn", status: "DRAFT", checkpointData: { cpStage: 1, theoryScore: 4.5, practiceScore: 4.0 } }],
      });
      assert.equal(codingDrift.calls.filter((c) => c.url.includes("/checkpoint-sync")).length, 1);
      assert.equal(codingDrift.calls.filter((c) => c.url.includes("/generate-ai")).length, 0, "[I21-07c] Khi phát hiện lockedScoreDriftStudents phải dừng fail-closed (0 AI)");
      assert.ok(
        codingDrift.statusMessage?.text?.includes("Nguyễn Đã Duyệt") &&
          codingDrift.statusMessage?.text?.includes("4/5 → 2/5"),
        `[I21-07c] Thông báo phải nêu rõ học viên lệch điểm: ${codingDrift.statusMessage?.text}`
      );
    }
    console.log("  -> PASS [I21-07].");

    // =========================================================================
    // [I21-08] Wave 2b (#04): Read-only Checkpoint pre-check (0 DB writes to
    //          APPROVED/VERIFIED), write-mode CAS, & single-tab button locks
    // =========================================================================
    console.log("\n[I21-08] Kiểm tra Wave 2b #04: checkpoint-sync readOnly=true (0 ghi DB), write-mode CAS & khóa nút duyệt/lưu...");
    {
      // Route export check on checkpoint-sync/route.ts
      const cpSyncExports = Object.keys(cpSyncRouteMod).filter((k) => k !== "default" && k !== "__esModule");
      assert.deepEqual(
        cpSyncExports,
        ["POST"],
        `[I21-08] checkpoint-sync/route.ts chỉ được export POST (thực tế: ${cpSyncExports.join(", ")})`
      );

      const cpClass = "VT-C4K-PTI88";
      const cpSessId = `${cpClass}_SESS_05`;
      classSessionRepo.upsert({
        classId: cpClass,
        className: cpClass,
        sessionId: cpSessId,
        sessionNumber: 5,
        topic: "Checkpoint 1 Coding",
        date: "2026-12-21",
      });
      for (const st of [
        { id: "CP_S1", name: "Nguyễn Đã Duyệt" },
        { id: "CP_S2", name: "Trần Đã Lưu LMS" },
        { id: "CP_S3", name: "Lê Nháp Chưa Điểm" },
        { id: "CP_S4", name: "Phạm Đang Lưu" },
      ]) {
        studentRepo.upsert({ classId: cpClass, studentId: st.id, fullName: st.name, isActive: 1 });
      }

      const cp1Text =
        "📊 **Kết quả Checkpoint 1:** Lý thuyết **4.0/5.0** | Thực hành **5.0/5.0** | Điểm năng lực **4.50/5.0**\n- **Điểm mạnh của học viên:** Tốt.";
      const cp1Hash = sha256(cp1Text);
      const cp2Text =
        "📊 **Kết quả Checkpoint 1:** Lý thuyết **4.0/5.0** | Thực hành **5.0/5.0** | Điểm năng lực **4.50/5.0**\n- **Điểm mạnh của học viên:** Rất tốt.";
      const cp2Hash = sha256(cp2Text);
      const cpLockedJson = JSON.stringify({
        cpStage: 1,
        theoryScore: 4,
        practiceScore: 5,
        slotTheoryScore: 4,
        slotPracticeScore: 5,
        competencyAverage: 4.5,
      });

      sessionFeedbackRepo.upsert({
        classId: cpClass,
        sessionId: cpSessId,
        studentId: "CP_S1",
        attendanceStatus: "PRESENT",
        status: "APPROVED",
        finalText: cp1Text,
        contentHash: cp1Hash,
        checkpointDataJson: cpLockedJson,
        versionMetaJson: JSON.stringify({ rowVer: 3, fields: {} }),
      });
      sessionFeedbackRepo.upsert({
        classId: cpClass,
        sessionId: cpSessId,
        studentId: "CP_S2",
        attendanceStatus: "PRESENT",
        status: "VERIFIED",
        finalText: cp2Text,
        contentHash: cp2Hash,
        verifiedAt: "2026-12-20T10:00:00.000Z",
        checkpointDataJson: cpLockedJson,
        versionMetaJson: JSON.stringify({ rowVer: 4, fields: {} }),
      });
      sessionFeedbackRepo.upsert({
        classId: cpClass,
        sessionId: cpSessId,
        studentId: "CP_S3",
        attendanceStatus: "PRESENT",
        status: "DRAFT",
        finalText: "",
        contentHash: "",
        checkpointDataJson: "{}",
        versionMetaJson: JSON.stringify({ rowVer: 1, fields: {} }),
      });
      sessionFeedbackRepo.upsert({
        classId: cpClass,
        sessionId: cpSessId,
        studentId: "CP_S4",
        attendanceStatus: "PRESENT",
        status: "SAVING",
        finalText: cp1Text,
        contentHash: cp1Hash,
        checkpointDataJson: cpLockedJson,
        versionMetaJson: JSON.stringify({ rowVer: 2, fields: {} }),
      });

      // Strict boolean validation for readOnly -> HTTP 400
      const badReadOnly = await postRoute(cpSyncPOST, "/api/session-comments/checkpoint-sync", {
        classCode: cpClass,
        sessionId: cpSessId,
        readOnly: "true",
      });
      assert.equal(badReadOnly.status, 400, "[I21-08] readOnly không phải boolean phải trả 400");

      // Mock LMS scrape returning 2/5 for CP_S1 & CP_S2 (drifted from 4/5!) and 4.5/4.0 for CP_S3
      const origSyncClass = ClassSyncer.syncClass;
      const origScrapeScores = ScoreScraper.scrapeClassScores;
      let syncClassCalls = 0;
      let scrapeCalls = 0;
      (ClassSyncer as any).syncClass = async () => {
        syncClassCalls++;
        return { success: true };
      };
      (ScoreScraper as any).scrapeClassScores = async () => {
        scrapeCalls++;
        scoreMatrixRepo.save(cpClass, {
          success: true,
          classId: cpClass,
          classCode: cpClass,
          scrapedAt: new Date().toISOString(),
          columns: [
            {
              columnId: "col_cp1",
              lessonId: "col_cp1",
              title: "Checkpoint 1",
              lessonType: "CHECKPOINT",
              sessionNumber: 5,
              maxScore: 100,
            },
          ],
          rows: [
            {
              studentId: "CP_S1",
              fullName: "Nguyễn Đã Duyệt",
              cells: { col_cp1: { columnId: "col_cp1", status: "GRADED", quizScore: 40, score: 100, maxScore: 100 } },
            },
            {
              studentId: "CP_S2",
              fullName: "Trần Đã Lưu LMS",
              cells: { col_cp1: { columnId: "col_cp1", status: "GRADED", quizScore: 40, score: 100, maxScore: 100 } },
            },
            {
              studentId: "CP_S3",
              fullName: "Lê Nháp Chưa Điểm",
              cells: { col_cp1: { columnId: "col_cp1", status: "GRADED", quizScore: 90, score: 80, maxScore: 100 } },
            },
          ],
        } as any);
        return { success: true };
      };

      const readFullFb = (sid: string) => {
        const fb = sessionFeedbackRepo.findOne(cpClass, cpSessId, sid);
        return {
          status: fb?.status,
          contentHash: fb?.contentHash,
          verifiedAt: fb?.verifiedAt,
          finalText: fb?.finalText,
          checkpointDataJson: fb?.checkpointDataJson,
          versionMetaJson: fb?.versionMetaJson,
        };
      };
      const beforeS1 = readFullFb("CP_S1");
      const beforeS2 = readFullFb("CP_S2");
      const beforeS3 = readFullFb("CP_S3");
      const beforeS4 = readFullFb("CP_S4");

      try {
        const roSyncRes = await postRoute(cpSyncPOST, "/api/session-comments/checkpoint-sync", {
          classCode: cpClass,
          sessionId: cpSessId,
          syncFromLms: true,
          forceRecalculate: false,
          readOnly: true,
        });
        assert.equal(roSyncRes.status, 200, "[I21-08] readOnly checkpoint-sync phải trả HTTP 200");
        assert.equal(roSyncRes.json.success, true);
        assert.equal(roSyncRes.json.readOnly, true);
        assert.equal(roSyncRes.json.updatedCount, 0, "[I21-08] readOnly=true phải có updatedCount === 0");
        assert.equal(syncClassCalls, 0, "[I21-08] readOnly=true TUYỆT ĐỐI không được gọi ClassSyncer.syncClass");
        assert.equal(scrapeCalls, 1, "[I21-08] readOnly=true trên Coding vẫn đọc ScoreScraper vào score_matrix_cache");

        // ZERO DB writes to ANY row in session_feedbacks (especially APPROVED CP_S1 & VERIFIED CP_S2!)
        assert.deepEqual(readFullFb("CP_S1"), beforeS1, "[I21-08] APPROVED (4/5) phải giữ nguyên 100% (status, hash, finalText, checkpointData)");
        assert.deepEqual(readFullFb("CP_S2"), beforeS2, "[I21-08] VERIFIED (4/5) phải giữ nguyên 100% (status, hash, verifiedAt, finalText, checkpointData)");
        assert.deepEqual(readFullFb("CP_S3"), beforeS3, "[I21-08] readOnly=true cũng không được ghi DB trên DRAFT");
        assert.deepEqual(readFullFb("CP_S4"), beforeS4, "[I21-08] SAVING phải giữ nguyên 100%");

        // Fresh computed scores returned for CP_S3 & locked drift reported for CP_S1 + CP_S2!
        assert.equal(roSyncRes.json.byStudent?.CP_S3?.theoryScore, 4.5);
        assert.equal(roSyncRes.json.byStudent?.CP_S3?.practiceScore, 4.0);
        const driftIds = (roSyncRes.json.lockedScoreDriftStudents || [])
          .map((d: any) => d.studentId)
          .sort();
        assert.deepEqual(driftIds, ["CP_S1", "CP_S2"], "[I21-08] Phải báo lệch điểm cho cả CP_S1 (APPROVED) và CP_S2 (VERIFIED)");
        const driftS1 = roSyncRes.json.lockedScoreDriftStudents.find((d: any) => d.studentId === "CP_S1");
        assert.equal(driftS1.storedTheoryScore, 4);
        assert.equal(driftS1.freshTheoryScore, 2);

        // Write-mode (persist: true) checks: SAVING is never mutated; if finalText header changes on APPROVED, status MUST demote & clear hash!
        const persistRes = computeCheckpointDataForSession({
          classId: cpClass,
          sessionId: cpSessId,
          sessionNumber: 5,
          forceRecalculate: true,
          persist: true,
        });
        assert.ok(persistRes.updatedCount >= 1);
        assert.deepEqual(readFullFb("CP_S4"), beforeS4, "[I21-08] Write-mode cũng không bao giờ được đụng dòng SAVING");
        const s1AfterWrite = readFullFb("CP_S1");
        if (s1AfterWrite.finalText !== beforeS1.finalText) {
          assert.equal(s1AfterWrite.status, "DRAFT", "[I21-08] Không bao giờ được giữ status APPROVED trên finalText đã đổi");
          assert.equal(s1AfterWrite.contentHash, "", "[I21-08] Không bao giờ được giữ contentHash cũ trên finalText đã đổi");
        }
      } finally {
        (ClassSyncer as any).syncClass = origSyncClass;
        (ScoreScraper as any).scrapeClassScores = origScrapeScores;
      }

      // Single-tab UI button lock & handler guard during isSyncingCheckpoint / isGeneratingAi / isApplyingClassroomLogs
      const findNodes = (node: any, pred: (n: any) => boolean, out: any[] = []): any[] => {
        if (!node || typeof node !== "object") return out;
        if (pred(node)) out.push(node);
        const kids = Array.isArray(node.children) ? node.children : [];
        for (const ch of kids) {
          if (Array.isArray(ch)) {
            for (const sub of ch) findNodes(sub, pred, out);
          } else {
            findNodes(ch, pred, out);
          }
        }
        return out;
      };
      const nodeText = (node: any): string => {
        if (typeof node === "string" || typeof node === "number") return String(node);
        if (!node || typeof node !== "object") return "";
        const kids = Array.isArray(node.children) ? node.children : [];
        return kids.map((c: any) => (Array.isArray(c) ? c.map(nodeText).join("") : nodeText(c))).join("");
      };

      const lockCalls: string[] = [];
      const hLock = createScHarness({
        fetchImpl: async (url: string) => {
          lockCalls.push(url.split("?")[0]);
          if (url.includes("/api/session-comments/list")) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                success: true,
                data: {
                  sessions: [{ sessionId: "VT-C4K-PTI88_SESS_05", sessionNumber: 5, topic: "CP1" }],
                  students: [{ studentId: "CP_S1", classId: "VT-C4K-PTI88", fullName: "Nguyễn A", isActive: 1 }],
                  feedbacks: [
                    {
                      studentId: "CP_S1",
                      attendanceStatus: "PRESENT",
                      quickTagsJson: '["✅ Tiếp thu tốt"]',
                      teacherNote: "Tốt",
                      finalText: cp1Text,
                      status: "DRAFT",
                      checkpointDataJson: cpLockedJson,
                    },
                  ],
                  pendingClassroomLogsCount: 0,
                  checkpointStageInfo: { isCheckpoint: true, isLego: false, cpStage: 1 },
                },
              }),
            };
          }
          return { ok: true, status: 200, json: async () => ({ success: true, data: {} }) };
        },
      });
      await hLock.flush();
      hLock.getApi().setClassCode("VT-C4K-PTI88");
      hLock.getApi().setClassId("VT-C4K-PTI88");
      hLock.getApi().setSelectedSessionId("VT-C4K-PTI88_SESS_05");
      await hLock.flush();

      for (const flagSetter of ["setIsSyncingCheckpoint", "setIsGeneratingAi", "setIsApplyingClassroomLogs"] as const) {
        hLock.getApi()[flagSetter](true);
        await hLock.flush();
        const tree = hLock.getTree();
        const singleBtn = findNodes(tree, (n) => n?.props?.["data-testid"] === "save-single-btn-CP_S1")[0];
        const batchBtn = findNodes(
          tree,
          (n) => n?.type === "button" && nodeText(n).includes("Duyệt & Đẩy LMS")
        )[0];
        assert.ok(singleBtn, `[I21-08] Phải render save-single-btn-CP_S1 khi ${flagSetter}=true`);
        assert.ok(batchBtn, `[I21-08] Phải render nút Duyệt & Đẩy LMS khi ${flagSetter}=true`);
        assert.equal(Boolean(singleBtn.props?.disabled), true, `[I21-08] save-single-btn-* PHẢI disabled khi ${flagSetter}=true`);
        assert.equal(Boolean(batchBtn.props?.disabled), true, `[I21-08] Duyệt & Đẩy LMS PHẢI disabled khi ${flagSetter}=true`);

        // Handler early-return guard even if invoked programmatically
        lockCalls.length = 0;
        await hLock.getApi().handleApproveAndSaveLms();
        await hLock.getApi().handleApproveAndSaveSingle("CP_S1");
        assert.equal(
          lockCalls.filter((u) => u.includes("/approve") || u.includes("/save-lms")).length,
          0,
          `[I21-08] Handler phải chặn 0 gọi /approve & /save-lms khi ${flagSetter}=true`
        );
        hLock.getApi()[flagSetter](false);
        await hLock.flush();
      }
    }
    console.log("  -> PASS [I21-08].");

    // =========================================================================
    // [I21-09] Wave 2b (#07): Same-second edits & 4-student Top 3 medal shift
    //          detected reliably via `appliedContentHash` (even with same rowVer)
    // =========================================================================
    console.log("\n[I21-09] Kiểm tra Wave 2b #07: sửa cùng giây & trượt Top 3 (4 học sinh, rowVer giữ nguyên)...");
    {
      // Part 1: Same-second edit (`first` -> apply -> `second` with identical updatedAt second)
      const sess8Id = `${classId}_SESS_08`;
      classSessionRepo.upsert({
        classId,
        className: classId,
        sessionId: sess8Id,
        sessionNumber: 8,
        topic: "Buổi 8 kiểm thử sửa cùng giây",
        date: "2026-12-31",
      });
      seedStudentAndFeedback("A", { status: "DRAFT", att: "PRESENT", targetSessId: sess8Id });

      const saveFirst = await postRoute(savePOST, "/api/classroom-manager/save", {
        classId,
        sessionNumber: 8,
        items: [
          {
            studentId: "A",
            attendanceStatus: "PRESENT",
            stars: 2,
            medals: 0,
            praiseCounts: { phat_bieu: 2 },
            issueCounts: {},
            teacherQuickNote: "first",
            expectedRowVer: 0,
          },
        ],
      });
      assert.equal(saveFirst.status, 200);

      const applyFirst = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
        classId,
        sessionNumber: 8,
        onlyPending: true,
        preserveManualEdits: true,
      });
      assert.equal(applyFirst.status, 200);
      assert.equal(applyFirst.json.appliedCount, 1);
      const logAfterFirst = classroomSessionLogRepo.findOne(classId, 8, "A");
      assert.ok(
        logAfterFirst?.appliedContentHash && logAfterFirst.appliedContentHash.length === 64,
        "[I21-09] Sau khi nạp phải lưu SHA-256 appliedContentHash"
      );
      const listAfterFirst = await getList(classId, sess8Id);
      assert.equal(listAfterFirst.json.data.pendingClassroomLogsCount, 0);

      // Edit to `second` within the EXACT same second (and explicitly pin same updatedAt second!)
      const saveSecond = await postRoute(savePOST, "/api/classroom-manager/save", {
        classId,
        sessionNumber: 8,
        items: [
          {
            studentId: "A",
            attendanceStatus: "PRESENT",
            stars: 2,
            medals: 0,
            praiseCounts: { phat_bieu: 2 },
            issueCounts: {},
            teacherQuickNote: "second",
            expectedRowVer: Number(logAfterFirst?.rowVer || 1),
          },
        ],
      });
      assert.equal(saveSecond.status, 200);
      // Force updatedAt to match the exact prior second to guarantee same-second reproduction
      db.prepare(
        `UPDATE classroom_session_logs SET updatedAt = ? WHERE classId = ? AND sessionNumber = 8 AND studentId = 'A'`
      ).run(logAfterFirst!.updatedAt, classId);

      const listSameSecond = await getList(classId, sess8Id);
      assert.equal(
        listSameSecond.json.data.pendingClassroomLogsCount,
        1,
        "[I21-09] Sửa cùng giây (first -> second) PHẢI báo pendingClassroomLogsCount === 1 qua appliedContentHash"
      );

      const applySecond = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
        classId,
        sessionNumber: 8,
        onlyPending: true,
        preserveManualEdits: true,
      });
      assert.equal(applySecond.status, 200);
      assert.equal(applySecond.json.appliedCount, 1, "[I21-09] Áp dụng lại cùng giây phải nạp bản second");
      assert.ok(
        sessionFeedbackRepo.findOne(classId, sess8Id, "A")?.teacherNote?.includes("second"),
        "[I21-09] session_feedbacks phải cập nhật thành 'second'"
      );
      const listAfterSecond = await getList(classId, sess8Id);
      assert.equal(listAfterSecond.json.data.pendingClassroomLogsCount, 0);

      // Re-apply with NO changes -> 0 updates!
      const applyNoop = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
        classId,
        sessionNumber: 8,
        onlyPending: true,
        preserveManualEdits: true,
      });
      assert.equal(applyNoop.status, 200);
      assert.equal(applyNoop.json.appliedCount, 0, "[I21-09] Áp dụng lặp khi không đổi phải là 0");

      // Part 2: 4-student Top 3 medal shift (Student 4 gains stars -> Student 1 loses Top 3 with rowVer STILL 1!)
      const top3Class = "VT-C4K-TOP3961";
      const top3SessId = `${top3Class}_SESS_09`;
      classSessionRepo.upsert({
        classId: top3Class,
        className: top3Class,
        sessionId: top3SessId,
        sessionNumber: 9,
        topic: "Buổi 9 kiểm thử trượt Top 3",
        date: "2026-12-31",
      });
      for (const sid of ["T1", "T2", "T3", "T4"]) {
        studentRepo.upsert({ classId: top3Class, studentId: sid, fullName: `Học viên ${sid}`, isActive: 1 });
        sessionFeedbackRepo.upsert({
          classId: top3Class,
          sessionId: top3SessId,
          studentId: sid,
          attendanceStatus: "UNKNOWN",
          status: "DRAFT",
          quickTagsJson: "[]",
          teacherNote: "",
          finalText: "",
        });
      }

      const saveTop3Init = await postRoute(savePOST, "/api/classroom-manager/save", {
        classId: top3Class,
        sessionNumber: 9,
        items: [
          { studentId: "T1", attendanceStatus: "PRESENT", stars: 2, medals: 0, praiseCounts: { phat_bieu: 2 }, issueCounts: {}, teacherQuickNote: "", expectedRowVer: 0 },
          { studentId: "T2", attendanceStatus: "PRESENT", stars: 3, medals: 0, praiseCounts: { phat_bieu: 3 }, issueCounts: {}, teacherQuickNote: "", expectedRowVer: 0 },
          { studentId: "T3", attendanceStatus: "PRESENT", stars: 4, medals: 0, praiseCounts: { phat_bieu: 4 }, issueCounts: {}, teacherQuickNote: "", expectedRowVer: 0 },
          { studentId: "T4", attendanceStatus: "PRESENT", stars: 0, medals: 0, praiseCounts: {}, issueCounts: {}, teacherQuickNote: "", expectedRowVer: 0 },
        ],
      });
      assert.equal(saveTop3Init.status, 200);
      assert.equal(classroomSessionLogRepo.findOne(top3Class, 9, "T1")?.medals, 1, "[I21-09] Ban đầu T1 phải nằm trong Top 3");
      assert.equal(classroomSessionLogRepo.findOne(top3Class, 9, "T1")?.rowVer, 1);

      const applyTop3Init = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
        classId: top3Class,
        sessionNumber: 9,
      });
      assert.equal(applyTop3Init.status, 200);
      assert.ok(
        sessionFeedbackRepo.findOne(top3Class, top3SessId, "T1")?.teacherNote?.includes("Huy hiệu Top 3"),
        "[I21-09] Ban đầu T1 phải có Huy hiệu Top 3 trong teacherNote"
      );
      assert.equal((await getList(top3Class, top3SessId)).json.data.pendingClassroomLogsCount, 0);

      // Now ONLY T4 gains 5 stars -> syncSessionTop3MedalsInDb knocks T1 out of Top 3 WITHOUT bumping T1.rowVer!
      const t1RowBeforeShift = classroomSessionLogRepo.findOne(top3Class, 9, "T1")!;
      const t4RowBeforeShift = classroomSessionLogRepo.findOne(top3Class, 9, "T4")!;
      const saveT4Boost = await postRoute(savePOST, "/api/classroom-manager/save", {
        classId: top3Class,
        sessionNumber: 9,
        items: [
          {
            studentId: "T4",
            attendanceStatus: "PRESENT",
            stars: 5,
            medals: 0,
            praiseCounts: { phat_bieu: 5 },
            issueCounts: {},
            teacherQuickNote: "",
            expectedRowVer: Number(t4RowBeforeShift.rowVer || 1),
          },
        ],
      });
      assert.equal(saveT4Boost.status, 200);
      const t1AfterShift = classroomSessionLogRepo.findOne(top3Class, 9, "T1")!;
      assert.equal(t1AfterShift.medals, 0, "[I21-09] T1 phải bị đẩy khỏi Top 3 (medals=0)");
      assert.equal(t1AfterShift.rowVer, 1, "[I21-09] T1.rowVer vẫn là 1 (không tăng khi đổi huy hiệu Top 3)");
      // Pin T1's updatedAt back to same second as before shift to prove detection works purely via appliedContentHash!
      db.prepare(
        `UPDATE classroom_session_logs SET updatedAt = ? WHERE classId = ? AND sessionNumber = 9 AND studentId = 'T1'`
      ).run(t1RowBeforeShift.updatedAt, top3Class);

      const listAfterShift = await getList(top3Class, top3SessId);
      assert.equal(
        listAfterShift.json.data.pendingClassroomLogsCount,
        2,
        "[I21-09] Phải phát hiện cả T4 (tăng sao) lẫn T1 (mất Top 3 dù rowVer=1 & cùng giây)"
      );

      const applyAfterShift = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
        classId: top3Class,
        sessionNumber: 9,
        onlyPending: true,
        preserveManualEdits: true,
      });
      assert.equal(applyAfterShift.status, 200);
      assert.equal(applyAfterShift.json.appliedCount, 2, "[I21-09] Chỉ áp dụng lại đúng 2 bạn đổi (T1 & T4), bỏ qua T2 & T3");
      assert.equal(
        Boolean(sessionFeedbackRepo.findOne(top3Class, top3SessId, "T1")?.teacherNote?.includes("Huy hiệu Top 3")),
        false,
        "[I21-09] Sau khi nạp lại, T1 phải được gỡ Huy hiệu Top 3 khỏi teacherNote"
      );
      assert.ok(
        sessionFeedbackRepo.findOne(top3Class, top3SessId, "T4")?.teacherNote?.includes("Huy hiệu Top 3"),
        "[I21-09] Sau khi nạp lại, T4 phải nhận Huy hiệu Top 3 trong teacherNote"
      );
      assert.equal((await getList(top3Class, top3SessId)).json.data.pendingClassroomLogsCount, 0);
      const applyShiftNoop = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
        classId: top3Class,
        sessionNumber: 9,
        onlyPending: true,
        preserveManualEdits: true,
      });
      assert.equal(applyShiftNoop.json.appliedCount, 0);
    }
    console.log("  -> PASS [I21-09].");

    // =========================================================================
    // [I21-10] Wave 2c (Finding A — P1): Single-student manual Checkpoint
    //          edit/clear/toggle MUST scope `targetStudentIds: [studentId]` and
    //          NEVER demote other locked students A & B (still warns drift!)
    // =========================================================================
    console.log("\n[I21-10] Kiểm tra Wave 2c Finding A: sửa/xóa/tích điểm 1 HV chỉ tính lại đúng HV đó, giữ nguyên A (APPROVED) & B (VERIFIED)...");
    {
      const faClass = "VT-C4K-PTI90";
      const faSessId = `${faClass}_SESS_05`;
      classSessionRepo.upsert({
        classId: faClass,
        className: faClass,
        sessionId: faSessId,
        sessionNumber: 5,
        topic: "Checkpoint 1 Finding A",
        date: "2026-12-22",
      });
      for (const st of [
        { id: "FA_A", name: "Nguyễn A Đã Duyệt" },
        { id: "FA_B", name: "Trần B Đã Lưu LMS" },
        { id: "FA_C", name: "Lê C Đang Sửa" },
      ]) {
        studentRepo.upsert({ classId: faClass, studentId: st.id, fullName: st.name, isActive: 1 });
      }

      // Invalid targetStudentIds validation -> HTTP 400
      for (const badTargets of [[], "FA_C", [""], [123]]) {
        const badTargetRes = await postRoute(cpSyncPOST, "/api/session-comments/checkpoint-sync", {
          classCode: faClass,
          sessionId: faSessId,
          syncFromLms: false,
          forceRecalculate: false,
          targetStudentIds: badTargets,
        });
        assert.equal(badTargetRes.status, 400, `[I21-10] targetStudentIds=${JSON.stringify(badTargets)} phải trả 400`);
      }

      // Seed A (APPROVED 4/5 with slotTheoryScore=null so score came from #tab-3 matrix!), B (VERIFIED 4/5), C (DRAFT 3.5/3.0)
      const faTextA =
        "📊 **Kết quả Checkpoint 1:** Lý thuyết **4.0/5.0** | Thực hành **5.0/5.0** | Điểm năng lực **4.50/5.0**\n- **Điểm mạnh của học viên:** Xuất sắc.";
      const faHashA = sha256(faTextA);
      const faTextB =
        "📊 **Kết quả Checkpoint 1:** Lý thuyết **4.0/5.0** | Thực hành **5.0/5.0** | Điểm năng lực **4.50/5.0**\n- **Điểm mạnh của học viên:** Rất tốt.";
      const faHashB = sha256(faTextB);
      const faCpLockedJson = JSON.stringify({
        cpStage: 1,
        theoryScore: 4,
        practiceScore: 5,
        slotTheoryScore: null,
        slotPracticeScore: null,
        competencyAverage: 4.5,
        approvedSnapshotHash: "snap_locked_4_5",
      });

      sessionFeedbackRepo.upsert({
        classId: faClass,
        sessionId: faSessId,
        studentId: "FA_A",
        attendanceStatus: "PRESENT",
        status: "APPROVED",
        finalText: faTextA,
        contentHash: faHashA,
        checkpointDataJson: faCpLockedJson,
        versionMetaJson: JSON.stringify({ rowVer: 5, fields: {} }),
      });
      sessionFeedbackRepo.upsert({
        classId: faClass,
        sessionId: faSessId,
        studentId: "FA_B",
        attendanceStatus: "PRESENT",
        status: "VERIFIED",
        finalText: faTextB,
        contentHash: faHashB,
        verifiedAt: "2026-12-21T09:00:00.000Z",
        checkpointDataJson: faCpLockedJson,
        versionMetaJson: JSON.stringify({ rowVer: 6, fields: {} }),
      });
      sessionFeedbackRepo.upsert({
        classId: faClass,
        sessionId: faSessId,
        studentId: "FA_C",
        attendanceStatus: "PRESENT",
        status: "DRAFT",
        finalText: "",
        contentHash: "",
        checkpointDataJson: JSON.stringify({
          cpStage: 1,
          theoryScore: 3.5,
          practiceScore: 3.0,
          userEditedTheory: true,
          userEditedPractice: true,
        }),
        versionMetaJson: JSON.stringify({ rowVer: 1, fields: {} }),
      });

      // Cached LMS matrix now has 40/100 (2.0/5) for A & B (drifted from 80/100!)
      scoreMatrixRepo.save(faClass, {
        success: true,
        classId: faClass,
        classCode: faClass,
        scrapedAt: new Date().toISOString(),
        columns: [
          {
            columnId: "col_cp1",
            lessonId: "col_cp1",
            title: "Checkpoint 1",
            lessonType: "CHECKPOINT",
            sessionNumber: 5,
            maxScore: 100,
          },
        ],
        rows: [
          {
            studentId: "FA_A",
            fullName: "Nguyễn A Đã Duyệt",
            cells: { col_cp1: { columnId: "col_cp1", status: "GRADED", quizScore: 40, score: 100, maxScore: 100 } },
          },
          {
            studentId: "FA_B",
            fullName: "Trần B Đã Lưu LMS",
            cells: { col_cp1: { columnId: "col_cp1", status: "GRADED", quizScore: 40, score: 100, maxScore: 100 } },
          },
          {
            studentId: "FA_C",
            fullName: "Lê C Đang Sửa",
            cells: { col_cp1: { columnId: "col_cp1", status: "GRADED", quizScore: 70, score: 60, maxScore: 100 } },
          },
        ],
      });

      const snapFa = (sid: string) => {
        const fb = sessionFeedbackRepo.findOne(faClass, faSessId, sid);
        return {
          status: fb?.status,
          contentHash: fb?.contentHash,
          verifiedAt: fb?.verifiedAt,
          finalText: fb?.finalText,
          checkpointDataJson: fb?.checkpointDataJson,
          versionMetaJson: fb?.versionMetaJson,
        };
      };
      const beforeFaA = snapFa("FA_A");
      const beforeFaB = snapFa("FA_B");

      // Scoped single-student checkpoint-sync for FA_C ONLY!
      const scopedSyncRes = await postRoute(cpSyncPOST, "/api/session-comments/checkpoint-sync", {
        classCode: faClass,
        sessionId: faSessId,
        syncFromLms: false,
        forceRecalculate: false,
        targetStudentIds: ["FA_C"],
      });
      assert.equal(scopedSyncRes.status, 200);
      assert.equal(scopedSyncRes.json.success, true);
      assert.ok(scopedSyncRes.json.updatedCount <= 1, "[I21-10] Chỉ được cập nhật tối đa 1 học viên (FA_C)");
      assert.deepEqual(
        snapFa("FA_A"),
        beforeFaA,
        "[I21-10] A (APPROVED 4/5) TUYỆT ĐỐI không được bị hạ trạng thái hay đổi điểm khi sửa C"
      );
      assert.deepEqual(
        snapFa("FA_B"),
        beforeFaB,
        "[I21-10] B (VERIFIED 4/5) TUYỆT ĐỐI không được bị hạ trạng thái hay xóa verifiedAt khi sửa C"
      );
      assert.deepEqual(
        (scopedSyncRes.json.affectedLockedStudents || []).map((d: any) => d.studentId),
        [],
        "[I21-10] Scoped sync không được hạ bất kỳ HV khóa nào"
      );
      assert.deepEqual(
        (scopedSyncRes.json.lockedScoreDriftStudents || []).map((d: any) => d.studentId).sort(),
        ["FA_A", "FA_B"],
        "[I21-10] Vẫn phải cảnh báo drift read-only cho A và B"
      );
      const cAfterScoped = JSON.parse(sessionFeedbackRepo.findOne(faClass, faSessId, "FA_C")?.checkpointDataJson || "{}");
      assert.ok(cAfterScoped?.competencyScores, "[I21-10] FA_C vẫn được tính [ĐNL] bình thường");

      // Verify UI single-student handlers (commit / reset / toggle) ALL pass targetStudentIds: ["FA_C"] & surface drift notice
      const uiSyncBodies: any[] = [];
      const hFa = createScHarness({
        fetchImpl: async (url: string, init?: any) => {
          const parsedBody = init?.body ? JSON.parse(init.body) : undefined;
          if (url.includes("/api/session-comments/save-draft")) {
            return { ok: true, status: 200, json: async () => ({ success: true, versionMeta: { rowVer: 2, fields: {} } }) };
          }
          if (url.includes("/api/session-comments/checkpoint-sync")) {
            uiSyncBodies.push(parsedBody);
            return {
              ok: true,
              status: 200,
              json: async () => ({
                success: true,
                updatedCount: 1,
                lockedScoreDriftStudents: [
                  { studentId: "FA_A", fullName: "Nguyễn A Đã Duyệt", status: "APPROVED", storedTheoryScore: 4, storedPracticeScore: 5, freshTheoryScore: 2, freshPracticeScore: 5 },
                ],
              }),
            };
          }
          if (url.includes("/api/session-comments/list")) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                success: true,
                data: {
                  sessions: [{ sessionId: faSessId, sessionNumber: 5, topic: "CP1" }],
                  students: [{ studentId: "FA_C", classId: faClass, fullName: "Lê C Đang Sửa", isActive: 1 }],
                  feedbacks: [
                    {
                      studentId: "FA_C",
                      attendanceStatus: "PRESENT",
                      quickTagsJson: "[]",
                      teacherNote: "",
                      status: "DRAFT",
                      checkpointDataJson: JSON.stringify({
                        cpStage: 1,
                        theoryScore: 3.5,
                        practiceScore: 3.0,
                        slotTheoryScore: null,
                        slotPracticeScore: null,
                        userEditedTheory: true,
                        userEditedPractice: true,
                        userEditedCompetency: false,
                      }),
                    },
                  ],
                  pendingClassroomLogsCount: 0,
                  checkpointStageInfo: { isCheckpoint: true, isLego: false, cpStage: 1 },
                },
              }),
            };
          }
          return { ok: true, status: 200, json: async () => ({ success: true, data: {} }) };
        },
      });
      await hFa.flush();
      hFa.getApi().setClassCode(faClass);
      hFa.getApi().setClassId(faClass);
      hFa.getApi().setSelectedSessionId(faSessId);
      await hFa.flush();

      // 1) handleCommitManualCpScore
      await hFa.getApi().handleCommitManualCpScore("FA_C", "theory", "4.0");
      await hFa.flush();
      assert.deepEqual(uiSyncBodies.at(-1)?.targetStudentIds, ["FA_C"], "[I21-10] handleCommitManualCpScore phải gửi targetStudentIds=['FA_C']");
      assert.ok(hFa.getApi().statusMessage?.text?.includes("Nguyễn A Đã Duyệt"), "[I21-10] Phải hiển thị cảnh báo drift không phá hủy cho A");

      // 2) handleResetManualCpScore
      await hFa.getApi().handleResetManualCpScore("FA_C", "theory");
      await hFa.flush();
      assert.deepEqual(uiSyncBodies.at(-1)?.targetStudentIds, ["FA_C"], "[I21-10] handleResetManualCpScore phải gửi targetStudentIds=['FA_C']");
      assert.ok(hFa.getApi().statusMessage?.text?.includes("Nguyễn A Đã Duyệt"));

      // 3) handleToggleTheoryQuestion
      await hFa.getApi().handleToggleTheoryQuestion("FA_C", 0);
      await hFa.flush();
      assert.deepEqual(uiSyncBodies.at(-1)?.targetStudentIds, ["FA_C"], "[I21-10] handleToggleTheoryQuestion phải gửi targetStudentIds=['FA_C']");
      assert.ok(hFa.getApi().statusMessage?.text?.includes("Nguyễn A Đã Duyệt"));
    }
    console.log("  -> PASS [I21-10].");

    // =========================================================================
    // [I21-11] Wave 2c (Finding D — P2): Reverting ABSENT -> PRESENT or clearing
    //          last quick note ("B" -> "") MUST be detected & applied cleanly
    // =========================================================================
    console.log("\n[I21-11] Kiểm tra Wave 2c Finding D: hoàn tác ABSENT->PRESENT & xóa ghi chú 'B'->'' (giữ ghi chú tay & HV khóa, không tạo nháp cho HV mặc định chưa nạp)...");
    {
      const fdClass = "VT-C4K-REV962";
      const fdSessId = `${fdClass}_SESS_10`;
      classSessionRepo.upsert({
        classId: fdClass,
        className: fdClass,
        sessionId: fdSessId,
        sessionNumber: 10,
        topic: "Buổi 10 kiểm thử Finding D",
        date: "2026-12-22",
      });
      for (const sid of ["D_ABS", "D_NOTE", "D_LOCKED", "D_UNTOUCHED"]) {
        studentRepo.upsert({ classId: fdClass, studentId: sid, fullName: `HV ${sid}`, isActive: 1 });
      }
      // D_NOTE has an independent manual teacher note before classroom apply
      sessionFeedbackRepo.upsert({
        classId: fdClass,
        sessionId: fdSessId,
        studentId: "D_NOTE",
        attendanceStatus: "PRESENT",
        quickTagsJson: JSON.stringify(["💪 Nỗ lực cao"]),
        teacherNote: "Ghi chú tay độc lập của thầy.",
        finalText: "",
        status: "DRAFT",
        versionMetaJson: JSON.stringify({
          rowVer: 1,
          fields: {
            attendanceStatus: { ver: 1, cid: "teacher-ui", rev: 1 },
            quickTags: { ver: 1, cid: "teacher-ui", rev: 1 },
            teacherNote: { ver: 1, cid: "teacher-ui", rev: 1 },
          },
        }),
      });
      const lockedTextD = "Nhận xét đã duyệt của D_LOCKED";
      const lockedHashD = sha256(lockedTextD);
      sessionFeedbackRepo.upsert({
        classId: fdClass,
        sessionId: fdSessId,
        studentId: "D_LOCKED",
        attendanceStatus: "ABSENT",
        quickTagsJson: "[]",
        teacherNote: "Đã duyệt vắng",
        finalText: lockedTextD,
        contentHash: lockedHashD,
        status: "APPROVED",
      });

      // Step 1: Save initial logs (D_ABS=ABSENT, D_NOTE=note "B", D_LOCKED=ABSENT, D_UNTOUCHED=default PRESENT empty)
      const saveInitD = await postRoute(savePOST, "/api/classroom-manager/save", {
        classId: fdClass,
        sessionNumber: 10,
        items: [
          { studentId: "D_ABS", attendanceStatus: "ABSENT", stars: 0, medals: 0, praiseCounts: {}, issueCounts: {}, teacherQuickNote: "", expectedRowVer: 0 },
          { studentId: "D_NOTE", attendanceStatus: "PRESENT", stars: 0, medals: 0, praiseCounts: {}, issueCounts: {}, teacherQuickNote: "B", expectedRowVer: 0 },
          { studentId: "D_LOCKED", attendanceStatus: "ABSENT", stars: 0, medals: 0, praiseCounts: {}, issueCounts: {}, teacherQuickNote: "", expectedRowVer: 0 },
          { studentId: "D_UNTOUCHED", attendanceStatus: "PRESENT", stars: 0, medals: 0, praiseCounts: {}, issueCounts: {}, teacherQuickNote: "", expectedRowVer: 0 },
        ],
      });
      assert.equal(saveInitD.status, 200);
      // Pending before apply: ONLY D_ABS & D_NOTE (=2). D_LOCKED is APPROVED, D_UNTOUCHED is default never-applied!
      assert.equal((await getList(fdClass, fdSessId)).json.data.pendingClassroomLogsCount, 2);

      // Apply initial pending logs
      const applyInitD = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
        classId: fdClass,
        sessionNumber: 10,
        onlyPending: true,
        preserveManualEdits: true,
      });
      assert.equal(applyInitD.status, 200);
      assert.equal(applyInitD.json.appliedCount, 2);
      assert.equal(sessionFeedbackRepo.findOne(fdClass, fdSessId, "D_ABS")?.attendanceStatus, "ABSENT");
      assert.ok(sessionFeedbackRepo.findOne(fdClass, fdSessId, "D_NOTE")?.teacherNote?.includes("[Giờ học]"));
      assert.ok(sessionFeedbackRepo.findOne(fdClass, fdSessId, "D_NOTE")?.teacherNote?.includes("B"));
      assert.equal(sessionFeedbackRepo.findOne(fdClass, fdSessId, "D_UNTOUCHED"), undefined, "[I21-11] HV mặc định chưa nạp không được tạo nháp giả");
      assert.equal((await getList(fdClass, fdSessId)).json.data.pendingClassroomLogsCount, 0);

      // Step 2: Revert D_ABS (ABSENT -> PRESENT), delete D_NOTE quick note ("B" -> ""), and update D_LOCKED (still APPROVED -> must remain untouched!)
      const saveRevertD = await postRoute(savePOST, "/api/classroom-manager/save", {
        classId: fdClass,
        sessionNumber: 10,
        items: [
          { studentId: "D_ABS", attendanceStatus: "PRESENT", stars: 0, medals: 0, praiseCounts: {}, issueCounts: {}, teacherQuickNote: "", expectedRowVer: 1 },
          { studentId: "D_NOTE", attendanceStatus: "PRESENT", stars: 0, medals: 0, praiseCounts: {}, issueCounts: {}, teacherQuickNote: "", expectedRowVer: 1 },
          { studentId: "D_LOCKED", attendanceStatus: "PRESENT", stars: 2, medals: 0, praiseCounts: { phat_bieu: 2 }, issueCounts: {}, teacherQuickNote: "Không được đè APPROVED", expectedRowVer: 1 },
        ],
      });
      assert.equal(saveRevertD.status, 200);

      // Pending MUST detect BOTH D_ABS and D_NOTE immediately (excludes APPROVED D_LOCKED and untouched D_UNTOUCHED)
      assert.equal(
        (await getList(fdClass, fdSessId)).json.data.pendingClassroomLogsCount,
        2,
        "[I21-11] Hoàn tác ABSENT->PRESENT và xóa 'B'->'' PHẢI báo pendingClassroomLogsCount === 2"
      );

      // Apply reverts with onlyPending: true, preserveManualEdits: true
      const applyRevertD = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
        classId: fdClass,
        sessionNumber: 10,
        onlyPending: true,
        preserveManualEdits: true,
      });
      assert.equal(applyRevertD.status, 200);
      assert.equal(applyRevertD.json.appliedCount, 2, "[I21-11] Phải áp dụng đúng 2 bản hoàn tác (D_ABS & D_NOTE)");
      assert.equal(applyRevertD.json.skippedLockedCount, 1, "[I21-11] D_LOCKED (APPROVED) phải bị giữ nguyên bởi khóa APPROVED");
      assert.equal(applyRevertD.json.skippedUnchangedCount, 1, "[I21-11] D_UNTOUCHED vẫn bị bỏ qua");

      const fbAbsAfter = sessionFeedbackRepo.findOne(fdClass, fdSessId, "D_ABS");
      assert.equal(fbAbsAfter?.attendanceStatus, "PRESENT", "[I21-11] D_ABS phải quay về PRESENT");
      assert.equal(fbAbsAfter?.teacherNote, "", "[I21-11] D_ABS hoàn tác rỗng không được bơm ghi chú giả");

      const fbNoteAfter = sessionFeedbackRepo.findOne(fdClass, fdSessId, "D_NOTE");
      assert.equal(
        fbNoteAfter?.teacherNote,
        "Ghi chú tay độc lập của thầy.",
        `[I21-11] D_NOTE phải gỡ sạch khối [Giờ học] và giữ nguyên ghi chú tay độc lập (actual=${JSON.stringify(fbNoteAfter?.teacherNote)})`
      );
      assert.ok(
        (JSON.parse(fbNoteAfter?.quickTagsJson || "[]") as string[]).includes("💪 Nỗ lực cao"),
        "[I21-11] D_NOTE vẫn phải giữ Quick Tag thủ công của thầy"
      );
      assert.deepEqual(
        JSON.parse(fbAbsAfter?.quickTagsJson || "[]"),
        [],
        "[I21-11] D_ABS hoàn tác rỗng không bị chèn Quick Tag giả"
      );

      const fbLockedAfter = sessionFeedbackRepo.findOne(fdClass, fdSessId, "D_LOCKED");
      assert.equal(fbLockedAfter?.status, "APPROVED", "[I21-11] D_LOCKED (APPROVED) giữ nguyên trạng thái");
      assert.equal(fbLockedAfter?.contentHash, lockedHashD, "[I21-11] D_LOCKED giữ nguyên contentHash");
      assert.equal(fbLockedAfter?.attendanceStatus, "ABSENT", "[I21-11] D_LOCKED không bị đổi điểm danh");

      assert.equal(
        sessionFeedbackRepo.findOne(fdClass, fdSessId, "D_UNTOUCHED"),
        undefined,
        "[I21-11] D_UNTOUCHED chưa từng nạp tuyệt đối không được tạo nháp giả"
      );

      // Pending drops to 0 and second apply does 0 writes
      assert.equal((await getList(fdClass, fdSessId)).json.data.pendingClassroomLogsCount, 0);
      const applyRevertNoop = await postRoute(applyPOST, "/api/classroom-manager/apply-to-comments", {
        classId: fdClass,
        sessionNumber: 10,
        onlyPending: true,
        preserveManualEdits: true,
      });
      assert.equal(applyRevertNoop.json.appliedCount, 0, "[I21-11] Nạp lại lần 2 sau hoàn tác phải là 0");
    }
    console.log("  -> PASS [I21-11].");

    // =========================================================================
    // [I21-12] Wave 2c (Finding E — P2): Real ScoreScraper path with
    //          `readOnly: true` / `skipPersistence: true` -> 0 DB writes to
    //          class_report_cards, score_matrix_cache, session_feedbacks, job_logs
    // =========================================================================
    console.log("\n[I21-12] Kiểm tra Wave 2c Finding E: checkpoint-sync readOnly=true chạy ScoreScraper thật với skipPersistence=true (0 ghi report_cards/score_matrix_cache/job_logs)...");
    {
      const feClass = "VT-C4K-PTI92";
      const feSessId = `${feClass}_SESS_05`;
      classSessionRepo.upsert({
        classId: feClass,
        className: feClass,
        sessionId: feSessId,
        sessionNumber: 5,
        topic: "Checkpoint 1 Finding E",
        date: "2026-12-22",
      });
      studentRepo.upsert({
        classId: feClass,
        studentId: "FE_S1",
        lmsStudentId: "68d8ff9664c084001cf4f799",
        fullName: "Nguyễn Minh Khoa",
        isActive: 1,
      });
      sessionFeedbackRepo.upsert({
        classId: feClass,
        sessionId: feSessId,
        studentId: "FE_S1",
        attendanceStatus: "PRESENT",
        status: "DRAFT",
        quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
        teacherNote: "Làm bài ổn",
        finalText: "",
        checkpointDataJson: "{}",
      });

      // Seed existing APPROVED report card (draftVersion=2) + existing score_matrix_cache (80/100)
      const rcInitialHash = sha256("approved_rc_snapshot_v2");
      const rcInitialSnapJson = JSON.stringify({
        classCode: feClass,
        students: [
          {
            studentId: "FE_S1",
            fullName: "Nguyễn Minh Khoa",
            stageScores: { cp1Theory: 4.0, cp1Practice: 5.0, cp1Competency: 4.5 },
          },
        ],
      });
      db.prepare(
        `INSERT INTO class_report_cards (
          classId, classCode, lmsSnapshotJson, manualOverridesJson, selectedBtvnSessionsJson,
          draftVersion, status, contentHash, teachingSyncStatus
        ) VALUES (?, ?, ?, '{}', '[]', 2, 'APPROVED', ?, 'NOT_SYNCED')`
      ).run(feClass, feClass, rcInitialSnapJson, rcInitialHash);

      scoreMatrixRepo.save(feClass, {
        success: true,
        classId: feClass,
        classCode: feClass,
        scrapedAt: "2026-12-20T08:00:00.000Z",
        columns: [
          {
            columnId: "col_cp1_old",
            lessonId: "col_cp1_old",
            title: "Checkpoint 1",
            lessonType: "CHECKPOINT",
            sessionNumber: 5,
            maxScore: 100,
          },
        ],
        rows: [
          {
            studentId: "FE_S1",
            fullName: "Nguyễn Minh Khoa",
            cells: {
              col_cp1_old: { columnId: "col_cp1_old", status: "GRADED", quizScore: 80, score: 100, maxScore: 100 },
            },
          },
        ],
      });

      const rcBefore = reportCardRepo.findOne(feClass)!;
      const smBeforeRow = db
        .prepare(`SELECT matrixJson, updatedAt FROM score_matrix_cache WHERE classId = ?`)
        .get(feClass) as { matrixJson: string; updatedAt: string };
      const fbBeforeE = sessionFeedbackRepo.findOne(feClass, feSessId, "FE_S1")!;
      const scrapeJobLogsBeforeCount = (
        db
          .prepare(`SELECT COUNT(*) AS cnt FROM job_logs WHERE classId = ? AND jobType = 'SCRAPE_SCORES'`)
          .get(feClass) as { cnt: number }
      ).cnt;

      // Stub ONLY fetchScorePayloadsViaApi so the REAL ScoreScraper.scrapeClassScores + processAndPersistScrapedGqlData execute (0 Playwright)!
      const origFetchPayloads = (ScoreScraper as any).fetchScorePayloadsViaApi;
      const origLmsApiFlag = process.env.MINDX_LMS_API_READ;
      process.env.MINDX_LMS_API_READ = "true";
      let mockedQuizScore = 80;
      let fetchPayloadsCallCount = 0;
      (ScoreScraper as any).fetchScorePayloadsViaApi = async () => {
        fetchPayloadsCallCount++;
        return {
        lmsClassId: "68d8ff9664c084001cf4f000",
        classByIdGqlData: {
          id: "68d8ff9664c084001cf4f000",
          name: feClass,
          students: [
            { activeInClass: true, student: { id: "68d8ff9664c084001cf4f799", fullName: "Nguyễn Minh Khoa" } },
          ],
          slots: [],
        },
        submissionGqlData: {
          students: [
            { id: "68d8ff9664c084001cf4f799", studentUid: "uid_fe_1", displayName: "Nguyễn Minh Khoa" },
          ],
          lessons: [
            {
              id: "lesson_cp1_live",
              name: "Checkpoint 1",
              type: "CHECKPOINT",
              displayOrder: 5,
            },
          ],
          submissions: [
            {
              id: "sub_fe_quiz_1",
              lessonId: "lesson_cp1_live",
              studentUid: "uid_fe_1",
              category: "QUIZ",
              status: "MARKED",
              score: mockedQuizScore,
            },
            {
              id: "sub_fe_prac_1",
              lessonId: "lesson_cp1_live",
              studentUid: "uid_fe_1",
              category: "PRACTICE",
              status: "MARKED",
              score: 100,
            },
          ],
        },
        };
      };

      try {
        let expectedFetchCalls = 0;
        for (const [quizScore, expectedLt] of [
          [80, 4.0],
          [40, 2.0],
        ] as const) {
          expectedFetchCalls++;
          mockedQuizScore = quizScore;
          const roRes = await postRoute(cpSyncPOST, "/api/session-comments/checkpoint-sync", {
            classCode: feClass,
            sessionId: feSessId,
            syncFromLms: true,
            forceRecalculate: false,
            readOnly: true,
          });
          assert.equal(fetchPayloadsCallCount, expectedFetchCalls, "[I21-12] ScoreScraper.fetchScorePayloadsViaApi phải thực sự được gọi");
          assert.equal(roRes.status, 200);
          assert.equal(roRes.json.success, true);
          assert.equal(roRes.json.readOnly, true);
          assert.equal(roRes.json.updatedCount, 0);
          assert.equal(
            roRes.json.scoreScrapeWarning ?? null,
            null,
            `[I21-12] readOnly scrape không được sinh scoreScrapeWarning (got: ${roRes.json.scoreScrapeWarning})`
          );
          assert.equal(
            roRes.json.byStudent?.FE_S1?.theoryScore,
            expectedLt,
            `[I21-12] readOnly phải trả điểm trong RAM (${expectedLt}/5) từ quizScore=${quizScore}`
          );
          assert.equal(roRes.json.byStudent?.FE_S1?.practiceScore, 5.0);

          // Assert ZERO mutations to class_report_cards, score_matrix_cache, session_feedbacks, job_logs!
          const rcAfter = reportCardRepo.findOne(feClass)!;
          assert.equal(rcAfter.draftVersion, 2, `[I21-12] quiz=${quizScore}: report_cards.draftVersion phải giữ nguyên 2`);
          assert.equal(rcAfter.status, "APPROVED", `[I21-12] quiz=${quizScore}: report_cards.status phải giữ nguyên APPROVED`);
          assert.equal(rcAfter.contentHash, rcInitialHash, `[I21-12] quiz=${quizScore}: report_cards.contentHash phải giữ nguyên`);
          assert.equal(rcAfter.lmsSnapshotJson, rcBefore.lmsSnapshotJson);

          const smAfterRow = db
            .prepare(`SELECT matrixJson, updatedAt FROM score_matrix_cache WHERE classId = ?`)
            .get(feClass) as { matrixJson: string; updatedAt: string };
          assert.equal(smAfterRow.matrixJson, smBeforeRow.matrixJson, "[I21-12] score_matrix_cache không được ghi đè khi readOnly=true");
          assert.equal(smAfterRow.updatedAt, smBeforeRow.updatedAt);

          const fbAfterE = sessionFeedbackRepo.findOne(feClass, feSessId, "FE_S1")!;
          assert.equal(fbAfterE.checkpointDataJson, fbBeforeE.checkpointDataJson, "[I21-12] session_feedbacks không được ghi khi readOnly=true");

          const scrapeJobLogsAfterCount = (
            db
              .prepare(`SELECT COUNT(*) AS cnt FROM job_logs WHERE classId = ? AND jobType = 'SCRAPE_SCORES'`)
              .get(feClass) as { cnt: number }
          ).cnt;
          assert.equal(
            scrapeJobLogsAfterCount,
            scrapeJobLogsBeforeCount,
            "[I21-12] ScoreScraper không được ghi thêm SCRAPE_SCORES job_logs khi readOnly=true"
          );
        }
      } finally {
        (ScoreScraper as any).fetchScorePayloadsViaApi = origFetchPayloads;
        if (origLmsApiFlag === undefined) delete process.env.MINDX_LMS_API_READ;
        else process.env.MINDX_LMS_API_READ = origLmsApiFlag;
      }

      // UI check: handleGenerateAi uses fresh in-memory cpData.byStudent when readOnly: true did NOT write score_matrix_cache
      let genAiPayload: any = null;
      const hFe = createScHarness({
        fetchImpl: async (url: string, init?: any) => {
          const parsedBody = init?.body ? JSON.parse(init.body) : undefined;
          if (url.includes("/api/session-comments/list")) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                success: true,
                data: {
                  sessions: [{ sessionId: feSessId, sessionNumber: 5, topic: "CP1" }],
                  students: [{ studentId: "FE_S1", classId: feClass, fullName: "Nguyễn Minh Khoa", isActive: 1 }],
                  feedbacks: [
                    {
                      studentId: "FE_S1",
                      attendanceStatus: "PRESENT",
                      quickTagsJson: '["✅ Tiếp thu tốt"]',
                      teacherNote: "Tốt",
                      status: "DRAFT",
                      checkpointDataJson: JSON.stringify({ cpStage: 1, theoryScore: null, practiceScore: null }),
                    },
                  ],
                  pendingClassroomLogsCount: 0,
                  checkpointStageInfo: { isCheckpoint: true, isLego: false, cpStage: 1 },
                },
              }),
            };
          }
          if (url.includes("/api/session-comments/checkpoint-sync")) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                success: true,
                readOnly: true,
                updatedCount: 0,
                ungradedPracticeStudents: [],
                lockedScoreDriftStudents: [],
                byStudent: {
                  FE_S1: { cpStage: 1, theoryScore: 4.5, practiceScore: 4.0, competencyAverage: 4.5 },
                },
              }),
            };
          }
          if (url.includes("/api/session-comments/generate-ai")) {
            genAiPayload = parsedBody;
            return { ok: true, status: 200, json: async () => ({ success: true, data: [] }) };
          }
          return { ok: true, status: 200, json: async () => ({ success: true, data: {} }) };
        },
      });
      await hFe.flush();
      hFe.getApi().setClassCode(feClass);
      hFe.getApi().setClassId(feClass);
      hFe.getApi().setSelectedSessionId(feSessId);
      await hFe.flush();
      await hFe.getApi().handleGenerateAi();
      await hFe.flush();
      assert.ok(genAiPayload, "[I21-12] handleGenerateAi phải dùng điểm in-memory từ cpData.byStudent và gọi /generate-ai thành công");
      assert.equal(genAiPayload.students?.[0]?.checkpointData?.theoryScore, 4.5);
      assert.equal(genAiPayload.students?.[0]?.checkpointData?.practiceScore, 4.0);
    }
    console.log("  -> PASS [I21-12].");

    console.log("\n✅ TẤT CẢ KIỂM THỬ HỒI QUY I21 [I21-01..I21-12] ĐỀU PASS 100%!");
  } finally {
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("❌ KIỂM THỬ I21 THẤT BẠI:", err);
  process.exit(1);
});
