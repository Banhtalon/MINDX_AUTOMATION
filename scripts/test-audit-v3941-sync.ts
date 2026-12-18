/**
 * MINDX AUTOMATION BOT - AUDIT v3.9.41 REGRESSION SUITE FOR SESSION 14 STUDENT LETTERS SYNC & L15 EDGE CASES
 * 100% isolated in `os.tmpdir()` — zero touches to live `data/`, zero external network calls.
 *
 * Covers:
 * 1. [Req #1] `LMS_FIND_STUDENT_LETTERS_BY_CLASS_QUERY` & `lmsHttpClient.findStudentLettersByClass`:
 *    - Parameterized pagination (`pageIndex`, `itemsPerPage`), deduplication, server page-cap continuation,
 *      empty class, GraphQL schema fallback chain (`pagination.total` -> `total` -> no total -> minimal),
 *      `COMPLETE` vs `INCOMPLETE` (maxPages cap, early empty page < total, repeated stuck page) vs
 *      `ERROR` (GraphQL error, HTTP non-200, missing/non-array `data`, thrown network error, empty classId),
 *      and backward compatibility with `admin-lms-scanner.ts` (`lettersRes.letters || []`).
 * 2. [P1.1 · L08] `repro40/extra` Session 14 cases + Strict Award Matching:
 *    - `ONLYRANK` (fresh & existing draft), `MIDDLE` (`[A, "", C, rank]`), `CHANGE` (`A/B/C -> A/B2/C`),
 *      `CORRECT`, `CORRECT-PREFIX`, `CORRECT-ROBOTICS`, `WRONG` (`"Không đạt Giải nhất"`),
 *      `WRONG-CHUA`, `WRONG-HUY`, `WRONG-PROSE`, `NO` (`"Giải nhì"`).
 * 3. [P1.1 · L08 + Req #2] Real `studentLetters` 5-State Contract, Manager-Locked `APPROVED` & API-Gating:
 *    - 5 states (award-only, full match, drifted/inconsistent/duplicate/cross-class, ERROR/INCOMPLETE/UNAVAILABLE
 *      no-bulk-demote, COMPLETE confirmed-deleted demotion).
 *    - Manager-locked `APPROVED`: matching `approvedContent === content` (or empty fallback) vs
 *      `approvedContent !== content` vs `approvedContent === content !== macros` vs local draft differing.
 *    - Non-`APPROVED` `content` contradicting `macros` (edited outside macros) and explicit empty `content`.
 *    - `syncClassViaApi` calls `findStudentLettersByClass` ONLY when class has a Session 14 slot.
 * 4. [Round-Trip] Full `uploadSession14EvalViaApi -> ClassSyncer.syncClass -> drift / manager-locked APPROVED -> re-submit`
 *    against a local `127.0.0.1` mock LMS GraphQL server speaking real MindX LMS Session 14 schemas.
 * 5. [P2.4 · L15] ALL 4 edge cases (`repro40/extra` & `repro40/cp`):
 *    - (a) `noType`, `noType+emptyComment`, `rateOnly`, `missing` vs `empty`.
 *    - (b) `outerChanged` -> `DRAFT` (never `APPROVED`, `contentHash = ""`) vs `outerSame` -> `APPROVED`.
 *    - (c) Checkpoint `combo 4` & `combo 3` (score 4->3 + text changed): both `DRAFT`, both preserve
 *          `finalText === cpLocalText` 100% untouched, both clear stale `contentHash` & `approvedSnapshotHash`.
 *    - (d) `ABSENT` consistency: `ABSENT + empty` preserves `VERIFIED`/`APPROVED` (`S1-02`/`F04`),
 *          `ABSENT + non-empty different` demotes to `DRAFT`, clears `contentHash`, preserves local text,
 *          and updates `attendanceStatus` to `ABSENT` unless manually locked (`absent`, `AB-ABSENT`, `AB-ATTENDED`, Checkpoint).
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3941-sync-test-"));
const tempConfigDir = path.join(tempRoot, "config");
fs.mkdirSync(tempConfigDir, { recursive: true });

process.env.MINDX_DB_PATH = path.join(tempRoot, "mindx_v3941_sync.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";
process.env.MINDX_LMS_API_READ = "true";
process.env.LMS_USERNAME = "teacher_v3941@mindx.edu.vn";
process.env.LMS_PASSWORD = "test_password_v3941";

const ID_A = "600000000000000000000001";
const ID_B = "600000000000000000000002";
const ID_C = "600000000000000000000003";
const LMS_CLASS_ID_MAIN = "650000000000000000000101";
const LMS_CLASS_ID_OTHER = "650000000000000000000999";

function sha256(text: string): string {
  return crypto.createHash("sha256").update(String(text || "").trim(), "utf8").digest("hex");
}

function makeFakeJwt(expOffsetSec = 3600): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + expOffsetSec, sub: "teacher_v3941" })
  ).toString("base64url");
  return `${header}.${payload}.sig`;
}

function makeStudentLetter(params: {
  id: string;
  studentId: string;
  classId?: string;
  status?: string;
  learned: string;
  suggestions: string;
  future: string;
  content?: string;
  approvedContent?: string;
  omitContent?: boolean;
}) {
  const defaultContent = `<div><p>${params.learned}</p><p>${params.suggestions}</p><p>${params.future}</p></div>`;
  const rec: any = {
    id: params.id,
    studentId: params.studentId,
    ...(params.classId !== undefined ? { classId: params.classId } : {}),
    status: params.status ?? "PENDING",
    ...(params.omitContent ? {} : { content: params.content ?? defaultContent }),
    ...(params.approvedContent !== undefined ? { approvedContent: params.approvedContent } : {}),
    macros: [
      { key: "@learnedFromMindx", value: `<p>${params.learned}</p>` },
      { key: "@suggestionsFromMindx", value: `<p>${params.suggestions}</p>` },
      { key: "@futureDirection", value: `<p>${params.future}</p>` },
    ],
  };
  return rec;
}

async function main() {
  const {
    closeDb,
    extractCheckpointCoreSnapshotHash,
    formatRoboticsAwardRankingHtmlForLms,
    getDb,
    sessionFeedbackRepo,
    session14EvalRepo,
  } = await import("../src/lib/db/sqlite");
  const { ClassSyncer } = await import("../src/lib/playwright/sync-class");
  const { LMS_FIND_STUDENT_LETTERS_BY_CLASS_QUERY } = await import(
    "../src/lib/lms/lms-graphql-queries"
  );
  const { lmsHttpClient, setLmsHttpTransportForTest } = await import(
    "../src/lib/lms/lms-http-client"
  );
  const { uploadSession14EvalViaApi } = await import("../src/lib/lms/lms-write-client");
  const { getDashboardTodayTodoCards } = await import("../src/lib/dashboard/today-tasks");
  const { saveRunningClasses } = await import("../src/lib/db/json-config");
  const { parseCheckpointDataJson } = await import("../src/lib/checkpoint/checkpoint-competency");
  const { COMPETENCY_AREA_SPECS } = await import("../src/lib/checkpoint/competency-specs");

  const db = getDb();

  // Seed a cached TEACHER token so `lmsHttpClient.gql` never attempts live Firebase login
  const seedFakeTeacherToken = () => {
    const fakeToken = makeFakeJwt(7200);
    (lmsHttpClient as any).getValidTokenRecord = async () => ({
      idToken: fakeToken,
      refreshToken: "refresh_v3941",
      expiresAtMs: Date.now() + 7200 * 1000,
      firebaseApiKey: "fake_api_key",
      username: "teacher_v3941@mindx.edu.vn",
    });
  };
  seedFakeTeacherToken();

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
    opts?: {
      dom?: any[];
      preferLmsVerified?: boolean;
      sessionNumber?: number;
      studentLetters?: any[];
      studentLettersStatus?: "COMPLETE" | "INCOMPLETE" | "ERROR" | "UNAVAILABLE";
      syncedLmsClassId?: string;
      forceEmptySlot?: boolean;
    }
  ) => {
    const sessionNumber = opts?.sessionNumber ?? 1;
    const preferLmsVerified = opts?.preferLmsVerified ?? true;
    const sessionId = `${classId}_SESS_${String(sessionNumber).padStart(2, "0")}`;
    const raw = {
      id: opts?.syncedLmsClassId || LMS_CLASS_ID_MAIN,
      students: rosterRows,
      slots:
        atts.length > 0 || opts?.forceEmptySlot
          ? [
              {
                index: sessionNumber - 1,
                _id: `slot-${sessionNumber}`,
                studentAttendance: atts.map((a, i) => ({ ...a, _id: `att-${i}` })),
              },
            ]
          : [],
    };
    const students = opts?.dom ?? ClassSyncer.buildStudentsFromGetClassById(raw, classId);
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
      syncedLmsClassId: opts?.syncedLmsClassId || LMS_CLASS_ID_MAIN,
      shouldSyncCompletion: true,
      preferLmsVerified,
      ...(opts?.studentLetters !== undefined ? { studentLetters: opts.studentLetters } : {}),
      ...(opts?.studentLettersStatus !== undefined
        ? { studentLettersStatus: opts.studentLettersStatus }
        : {}),
    });
  };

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

  const getFeedbacks = (cls: string) =>
    db
      .prepare(
        "SELECT studentId, attendanceStatus, status, finalText, contentHash, verifiedAt, errorMessage FROM session_feedbacks WHERE classId = ? ORDER BY studentId"
      )
      .all(cls) as Array<{
      studentId: string;
      attendanceStatus: string;
      status: string;
      finalText: string;
      contentHash: string;
      verifiedAt: string | null;
      errorMessage: string | null;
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

  const jsonResp = (payload: any, status = 200) => ({
    status,
    headers: { "content-type": "application/json" },
    body: Buffer.from(JSON.stringify(payload), "utf8"),
  });

  try {
    // =========================================================================
    // 1. Req #1: findStudentLettersByClass pagination, schema fallback & COMPLETE/INCOMPLETE/ERROR
    // =========================================================================
    console.log("1. [Req #1] Kiểm tra findStudentLettersByClass phân trang, schema fallback & COMPLETE/INCOMPLETE/ERROR...");

    assert.match(LMS_FIND_STUDENT_LETTERS_BY_CLASS_QUERY, /\$classId:\s*String!/);
    assert.match(LMS_FIND_STUDENT_LETTERS_BY_CLASS_QUERY, /\$pageIndex:\s*Int\s*=\s*0/);
    assert.match(LMS_FIND_STUDENT_LETTERS_BY_CLASS_QUERY, /\$itemsPerPage:\s*Int\s*=\s*100/);
    assert.match(LMS_FIND_STUDENT_LETTERS_BY_CLASS_QUERY, /\bclassId\b/);
    assert.match(LMS_FIND_STUDENT_LETTERS_BY_CLASS_QUERY, /\bsourceContent\b/);
    assert.match(LMS_FIND_STUDENT_LETTERS_BY_CLASS_QUERY, /\bapprovedContent\b/);

    // 1a. Multi-page pagination with cross-page duplicate -> deduplicated COMPLETE
    {
      const seenPageIndices: number[] = [];
      setLmsHttpTransportForTest(async ({ body }) => {
        const parsed = JSON.parse(String(body || "{}"));
        const pageIndex = Number(parsed?.variables?.pageIndex ?? 0);
        seenPageIndices.push(pageIndex);
        const pages: any[][] = [
          [
            makeStudentLetter({ id: "L1", studentId: ID_A, classId: LMS_CLASS_ID_MAIN, learned: "A1", suggestions: "B1", future: "C1" }),
            makeStudentLetter({ id: "L2", studentId: ID_B, classId: LMS_CLASS_ID_MAIN, learned: "A2", suggestions: "B2", future: "C2" }),
          ],
          [
            // Duplicate L2 across page boundary + new L3
            makeStudentLetter({ id: "L2", studentId: ID_B, classId: LMS_CLASS_ID_MAIN, learned: "A2", suggestions: "B2", future: "C2" }),
            makeStudentLetter({ id: "L3", studentId: ID_C, classId: LMS_CLASS_ID_MAIN, learned: "A3", suggestions: "B3", future: "C3" }),
          ],
          [
            makeStudentLetter({ id: "L4", studentId: "600000000000000000000004", classId: LMS_CLASS_ID_MAIN, learned: "A4", suggestions: "B4", future: "C4" }),
          ],
        ];
        return jsonResp({
          data: {
            findStudentLettersPagination: {
              data: pages[pageIndex] || [],
              pagination: { total: 4 },
            },
          },
        });
      });
      const res = await lmsHttpClient.findStudentLettersByClass("TEACHER", LMS_CLASS_ID_MAIN, {
        itemsPerPage: 2,
      });
      assert.equal(res.status, "COMPLETE");
      assert.equal(res.complete, true);
      assert.equal(res.total, 4);
      assert.equal(res.letters.length, 4);
      assert.deepEqual(
        res.letters.map((l) => l.id),
        ["L1", "L2", "L3", "L4"]
      );
      assert.deepEqual(seenPageIndices, [0, 1, 2]);
    }

    // 1b. Server enforces smaller page cap (2) than requested itemsPerPage (100) while reporting total=3
    {
      const seenPageIndices: number[] = [];
      setLmsHttpTransportForTest(async ({ body }) => {
        const parsed = JSON.parse(String(body || "{}"));
        const pageIndex = Number(parsed?.variables?.pageIndex ?? 0);
        seenPageIndices.push(pageIndex);
        const pages = [
          [
            makeStudentLetter({ id: "C1", studentId: ID_A, learned: "A1", suggestions: "B1", future: "C1" }),
            makeStudentLetter({ id: "C2", studentId: ID_B, learned: "A2", suggestions: "B2", future: "C2" }),
          ],
          [
            makeStudentLetter({ id: "C3", studentId: ID_C, learned: "A3", suggestions: "B3", future: "C3" }),
          ],
        ];
        return jsonResp({
          data: {
            findStudentLettersPagination: {
              data: pages[pageIndex] || [],
              pagination: { total: 3 },
            },
          },
        });
      });
      const res = await lmsHttpClient.findStudentLettersByClass("TEACHER", LMS_CLASS_ID_MAIN, {
        itemsPerPage: 100,
      });
      assert.equal(res.status, "COMPLETE");
      assert.equal(res.complete, true);
      assert.equal(res.letters.length, 3);
      assert.deepEqual(seenPageIndices, [0, 1]);
    }

    // 1c. Schema fallback chain (rejects pagination, total, sourceContent, classId -> minimal succeeds COMPLETE)
    {
      let calls = 0;
      setLmsHttpTransportForTest(async ({ body }) => {
        calls++;
        const q = String(JSON.parse(String(body || "{}")).query || "");
        if (q.includes("pagination {")) {
          return jsonResp({ errors: [{ message: 'Cannot query field "pagination" on type "StudentLetterPagination"' }] });
        }
        if (/\btotal\b/.test(q)) {
          return jsonResp({ errors: [{ message: 'Cannot query field "total" on type "StudentLetterPagination"' }] });
        }
        if (q.includes("sourceContent")) {
          return jsonResp({ errors: [{ message: 'Cannot query field "sourceContent" on type "StudentLetter"' }] });
        }
        return jsonResp({
          data: {
            findStudentLettersPagination: {
              data: [
                makeStudentLetter({ id: "MIN1", studentId: ID_A, learned: "A", suggestions: "B", future: "C" }),
              ],
            },
          },
        });
      });
      const res = await lmsHttpClient.findStudentLettersByClass("TEACHER", LMS_CLASS_ID_MAIN);
      assert.equal(res.status, "COMPLETE");
      assert.equal(res.complete, true);
      assert.equal(res.letters.length, 1);
      assert.equal(calls, 4, "Should step cleanly through all 4 query variants on schema field errors");
    }

    // 1d. INCOMPLETE: hits maxPages cap while returning full pages
    {
      setLmsHttpTransportForTest(async ({ body }) => {
        const pageIndex = Number(JSON.parse(String(body || "{}")).variables?.pageIndex ?? 0);
        return jsonResp({
          data: {
            findStudentLettersPagination: {
              data: [
                makeStudentLetter({ id: `P${pageIndex}_1`, studentId: ID_A, learned: "A", suggestions: "B", future: "C" }),
                makeStudentLetter({ id: `P${pageIndex}_2`, studentId: ID_B, learned: "A", suggestions: "B", future: "C" }),
              ],
            },
          },
        });
      });
      const res = await lmsHttpClient.findStudentLettersByClass("TEACHER", LMS_CLASS_ID_MAIN, {
        itemsPerPage: 2,
        maxPages: 2,
      });
      assert.equal(res.status, "INCOMPLETE");
      assert.equal(res.complete, false);
      assert.equal(res.letters.length, 4);
      assert.ok(res.error);
    }

    // 1e. INCOMPLETE: server reports total=5 but page 1 returns empty []
    {
      setLmsHttpTransportForTest(async ({ body }) => {
        const pageIndex = Number(JSON.parse(String(body || "{}")).variables?.pageIndex ?? 0);
        return jsonResp({
          data: {
            findStudentLettersPagination: {
              data:
                pageIndex === 0
                  ? [
                      makeStudentLetter({ id: "T1", studentId: ID_A, learned: "A", suggestions: "B", future: "C" }),
                      makeStudentLetter({ id: "T2", studentId: ID_B, learned: "A", suggestions: "B", future: "C" }),
                    ]
                  : [],
              pagination: { total: 5 },
            },
          },
        });
      });
      const res = await lmsHttpClient.findStudentLettersByClass("TEACHER", LMS_CLASS_ID_MAIN, {
        itemsPerPage: 2,
      });
      assert.equal(res.status, "INCOMPLETE");
      assert.equal(res.complete, false);
      assert.equal(res.total, 5);
      assert.equal(res.letters.length, 2);
    }

    // 1f. INCOMPLETE: server ignores pageIndex and repeats page 0 (no progress)
    {
      setLmsHttpTransportForTest(async () =>
        jsonResp({
          data: {
            findStudentLettersPagination: {
              data: [
                makeStudentLetter({ id: "S1", studentId: ID_A, learned: "A", suggestions: "B", future: "C" }),
                makeStudentLetter({ id: "S2", studentId: ID_B, learned: "A", suggestions: "B", future: "C" }),
              ],
              pagination: { total: 4 },
            },
          },
        })
      );
      const res = await lmsHttpClient.findStudentLettersByClass("TEACHER", LMS_CLASS_ID_MAIN, {
        itemsPerPage: 2,
      });
      assert.equal(res.status, "INCOMPLETE");
      assert.equal(res.complete, false);
      assert.equal(res.letters.length, 2);
    }

    // 1g. ERROR cases: GraphQL error, HTTP 500, missing/non-array data, thrown error, empty classId
    {
      setLmsHttpTransportForTest(async () =>
        jsonResp({ errors: [{ message: "Forbidden resource" }] })
      );
      const rGql = await lmsHttpClient.findStudentLettersByClass("TEACHER", LMS_CLASS_ID_MAIN);
      assert.equal(rGql.status, "ERROR");
      assert.equal(rGql.complete, false);
      assert.ok(Array.isArray(rGql.letters));

      setLmsHttpTransportForTest(async () => jsonResp({ data: null }, 500));
      const r500 = await lmsHttpClient.findStudentLettersByClass("TEACHER", LMS_CLASS_ID_MAIN);
      assert.equal(r500.status, "ERROR");
      assert.equal(r500.complete, false);

      setLmsHttpTransportForTest(async () =>
        jsonResp({ data: { findStudentLettersPagination: { data: null } } })
      );
      const rBadData = await lmsHttpClient.findStudentLettersByClass("TEACHER", LMS_CLASS_ID_MAIN);
      assert.equal(rBadData.status, "ERROR");
      assert.equal(rBadData.complete, false);

      setLmsHttpTransportForTest(async () => {
        throw new Error("ECONNREFUSED");
      });
      const rThrow = await lmsHttpClient.findStudentLettersByClass("TEACHER", LMS_CLASS_ID_MAIN);
      assert.equal(rThrow.status, "ERROR");
      assert.equal(rThrow.complete, false);
      assert.match(String(rThrow.error || ""), /ECONNREFUSED/);

      const rEmptyId = await lmsHttpClient.findStudentLettersByClass("TEACHER", "   ");
      assert.equal(rEmptyId.status, "ERROR");
      assert.equal(rEmptyId.complete, false);
      assert.deepEqual(rEmptyId.letters, []);
    }
    setLmsHttpTransportForTest(null);
    console.log("  -> PASS Req #1.");

    // =========================================================================
    // 2. P1.1 · L08: repro40/extra S14 cases (ONLYRANK, MIDDLE, CHANGE, CORRECT, WRONG, NO)
    // =========================================================================
    console.log("2. [P1.1 · L08] Kiểm tra ONLYRANK, MIDDLE, CHANGE & khớp giải thưởng chặt (CORRECT/WRONG/NO)...");
    const abc = ["A", "B", "C"].map((content, i) => ({
      type: "CONTENT",
      content,
      commentAreaId: `area-${i + 1}`,
    }));
    const rank = {
      type: "CONTENT",
      grade: 5,
      commentAreaId: "665e8440181e0e47f6c654c1",
      content: "<p>Giải nhất</p>",
    };

    // 2a. ONLYRANK (fresh class — no row exists): MUST NOT copy "Giải nhất" into learnedFromMindx or mark VERIFIED
    {
      const cls = "VT-C4K-V3941-ONLYRANK";
      store(
        cls,
        [row(ID_A)],
        [{ ...att(ID_A, "Nguyễn An", ""), commentByAreas: [rank] }],
        { sessionNumber: 14 }
      );
      const sid = getRoster(cls)[0].studentId;
      const ev = session14EvalRepo.findOne(cls, sid);
      assert.equal(
        ev,
        undefined,
        "ONLYRANK fresh class must NOT fabricate a VERIFIED S14 eval row from award area"
      );

      // Existing teacher draft + ONLYRANK: draft must stay WAITING_APPROVAL untouched
      const clsDraft = "VT-C4K-V3941-ONLYRANK-DRAFT";
      store(clsDraft, [row(ID_A)], [], { sessionNumber: 14 });
      const sidDraft = getRoster(clsDraft)[0].studentId;
      session14EvalRepo.getOrInit(clsDraft, sidDraft);
      session14EvalRepo.saveDraft({
        classId: clsDraft,
        studentId: sidDraft,
        learnedFromMindx: "Teacher L",
        suggestionsFromMindx: "Teacher S",
        futureDirection: "Teacher F",
        awardRanking: "Giải nhất",
        awardRankGrade: 5,
      });
      store(
        clsDraft,
        [row(ID_A)],
        [{ ...att(ID_A, "Nguyễn An", ""), commentByAreas: [rank] }],
        { sessionNumber: 14 }
      );
      const evDraft = session14EvalRepo.findOne(clsDraft, sidDraft)!;
      assert.equal(evDraft.status, "WAITING_APPROVAL");
      assert.equal(evDraft.learnedFromMindx, "Teacher L");
      assert.equal(evDraft.suggestionsFromMindx, "Teacher S");
      assert.equal(evDraft.futureDirection, "Teacher F");
    }

    // 2b. MIDDLE: [A, "", C, rank] -> preserves positional [0]=A, [1]="", [2]=C, NEVER shifts C or rank, NEVER VERIFIED
    {
      const cls = "VT-C4K-V3941-MIDDLE";
      store(
        cls,
        [row(ID_A)],
        [
          {
            ...att(ID_A, "Nguyễn An", ""),
            commentByAreas: [abc[0], { ...abc[1], content: "" }, abc[2], rank],
          },
        ],
        { sessionNumber: 14 }
      );
      const sid = getRoster(cls)[0].studentId;
      const ev = session14EvalRepo.findOne(cls, sid)!;
      assert.equal(ev.status, "DRAFT", "MIDDLE incomplete letter must stay DRAFT, not VERIFIED");
      assert.equal(ev.verifiedAt, null);
      assert.equal(ev.learnedFromMindx, "A");
      assert.equal(ev.suggestionsFromMindx, "", "MIDDLE must keep index [1] empty, never shifting C");
      assert.equal(ev.futureDirection, "C", "MIDDLE must keep index [2]=C, never shifting rank");
      assert.equal(ev.awardRanking, "");
      assert.equal(ev.awardRankGrade, null);
    }

    // 2c. CHANGE: already-VERIFIED A/B/C then LMS returns A/B2/C -> demotes VERIFIED -> DRAFT, preserves local A/B/C
    {
      const cls = "VT-C4K-V3941-CHANGE";
      store(
        cls,
        [row(ID_A)],
        [{ ...att(ID_A, "Nguyễn An", ""), commentByAreas: abc }],
        { sessionNumber: 14 }
      );
      const sid = getRoster(cls)[0].studentId;
      const evBefore = session14EvalRepo.findOne(cls, sid)!;
      assert.equal(evBefore.status, "VERIFIED");
      assert.equal(evBefore.learnedFromMindx, "A");
      assert.equal(evBefore.suggestionsFromMindx, "B");
      assert.equal(evBefore.futureDirection, "C");

      store(
        cls,
        [row(ID_A)],
        [
          {
            ...att(ID_A, "Nguyễn An", ""),
            commentByAreas: [abc[0], { ...abc[1], content: "B2" }, abc[2]],
          },
        ],
        { sessionNumber: 14 }
      );
      const evAfter = session14EvalRepo.findOne(cls, sid)!;
      assert.equal(evAfter.status, "DRAFT", "CHANGE must demote VERIFIED -> DRAFT");
      assert.equal(evAfter.verifiedAt, null);
      assert.equal(evAfter.contentHash, "");
      assert.ok(String(evAfter.errorMessage || "").length > 0);
      assert.equal(evAfter.learnedFromMindx, "A");
      assert.equal(evAfter.suggestionsFromMindx, "B", "CHANGE must preserve local B untouched");
      assert.equal(evAfter.futureDirection, "C");
    }

    // 2d. Strict Award Matching: CORRECT / CORRECT-PREFIX / CORRECT-ROBOTICS vs WRONG / WRONG-CHUA / WRONG-HUY / WRONG-PROSE / NO
    {
      const robHtml = formatRoboticsAwardRankingHtmlForLms({
        classId: "VT-ROB-ARMB19",
        awardRanking: "Giải nhất",
        demoScores: {
          algorithm: 1,
          creativity: 1,
          communication: 1,
          problemSolving: 1,
          computerSkills: 1,
        },
        demoTotalScore: 5,
        demoJudgeNote: "Thuyết trình tự tin",
      });
      const awardCases: Array<{ key: string; content: string; expectVerified: boolean }> = [
        { key: "CORRECT", content: "<p>Giải nhất</p>", expectVerified: true },
        { key: "CORRECT-PREFIX", content: "<p>🏆 Xếp hạng: Giải nhất</p>", expectVerified: true },
        { key: "CORRECT-ROBOTICS", content: robHtml, expectVerified: true },
        { key: "WRONG", content: "<p>Không đạt Giải nhất</p>", expectVerified: false },
        { key: "WRONG-CHUA", content: "<p>Chưa đạt Giải nhất</p>", expectVerified: false },
        { key: "WRONG-HUY", content: "<p>Giải nhất (hủy)</p>", expectVerified: false },
        { key: "WRONG-PROSE", content: "<p>Cố gắng đạt Giải nhất khóa tới</p>", expectVerified: false },
        { key: "NO", content: "<p>Giải nhì</p>", expectVerified: false },
      ];
      for (const tc of awardCases) {
        const cls = `VT-C4K-V3941-${tc.key}`;
        store(cls, [row(ID_A)], [], { sessionNumber: 14 });
        const sid = getRoster(cls)[0].studentId;
        session14EvalRepo.getOrInit(cls, sid);
        session14EvalRepo.saveDraft({
          classId: cls,
          studentId: sid,
          learnedFromMindx: "A",
          suggestionsFromMindx: "B",
          futureDirection: "C",
          awardRanking: "Giải nhất",
          awardRankGrade: 5,
        });
        store(
          cls,
          [row(ID_A)],
          [
            {
              ...att(ID_A, "Nguyễn An", ""),
              commentByAreas: [...abc, { ...rank, content: tc.content }],
            },
          ],
          { sessionNumber: 14 }
        );
        const ev = session14EvalRepo.findOne(cls, sid)!;
        assert.equal(
          ev.status,
          tc.expectVerified ? "VERIFIED" : "WAITING_APPROVAL",
          `Award case ${tc.key} ('${tc.content.slice(0, 40)}') expected ${tc.expectVerified ? "VERIFIED" : "WAITING_APPROVAL"}`
        );
      }
    }
    console.log("  -> PASS P1.1 · L08 (repro40/extra + strict award matching).");

    // =========================================================================
    // 3. P1.1 + Req #2: Real `studentLetters` 5-State Contract & Manager-Locked APPROVED
    // =========================================================================
    console.log("3. [P1.1 + Req #2] Kiểm tra hợp đồng 5 trạng thái studentLetters & khóa APPROVED quản lý...");

    // 3a. Real studentLetters match + DEMO/RATE/award -> VERIFIED; then ERROR/INCOMPLETE/UNAVAILABLE never demote; COMPLETE empty demotes!
    {
      const cls = "VT-C4K-V3941-LETTERS-5STATE";
      store(cls, [row(ID_A)], [], { sessionNumber: 14 });
      const sid = getRoster(cls)[0].studentId;
      const rateAreas = COMPETENCY_AREA_SPECS.map((sp) => ({
        type: "RATE",
        commentAreaId: sp.commentAreaId,
        grade: 4,
      }));
      session14EvalRepo.getOrInit(cls, sid);
      session14EvalRepo.saveDraft({
        classId: cls,
        studentId: sid,
        learnedFromMindx: "Con nắm vững vòng lặp và hàm.",
        suggestionsFromMindx: "Con cần kiểm tra lại biến trước khi chạy.",
        futureDirection: "Tiếp tục lên khóa Python nâng cao.",
        awardRanking: "Giải nhất",
        awardRankGrade: 5,
        demoScores: {
          algorithm: 1.5,
          creativity: 1.0,
          communication: 0.5,
          problemSolving: 1.0,
          computerSkills: 0.5,
        },
      });

      const slotAtt = {
        student: { id: ID_A, fullName: "Nguyễn An" },
        status: "ATTENDED",
        comment: "",
        commentByAreas: [
          { type: "DEMO", grade: 4.5, commentAreaId: "demo-1" },
          ...rateAreas,
          rank,
        ],
      };
      const goodLetter = makeStudentLetter({
        id: "LTR_A1",
        studentId: ID_A,
        classId: LMS_CLASS_ID_MAIN,
        status: "PENDING",
        learned: "Con nắm vững vòng lặp và hàm.",
        suggestions: "Con cần kiểm tra lại biến trước khi chạy.",
        future: "Tiếp tục lên khóa Python nâng cao.",
      });

      // State 2: Complete matching studentLetters + slot14 DEMO/RATE/award -> VERIFIED
      store(cls, [row(ID_A)], [slotAtt], {
        sessionNumber: 14,
        studentLetters: [goodLetter],
        studentLettersStatus: "COMPLETE",
      });
      assert.equal(session14EvalRepo.findOne(cls, sid)?.status, "VERIFIED");

      // State 4: ERROR / INCOMPLETE / UNAVAILABLE must NEVER bulk-demote VERIFIED
      for (const st of ["ERROR", "INCOMPLETE", "UNAVAILABLE"] as const) {
        store(cls, [row(ID_A)], [slotAtt], {
          sessionNumber: 14,
          studentLetters: [],
          studentLettersStatus: st,
        });
        assert.equal(
          session14EvalRepo.findOne(cls, sid)?.status,
          "VERIFIED",
          `studentLettersStatus=${st} must NEVER demote existing VERIFIED`
        );
      }

      // Cross-class letter with wrong classId + COMPLETE -> treated as missing for this class -> demotes VERIFIED -> DRAFT!
      store(cls, [row(ID_A)], [slotAtt], {
        sessionNumber: 14,
        studentLetters: [{ ...goodLetter, classId: LMS_CLASS_ID_OTHER }],
        studentLettersStatus: "COMPLETE",
      });
      const evAfterWrongClass = session14EvalRepo.findOne(cls, sid)!;
      assert.equal(evAfterWrongClass.status, "DRAFT", "Wrong classId letter must be ignored -> confirmed missing demotes VERIFIED -> DRAFT");
      assert.equal(evAfterWrongClass.verifiedAt, null);
      assert.equal(evAfterWrongClass.learnedFromMindx, "Con nắm vững vòng lặp và hàm.");

      // Re-verify, then test State 5: COMPLETE with [] (confirmed deleted on LMS) -> demotes VERIFIED -> DRAFT preserving local text
      store(cls, [row(ID_A)], [slotAtt], {
        sessionNumber: 14,
        studentLetters: [goodLetter],
        studentLettersStatus: "COMPLETE",
      });
      assert.equal(session14EvalRepo.findOne(cls, sid)?.status, "VERIFIED");

      store(cls, [row(ID_A)], [slotAtt], {
        sessionNumber: 14,
        studentLetters: [],
        studentLettersStatus: "COMPLETE",
      });
      const evDeleted = session14EvalRepo.findOne(cls, sid)!;
      assert.equal(evDeleted.status, "DRAFT", "State 5: COMPLETE empty must demote VERIFIED -> DRAFT");
      assert.equal(evDeleted.verifiedAt, null);
      assert.equal(evDeleted.contentHash, "");
      assert.equal(evDeleted.learnedFromMindx, "Con nắm vững vòng lặp và hàm.");
      assert.equal(evDeleted.suggestionsFromMindx, "Con cần kiểm tra lại biến trước khi chạy.");
      assert.equal(evDeleted.futureDirection, "Tiếp tục lên khóa Python nâng cao.");
      assert.ok(String(evDeleted.errorMessage || "").length > 0);
    }

    // 3b. Conflicting duplicate studentLetters for same student + non-APPROVED `content` contradicting `macros`
    {
      const cls = "VT-C4K-V3941-CONFLICT-CONTENT";
      const goodLetter = makeStudentLetter({
        id: "LTR_1",
        studentId: ID_A,
        classId: LMS_CLASS_ID_MAIN,
        status: "DRAFT",
        learned: "L1",
        suggestions: "S1",
        future: "F1",
      });
      const emptyAtt = { student: { id: ID_A, fullName: "Nguyễn An" }, status: "ATTENDED", comment: "", commentByAreas: [] };

      store(cls, [row(ID_A)], [emptyAtt], {
        sessionNumber: 14,
        studentLetters: [goodLetter],
        studentLettersStatus: "COMPLETE",
      });
      const sid = getRoster(cls)[0].studentId;
      assert.equal(session14EvalRepo.findOne(cls, sid)?.status, "VERIFIED");

      // Duplicate letters for same student -> fail closed, demote VERIFIED -> DRAFT
      store(cls, [row(ID_A)], [emptyAtt], {
        sessionNumber: 14,
        studentLetters: [
          goodLetter,
          makeStudentLetter({ id: "LTR_2", studentId: ID_A, classId: LMS_CLASS_ID_MAIN, learned: "L2", suggestions: "S2", future: "F2" }),
        ],
        studentLettersStatus: "COMPLETE",
      });
      const evDup = session14EvalRepo.findOne(cls, sid)!;
      assert.equal(evDup.status, "DRAFT", "Duplicate studentLetters for same student must fail closed");
      assert.equal(evDup.learnedFromMindx, "L1");

      // Re-verify, then non-APPROVED `content` edited directly outside macros -> demote VERIFIED -> DRAFT!
      store(cls, [row(ID_A)], [emptyAtt], {
        sessionNumber: 14,
        studentLetters: [goodLetter],
        studentLettersStatus: "COMPLETE",
      });
      assert.equal(session14EvalRepo.findOne(cls, sid)?.status, "VERIFIED");

      store(cls, [row(ID_A)], [emptyAtt], {
        sessionNumber: 14,
        studentLetters: [
          {
            ...goodLetter,
            content: "<div><p>L1</p><p>Bản sửa tay trực tiếp ngoài macros</p><p>F1</p></div>",
          },
        ],
        studentLettersStatus: "COMPLETE",
      });
      const evMismatch = session14EvalRepo.findOne(cls, sid)!;
      assert.equal(
        evMismatch.status,
        "DRAFT",
        "Non-APPROVED letter whose content contradicts macros must demote VERIFIED -> DRAFT"
      );
      assert.equal(evMismatch.suggestionsFromMindx, "S1", "Must preserve local S1 untouched");
      assert.equal(evMismatch.contentHash, "");
    }

    // 3c. Req #2: Manager-locked `APPROVED` variations
    {
      const emptyAtt = { student: { id: ID_A, fullName: "Nguyễn An" }, status: "ATTENDED", comment: "", commentByAreas: [] };

      // 3c-1: APPROVED with approvedContent === "" (fallback to content matching macros & local) -> VERIFIED
      const clsFallback = "VT-C4K-V3941-MGR-FALLBACK";
      const mgrSame = makeStudentLetter({
        id: "MGR_1",
        studentId: ID_A,
        classId: LMS_CLASS_ID_MAIN,
        status: "APPROVED",
        learned: "Learned OK",
        suggestions: "Suggestions OK",
        future: "Future OK",
        approvedContent: "",
      });
      store(clsFallback, [row(ID_A)], [emptyAtt], {
        sessionNumber: 14,
        studentLetters: [mgrSame],
        studentLettersStatus: "COMPLETE",
      });
      const sid1 = getRoster(clsFallback)[0].studentId;
      assert.equal(session14EvalRepo.findOne(clsFallback, sid1)?.status, "VERIFIED");

      // 3c-2: APPROVED where approvedContent DIFFERS from content (even though macros & content match local!) -> demote VERIFIED -> DRAFT
      store(clsFallback, [row(ID_A)], [emptyAtt], {
        sessionNumber: 14,
        studentLetters: [
          {
            ...mgrSame,
            approvedContent: "<div><p>Quản lý đã biên tập lại hoàn toàn nội dung gửi phụ huynh.</p></div>",
          },
        ],
        studentLettersStatus: "COMPLETE",
      });
      const evMgrDiff = session14EvalRepo.findOne(clsFallback, sid1)!;
      assert.equal(
        evMgrDiff.status,
        "DRAFT",
        "Req #2: Manager-locked APPROVED with approvedContent !== content must demote VERIFIED -> DRAFT"
      );
      assert.equal(evMgrDiff.verifiedAt, null);
      assert.equal(evMgrDiff.contentHash, "");
      assert.equal(evMgrDiff.learnedFromMindx, "Learned OK", "Must preserve teacher local text untouched");
      assert.match(String(evMgrDiff.errorMessage || ""), /APPROVED/i);

      // 3c-3: APPROVED where approvedContent === content BOTH changed by manager while macros stay stale -> WAITING_APPROVAL stays non-VERIFIED with warning
      const clsWait = "VT-C4K-V3941-MGR-WAIT";
      store(clsWait, [row(ID_A)], [], { sessionNumber: 14 });
      const sid2 = getRoster(clsWait)[0].studentId;
      session14EvalRepo.getOrInit(clsWait, sid2);
      session14EvalRepo.saveDraft({
        classId: clsWait,
        studentId: sid2,
        learnedFromMindx: "Teacher Local L",
        suggestionsFromMindx: "Teacher Local S",
        futureDirection: "Teacher Local F",
      });
      store(clsWait, [row(ID_A)], [emptyAtt], {
        sessionNumber: 14,
        studentLetters: [
          makeStudentLetter({
            id: "MGR_2",
            studentId: ID_A,
            classId: LMS_CLASS_ID_MAIN,
            status: "APPROVED",
            learned: "Teacher Local L",
            suggestions: "Teacher Local S",
            future: "Teacher Local F",
            content: "<p>Manager final edited body</p>",
            approvedContent: "<p>Manager final edited body</p>",
          }),
        ],
        studentLettersStatus: "COMPLETE",
      });
      const evWait = session14EvalRepo.findOne(clsWait, sid2)!;
      assert.equal(evWait.status, "WAITING_APPROVAL", "Req #2: WAITING_APPROVAL must NOT become VERIFIED when manager APPROVED body differs from macros/local");
      assert.equal(evWait.learnedFromMindx, "Teacher Local L");
      assert.match(String(evWait.errorMessage || ""), /APPROVED/i);
    }

    // 3d. syncClassViaApi calls `findStudentLettersByClass` ONLY when class has a Session 14 slot
    {
      let letterFetchCount = 0;
      const makeGetClassPayload = (code: string, lmsId: string, slots: any[]) => ({
        id: lmsId,
        name: code,
        status: "RUNNING",
        students: [row(ID_A, "Nguyễn An")],
        slots,
      });

      setLmsHttpTransportForTest(async ({ body }) => {
        const parsed = JSON.parse(String(body || "{}"));
        const op = String(parsed?.operationName || "");
        const q = String(parsed?.query || "");
        if (op === "FindStudentLettersByClass" || q.includes("findStudentLettersPagination")) {
          letterFetchCount++;
          return jsonResp({ data: { findStudentLettersPagination: { data: [], pagination: { total: 0 } } } });
        }
        if (op === "FindTeacherSchedule" || q.includes("findTeacherSchedule")) {
          return jsonResp({ data: { findTeacherSchedule: { data: [] } } });
        }
        if (q.includes("classes(")) {
          const search = String(parsed?.variables?.payload?.filter_textSearch || "");
          return jsonResp({
            data: {
              classes: {
                data: [
                  {
                    id: search === "VT-C4K-NOS14" ? "650000000000000000000201" : "650000000000000000000202",
                    name: search,
                    status: "RUNNING",
                  },
                ],
                pagination: { total: 1 },
              },
            },
          });
        }
        if (q.includes("classesById")) {
          const id = String(parsed?.variables?.id || "");
          if (id === "650000000000000000000201") {
            return jsonResp({
              data: {
                classesById: makeGetClassPayload("VT-C4K-NOS14", id, [
                  { _id: "sl-1", index: 0, startTime: "2026-12-01T09:00:00Z", studentAttendance: [att(ID_A, "Nguyễn An", "OK")] },
                ]),
              },
            });
          }
          return jsonResp({
            data: {
              classesById: makeGetClassPayload("VT-C4K-HASS14", id, [
                { _id: "sl-14", index: 13, startTime: "2026-12-16T09:00:00Z", studentAttendance: [att(ID_A, "Nguyễn An", "")] },
              ]),
            },
          });
        }
        return jsonResp({ data: {} });
      });

      const resNo14 = await ClassSyncer.syncClass("VT-C4K-NOS14", { preferLmsVerified: true });
      assert.equal(resNo14.success, true);
      assert.equal(letterFetchCount, 0, "syncClassViaApi must NOT fetch studentLetters for class without Session 14 slot");

      const resHas14 = await ClassSyncer.syncClass("VT-C4K-HASS14", { preferLmsVerified: true });
      assert.equal(resHas14.success, true);
      assert.equal(letterFetchCount, 1, "syncClassViaApi MUST fetch studentLetters when class has a Session 14 slot");
      setLmsHttpTransportForTest(null);
    }
    console.log("  -> PASS P1.1 + Req #2.");

    // =========================================================================
    // 4. Full Round-Trip: uploadSession14EvalViaApi -> syncClass -> drift & manager-locked APPROVED -> re-submit
    // =========================================================================
    console.log("4. [Round-Trip] Kiểm tra trọn vòng uploadSession14EvalViaApi -> syncClass -> drift / manager APPROVED -> re-submit...");
    {
      const rtClassCode = "VT-ROB-ARMB99";
      const rtLmsClassId = "650000000000000000000399";
      const demoDetails = [
        { id: "d1", title: "Tư duy máy tính & thuật toán", maxScore: 1 },
        { id: "d2", title: "Tư duy sáng tạo mô hình", maxScore: 1 },
        { id: "d3", title: "Kỹ năng thuyết trình & giao tiếp", maxScore: 1 },
        { id: "d4", title: "Kỹ năng sử dụng công cụ lập trình Robot", maxScore: 1 },
        { id: "d5", title: "Kỹ năng giải quyết vấn đề", maxScore: 1 },
      ];
      const courseProcess = {
        id: "cp-rob-99",
        name: "Robotics ARM",
        finalSession: {
          id: "fs-rob-99",
          demoScore: {
            id: "ds-rob-99",
            commentAreas: [
              {
                id: "demo-area-rob",
                name: "Điểm Demo",
                type: "DEMO",
                demo: demoDetails,
              },
            ],
          },
          finalEvaluations: [
            {
              id: "fe-rates",
              title: "Điểm năng lực",
              commentAreas: COMPETENCY_AREA_SPECS.map((sp) => ({
                id: sp.commentAreaId,
                name: sp.labelVi,
                type: "RATE",
                rates: [1, 2, 3, 4, 5].map((value) => ({ value, commentSamples: [] })),
              })),
            },
            {
              id: "fe-award",
              title: "XẾP HẠNG GIẢI CỦA HỌC VIÊN",
              commentAreas: [
                {
                  id: "665e8440181e0e47f6c654c1",
                  name: "Xếp hạng học viên trên lớp",
                  type: "CONTENT",
                },
              ],
            },
          ],
        },
      };

      const mockLmsState: {
        slot14Summary: string;
        stuAtt: any;
        letter: any | null;
        createLetterCalls: number;
        updateLetterCalls: number;
      } = {
        slot14Summary: "",
        stuAtt: {
          _id: "att-rt-14-a",
          status: "ATTENDED",
          comment: "",
          student: { id: ID_A, fullName: "Nguyễn An" },
          commentByAreas: [],
        },
        letter: null,
        createLetterCalls: 0,
        updateLetterCalls: 0,
      };

      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          const op = String(parsed?.operationName || "");
          const q = String(parsed?.query || "");
          const vars = parsed?.variables || {};
          const send = (payload: any) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(payload));
          };

          if (op === "FindTeacherSchedule" || q.includes("findTeacherSchedule")) {
            return send({ data: { findTeacherSchedule: { data: [] } } });
          }
          if (q.includes("classes(")) {
            return send({
              data: {
                classes: {
                  data: [{ id: rtLmsClassId, name: rtClassCode, status: "RUNNING" }],
                  pagination: { total: 1 },
                },
              },
            });
          }
          if (q.includes("classesById")) {
            return send({
              data: {
                classesById: {
                  id: rtLmsClassId,
                  name: rtClassCode,
                  status: "RUNNING",
                  course: { id: "c-rob", name: "Robotics ARM", shortName: "ARMB" },
                  centre: { id: "ctr-1" },
                  courseProcessId: courseProcess.id,
                  courseProcess,
                  students: [row(ID_A, "Nguyễn An")],
                  slots: [
                    {
                      _id: "slot-rt-14",
                      index: 13,
                      startTime: "2026-12-16T09:00:00Z",
                      summary: mockLmsState.slot14Summary,
                      homework: "",
                      studentAttendance: [mockLmsState.stuAtt],
                    },
                  ],
                },
              },
            });
          }
          if (op === "UpdateSlotComment" || q.includes("updateSlotComment")) {
            const payload = vars.payload || {};
            if (typeof payload.summary === "string") {
              mockLmsState.slot14Summary = payload.summary;
            }
            if (payload.studentComment) {
              mockLmsState.stuAtt = {
                ...mockLmsState.stuAtt,
                comment: payload.studentComment.content ?? mockLmsState.stuAtt.comment,
                commentByAreas: Array.isArray(payload.studentComment.byAreas)
                  ? payload.studentComment.byAreas
                  : mockLmsState.stuAtt.commentByAreas,
              };
            }
            return send({
              data: {
                classes: {
                  updateSlotComment: {
                    id: rtLmsClassId,
                    slots: [
                      {
                        _id: "slot-rt-14",
                        summary: mockLmsState.slot14Summary,
                        homework: "",
                        studentAttendance: [mockLmsState.stuAtt],
                      },
                    ],
                  },
                },
              },
            });
          }
          if (op === "GetEmailTemplates" || q.includes("emailTemplates")) {
            return send({
              data: {
                emailTemplates: {
                  data: [
                    {
                      id: "tpl-s14-1",
                      systemCode: "STUDENT_LETTER",
                      name: "Default Letter",
                      isActive: true,
                      content:
                        "<div><h1>Thư gửi @studentFullName</h1><div>@learnedFromMindx</div><div>@suggestionsFromMindx</div><div>@futureDirection</div></div>",
                    },
                  ],
                },
              },
            });
          }
          if (op === "FindOneByCriteria" || q.includes("findOneByCriteria")) {
            if (!mockLmsState.letter) {
              return send({ errors: [{ message: "Not found" }] });
            }
            return send({ data: { findOneByCriteria: mockLmsState.letter } });
          }
          if (op === "CreateStudentLetters" || q.includes("create(payload:")) {
            mockLmsState.createLetterCalls++;
            const p = vars.payload || {};
            mockLmsState.letter = {
              id: "ltr-rt-001",
              studentId: p.studentId,
              classId: p.classId,
              emailTemplateId: p.emailTemplateId,
              sourceContent: p.sourceContent,
              content: p.content,
              approvedContent: "",
              status: "PENDING",
              macros: p.macros || [],
            };
            return send({ data: { studentLetters: { create: mockLmsState.letter } } });
          }
          if (op === "UpdateStudentLetters" || q.includes("update(payload:")) {
            mockLmsState.updateLetterCalls++;
            const p = vars.payload || {};
            mockLmsState.letter = {
              ...mockLmsState.letter,
              id: p.id,
              emailTemplateId: p.emailTemplateId || mockLmsState.letter?.emailTemplateId,
              sourceContent: p.sourceContent ?? mockLmsState.letter?.sourceContent,
              content: p.content ?? mockLmsState.letter?.content,
              macros: p.macros ?? mockLmsState.letter?.macros,
            };
            return send({ data: { studentLetters: { update: mockLmsState.letter } } });
          }
          if (op === "FindStudentLettersByClass" || q.includes("findStudentLettersPagination")) {
            const list = mockLmsState.letter ? [mockLmsState.letter] : [];
            return send({
              data: {
                findStudentLettersPagination: {
                  data: list,
                  pagination: { total: list.length },
                },
              },
            });
          }
          return send({ data: {} });
        });
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as any).port;
      const endpoint = `http://127.0.0.1:${port}/graphql`;

      // Route lmsHttpClient directly to our local 127.0.0.1 mock LMS server
      setLmsHttpTransportForTest(async ({ method, headers, body }) => {
        const resp = await fetch(endpoint, {
          method,
          headers,
          body: body ? (typeof body === "string" ? body : Buffer.from(body)) : undefined,
        });
        const buf = Buffer.from(await resp.arrayBuffer());
        return {
          status: resp.status,
          headers: { "content-type": resp.headers.get("content-type") || "application/json" },
          body: buf,
        };
      });

      try {
        // Initial sync creates class, Session 14 & student row
        const initSync = await ClassSyncer.syncClass(rtClassCode, { preferLmsVerified: true });
        assert.equal(initSync.success, true);
        const sid = getRoster(rtClassCode)[0].studentId;

        const origLearned =
          "- **Điểm Demo:** 4.6/5.0\n- **Điểm Năng lực:** 4.56/5.0\nCon hoàn thành mô hình Robot dò line và lập trình cảm biến chính xác.";
        const origSuggestions = "Con cần tăng tốc độ thuyết trình và kiểm tra nguồn pin trước giờ Demo.";
        const origFuture = "Con đủ năng lực chuyển lên cấp độ Robotics nâng cao khóa tiếp theo.";
        const compScores = {
          knowledgeSelfStudy: 5,
          knowledgeInClass: 4,
          skillCommunication: 4,
          skillComputerUse: 5,
          skillProblemSolving: 5,
          skillCreativity: 4,
          skillComputational: 5,
          attitudeHomework: 4,
          attitudeInClass: 5,
        };

        session14EvalRepo.getOrInit(rtClassCode, sid);
        const savedDraft = session14EvalRepo.saveDraft({
          classId: rtClassCode,
          studentId: sid,
          competencyScores: compScores,
          demoScores: {
            algorithm: 1,
            creativity: 0.9,
            communication: 0.8,
            problemSolving: 1,
            computerSkills: 0.9,
          },
          demoJudgeNote: "Trình bày tự tin trước hội đồng",
          awardRanking: "Giải nhất",
          awardRankGrade: 5,
          learnedFromMindx: origLearned,
          suggestionsFromMindx: origSuggestions,
          futureDirection: origFuture,
        });
        const persistedLearned = savedDraft.record.learnedFromMindx;
        const appr = session14EvalRepo.approveDraft(rtClassCode, sid, savedDraft.record.draftVersion);
        assert.equal(appr.success, true, `approveDraft 1 failed: ${appr.error}`);

        // Step 1: Upload via real uploadSession14EvalViaApi
        const up1 = await uploadSession14EvalViaApi({
          classId: rtClassCode,
          studentIds: [sid],
          uploadClassSummary: false,
          graphqlEndpoint: endpoint,
          authTokenOverride: makeFakeJwt(3600),
          lmsClassIdOverride: rtLmsClassId,
        });
        assert.equal(up1.verifiedCount, 1, `Upload 1 failed: ${JSON.stringify(up1)}`);
        assert.equal(mockLmsState.createLetterCalls, 1);
        assert.equal(session14EvalRepo.findOne(rtClassCode, sid)?.status, "VERIFIED");

        // Step 2: Re-sync via ClassSyncer.syncClass -> MUST stay VERIFIED with 0 drift!
        const syncAfterUpload = await ClassSyncer.syncClass(rtClassCode, { preferLmsVerified: true });
        assert.equal(syncAfterUpload.success, true);
        const evSyncedOk = session14EvalRepo.findOne(rtClassCode, sid)!;
        assert.equal(evSyncedOk.status, "VERIFIED", "Round-trip sync after upload must stay VERIFIED");
        assert.equal(evSyncedOk.learnedFromMindx, persistedLearned);
        assert.equal(evSyncedOk.suggestionsFromMindx, origSuggestions);
        assert.equal(evSyncedOk.futureDirection, origFuture);
        assert.equal(evSyncedOk.awardRanking, "Giải nhất");
        assert.equal(evSyncedOk.awardRankGrade, 5);
        assert.equal(evSyncedOk.errorMessage, null);

        // Step 3: Simulate drift on LMS letter -> syncClass must demote VERIFIED -> DRAFT preserving teacher local fields
        mockLmsState.letter = {
          ...mockLmsState.letter,
          content: `<div><p>${persistedLearned}</p><p>Nội dung góp ý bị sửa trên LMS</p><p>${origFuture}</p></div>`,
          macros: [
            { key: "@learnedFromMindx", value: `<p>${persistedLearned}</p>` },
            { key: "@suggestionsFromMindx", value: "<p>Nội dung góp ý bị sửa trên LMS</p>" },
            { key: "@futureDirection", value: `<p>${origFuture}</p>` },
          ],
        };
        await ClassSyncer.syncClass(rtClassCode, { preferLmsVerified: true });
        const evAfterDrift = session14EvalRepo.findOne(rtClassCode, sid)!;
        assert.equal(evAfterDrift.status, "DRAFT", "Round-trip drift must demote VERIFIED -> DRAFT");
        assert.equal(evAfterDrift.verifiedAt, null);
        assert.equal(evAfterDrift.contentHash, "");
        assert.equal(evAfterDrift.suggestionsFromMindx, origSuggestions, "Must preserve teacher local text");

        // Step 4: Teacher reviews, re-approves & re-submits -> UpdateStudentLetters -> VERIFIED -> sync stays VERIFIED
        const appr2 = session14EvalRepo.approveDraft(rtClassCode, sid, evAfterDrift.draftVersion);
        assert.equal(appr2.success, true, `approveDraft 2 failed: ${appr2.error}`);
        const up2 = await uploadSession14EvalViaApi({
          classId: rtClassCode,
          studentIds: [sid],
          uploadClassSummary: false,
          graphqlEndpoint: endpoint,
          authTokenOverride: makeFakeJwt(3600),
          lmsClassIdOverride: rtLmsClassId,
        });
        assert.equal(up2.verifiedCount, 1);
        assert.equal(mockLmsState.updateLetterCalls, 1);
        await ClassSyncer.syncClass(rtClassCode, { preferLmsVerified: true });
        assert.equal(session14EvalRepo.findOne(rtClassCode, sid)?.status, "VERIFIED");

        // Step 5: Manager locks APPROVED with `approvedContent !== content !== macros`!
        mockLmsState.letter = {
          ...mockLmsState.letter,
          status: "APPROVED",
          content: "<div><p>Bản content trung gian khác macros</p></div>",
          approvedContent: "<div><p>Bản approvedContent quản lý chốt hoàn toàn riêng</p></div>",
        };
        await ClassSyncer.syncClass(rtClassCode, { preferLmsVerified: true });
        const evAfterMgrLock = session14EvalRepo.findOne(rtClassCode, sid)!;
        assert.equal(
          evAfterMgrLock.status,
          "DRAFT",
          "Round-trip manager-locked APPROVED with approvedContent !== content !== macros must demote VERIFIED -> DRAFT"
        );
        assert.equal(evAfterMgrLock.verifiedAt, null);
        assert.equal(evAfterMgrLock.contentHash, "");
        assert.equal(evAfterMgrLock.learnedFromMindx, persistedLearned, "Teacher local draft must stay 100% intact");
        assert.match(String(evAfterMgrLock.errorMessage || ""), /APPROVED/i);

        // Step 6: Re-submit under manager-locked APPROVED -> respects lock (0 extra UpdateStudentLetters),
        // and subsequent syncClass STILL flags mismatch instead of falsely stamping local text as matching LMS!
        const updateCallsBefore = mockLmsState.updateLetterCalls;
        const appr3 = session14EvalRepo.approveDraft(rtClassCode, sid, evAfterMgrLock.draftVersion);
        assert.equal(appr3.success, true, `approveDraft 3 failed: ${appr3.error}`);
        const up3 = await uploadSession14EvalViaApi({
          classId: rtClassCode,
          studentIds: [sid],
          uploadClassSummary: false,
          graphqlEndpoint: endpoint,
          authTokenOverride: makeFakeJwt(3600),
          lmsClassIdOverride: rtLmsClassId,
        });
        assert.equal(up3.verifiedCount, 1);
        assert.equal(
          mockLmsState.updateLetterCalls,
          updateCallsBefore,
          "uploadSession14EvalViaApi must NOT overwrite manager-locked APPROVED letter"
        );
        await ClassSyncer.syncClass(rtClassCode, { preferLmsVerified: true });
        const evAfterResyncLocked = session14EvalRepo.findOne(rtClassCode, sid)!;
        assert.equal(
          evAfterResyncLocked.status,
          "DRAFT",
          "Next syncClass must STILL flag manager-locked APPROVED mismatch rather than falsely verifying teacher local text"
        );
        assert.equal(evAfterResyncLocked.learnedFromMindx, persistedLearned);
        assert.match(String(evAfterResyncLocked.errorMessage || ""), /APPROVED/i);
      } finally {
        setLmsHttpTransportForTest(null);
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
    console.log("  -> PASS Round-Trip.");

    // =========================================================================
    // 5. P2.4 · L15: ALL 4 Edge Cases (`repro40/extra` & `repro40/cp`)
    // =========================================================================
    console.log("5. [P2.4 · L15] Kiểm tra đủ 4 ca biên (noType/rateOnly, outerChanged, Checkpoint combo 4 & 3, ABSENT)...");

    const origRegularText = "Original feedback here, approved by teacher";

    // 5a + 5b + 5d: `noType`, `noTypeWithEmptyComment`, `rateOnly`, `missing`, `empty`, `outerChanged`, `outerSame`, `absent`
    const l15Cases: Record<string, any> = {
      noType: { commentByAreas: [{ content: "LMS still has original data" }] },
      noTypeEmptyComment: { comment: "", commentByAreas: [{ content: "LMS still has original data" }] },
      rateOnly: { commentByAreas: [{ type: "RATE", grade: 4 }] },
      missing: {},
      empty: { comment: "", commentByAreas: [] },
      outerChanged: { comment: "Giáo viên đã đổi nhận xét trên LMS cho học viên này", commentByAreas: [] },
      outerSame: { comment: origRegularText, commentByAreas: [] },
      absent: { status: "ABSENT", comment: "Other", commentByAreas: [{ type: "CONTENT", content: "Other" }] },
      absentEmpty: { status: "ABSENT", comment: "", commentByAreas: [] },
    };

    for (const [key, newAtt] of Object.entries(l15Cases)) {
      const cls = `REG-V3941-${key.toUpperCase()}`;
      store(cls, [row(ID_A)], [att(ID_A, "Nguyễn An", origRegularText)]);
      store(cls, [row(ID_A)], [{ student: row(ID_A).student, status: "ATTENDED", ...newAtt }]);
      const o = getFeedbacks(cls)[0];

      assert.equal(o.finalText, origRegularText, `${key}: MUST preserve local finalText 100% untouched`);

      if (
        key === "noType" ||
        key === "noTypeEmptyComment" ||
        key === "rateOnly" ||
        key === "missing" ||
        key === "absentEmpty"
      ) {
        assert.equal(o.status, "VERIFIED", `${key}: must keep VERIFIED untouched`);
        assert.ok(o.verifiedAt, `${key}: must keep verifiedAt`);
        assert.equal(o.attendanceStatus, "PRESENT", `${key}: must preserve attendanceStatus`);
        assert.equal(getDashboardCard(cls, 1)?.allDone, true, `${key}: allDone must stay true`);
      } else if (key === "outerSame") {
        assert.equal(o.status, "APPROVED", "outerSame: matching outer comment with missing inner area stays APPROVED");
        assert.equal(o.verifiedAt, null);
      } else if (key === "outerChanged") {
        assert.equal(o.status, "DRAFT", "outerChanged: differing outer comment must demote to DRAFT (NEVER APPROVED!)");
        assert.equal(o.contentHash, "", "outerChanged: stale contentHash must be cleared");
        assert.equal(o.verifiedAt, null);
        assert.ok(String(o.errorMessage || "").length > 0);
        assert.equal(getDashboardCard(cls, 1)?.allDone, false);
      } else if (key === "empty") {
        assert.equal(o.status, "DRAFT", "empty: confirmed empty must demote to DRAFT");
        assert.equal(o.contentHash, "", "empty: stale contentHash must be cleared");
        assert.equal(o.verifiedAt, null);
        assert.equal(getDashboardCard(cls, 1)?.allDone, false);
      } else if (key === "absent") {
        assert.equal(o.status, "DRAFT", "absent + non-empty different comment must demote to DRAFT");
        assert.equal(o.attendanceStatus, "ABSENT", "absent + non-empty different comment must update attendanceStatus to ABSENT");
        assert.equal(o.contentHash, "", "absent: stale contentHash must be cleared");
        assert.equal(o.verifiedAt, null);
      }
    }

    // 5d extra: Manually locked PRESENT + ABSENT with non-empty different comment -> DRAFT but keeps manually locked PRESENT
    {
      const cls = "REG-V3941-ABSENT-LOCKED";
      store(cls, [row(ID_A)], [att(ID_A, "Nguyễn An", origRegularText)]);
      db.prepare(
        "UPDATE session_feedbacks SET versionMetaJson = ? WHERE classId = ?"
      ).run(JSON.stringify({ rowVer: 2, fields: { attendanceStatus: { locked: true, ver: 2 } } }), cls);
      store(cls, [row(ID_A)], [att(ID_A, "Nguyễn An", "Different remote text", "ABSENT")]);
      const o = getFeedbacks(cls)[0];
      assert.equal(o.status, "DRAFT");
      assert.equal(o.attendanceStatus, "PRESENT", "Manually locked attendance must stay PRESENT");
      assert.equal(o.finalText, origRegularText);
      assert.equal(o.contentHash, "");
    }

    // 5d extra: AB-ABSENT & AB-ATTENDED (local ABSENT, remote ABSENT/ATTENDED + different comment)
    for (const remoteStatus of ["ABSENT", "ATTENDED"] as const) {
      const cls = `AB-V3941-${remoteStatus}`;
      store(cls, [row(ID_A)], [att(ID_A, "Nguyễn An", origRegularText)]);
      db.prepare("UPDATE session_feedbacks SET attendanceStatus = 'ABSENT' WHERE classId = ?").run(cls);
      store(cls, [row(ID_A)], [att(ID_A, "Nguyễn An", "Different feedback confirmed by teacher", remoteStatus)]);
      const o = getFeedbacks(cls)[0];
      assert.equal(o.status, "DRAFT");
      assert.equal(o.attendanceStatus, remoteStatus === "ABSENT" ? "ABSENT" : "PRESENT");
      assert.equal(o.finalText, origRegularText);
      assert.equal(o.contentHash, "");
    }

    // 5c: Checkpoint combo 4 (score 4 unchanged + text changed) & combo 3 (score 4->3 + text changed simultaneously)
    //     + Checkpoint ABSENT with non-empty different comment vs ABSENT with empty comment (F04)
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
        store(cls, [row(ID_A, "Nguyễn An")], [], { sessionNumber: 5 });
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

      for (const score of [4, 3] as const) {
        const cls = `VT-C4K-V3941-COMBO${score}`;
        const sid = seedCpVerified(cls);
        store(
          cls,
          [row(ID_A, "Nguyễn An")],
          [
            {
              ...att(ID_A, "Nguyễn An", "Nhận xét B khác trên LMS"),
              commentByAreas: [
                { type: "CHECKPOINT", checkpoint: { checkpointScore: score, practiceScore: 4.5 } },
                { type: "CONTENT", content: "Nhận xét B khác trên LMS", commentAreaId: "area-1" },
                ...rateAreas,
              ],
            },
          ],
          { sessionNumber: 5 }
        );
        const o = sessionFeedbackRepo.findOne(cls, `${cls}_SESS_05`, sid)!;
        assert.equal(o.status, "DRAFT", `combo ${score}: MUST demote VERIFIED -> DRAFT`);
        assert.equal(
          o.finalText,
          cpLocalText,
          `combo ${score}: MUST preserve existingFb.finalText 100% unchanged (no score header rewrite on L15 text drift!)`
        );
        assert.equal(o.contentHash, "", `combo ${score}: MUST invalidate stale approval contentHash`);
        assert.equal(o.verifiedAt, null, `combo ${score}: MUST clear verifiedAt`);
        assert.equal(
          parseCheckpointDataJson(o.checkpointDataJson)?.approvedSnapshotHash ?? null,
          null,
          `combo ${score}: MUST clear approvedSnapshotHash`
        );
        assert.ok(String(o.errorMessage || "").length > 0);
        assert.equal(getDashboardCard(cls, 5)?.allDone, false);
      }

      // Checkpoint ABSENT + non-empty different comment -> DRAFT, ABSENT, local finalText preserved, contentHash cleared
      const clsCpAbsentDiff = "VT-C4K-V3941-CP-ABSENT-DIFF";
      const sidCpAbs = seedCpVerified(clsCpAbsentDiff);
      store(
        clsCpAbsentDiff,
        [row(ID_A, "Nguyễn An")],
        [
          {
            ...att(ID_A, "Nguyễn An", "Nhận xét khác khi ABSENT", "ABSENT"),
            commentByAreas: [
              { type: "CHECKPOINT", checkpoint: { checkpointScore: 4, practiceScore: 4.5 } },
              { type: "CONTENT", content: "Nhận xét khác khi ABSENT", commentAreaId: "area-1" },
              ...rateAreas,
            ],
          },
        ],
        { sessionNumber: 5 }
      );
      const oCpAbs = sessionFeedbackRepo.findOne(clsCpAbsentDiff, `${clsCpAbsentDiff}_SESS_05`, sidCpAbs)!;
      assert.equal(oCpAbs.status, "DRAFT");
      assert.equal(oCpAbs.attendanceStatus, "ABSENT");
      assert.equal(oCpAbs.finalText, cpLocalText);
      assert.equal(oCpAbs.contentHash, "");

      // Checkpoint ABSENT + empty comment (F04 protection) -> preserves VERIFIED & PRESENT
      const clsCpAbsentEmpty = "VT-C4K-V3941-CP-ABSENT-EMPTY";
      const sidCpAbsEmpty = seedCpVerified(clsCpAbsentEmpty);
      store(
        clsCpAbsentEmpty,
        [row(ID_A, "Nguyễn An")],
        [
          {
            student: { id: ID_A, fullName: "Nguyễn An" },
            status: "ABSENT",
            comment: "",
            commentByAreas: [],
          },
        ],
        { sessionNumber: 5 }
      );
      const oCpAbsEmpty = sessionFeedbackRepo.findOne(
        clsCpAbsentEmpty,
        `${clsCpAbsentEmpty}_SESS_05`,
        sidCpAbsEmpty
      )!;
      assert.equal(oCpAbsEmpty.status, "VERIFIED");
      assert.equal(oCpAbsEmpty.attendanceStatus, "PRESENT");
      assert.equal(oCpAbsEmpty.finalText, cpLocalText);
    }
    console.log("  -> PASS P2.4 · L15.");

    // =========================================================================
    // [v3.9.46] Live MindX LMS DEMO Area Truncated Integer `grade` vs Float `demoQuestions` / `content`
    // =========================================================================
    console.log("[v3.9.46] Testing live MindX LMS DEMO area (integer grade + float demoQuestions/content)...");
    {
      const learned = "Con nắm vững kiến thức thuật toán và cấu trúc game trong suốt khóa học.";
      const suggestions = "Con nên tăng tốc độ kiểm thử để sản phẩm hoàn thiện hơn nữa.";
      const future = "Con sẵn sàng bước tiếp lên khóa lập trình nâng cao tiếp theo.";
      const approvedHtml = `<div><p>${learned}</p><p>${suggestions}</p><p>${future}</p></div>`;
      const makeApprovedLetter = (studentId: string) => ({
        id: `ltr_${studentId}`,
        classId: LMS_CLASS_ID_MAIN,
        studentId,
        status: "APPROVED",
        content: approvedHtml,
        approvedContent: approvedHtml,
        macros: [
          { key: "@learnedFromMindx", value: learned },
          { key: "@suggestionsFromMindx", value: suggestions },
          { key: "@futureDirection", value: future },
        ],
      });

      const seedVerifiedDemo = (cls: string, demoScores: Record<string, number>) => {
        store(cls, [row(ID_A, "Nguyễn An")], [], { sessionNumber: 14 });
        const sid = getRoster(cls)[0].studentId;
        session14EvalRepo.getOrInit(cls, sid);
        session14EvalRepo.saveDraft({
          classId: cls,
          studentId: sid,
          demoScores,
          learnedFromMindx: learned,
          suggestionsFromMindx: suggestions,
          futureDirection: future,
        });
        db.prepare(
          `UPDATE spck_session14_evaluations
           SET status = 'VERIFIED',
               verifiedAt = '2026-12-13 12:00:41',
               updatedAt = '2026-12-13 12:00:41',
               errorMessage = NULL
           WHERE classId = ? AND studentId = ?`
        ).run(cls, sid);
        return sid;
      };

      // Case 1: Live MindX LMS shape — integer `grade: 3`, exact float `demoQuestions` summing to 3.89
      // (with float32 noise like 0.8799999952316284) & APPROVED letter -> MUST STAY VERIFIED with original updatedAt!
      {
        const cls = "VT-C4K-V3946-DEMO-QSUM";
        const sid = seedVerifiedDemo(cls, {
          algorithm: 1.25,
          creativity: 0.88,
          communication: 0.5,
          problemSolving: 0.38,
          computerSkills: 0.88,
        });
        store(
          cls,
          [row(ID_A, "Nguyễn An")],
          [
            {
              ...att(ID_A, "Nguyễn An", "Điểm Demo: 3.89 điểm"),
              commentByAreas: [
                {
                  type: "DEMO",
                  grade: 3,
                  content:
                    "<div><p><strong>Demo2024 | Game Maker:</strong><strong> 3.89 điểm</strong></p></div>",
                  demoQuestions: [
                    { title: "Thuật toán", score: 1.25, maxScore: 2 },
                    { title: "Sáng tạo", score: 0.8799999952316284, maxScore: 1 },
                    { title: "Giao tiếp", score: 0.5, maxScore: 0.5 },
                    { title: "Giải quyết vấn đề", score: 0.3799999952316284, maxScore: 0.5 },
                    { title: "Sử dụng máy tính", score: 0.8799999952316284, maxScore: 1 },
                  ],
                },
              ],
            },
          ],
          {
            sessionNumber: 14,
            studentLetters: [makeApprovedLetter(ID_A)],
            studentLettersStatus: "COMPLETE",
          }
        );
        const ev = session14EvalRepo.findOne(cls, sid)!;
        assert.equal(ev.status, "VERIFIED", "v3.9.46 Case 1: truncated integer DEMO.grade with matching demoQuestions sum (3.89) MUST stay VERIFIED");
        assert.equal(ev.verifiedAt, "2026-12-13 12:00:41");
        assert.equal(ev.updatedAt, "2026-12-13 12:00:41", "v3.9.46 Case 1: MUST NOT bump updatedAt when content matches");
        assert.equal(ev.errorMessage, null);
      }

      // Case 2: Live shape WITHOUT demoQuestions, WITH integer `grade: 3` + decimal `content` ("3.76 điểm") -> MUST stay VERIFIED
      {
        const cls = "VT-C4K-V3946-DEMO-CONTENT";
        const sid = seedVerifiedDemo(cls, {
          algorithm: 1.13,
          creativity: 0.75,
          communication: 0.5,
          problemSolving: 0.38,
          computerSkills: 1.0,
        });
        store(
          cls,
          [row(ID_A, "Nguyễn An")],
          [
            {
              ...att(ID_A, "Nguyễn An", "Điểm Demo: 3.76 điểm"),
              commentByAreas: [
                {
                  type: "DEMO",
                  grade: 3,
                  content:
                    "<div><p><strong>Demo2024 | Game Maker:</strong><strong> 3.76 điểm</strong></p><ul><li>Sáng tạo: 0.75 điểm</li></ul></div>",
                },
              ],
            },
          ],
          {
            sessionNumber: 14,
            studentLetters: [makeApprovedLetter(ID_A)],
            studentLettersStatus: "COMPLETE",
          }
        );
        const ev = session14EvalRepo.findOne(cls, sid)!;
        assert.equal(ev.status, "VERIFIED", "v3.9.46 Case 2: integer DEMO.grade + matching decimal content (3.76) MUST stay VERIFIED");
        assert.equal(ev.updatedAt, "2026-12-13 12:00:41");
      }

      // Case 3 (Negative control — real Demo score drift): demoQuestions sum changed from 3.89 -> 2.50
      // -> MUST demote VERIFIED -> DRAFT with accurate non-letter warning (NOT falsely blaming APPROVED letter!)
      {
        const cls = "VT-C4K-V3946-DEMO-DRIFT";
        const sid = seedVerifiedDemo(cls, {
          algorithm: 1.25,
          creativity: 0.88,
          communication: 0.5,
          problemSolving: 0.38,
          computerSkills: 0.88,
        });
        store(
          cls,
          [row(ID_A, "Nguyễn An")],
          [
            {
              ...att(ID_A, "Nguyễn An", "Điểm Demo: 2.50 điểm"),
              commentByAreas: [
                {
                  type: "DEMO",
                  grade: 2,
                  content: "<div><p><strong>Demo2024:</strong> 2.50 điểm</p></div>",
                  demoQuestions: [
                    { title: "Thuật toán", score: 1.0, maxScore: 2 },
                    { title: "Sáng tạo", score: 0.5, maxScore: 1 },
                    { title: "Giao tiếp", score: 0.5, maxScore: 0.5 },
                    { title: "Giải quyết vấn đề", score: 0.25, maxScore: 0.5 },
                    { title: "Sử dụng máy tính", score: 0.25, maxScore: 1 },
                  ],
                },
              ],
            },
          ],
          {
            sessionNumber: 14,
            studentLetters: [makeApprovedLetter(ID_A)],
            studentLettersStatus: "COMPLETE",
          }
        );
        const ev = session14EvalRepo.findOne(cls, sid)!;
        assert.equal(ev.status, "DRAFT", "v3.9.46 Case 3: real Demo score drift (3.89 vs 2.50) MUST demote VERIFIED -> DRAFT");
        assert.ok(
          !String(ev.errorMessage || "").includes("quản lý khóa APPROVED"),
          `v3.9.46 Case 3: MUST NOT falsely blame APPROVED letter when letter matched 100%, got: ${ev.errorMessage}`
        );
      }

      // Case 4 (Negative control — wildly inconsistent grade: 1 vs demoQuestions sum: 3.89) -> MUST demote VERIFIED -> DRAFT
      {
        const cls = "VT-C4K-V3946-DEMO-BADGRADE";
        const sid = seedVerifiedDemo(cls, {
          algorithm: 1.25,
          creativity: 0.88,
          communication: 0.5,
          problemSolving: 0.38,
          computerSkills: 0.88,
        });
        store(
          cls,
          [row(ID_A, "Nguyễn An")],
          [
            {
              ...att(ID_A, "Nguyễn An", "Điểm Demo: 3.89 điểm"),
              commentByAreas: [
                {
                  type: "DEMO",
                  grade: 1,
                  demoQuestions: [{ title: "Tổng", score: 3.89, maxScore: 5 }],
                },
              ],
            },
          ],
          {
            sessionNumber: 14,
            studentLetters: [makeApprovedLetter(ID_A)],
            studentLettersStatus: "COMPLETE",
          }
        );
        const ev = session14EvalRepo.findOne(cls, sid)!;
        assert.equal(ev.status, "DRAFT", "v3.9.46 Case 4: wildly inconsistent grade=1 vs qSum=3.89 MUST NOT pass");
      }

      // Case 5 ([P2 #1]): Negative or corrupt non-blank scores in demoQuestions / grade MUST fail closed -> DRAFT
      for (const [tag, demoArea] of [
        ["neg-score", { type: "DEMO", grade: 3, demoQuestions: [{ score: 4.89 }, { score: -1.0 }] }],
        [
          "corrupt-q",
          {
            type: "DEMO",
            grade: 3,
            demoQuestions: [{ score: 3.89 }, { score: Number.NaN }, { score: true }, { score: "corrupt" }],
          },
        ],
        ["corrupt-grade", { type: "DEMO", grade: "corrupt", demoQuestions: [{ score: 3.89 }] }],
        ["bool-grade", { type: "DEMO", grade: true, demoQuestions: [{ score: 3.89 }] }],
        ["neg-grade", { type: "DEMO", grade: -3, demoQuestions: [{ score: 3.89 }] }],
      ] as const) {
        const cls = `VT-C4K-V3946-P2-1-${tag.toUpperCase()}`;
        const sid = seedVerifiedDemo(cls, {
          algorithm: 1.25,
          creativity: 0.88,
          communication: 0.5,
          problemSolving: 0.38,
          computerSkills: 0.88,
        });
        store(
          cls,
          [row(ID_A, "Nguyễn An")],
          [{ ...att(ID_A, "Nguyễn An", "Điểm Demo"), commentByAreas: [demoArea] }],
          {
            sessionNumber: 14,
            studentLetters: [makeApprovedLetter(ID_A)],
            studentLettersStatus: "COMPLETE",
          }
        );
        assert.equal(
          session14EvalRepo.findOne(cls, sid)?.status,
          "DRAFT",
          `v3.9.46 P2 #1 (${tag}): corrupt/negative Demo payload MUST fail closed -> DRAFT`
        );
      }

      // Case 6 ([P2 #2]): NFD "điểm" in Demo header MUST match -> VERIFIED; sub-criterion <li> containing "Demo" MUST NOT hijack total!
      {
        const clsNfd = "VT-C4K-V3946-P2-2-NFD";
        const sidNfd = seedVerifiedDemo(clsNfd, {
          algorithm: 1.13,
          creativity: 0.75,
          communication: 0.5,
          problemSolving: 0.38,
          computerSkills: 1.0,
        });
        store(
          clsNfd,
          [row(ID_A, "Nguyễn An")],
          [
            {
              ...att(ID_A, "Nguyễn An", "Điểm Demo"),
              commentByAreas: [
                {
                  type: "DEMO",
                  grade: 3,
                  content: `<div><p><strong>Demo2024 | Game Maker: 3.76 ${"điểm".normalize("NFD")}</strong></p></div>`,
                },
              ],
            },
          ],
          {
            sessionNumber: 14,
            studentLetters: [makeApprovedLetter(ID_A)],
            studentLettersStatus: "COMPLETE",
          }
        );
        assert.equal(
          session14EvalRepo.findOne(clsNfd, sidNfd)?.status,
          "VERIFIED",
          "v3.9.46 P2 #2 (NFD): NFD 'điểm' in Demo header MUST stay VERIFIED"
        );

        const subBulletHtml =
          "<div><p><strong>Chấm điểm sản phẩm: 4.5 điểm</strong></p><ul><li>Kỹ năng Demo thuyết trình: 0.5 điểm</li></ul></div>";

        const clsSubWithGrade = "VT-C4K-V3946-P2-2-SUB-GRADE";
        const sidSubG = seedVerifiedDemo(clsSubWithGrade, {
          algorithm: 1.5,
          creativity: 1.0,
          communication: 0.5,
          problemSolving: 0.5,
          computerSkills: 1.0,
        });
        store(
          clsSubWithGrade,
          [row(ID_A, "Nguyễn An")],
          [
            {
              ...att(ID_A, "Nguyễn An", "Điểm Demo"),
              commentByAreas: [{ type: "DEMO", grade: 4.5, content: subBulletHtml }],
            },
          ],
          {
            sessionNumber: 14,
            studentLetters: [makeApprovedLetter(ID_A)],
            studentLettersStatus: "COMPLETE",
          }
        );
        assert.equal(
          session14EvalRepo.findOne(clsSubWithGrade, sidSubG)?.status,
          "VERIFIED",
          "v3.9.46 P2 #2: sub-criterion <li> 'Demo: 0.5 điểm' MUST NOT override Tier 3 grade=4.5"
        );

        const clsSubNullGrade = "VT-C4K-V3946-P2-2-SUB-NULL";
        const sidSubN = seedVerifiedDemo(clsSubNullGrade, {
          algorithm: 0.5,
          creativity: 0,
          communication: 0,
          problemSolving: 0,
          computerSkills: 0,
        });
        store(
          clsSubNullGrade,
          [row(ID_A, "Nguyễn An")],
          [
            {
              ...att(ID_A, "Nguyễn An", "Điểm Demo"),
              commentByAreas: [{ type: "DEMO", grade: null, content: subBulletHtml }],
            },
          ],
          {
            sessionNumber: 14,
            studentLetters: [makeApprovedLetter(ID_A)],
            studentLettersStatus: "COMPLETE",
          }
        );
        assert.equal(
          session14EvalRepo.findOne(clsSubNullGrade, sidSubN)?.status,
          "DRAFT",
          "v3.9.46 P2 #2: sub-criterion <li> 'Demo: 0.5 điểm' with grade=null MUST NOT falsely verify 0.5"
        );
      }
    }
    console.log("  -> PASS [v3.9.46] Live MindX LMS DEMO grade/demoQuestions/content matching.");

    console.log(
      "\n✅ ALL v3.9.41+v3.9.46 STUDENT LETTERS SYNC, DEMO FLOAT SCORE & L15 EDGE CASE TESTS PASSED!"
    );
  } finally {
    setLmsHttpTransportForTest(null);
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
