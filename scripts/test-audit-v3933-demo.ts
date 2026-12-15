/**
 * MINDX AUTOMATION BOT — ISOLATED REGRESSION SUITE FOR AUDIT v3.9.32 DEMO SHEET FIXES (F08, F09, F14)
 * 100% hermetically isolated in `os.tmpdir()` — zero mutation of real `data/`, `temp_submissions/`, or `next-env.d.ts`.
 *
 * Covers:
 *  - [F09] Strict whole-token Google Drive folder title matching (`doesDriveFolderTitleMatchClassId`,
 *          `detectForeignClassCodeInDriveFolderTitle`, `extractDriveFolderNameFromPageTitle`):
 *          rejects `VT-C4K-CSI150`, `VT-C4K-CSI15-HB`, `HN-C4K-CSI15`, `CSI150` when targeting `VT-C4K-CSI15`,
 *          fails closed on tied ambiguous duplicate class folders, while accepting exact/decorated `VT-C4K-CSI10`
 *          and valid parent folders (`CSI`, `2. GA`, `CODING - SPCK`, empty).
 *  - [F08] Drive cleanup safety:
 *          * `before-cleanup`: drift during Read-after-Write verify -> `old` intact, `new` trashed, 0 SUCCESS.
 *          * `before-trash` (menu & keyboard fallback): drift during row select / menu open -> aborts BEFORE
 *            clicking Move to trash / Delete -> `old` intact, `new` trashed, 0 SUCCESS.
 *          * `after-trash`: drift after trashing the sole pre-existing `old` sheet -> preserves `new` (never
 *            trashes BOTH old & new), logs WARN + ERROR, 0 SUCCESS.
 *          * `unrelated`: newly-appeared same-title `other_sheet`, foreign `_staging_gsheet_UNRELATED_*`, and
 *            pre-existing other-class `_staging_gsheet_VT-C4K-OTHER_*` are NEVER trashed.
 *  - [F14] Input drift before publish:
 *          * `roster-change` (add student, deactivate/rename student, and `enableAiPreScore: false` mode)
 *            -> aborts with `DemoSheetOwnershipDriftError`, `old` intact, 0 SUCCESS.
 *          * `file-change` (in-place overwrite different length & exact same byte length, plus mid-AI edit)
 *            -> SHA-256 evidence digest detects change without DB version bump -> aborts cleanly, `old` intact, 0 SUCCESS.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";

const ROOT = process.cwd();

function sha256FileIfExists(p: string): string | null {
  return fs.existsSync(p)
    ? crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex")
    : null;
}

const PROTECTED_REAL_FILES = [
  path.join(ROOT, "data", "mindx_bot.db"),
  path.join(ROOT, "data", "running_classes.json"),
  path.join(ROOT, "data", "config", "lms_class_ids.json"),
  path.join(ROOT, "next-env.d.ts"),
];
const PROTECTED_SHA_BEFORE = new Map<string, string | null>(
  PROTECTED_REAL_FILES.map((p) => [p, sha256FileIfExists(p)])
);

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3933-demo-"));
const tempConfigDir = path.join(tempRoot, "config");
const tempSpckRoot = path.join(tempRoot, "spck_root");
const tempRoleDir = path.join(tempRoot, "role-state");

fs.mkdirSync(path.join(tempConfigDir, "demo-sheet-templates"), { recursive: true });
fs.mkdirSync(tempSpckRoot, { recursive: true });
fs.mkdirSync(tempRoleDir, { recursive: true });

const MINIMAL_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64"
);
fs.writeFileSync(path.join(tempConfigDir, "default-spck-thumbnail.png"), MINIMAL_1X1_PNG);
fs.copyFileSync(
  path.join(ROOT, "data", "config", "demo-sheet-templates", "CSI.xlsx"),
  path.join(tempConfigDir, "demo-sheet-templates", "CSI.xlsx")
);
fs.writeFileSync(path.join(tempRoot, "running_classes.json"), "[]\n", "utf8");
fs.writeFileSync(path.join(tempConfigDir, "lms_class_ids.json"), "{}\n", "utf8");

process.env.MINDX_DB_PATH = path.join(tempRoot, "audit_v3933_demo.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = tempRoleDir;
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = tempRoot;
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";
process.env.MINDX_DISABLE_BROWSER_EXPORT_FALLBACK = "1";
process.env.GEMINI_API_KEY = "AIzaDummyTestKeyV3933Demo_NeverLive";

async function main() {
  const unhandledRejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandledRejections.push(reason);
  process.on("unhandledRejection", onUnhandled);

  const { closeDb, getDb, studentRepo } = await import("../src/lib/db/sqlite");
  const {
    generateDemoSheetAiPreScoresForClass,
    hasClassRosterDrifted,
    hasStudentOwnershipDrifted,
    isDemoSheetOwnershipDriftError,
    loadDemoOwnershipSnapshot,
  } = await import("../src/lib/gemini/spck-demo-sheet-scorer");
  const {
    createAndUploadClassDemoSheetToDrive,
    detectForeignClassCodeInDriveFolderTitle,
    doesDriveFolderTitleMatchClassId,
    extractDriveFolderNameFromPageTitle,
    getDemoSheetTitleForClass,
  } = await import("../src/lib/playwright/spck-demo-sheet");

  try {
    console.log("🚀 BẮT ĐẦU KIỂM THỬ CÔ LẬP AUDIT v3.9.33 DEMO SHEET (F08, F09, F14)");
    console.log("   Thư mục cô lập:", tempRoot);

    // =========================================================================
    // [F09-PURE] Strict Drive Folder Title Matching & Foreign Class Detection
    // =========================================================================
    console.log("\n[F09-PURE] Kiểm tra đối chiếu tiêu đề thư mục Drive chặt theo token...");
    assert.equal(extractDriveFolderNameFromPageTitle("VT-C4K-CSI15 - Google Drive"), "VT-C4K-CSI15");
    assert.equal(extractDriveFolderNameFromPageTitle("VT-C4K-CSI150 | Google Drive"), "VT-C4K-CSI150");

    // Valid exact / decorated matches
    assert.equal(doesDriveFolderTitleMatchClassId("VT-C4K-CSI15 - Google Drive", "VT-C4K-CSI15"), true);
    assert.equal(doesDriveFolderTitleMatchClassId("VT-C4K-CSI15", "VT-C4K-CSI15"), true);
    assert.equal(doesDriveFolderTitleMatchClassId("Lớp VT-C4K-CSI15 - Google Drive", "VT-C4K-CSI15"), true);
    assert.equal(doesDriveFolderTitleMatchClassId("VT-C4K-CSI15 (SPCK) - Google Drive", "VT-C4K-CSI15"), true);
    assert.equal(detectForeignClassCodeInDriveFolderTitle("VT-C4K-CSI15 - Google Drive", "VT-C4K-CSI15"), null);

    // Prefix / suffix / different campus / different cohort MUST NOT match AND MUST detect foreign class code
    for (const [title, expectedClass, expectedForeign] of [
      ["VT-C4K-CSI150 - Google Drive", "VT-C4K-CSI15", "VT-C4K-CSI150"],
      ["VT-C4K-CSI15A - Google Drive", "VT-C4K-CSI15", "VT-C4K-CSI15A"],
      ["VT-C4K-CSI15-HB - Google Drive", "VT-C4K-CSI15", "VT-C4K-CSI15-HB"],
      ["VT-C4K-CSI15_BACKUP - Google Drive", "VT-C4K-CSI15", "VT-C4K-CSI15_BACKUP"],
      ["HN-C4K-CSI15 - Google Drive", "VT-C4K-CSI15", "HN-C4K-CSI15"],
      ["VT-C4K-CSI14 - Google Drive", "VT-C4K-CSI15", "VT-C4K-CSI14"],
      ["CSI150 - Google Drive", "VT-C4K-CSI15", "CSI150"],
      ["VT-ROB-ARMB130 - Google Drive", "VT-ROB-ARMB13", "VT-ROB-ARMB130"],
    ] as const) {
      assert.equal(
        doesDriveFolderTitleMatchClassId(title, expectedClass),
        false,
        `[F09-PURE] '${title}' KHÔNG được khớp '${expectedClass}'!`
      );
      assert.equal(
        detectForeignClassCodeInDriveFolderTitle(title, expectedClass),
        expectedForeign,
        `[F09-PURE] '${title}' phải phát hiện mã lớp ngoại lai '${expectedForeign}'!`
      );
    }

    // Valid generic parent/course folders MUST NOT trigger foreign class rejection
    for (const parentTitle of [
      "",
      "CSI - Google Drive",
      "2. GA - Google Drive",
      "CODING - SPCK - Google Drive",
      "ROBOTICS - SPCK - Google Drive",
      "CSI 2026 - Google Drive",
    ]) {
      assert.equal(doesDriveFolderTitleMatchClassId(parentTitle, "VT-C4K-CSI15"), false);
      assert.equal(
        detectForeignClassCodeInDriveFolderTitle(parentTitle, "VT-C4K-CSI15"),
        null,
        `[F09-PURE] Thư mục cha hợp lệ '${parentTitle}' không được bị coi là lớp khác!`
      );
    }
    console.log("  -> PASS [F09-PURE].");

    // =========================================================================
    // Shared E2E Mock Runner for F08, F09, F14 Scenarios
    // =========================================================================
    const db = getDb();
    const base = "http://127.0.0.1:1";
    const oldId = "old_sheet_12345678901234";
    const newId = "new_sheet_12345678901234";
    const otherId = "other_sheet_12345678901234";
    const stageForeignNewId = "stage_item_12345678901234";
    const stageOtherClassPreId = "stage_other_cls_1234567890";

    type ScenarioMode =
      | "control"
      | "before-cleanup"
      | "before-trash"
      | "before-trash-keyboard"
      | "after-trash"
      | "unrelated"
      | "class-prefix"
      | "other-campus"
      | "ambiguous-dup"
      | "roster-add"
      | "roster-deactivate"
      | "roster-no-ai"
      | "file-change-diff-len"
      | "file-change-same-len";

    const runScenario = async (mode: ScenarioMode, idx: number) => {
      const classId = `VT-C4K-CSI${50 + idx}`;
      const title = getDemoSheetTitleForClass(classId);
      const rootDir = path.join(tempSpckRoot, classId);
      const folder = path.join(rootDir, "Student One");
      const file = path.join(folder, "project.py");
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(file, "def run():\n    return 'FIRST VERSION'\n", "utf8");

      studentRepo.upsert({ classId, studentId: "A", fullName: "Student One", isActive: 1 });
      db.prepare(
        "INSERT INTO spck_uploads(classId,studentId,localFolderPath,isConfirmedByTeacher,attachmentsJson) VALUES (?,'A',?,1,?)"
      ).run(classId, folder, JSON.stringify([file]));
      db.prepare(
        "INSERT INTO spck_session_submissions(classId,studentId,sessionNumber,localFolderPath,isConfirmedByTeacher,draftStatus,draftVersion) VALUES (?,'A',14,?,1,'WAITING_APPROVAL',4)"
      ).run(classId, folder);

      let url = "";
      let onPopup: ((p: any) => void) | null = null;
      let typed = "";
      let tabs: string[] = [];
      let created = false;
      let imported = false;
      let loaded = false;
      let selected = "";
      let drifted = false;
      const tossed: string[] = [];
      const events: string[] = [];

      const folderTitle =
        mode === "class-prefix"
          ? `${classId}0 - Google Drive`
          : mode === "other-campus"
            ? `${classId.replace(/^VT-/, "HN-")} - Google Drive`
            : mode === "ambiguous-dup"
              ? "CSI - Google Drive"
              : `${classId} - Google Drive`;

      const bumpVersionDrift = () => {
        if (drifted) return;
        drifted = true;
        events.push("version-change");
        db.prepare(
          "UPDATE spck_session_submissions SET draftVersion = draftVersion + 1 WHERE classId = ? AND studentId = 'A'"
        ).run(classId);
      };

      const locator = (sel: string): any => ({
        first() {
          return this;
        },
        last() {
          return this;
        },
        filter() {
          return this;
        },
        locator,
        waitFor: async () => {},
        count: async () => 1,
        evaluate: async () => "",
        isVisible: async () => {
          if (
            mode === "before-trash-keyboard" &&
            sel.startsWith('[role="menuitem"]') &&
            sel.includes("Move to trash")
          ) {
            return false;
          }
          return true;
        },
        inputValue: async () => typed,
        fill: async (s: string) => {
          typed = s;
        },
        press: async () => {},
        selectOption: async () => {},
        click: async () => {
          if (sel.includes("Google Sheets") && onPopup) {
            created = true;
            onPopup(sheetPage);
          }
          if (sel.includes("import-data")) imported = true;
          const m = sel.match(/data-id="([^"]+)"/);
          if (sel.includes("data-target") && m) {
            selected = m[1];
            events.push(`select:${selected}`);
            if ((mode === "before-trash" || mode === "before-trash-keyboard") && selected === oldId) {
              bumpVersionDrift();
            }
          }
          if (sel.startsWith('[role="menuitem"]') && sel.includes("Move to trash")) {
            tossed.push(selected);
            events.push(`trash:${selected}`);
            if (mode === "after-trash" && selected === oldId) {
              bumpVersionDrift();
            }
          }
        },
        setInputFiles: async ([payload]: any[]) => {
          const xml = new AdmZip(payload.buffer).getEntry("xl/workbook.xml")!.getData().toString("utf8");
          tabs = Array.from(xml.matchAll(/<sheet\b[^>]*?\bname="([^"]+)"/gi)).map((m) => m[1].trim());
        },
      });

      const sheetPage = {
        locator,
        url: () => `${base}/spreadsheets/d/${newId}/edit`,
        frames: () => [],
        close: async () => {},
        waitForTimeout: async () => {},
        waitForLoadState: async () => {},
        evaluate: async (fn: any) =>
          String(fn).includes("hasXlsxBadge") ? { tabs, hasXlsxBadge: false } : "settled",
      };

      const drivePage = {
        goto: async (to: string) => {
          url = to;
        },
        title: async () => folderTitle,
        url: () => url,
        locator,
        keyboard: {
          press: async (key: string) => {
            if (key === "Delete") {
              tossed.push(selected);
              events.push(`trash:${selected}`);
            }
          },
        },
        context: () => ({
          on: (_e: string, fn: any) => {
            onPopup = fn;
          },
          off: () => {},
        }),
        waitForTimeout: async () => {},
        reload: async () => {
          loaded = true;
        },
        evaluate: async (fn: any) => {
          if (typeof fn === "string") return;
          if (mode === "ambiguous-dup") {
            if (url.includes("DUP_CAND_")) {
              return [];
            }
            return [
              { id: "DUP_CAND_1_1234567890", name: classId, isFolder: true, isGoogleSheet: false, isExcelFile: false },
              { id: "DUP_CAND_2_1234567890", name: classId, isFolder: true, isGoogleSheet: false, isExcelFile: false },
            ];
          }
          if (loaded && mode === "before-cleanup") bumpVersionDrift();
          if (loaded && (mode === "roster-add" || mode === "roster-no-ai") && !drifted) {
            studentRepo.upsert({ classId, studentId: "B", fullName: "Student Two", isActive: 1 });
            drifted = true;
            events.push("roster+1");
          }
          if (loaded && mode === "roster-deactivate" && !drifted) {
            db.prepare("UPDATE students SET isActive = 0 WHERE classId = ? AND studentId = 'A'").run(classId);
            drifted = true;
            events.push("roster-deactivate");
          }
          if (loaded && mode === "file-change-diff-len" && !drifted) {
            fs.writeFileSync(file, "def run():\n    return 'SECOND VERSION'\n", "utf8");
            drifted = true;
            events.push("file-diff-len");
          }
          if (loaded && mode === "file-change-same-len" && !drifted) {
            // Exact same byte length (38 bytes) as "'FIRST VERSION'"
            fs.writeFileSync(file, "def run():\n    return 'SECON VERSION'\n", "utf8");
            drifted = true;
            events.push("file-same-len");
          }
          const ids = [
            oldId,
            ...(mode === "unrelated" ? [stageOtherClassPreId] : []),
            ...(loaded ? [newId] : []),
            ...(loaded && mode === "unrelated" ? [otherId, stageForeignNewId] : []),
          ];
          return ids
            .filter((id) => !tossed.includes(id))
            .map((id) => ({
              id,
              name:
                id === stageForeignNewId
                  ? "_staging_gsheet_UNRELATED_12345.xlsx"
                  : id === stageOtherClassPreId
                    ? "_staging_gsheet_VT-C4K-OTHER99_999.xlsx"
                    : title,
              isGoogleSheet: id !== stageForeignNewId && id !== stageOtherClassPreId,
              isFolder: false,
              isExcelFile: id === stageForeignNewId || id === stageOtherClassPreId,
            }));
        },
      };

      let result: any = null;
      let err: any = null;
      try {
        result = await createAndUploadClassDemoSheetToDrive({
          classId,
          localClassFolderPath: rootDir,
          driveFolderUrl: "https://drive.google.com/drive/folders/MOCK_CLASS_FOLDER_123456789",
          enableAiPreScore: mode !== "roster-no-ai",
          _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
          _testAiScorerOverride: async ({ scorableCriteria }) => ({
            criteria: scorableCriteria.map((c) => ({
              rowNumber: c.rowNumber,
              rating: "Tốt" as const,
              evidenceNote: "v3933 mock",
            })),
            bgkQuestions: [],
          }),
          _testHarness: { page: drivePage as any, driveBaseUrl: base, sheetsBaseUrl: base },
        });
      } catch (e) {
        err = e;
      }

      const successes = Number(
        (
          db
            .prepare(
              "SELECT COUNT(*) AS n FROM job_logs WHERE jobType = 'SPCK_DEMO_SHEET' AND classId = ? AND level = 'SUCCESS'"
            )
            .get(classId) as { n: number }
        )?.n || 0
      );
      const warns = db
        .prepare(
          "SELECT message FROM job_logs WHERE jobType = 'SPCK_DEMO_SHEET' AND classId = ? AND level = 'WARN'"
        )
        .all(classId) as Array<{ message: string }>;

      return { classId, result, err, created, imported, tossed, events, successes, warns };
    };

    // =========================================================================
    // [F08 + F09 + F14 E2E] Execute & Assert All Scenarios
    // =========================================================================
    console.log("\n[F08 / F09 / F14 E2E] Chạy toàn bộ kịch bản mô phỏng Demo Sheet...");

    // 1. Control
    const rControl = await runScenario("control", 1);
    assert.equal(rControl.err, null);
    assert.equal(rControl.successes, 1);
    assert.deepEqual(rControl.tossed, [oldId]);

    // 2. F08 before-cleanup
    const rBeforeCleanup = await runScenario("before-cleanup", 2);
    assert.equal(isDemoSheetOwnershipDriftError(rBeforeCleanup.err), true);
    assert.equal(rBeforeCleanup.successes, 0);
    assert.deepEqual(rBeforeCleanup.tossed, [newId], "[F08:before-cleanup] Chỉ được dọn bảng mới, giữ nguyên bảng cũ!");

    // 3. F08 before-trash (context menu path)
    const rBeforeTrash = await runScenario("before-trash", 3);
    assert.equal(isDemoSheetOwnershipDriftError(rBeforeTrash.err), true);
    assert.equal(rBeforeTrash.successes, 0);
    assert.equal(rBeforeTrash.tossed.includes(oldId), false, "[F08:before-trash] KHÔNG được xóa bảng cũ sau khi drift trong lúc mở menu!");
    assert.equal(rBeforeTrash.tossed.includes(newId), true, "[F08:before-trash] Phải dọn bảng mới khi bảng cũ vẫn còn!");

    // 4. F08 before-trash (Delete keyboard fallback path)
    const rBeforeTrashKb = await runScenario("before-trash-keyboard", 4);
    assert.equal(isDemoSheetOwnershipDriftError(rBeforeTrashKb.err), true);
    assert.equal(rBeforeTrashKb.successes, 0);
    assert.equal(rBeforeTrashKb.tossed.includes(oldId), false, "[F08:before-trash-kb] KHÔNG được nhấn Delete vào bảng cũ sau khi drift!");
    assert.equal(rBeforeTrashKb.tossed.includes(newId), true);

    // 5. F08 after-trash (sole pre-existing old sheet already trashed -> MUST preserve new_sheet!)
    const rAfterTrash = await runScenario("after-trash", 5);
    assert.equal(isDemoSheetOwnershipDriftError(rAfterTrash.err), true);
    assert.equal(rAfterTrash.successes, 0);
    assert.equal(rAfterTrash.tossed.includes(oldId), true);
    assert.equal(rAfterTrash.tossed.includes(newId), false, "[F08:after-trash] TUYỆT ĐỐI không xóa cả bảng mới khi bảng cũ duy nhất đã vào Thùng rác!");
    assert.ok(
      rAfterTrash.warns.some((w) => w.message.includes(newId)),
      "[F08:after-trash] Phải ghi log WARN thông báo giữ nguyên bảng mới trên Drive!"
    );

    // 6. F08 unrelated (newly appeared same-title sheet, foreign staging, pre-existing other-class staging)
    const rUnrelated = await runScenario("unrelated", 6);
    assert.equal(rUnrelated.err, null);
    assert.equal(rUnrelated.successes, 1);
    assert.deepEqual(
      rUnrelated.tossed,
      [oldId],
      `[F08:unrelated] Chỉ được xóa old_sheet có từ đầu, không được xóa other/stage! Thực tế: ${JSON.stringify(rUnrelated.tossed)}`
    );

    // 7. F09 class-prefix (`VT-C4K-CSI570` vs `VT-C4K-CSI57`)
    const rPrefix = await runScenario("class-prefix", 7);
    assert.ok(rPrefix.err && /Wrong Class Drive Folder/i.test(rPrefix.err.message));
    assert.equal(rPrefix.created, false);
    assert.equal(rPrefix.successes, 0);
    assert.deepEqual(rPrefix.tossed, []);

    // 8. F09 other-campus (`HN-C4K-CSI58` vs `VT-C4K-CSI58`)
    const rCampus = await runScenario("other-campus", 8);
    assert.ok(rCampus.err && /Wrong Class Drive Folder/i.test(rCampus.err.message));
    assert.equal(rCampus.created, false);
    assert.equal(rCampus.successes, 0);
    assert.deepEqual(rCampus.tossed, []);

    // 9. F09 ambiguous duplicate class folders
    const rAmbig = await runScenario("ambiguous-dup", 9);
    assert.ok(rAmbig.err && /Ambiguous Class Drive Folder/i.test(rAmbig.err.message));
    assert.equal(rAmbig.created, false);
    assert.equal(rAmbig.successes, 0);
    assert.deepEqual(rAmbig.tossed, []);

    // 10. F14 roster-add
    const rRosterAdd = await runScenario("roster-add", 10);
    assert.equal(isDemoSheetOwnershipDriftError(rRosterAdd.err), true);
    assert.equal(rRosterAdd.successes, 0);
    assert.equal(rRosterAdd.tossed.includes(oldId), false);
    assert.equal(rRosterAdd.tossed.includes(newId), true);

    // 11. F14 roster-deactivate
    const rRosterDeact = await runScenario("roster-deactivate", 11);
    assert.equal(isDemoSheetOwnershipDriftError(rRosterDeact.err), true);
    assert.equal(rRosterDeact.successes, 0);
    assert.equal(rRosterDeact.tossed.includes(oldId), false);
    assert.equal(rRosterDeact.tossed.includes(newId), true);

    // 12. F14 roster-no-ai (`enableAiPreScore: false` still enforces roster drift guard!)
    const rRosterNoAi = await runScenario("roster-no-ai", 12);
    assert.equal(isDemoSheetOwnershipDriftError(rRosterNoAi.err), true);
    assert.equal(rRosterNoAi.successes, 0);
    assert.equal(rRosterNoAi.tossed.includes(oldId), false);
    assert.equal(rRosterNoAi.tossed.includes(newId), true);

    // 13. F14 file-change (different length)
    const rFileDiff = await runScenario("file-change-diff-len", 13);
    assert.equal(isDemoSheetOwnershipDriftError(rFileDiff.err), true);
    assert.equal(rFileDiff.successes, 0);
    assert.equal(rFileDiff.tossed.includes(oldId), false);
    assert.equal(rFileDiff.tossed.includes(newId), true);

    // 14. F14 file-change (exact same byte length)
    const rFileSame = await runScenario("file-change-same-len", 14);
    assert.equal(isDemoSheetOwnershipDriftError(rFileSame.err), true);
    assert.equal(rFileSame.successes, 0);
    assert.equal(rFileSame.tossed.includes(oldId), false);
    assert.equal(rFileSame.tossed.includes(newId), true);

    console.log("  -> PASS [F08 / F09 / F14 E2E] (14/14 kịch bản).");

    // =========================================================================
    // [F14-UNIT] Direct snapshot & mid-AI in-place file edit detection
    // =========================================================================
    console.log("\n[F14-UNIT] Kiểm tra trực tiếp hasClassRosterDrifted & sửa tệp giữa lúc AI đang chạy...");
    const cidUnit = "VT-C4K-CSI90";
    const unitRoot = path.join(tempSpckRoot, cidUnit);
    const unitStuDir = path.join(unitRoot, "Nguyễn Minh An");
    const unitPy = path.join(unitStuDir, "main.py");
    fs.mkdirSync(unitStuDir, { recursive: true });
    fs.writeFileSync(unitPy, "print('V1_CONTENT')\n", "utf8");
    studentRepo.upsert({ classId: cidUnit, studentId: "U1", fullName: "Nguyễn Minh An", isActive: 1 });
    db.prepare(
      "INSERT INTO spck_uploads(classId,studentId,localFolderPath,isConfirmedByTeacher,attachmentsJson) VALUES (?,'U1',?,1,?)"
    ).run(cidUnit, unitStuDir, JSON.stringify([unitPy]));

    const unitTabs = [{ studentId: "U1", fullName: "Nguyễn Minh An", tabName: "Nguyễn Minh An" }];
    const snap1 = await loadDemoOwnershipSnapshot({
      classId: cidUnit,
      studentTabs: unitTabs,
      localClassFolderPath: unitRoot,
      checkAborted: () => false,
    });
    const snap1Again = await loadDemoOwnershipSnapshot({
      classId: cidUnit,
      studentTabs: unitTabs,
      localClassFolderPath: unitRoot,
      checkAborted: () => false,
    });
    assert.equal(hasClassRosterDrifted(snap1, snap1Again), false);
    assert.equal(hasStudentOwnershipDrifted("U1", snap1, snap1Again), false);

    // Same-byte-length in-place edit -> hasStudentOwnershipDrifted === true, hasClassRosterDrifted === false
    fs.writeFileSync(unitPy, "print('V2_CONTENT')\n", "utf8");
    const snapAfterFile = await loadDemoOwnershipSnapshot({
      classId: cidUnit,
      studentTabs: unitTabs,
      localClassFolderPath: unitRoot,
      checkAborted: () => false,
    });
    assert.equal(hasClassRosterDrifted(snap1, snapAfterFile), false);
    assert.equal(hasStudentOwnershipDrifted("U1", snap1, snapAfterFile), true);

    // Roster change (add U2) -> hasClassRosterDrifted === true
    studentRepo.upsert({ classId: cidUnit, studentId: "U2", fullName: "Trần Gia Bảo", isActive: 1 });
    const snapAfterRoster = await loadDemoOwnershipSnapshot({
      classId: cidUnit,
      studentTabs: unitTabs,
      localClassFolderPath: unitRoot,
      checkAborted: () => false,
    });
    assert.equal(hasClassRosterDrifted(snapAfterFile, snapAfterRoster), true);

    // Mid-AI in-place edit -> generateDemoSheetAiPreScoresForClass discards stale AI score as OWNERSHIP_DRIFT
    const csiTplBuf = fs.readFileSync(
      path.join(tempConfigDir, "demo-sheet-templates", "CSI.xlsx")
    );
    const midAiRes = await generateDemoSheetAiPreScoresForClass({
      classId: cidUnit,
      studentTabs: unitTabs,
      templateBuffer: csiTplBuf,
      localClassFolderPath: unitRoot,
      _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
      _testAiScorerOverride: async ({ scorableCriteria }) => {
        fs.writeFileSync(unitPy, "print('V3_CONTENT')\n", "utf8");
        return {
          criteria: scorableCriteria.map((c) => ({
            rowNumber: c.rowNumber,
            rating: "Chưa đạt" as const,
            evidenceNote: "Stale score from V2",
          })),
          bgkQuestions: [],
        };
      },
    });
    assert.equal(midAiRes.preScoredCount, 0, "[F14-UNIT] Kết quả AI dựa trên tệp cũ phải bị hủy!");
    assert.equal(midAiRes.byTabName["Nguyễn Minh An"]?.skippedReason, "OWNERSHIP_DRIFT");
    assert.deepEqual(midAiRes.ownershipDriftStudentIds, ["U1"]);
    console.log("  -> PASS [F14-UNIT].");

    assert.equal(
      unhandledRejections.length,
      0,
      `Phát hiện ${unhandledRejections.length} unhandledRejection!`
    );
    console.log("\n✅ PASS TOÀN BỘ BỘ KIỂM THỬ AUDIT v3.9.33 DEMO SHEET (F08, F09, F14)!");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    try {
      closeDb();
    } catch {}
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
    for (const p of PROTECTED_REAL_FILES) {
      assert.equal(
        sha256FileIfExists(p),
        PROTECTED_SHA_BEFORE.get(p) ?? null,
        `Dữ liệu thật bị thay đổi ngoài ý muốn: ${p}`
      );
    }
  }
}

main().catch((err) => {
  console.error("❌ AUDIT v3.9.33 DEMO TEST FAILED:", err);
  process.exit(1);
});
