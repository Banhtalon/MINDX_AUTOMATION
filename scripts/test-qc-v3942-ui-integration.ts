/**
 * Isolated Wave 2 UI + List API Integration Test Suite (v3.9.42)
 * Runs 100% inside os.tmpdir() with ZERO writes to production data/ or protected files.
 *
 * Covers:
 * - Suite 1: GET /api/session-comments/list fields (lmsTopic/topicSource/lmsSlotId/scheduledDate/startTime/endTime,
 *            timeSlot, strict studyMaterialsUrl/Label, custom checkpointSessions V08/Q01, legacy L15 migration,
 *            0 non-route exports, 0 client secret leaks).
 * - Suite 2: Q09 Lesson Title Priority, ZERO PTA fallback for unmatched courses, manual topic edit preserved on async refresh.
 * - Suite 3: Q06 / Q27 / Q28 LMS QC soft warnings, AI Quick-Fix Preview Diff (never auto-overwrites),
 *            stale discard on edit & A->B->A, 2-tab HTTP 409 conflict preservation, atomic 4-field apply,
 *            L15 reconciliationAlert persistence across draft auto-save / AI apply / reload & explicit dismiss.
 * - Suite 4: Q10 / Q13 / Q14 / Q23 / Q24 Zalo 10/10 defaults (General Update ON, SPCK Coding B10-13 ON / Robotics OFF),
 *            auto-cache BTVN (`cacheOnly: true` for Coding B2-13, skipped for B1 & Robotics), CACHE_MISS banner,
 *            NO_HOMEWORK_ASSIGNED hidden, Preview Box for needsReview/redo/ambiguous/OCR, A->B->A & manual-edit lock.
 * - Suite 5: Q16 exact URL checklist (rejects truncated/wrong-case URLs) & Q30 async clipboard rejection handling.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

async function main() {
  const repoRoot = process.cwd();
  const protectedFiles = [
    "data/config/grading_rubrics.json",
    "src/app/final-project/page.tsx",
    "src/lib/admin-center/admin-lms-scanner.ts",
    "next-env.d.ts",
    "tsconfig.tsbuildinfo",
    "scripts/test-spck-reupload-v353.ts",
    "scripts/test-drive-tray-and-autoprep-v354.ts",
  ];
  const baselineHashes = protectedFiles
    .map((rel) => path.resolve(repoRoot, rel))
    .filter((abs) => fs.existsSync(abs))
    .map((abs) => ({ abs, sha: sha256File(abs) }));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-qc-v3942-ui-"));
  const tmpDataDir = path.join(tmpRoot, "data");
  const tmpConfigDir = path.join(tmpDataDir, "config");
  const tmpDbPath = path.join(tmpDataDir, "mindx_bot.db");
  const tmpRunningClassesPath = path.join(tmpDataDir, "running_classes.json");
  const tmpLmsClassIdsPath = path.join(tmpDataDir, "lms_class_ids.json");
  fs.mkdirSync(tmpConfigDir, { recursive: true });

  process.env.MINDX_DATA_DIR = tmpDataDir;
  process.env.MINDX_CONFIG_DIR = tmpConfigDir;
  process.env.MINDX_DB_PATH = tmpDbPath;
  process.env.MINDX_RUNNING_CLASSES_PATH = tmpRunningClassesPath;
  process.env.MINDX_LMS_CLASS_IDS_PATH = tmpLmsClassIdsPath;
  process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
  process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
  process.env.MINDX_ALLOW_TEST_HOSTS = "1";
  process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "TEST_DUMMY_UI_INT_KEY";

  const sqliteMod = await import("../src/lib/db/sqlite");
  const jsonConfigMod = await import("../src/lib/db/json-config");
  const zaloMod = await import("../src/lib/zalo/zalo-summary");
  const qcGuardMod = await import("../src/lib/comments/comment-qc-guard");
  const quickTagMod = await import("../src/lib/quick-tags");
  const cpCompMod = await import("../src/lib/checkpoint/checkpoint-competency");
  const listRouteMod = await import("../src/app/api/session-comments/list/route");
  const saveDraftRouteMod = await import("../src/app/api/session-comments/save-draft/route");
  const generateAiRouteMod = await import("../src/app/api/session-comments/generate-ai/route");
  const { CommentGenerator } = await import("../src/lib/gemini/comment-generator");

  const {
    classSessionRepo,
    closeDb,
    getDb,
    sessionFeedbackRepo,
    studentRepo,
  } = sqliteMod;
  const { saveCoursesSyllabus, saveQuickTags, saveRunningClasses, saveZaloTemplates } =
    jsonConfigMod;
  const { GET: listGET } = listRouteMod;
  const { POST: saveDraftPOST } = saveDraftRouteMod;
  const { POST: generateAiPOST } = generateAiRouteMod;

  const origQuickFixFn = CommentGenerator.generateQuickFixProposal.bind(CommentGenerator);

  const pageSource = fs
    .readFileSync(path.resolve(repoRoot, "src/app/session-comments/page.tsx"), "utf8")
    .replaceAll("\r\n", "\n");

  function createSessionCommentsHarness(opts: {
    fetchImpl: (url: string, init?: any) => Promise<any>;
    clipboardImpl?: { writeText: (txt: string) => Promise<void> };
    fileReaderResult?: string;
  }) {
    const marker = '\n  return (\n    <div className="space-y-6">';
    assert.equal(
      pageSource.includes(marker),
      true,
      "session-comments/page.tsx must keep the canonical VM harness return marker"
    );
    const exposed = [
      "classCode",
      "classId",
      "setClassCode",
      "setClassId",
      "sessions",
      "setSessions",
      "selectedSessionId",
      "setSelectedSessionId",
      "students",
      "setStudents",
      "syllabusList",
      "setSyllabusList",
      "currentTopic",
      "handleTopicChange",
      "currentKeyKnowledge",
      "currentHomeworkBrief",
      "classTimeSlot",
      "effectiveStudyMaterialsUrl",
      "effectiveStudyMaterialsLabel",
      "hasExactStudyMaterialsUrlInZalo",
      "zaloBroadcastText",
      "setZaloBroadcastText",
      "zaloBtvnPart2Text",
      "setZaloBtvnPart2Text",
      "zaloIncludeGeneralUpdate",
      "zaloIncludeSpckProgress",
      "zaloIncludePart3Media",
      "isPart3MediaEffective",
      "isZaloManuallyEdited",
      "setIsZaloManuallyEdited",
      "zaloManualEditSeqRef",
      "restoredManualLockRef",
      "btvnPreview",
      "btvnCacheMissBanner",
      "quickFixProposals",
      "statusMessage",
      "copiedZalo",
      "copiedStudentId",
      "sessionSummaryQc",
      "checkpointStageInfo",
      "isCurrentSessionCheckpoint",
      "loadClassData",
      "buildAutoZaloBroadcastText",
      "handleTextEdit",
      "handleNoteChange",
      "toggleQuickTag",
      "handleRequestAiQuickFix",
      "handleApplyQuickFixProposal",
      "handleDiscardQuickFixProposal",
      "handleDismissReconciliationAlert",
      "handleFetchBtvnFromLms",
      "handleUploadBtvnImage",
      "handleConfirmAttachBtvnPreview",
      "copyToClipboard",
      "flushPendingDraftSave",
      "flushAllPendingDraftSaves",
    ].join(", ");

    const stripped = stripTypeScriptTypes(
      pageSource.slice(0, pageSource.indexOf(marker)) +
        `\n globalThis.api = { ${exposed} }; return null; }`
    )
      .replace(/^\s*import[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
      .replace(/\bexport\s+default\s+/g, "")
      .replace(/\bexport\s+/g, "");

    const slots: any[] = [];
    const effects: any[] = [];
    let cursor = 0;
    let dirty = true;
    let pendingEffects: Array<() => void> = [];

    class MockFileReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL() {
        setTimeout(() => {
          this.result = opts.fileReaderResult || "data:image/png;base64,iVBORw0KGgo=";
          if (this.onload) this.onload();
        }, 0);
      }
    }

    const ctx: any = {
      console,
      Date,
      Math,
      Map,
      Set,
      JSON,
      RegExp,
      Error,
      Array,
      Object,
      Number,
      String,
      Boolean,
      Promise,
      URL,
      encodeURIComponent,
      decodeURIComponent,
      setTimeout,
      clearTimeout,
      FileReader: MockFileReader,
      __MINDX_DEBOUNCE_MS__: 0,
      navigator: opts.clipboardImpl ? { clipboard: opts.clipboardImpl } : undefined,
      fetch: opts.fetchImpl,
      // Wire real Wave 1 isomorphic helpers matching page.tsx import aliases
      sharedFormatShortZaloName: zaloMod.formatShortZaloName,
      sharedAddDaysToDdMmYyyy: zaloMod.addDaysToDdMmYyyy,
      sharedAddDaysToDdMmYyyyDetailed: zaloMod.addDaysToDdMmYyyyDetailed,
      sharedBuildAutoZaloBroadcastText: zaloMod.buildAutoZaloBroadcastText,
      sharedDoesZaloTextContainExactUrl: zaloMod.doesZaloTextContainExactUrl,
      sharedSanitizeZaloPlainText: zaloMod.sanitizeZaloPlainText,
      sharedInspectSessionCommentQc: qcGuardMod.inspectSessionCommentQc,
      sharedInspectSessionSummaryQc: qcGuardMod.inspectSessionSummaryQc,
      sharedResolveCheckpointSessionsForClass: quickTagMod.resolveCheckpointSessionsForClass,
      sharedIsCheckpointSession: quickTagMod.isCheckpointSession,
      COMPETENCY_AREA_SPECS: cpCompMod.COMPETENCY_AREA_SPECS,
      LEGO_COMPETENCY_AREA_SPECS: cpCompMod.LEGO_COMPETENCY_AREA_SPECS,
      calculateCompetencyAverageForClassPure: cpCompMod.calculateCompetencyAverageForClassPure,
      calculateCompetencyAveragePure: cpCompMod.calculateCompetencyAveragePure,
      sharedDeriveAggregateCompetencySource: cpCompMod.deriveAggregateCompetencySource,
      formatCheckpointScoreHeaderLine: cpCompMod.formatCheckpointScoreHeaderLine,
      sharedGetCompetencyKeysForClassPure: cpCompMod.getCompetencyKeysForClassPure,
      getCompetencySpecsForClassPure: cpCompMod.getCompetencySpecsForClassPure,
      sharedHasMatchingCheckpointLmsCompetency: cpCompMod.hasMatchingCheckpointLmsCompetency,
      isLegoRoboticsClassCodePure: cpCompMod.isLegoRoboticsClassCodePure,
      isRoboticsClassCodePure: cpCompMod.isRoboticsClassCodePure,
      mergeCheckpointStudentData: cpCompMod.mergeCheckpointStudentData,
      parseCheckpointDataJson: cpCompMod.parseCheckpointDataJson,
      parseCompetencyScoresPure: cpCompMod.parseCompetencyScoresPure,
      upsertCheckpointHeaderIntoFinalText: cpCompMod.upsertCheckpointHeaderIntoFinalText,
      useState(initial: any) {
        const i = cursor++;
        if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
        return [
          slots[i],
          (value: any) => {
            const n = typeof value === "function" ? value(slots[i]) : value;
            if (!Object.is(n, slots[i])) {
              slots[i] = n;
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
        if (
          !effects[i] ||
          !deps ||
          deps.some((v: any, j: number) => !Object.is(v, effects[i][j]))
        ) {
          effects[i] = deps;
          pendingEffects.push(fn);
        }
      },
    };

    vm.createContext(ctx);
    vm.runInContext(stripped + "\nglobalThis.render = SessionCommentsPage;", ctx);

    const flush = async (maxRounds = 16) => {
      for (let i = 0; i < maxRounds; i++) {
        await new Promise((r) => setImmediate(r));
        if (dirty) {
          dirty = false;
          cursor = 0;
          ctx.render();
          const jobs = pendingEffects;
          pendingEffects = [];
          for (const fn of jobs) fn();
        }
      }
    };

    return { ctx, flush };
  }

  try {
    console.log("=== BẮT ĐẦU KIỂM THỬ WAVE 2 UI + LIST API (v3.9.42) TRONG TEMP ===");

    // Seed isolated config files
    saveQuickTags([
      {
        category: "regular_coding",
        categoryName: "Lập trình",
        track: "coding",
        tags: [
          {
            id: "code_good",
            label: "✅ Tiếp thu tốt",
            sentiment: "positive",
            role: "good",
            hint: "Tiếp thu tốt",
          },
          {
            id: "code_distracted",
            label: "👀 Cần nhắc tập trung",
            sentiment: "constructive",
            role: "distracted",
            hint: "Mất tập trung",
          },
        ],
      },
    ]);
    saveZaloTemplates([]);
    saveCoursesSyllabus([
      {
        courseCode: "PTA",
        courseName: "Python App Basic",
        description: "PTA",
        checkpointSessions: [6, 10], // Custom checkpoints for V08/Q01 verification!
        studyMaterialsUrl: "https://drive.google.com/drive/folders/PTA-Materials-CaseSensitive",
        studyMaterialsLabel: "Slide & Tài liệu PTA",
        sessions: [
          {
            sessionNumber: 1,
            topic: "Giới thiệu Python PTA",
            keyKnowledge: ["Biến và kiểu dữ liệu"],
            homeworkBrief: "Làm bài tập Python buổi 1",
          },
          {
            sessionNumber: 2,
            topic: "Cấu trúc rẽ nhánh PTA",
            keyKnowledge: ["Câu lệnh if/elif/else"],
            homeworkBrief: "Hoàn thành 2 bài tập rẽ nhánh",
          },
          {
            sessionNumber: 3,
            topic: "Vòng lặp For PTA",
            keyKnowledge: ["Vòng lặp for và range()"],
            homeworkBrief: "Thực hành vòng lặp",
          },
          {
            sessionNumber: 6,
            topic: "Kiểm tra Checkpoint 1 PTA",
            keyKnowledge: ["Tổng hợp kiến thức buổi 1-5"],
            homeworkBrief: "Ôn tập sau Checkpoint 1",
          },
          {
            sessionNumber: 10,
            topic: "Lên ý tưởng SPCK PTA",
            keyKnowledge: ["Phác thảo sản phẩm cuối khóa"],
            homeworkBrief: "Hoàn thiện kế hoạch SPCK",
          },
        ],
      },
      {
        courseCode: "ROB4I",
        courseName: "Robotics 4+ Intensive",
        description: "LEGO",
        checkpointSessions: [5, 9],
        sessions: [
          {
            sessionNumber: 10,
            topic: "Lắp ráp mô hình Robotics 10",
            keyKnowledge: ["Cảm biến chuyển động"],
            homeworkBrief: "Ôn lại mô hình",
          },
        ],
      },
    ]);
    saveRunningClasses([
      {
        classCode: "VT-C4K-PTA13",
        courseName: "PTA13",
        status: "Running",
        startDate: "01/11/2026",
        endDate: "01/03/2027",
      },
      {
        classCode: "VT-C4K-UNKN99",
        courseName: "UNKN99",
        status: "Running",
        startDate: "01/11/2026",
        endDate: "01/03/2027",
      },
      {
        classCode: "VT-KIND-ROB4I01",
        courseName: "ROB4I01",
        status: "Running",
        startDate: "01/11/2026",
        endDate: "01/03/2027",
      },
    ]);

    // Seed SQLite classes_sessions & students
    classSessionRepo.upsert({
      classId: "VT-C4K-PTA13",
      className: "VT-C4K-PTA13",
      sessionId: "VT-C4K-PTA13_SESS_01",
      sessionNumber: 1,
      topic: "Buổi 1",
      date: "07/11/2026",
      scheduledDate: "07/11/2026",
      startTime: "18:00",
      endTime: "20:00",
      lmsTopic: "Buổi 1",
      topicSource: "LMS_GENERIC",
      lmsSlotId: "slot_pta_1",
    });
    classSessionRepo.upsert({
      classId: "VT-C4K-PTA13",
      className: "VT-C4K-PTA13",
      sessionId: "VT-C4K-PTA13_SESS_02",
      sessionNumber: 2,
      topic: "Buổi 2",
      date: "14/11/2026",
      scheduledDate: "14/11/2026",
      startTime: "18:00",
      endTime: "20:00",
      lmsTopic: "Thực hành Cấu trúc điều kiện nâng cao LMS",
      topicSource: "LMS_SLOT_TITLE",
      lmsSlotId: "slot_pta_2",
    });
    classSessionRepo.upsert({
      classId: "VT-C4K-PTA13",
      className: "VT-C4K-PTA13",
      sessionId: "VT-C4K-PTA13_SESS_03",
      sessionNumber: 3,
      topic: "Buổi 3",
      date: "21/11/2026",
      scheduledDate: "21/11/2026",
      startTime: "18:00",
      endTime: "20:00",
      lmsTopic: "Buổi 3",
      topicSource: "LMS_GENERIC",
      lmsSlotId: "slot_pta_3",
    });
    classSessionRepo.upsert({
      classId: "VT-C4K-PTA13",
      className: "VT-C4K-PTA13",
      sessionId: "VT-C4K-PTA13_SESS_05",
      sessionNumber: 5,
      topic: "Buổi 5",
      date: "05/12/2026",
    });
    classSessionRepo.upsert({
      classId: "VT-C4K-PTA13",
      className: "VT-C4K-PTA13",
      sessionId: "VT-C4K-PTA13_SESS_06",
      sessionNumber: 6,
      topic: "Checkpoint 1 tùy chỉnh",
      date: "12/12/2026",
    });
    classSessionRepo.upsert({
      classId: "VT-C4K-PTA13",
      className: "VT-C4K-PTA13",
      sessionId: "VT-C4K-PTA13_SESS_10",
      sessionNumber: 10,
      topic: "Lên ý tưởng SPCK",
      date: "09/01/2027",
      scheduledDate: "09/01/2027",
      startTime: "18:00",
      endTime: "20:00",
    });

    classSessionRepo.upsert({
      classId: "VT-C4K-UNKN99",
      className: "VT-C4K-UNKN99",
      sessionId: "VT-C4K-UNKN99_SESS_02",
      sessionNumber: 2,
      topic: "Buổi 2",
      date: "14/11/2026",
    });
    classSessionRepo.upsert({
      classId: "VT-KIND-ROB4I01",
      className: "VT-KIND-ROB4I01",
      sessionId: "VT-KIND-ROB4I01_SESS_03",
      sessionNumber: 3,
      topic: "Mô hình LEGO 3",
      date: "21/11/2026",
    });
    classSessionRepo.upsert({
      classId: "VT-KIND-ROB4I01",
      className: "VT-KIND-ROB4I01",
      sessionId: "VT-KIND-ROB4I01_SESS_10",
      sessionNumber: 10,
      topic: "Mô hình LEGO 10",
      date: "09/01/2027",
    });

    studentRepo.upsert({
      studentId: "ST_PTA_1",
      classId: "VT-C4K-PTA13",
      fullName: "Nguyễn Minh Anh",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "ST_PTA_2",
      classId: "VT-C4K-PTA13",
      fullName: "Trần Hoàng Nam",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "ST_UNKN_1",
      classId: "VT-C4K-UNKN99",
      fullName: "Lê Quốc Bảo",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "ST_ROB_1",
      classId: "VT-KIND-ROB4I01",
      fullName: "Phạm Gia Hân",
      isActive: 1,
    });

    // Seed a LEGACY L15 drift row directly in SQLite (reconciliationAlert NULL, DRAFT + L15 errorMessage)
    const db = getDb();
    db.prepare(
      `INSERT INTO session_feedbacks (
        classId, sessionId, studentId, attendanceStatus, quickTagsJson, teacherNote,
        strengths, improvements, actionPlan, finalText, status, errorMessage, reconciliationAlert, versionMetaJson
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
    ).run(
      "VT-C4K-PTA13",
      "VT-C4K-PTA13_SESS_02",
      "ST_PTA_1",
      "PRESENT",
      JSON.stringify(["✅ Tiếp thu tốt"]),
      "Con làm bài nhanh",
      "Con tiếp thu bài rất tốt và gõ Đićn nhanh.",
      "Con cần rà soát kỹ lỗi chính tả câu lệnh.",
      "Ba mẹ nhắc con luyện tập thêm tại nhà.",
      "- **Điểm mạnh của học viên:** Con tiếp thu bài rất tốt và gõ Đićn nhanh.\n\n- **Điểm cần cải thiện:** Con cần rà soát kỹ lỗi chính tả câu lệnh.\n\n- **Lời khuyên:** Ba mẹ nhắc con luyện tập thêm tại nhà.",
      "DRAFT",
      "Nhận xét ngoài trên LMS đã thay đổi so với bản đã lưu (cần đối chiếu).",
      JSON.stringify({
        rowVer: 1,
        fields: {
          finalText: { ver: 1, cid: "init", rev: 1 },
          strengths: { ver: 1, cid: "init", rev: 1 },
          improvements: { ver: 1, cid: "init", rev: 1 },
          actionPlan: { ver: 1, cid: "init", rev: 1 },
        },
      })
    );

    // =========================================================================
    // [SUITE 1] GET /api/session-comments/list fields, V08/Q01 custom CP, L15 migration, hygiene
    // =========================================================================
    console.log("\n[SUITE 1] Kiểm tra GET /api/session-comments/list, V08/Q01, L15 migration & hygiene...");
    assert.deepEqual(
      Object.keys(listRouteMod),
      ["GET"],
      "list/route.ts MUST export ONLY GET (0 non-route exports)"
    );
    for (const secret of ["TEACHING_PASSWORD", "LMS_PASSWORD", "GEMINI_API_KEY"]) {
      assert.equal(pageSource.includes(secret), false, `page.tsx must never reference ${secret}`);
    }
    assert.equal(pageSource.includes("useMemo("), false, "page.tsx stays VM-compatible (no useMemo)");
    assert.equal(pageSource.includes("useCallback("), false, "page.tsx stays VM-compatible (no useCallback)");
    assert.equal(
      pageSource.includes("matchedCourse = syllabusList[0]"),
      false,
      "Q09: Must remove legacy PTA syllabusList[0] fallback from page.tsx"
    );

    const listS2Res = await listGET(
      new Request(
        "http://127.0.0.1:3000/api/session-comments/list?classId=VT-C4K-PTA13&sessionId=VT-C4K-PTA13_SESS_02",
        { headers: { host: "127.0.0.1:3000" } }
      )
    );
    assert.equal(listS2Res.status, 200);
    const listS2Json = await listS2Res.json();
    assert.equal(listS2Json.success, true);
    assert.equal(listS2Json.data.timeSlot, "18:00 - 20:00");
    assert.equal(
      listS2Json.data.studyMaterialsUrl,
      "https://drive.google.com/drive/folders/PTA-Materials-CaseSensitive"
    );
    assert.equal(listS2Json.data.studyMaterialsLabel, "Slide & Tài liệu PTA");
    const sess2Row = listS2Json.data.sessions.find((s: any) => s.sessionNumber === 2);
    assert.equal(sess2Row.lmsTopic, "Thực hành Cấu trúc điều kiện nâng cao LMS");
    assert.equal(sess2Row.topicSource, "LMS_SLOT_TITLE");
    assert.equal(sess2Row.lmsSlotId, "slot_pta_2");
    assert.equal(sess2Row.scheduledDate, "14/11/2026");
    assert.equal(sess2Row.startTime, "18:00");
    assert.equal(sess2Row.endTime, "20:00");

    // Verify legacy L15 migration ran and returned reconciliationAlert
    const fbSt1 = listS2Json.data.feedbacks.find((f: any) => f.studentId === "ST_PTA_1");
    assert.ok(
      String(fbSt1?.reconciliationAlert || "").includes("Nhận xét ngoài trên LMS đã thay đổi"),
      "L15 legacy migration must populate reconciliationAlert"
    );

    // V08 / Q01: Custom checkpointSessions [6, 10] -> Session 5 is NOT CP, Session 6 IS CP1!
    const listS5Json = await (
      await listGET(
        new Request(
          "http://127.0.0.1:3000/api/session-comments/list?classId=VT-C4K-PTA13&sessionId=VT-C4K-PTA13_SESS_05",
          { headers: { host: "127.0.0.1:3000" } }
        )
      )
    ).json();
    assert.equal(listS5Json.data.checkpointStageInfo.isCheckpoint, false);

    const listS6Json = await (
      await listGET(
        new Request(
          "http://127.0.0.1:3000/api/session-comments/list?classId=VT-C4K-PTA13&sessionId=VT-C4K-PTA13_SESS_06",
          { headers: { host: "127.0.0.1:3000" } }
        )
      )
    ).json();
    assert.equal(listS6Json.data.checkpointStageInfo.isCheckpoint, true);
    assert.equal(listS6Json.data.checkpointStageInfo.cpStage, 1);
    assert.equal(listS6Json.data.checkpointStageInfo.stageEndSession, 6);

    // Unmatched course MUST NOT inherit PTA studyMaterialsUrl
    const listUnknJson = await (
      await listGET(
        new Request(
          "http://127.0.0.1:3000/api/session-comments/list?classId=VT-C4K-UNKN99&sessionId=VT-C4K-UNKN99_SESS_02",
          { headers: { host: "127.0.0.1:3000" } }
        )
      )
    ).json();
    assert.equal(listUnknJson.data.studyMaterialsUrl, "", "Unmatched class must NOT pull PTA URL");
    console.log("  -> PASS SUITE 1.");

    // =========================================================================
    // [SUITE 2] Q09 Lesson Title Priority, Zero PTA Fallback, Manual Topic Preserved
    // =========================================================================
    console.log("\n[SUITE 2] Kiểm tra Q09 ưu tiên tên bài LMS, xóa fallback PTA & bảo toàn sửa tay...");
    {
      const { ctx, flush } = createSessionCommentsHarness({
        fetchImpl: async (url: string) => {
          const full = url.startsWith("http") ? url : `http://127.0.0.1:3000${url}`;
          if (full.includes("/api/session-comments/list")) {
            return listGET(new Request(full, { headers: { host: "127.0.0.1:3000" } }));
          }
          if (full.includes("/api/session-comments/btvn-from-lms")) {
            return Response.json({
              success: true,
              data: { status: "NO_HOMEWORK_ASSIGNED", targetHomeworkSession: 1, part2Text: "" },
            });
          }
          return Response.json({ success: true, data: {} });
        },
      });
      await flush();

      // 2a: Unmatched class VT-C4K-UNKN99 -> ZERO PTA leakage!
      ctx.api.setClassCode("VT-C4K-UNKN99");
      ctx.api.setClassId("VT-C4K-UNKN99");
      ctx.api.setSelectedSessionId("VT-C4K-UNKN99_SESS_02");
      await flush();
      assert.equal(ctx.api.currentTopic, "Buổi 2", "Unmatched course must NOT fall back to PTA topic");
      assert.deepEqual([...ctx.api.currentKeyKnowledge], []);
      assert.equal(ctx.api.currentHomeworkBrief, "");
      assert.equal(ctx.api.effectiveStudyMaterialsUrl, "");

      // 2b: Matched class VT-C4K-PTA13 S2 -> real LMS topic beats syllabus topic!
      ctx.api.setClassCode("VT-C4K-PTA13");
      ctx.api.setClassId("VT-C4K-PTA13");
      ctx.api.setSelectedSessionId("VT-C4K-PTA13_SESS_02");
      await flush();
      assert.equal(
        ctx.api.currentTopic,
        "Thực hành Cấu trúc điều kiện nâng cao LMS",
        "Non-generic LMS topic must take priority over syllabus topic"
      );
      assert.deepEqual([...ctx.api.currentKeyKnowledge], ["Câu lệnh if/elif/else"]);

      // 2c: Generic LMS topic "Buổi 3" -> falls back to matched course syllabus topic!
      ctx.api.setSelectedSessionId("VT-C4K-PTA13_SESS_03");
      await flush();
      assert.equal(ctx.api.currentTopic, "Vòng lặp For PTA");

      // 2d: Manual teacher topic edit MUST survive async loadClassData refresh!
      ctx.api.handleTopicChange("Chủ đề thầy chỉnh tay buổi 3");
      await flush();
      await ctx.api.loadClassData("VT-C4K-PTA13", "VT-C4K-PTA13_SESS_03");
      await flush();
      assert.equal(
        ctx.api.currentTopic,
        "Chủ đề thầy chỉnh tay buổi 3",
        "Async refresh must NEVER overwrite teacher's manually edited topic"
      );
    }
    console.log("  -> PASS SUITE 2.");

    // =========================================================================
    // [SUITE 3] Q06 / Q27 / Q28 Quick-Fix Preview, Stale Reject, 2-Tab 409, Atomic Apply & L15
    // =========================================================================
    console.log("\n[SUITE 3] Kiểm tra Q06/Q27/Q28 Quick-Fix preview, stale reject, 409, atomic apply & L15...");
    {
      let holdQuickFix = false;
      let releaseQuickFix: (() => void) | null = null;
      const fixedCommentText =
        "- **Điểm mạnh của học viên:** Con tiếp thu bài rất tốt và gõ lệnh nhanh, chính xác.\n\n- **Điểm cần cải thiện:** Con cần rà soát kỹ lỗi chính tả câu lệnh.\n\n- **Lời khuyên:** Ba mẹ nhắc con luyện tập thêm tại nhà.";

      (CommentGenerator as any).generateQuickFixProposal = async (input: any) => {
        if (holdQuickFix) {
          await new Promise<void>((r) => {
            releaseQuickFix = r;
          });
        }
        const rec = sessionFeedbackRepo.findOne(
          input.classId,
          input.sessionId,
          input.student.studentId
        );
        const pins = sqliteMod.computeFeedbackContextPins(rec, input.classId);
        return {
          success: true,
          rejected: false,
          proposal: {
            strengths: "Con tiếp thu bài rất tốt và gõ lệnh nhanh, chính xác.",
            improvements: "Con cần rà soát kỹ lỗi chính tả câu lệnh.",
            actionPlan: "Ba mẹ nhắc con luyện tập thêm tại nhà.",
            formattedFullComment: fixedCommentText,
          },
          remainingWarnings: [],
          contextPin: {
            classId: input.classId,
            sessionId: input.sessionId,
            studentId: input.student.studentId,
            ...pins,
            generatedAt: new Date().toISOString(),
          },
        };
      };

      const { ctx, flush } = createSessionCommentsHarness({
        fetchImpl: async (url: string, init?: any) => {
          const full = url.startsWith("http") ? url : `http://127.0.0.1:3000${url}`;
          if (full.includes("/api/session-comments/list")) {
            return listGET(new Request(full, { headers: { host: "127.0.0.1:3000" } }));
          }
          if (full.includes("/api/session-comments/save-draft")) {
            return saveDraftPOST(
              new Request(full, {
                method: "POST",
                headers: {
                  host: "127.0.0.1:3000",
                  "content-type": "application/json",
                  ...(init?.headers || {}),
                },
                body: init?.body,
              })
            );
          }
          if (full.includes("/api/session-comments/generate-ai")) {
            return generateAiPOST(
              new Request(full, {
                method: "POST",
                headers: {
                  host: "127.0.0.1:3000",
                  "content-type": "application/json",
                  ...(init?.headers || {}),
                },
                body: init?.body,
              })
            );
          }
          if (full.includes("/api/session-comments/btvn-from-lms")) {
            return Response.json({
              success: true,
              data: { status: "NO_HOMEWORK_ASSIGNED", targetHomeworkSession: 1, part2Text: "" },
            });
          }
          return Response.json({ success: true, data: {} });
        },
      });

      await flush();
      ctx.api.setClassCode("VT-C4K-PTA13");
      ctx.api.setClassId("VT-C4K-PTA13");
      ctx.api.setSelectedSessionId("VT-C4K-PTA13_SESS_02");
      await flush();

      const stBefore = ctx.api.students.find((s: any) => s.studentId === "ST_PTA_1");
      assert.ok(stBefore.finalText.includes("Đićn"));
      assert.ok(
        String(stBefore.reconciliationAlert || "").includes("Nhận xét ngoài trên LMS đã thay đổi")
      );

      // 3a: Preview ONLY — never auto-overwrites student.finalText!
      const okProp = await ctx.api.handleRequestAiQuickFix("ST_PTA_1");
      await flush();
      assert.equal(okProp, true);
      assert.ok(ctx.api.quickFixProposals["ST_PTA_1"], "Proposal preview must open");
      assert.ok(
        ctx.api.students.find((s: any) => s.studentId === "ST_PTA_1").finalText.includes("Đićn"),
        "Quick-fix MUST NOT auto-overwrite original text before teacher clicks Apply"
      );

      // 3b: Q06 Stale discard when teacher edits during in-flight quick-fix
      ctx.api.handleDiscardQuickFixProposal("ST_PTA_1");
      await flush();
      holdQuickFix = true;
      const inFlightP = ctx.api.handleRequestAiQuickFix("ST_PTA_1");
      await new Promise((r) => setTimeout(r, 20));
      ctx.api.handleTextEdit(
        "ST_PTA_1",
        "finalText",
        "- **Điểm mạnh của học viên:** Bản thầy gõ thêm với lỗi Đićn.\n\n- **Điểm cần cải thiện:** Rà soát kỹ.\n\n- **Lời khuyên:** Luyện tập đều.",
        { immediate: true }
      );
      await flush();
      if (releaseQuickFix) (releaseQuickFix as () => void)();
      holdQuickFix = false;
      const staleEditRes = await inFlightP;
      await flush();
      assert.equal(staleEditRes, false, "Q06: In-flight quick-fix MUST be discarded after teacher edit");
      assert.equal(ctx.api.quickFixProposals["ST_PTA_1"], undefined);
      assert.ok(
        ctx.api.students.find((s: any) => s.studentId === "ST_PTA_1").finalText.includes("Bản thầy gõ thêm")
      );

      // 3c: Q06 Stale discard on A -> B -> A navigation during in-flight quick-fix
      holdQuickFix = true;
      const navInFlightP = ctx.api.handleRequestAiQuickFix("ST_PTA_1");
      await new Promise((r) => setTimeout(r, 20));
      ctx.api.setSelectedSessionId("VT-C4K-PTA13_SESS_03");
      await flush();
      ctx.api.setSelectedSessionId("VT-C4K-PTA13_SESS_02");
      await flush();
      if (releaseQuickFix) (releaseQuickFix as () => void)();
      holdQuickFix = false;
      const staleNavRes = await navInFlightP;
      await flush();
      assert.equal(staleNavRes, false, "Q06: In-flight quick-fix MUST be discarded on A->B->A switch");
      assert.equal(ctx.api.quickFixProposals["ST_PTA_1"], undefined);

      // 3d: Q28 2-Tab HTTP 409 Conflict on Apply — keeps teacher's text untouched!
      const propOk2 = await ctx.api.handleRequestAiQuickFix("ST_PTA_1");
      await flush();
      assert.equal(propOk2, true);
      const tabATextBefore409 = ctx.api.students.find((s: any) => s.studentId === "ST_PTA_1").finalText;

      // Simulate Tab B saving concurrently to SQLite
      const tabBRes = await saveDraftPOST(
        new Request("http://127.0.0.1:3000/api/session-comments/save-draft?cid=tab_b&rev=99", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({
            classId: "VT-C4K-PTA13",
            sessionId: "VT-C4K-PTA13_SESS_02",
            studentId: "ST_PTA_1",
            teacherNote: "Tab B vừa sửa ghi chú!",
            status: "DRAFT",
          }),
        })
      );
      assert.equal(tabBRes.status, 200);

      // Tab A clicks Apply -> MUST hit HTTP 409, keep Tab A text & Tab B SQLite intact!
      const apply409 = await ctx.api.handleApplyQuickFixProposal("ST_PTA_1");
      await flush();
      assert.equal(apply409, false, "Q28: Concurrent Tab B save MUST trigger 409 conflict on AI apply");
      assert.equal(
        ctx.api.students.find((s: any) => s.studentId === "ST_PTA_1").finalText,
        tabATextBefore409,
        "Q28: On 409 conflict, Tab A editor text must stay untouched"
      );
      assert.equal(ctx.api.quickFixProposals["ST_PTA_1"], undefined);
      assert.equal(ctx.api.statusMessage?.type, "error");
      assert.equal(
        sessionFeedbackRepo.findOne("VT-C4K-PTA13", "VT-C4K-PTA13_SESS_02", "ST_PTA_1")?.teacherNote,
        "Tab B vừa sửa ghi chú!"
      );

      // 3e: Reload -> Request fresh proposal -> Atomic Apply -> L15 persists across apply/auto-save/reload -> Explicit Dismiss clears L15!
      await ctx.api.loadClassData("VT-C4K-PTA13", "VT-C4K-PTA13_SESS_02");
      await flush();
      const propOk3 = await ctx.api.handleRequestAiQuickFix("ST_PTA_1");
      await flush();
      assert.equal(propOk3, true);
      const applyOk = await ctx.api.handleApplyQuickFixProposal("ST_PTA_1");
      await flush();
      assert.equal(applyOk, true, "Fresh atomic AI proposal apply must succeed");

      const afterApplyDb = sessionFeedbackRepo.findOne(
        "VT-C4K-PTA13",
        "VT-C4K-PTA13_SESS_02",
        "ST_PTA_1"
      )!;
      assert.equal(afterApplyDb.status, "DRAFT", "AI apply MUST NEVER auto-approve or auto-push");
      assert.equal(afterApplyDb.finalText, fixedCommentText);
      assert.equal(afterApplyDb.strengths, "Con tiếp thu bài rất tốt và gõ lệnh nhanh, chính xác.");
      assert.equal(afterApplyDb.improvements, "Con cần rà soát kỹ lỗi chính tả câu lệnh.");
      assert.equal(afterApplyDb.actionPlan, "Ba mẹ nhắc con luyện tập thêm tại nhà.");
      assert.ok(
        String(afterApplyDb.reconciliationAlert || "").includes("Nhận xét ngoài trên LMS đã thay đổi"),
        "Q27: L15 reconciliationAlert MUST persist after AI apply!"
      );

      // Auto-save note -> L15 MUST still persist!
      ctx.api.handleNoteChange("ST_PTA_1", "Ghi chú thêm sau AI apply", { immediate: true });
      await flush();
      await ctx.api.flushAllPendingDraftSaves();
      await flush();
      assert.ok(
        String(
          sessionFeedbackRepo.findOne("VT-C4K-PTA13", "VT-C4K-PTA13_SESS_02", "ST_PTA_1")
            ?.reconciliationAlert || ""
        ).includes("Nhận xét ngoài trên LMS đã thay đổi"),
        "Q27: L15 reconciliationAlert MUST persist after draft auto-save!"
      );

      // Reload -> L15 MUST still persist in UI!
      await ctx.api.loadClassData("VT-C4K-PTA13", "VT-C4K-PTA13_SESS_02");
      await flush();
      assert.ok(
        String(
          ctx.api.students.find((s: any) => s.studentId === "ST_PTA_1")?.reconciliationAlert || ""
        ).includes("Nhận xét ngoài trên LMS đã thay đổi"),
        "Q27: L15 reconciliationAlert MUST persist across reload!"
      );

      // Explicit dismiss -> clears L15!
      const dismissedOk = await ctx.api.handleDismissReconciliationAlert("ST_PTA_1");
      await flush();
      assert.equal(dismissedOk, true);
      assert.equal(
        ctx.api.students.find((s: any) => s.studentId === "ST_PTA_1")?.reconciliationAlert,
        null
      );
      assert.equal(
        sessionFeedbackRepo.findOne("VT-C4K-PTA13", "VT-C4K-PTA13_SESS_02", "ST_PTA_1")
          ?.reconciliationAlert ?? null,
        null,
        "Explicit dismiss must clear reconciliationAlert in SQLite"
      );

      (CommentGenerator as any).generateQuickFixProposal = origQuickFixFn;
    }
    console.log("  -> PASS SUITE 3.");

    // =========================================================================
    // [SUITE 4] Q10 / Q13 / Q14 / Q23 / Q24 Zalo Defaults, Auto-Cache BTVN, Preview & Race Locks
    // =========================================================================
    console.log("\n[SUITE 4] Kiểm tra Q10/Q13/Q14/Q23/Q24 Zalo defaults, auto-cache BTVN, Preview & race guards...");
    {
      const btvnRequests: Array<{ classId: string; sessionNumber: number; cacheOnly?: boolean; forceLiveScrape?: boolean }> = [];
      let nextBtvnResponder: ((body: any) => Promise<any>) | null = null;
      let nextOcrResponder: (() => Promise<any>) | null = null;

      const { ctx, flush } = createSessionCommentsHarness({
        fetchImpl: async (url: string, init?: any) => {
          const full = url.startsWith("http") ? url : `http://127.0.0.1:3000${url}`;
          if (full.includes("/api/session-comments/list")) {
            return listGET(new Request(full, { headers: { host: "127.0.0.1:3000" } }));
          }
          if (full.includes("/api/session-comments/btvn-from-lms")) {
            const parsed = JSON.parse(init?.body || "{}");
            btvnRequests.push(parsed);
            if (nextBtvnResponder) {
              return nextBtvnResponder(parsed);
            }
            return Response.json({
              success: true,
              data: {
                status: "CACHE_MISS",
                targetHomeworkSession: parsed.sessionNumber - 1,
                statusMessage: `Chưa có cache BTVN Buổi ${parsed.sessionNumber - 1}`,
                part2Text: "",
              },
            });
          }
          if (full.includes("/api/session-comments/zalo-btvn-image")) {
            if (nextOcrResponder) return nextOcrResponder();
            return Response.json({
              success: true,
              data: {
                previewOnly: true,
                verifiedFullClass: false,
                canClaimAllSubmitted: false,
                unsubmittedShortNames: ["Hoàng Nam"],
                redoShortNames: ["Minh Anh"],
                part2Text:
                  "📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:\nEm xin phép cập nhật tình trạng làm bài của các con:\n- Những bạn chưa nộp bài: Hoàng Nam\n- Những bạn cần bổ sung/hoàn thiện lại bài: Minh Anh",
                warning: "Ảnh OCR chỉ ở chế độ xem trước.",
              },
            });
          }
          return Response.json({ success: true, data: {} });
        },
      });
      await flush();

      // 4a: Default zaloIncludeGeneralUpdate === true!
      assert.equal(ctx.api.zaloIncludeGeneralUpdate, true, "Q14: General Update must default to ON");
      // Initial auto-load selected the latest active Coding session (>= 2) with cacheOnly: true
      assert.ok(
        btvnRequests.every((r) => r.cacheOnly === true && r.sessionNumber >= 2 && r.sessionNumber <= 13),
        "Any initial auto-cache BTVN call must strictly be cacheOnly: true for sessions 2..13"
      );

      // Coding B1 -> MUST skip auto-cache BTVN!
      btvnRequests.length = 0;
      ctx.api.setClassCode("VT-C4K-PTA13");
      ctx.api.setClassId("VT-C4K-PTA13");
      ctx.api.setSelectedSessionId("VT-C4K-PTA13_SESS_01");
      await flush();
      assert.equal(btvnRequests.length, 0, "Session 1 must NOT trigger auto-cache BTVN");
      assert.ok(ctx.api.zaloBroadcastText.includes("🌟 CẬP NHẬT TÌNH HÌNH CHUNG:"));

      // Coding B10 -> SPCK progress ON by default!
      btvnRequests.length = 0;
      nextBtvnResponder = async (b) =>
        Response.json({
          success: true,
          data: { status: "NO_HOMEWORK_ASSIGNED", targetHomeworkSession: b.sessionNumber - 1, part2Text: "" },
        });
      ctx.api.setSelectedSessionId("VT-C4K-PTA13_SESS_10");
      await flush();
      assert.equal(btvnRequests.length, 1);
      assert.equal(btvnRequests[0].cacheOnly, true, "Auto-cache MUST send cacheOnly: true (0 live scrape)");
      assert.equal(ctx.api.btvnCacheMissBanner, null, "NO_HOMEWORK_ASSIGNED must hide banner cleanly");
      assert.ok(
        ctx.api.zaloBroadcastText.includes("🚀 TIẾN ĐỘ SẢN PHẨM CUỐI KHÓA (SPCK):"),
        "Coding Session 10 must default SPCK progress ON"
      );

      // Robotics B10 -> SPCK OFF by default & 0 auto-cache BTVN calls!
      btvnRequests.length = 0;
      ctx.api.setClassCode("VT-KIND-ROB4I01");
      ctx.api.setClassId("VT-KIND-ROB4I01");
      ctx.api.setSelectedSessionId("VT-KIND-ROB4I01_SESS_10");
      await flush();
      assert.equal(btvnRequests.length, 0, "Robotics must NEVER auto-call btvn-from-lms");
      assert.equal(
        ctx.api.zaloBroadcastText.includes("🚀 TIẾN ĐỘ SẢN PHẨM CUỐI KHÓA (SPCK):"),
        false,
        "Robotics Session 10 must default SPCK progress OFF"
      );

      // 4b: Coding B3 -> CACHE_MISS shows compact amber banner!
      btvnRequests.length = 0;
      nextBtvnResponder = async (b) =>
        Response.json({
          success: true,
          data: {
            status: "CACHE_MISS",
            targetHomeworkSession: b.sessionNumber - 1,
            statusMessage: "Chưa có cache BTVN Buổi 2.",
            part2Text: "",
          },
        });
      ctx.api.setClassCode("VT-C4K-PTA13");
      ctx.api.setClassId("VT-C4K-PTA13");
      ctx.api.setSelectedSessionId("VT-C4K-PTA13_SESS_03");
      await flush();
      assert.equal(btvnRequests.length, 1);
      assert.equal(btvnRequests[0].cacheOnly, true);
      assert.ok(ctx.api.btvnCacheMissBanner, "CACHE_MISS must show compact banner");

      // 4c: Coding B2 with redo + needsReview -> opens Preview Box (NOT auto-attached!), then Confirm attaches!
      nextBtvnResponder = async () =>
        Response.json({
          success: true,
          data: {
            status: "NEEDS_REVIEW",
            source: "SCORE_MATRIX_CACHE",
            targetHomeworkSession: 1,
            scrapedAt: "2026-12-17T08:00:00.000Z",
            needsTeacherConfirm: true,
            unsubmittedDisplayNames: ["Hoàng Nam"],
            redoDisplayNames: ["Minh Anh"],
            needsReviewStudents: [
              { studentId: "ST_X", fullName: "Lê Trùng", displayName: "Lê Trùng", reason: "Ô trống" },
            ],
            part2Text:
              "📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:\n- Những bạn chưa nộp bài: Hoàng Nam\n- Những bạn cần bổ sung/hoàn thiện lại bài: Minh Anh",
          },
        });
      ctx.api.setSelectedSessionId("VT-C4K-PTA13_SESS_02");
      await flush();
      assert.ok(ctx.api.btvnPreview, "needsReview/redo MUST open Preview Box");
      assert.equal(ctx.api.btvnPreview.attached, false, "MUST NOT auto-attach questionable BTVN");
      assert.equal(ctx.api.zaloBroadcastText.includes("📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:"), false);

      ctx.api.handleConfirmAttachBtvnPreview();
      await flush();
      assert.equal(ctx.api.btvnPreview.attached, true);
      assert.ok(ctx.api.zaloBroadcastText.includes("📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:"));
      assert.ok(ctx.api.zaloBroadcastText.includes("Những bạn cần bổ sung/hoàn thiện lại bài: Minh Anh"));

      // 4d: Q13/Q24 A -> B -> A Race Guard on handleFetchBtvnFromLms!
      let releaseSlowA: (() => void) | null = null;
      nextBtvnResponder = async () => {
        await new Promise<void>((r) => {
          releaseSlowA = r;
        });
        return Response.json({
          success: true,
          data: {
            status: "OK",
            source: "LIVE_SCRAPE",
            targetHomeworkSession: 1,
            needsTeacherConfirm: false,
            unsubmittedDisplayNames: ["STALE_RACE_NAME"],
            redoDisplayNames: [],
            needsReviewStudents: [],
            part2Text: "📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:\n- Những bạn chưa nộp bài: STALE_RACE_NAME",
          },
        });
      };
      ctx.api.setZaloBtvnPart2Text("");
      await flush();
      const slowFetchP = ctx.api.handleFetchBtvnFromLms(true);
      await new Promise((r) => setTimeout(r, 15));

      // Switch A (S2) -> B (S3) -> A (S2) while S2 fetch is still in flight!
      nextBtvnResponder = async () =>
        Response.json({
          success: true,
          data: { status: "NO_HOMEWORK_ASSIGNED", targetHomeworkSession: 2, part2Text: "" },
        });
      ctx.api.setSelectedSessionId("VT-C4K-PTA13_SESS_03");
      await flush();
      ctx.api.setSelectedSessionId("VT-C4K-PTA13_SESS_02");
      await flush();
      if (releaseSlowA) (releaseSlowA as () => void)();
      await slowFetchP;
      await flush();
      assert.equal(
        ctx.api.zaloBroadcastText.includes("STALE_RACE_NAME"),
        false,
        "Q13/Q24: Stale A->B->A BTVN response MUST be discarded!"
      );

      // 4e: Manual-Edit Lock — live fetch MUST NOT overwrite teacher's manual Zalo text!
      ctx.api.setIsZaloManuallyEdited(true);
      ctx.api.zaloManualEditSeqRef.current++;
      ctx.api.setZaloBroadcastText("TIN NHẮN THẦY ĐÃ TỰ SOẠN TAY — CẤM GHI ĐÈ");
      await flush();
      nextBtvnResponder = async () =>
        Response.json({
          success: true,
          data: {
            status: "OK",
            source: "LIVE_SCRAPE",
            targetHomeworkSession: 1,
            needsTeacherConfirm: false,
            unsubmittedDisplayNames: ["Hoàng Nam"],
            redoDisplayNames: [],
            needsReviewStudents: [],
            part2Text: "📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:\n- Những bạn chưa nộp bài: Hoàng Nam",
          },
        });
      await ctx.api.handleFetchBtvnFromLms(true);
      await flush();
      assert.equal(
        ctx.api.zaloBroadcastText,
        "TIN NHẮN THẦY ĐÃ TỰ SOẠN TAY — CẤM GHI ĐÈ",
        "Q13/Q24: Fetch BTVN MUST NEVER overwrite manually edited Zalo text!"
      );
      assert.equal(ctx.api.btvnPreview?.attached, false, "Must open preview instead of overwriting");

      // 4f: Q23 OCR Image ALWAYS opens Preview Box & never auto-overwrites Zalo text!
      nextOcrResponder = null;
      await ctx.api.handleUploadBtvnImage({ type: "image/png" } as any);
      await flush();
      assert.equal(
        ctx.api.zaloBroadcastText,
        "TIN NHẮN THẦY ĐÃ TỰ SOẠN TAY — CẤM GHI ĐÈ",
        "Q23: OCR image upload MUST NEVER auto-overwrite Zalo text!"
      );
      assert.equal(ctx.api.btvnPreview?.source, "IMAGE_OCR");
      assert.equal(ctx.api.btvnPreview?.attached, false);
    }
    console.log("  -> PASS SUITE 4.");

    // =========================================================================
    // [SUITE 5] Q16 Exact URL Checklist & Q30 Safe Async Clipboard Rejection
    // =========================================================================
    console.log("\n[SUITE 5] Kiểm tra Q16 Checklist URL chính xác & Q30 Clipboard từ chối...");
    {
      let rejectClipboard = true;
      let lastCopiedText = "";
      const { ctx, flush } = createSessionCommentsHarness({
        clipboardImpl: {
          writeText: async (txt: string) => {
            if (rejectClipboard) {
              throw new Error("NotAllowedError: Clipboard permission denied");
            }
            lastCopiedText = txt;
          },
        },
        fetchImpl: async (url: string) => {
          const full = url.startsWith("http") ? url : `http://127.0.0.1:3000${url}`;
          if (full.includes("/api/session-comments/list")) {
            return listGET(new Request(full, { headers: { host: "127.0.0.1:3000" } }));
          }
          if (full.includes("/api/session-comments/btvn-from-lms")) {
            return Response.json({
              success: true,
              data: { status: "NO_HOMEWORK_ASSIGNED", targetHomeworkSession: 1, part2Text: "" },
            });
          }
          return Response.json({ success: true, data: {} });
        },
      });
      await flush();

      ctx.api.setClassCode("VT-C4K-PTA13");
      ctx.api.setClassId("VT-C4K-PTA13");
      ctx.api.setSelectedSessionId("VT-C4K-PTA13_SESS_02");
      await flush();

      // Auto-included exact URL -> checklist green!
      assert.ok(
        ctx.api.zaloBroadcastText.includes(
          "https://drive.google.com/drive/folders/PTA-Materials-CaseSensitive"
        ),
        "Configured studyMaterialsUrl must appear in Zalo text"
      );
      assert.equal(ctx.api.hasExactStudyMaterialsUrlInZalo, true, "Q16: Exact URL present -> green");

      // Truncated/altered case URL -> checklist MUST turn amber (false)!
      ctx.api.setIsZaloManuallyEdited(true);
      ctx.api.setZaloBroadcastText(
        "Link bị cắt: https://drive.google.com/drive/folders/PTA-Materials-casesensitive"
      );
      await flush();
      assert.equal(
        ctx.api.hasExactStudyMaterialsUrlInZalo,
        false,
        "Q16: Wrong-case or truncated URL MUST NOT pass exact URL check"
      );

      // Q30: Rejected clipboard -> MUST NOT set copiedZalo=true & MUST show error toast!
      rejectClipboard = true;
      const failCopy = await ctx.api.copyToClipboard(ctx.api.zaloBroadcastText);
      await flush();
      assert.equal(failCopy, false, "Q30: Rejected clipboard must return false");
      assert.equal(ctx.api.copiedZalo, false, "Q30: Rejected clipboard MUST NOT set copiedZalo=true");
      assert.equal(ctx.api.statusMessage?.type, "error", "Q30: Rejected clipboard must show error toast");

      // Successful clipboard -> sets copiedZalo=true!
      rejectClipboard = false;
      const okCopy = await ctx.api.copyToClipboard("Nội dung Zalo sạch");
      await flush();
      assert.equal(okCopy, true);
      assert.equal(ctx.api.copiedZalo, true);
      assert.equal(lastCopiedText, "Nội dung Zalo sạch");
    }
    console.log("  -> PASS SUITE 5.");

    // =========================================================================
    // [SUITE 6] P1 #2 Real Quick-Fix (generate-ai -> save-draft applyAiProposal)
    //           4+1 Reproduced 409 Flows Fixed + Concurrent 409 Guards Preserved
    // =========================================================================
    console.log(
      "\n[SUITE 6] Kiểm tra P1 #2 Real Quick-Fix -> Atomic Apply (5 flows HTTP 200 + 409 guards)..."
    );
    {
      (CommentGenerator as any).generateQuickFixProposal = origQuickFixFn;
      const origGlobalFetch = globalThis.fetch;
      let geminiCallCount = 0;
      let nextGeminiReply: Record<string, string> = {};

      const installGeminiMockFetch = () => {
        globalThis.fetch = (async (input: any, init?: any) => {
          const urlStr = typeof input === "string" ? input : String(input?.url || "");
          if (urlStr.includes("generativelanguage.googleapis.com")) {
            geminiCallCount++;
            return new Response(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [{ text: JSON.stringify(nextGeminiReply) }],
                    },
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            );
          }
          return origGlobalFetch(input, init);
        }) as any;
      };

      const localHeaders = {
        host: "127.0.0.1:3000",
        "content-type": "application/json",
      };

      try {
        installGeminiMockFetch();

        // Seed coding class + checkpoint session for Flows 1, 2, 3, 5 & 409 checks
        const qfCls = "VT-C4K-QF409";
        const qfSess = `${qfCls}_SESS_05`;
        for (let s = 1; s <= 5; s++) {
          classSessionRepo.upsert({
            classId: qfCls,
            className: qfCls,
            sessionId: `${qfCls}_SESS_${String(s).padStart(2, "0")}`,
            sessionNumber: s,
            topic: s === 5 ? "Checkpoint 1 - Python" : `Bài ${s}`,
            date: `0${s}/12/2026`,
          });
        }
        for (const [sid, fullName] of [
          ["QF_S1", "Nguyễn Gia Bảo"],
          ["QF_S2", "Trần Bảo Ngọc"],
          ["QF_S3", "Lê Quang Huy"],
          ["QF_S5", "Phạm Khánh An"],
        ] as const) {
          studentRepo.upsert({
            studentId: sid,
            classId: qfCls,
            fullName,
            isActive: 1,
          });
        }

        // Seed prior history for QF_S3 so list GET hydrates checkpointData with persist: false
        sessionFeedbackRepo.upsert({
          classId: qfCls,
          sessionId: `${qfCls}_SESS_01`,
          studentId: "QF_S3",
          attendanceStatus: "PRESENT",
          quickTagsJson: JSON.stringify(["🌟 Xuất sắc, tư duy logic tốt"]),
          status: "VERIFIED",
          finalText: "Buổi 1 tốt.",
        });

        const cleanBody =
          "- **Điểm mạnh của học viên:** Con hiểu tốt bài học **Python** và thao tác tự tin.\n\n- **Điểm cần cải thiện:** Con cần rà soát kỹ lỗi chính tả câu lệnh.\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con ôn tập đều đặn.";

        // Flow 1: Trailing whitespace in teacherNote ("Con học tốt ") & finalText ("...\n") + NFD vs NFC -> HTTP 200!
        const flawed1 =
          "- **Điểm mạnh của học viên:** Con hiểu tốt bài Đićn tử.\n\n- **Điểm cần cải thiện:** Con cần chú ý hơn.\n\n- **Lời khuyên:** Ba mẹ hỗ trợ con thêm.\n";
        sessionFeedbackRepo.upsert({
          classId: qfCls,
          sessionId: qfSess,
          studentId: "QF_S1",
          attendanceStatus: "PRESENT",
          quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
          teacherNote: "Con học tốt ".normalize("NFD"),
          strengths: "Con hiểu tốt bài Đićn tử.",
          improvements: "Con cần chú ý hơn.",
          actionPlan: "Ba mẹ hỗ trợ con thêm.",
          finalText: flawed1,
          status: "DRAFT",
          checkpointDataJson: "{}",
          versionMetaJson: JSON.stringify({ rowVer: 2, fields: {} }),
        });
        nextGeminiReply = {
          strengths: "Con hiểu tốt bài học **Python** và thao tác tự tin.",
          improvements: "Con cần rà soát kỹ lỗi chính tả câu lệnh.",
          actionPlan: "Ba mẹ đồng hành cùng con ôn tập đều đặn.",
          formattedFullComment: cleanBody,
        };
        const gen1 = await generateAiPOST(
          new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
              mode: "quick_fix",
              session: {
                classId: qfCls,
                classCode: qfCls,
                sessionId: qfSess,
                sessionNumber: 5,
                topic: "Checkpoint 1 - Python",
                isCheckpointSession: false,
              },
              student: {
                studentId: "QF_S1",
                fullName: "Nguyễn Gia Bảo",
                isActive: true,
                attendanceStatus: "PRESENT",
                quickTags: ["✅ Tiếp thu tốt"],
                teacherNote: "Con học tốt ",
                currentCommentText: flawed1,
                expectedRowVer: 2,
                status: "DRAFT",
                reconciliationAlert: null,
              },
            }),
          })
        );
        const gen1Json = await gen1.json();
        assert.equal(gen1.status, 200, `Flow 1 generate-ai expected 200, got ${gen1.status}: ${JSON.stringify(gen1Json)}`);
        const apply1 = await saveDraftPOST(
          new Request("http://127.0.0.1:3000/api/session-comments/save-draft", {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
              applyAiProposal: true,
              classId: qfCls,
              sessionId: qfSess,
              studentId: "QF_S1",
              strengths: gen1Json.proposal.strengths,
              improvements: gen1Json.proposal.improvements,
              actionPlan: gen1Json.proposal.actionPlan,
              finalText: gen1Json.proposal.formattedFullComment,
              status: "DRAFT",
              expectedRowVer: gen1Json.contextPin.expectedRowVer,
              contextPin: gen1Json.contextPin,
            }),
          })
        );
        const apply1Json = await apply1.json();
        assert.equal(apply1.status, 200, `Flow 1 (trim/NFC) apply expected 200, got ${apply1.status}: ${JSON.stringify(apply1Json)}`);
        assert.equal(apply1Json.applied, true);

        // Flow 2: Empty finalText in SQLite while UI synthesizes 3-bullet currentCommentText -> HTTP 200!
        sessionFeedbackRepo.upsert({
          classId: qfCls,
          sessionId: qfSess,
          studentId: "QF_S2",
          attendanceStatus: "PRESENT",
          quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
          teacherNote: "Làm bài ổn",
          strengths: "Con hiểu tốt Đićn tử.",
          improvements: "Con cần cẩn thận hơn.",
          actionPlan: "Ba mẹ nhắc con ôn bài.",
          finalText: "",
          status: "DRAFT",
          checkpointDataJson: "{}",
          versionMetaJson: JSON.stringify({ rowVer: 1, fields: {} }),
        });
        const synthesizedFrom3Bullets = [
          "- **Điểm mạnh của học viên:** Con hiểu tốt Đićn tử.",
          "",
          "- **Điểm cần cải thiện:** Con cần cẩn thận hơn.",
          "",
          "- **Lời khuyên:** Ba mẹ nhắc con ôn bài.",
        ].join("\n");
        const gen2 = await generateAiPOST(
          new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
              mode: "quick_fix",
              session: {
                classId: qfCls,
                classCode: qfCls,
                sessionId: qfSess,
                sessionNumber: 5,
                topic: "Checkpoint 1 - Python",
                isCheckpointSession: false,
              },
              student: {
                studentId: "QF_S2",
                fullName: "Trần Bảo Ngọc",
                isActive: true,
                attendanceStatus: "PRESENT",
                quickTags: ["✅ Tiếp thu tốt"],
                teacherNote: "Làm bài ổn",
                currentCommentText: synthesizedFrom3Bullets,
                expectedRowVer: 1,
                status: "DRAFT",
                reconciliationAlert: null,
              },
            }),
          })
        );
        const gen2Json = await gen2.json();
        assert.equal(gen2.status, 200, `Flow 2 generate-ai expected 200: ${JSON.stringify(gen2Json)}`);
        const apply2 = await saveDraftPOST(
          new Request("http://127.0.0.1:3000/api/session-comments/save-draft", {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
              applyAiProposal: true,
              classId: qfCls,
              sessionId: qfSess,
              studentId: "QF_S2",
              strengths: gen2Json.proposal.strengths,
              improvements: gen2Json.proposal.improvements,
              actionPlan: gen2Json.proposal.actionPlan,
              finalText: gen2Json.proposal.formattedFullComment,
              status: "DRAFT",
              expectedRowVer: gen2Json.contextPin.expectedRowVer,
              contextPin: gen2Json.contextPin,
            }),
          })
        );
        assert.equal(apply2.status, 200, `Flow 2 (empty SQLite finalText + 3-bullet synthesis) MUST return 200`);

        // Flow 3: Unpersisted UI checkpointData hydrated by list (persist: false) while SQLite checkpointDataJson is "{}" -> HTTP 200!
        const cpHeader3 =
          "📊 **Kết quả Checkpoint 1:** Lý thuyết **Chưa nhập** | Thực hành **Chưa nhập** | Điểm năng lực **4.56/5.0**";
        const flawed3 = `${cpHeader3}\n- **Điểm mạnh của học viên:** Con làm tốt bài Đićn tử.\n\n- **Điểm cần cải thiện:** Cần cẩn thận hơn.\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con.`;
        sessionFeedbackRepo.upsert({
          classId: qfCls,
          sessionId: qfSess,
          studentId: "QF_S3",
          attendanceStatus: "PRESENT",
          quickTagsJson: JSON.stringify(["🌟 Xuất sắc, tư duy logic tốt"]),
          teacherNote: "Ổn định",
          strengths: "Con làm tốt bài Đićn tử.",
          improvements: "Cần cẩn thận hơn.",
          actionPlan: "Ba mẹ đồng hành cùng con.",
          finalText: flawed3,
          status: "DRAFT",
          checkpointDataJson: "{}",
          versionMetaJson: JSON.stringify({ rowVer: 1, fields: {} }),
        });
        const list3Res = await listGET(
          new Request(
            `http://127.0.0.1:3000/api/session-comments/list?classId=${qfCls}&sessionId=${qfSess}`,
            { headers: { host: "127.0.0.1:3000" } }
          )
        );
        const list3Json = await list3Res.json();
        const hydratedCp3 = list3Json?.data?.checkpointByStudent?.["QF_S3"];
        assert.ok(hydratedCp3?.competencyScores, "Flow 3 setup: list must hydrate unpersisted checkpointByStudent");
        const gen3 = await generateAiPOST(
          new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
              mode: "quick_fix",
              session: {
                classId: qfCls,
                classCode: qfCls,
                sessionId: qfSess,
                sessionNumber: 5,
                topic: "Checkpoint 1 - Python",
                isCheckpointSession: true,
              },
              student: {
                studentId: "QF_S3",
                fullName: "Lê Quang Huy",
                isActive: true,
                attendanceStatus: "PRESENT",
                quickTags: ["🌟 Xuất sắc, tư duy logic tốt"],
                teacherNote: "Ổn định",
                currentCommentText: flawed3,
                checkpointData: hydratedCp3,
                expectedRowVer: 1,
                status: "DRAFT",
                reconciliationAlert: null,
              },
            }),
          })
        );
        const gen3Json = await gen3.json();
        assert.equal(gen3.status, 200, `Flow 3 generate-ai expected 200: ${JSON.stringify(gen3Json)}`);
        const apply3 = await saveDraftPOST(
          new Request("http://127.0.0.1:3000/api/session-comments/save-draft", {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
              applyAiProposal: true,
              classId: qfCls,
              sessionId: qfSess,
              studentId: "QF_S3",
              strengths: gen3Json.proposal.strengths,
              improvements: gen3Json.proposal.improvements,
              actionPlan: gen3Json.proposal.actionPlan,
              finalText: gen3Json.proposal.formattedFullComment,
              status: "DRAFT",
              expectedRowVer: gen3Json.contextPin.expectedRowVer,
              contextPin: gen3Json.contextPin,
            }),
          })
        );
        assert.equal(apply3.status, 200, "Flow 3 (unpersisted UI checkpointData vs SQLite '{}') MUST return 200");

        // Flow 4: LEGO class (VT-C4K-ROB4B01) WITHOUT explicit isLego: true -> 7-key hash parity & HTTP 200!
        const legoCls = "VT-C4K-ROB4B01";
        const legoSess = `${legoCls}_SESS_05`;
        classSessionRepo.upsert({
          classId: legoCls,
          className: legoCls,
          sessionId: legoSess,
          sessionNumber: 5,
          topic: "Checkpoint 1 LEGO",
          date: "05/12/2026",
        });
        studentRepo.upsert({
          studentId: "LEGO_S1",
          classId: legoCls,
          fullName: "Hoàng Minh Khôi",
          isActive: 1,
        });
        const legoCpNoFlag = {
          cpStage: 1 as const,
          isRobotics: true,
          theoryScore: null,
          practiceScore: null,
          competencyScores: {
            knowledgeInClass: 5,
            knowledgeSelfStudy: 1, // ignored for LEGO 7-key hash
            skillCommunication: 4,
            skillComputerUse: 4,
            skillProblemSolving: 5,
            skillCreativity: 4,
            skillComputational: 5,
            attitudeHomework: 1, // ignored for LEGO 7-key hash
            attitudeInClass: 5,
          },
          competencyAverage: 4.57,
        };
        const legoHeader = "📊 **Kết quả Checkpoint 1:** Điểm năng lực **4.57/5.0**";
        const legoFlawed = `${legoHeader}\n- **Điểm mạnh của học viên:** Con lắp ráp Đićn tử rất sáng tạo.\n\n- **Điểm cần cải thiện:** Cần chú ý giữ linh kiện.\n\n- **Lời khuyên:** Ba mẹ khen ngợi con.`;
        sessionFeedbackRepo.upsert({
          classId: legoCls,
          sessionId: legoSess,
          studentId: "LEGO_S1",
          attendanceStatus: "PRESENT",
          quickTagsJson: JSON.stringify(["🔧 Lắp ráp đúng mẫu"]),
          teacherNote: "Lắp nhanh",
          finalText: legoFlawed,
          status: "DRAFT",
          checkpointDataJson: JSON.stringify(legoCpNoFlag),
          versionMetaJson: JSON.stringify({ rowVer: 2, fields: {} }),
        });
        const directLegoProposal = await CommentGenerator.generateQuickFixProposal({
          classId: legoCls,
          classCode: legoCls,
          sessionId: legoSess,
          sessionNumber: 5,
          topic: "Checkpoint 1 LEGO",
          isCheckpointSession: true,
          student: {
            studentId: "LEGO_S1",
            fullName: "Hoàng Minh Khôi",
            isActive: true,
            attendanceStatus: "PRESENT",
            quickTags: ["🔧 Lắp ráp đúng mẫu"],
            teacherNote: "Lắp nhanh",
            currentCommentText: legoFlawed,
            checkpointData: legoCpNoFlag,
            expectedRowVer: 2,
            status: "DRAFT",
            reconciliationAlert: null,
          },
        });
        assert.equal(directLegoProposal.success, true);
        assert.equal(
          directLegoProposal.contextPin.expectedCheckpointCoreHash,
          sqliteMod.extractCheckpointCoreSnapshotHash(JSON.stringify(legoCpNoFlag), legoCls),
          "Flow 4: CommentGenerator LEGO hash without explicit isLego flag MUST match sqlite 7-key LEGO hash"
        );
        const gen4 = await generateAiPOST(
          new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
              mode: "quick_fix",
              session: {
                classId: legoCls,
                classCode: legoCls,
                sessionId: legoSess,
                sessionNumber: 5,
                topic: "Checkpoint 1 LEGO",
                isCheckpointSession: true,
              },
              student: {
                studentId: "LEGO_S1",
                fullName: "Hoàng Minh Khôi",
                isActive: true,
                attendanceStatus: "PRESENT",
                quickTags: ["🔧 Lắp ráp đúng mẫu"],
                teacherNote: "Lắp nhanh",
                currentCommentText: legoFlawed,
                checkpointData: legoCpNoFlag,
                expectedRowVer: 2,
                status: "DRAFT",
                reconciliationAlert: null,
              },
            }),
          })
        );
        const gen4Json = await gen4.json();
        assert.equal(gen4.status, 200);
        const apply4 = await saveDraftPOST(
          new Request("http://127.0.0.1:3000/api/session-comments/save-draft", {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
              applyAiProposal: true,
              classId: legoCls,
              sessionId: legoSess,
              studentId: "LEGO_S1",
              strengths: gen4Json.proposal.strengths,
              improvements: gen4Json.proposal.improvements,
              actionPlan: gen4Json.proposal.actionPlan,
              finalText: gen4Json.proposal.formattedFullComment,
              status: "DRAFT",
              expectedRowVer: gen4Json.contextPin.expectedRowVer,
              contextPin: gen4Json.contextPin,
            }),
          })
        );
        assert.equal(apply4.status, 200, "Flow 4 (LEGO without explicit isLego flag) MUST return 200");

        // Flow 5: In-memory CP header refresh on load (page.tsx:1545-1564: SQLite has 3.5/5.0, CP data has 4.0/5.0) -> UI Quick-Fix + Apply returns HTTP 200!
        const oldHeader35 =
          "📊 **Kết quả Checkpoint 1:** Lý thuyết **3.5/5.0** | Thực hành **4.5/5.0** | Điểm năng lực **4.11/5.0**";
        const newHeader40 =
          "📊 **Kết quả Checkpoint 1:** Lý thuyết **4.0/5.0** | Thực hành **4.5/5.0** | Điểm năng lực **4.11/5.0**";
        const cp40 = {
          cpStage: 1 as const,
          isRobotics: false,
          theoryScore: 4.0,
          practiceScore: 4.5,
          competencyScores: {
            knowledgeInClass: 4,
            knowledgeSelfStudy: 4,
            skillCommunication: 4,
            skillComputerUse: 4,
            skillProblemSolving: 4,
            skillCreativity: 5,
            skillComputational: 4,
            attitudeHomework: 4,
            attitudeInClass: 4,
          },
          competencyAverage: 4.11,
          userEditedCompetency: true,
          source: "MANUAL_UI" as const,
        };
        sessionFeedbackRepo.upsert({
          classId: qfCls,
          sessionId: qfSess,
          studentId: "QF_S5",
          attendanceStatus: "PRESENT",
          quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
          teacherNote: "Tiến bộ ",
          strengths: "Con hiểu Đićn tử tốt.",
          improvements: "Con cần đọc kỹ đề.",
          actionPlan: "Ba mẹ hỗ trợ con ôn tập.",
          finalText: `${oldHeader35}\n- **Điểm mạnh của học viên:** Con hiểu Đićn tử tốt.\n\n- **Điểm cần cải thiện:** Con cần đọc kỹ đề.\n\n- **Lời khuyên:** Ba mẹ hỗ trợ con ôn tập.`,
          status: "DRAFT",
          checkpointDataJson: JSON.stringify(cp40),
          versionMetaJson: JSON.stringify({ rowVer: 3, fields: {} }),
        });

        const { ctx: qfCtx, flush: qfFlush } = createSessionCommentsHarness({
          fetchImpl: async (url: string, init?: any) => {
            const full = url.startsWith("http") ? url : `http://127.0.0.1:3000${url}`;
            if (full.includes("/api/session-comments/list")) {
              return listGET(new Request(full, { headers: { host: "127.0.0.1:3000" } }));
            }
            if (full.includes("/api/session-comments/generate-ai")) {
              return generateAiPOST(
                new Request(full, {
                  method: "POST",
                  headers: { ...localHeaders, ...(init?.headers || {}) },
                  body: init?.body,
                })
              );
            }
            if (full.includes("/api/session-comments/save-draft")) {
              return saveDraftPOST(
                new Request(full, {
                  method: "POST",
                  headers: { ...localHeaders, ...(init?.headers || {}) },
                  body: init?.body,
                })
              );
            }
            return Response.json({ success: true, data: {} });
          },
        });
        await qfFlush();
        qfCtx.api.setClassCode(qfCls);
        qfCtx.api.setClassId(qfCls);
        qfCtx.api.setSelectedSessionId(qfSess);
        await qfFlush();

        const loadedS5 = qfCtx.api.students.find((s: any) => s.studentId === "QF_S5");
        assert.ok(
          loadedS5?.finalText?.startsWith(newHeader40),
          "Flow 5 setup: page.tsx must refresh CP header in-memory to 4.0/5.0 on load"
        );
        const reqOk5 = await qfCtx.api.handleRequestAiQuickFix("QF_S5");
        await qfFlush();
        assert.equal(reqOk5, true, "Flow 5: handleRequestAiQuickFix must succeed");
        const applyOk5 = await qfCtx.api.handleApplyQuickFixProposal("QF_S5");
        await qfFlush();
        assert.equal(
          applyOk5,
          true,
          "Flow 5: handleApplyQuickFixProposal after in-memory CP header refresh MUST succeed (HTTP 200)"
        );
        const savedS5 = sessionFeedbackRepo.findOne(qfCls, qfSess, "QF_S5")!;
        assert.ok(
          String(savedS5.finalText || "").startsWith(newHeader40),
          "Flow 5: persisted finalText must carry refreshed 4.0/5.0 header"
        );

        // Negative 409 Guards (ZERO weakening of Q06/Q27/Q28!)
        // (a) Stale expectedRowVer on generate-ai -> HTTP 409 with 0 Gemini calls!
        const geminiBeforeStale = geminiCallCount;
        const staleGenRes = await generateAiPOST(
          new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
              mode: "quick_fix",
              session: {
                classId: qfCls,
                classCode: qfCls,
                sessionId: qfSess,
                sessionNumber: 5,
                topic: "Checkpoint 1 - Python",
                isCheckpointSession: true,
              },
              student: {
                studentId: "QF_S5",
                fullName: "Phạm Khánh An",
                isActive: true,
                attendanceStatus: "PRESENT",
                currentCommentText: savedS5.finalText,
                expectedRowVer: 1, // stale (DB is now rowVer 4)
                status: "DRAFT",
              },
            }),
          })
        );
        assert.equal(staleGenRes.status, 409, "Stale expectedRowVer on generate-ai MUST return HTTP 409");
        assert.equal(geminiCallCount, geminiBeforeStale, "Stale generate-ai MUST NOT call Gemini");

        // (b) Concurrent Tab B edit between generate-ai and save-draft(applyAiProposal: true) -> HTTP 409!
        // Sync QF_S1 SQLite draft back to `flawed1` before requesting a fresh quick-fix (v3.9.44 UI-4 draft-content guard)
        getDb()
          .prepare(
            `UPDATE session_feedbacks SET finalText = ? WHERE classId = ? AND sessionId = ? AND studentId = ?`
          )
          .run(flawed1, qfCls, qfSess, "QF_S1");
        const currentMetaS1 = JSON.parse(
          sessionFeedbackRepo.findOne(qfCls, qfSess, "QF_S1")?.versionMetaJson || "{}"
        );
        const genBeforeTabB = await generateAiPOST(
          new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
              mode: "quick_fix",
              session: {
                classId: qfCls,
                classCode: qfCls,
                sessionId: qfSess,
                sessionNumber: 5,
                topic: "Checkpoint 1 - Python",
                isCheckpointSession: false,
              },
              student: {
                studentId: "QF_S1",
                fullName: "Nguyễn Gia Bảo",
                isActive: true,
                attendanceStatus: "PRESENT",
                currentCommentText: flawed1,
                expectedRowVer: currentMetaS1.rowVer,
                status: "DRAFT",
                reconciliationAlert: null,
              },
            }),
          })
        );
        const genBeforeTabBJson = await genBeforeTabB.json();
        assert.equal(genBeforeTabB.status, 200);
        // Tab B edits teacherNote in SQLite
        const tabBSave = await saveDraftPOST(
          new Request("http://127.0.0.1:3000/api/session-comments/save-draft", {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
              classId: qfCls,
              sessionId: qfSess,
              studentId: "QF_S1",
              teacherNote: "Tab B vừa cập nhật ghi chú mới",
            }),
          })
        );
        assert.equal(tabBSave.status, 200);
        const applyAfterTabB = await saveDraftPOST(
          new Request("http://127.0.0.1:3000/api/session-comments/save-draft", {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
              applyAiProposal: true,
              classId: qfCls,
              sessionId: qfSess,
              studentId: "QF_S1",
              strengths: genBeforeTabBJson.proposal.strengths,
              improvements: genBeforeTabBJson.proposal.improvements,
              actionPlan: genBeforeTabBJson.proposal.actionPlan,
              finalText: genBeforeTabBJson.proposal.formattedFullComment,
              status: "DRAFT",
              expectedRowVer: genBeforeTabBJson.contextPin.expectedRowVer,
              contextPin: genBeforeTabBJson.contextPin,
            }),
          })
        );
        assert.equal(
          applyAfterTabB.status,
          409,
          "Concurrent Tab B edit between generate-ai and apply MUST return HTTP 409"
        );

        // (c) Background L15 reconciliationAlert drift between generate-ai and apply -> HTTP 409!
        // Sync QF_S2 SQLite draft back to `flawed1` before requesting a fresh quick-fix (v3.9.44 UI-4 draft-content guard)
        getDb()
          .prepare(
            `UPDATE session_feedbacks SET finalText = ? WHERE classId = ? AND sessionId = ? AND studentId = ?`
          )
          .run(flawed1, qfCls, qfSess, "QF_S2");
        const metaBeforeL15 = JSON.parse(
          sessionFeedbackRepo.findOne(qfCls, qfSess, "QF_S2")?.versionMetaJson || "{}"
        );
        const genBeforeL15 = await generateAiPOST(
          new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
              mode: "quick_fix",
              session: {
                classId: qfCls,
                classCode: qfCls,
                sessionId: qfSess,
                sessionNumber: 5,
                topic: "Checkpoint 1 - Python",
                isCheckpointSession: false,
              },
              student: {
                studentId: "QF_S2",
                fullName: "Trần Bảo Ngọc",
                isActive: true,
                attendanceStatus: "PRESENT",
                currentCommentText: flawed1,
                expectedRowVer: metaBeforeL15.rowVer,
                status: "DRAFT",
                reconciliationAlert: null,
              },
            }),
          })
        );
        const genBeforeL15Json = await genBeforeL15.json();
        assert.equal(genBeforeL15.status, 200);
        getDb()
          .prepare(
            `UPDATE session_feedbacks SET reconciliationAlert = ? WHERE classId = ? AND sessionId = ? AND studentId = ?`
          )
          .run("Nhận xét trên LMS đã thay đổi bởi quản lý.", qfCls, qfSess, "QF_S2");
        const applyAfterL15 = await saveDraftPOST(
          new Request("http://127.0.0.1:3000/api/session-comments/save-draft", {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
              applyAiProposal: true,
              classId: qfCls,
              sessionId: qfSess,
              studentId: "QF_S2",
              strengths: genBeforeL15Json.proposal.strengths,
              improvements: genBeforeL15Json.proposal.improvements,
              actionPlan: genBeforeL15Json.proposal.actionPlan,
              finalText: genBeforeL15Json.proposal.formattedFullComment,
              status: "DRAFT",
              expectedRowVer: genBeforeL15Json.contextPin.expectedRowVer,
              contextPin: genBeforeL15Json.contextPin,
            }),
          })
        );
        assert.equal(
          applyAfterL15.status,
          409,
          "Background L15 reconciliationAlert drift between generate-ai and apply MUST return HTTP 409"
        );
      } finally {
        globalThis.fetch = origGlobalFetch;
      }
    }
    console.log("  -> PASS SUITE 6.");

    console.log("\n✅ TẤT CẢ 6 SUITE WAVE 2 UI + LIST API INTEGRATION (v3.9.42) ĐỀU PASS 100%!");
  } finally {
    (CommentGenerator as any).generateQuickFixProposal = origQuickFixFn;
    closeDb();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
    for (const item of baselineHashes) {
      assert.equal(
        sha256File(item.abs),
        item.sha,
        `SHA-256 protected file was unexpectedly modified: ${item.abs}`
      );
    }
  }
}

main().catch((err) => {
  console.error("❌ TEST WAVE 2 UI INTEGRATION THẤT BẠI:", err);
  process.exit(1);
});
