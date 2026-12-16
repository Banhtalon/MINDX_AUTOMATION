/**
 * MINDX AUTOMATION BOT - AUDIT v3.9.40 REGRESSION SUITE FOR CLASS SYNC, S14 EVAL SYNC & VERIFIED DRIFT
 * Covers L08, L12, L13, L14, and L15 (100% isolated in `os.tmpdir()` — zero mutations to live `data/`):
 *
 * - L08 (`eval/*`, `manual/*` & S14 field matching + no fabricated boilerplate):
 *     Check ALL local Session 14 evaluation fields (`learnedFromMindx`, `suggestionsFromMindx`,
 *     `futureDirection`, `awardRanking`, `awardRankGrade`, `demoTotalScore`, `demoJudgeNote`,
 *     competency overrides) before treating a row as empty or matching LMS; never stamp
 *     hardcoded boilerplate strings under `VERIFIED`.
 * - L12 (`roster/bound`, `roster/unbound`, `roster/both-unbound`, `roster/wrong-name`,
 *     `roster/complete`, twins truncation, diacritic mismatch):
 *     Require 1-to-1 accounting in `reconciledFromGql` for EVERY incoming DOM student (both bound
 *     AND unbound), failing closed with `[Identity Guard]` BEFORE opening any SQLite transaction.
 * - L13 (`attendance/unknown-id`, `attendance/duplicate-unknown`, `attendance/duplicate-id`,
 *     `attendance/present`, `attendance/different-id-name`, order-independence):
 *     Exclude classmates whose name slug matches an unknown or duplicated unknown `crmId` row
 *     from inferred `ABSENT` (keeping unrelated classmates unaffected and preserving explicit matches).
 * - L14 (`attendance/unbound-accent`, `attendance/exact-name`, `attendance/exact-name-nfd`,
 *     `attendance/same-id`):
 *     Require exact Vietnamese diacritic match (`NFC` + whitespace collapse + `vi-VN` lowercase)
 *     in ID-less attendance fallback; mark accent-mismatched classmates ambiguous so they neither
 *     absorb the wrong comment nor become falsely inferred `ABSENT`.
 * - L15 (`verified/A`, `verified/B`, `verified/empty`, HTML/minimal empty, incomplete API payloads,
 *     and Checkpoint verified drift — Owner Option 1):
 *     Demote `VERIFIED -> DRAFT` while keeping local `finalText` 100% unchanged when LMS confirmed
 *     changed or confirmed empty; keep `VERIFIED` untouched on incomplete/partial API payloads and
 *     preserve `S1-02`/`F04` `ABSENT` attendance protection.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3940-sync-test-"));
const tempConfigDir = path.join(tempRoot, "config");
fs.mkdirSync(tempConfigDir, { recursive: true });

process.env.MINDX_DB_PATH = path.join(tempRoot, "mindx_v3940_sync.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";

const ID_A = "600000000000000000000001";
const ID_B = "600000000000000000000002";
const ID_C = "600000000000000000000003";

function sha256(text: string): string {
  return crypto.createHash("sha256").update(String(text || "").trim(), "utf8").digest("hex");
}

async function main() {
  const {
    closeDb,
    extractCheckpointCoreSnapshotHash,
    getDb,
    studentRepo,
    sessionFeedbackRepo,
    session14EvalRepo,
  } = await import("../src/lib/db/sqlite");
  const { ClassSyncer } = await import("../src/lib/playwright/sync-class");
  const { getDashboardTodayTodoCards } = await import("../src/lib/dashboard/today-tasks");
  const { saveRunningClasses } = await import("../src/lib/db/json-config");
  const { parseCheckpointDataJson } = await import("../src/lib/checkpoint/checkpoint-competency");
  const { COMPETENCY_AREA_SPECS } = await import("../src/lib/checkpoint/competency-specs");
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
    sessionNumber = 1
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
    });
  };

  const getFeedbacks = (cls: string) =>
    db
      .prepare(
        "SELECT studentId, attendanceStatus, status, finalText, verifiedAt, errorMessage FROM session_feedbacks WHERE classId = ? ORDER BY studentId"
      )
      .all(cls) as Array<{
      studentId: string;
      attendanceStatus: string;
      status: string;
      finalText: string;
      verifiedAt: string | null;
      errorMessage: string | null;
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

  const getDashboardCard = (cls: string, sessionNumber = 1) => {
    const now = Date.now();
    const dateStr = (days: number) =>
      new Date(now + days * 86400000).toISOString().slice(0, 10);
    saveRunningClasses([
      {
        classCode: cls,
        courseName: "Test",
        status: "Running",
        currentSessionNumber: sessionNumber,
        startDate: dateStr(0),
        endDate: dateStr(91),
      } as any,
    ]);
    db.prepare(
      "UPDATE classes_sessions SET date = ? WHERE classId = ? AND sessionNumber = ?"
    ).run(dateStr(0), cls, sessionNumber);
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
    // 1. L08: Session 14 Eval Sync — full field comparison & zero boilerplate
    // =========================================================================
    console.log("1. [L08] Kiểm tra đồng bộ Đánh giá Buổi 14 đủ mọi trường & không tự bịa văn mẫu...");
    const variants = [
      "same",
      "first-different",
      "suggestions",
      "future",
      "empty-first",
      "score",
      "no-letter",
    ] as const;

    for (const weekly of [true, false]) {
      for (const variant of variants) {
        const cls = `VT-C4K-JSA${180 + (weekly ? 0 : 30) + variants.indexOf(variant)}`;
        const roster = [row(ID_A, "Nguyễn An")];
        store(cls, roster, [], undefined, true, 14);
        const sid = getRoster(cls)[0].studentId;
        session14EvalRepo.getOrInit(cls, sid);
        session14EvalRepo.saveDraft({
          classId: cls,
          studentId: sid,
          learnedFromMindx:
            variant === "first-different" ? "A LOCAL" : variant === "empty-first" ? "" : "A",
          suggestionsFromMindx:
            variant === "suggestions" || variant === "empty-first" ? "B LOCAL" : "B",
          futureDirection: variant === "future" ? "C LOCAL" : "C",
          ...(variant === "score" ? { awardRanking: "Giải nhất", awardRankGrade: 5 } : {}),
        });
        const read = () => {
          const x = session14EvalRepo.findOne(cls, sid)!;
          return {
            status: x.status,
            learned: x.learnedFromMindx,
            suggestions: x.suggestionsFromMindx,
            future: x.futureDirection,
            awardRanking: x.awardRanking || "",
            awardRankGrade: x.awardRankGrade ?? null,
            verified: Boolean(x.verifiedAt),
          };
        };
        const before = read();
        assert.equal(before.status, "WAITING_APPROVAL", `${weekly ? "eval" : "manual"}/${variant}: seed`);

        const remote = variant === "no-letter" ? ["A"] : ["A", "B", "C"];
        const a: any = att(ID_A, "Nguyễn An", "A");
        a.commentByAreas = remote.map((content, i) => ({
          type: "CONTENT",
          content,
          commentAreaId: `area-${i + 1}`,
        }));
        store(cls, roster, [a], undefined, weekly, 14);
        const after = read();

        assert.equal(after.learned, before.learned, `${weekly ? "eval" : "manual"}/${variant}: learned preserved`);
        assert.equal(
          after.suggestions,
          before.suggestions,
          `${weekly ? "eval" : "manual"}/${variant}: suggestions preserved`
        );
        assert.equal(after.future, before.future, `${weekly ? "eval" : "manual"}/${variant}: future preserved`);
        assert.equal(
          after.awardRanking,
          before.awardRanking,
          `${weekly ? "eval" : "manual"}/${variant}: awardRanking preserved`
        );
        assert.equal(
          after.awardRankGrade,
          before.awardRankGrade,
          `${weekly ? "eval" : "manual"}/${variant}: awardRankGrade preserved`
        );

        if (weekly && variant === "same") {
          assert.equal(after.status, "VERIFIED", "eval/same must verify");
          assert.equal(after.verified, true);
        } else {
          assert.equal(
            after.status,
            "WAITING_APPROVAL",
            `${weekly ? "eval" : "manual"}/${variant} must stay WAITING_APPROVAL (not VERIFIED)`
          );
          assert.equal(after.verified, false);
        }
      }
    }

    // L08 extra: matching award ranking + grade DOES verify; mismatched grade stays WAITING_APPROVAL
    {
      const clsMatch = "VT-C4K-V3940-L08-AWARD-OK";
      store(clsMatch, [row(ID_A, "Nguyễn An")], [], undefined, true, 14);
      const sid = getRoster(clsMatch)[0].studentId;
      session14EvalRepo.getOrInit(clsMatch, sid);
      session14EvalRepo.saveDraft({
        classId: clsMatch,
        studentId: sid,
        learnedFromMindx: "A",
        suggestionsFromMindx: "B",
        futureDirection: "C",
        awardRanking: "Giải nhất",
        awardRankGrade: 5,
      });
      const aOk: any = att(ID_A, "Nguyễn An", "A");
      aOk.commentByAreas = [
        { type: "CONTENT", content: "A", commentAreaId: "area-1" },
        { type: "CONTENT", content: "B", commentAreaId: "area-2" },
        { type: "CONTENT", content: "C", commentAreaId: "area-3" },
        {
          type: "CONTENT",
          content: "<p>Xếp hạng: Giải nhất</p>",
          grade: 5,
          commentAreaId: "665e8440181e0e47f6c654c1",
        },
      ];
      store(clsMatch, [row(ID_A, "Nguyễn An")], [aOk], undefined, true, 14);
      assert.equal(
        session14EvalRepo.findOne(clsMatch, sid)?.status,
        "VERIFIED",
        "L08: matching awardRanking + awardRankGrade on LMS should promote to VERIFIED"
      );

      const clsWrongGrade = "VT-C4K-V3940-L08-AWARD-DIFFGRADE";
      store(clsWrongGrade, [row(ID_A, "Nguyễn An")], [], undefined, true, 14);
      const sid2 = getRoster(clsWrongGrade)[0].studentId;
      session14EvalRepo.getOrInit(clsWrongGrade, sid2);
      session14EvalRepo.saveDraft({
        classId: clsWrongGrade,
        studentId: sid2,
        learnedFromMindx: "A",
        suggestionsFromMindx: "B",
        futureDirection: "C",
        awardRanking: "Giải nhất",
        awardRankGrade: 5,
      });
      const aBad: any = att(ID_A, "Nguyễn An", "A");
      aBad.commentByAreas = [
        { type: "CONTENT", content: "A", commentAreaId: "area-1" },
        { type: "CONTENT", content: "B", commentAreaId: "area-2" },
        { type: "CONTENT", content: "C", commentAreaId: "area-3" },
        {
          type: "CONTENT",
          content: "<p>Xếp hạng: Giải nhất</p>",
          grade: 3,
          commentAreaId: "665e8440181e0e47f6c654c1",
        },
      ];
      store(clsWrongGrade, [row(ID_A, "Nguyễn An")], [aBad], undefined, true, 14);
      assert.equal(
        session14EvalRepo.findOne(clsWrongGrade, sid2)?.status,
        "WAITING_APPROVAL",
        "L08: mismatched awardRankGrade (5 vs 3) must NOT promote to VERIFIED"
      );
    }

    // L08 extra: local demoTotalScore / competency overrides without matching LMS DEMO/RATE areas stay WAITING_APPROVAL
    {
      const clsDemo = "VT-C4K-V3940-L08-DEMO";
      store(clsDemo, [row(ID_A, "Nguyễn An")], [], undefined, true, 14);
      const sid = getRoster(clsDemo)[0].studentId;
      session14EvalRepo.getOrInit(clsDemo, sid);
      session14EvalRepo.saveDraft({
        classId: clsDemo,
        studentId: sid,
        demoScores: {
          algorithm: 1.5,
          creativity: 1.0,
          communication: 0.5,
          problemSolving: 1.0,
          computerSkills: 0.5,
        },
        learnedFromMindx: "A",
        suggestionsFromMindx: "B",
        futureDirection: "C",
      });
      const aNoDemo: any = att(ID_A, "Nguyễn An", "A");
      aNoDemo.commentByAreas = [
        { type: "CONTENT", content: "A", commentAreaId: "area-1" },
        { type: "CONTENT", content: "B", commentAreaId: "area-2" },
        { type: "CONTENT", content: "C", commentAreaId: "area-3" },
      ];
      store(clsDemo, [row(ID_A, "Nguyễn An")], [aNoDemo], undefined, true, 14);
      assert.equal(
        session14EvalRepo.findOne(clsDemo, sid)?.status,
        "WAITING_APPROVAL",
        "L08: local demoTotalScore > 0 without matching LMS DEMO grade must NOT promote to VERIFIED"
      );

      // Now include matching DEMO grade -> promotes to VERIFIED
      aNoDemo.commentByAreas.push({ type: "DEMO", grade: 4.5, commentAreaId: "demo-1" });
      store(clsDemo, [row(ID_A, "Nguyễn An")], [aNoDemo], undefined, true, 14);
      assert.equal(
        session14EvalRepo.findOne(clsDemo, sid)?.status,
        "VERIFIED",
        "L08: matching LMS DEMO grade promotes to VERIFIED"
      );
    }

    // L08 extra: fresh LMS sync MUST NOT invent boilerplate strings for missing suggestions/future
    // and MUST NOT stamp a single legacy CONTENT area as VERIFIED (v3.9.41 P1.1 stricter guard)
    {
      const clsFresh = "VT-C4K-V3940-L08-NOBOILER";
      const aOneArea: any = att(ID_A, "Nguyễn An", "ONLY PART 1");
      aOneArea.commentByAreas = [{ type: "CONTENT", content: "ONLY PART 1", commentAreaId: "area-1" }];
      store(clsFresh, [row(ID_A, "Nguyễn An")], [aOneArea], undefined, true, 14);
      const sid = getRoster(clsFresh)[0].studentId;
      const ev = session14EvalRepo.findOne(clsFresh, sid)!;
      assert.equal(
        ev.status,
        "DRAFT",
        "L08/P1.1: single CONTENT area without full 3-part letter must stay DRAFT, not VERIFIED"
      );
      assert.equal(ev.verifiedAt, null, "L08/P1.1: incomplete 1-part S14 letter must NOT have verifiedAt");
      assert.equal(ev.learnedFromMindx, "ONLY PART 1");
      assert.equal(ev.suggestionsFromMindx, "", "L08: must NOT fabricate boilerplate suggestionsFromMindx");
      assert.equal(ev.futureDirection, "", "L08: must NOT fabricate boilerplate futureDirection");
    }
    console.log("  -> PASS L08.");

    // =========================================================================
    // 2. L12: 1-to-1 DOM vs GQL Roster Reconciliation (bound + unbound + twins + tones)
    // =========================================================================
    console.log("2. [L12] Kiểm tra đối chiếu 1-1 danh sách DOM vs API (bound/unbound/both-unbound/wrong-name/complete/twins/tones)...");
    for (const v of ["bound", "unbound", "both-unbound", "complete", "wrong-name"] as const) {
      const cls = `R-${v.toUpperCase()}`;
      const rows = [row(ID_A, "Nguyễn An"), row(ID_B, "Lê Bình")];
      store(cls, rows, []);
      const dom = await scrape(
        cls,
        tr(v === "bound" || v === "both-unbound" ? "" : ID_A, "Nguyễn An") +
          tr(v === "bound" ? ID_B : "", "Lê Bình")
      );
      const before = getRoster(cls);
      let err = "";
      try {
        store(
          cls,
          v === "complete"
            ? rows
            : v === "wrong-name"
              ? [rows[0], row(ID_C, "Trần Chi")]
              : rows.slice(0, 1),
          [],
          dom,
          true,
          2
        );
      } catch (e) {
        err = String(e);
      }
      const after = getRoster(cls);
      assert.deepEqual(after, before, `roster/${v}: existing roster must remain intact`);
      if (v === "complete") {
        assert.equal(err, "", "roster/complete must succeed with no error");
      } else {
        assert.match(err, /Identity Guard/i, `roster/${v}: must fail closed with [Identity Guard]`);
        const sess2Count = (
          db
            .prepare("SELECT COUNT(*) as c FROM classes_sessions WHERE classId = ? AND sessionNumber = 2")
            .get(cls) as { c: number }
        ).c;
        assert.equal(sess2Count, 0, `roster/${v}: must abort BEFORE SQLite transaction (0 session writes)`);
      }
    }

    // L12 extra: 1 bound + 1 unbound same-name DOM rows vs single GQL row must fail closed (1-to-1 claiming)
    {
      const cls = "R-TWINS-TRUNC";
      const rows = [row(ID_A, "Nguyễn An"), row(ID_B, "Nguyễn An")];
      store(cls, rows, []);
      const before = getRoster(cls);
      const dom = await scrape(cls, tr(ID_A, "Nguyễn An") + tr("", "Nguyễn An"));
      assert.throws(
        () => store(cls, [row(ID_A, "Nguyễn An")], [], dom, true, 2),
        /Identity Guard/i,
        "L12: 1 bound + 1 unbound same-name DOM rows vs 1 GQL row must fail closed"
      );
      assert.deepEqual(getRoster(cls), before);
    }

    // L12 extra: diacritic mismatch between unbound DOM ("Nguyễn Hoa") and GQL ("Nguyễn Hòa") must fail closed
    {
      const cls = "R-TONE-MISMATCH";
      store(cls, [row(ID_A, "Nguyễn Hòa")], []);
      const before = getRoster(cls);
      const dom = await scrape(cls, tr("", "Nguyễn Hoa"));
      assert.throws(
        () => store(cls, [row(ID_A, "Nguyễn Hòa")], [], dom, true, 2),
        /Identity Guard/i,
        "L12: unbound DOM 'Nguyễn Hoa' must NOT silently match GQL 'Nguyễn Hòa'"
      );
      assert.deepEqual(getRoster(cls), before);
    }
    console.log("  -> PASS L12.");

    // =========================================================================
    // 3. L13 & L14: Attendance unknown-id / duplicate-unknown / unbound-accent / exact-name
    // =========================================================================
    console.log("3. [L13 & L14] Kiểm tra điểm danh unknown-id, duplicate-unknown, unbound-accent & exact-name...");
    for (const variant of [
      "present",
      "unknown-id",
      "duplicate-unknown",
      "unbound-accent",
      "exact-name",
      "same-id",
      "duplicate-id",
      "different-id-name",
    ] as const) {
      for (const reverse of [false, true]) {
        const cls = `CTRL-${variant.toUpperCase()}-${Number(reverse)}`;
        const A = "Nguyễn Hòa";
        const B = "Lê Bình";
        const t = att(ID_C, A, "", "PRESENT");
        const map: Record<string, any[]> = {
          present: [att(ID_A, A, "", "PRESENT")],
          "unknown-id": [t],
          "duplicate-unknown": [t, t],
          "unbound-accent": [att("", "Nguyễn Hoa", "NOT FOR HOA")],
          "exact-name": [att("", A, "FOR HOA")],
          "same-id": [att(ID_A, A, "FOR HOA")],
          "duplicate-id": [att(ID_A, A, "X"), att(ID_A, A, "Y")],
          "different-id-name": [att(ID_C, "Trần Chi", "", "PRESENT")],
        };
        const rows = [row(ID_A, A), row(ID_B, B)];
        store(cls, rows, [], undefined, true, 1);
        const list = [att(ID_B, B, "B OK"), ...map[variant]];
        store(cls, rows, reverse ? [...list].reverse() : list, undefined, true, 1);

        const fbs = getFeedbacks(cls);
        const fbHoa = fbs.filter((x) => x.studentId.endsWith("_NGUYEN_HOA"));
        const card = getDashboardCard(cls, 1);

        if (variant === "same-id" || variant === "exact-name") {
          assert.equal(fbHoa.length, 1, `${cls}: must match Nguyễn Hòa`);
          assert.equal(fbHoa[0].status, "VERIFIED");
          assert.equal(fbHoa[0].finalText, "FOR HOA");
          assert.equal(card?.allDone, true);
        } else if (variant === "different-id-name") {
          // Unrelated student name "Trần Chi" does not protect "Nguyễn Hòa" -> OBSERVE behavior preserved
          assert.equal(fbHoa.length, 1);
          assert.equal(fbHoa[0].attendanceStatus, "ABSENT");
          assert.equal(card?.allDone, true);
        } else if (variant === "unbound-accent") {
          assert.equal(card?.allDone, false, `${cls}: Dashboard must report allDone=false`);
          assert.equal(
            fbHoa.some((x) => x.status === "VERIFIED" || x.finalText === "NOT FOR HOA"),
            false,
            `${cls}: must NEVER attach 'NOT FOR HOA' to 'Nguyễn Hòa'`
          );
          assert.equal(
            fbHoa.some((x) => x.attendanceStatus === "ABSENT"),
            false,
            `${cls}: must NEVER infer ABSENT for accent-mismatched 'Nguyễn Hòa'`
          );
        } else {
          // present, unknown-id, duplicate-unknown, duplicate-id
          assert.equal(card?.allDone, false, `${cls}: Dashboard must report allDone=false`);
          assert.equal(
            fbHoa.some((x) => x.attendanceStatus === "ABSENT"),
            false,
            `${cls}: must NEVER mark 'Nguyễn Hòa' ABSENT`
          );
        }
      }
    }

    // L13 extra: unknown crmId row alongside valid explicit crmId row for same student (order-independent!)
    for (const reverse of [false, true]) {
      const cls = `L13-UNKNOWN-PLUS-REAL-${Number(reverse)}`;
      const rows = [row(ID_A, "Nguyễn Hòa")];
      store(cls, rows, [], undefined, true, 1);
      const list = [
        att(ID_C, "Nguyễn Hòa", "STRAY UNKNOWN", "ATTENDED"),
        att(ID_A, "Nguyễn Hòa", "REAL COMMENT", "ATTENDED"),
      ];
      store(cls, rows, reverse ? [...list].reverse() : list, undefined, true, 1);
      const fbs = getFeedbacks(cls);
      assert.equal(fbs.length, 1);
      assert.equal(fbs[0].status, "VERIFIED");
      assert.equal(fbs[0].finalText, "REAL COMMENT");
    }

    // L14 extra: NFD + case + extra whitespace of exact Vietnamese name still matches; Session 14 also protected
    {
      const clsNfd = "L14-EXACT-NFD";
      const rows = [row(ID_A, "Nguyễn Hòa")];
      store(clsNfd, rows, [], undefined, true, 1);
      const nfdName = "  NGUYỄN   HÒA  ".normalize("NFD");
      store(clsNfd, rows, [att("", nfdName, "NFD MATCH OK")], undefined, true, 1);
      const fb = getFeedbacks(clsNfd)[0];
      assert.equal(fb?.status, "VERIFIED");
      assert.equal(fb?.finalText, "NFD MATCH OK");

      const clsS14 = "L14-S14-ACCENT";
      store(clsS14, [row(ID_A, "Nguyễn Hòa"), row(ID_B, "Lê Bình")], [], undefined, true, 14);
      store(
        clsS14,
        [row(ID_A, "Nguyễn Hòa"), row(ID_B, "Lê Bình")],
        [att(ID_B, "Lê Bình", "B S14 OK"), att("", "Nguyễn Hoa", "WRONG S14")],
        undefined,
        true,
        14
      );
      const sidHoa = getRoster(clsS14).find((r) => r.lmsStudentId === ID_A)!.studentId;
      assert.equal(
        session14EvalRepo.findOne(clsS14, sidHoa),
        undefined,
        "L14: accent-mismatched ID-less row must NOT leak into Session 14 evaluation"
      );
    }
    console.log("  -> PASS L13 & L14.");

    // =========================================================================
    // 4. L15: Verified Drift (Owner Option 1 — Regular & Checkpoint + Incomplete API)
    // =========================================================================
    console.log("4. [L15] Kiểm tra Verified Drift Phương án 1 (thường + Checkpoint + phân biệt trống vs API thiếu)...");

    // 4a. Regular session: verified/A, verified/B, verified/empty (both weekly=true and manual=false)
    for (const prefer of [true, false]) {
      for (const [i, text] of ["A", "B", ""].entries()) {
        const cls = `REG-${Number(prefer)}-${i}`;
        store(cls, [row(ID_A)], [att(ID_A, "Nguyễn An", "A")], undefined, true, 1);
        const before = getFeedbacks(cls);
        assert.equal(before[0].status, "VERIFIED");
        assert.equal(before[0].finalText, "A");

        store(cls, [row(ID_A)], [att(ID_A, "Nguyễn An", text)], undefined, prefer, 1);
        const after = getFeedbacks(cls);
        const card = getDashboardCard(cls, 1);

        assert.equal(after.length, 1);
        assert.equal(after[0].finalText, "A", `${cls}: MUST keep local finalText 'A' 100% untouched`);
        if (text === "A") {
          assert.equal(after[0].status, "VERIFIED");
          assert.ok(after[0].verifiedAt);
          assert.equal(card?.allDone, true);
        } else {
          assert.equal(after[0].status, "DRAFT", `${cls}: MUST demote VERIFIED -> DRAFT`);
          assert.equal(after[0].verifiedAt, null, `${cls}: MUST clear verifiedAt`);
          assert.ok(
            String(after[0].errorMessage || "").length > 0,
            `${cls}: MUST record clear drift errorMessage`
          );
          assert.equal(card?.allDone, false, `${cls}: Dashboard must return allDone=false`);
        }
      }
    }

    // 4b. Confirmed empty HTML / minimal query vs Incomplete API payloads (omitted / null / null commentByAreas)
    {
      const confirmedEmptyCases: Array<{ label: string; payload: any }> = [
        {
          label: "html-empty",
          payload: {
            student: { id: ID_A, fullName: "Nguyễn An" },
            status: "ATTENDED",
            comment: "<p><br></p>",
            commentByAreas: [{ type: "CONTENT", content: "<p>&nbsp;</p>", commentAreaId: "area-1" }],
          },
        },
        {
          label: "minimal-empty-string",
          payload: {
            student: { id: ID_A, fullName: "Nguyễn An" },
            status: "ATTENDED",
            comment: "",
          },
        },
        {
          label: "areas-only-empty-array",
          payload: {
            student: { id: ID_A, fullName: "Nguyễn An" },
            status: "ATTENDED",
            commentByAreas: [],
          },
        },
      ];
      for (const tc of confirmedEmptyCases) {
        const cls = `L15-EMPTY-${tc.label.toUpperCase()}`;
        store(cls, [row(ID_A)], [att(ID_A, "Nguyễn An", "A")], undefined, true, 1);
        store(cls, [row(ID_A)], [tc.payload], undefined, true, 1);
        const after = getFeedbacks(cls)[0];
        assert.equal(after.status, "DRAFT", `${cls}: confirmed empty must demote to DRAFT`);
        assert.equal(after.finalText, "A", `${cls}: local finalText must be preserved`);
        assert.equal(after.verifiedAt, null);
        assert.equal(getDashboardCard(cls, 1)?.allDone, false);
      }

      const incompleteCases: Array<{ label: string; payload: any }> = [
        {
          label: "omitted-both",
          payload: {
            student: { id: ID_A, fullName: "Nguyễn An" },
            status: "ATTENDED",
          },
        },
        {
          label: "null-both",
          payload: {
            student: { id: ID_A, fullName: "Nguyễn An" },
            status: "ATTENDED",
            comment: null,
            commentByAreas: null,
          },
        },
        {
          label: "null-comment-no-areas",
          payload: {
            student: { id: ID_A, fullName: "Nguyễn An" },
            status: "ATTENDED",
            comment: null,
          },
        },
        {
          label: "empty-comment-null-areas",
          payload: {
            student: { id: ID_A, fullName: "Nguyễn An" },
            status: "ATTENDED",
            comment: "",
            commentByAreas: null,
          },
        },
        {
          label: "null-comment-empty-areas",
          payload: {
            student: { id: ID_A, fullName: "Nguyễn An" },
            status: "ATTENDED",
            comment: null,
            commentByAreas: [],
          },
        },
        {
          label: "null-area-content",
          payload: {
            student: { id: ID_A, fullName: "Nguyễn An" },
            status: "ATTENDED",
            comment: "",
            commentByAreas: [{ type: "CONTENT", content: null, commentAreaId: "area-1" }],
          },
        },
      ];
      for (const tc of incompleteCases) {
        const cls = `L15-INCOMPLETE-${tc.label.toUpperCase()}`;
        store(cls, [row(ID_A)], [att(ID_A, "Nguyễn An", "A")], undefined, true, 1);
        store(cls, [row(ID_A)], [tc.payload], undefined, true, 1);
        const after = getFeedbacks(cls)[0];
        assert.equal(
          after.status,
          "VERIFIED",
          `${cls}: incomplete API payload must keep VERIFIED untouched`
        );
        assert.equal(after.finalText, "A");
        assert.ok(after.verifiedAt);
        assert.equal(getDashboardCard(cls, 1)?.allDone, true);
      }
    }

    // 4c. Checkpoint (Session 5) L15: same -> VERIFIED, changed -> DRAFT, confirmed empty -> DRAFT, incomplete -> VERIFIED
    {
      const comp9 = {
        knowledgeSelfStudy: 4,
        knowledgeInClass: 4,
        skillCommunication: 4,
        skillComputerUse: 4,
        skillProblemSolving: 4,
        skillCreativity: 4,
        skillComputational: 4,
        attitudeHomework: 4,
        attitudeInClass: 4,
      };
      const rateAreas = COMPETENCY_AREA_SPECS.map((sp) => ({
        type: "RATE",
        commentAreaId: sp.commentAreaId,
        grade: 4,
      }));
      const cpLocalText =
        "📊 **Kết quả Checkpoint 1:** Lý thuyết **4.0/5.0** | Thực hành **4.5/5.0** | Điểm năng lực **4.00/5.0**\n- **Điểm mạnh của học viên:** Bản cục bộ A.";

      const seedCpVerified = (cls: string) => {
        store(cls, [row(ID_A, "Nguyễn An")], [], undefined, true, 5);
        const sid = getRoster(cls)[0].studentId;
        const cpCore = {
          cpStage: 1 as const,
          theoryScore: 4.0,
          practiceScore: 4.5,
          competencyScores: comp9,
        };
        sessionFeedbackRepo.upsert({
          classId: cls,
          sessionId: `${cls}_SESS_05`,
          studentId: sid,
          attendanceStatus: "PRESENT",
          finalText: cpLocalText,
          contentHash: sha256(cpLocalText),
          status: "VERIFIED",
          verifiedAt: "2026-12-16 08:00:00",
          checkpointDataJson: JSON.stringify({
            ...cpCore,
            isRobotics: false,
            slotTheoryScore: 4.0,
            slotPracticeScore: 4.5,
            competencyAverage: 4.0,
            lmsCompetencyScores: comp9,
            approvedSnapshotHash: extractCheckpointCoreSnapshotHash(JSON.stringify(cpCore)),
          }),
        });
        return sid;
      };

      // CP same
      const clsCpSame = "VT-C4K-V3940CP-SAME";
      const sidSame = seedCpVerified(clsCpSame);
      store(
        clsCpSame,
        [row(ID_A, "Nguyễn An")],
        [
          {
            student: { id: ID_A, fullName: "Nguyễn An" },
            status: "ATTENDED",
            comment: cpLocalText,
            commentByAreas: [
              { type: "CHECKPOINT", checkpoint: { checkpointScore: 4.0, practiceScore: 4.5 } },
              { type: "CONTENT", content: `<p>${cpLocalText}</p>`, commentAreaId: "area-1" },
              ...rateAreas,
            ],
          },
        ],
        undefined,
        true,
        5
      );
      const fbSame = sessionFeedbackRepo.findOne(clsCpSame, `${clsCpSame}_SESS_05`, sidSame)!;
      assert.equal(fbSame.status, "VERIFIED");
      assert.equal(fbSame.finalText, cpLocalText);

      // CP changed on LMS (scores same, comment changed to B)
      const clsCpChanged = "VT-C4K-V3940CP-CHANGED";
      const sidChanged = seedCpVerified(clsCpChanged);
      store(
        clsCpChanged,
        [row(ID_A, "Nguyễn An")],
        [
          {
            student: { id: ID_A, fullName: "Nguyễn An" },
            status: "ATTENDED",
            comment: "Nhận xét B khác trên LMS",
            commentByAreas: [
              { type: "CHECKPOINT", checkpoint: { checkpointScore: 4.0, practiceScore: 4.5 } },
              { type: "CONTENT", content: "<p>Nhận xét B khác trên LMS</p>", commentAreaId: "area-1" },
              ...rateAreas,
            ],
          },
        ],
        undefined,
        true,
        5
      );
      const fbChanged = sessionFeedbackRepo.findOne(clsCpChanged, `${clsCpChanged}_SESS_05`, sidChanged)!;
      assert.equal(fbChanged.status, "DRAFT", "CP verified/B must demote VERIFIED -> DRAFT");
      assert.equal(fbChanged.finalText, cpLocalText, "CP verified/B must preserve local finalText");
      assert.equal(fbChanged.verifiedAt, null);
      assert.equal(parseCheckpointDataJson(fbChanged.checkpointDataJson)?.approvedSnapshotHash ?? null, null);
      assert.ok(String(fbChanged.errorMessage || "").length > 0);
      assert.equal(getDashboardCard(clsCpChanged, 5)?.allDone, false);

      // CP confirmed empty on LMS
      const clsCpEmpty = "VT-C4K-V3940CP-EMPTY";
      const sidEmpty = seedCpVerified(clsCpEmpty);
      store(
        clsCpEmpty,
        [row(ID_A, "Nguyễn An")],
        [
          {
            student: { id: ID_A, fullName: "Nguyễn An" },
            status: "ATTENDED",
            comment: "",
            commentByAreas: [
              { type: "CHECKPOINT", checkpoint: { checkpointScore: 4.0, practiceScore: 4.5 } },
              ...rateAreas,
            ],
          },
        ],
        undefined,
        true,
        5
      );
      const fbEmpty = sessionFeedbackRepo.findOne(clsCpEmpty, `${clsCpEmpty}_SESS_05`, sidEmpty)!;
      assert.equal(fbEmpty.status, "DRAFT", "CP verified/empty must demote VERIFIED -> DRAFT");
      assert.equal(fbEmpty.finalText, cpLocalText, "CP verified/empty must preserve local finalText");
      assert.equal(fbEmpty.verifiedAt, null);
      assert.equal(parseCheckpointDataJson(fbEmpty.checkpointDataJson)?.approvedSnapshotHash ?? null, null);
      assert.equal(getDashboardCard(clsCpEmpty, 5)?.allDone, false);

      // CP incomplete API payload -> stays VERIFIED
      const clsCpInc = "VT-C4K-V3940CP-INCOMPLETE";
      const sidInc = seedCpVerified(clsCpInc);
      store(
        clsCpInc,
        [row(ID_A, "Nguyễn An")],
        [
          {
            student: { id: ID_A, fullName: "Nguyễn An" },
            status: "ATTENDED",
            comment: null,
            commentByAreas: null,
          },
        ],
        undefined,
        true,
        5
      );
      const fbInc = sessionFeedbackRepo.findOne(clsCpInc, `${clsCpInc}_SESS_05`, sidInc)!;
      assert.equal(fbInc.status, "VERIFIED", "CP incomplete API payload must keep VERIFIED untouched");
      assert.equal(fbInc.finalText, cpLocalText);
    }
    console.log("  -> PASS L15.");

    console.log(
      "\n✅ ALL v3.9.40 SYNC, S14 EVAL & VERIFIED DRIFT REGRESSION TESTS (L08, L12, L13, L14, L15) PASSED!"
    );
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
