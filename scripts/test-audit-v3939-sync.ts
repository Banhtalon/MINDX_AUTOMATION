/**
 * MINDX AUTOMATION BOT - AUDIT v3.9.39 REGRESSION SUITE FOR CLASS SYNC & IDENTITY GUARD
 * Covers Audit Items 04, 05, 06, 07 (100% isolated in `os.tmpdir()` — zero mutations to live `data/`):
 *
 * - Item 04 (`AUDIT-DUP-0/1-0/1` & ambiguous ID-less rows):
 *     Duplicate `crmId` attendance rows in a slot MUST be skipped AND excluded from the inferred-ABSENT
 *     pass so Dashboard never falsely reports `"đã đẩy LMS ✓"` (`allDone: true`).
 * - Item 05 (`AUDIT-NAME-0/1-1/14` & duplicate ID-less same-name rows):
 *     Pre-scan explicit `crmId` rows & duplicate ID-less rows per slot so ID-less rows NEVER match
 *     a student/name claimed by an explicit `crmId` row (order-independent across forward/reverse for
 *     both `session_feedbacks` and `spck_session14_evaluations`), and duplicate ID-less rows never let
 *     order dictate the winner.
 * - Item 06 (`AUDIT-DRAFT-0/1`, `WAITING_APPROVAL`, `FAILED`, Checkpoint & Session 14 drafts):
 *     Never promote a non-`VERIFIED` local feedback/eval with non-empty differing text to `VERIFIED`
 *     while keeping the unuploaded local text; keep non-`VERIFIED` status and teacher text intact.
 * - Item 07 (5 Identity Guard gaps):
 *     (7a) `AUDIT-PUBLIC-CONFLICT` / `DIFFERENT` / `SINGLE` / `CONTROL`: `syncClass` stops immediately
 *          on `[Identity Guard]` from `syncClassViaApi` without falling back to Playwright DOM scraping.
 *     (7b) `AUDIT-DOM-DUP-0/1` & `AUDIT-DOM-DIFFERENT`: `scrapeStudents` ALWAYS throws `[Identity Guard]`
 *          on duplicate explicit DOM student IDs regardless of whether names match or differ.
 *     (7c) `AUDIT-PARTIAL-0/1` & `AUDIT-TRUNCATED`: `persistSyncedClassData` & `buildStudentsFromGetClassById`
 *          reject malformed GQL rows (`crmId` with empty `fullName`), dropped bound incoming DOM students,
 *          and never skip the unbound `[Identity Guard]` when any student still lacks `lmsStudentId`.
 *     (7d) `tones/AUDIT-K05-MISSING-ID` / `SAME-ID` / `DIFFERENT-ID` / `MISSING-ID-UNRELATED`:
 *          `studentRepo.upsert` preserves Vietnamese diacritics in its `STU_*` name guard when
 *          `!sameImmutableLmsId` (`Nguyễn Hòa` vs `Nguyễn Hoa`), while still allowing K05 rename with
 *          identical non-empty `lmsStudentId` and NFC/case/whitespace variants of the same name.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3939-sync-test-"));
const tempConfigDir = path.join(tempRoot, "config");
fs.mkdirSync(tempConfigDir, { recursive: true });

process.env.MINDX_DB_PATH = path.join(tempRoot, "mindx_v3939_sync.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";

const ID_A = "600000000000000000000001";
const ID_B = "600000000000000000000002";
const ID_C = "600000000000000000000003";

async function main() {
  const {
    closeDb,
    getDb,
    studentRepo,
    sessionFeedbackRepo,
    session14EvalRepo,
  } = await import("../src/lib/db/sqlite");
  const { ClassSyncer } = await import("../src/lib/playwright/sync-class");
  const { getDashboardTodayTodoCards } = await import("../src/lib/dashboard/today-tasks");
  const { saveRunningClasses } = await import("../src/lib/db/json-config");
  const { lmsHttpClient } = await import("../src/lib/lms/lms-http-client");
  const { BrowserManager } = await import("../src/lib/playwright/browser-manager");
  const { LmsHelpers } = await import("../src/lib/playwright/lms-helpers");
  const { authService } = await import("../src/lib/playwright/auth");
  const { chromium } = await import("playwright");

  const db = getDb();

  const row = (id: string, fullName = "Nguyễn An", activeInClass = true) => ({
    student: { id, fullName },
    activeInClass,
  });

  const att = (id: string, fullName: string, comment: string, status = "ATTENDED") => ({
    student: { id, fullName },
    status,
    comment,
    commentByAreas: comment
      ? [{ type: "CONTENT", content: comment, commentAreaId: "area-1" }]
      : [],
  });

  const store = (
    classId: string,
    rosterRows: any[],
    atts: any[],
    dom?: any[],
    preferLmsVerified = true,
    sessionNumber = 1,
    extraLetters?: {
      studentLetters?: any[];
      studentLettersStatus?: "COMPLETE" | "INCOMPLETE" | "ERROR" | "UNAVAILABLE";
    }
  ) => {
    const sessionId = `${classId}_SESS_${String(sessionNumber).padStart(2, "0")}`;
    const raw = {
      students: rosterRows,
      slots: atts.length
        ? [
            {
              index: sessionNumber - 1,
              _id: `slot-${sessionNumber}`,
              studentAttendance: atts.map((a, i) => ({ ...a, _id: `att-${i}` })),
            },
          ]
        : [],
    };
    const students = dom ?? ClassSyncer.buildStudentsFromGetClassById(raw, classId);
    return (ClassSyncer as any).persistSyncedClassData({
      jobId: `test-${classId}`,
      classId,
      classCode: classId,
      sessions: [
        {
          sessionId,
          sessionNumber,
          classId,
          className: classId,
          topic: `Buổi ${sessionNumber}`,
        },
      ],
      students,
      latestActiveSessionId: sessionId,
      classByIdGqlData: raw,
      shouldSyncCompletion: true,
      preferLmsVerified,
      ...(extraLetters?.studentLetters !== undefined
        ? { studentLetters: extraLetters.studentLetters }
        : {}),
      ...(extraLetters?.studentLettersStatus !== undefined
        ? { studentLettersStatus: extraLetters.studentLettersStatus }
        : {}),
    });
  };

  const getFeedbacks = (cls: string) =>
    db
      .prepare(
        "SELECT studentId, attendanceStatus, status, finalText FROM session_feedbacks WHERE classId = ? ORDER BY studentId"
      )
      .all(cls) as Array<{
      studentId: string;
      attendanceStatus: string;
      status: string;
      finalText: string;
    }>;

  const getRoster = (cls: string) =>
    db
      .prepare(
        "SELECT studentId, lmsStudentId, fullName, isActive FROM students WHERE classId = ? ORDER BY studentId"
      )
      .all(cls) as Array<{
      studentId: string;
      lmsStudentId: string;
      fullName: string;
      isActive: number;
    }>;

  const getS14Evals = (cls: string) =>
    db
      .prepare(
        "SELECT studentId, status, learnedFromMindx FROM spck_session14_evaluations WHERE classId = ? ORDER BY studentId"
      )
      .all(cls) as Array<{
      studentId: string;
      status: string;
      learnedFromMindx: string;
    }>;

  const getDashboardCard = (cls: string) => {
    const now = Date.now();
    const dateStr = (days: number) =>
      new Date(now + days * 86400000).toISOString().slice(0, 10);
    saveRunningClasses([
      {
        classCode: cls,
        courseName: "Test",
        status: "Running",
        currentSessionNumber: 1,
        startDate: dateStr(0),
        endDate: dateStr(91),
      } as any,
    ]);
    db.prepare("UPDATE classes_sessions SET date = ? WHERE classId = ? AND sessionNumber = 1").run(
      dateStr(0),
      cls
    );
    const card = getDashboardTodayTodoCards({ limit: 24, includeSynthetic: true }).find(
      (r) => r.classId === cls
    );
    return card ? { allDone: card.allDone, summaryText: card.summaryText } : null;
  };

  const tr = (id: string, name: string, active = true) =>
    `<tr${id ? ` data-student-id="${id}"` : ""}><td>${name}<input type="checkbox" ${
      active ? "checked" : ""
    }></td></tr>`;

  const browser = await chromium.launch({ headless: true });

  const scrape = async (cls: string, tbodyHtml: string) => {
    const page = await browser.newPage({ serviceWorkers: "block" });
    try {
      await page.route("**/*", (route) => route.abort());
      await page.setContent(`<table><tbody>${tbodyHtml}</tbody></table>`);
      return await (ClassSyncer as any).scrapeStudents(page, cls);
    } finally {
      await page.close();
    }
  };

  try {
    // =========================================================================
    // 1. ITEM 04: Duplicate crmId attendance MUST NOT infer ABSENT
    // =========================================================================
    console.log("1. [Item 04] Kiểm tra trùng crmId điểm danh không suy diễn ABSENT...");
    for (const withB of [false, true]) {
      for (const prefer of [true, false]) {
        const cls = `V3939-DUP-${Number(withB)}-${Number(prefer)}`;
        store(
          cls,
          [row(ID_A, "Nguyễn An"), row(ID_B, "Lê Bình")],
          [
            att(ID_A, "Nguyễn An", "A-1"),
            att(ID_A, "Nguyễn An", "A-2"),
            ...(withB ? [att(ID_B, "Lê Bình", "B-1")] : []),
          ],
          undefined,
          prefer
        );
        const fbs = getFeedbacks(cls);
        assert.equal(
          fbs.some((f) => f.studentId.endsWith("NGUYEN_AN")),
          false,
          `${cls}: Duplicate crmId student must NEVER be marked ABSENT or VERIFIED`
        );
        const card = getDashboardCard(cls);
        assert.equal(
          card?.allDone,
          false,
          `${cls}: Dashboard must NOT falsely report allDone=true when duplicate crmId student is skipped`
        );
        if (withB) {
          assert.equal(fbs.length, 1);
          assert.equal(fbs[0].status, "VERIFIED");
          assert.equal(fbs[0].finalText, "B-1");
        } else {
          assert.equal(fbs.length, 0);
        }
      }
    }

    // Also verify existing empty DRAFT row for duplicate crmId is NOT flipped to ABSENT
    {
      const cls = "V3939-DUP-EXISTING-EMPTY";
      store(cls, [row(ID_A, "Nguyễn An"), row(ID_B, "Lê Bình")], []);
      const anSid = getRoster(cls).find((s) => s.lmsStudentId === ID_A)!.studentId;
      sessionFeedbackRepo.upsert({
        classId: cls,
        sessionId: `${cls}_SESS_01`,
        studentId: anSid,
        attendanceStatus: "UNKNOWN",
        status: "DRAFT",
        finalText: "",
      });
      store(
        cls,
        [row(ID_A, "Nguyễn An"), row(ID_B, "Lê Bình")],
        [
          att(ID_A, "Nguyễn An", "A-1"),
          att(ID_A, "Nguyễn An", "A-2"),
          att(ID_B, "Lê Bình", "B-1"),
        ],
        undefined,
        true
      );
      const anFb = sessionFeedbackRepo.findOne(cls, `${cls}_SESS_01`, anSid);
      assert.equal(
        anFb?.attendanceStatus,
        "UNKNOWN",
        "Item 04: Existing empty DRAFT row for duplicate crmId must NOT be flipped to ABSENT"
      );
    }
    console.log("  -> PASS Item 04.");

    // =========================================================================
    // 2. ITEM 05: Order-independent attendance resolution (ID'd + ID-less & dup ID-less)
    // =========================================================================
    console.log("2. [Item 05] Kiểm tra thứ tự điểm danh bất biến (có ID + thiếu ID, S1 & S14)...");
    for (const reverse of [false, true]) {
      for (const sess of [1, 14]) {
        const cls = `V3939-NAME-${Number(reverse)}-${sess}`;
        const list = [
          att(ID_A, "Nguyễn An", "MATCHED-ID", "ATTENDED"),
          att("", "Nguyễn An", "NO-ID", "ABSENT"),
        ];
        const s14Letters =
          sess === 14
            ? {
                studentLetters: [
                  {
                    id: `ltr-v3939-${cls}`,
                    studentId: ID_A,
                    status: "PENDING",
                    content: "<p>MATCHED-ID</p><p>MATCHED-S</p><p>MATCHED-F</p>",
                    macros: [
                      { key: "@learnedFromMindx", value: "<p>MATCHED-ID</p>" },
                      { key: "@suggestionsFromMindx", value: "<p>MATCHED-S</p>" },
                      { key: "@futureDirection", value: "<p>MATCHED-F</p>" },
                    ],
                  },
                ],
                studentLettersStatus: "COMPLETE" as const,
              }
            : undefined;
        store(cls, [row(ID_A, "Nguyễn An")], reverse ? [...list].reverse() : list, undefined, true, sess, s14Letters);
        const fbs = getFeedbacks(cls);
        const evals = getS14Evals(cls);
        assert.equal(fbs.length, 1, `${cls}: Exactly 1 feedback row`);
        assert.equal(fbs[0].attendanceStatus, "PRESENT", `${cls}: Must preserve PRESENT from explicit crmId`);
        assert.equal(fbs[0].status, "VERIFIED");
        assert.equal(fbs[0].finalText, "MATCHED-ID", `${cls}: Must preserve MATCHED-ID regardless of order`);
        if (sess === 14) {
          assert.equal(evals.length, 1, `${cls}: Session 14 eval must be synced`);
          assert.equal(evals[0].status, "VERIFIED");
          assert.equal(evals[0].learnedFromMindx, "MATCHED-ID", `${cls}: S14 learnedFromMindx must be MATCHED-ID`);
        } else {
          assert.equal(evals.length, 0);
        }
      }
    }

    // Duplicate ID-less same-name rows: order-independent skip + no inferred ABSENT on S1 & S14
    for (const reverse of [false, true]) {
      for (const sess of [1, 14]) {
        const cls = `V3939-DUP-IDLESS-${Number(reverse)}-${sess}`;
        const dupIdless = [
          att("", "Nguyễn An", "IDLESS-1", "ATTENDED"),
          att("", "Nguyễn An", "IDLESS-2", "ABSENT"),
        ];
        const ordered = [
          ...(reverse ? [...dupIdless].reverse() : dupIdless),
          att(ID_B, "Lê Bình", "B-VERIFIED", "ATTENDED"),
        ];
        store(cls, [row(ID_A, "Nguyễn An"), row(ID_B, "Lê Bình")], ordered, undefined, true, sess);
        const fbs = getFeedbacks(cls);
        assert.equal(
          fbs.some((f) => f.studentId.endsWith("NGUYEN_AN")),
          false,
          `${cls}: Duplicate ID-less rows must skip Nguyễn An AND never infer ABSENT`
        );
        assert.equal(fbs.length, 1);
        assert.equal(fbs[0].finalText, "B-VERIFIED");
        if (sess === 14) {
          const evals = getS14Evals(cls);
          assert.equal(evals.length, 1);
          assert.equal(evals[0].learnedFromMindx, "B-VERIFIED");
        }
      }
    }

    // Explicit crmId row with older name still blocks ID-less row using corrected name
    for (const reverse of [false, true]) {
      const cls = `V3939-RENAMED-IDLESS-${Number(reverse)}`;
      store(cls, [row(ID_A, "Nguyễn Minh Khôi")], []);
      const list = [
        att(ID_A, "Nguyễn Minh Khôi", "EXPLICIT-ID-TEXT", "ATTENDED"),
        att("", "Nguyễn Minh Khoa", "STRAY-IDLESS-TEXT", "ABSENT"),
      ];
      store(cls, [row(ID_A, "Nguyễn Minh Khoa")], reverse ? [...list].reverse() : list, undefined, true, 1);
      const fbs = getFeedbacks(cls);
      assert.equal(fbs.length, 1);
      assert.equal(fbs[0].attendanceStatus, "PRESENT");
      assert.equal(fbs[0].finalText, "EXPLICIT-ID-TEXT");
    }

    // Round 1 P1 #2a: Two active twins ("Nguyễn An" T1 & T2) + ID-less "Nguyễn An" alongside verified classmate
    // MUST NOT infer ABSENT on either twin (order-independent) and Dashboard must report allDone=false
    for (const reverse of [false, true]) {
      const cls = `V3939-TWINS-IDLESS-${Number(reverse)}`;
      const list = [
        att(ID_C, "Lê Bình", "B ok", "ATTENDED"),
        att("", "Nguyễn An", "An ok", "ATTENDED"),
      ];
      store(
        cls,
        [row(ID_A, "Nguyễn An"), row(ID_B, "Nguyễn An"), row(ID_C, "Lê Bình")],
        reverse ? [...list].reverse() : list,
        undefined,
        true,
        1
      );
      const fbs = getFeedbacks(cls);
      assert.equal(
        fbs.length,
        1,
        `${cls}: Only Lê Bình should have feedback; neither twin may be inferred ABSENT`
      );
      assert.equal(fbs[0].finalText, "B ok");
      assert.equal(
        fbs.some((f) => f.studentId === ID_A || f.studentId === ID_B),
        false,
        `${cls}: Neither twin T1 nor T2 may get an inferred ABSENT row`
      );
      assert.equal(getDashboardCard(cls)?.allDone, false, `${cls}: Dashboard must report allDone=false`);
    }

    // Round 1 P1 #2b: Inactive departed student + active same-name replacement + ID-less row MUST NOT infer ABSENT
    {
      const cls = "V3939-REPLACED-IDLESS";
      store(cls, [row(ID_A, "Nguyễn An"), row(ID_C, "Lê Bình")], []);
      store(
        cls,
        [row(ID_B, "Nguyễn An"), row(ID_C, "Lê Bình")],
        [att(ID_C, "Lê Bình", "B ok", "ATTENDED"), att("", "Nguyễn An", "An ok", "ATTENDED")],
        undefined,
        true,
        1
      );
      const fbs = getFeedbacks(cls);
      assert.equal(fbs.length, 1, `${cls}: Active same-name replacement must NOT be inferred ABSENT`);
      assert.equal(fbs[0].finalText, "B ok");
      assert.equal(getDashboardCard(cls)?.allDone, false);
    }

    // Round 1 P1 #2c: 1 twin matched via explicit crmId + 1 twin unmatched + ID-less same-name row
    // -> explicit twin gets VERIFIED, unmatched twin is NOT inferred ABSENT
    for (const reverse of [false, true]) {
      const cls = `V3939-TWIN-ONE-EXPLICIT-${Number(reverse)}`;
      const list = [
        att(ID_A, "Nguyễn An", "T1 EXPLICIT", "ATTENDED"),
        att("", "Nguyễn An", "AMBIGUOUS IDLESS", "ATTENDED"),
      ];
      store(
        cls,
        [row(ID_A, "Nguyễn An"), row(ID_B, "Nguyễn An")],
        reverse ? [...list].reverse() : list,
        undefined,
        true,
        1
      );
      const fbs = getFeedbacks(cls);
      assert.equal(fbs.length, 1, `${cls}: Only explicit twin T1 should have feedback; T2 must not be inferred ABSENT`);
      assert.equal(fbs[0].studentId, ID_A);
      assert.equal(fbs[0].status, "VERIFIED");
      assert.equal(fbs[0].finalText, "T1 EXPLICIT");
    }
    console.log("  -> PASS Item 05.");

    // =========================================================================
    // 3. ITEM 06: Unuploaded local DRAFT / WAITING_APPROVAL / FAILED must NOT become VERIFIED
    // =========================================================================
    console.log("3. [Item 06] Kiểm tra không gắn VERIFIED cho bản nháp nội bộ khác nội dung LMS...");
    for (const prefer of [false, true]) {
      const cls = `V3939-DRAFT-${Number(prefer)}`;
      store(cls, [row(ID_A, "Nguyễn An")], []);
      const studentId = getRoster(cls)[0].studentId;
      sessionFeedbackRepo.upsert({
        classId: cls,
        sessionId: `${cls}_SESS_01`,
        studentId,
        status: "DRAFT",
        attendanceStatus: "PRESENT",
        finalText: "LOCAL NEVER UPLOADED",
      });
      store(cls, [row(ID_A, "Nguyễn An")], [att(ID_A, "Nguyễn An", "LMS ORIGINAL")], undefined, prefer);
      const fbs = getFeedbacks(cls);
      assert.equal(fbs.length, 1);
      assert.equal(fbs[0].status, "DRAFT", `${cls}: Local differing DRAFT must stay DRAFT`);
      assert.equal(
        fbs[0].finalText,
        "LOCAL NEVER UPLOADED",
        `${cls}: Teacher's unsaved local text must be preserved`
      );
      const card = getDashboardCard(cls);
      assert.equal(card?.allDone, false, `${cls}: Dashboard must report allDone=false`);
    }

    // WAITING_APPROVAL & FAILED with differing text vs LMS must also stay non-VERIFIED
    for (const st of ["WAITING_APPROVAL", "FAILED"] as const) {
      const cls = `V3939-NONVERIF-${st}`;
      store(cls, [row(ID_A, "Nguyễn An")], []);
      const studentId = getRoster(cls)[0].studentId;
      sessionFeedbackRepo.upsert({
        classId: cls,
        sessionId: `${cls}_SESS_01`,
        studentId,
        status: st as any,
        attendanceStatus: "PRESENT",
        finalText: "UNUPLOADED LOCAL EDIT",
      });
      store(cls, [row(ID_A, "Nguyễn An")], [att(ID_A, "Nguyễn An", "OLD LMS TEXT")], undefined, true);
      const fb = getFeedbacks(cls)[0];
      assert.equal(fb.status, st, `${cls}: Differing ${st} must NOT become VERIFIED`);
      assert.equal(fb.finalText, "UNUPLOADED LOCAL EDIT");
    }

    // Controls: empty DRAFT populates from LMS -> VERIFIED; matching DRAFT -> VERIFIED under prefer=true
    {
      const cls = "V3939-DRAFT-CONTROLS";
      store(cls, [row(ID_A, "Nguyễn An"), row(ID_B, "Lê Bình")], []);
      const sidA = getRoster(cls).find((s) => s.lmsStudentId === ID_A)!.studentId;
      const sidB = getRoster(cls).find((s) => s.lmsStudentId === ID_B)!.studentId;
      sessionFeedbackRepo.upsert({
        classId: cls,
        sessionId: `${cls}_SESS_01`,
        studentId: sidA,
        status: "DRAFT",
        attendanceStatus: "PRESENT",
        finalText: "",
      });
      sessionFeedbackRepo.upsert({
        classId: cls,
        sessionId: `${cls}_SESS_01`,
        studentId: sidB,
        status: "DRAFT",
        attendanceStatus: "PRESENT",
        finalText: "MATCHING LMS TEXT",
      });
      store(
        cls,
        [row(ID_A, "Nguyễn An"), row(ID_B, "Lê Bình")],
        [
          att(ID_A, "Nguyễn An", "POPULATED FROM LMS"),
          att(ID_B, "Lê Bình", "<p>MATCHING LMS TEXT</p>"),
        ],
        undefined,
        true
      );
      const fbA = sessionFeedbackRepo.findOne(cls, `${cls}_SESS_01`, sidA)!;
      const fbB = sessionFeedbackRepo.findOne(cls, `${cls}_SESS_01`, sidB)!;
      assert.equal(fbA.status, "VERIFIED");
      assert.equal(fbA.finalText, "POPULATED FROM LMS");
      assert.equal(fbB.status, "VERIFIED");
      assert.equal(fbB.finalText, "MATCHING LMS TEXT");
    }

    // Checkpoint & Session 14 local DRAFT differing from LMS must NOT falsely become VERIFIED
    {
      const clsCp = "VT-C4K-V3939CP";
      store(clsCp, [row(ID_A, "Nguyễn An")], [], undefined, true, 5);
      const sidA = getRoster(clsCp)[0].studentId;
      sessionFeedbackRepo.upsert({
        classId: clsCp,
        sessionId: `${clsCp}_SESS_05`,
        studentId: sidA,
        status: "DRAFT",
        attendanceStatus: "PRESENT",
        finalText: "LOCAL CHECKPOINT DRAFT",
      });
      store(
        clsCp,
        [row(ID_A, "Nguyễn An")],
        [att(ID_A, "Nguyễn An", "LMS CHECKPOINT ORIGINAL")],
        undefined,
        true,
        5
      );
      const fbCp = sessionFeedbackRepo.findOne(clsCp, `${clsCp}_SESS_05`, sidA)!;
      assert.equal(fbCp.status, "DRAFT", "Checkpoint differing DRAFT must stay DRAFT");
      assert.equal(fbCp.finalText, "LOCAL CHECKPOINT DRAFT");

      const clsS14 = "V3939-S14-DRAFT";
      store(clsS14, [row(ID_A, "Nguyễn An")], [], undefined, true, 14);
      const sid14 = getRoster(clsS14)[0].studentId;
      session14EvalRepo.getOrInit(clsS14, sid14);
      session14EvalRepo.saveDraft({
        classId: clsS14,
        studentId: sid14,
        learnedFromMindx: "LOCAL S14 DRAFT",
      });
      store(
        clsS14,
        [row(ID_A, "Nguyễn An")],
        [att(ID_A, "Nguyễn An", "LMS S14 ORIGINAL")],
        undefined,
        true,
        14
      );
      const ev14 = session14EvalRepo.findOne(clsS14, sid14)!;
      assert.equal(ev14.status, "WAITING_APPROVAL", "Session 14 differing draft must stay WAITING_APPROVAL (not VERIFIED)");
      assert.equal(ev14.learnedFromMindx, "LOCAL S14 DRAFT");
    }

    // Round 1 P2 #3: Empty SAVING / APPROVED S14 eval rows (and empty APPROVED regular feedback)
    // MUST NEVER jump to VERIFIED during LMS sync (preferLmsVerified true or false)
    for (const prefer of [false, true]) {
      const clsS14Guard = `V3939-S14-EMPTY-LOCK-${Number(prefer)}`;
      store(clsS14Guard, [row(ID_A, "Nguyễn An"), row(ID_B, "Lê Bình")], [], undefined, prefer, 14);
      const sidA = getRoster(clsS14Guard).find((s) => s.lmsStudentId === ID_A)!.studentId;
      const sidB = getRoster(clsS14Guard).find((s) => s.lmsStudentId === ID_B)!.studentId;
      session14EvalRepo.getOrInit(clsS14Guard, sidA);
      session14EvalRepo.getOrInit(clsS14Guard, sidB);
      db.prepare(
        "UPDATE spck_session14_evaluations SET status = 'SAVING', learnedFromMindx = '' WHERE classId = ? AND studentId = ?"
      ).run(clsS14Guard, sidA);
      db.prepare(
        "UPDATE spck_session14_evaluations SET status = 'APPROVED', learnedFromMindx = '' WHERE classId = ? AND studentId = ?"
      ).run(clsS14Guard, sidB);
      store(
        clsS14Guard,
        [row(ID_A, "Nguyễn An"), row(ID_B, "Lê Bình")],
        [
          att(ID_A, "Nguyễn An", "LMS S14 TEXT A"),
          att(ID_B, "Lê Bình", "LMS S14 TEXT B"),
        ],
        undefined,
        prefer,
        14
      );
      const evA = session14EvalRepo.findOne(clsS14Guard, sidA)!;
      const evB = session14EvalRepo.findOne(clsS14Guard, sidB)!;
      assert.equal(evA.status, "SAVING", `${clsS14Guard}: Empty SAVING S14 eval must NOT jump to VERIFIED`);
      assert.equal(evA.learnedFromMindx, "");
      assert.equal(evB.status, "APPROVED", `${clsS14Guard}: Empty APPROVED S14 eval must NOT jump to VERIFIED`);
      assert.equal(evB.learnedFromMindx, "");
    }

    {
      const clsApprEmpty = "V3939-REG-EMPTY-APPROVED";
      store(clsApprEmpty, [row(ID_A, "Nguyễn An")], []);
      const sidA = getRoster(clsApprEmpty)[0].studentId;
      sessionFeedbackRepo.upsert({
        classId: clsApprEmpty,
        sessionId: `${clsApprEmpty}_SESS_01`,
        studentId: sidA,
        status: "APPROVED",
        attendanceStatus: "PRESENT",
        finalText: "",
      });
      store(clsApprEmpty, [row(ID_A, "Nguyễn An")], [att(ID_A, "Nguyễn An", "LMS TEXT")], undefined, true);
      const fbA = sessionFeedbackRepo.findOne(clsApprEmpty, `${clsApprEmpty}_SESS_01`, sidA)!;
      assert.equal(fbA.status, "APPROVED", "Empty APPROVED regular feedback must NOT jump to VERIFIED");
      assert.equal(fbA.finalText, "");
    }
    console.log("  -> PASS Item 06.");

    // =========================================================================
    // 4. ITEM 07: All 5 Identity Guard gaps
    // =========================================================================
    console.log("4. [Item 07] Kiểm tra đủ 5 lỗ hổng Identity Guard (Public, DOM-DUP, PARTIAL, TRUNCATED, Tones)...");

    // 7a: syncClass must NOT fall back to Playwright when syncClassViaApi throws [Identity Guard]
    for (const scenario of ["CONFLICT", "DIFFERENT", "SINGLE", "CONTROL"] as const) {
      const cls = `V3939-PUBLIC-${scenario}`;
      const page = await browser.newPage({ serviceWorkers: "block" });
      const visibleRows =
        tr(ID_A, "Nguyễn An", true) +
        (scenario === "CONFLICT"
          ? tr(ID_A, "Nguyễn An", false)
          : scenario === "DIFFERENT"
            ? tr(ID_A, "Lê Bình", false)
            : "");
      const html = `<div id="class-comments-slot-carousel-0" class="active">Buổi học</div><table><tbody>${visibleRows}</tbody></table>`;
      await page.route("**/*", (route) => route.abort());
      await page.setContent(html);

      const apiRows =
        scenario === "CONTROL"
          ? [row(ID_A, "Nguyễn An", true)]
          : [row(ID_A, "Nguyễn An", true), row(ID_A, scenario === "CONFLICT" ? "Nguyễn An" : "Lê Bình", false)];
      const raw = {
        name: cls,
        id: ID_C,
        students: apiRows,
        slots: [{ index: 0, _id: "slot", studentAttendance: [] }],
      };

      let apiCalls = 0;
      let fallbackBrowserInvoked = false;
      const prevRead = process.env.MINDX_LMS_API_READ;
      process.env.MINDX_LMS_API_READ = "1";
      const restore: Array<() => void> = [];
      const stub = (obj: any, key: string, fn: any) => {
        const old = obj[key];
        obj[key] = fn;
        restore.push(() => {
          obj[key] = old;
        });
      };

      try {
        stub(lmsHttpClient, "findClassByCode", async () => ({ id: ID_C }));
        stub(lmsHttpClient, "getClassById", async () => {
          apiCalls++;
          return { clsPayload: raw };
        });
        stub(lmsHttpClient, "fetchMyTeacherScheduleSlotMap", async () => null);
        stub(BrowserManager, "getInstance", () => ({
          getPage: async () => {
            fallbackBrowserInvoked = true;
            return page;
          },
        }));
        stub(page, "url", () => "");
        stub(page, "waitForTimeout", async () => {});
        stub(authService, "ensureAuthenticated", async () => {});
        stub(LmsHelpers, "openClassDrawer", async () => {});
        stub(LmsHelpers, "switchDrawerTab", async () => {});

        const res = await ClassSyncer.syncClass(cls, { myScheduledSlotIds: [] });
        const actualRoster = getRoster(cls);
        const warnings = db
          .prepare("SELECT message FROM job_logs WHERE level = 'WARN' AND classId = ?")
          .all(cls);
        const errors = db
          .prepare("SELECT message FROM job_logs WHERE level = 'ERROR' AND classId = ?")
          .all(cls);

        assert.equal(apiCalls, 1, `${cls}: Must call API exactly once`);
        assert.equal(
          fallbackBrowserInvoked,
          false,
          `${cls}: Must NEVER fall back to Playwright browser`
        );
        assert.equal(warnings.length, 0, `${cls}: Must emit 0 fallback WARN logs`);
        if (scenario === "CONTROL") {
          assert.equal(res.success, true);
          assert.equal(actualRoster.length, 1);
        } else {
          assert.equal(res.success, false, `${cls}: Must fail closed`);
          assert.match(String(res.error || ""), /Identity Guard/i);
          assert.equal(actualRoster.length, 0, `${cls}: 0 DB writes on Identity Guard failure`);
          assert.ok(errors.length >= 1, `${cls}: Must log ERROR`);
        }
      } finally {
        for (const fn of restore.reverse()) fn();
        if (prevRead === undefined) delete process.env.MINDX_LMS_API_READ;
        else process.env.MINDX_LMS_API_READ = prevRead;
        await page.close();
      }
    }

    // 7b: scrapeStudents ALWAYS throws [Identity Guard] on duplicate DOM student IDs (same name or different)
    for (const reverse of [false, true]) {
      const cls = `V3939-DOM-DUP-${Number(reverse)}`;
      const rows = [tr(ID_A, "Nguyễn An", true), tr(ID_A, "Nguyễn An", false)];
      await assert.rejects(
        () => scrape(cls, (reverse ? [...rows].reverse() : rows).join("")),
        /Identity Guard/i,
        `${cls}: Duplicate DOM data-student-id with same name must throw [Identity Guard]`
      );
      assert.equal(getRoster(cls).length, 0);
    }
    await assert.rejects(
      () => scrape("V3939-DOM-DIFF", tr(ID_A, "Nguyễn An", true) + tr(ID_A, "Lê Bình", false)),
      /Identity Guard/i,
      "Duplicate DOM data-student-id with different names must throw [Identity Guard]"
    );

    // 7c: Partial GQL (empty student.id) & Truncated GQL (empty fullName / dropped bound DOM student)
    for (const incomplete of [false, true]) {
      const cls = `V3939-PARTIAL-${Number(incomplete)}`;
      studentRepo.upsert({
        classId: cls,
        studentId: ID_A,
        fullName: "Nguyễn An",
        lmsStudentId: ID_A,
        isActive: 1,
      });
      const dom = await scrape(cls, tr("", "Nguyễn An"));
      assert.throws(
        () => store(cls, [row("", incomplete ? "Nguyễn An" : "")], [], dom),
        /Identity Guard/i,
        `${cls}: Partial/unbound GQL roster must NOT bypass unbound [Identity Guard]`
      );
      const actual = getRoster(cls);
      assert.equal(actual.length, 1);
      assert.equal(actual[0].studentId, ID_A);
      assert.equal(actual[0].lmsStudentId, ID_A);
      assert.equal(actual[0].isActive, 1);
    }

    // Truncated GQL with crmId present and empty fullName
    {
      const cls = "V3939-TRUNCATED-EMPTY-NAME";
      store(cls, [row(ID_A, "Nguyễn An"), row(ID_B, "Lê Bình")], []);
      const dom = await scrape(cls, tr("", "Nguyễn An") + tr(ID_B, "Lê Bình"));
      assert.throws(
        () => store(cls, [row(ID_A, "Nguyễn An"), row(ID_B, "")], [], dom),
        /Identity Guard/i,
        "Truncated GQL with empty fullName must throw [Identity Guard] before SQLite tx"
      );
      const actual = getRoster(cls);
      assert.equal(actual.length, 2);
      assert.equal(
        actual.every((r) => r.isActive === 1),
        true,
        "Lê Bình must NEVER be deactivated when GQL roster is truncated"
      );
      // Direct API builder must also fail closed on crmId with empty fullName
      assert.throws(
        () =>
          ClassSyncer.buildStudentsFromGetClassById(
            { students: [row(ID_A, "Nguyễn An"), row(ID_B, "")] },
            cls
          ),
        /Identity Guard/i
      );
    }

    // Truncated GQL completely omitting a bound DOM student B
    {
      const cls = "V3939-TRUNCATED-OMITTED-BOUND";
      store(cls, [row(ID_A, "Nguyễn An"), row(ID_B, "Lê Bình")], []);
      const dom = await scrape(cls, tr("", "Nguyễn An") + tr(ID_B, "Lê Bình"));
      assert.throws(
        () => store(cls, [row(ID_A, "Nguyễn An")], [], dom),
        /Identity Guard/i,
        "GQL roster dropping a bound incoming DOM student must throw [Identity Guard]"
      );
      const actual = getRoster(cls);
      assert.equal(actual.length, 2);
      assert.equal(actual.every((r) => r.isActive === 1), true);
    }

    // 7d: Vietnamese diacritic guard in studentRepo.upsert (tones/AUDIT-K05-MISSING-ID)
    for (const mode of ["same-id", "missing-id", "different-id", "missing-id-unrelated"] as const) {
      const cls = `V3939-TONES-${mode.toUpperCase()}`;
      const initialName = "Nguyễn Hòa";
      const nextName = mode === "missing-id-unrelated" ? "Lê Bình" : "Nguyễn Hoa";
      store(cls, [row(ID_A, initialName)], []);
      const dom = await scrape(
        cls,
        tr(mode === "same-id" ? ID_A : mode === "different-id" ? ID_B : "", nextName)
      );
      let caught = "";
      try {
        store(cls, [], [], dom);
      } catch (e) {
        caught = String(e);
      }
      const actual = getRoster(cls);
      const original = actual.find((r) => r.lmsStudentId === ID_A);
      assert.ok(original, `${cls}: Original bound student row must exist`);
      if (mode === "same-id") {
        assert.equal(caught, "");
        assert.equal(original!.fullName, nextName, "same-id (K05) must allow diacritic correction");
      } else {
        assert.equal(
          original!.fullName,
          initialName,
          `${cls}: Must NOT overwrite '${initialName}' with '${nextName}'`
        );
        if (mode === "missing-id") {
          assert.match(caught, /Chặn gán lại mã định danh tạm thời/i);
        }
      }
    }

    // Direct studentRepo.upsert: NFC vs NFD / case / whitespace of identical Vietnamese name still allowed
    {
      const cls = "V3939-TONES-NFC";
      const sid = `STU_${cls}_NGUYEN_HOA`;
      studentRepo.upsert({
        classId: cls,
        studentId: sid,
        fullName: "Nguyễn Hòa",
        lmsStudentId: ID_A,
        isActive: 1,
      });
      // NFD decomposed + uppercase + extra spaces for the exact same Vietnamese name -> allowed
      const nfdSame = "  NGUYỄN   HÒA  ".normalize("NFD");
      studentRepo.upsert({
        classId: cls,
        studentId: sid,
        fullName: nfdSame,
        lmsStudentId: "",
        isActive: 1,
      });
      // Different tone ("Nguyễn Hoa") without matching lmsStudentId -> blocked!
      assert.throws(
        () =>
          studentRepo.upsert({
            classId: cls,
            studentId: sid,
            fullName: "Nguyễn Hoa",
            lmsStudentId: "",
            isActive: 1,
          }),
        /Chặn gán lại mã định danh tạm thời/i
      );
    }
    console.log("  -> PASS Item 07.");

    console.log("\n✅ ALL v3.9.39 SYNC & IDENTITY GUARD REGRESSION TESTS (Items 04, 05, 06, 07) PASSED!");
  } finally {
    await browser.close().catch(() => {});
    try {
      closeDb();
    } catch {}
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("❌ FAILED:", err);
  process.exit(1);
});
