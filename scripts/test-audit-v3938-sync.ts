/**
 * MINDX AUTOMATION BOT - AUDIT v3.9.38 REGRESSION SUITE FOR CLASS SYNC & IDENTITY (K02, K03, K04, K05)
 * 100% isolated in `os.tmpdir()` (zero mutations to live `data/mindx_bot.db` or repo files):
 * - K05 (`studentRepo.upsert` + `ClassSyncer` `lms/corrected`):
 *     Allow updating `fullName` on bound `STU_*` rows ONLY when `existingLmsId` and `derivedLmsId` are
 *     both non-empty and strictly identical; keep strict throw for unbound legacy `STU_*`, empty incoming
 *     `lmsStudentId`, mismatched `lmsStudentId`, or blank name.
 * - K04 (`buildStudentsFromGetClassById` + `persistSyncedClassData` `lms/duplicate-id`):
 *     Reject duplicate non-empty `crmId` entries (and batch `lmsStudentId` collisions) BEFORE opening any
 *     SQLite transaction so 2 active profiles with the same LMS ID are never created.
 * - K02 (`syncLmsSlotCompletionToSqlite` — `same`, `different`, `replaced`, `normal-sync`, `absent`,
 *     `forward`, `reverse`, `s14`, `twins`, `old-inactive`, duplicate-slot-att, empty-crmId fallback):
 *     Match attendance strictly via unique bound `lmsStudentId` or non-conflicting exact `studentId` when
 *     `crmId` is present; NEVER fall back to `bySlug` on non-empty `crmId`; order-independent across
 *     forward/reverse; protect Session 14 evaluations and active classmates.
 * - K03 (`scrapeStudents` + `persistSyncedClassData` — real Chromium E2E: `dom-id`, `dom-switch`,
 *     `dom-no-id`, `dom-replace`, pure DOM fallback without GQL, and duplicate DOM IDs):
 *     Share immutable LMS identity resolver across API & DOM fallback so explicit matching IDs reuse
 *     existing `STU_*` rows, differing IDs split cleanly, and ID-less DOM rows reconcile against GQL
 *     roster or fail-safe without corrupting bound `lmsStudentId`.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3938-sync-test-"));
const tempConfigDir = path.join(tempRoot, "config");
fs.mkdirSync(tempConfigDir, { recursive: true });

process.env.MINDX_DB_PATH = path.join(tempRoot, "mindx_v3938_sync.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";

const STU1_ID = "6b3938000000000000000101";
const STU2_ID = "6b3938000000000000000102";
const STU3_ID = "6b3938000000000000000103";
const SLOT1_ID = "6b3938000000000000000001";
const SLOT14_ID = "6b3938000000000000000014";
const BASE_NAME = "Nguyễn Minh Khôi";
const CORRECTED_NAME = "Nguyễn Minh Khoa";

async function main() {
  const { getDb, studentRepo, sessionFeedbackRepo, session14EvalRepo } = await import(
    "../src/lib/db/sqlite"
  );
  const { ClassSyncer } = await import("../src/lib/playwright/sync-class");
  const { chromium } = await import("playwright");

  const db = getDb();

  const makeRosterRow = (id: string, fullName = BASE_NAME, activeInClass = true) => ({
    activeInClass,
    student: { id, fullName },
  });

  const makeSlot = (opts: {
    sessionNumber?: number;
    attendances: Array<{
      _id?: string;
      id: string;
      fullName?: string;
      status?: string;
      comment?: string;
    }>;
  }) => {
    const sessNum = opts.sessionNumber ?? 1;
    return {
      index: sessNum - 1,
      _id: sessNum === 14 ? SLOT14_ID : SLOT1_ID,
      studentAttendance: opts.attendances.map((a, idx) => ({
        _id: a._id || `att-${idx + 1}`,
        student: { id: a.id, fullName: a.fullName ?? BASE_NAME },
        status: a.status ?? "ATTENDED",
        comment: a.comment ?? "",
        commentByAreas: a.comment
          ? [{ type: "CONTENT", commentAreaId: "area-1", content: a.comment }]
          : [],
      })),
    };
  };

  const runSync = (opts: {
    classId: string;
    sessionNumber?: number;
    roster: any[];
    slots: any[];
    overrideStudents?: any[];
    preferLmsVerified?: boolean;
  }) => {
    const sessNum = opts.sessionNumber ?? 1;
    const sessionId = `${opts.classId}_SESS_${String(sessNum).padStart(2, "0")}`;
    const raw = { students: opts.roster, slots: opts.slots };
    const students =
      opts.overrideStudents || ClassSyncer.buildStudentsFromGetClassById(raw, opts.classId);
    (ClassSyncer as any).persistSyncedClassData({
      jobId: "test_v3938_sync",
      classId: opts.classId,
      classCode: opts.classId,
      sessions: [
        {
          sessionId,
          sessionNumber: sessNum,
          classId: opts.classId,
          className: opts.classId,
          topic: `Buổi ${sessNum}`,
        },
      ],
      students,
      latestActiveSessionId: sessionId,
      classByIdGqlData: raw,
      shouldSyncCompletion: true,
      preferLmsVerified: opts.preferLmsVerified ?? true,
    });
    return students;
  };

  const getFeedbacks = (classId: string) =>
    db
      .prepare(
        "SELECT studentId, status, attendanceStatus, finalText FROM session_feedbacks WHERE classId = ?"
      )
      .all(classId) as Array<{
      studentId: string;
      status: string;
      attendanceStatus: string;
      finalText: string;
    }>;

  const getS14Evals = (classId: string) =>
    db
      .prepare(
        "SELECT studentId, status, learnedFromMindx FROM spck_session14_evaluations WHERE classId = ?"
      )
      .all(classId) as Array<{
      studentId: string;
      status: string;
      learnedFromMindx: string;
    }>;

  try {
    // =========================================================================
    // 1. K05: Name correction allowed for same immutable lmsStudentId, blocked otherwise
    // =========================================================================
    console.log("1. [K05] Kiểm tra sửa họ tên khi giữ nguyên mã LMS bất biến & giữ khóa chặt với STU_* chưa gắn mã...");
    {
      const cls = "VT-C4K-V3938-K05";
      runSync({ classId: cls, roster: [makeRosterRow(STU1_ID, BASE_NAME)], slots: [] });
      const before = studentRepo.findByClass(cls, false);
      assert.equal(before.length, 1);
      assert.match(before[0].studentId, /^STU_/);
      assert.equal(before[0].lmsStudentId, STU1_ID);

      // K05a: Same LMS ID -> typo correction Khôi -> Khoa MUST succeed on the SAME STU_* record
      runSync({
        classId: cls,
        roster: [makeRosterRow(STU1_ID, CORRECTED_NAME)],
        slots: [
          makeSlot({
            attendances: [{ id: STU1_ID, fullName: CORRECTED_NAME, comment: "<p>OLD101 tốt</p>" }],
          }),
        ],
      });
      const after = studentRepo.findByClass(cls, false);
      assert.equal(after.length, 1, "K05a: Must keep single STU_* row after name correction");
      assert.equal(after[0].studentId, before[0].studentId);
      assert.equal(after[0].fullName, CORRECTED_NAME);
      assert.equal(after[0].lmsStudentId, STU1_ID);
      assert.equal(after[0].isActive, 1);
      const fbs = getFeedbacks(cls);
      assert.equal(fbs.length, 1);
      assert.equal(fbs[0].studentId, before[0].studentId);
      assert.equal(fbs[0].status, "VERIFIED");
      assert.match(fbs[0].finalText, /OLD101/);

      // K05b: New student with old name (Nguyễn Minh Khôi, ID 102) coexists without colliding with renamed 101
      runSync({
        classId: cls,
        roster: [
          makeRosterRow(STU1_ID, CORRECTED_NAME),
          makeRosterRow(STU2_ID, BASE_NAME),
        ],
        slots: [],
      });
      const afterTwo = studentRepo.findByClass(cls, true);
      assert.equal(afterTwo.length, 2);
      const r101 = afterTwo.find((s) => s.lmsStudentId === STU1_ID);
      const r102 = afterTwo.find((s) => s.lmsStudentId === STU2_ID);
      assert.equal(r101?.studentId, before[0].studentId);
      assert.equal(r101?.fullName, CORRECTED_NAME);
      assert.equal(r102?.studentId, STU2_ID);
      assert.equal(r102?.fullName, BASE_NAME);

      // K05c: Bound STU_* with EMPTY incoming lmsStudentId MUST still reject fullName change
      assert.throws(
        () =>
          studentRepo.upsert({
            classId: cls,
            studentId: before[0].studentId,
            fullName: "Trần Khác Tên",
            isActive: 1,
            lmsStudentId: "",
          }),
        /Chặn gán lại mã định danh tạm thời/,
        "K05c: Empty incoming lmsStudentId must NOT allow renaming STU_* row"
      );

      // K05d: Bound STU_* with mismatched incoming lmsStudentId MUST throw
      assert.throws(
        () =>
          studentRepo.upsert({
            classId: cls,
            studentId: before[0].studentId,
            fullName: "Trần Khác Tên",
            isActive: 1,
            lmsStudentId: STU3_ID,
          }),
        /Chặn gán lại mã LMS/,
        "K05d: Mismatched lmsStudentId must throw"
      );

      // K05e: Bound STU_* with blank fullName MUST throw even with same lmsStudentId
      assert.throws(
        () =>
          studentRepo.upsert({
            classId: cls,
            studentId: before[0].studentId,
            fullName: "   ",
            isActive: 1,
            lmsStudentId: STU1_ID,
          }),
        /Chặn gán lại mã định danh tạm thời/,
        "K05e: Blank fullName must NOT be allowed even with same lmsStudentId"
      );

      // K05f: Unbound legacy STU_* row (lmsStudentId === "") MUST still block renaming even if incoming lmsStudentId is set
      const legacyCls = "VT-C4K-V3938-K05-LEGACY";
      const legacySid = `STU_${legacyCls}_NGUYEN_MINH_KHOI`;
      studentRepo.upsert({
        classId: legacyCls,
        studentId: legacySid,
        fullName: BASE_NAME,
        isActive: 1,
        lmsStudentId: "",
      });
      assert.throws(
        () =>
          studentRepo.upsert({
            classId: legacyCls,
            studentId: legacySid,
            fullName: CORRECTED_NAME,
            isActive: 1,
            lmsStudentId: STU1_ID,
          }),
        /Chặn gán lại mã định danh tạm thời/,
        "K05f: Unbound legacy STU_* must NOT allow renaming by supplying an incoming lmsStudentId"
      );
      assert.throws(
        () =>
          studentRepo.upsert({
            classId: legacyCls,
            studentId: legacySid,
            fullName: CORRECTED_NAME,
            isActive: 1,
            lmsStudentId: "",
          }),
        /Chặn gán lại mã định danh tạm thời/,
        "K05f: Unbound legacy STU_* must NOT allow renaming with empty lmsStudentId"
      );
    }
    console.log("  -> PASS K05.");

    // =========================================================================
    // 2. K04: Duplicate LMS student ID rejected before transaction
    // =========================================================================
    console.log("2. [K04] Kiểm tra chặn trùng mã LMS trước giao dịch (duplicate-id & batch collision)...");
    {
      // K04a: Fresh class with duplicate ID 101 across two names
      const clsFresh = "VT-C4K-V3938-K04-FRESH";
      assert.throws(
        () =>
          runSync({
            classId: clsFresh,
            roster: [makeRosterRow(STU1_ID, BASE_NAME), makeRosterRow(STU1_ID, CORRECTED_NAME)],
            slots: [makeSlot({ attendances: [{ id: STU1_ID, comment: "<p>OLD101</p>" }] })],
          }),
        /Identity Guard.*trùng/i,
        "K04a: Duplicate crmId must fail closed before persistence"
      );
      assert.equal(studentRepo.findByClass(clsFresh, false).length, 0);
      assert.equal(getFeedbacks(clsFresh).length, 0);

      // K04b: Existing class with 1 active student receiving duplicate ID 101 -> existing row preserved, 0 OLD101 written
      const clsExisting = "VT-C4K-V3938-K04-EXIST";
      runSync({ classId: clsExisting, roster: [makeRosterRow(STU1_ID, BASE_NAME)], slots: [] });
      assert.throws(
        () =>
          runSync({
            classId: clsExisting,
            roster: [makeRosterRow(STU1_ID, BASE_NAME), makeRosterRow(STU1_ID, CORRECTED_NAME)],
            slots: [makeSlot({ attendances: [{ id: STU1_ID, comment: "<p>OLD101</p>" }] })],
          }),
        /Identity Guard.*trùng/i
      );
      const activeAfter = studentRepo.findByClass(clsExisting, true);
      assert.equal(activeAfter.length, 1);
      assert.equal(getFeedbacks(clsExisting).length, 0);

      // K04c: Duplicate ID with conflicting activeInClass
      const clsConflict = "VT-C4K-V3938-K04-ACTIVE";
      assert.throws(
        () =>
          ClassSyncer.buildStudentsFromGetClassById(
            {
              students: [
                makeRosterRow(STU1_ID, BASE_NAME, true),
                makeRosterRow(STU1_ID, BASE_NAME, false),
              ],
            },
            clsConflict
          ),
        /Identity Guard.*trùng/i
      );

      // K04d: Direct persistSyncedClassData with duplicate lmsStudentId across 2 local studentIds
      const clsBatch = "VT-C4K-V3938-K04-BATCH";
      assert.throws(
        () =>
          runSync({
            classId: clsBatch,
            roster: [],
            slots: [makeSlot({ attendances: [{ id: STU1_ID, comment: "<p>OLD101</p>" }] })],
            overrideStudents: [
              {
                studentId: `STU_${clsBatch}_A`,
                classId: clsBatch,
                fullName: BASE_NAME,
                isActive: 1,
                lmsStudentId: STU1_ID,
              },
              {
                studentId: `STU_${clsBatch}_B`,
                classId: clsBatch,
                fullName: CORRECTED_NAME,
                isActive: 1,
                lmsStudentId: STU1_ID,
              },
            ],
          }),
        /Identity Guard.*trùng/i
      );
      assert.equal(studentRepo.findByClass(clsBatch, false).length, 0);
      assert.equal(getFeedbacks(clsBatch).length, 0);
    }
    console.log("  -> PASS K04.");

    // =========================================================================
    // 3. K02: Attendance & feedback sync strictly by bound lmsStudentId (never slug fallback on non-empty crmId)
    // =========================================================================
    console.log("3. [K02] Kiểm tra đồng bộ nhận xét/điểm danh/Buổi 14 theo mã LMS duy nhất (đủ 11 biến thể)...");
    {
      // K02-same
      const cSame = "VT-C4K-V3938-SAME";
      runSync({
        classId: cSame,
        roster: [makeRosterRow(STU1_ID)],
        slots: [makeSlot({ attendances: [{ id: STU1_ID, comment: "<p>OLD101 ok</p>" }] })],
      });
      const sameFb = getFeedbacks(cSame);
      assert.equal(sameFb.length, 1);
      assert.equal(sameFb[0].status, "VERIFIED");
      assert.match(sameFb[0].finalText, /OLD101/);

      // K02-different (active 102, attendance has 101)
      const cDiff = "VT-C4K-V3938-DIFF";
      runSync({
        classId: cDiff,
        roster: [makeRosterRow(STU2_ID)],
        slots: [makeSlot({ attendances: [{ id: STU1_ID, comment: "<p>OLD101 leak</p>" }] })],
      });
      assert.equal(getFeedbacks(cDiff).length, 0, "K02-different: Must skip unknown 101 without writing to 102");

      // K02-replaced & K02-normal-sync (preferLmsVerified = true & false)
      for (const prefer of [true, false]) {
        const cRep = prefer ? "VT-C4K-V3938-REP" : "VT-C4K-V3938-NORM";
        runSync({ classId: cRep, roster: [makeRosterRow(STU1_ID)], slots: [], preferLmsVerified: prefer });
        runSync({
          classId: cRep,
          roster: [makeRosterRow(STU2_ID)],
          slots: [makeSlot({ attendances: [{ id: STU1_ID, comment: "<p>OLD101 leak</p>" }] })],
          preferLmsVerified: prefer,
        });
        const active = studentRepo.findByClass(cRep, true);
        assert.equal(active.length, 1);
        assert.equal(active[0].studentId, STU2_ID);
        assert.equal(getFeedbacks(cRep).length, 0, `K02-${prefer ? "replaced" : "normal-sync"}: 0 feedback leak`);
      }

      // K02-absent
      const cAbs = "VT-C4K-V3938-ABS";
      runSync({ classId: cAbs, roster: [makeRosterRow(STU1_ID)], slots: [] });
      runSync({
        classId: cAbs,
        roster: [makeRosterRow(STU2_ID)],
        slots: [makeSlot({ attendances: [{ id: STU1_ID, status: "ABSENT", comment: "" }] })],
      });
      assert.equal(getFeedbacks(cAbs).length, 0, "K02-absent: Must NOT mark 102 ABSENT from 101 attendance");

      // K02-forward & K02-reverse (order independence!)
      for (const order of ["forward", "reverse"] as const) {
        const cOrd = `VT-C4K-V3938-${order.toUpperCase()}`;
        runSync({ classId: cOrd, roster: [makeRosterRow(STU1_ID)], slots: [] });
        const att101 = { _id: "att-1", id: STU1_ID, comment: "<p>OLD101 stale</p>" };
        const att102 = { _id: "att-2", id: STU2_ID, comment: "<p>NEW102 valid</p>" };
        runSync({
          classId: cOrd,
          roster: [makeRosterRow(STU2_ID)],
          slots: [makeSlot({ attendances: order === "forward" ? [att101, att102] : [att102, att101] })],
        });
        const fbs = getFeedbacks(cOrd);
        assert.equal(fbs.length, 1, `K02-${order}: Exactly 1 feedback row for 102`);
        assert.equal(fbs[0].studentId, STU2_ID);
        assert.equal(fbs[0].status, "VERIFIED");
        assert.match(fbs[0].finalText, /NEW102/);
        assert.doesNotMatch(fbs[0].finalText, /OLD101/);
      }

      // K02-s14 (Session 14 evaluation table protection)
      const cS14 = "VT-C4K-V3938-S14";
      runSync({ classId: cS14, sessionNumber: 14, roster: [makeRosterRow(STU1_ID)], slots: [] });
      runSync({
        classId: cS14,
        sessionNumber: 14,
        roster: [makeRosterRow(STU2_ID)],
        slots: [
          makeSlot({
            sessionNumber: 14,
            attendances: [{ id: STU1_ID, comment: "<p>OLD101 s14 leak</p>" }],
          }),
        ],
      });
      assert.equal(getFeedbacks(cS14).length, 0, "K02-s14: Must NOT leak OLD101 to session_feedbacks");
      assert.equal(getS14Evals(cS14).length, 0, "K02-s14: Must NOT leak OLD101 to spck_session14_evaluations");
      assert.equal(session14EvalRepo.findOne(cS14, STU2_ID), undefined);

      // K02-twins (101 bound as STU_* + 102 as 102 both active with identical name)
      const cTwins = "VT-C4K-V3938-TWINS";
      runSync({ classId: cTwins, roster: [makeRosterRow(STU1_ID)], slots: [] });
      runSync({
        classId: cTwins,
        roster: [makeRosterRow(STU1_ID), makeRosterRow(STU2_ID)],
        slots: [makeSlot({ attendances: [{ id: STU1_ID, comment: "<p>OLD101 for twin 1</p>" }] })],
      });
      const twinActive = studentRepo.findByClass(cTwins, true);
      assert.equal(twinActive.length, 2);
      const twin1 = twinActive.find((s) => s.lmsStudentId === STU1_ID)!;
      assert.match(twin1.studentId, /^STU_/);
      const twin1Fb = sessionFeedbackRepo.findOne(cTwins, `${cTwins}_SESS_01`, twin1.studentId);
      const twin2Fb = sessionFeedbackRepo.findOne(cTwins, `${cTwins}_SESS_01`, STU2_ID);
      assert.equal(twin1Fb?.status, "VERIFIED");
      assert.match(twin1Fb?.finalText || "", /OLD101/);
      assert.notEqual(twin2Fb?.status, "VERIFIED");
      assert.doesNotMatch(twin2Fb?.finalText || "", /OLD101/);

      // K02-old-inactive (101 activeInClass=false, 102 activeInClass=true)
      const cOldInact = "VT-C4K-V3938-OLDINACT";
      runSync({ classId: cOldInact, roster: [makeRosterRow(STU1_ID)], slots: [] });
      runSync({
        classId: cOldInact,
        roster: [makeRosterRow(STU1_ID, BASE_NAME, false), makeRosterRow(STU2_ID, BASE_NAME, true)],
        slots: [makeSlot({ attendances: [{ id: STU1_ID, comment: "<p>OLD101 historical</p>" }] })],
      });
      const oldInact102Fb = sessionFeedbackRepo.findOne(cOldInact, `${cOldInact}_SESS_01`, STU2_ID);
      assert.equal(
        oldInact102Fb,
        undefined,
        "K02-old-inactive: Active 102 must NOT receive OLD101 nor spurious ABSENT from inactive 101"
      );

      // K02-duplicate-slot-att (two conflicting attendance rows for the SAME crmId in one slot -> skip regardless of order)
      for (const order of ["ab", "ba"] as const) {
        const cDupAtt = `VT-C4K-V3938-DUPATT-${order.toUpperCase()}`;
        runSync({ classId: cDupAtt, roster: [makeRosterRow(STU1_ID)], slots: [] });
        const attA = { _id: "att-a", id: STU1_ID, comment: "<p>COMMENT_A</p>" };
        const attB = { _id: "att-b", id: STU1_ID, comment: "<p>COMMENT_B</p>" };
        runSync({
          classId: cDupAtt,
          roster: [makeRosterRow(STU1_ID)],
          slots: [makeSlot({ attendances: order === "ab" ? [attA, attB] : [attB, attA] })],
        });
        assert.equal(
          getFeedbacks(cDupAtt).length,
          0,
          `K02-duplicate-slot-att (${order}): Must skip ambiguous duplicate crmId within same slot`
        );
      }

      // K02-empty-crmId fallback: allowed only when unique across whole class, blocked when inactive same-name exists
      const cEmptyOk = "VT-C4K-V3938-EMPTYOK";
      studentRepo.upsert({
        classId: cEmptyOk,
        studentId: `STU_${cEmptyOk}_TRAN_GIA_BAO`,
        fullName: "Trần Gia Bảo",
        isActive: 1,
        lmsStudentId: "",
      });
      ClassSyncer.syncLmsSlotCompletionToSqlite({
        db,
        classId: cEmptyOk,
        students: studentRepo.findByClass(cEmptyOk, true),
        slots: [
          makeSlot({
            attendances: [{ id: "", fullName: "Trần Gia Bảo", comment: "<p>EMPTY_ID_OK</p>" }],
          }),
        ],
        preferLmsVerified: true,
      });
      assert.equal(getFeedbacks(cEmptyOk).length, 1);

      const cEmptyAmbig = "VT-C4K-V3938-EMPTYAMB";
      runSync({ classId: cEmptyAmbig, roster: [makeRosterRow(STU1_ID)], slots: [] });
      runSync({ classId: cEmptyAmbig, roster: [makeRosterRow(STU2_ID)], slots: [] });
      ClassSyncer.syncLmsSlotCompletionToSqlite({
        db,
        classId: cEmptyAmbig,
        students: studentRepo.findByClass(cEmptyAmbig, true),
        slots: [
          makeSlot({
            attendances: [{ id: "", fullName: BASE_NAME, comment: "<p>AMBIGUOUS_EMPTY</p>" }],
          }),
        ],
        preferLmsVerified: true,
      });
      assert.equal(
        getFeedbacks(cEmptyAmbig).length,
        0,
        "K02-empty-crmId: Must block slug fallback when an inactive same-name row exists in class"
      );
    }
    console.log("  -> PASS K02.");

    // =========================================================================
    // 4. K03: Real Chromium E2E for `scrapeStudents` + `persistSyncedClassData`
    // =========================================================================
    console.log("4. [K03] Kiểm tra Chromium thật: dom-id, dom-switch, dom-no-id, dom-replace, pure fallback & dup DOM ID...");
    const browser = await chromium.launch({ headless: true });
    try {
      const scrapeHtml = async (classId: string, tbodyHtml: string) => {
        const page = await browser.newPage({ serviceWorkers: "block" });
        try {
          await page.route("**/*", (route) => route.abort());
          await page.setContent(`<table><tbody>${tbodyHtml}</tbody></table>`);
          return await (ClassSyncer as any).scrapeStudents(page, classId);
        } finally {
          await page.close();
        }
      };

      // K03a: dom-id -> reuses existing STU_* bound to 101 (single local row, no duplicate split!)
      {
        const cls = "VT-C4K-V3938-DOMID";
        runSync({ classId: cls, roster: [makeRosterRow(STU1_ID)], slots: [] });
        const dom = await scrapeHtml(cls, `<tr data-student-id="${STU1_ID}"><td>${BASE_NAME}</td></tr>`);
        assert.equal(dom.length, 1);
        assert.match(dom[0].studentId, /^STU_/, "dom-id must reuse existing STU_* row");
        assert.equal(dom[0].lmsStudentId, STU1_ID);

        runSync({
          classId: cls,
          roster: [makeRosterRow(STU1_ID)],
          slots: [makeSlot({ attendances: [{ id: STU1_ID, comment: "<p>OLD101</p>" }] })],
          overrideStudents: dom,
        });
        const local = studentRepo.findByClass(cls, false);
        assert.equal(local.length, 1, "dom-id must keep total local rows == 1");
        assert.equal(local[0].isActive, 1);
        const fbs = getFeedbacks(cls);
        assert.equal(fbs.length, 1);
        assert.equal(fbs[0].studentId, local[0].studentId);
        assert.equal(fbs[0].status, "VERIFIED");
        assert.match(fbs[0].finalText, /OLD101/);
      }

      // K03b: dom-switch -> explicit data-student-id=102 splits cleanly from existing STU_* (101)
      {
        const cls = "VT-C4K-V3938-DOMSW";
        runSync({ classId: cls, roster: [makeRosterRow(STU1_ID)], slots: [] });
        const dom = await scrapeHtml(cls, `<tr data-student-id="${STU2_ID}"><td>${BASE_NAME}</td></tr>`);
        assert.equal(dom.length, 1);
        assert.equal(dom[0].studentId, STU2_ID);
        assert.equal(dom[0].lmsStudentId, STU2_ID);

        runSync({
          classId: cls,
          roster: [makeRosterRow(STU2_ID)],
          slots: [makeSlot({ attendances: [{ id: STU2_ID, comment: "<p>NEW102</p>" }] })],
          overrideStudents: dom,
        });
        const active = studentRepo.findByClass(cls, true);
        assert.equal(active.length, 1);
        assert.equal(active[0].studentId, STU2_ID);
        const fbs = getFeedbacks(cls);
        assert.equal(fbs.length, 1);
        assert.equal(fbs[0].studentId, STU2_ID);
        assert.equal(fbs[0].status, "VERIFIED");
        assert.match(fbs[0].finalText, /NEW102/);
      }

      // K03c: dom-no-id -> DOM omits ID, GQL has [row(101)], existing STU_* bound to 101 -> stays active & syncs OLD101
      {
        const cls = "VT-C4K-V3938-DOMNOID";
        runSync({ classId: cls, roster: [makeRosterRow(STU1_ID)], slots: [] });
        const dom = await scrapeHtml(cls, `<tr><td>${BASE_NAME}</td></tr>`);
        assert.equal(dom.length, 1);
        assert.match(dom[0].studentId, /^STU_/);
        assert.equal(dom[0].lmsStudentId, undefined);

        runSync({
          classId: cls,
          roster: [makeRosterRow(STU1_ID)],
          slots: [makeSlot({ attendances: [{ id: STU1_ID, comment: "<p>OLD101</p>" }] })],
          overrideStudents: dom,
        });
        const active = studentRepo.findByClass(cls, true);
        assert.equal(active.length, 1);
        assert.match(active[0].studentId, /^STU_/);
        assert.equal(active[0].lmsStudentId, STU1_ID);
        const fbs = getFeedbacks(cls);
        assert.equal(fbs.length, 1);
        assert.equal(fbs[0].studentId, active[0].studentId);
        assert.equal(fbs[0].status, "VERIFIED");
        assert.match(fbs[0].finalText, /OLD101/);
      }

      // K03d: dom-replace -> DOM omits ID, GQL has [row(102)], existing STU_* bound to 101 -> deactivates 101, assigns NEW102 ONLY to 102
      {
        const cls = "VT-C4K-V3938-DOMREP";
        runSync({ classId: cls, roster: [makeRosterRow(STU1_ID)], slots: [] });
        const dom = await scrapeHtml(cls, `<tr><td>${BASE_NAME}</td></tr>`);
        runSync({
          classId: cls,
          roster: [makeRosterRow(STU2_ID)],
          slots: [makeSlot({ attendances: [{ id: STU2_ID, comment: "<p>NEW102</p>" }] })],
          overrideStudents: dom,
        });
        const local = studentRepo.findByClass(cls, false);
        const oldRow = local.find((s) => s.studentId.startsWith("STU_"));
        const newRow = local.find((s) => s.studentId === STU2_ID);
        assert.equal(oldRow?.isActive, 0, "dom-replace must deactivate old STU_* (101)");
        assert.equal(oldRow?.lmsStudentId, STU1_ID, "dom-replace must preserve immutable 101 binding");
        assert.equal(newRow?.isActive, 1, "dom-replace must activate 102");
        const fbs = getFeedbacks(cls);
        assert.equal(fbs.length, 1);
        assert.equal(fbs[0].studentId, STU2_ID, "dom-replace must assign NEW102 ONLY to 102");
        assert.match(fbs[0].finalText, /NEW102/);
      }

      // K03e: Pure DOM fallback (NO GQL roster!) preserves existing STU_* lmsStudentId AND blocks NEW102 leak
      {
        const cls = "VT-C4K-V3938-DOMPURE";
        runSync({ classId: cls, roster: [makeRosterRow(STU1_ID)], slots: [] });
        const dom = await scrapeHtml(cls, `<tr><td>${BASE_NAME}</td></tr>`);
        runSync({
          classId: cls,
          roster: [],
          slots: [makeSlot({ attendances: [{ id: STU2_ID, comment: "<p>NEW102</p>" }] })],
          overrideStudents: dom,
        });
        const local = studentRepo.findByClass(cls, false);
        assert.equal(local.length, 1);
        assert.equal(local[0].lmsStudentId, STU1_ID, "Pure DOM fallback must preserve bound lmsStudentId");
        assert.equal(
          getFeedbacks(cls).length,
          0,
          "Pure DOM fallback must NOT leak 102 comment into STU_* bound to 101"
        );
      }

      // K03f: Duplicate explicit data-student-id on DOM with different names throws [Identity Guard]
      {
        const cls = "VT-C4K-V3938-DOMDUP";
        await assert.rejects(
          () =>
            scrapeHtml(
              cls,
              `<tr data-student-id="${STU1_ID}"><td>${BASE_NAME}</td></tr><tr data-student-id="${STU1_ID}"><td>${CORRECTED_NAME}</td></tr>`
            ),
          /Identity Guard.*trùng/i,
          "Duplicate explicit data-student-id on DOM must throw Identity Guard"
        );
      }

      // K03g (P1 Case A): Pure DOM fallback without GQL after same-name replacement (101 inactive + 102 active)
      // MUST fail closed with 0 DB writes (NEVER revive departed 101 or deactivate live 102!)
      {
        const cls = "VT-C4K-V3938-DOMPURE-A";
        runSync({ classId: cls, roster: [makeRosterRow(STU1_ID)], slots: [] });
        runSync({ classId: cls, roster: [makeRosterRow(STU2_ID)], slots: [] });
        const dom = await scrapeHtml(cls, `<tr><td>${BASE_NAME}</td></tr>`);

        for (const gqlPayload of [null, { students: [], slots: [] }]) {
          assert.throws(
            () =>
              (ClassSyncer as any).persistSyncedClassData({
                jobId: "test_p1_case_a",
                classId: cls,
                classCode: cls,
                sessions: [
                  {
                    sessionId: `${cls}_SESS_02`,
                    sessionNumber: 2,
                    classId: cls,
                    className: cls,
                    topic: "Buổi 2",
                  },
                ],
                students: dom,
                latestActiveSessionId: `${cls}_SESS_02`,
                classByIdGqlData: gqlPayload,
                shouldSyncCompletion: true,
                preferLmsVerified: true,
              }),
            /Identity Guard/i,
            "P1 Case A: Pure DOM fallback after same-name replacement must throw Identity Guard"
          );
        }

        const localAfter = studentRepo.findByClass(cls, false);
        const oldRow = localAfter.find((s) => s.studentId.startsWith("STU_"));
        const liveRow = localAfter.find((s) => s.studentId === STU2_ID);
        assert.equal(oldRow?.isActive, 0, "P1 Case A: Departed 101 must stay inactive (isActive=0)");
        assert.equal(oldRow?.lmsStudentId, STU1_ID);
        assert.equal(liveRow?.isActive, 1, "P1 Case A: Live replacement 102 must stay active (isActive=1)");
        assert.equal(liveRow?.lmsStudentId, STU2_ID);
        assert.equal(
          (
            db
              .prepare("SELECT COUNT(*) as c FROM classes_sessions WHERE classId = ? AND sessionNumber = 2")
              .get(cls) as { c: number } | undefined
          )?.c,
          0,
          "P1 Case A: Must abort BEFORE opening SQLite transaction (0 session writes)"
        );
      }

      // K03h (P1 Case A2): Pure DOM fallback without GQL when ONLY a departed bound STU_* exists
      // MUST fail closed and NEVER revive the inactive bound row without explicit LMS ID
      {
        const cls = "VT-C4K-V3938-DOMPURE-A2";
        runSync({ classId: cls, roster: [makeRosterRow(STU1_ID, BASE_NAME, false)], slots: [] });
        const dom = await scrapeHtml(cls, `<tr><td>${BASE_NAME}</td></tr>`);
        assert.throws(
          () =>
            (ClassSyncer as any).persistSyncedClassData({
              jobId: "test_p1_case_a2",
              classId: cls,
              classCode: cls,
              sessions: [],
              students: dom,
              latestActiveSessionId: `${cls}_SESS_01`,
              classByIdGqlData: null,
              shouldSyncCompletion: false,
              preferLmsVerified: true,
            }),
          /Identity Guard/i,
          "P1 Case A2: Pure DOM fallback must refuse reviving an inactive bound STU_* row"
        );
        const localAfter = studentRepo.findByClass(cls, false);
        assert.equal(localAfter.length, 1);
        assert.equal(localAfter[0].isActive, 0, "P1 Case A2: Inactive bound STU_* must stay isActive=0");
        assert.equal(localAfter[0].lmsStudentId, STU1_ID);
      }

      // K03i (P1 Case B): Pure DOM fallback without GQL when SQLite has an active 24-hex student (no STU_* row)
      // MUST fail closed with 0 DB writes (NEVER deactivate 24-hex row or create unbound STU_* duplicate!)
      {
        const cls = "VT-C4K-V3938-DOMPURE-B";
        studentRepo.upsert({
          classId: cls,
          studentId: STU2_ID,
          fullName: BASE_NAME,
          isActive: 1,
          lmsStudentId: STU2_ID,
        });
        const dom = await scrapeHtml(cls, `<tr><td>${BASE_NAME}</td></tr>`);

        for (const gqlPayload of [
          null,
          { students: [], slots: [] },
          { students: [{ activeInClass: true, student: { id: "", fullName: "" } }], slots: [] },
        ]) {
          assert.throws(
            () =>
              (ClassSyncer as any).persistSyncedClassData({
                jobId: "test_p1_case_b",
                classId: cls,
                classCode: cls,
                sessions: [
                  {
                    sessionId: `${cls}_SESS_03`,
                    sessionNumber: 3,
                    classId: cls,
                    className: cls,
                    topic: "Buổi 3",
                  },
                ],
                students: dom,
                latestActiveSessionId: `${cls}_SESS_03`,
                classByIdGqlData: gqlPayload,
                shouldSyncCompletion: true,
                preferLmsVerified: true,
              }),
            /Identity Guard/i,
            "P1 Case B: Pure DOM fallback must refuse splitting/deactivating active 24-hex student"
          );
        }

        const localAfter = studentRepo.findByClass(cls, false);
        assert.equal(localAfter.length, 1, "P1 Case B: Must NOT insert unbound STU_* duplicate");
        assert.equal(localAfter[0].studentId, STU2_ID);
        assert.equal(localAfter[0].lmsStudentId, STU2_ID);
        assert.equal(localAfter[0].isActive, 1, "P1 Case B: Active 24-hex student must stay active");
        assert.equal(
          (
            db
              .prepare("SELECT COUNT(*) as c FROM classes_sessions WHERE classId = ? AND sessionNumber = 3")
              .get(cls) as { c: number } | undefined
          )?.c,
          0,
          "P1 Case B: Must abort BEFORE opening SQLite transaction (0 session writes)"
        );
      }
    } finally {
      await browser.close();
    }
    console.log("  -> PASS K03.");

    console.log("\n✅ ALL v3.9.38 SYNC & IDENTITY REGRESSION TESTS (K02, K03, K04, K05) PASSED!");
  } finally {
    try {
      db.close();
    } catch {}
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("❌ FAILED:", err);
  process.exit(1);
});
