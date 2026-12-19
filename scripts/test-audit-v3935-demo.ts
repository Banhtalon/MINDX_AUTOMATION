/**
 * MINDX AUTOMATION BOT — ISOLATED REGRESSION SUITE FOR AUDIT v3.9.34 DEMO SHEET & DRIVE TRASH FIXES (H09, H10, H13)
 * 100% hermetically isolated in `os.tmpdir()` — zero mutation of real `data/`, `temp_submissions/`, or `next-env.d.ts`.
 *
 * Covers:
 *  - [H10] NEVER delete teacher's local `<sheetTitle>.xlsx` file by filename match:
 *          * H10a: Pre-existing `<sheetTitle>.xlsx` with `Teacher notes` / grade `9` in B2 stays 100% intact byte-for-byte.
 *          * H10b: Bot-created Demo workbook `.xlsx` subsequently edited by teacher stays 100% intact byte-for-byte.
 *  - [H09] Live Drive re-listing right before clicking Trash / pressing Delete (and before confirming modal)
 *          for EVERY pre-existing item including the 1st item:
 *          * H09a (menu-click & Delete-key paths): `new_sheet` vanishes right as `old_sheet` row is selected ->
 *            Escape dismissed, 0 trash of `old_sheet`, 0 SUCCESS, throws `[New Demo Sheet Missing]`.
 *          * H09a-renamed: `new_sheet` renamed to unrelated title right as `old_sheet` row is selected ->
 *            0 trash of `old_sheet`, 0 SUCCESS.
 *          * H09b (menu-click & Delete-key paths + type-change): `old_sheet` renamed to `"Personal grades"` (or
 *            changed to non-sheet) right as row is selected -> Escape dismissed, 0 trash of `old_sheet`, WARN logged.
 *          * H09-confirm-dialog: `new_sheet` vanishes OR `old_sheet` renamed WHILE confirmation modal is open ->
 *            0 `confirmed-trash`, dialog dismissed cleanly.
 *          * H09-control: clean export still trashes `old_sheet`, preserves `new_sheet`, logs 1 SUCCESS.
 *  - [H13] Stop Bot + Resume Bot (`stopEpoch`) protection inside `confirmDriveTrashDialogIfPresent` & Drive trash:
 *          * H13a/b: Demo Sheet menu-click trash confirm dialog with Stop+Resume BEFORE and DURING `waitForTimeout(350)` ->
 *            0 `confirmed-trash`, Cancel/Escape dismiss, 0 SUCCESS, Stop error thrown.
 *          * H13c: Demo Sheet Delete-key trash confirm dialog with Stop+Resume BEFORE and DURING `waitForTimeout(350)` ->
 *            0 `confirmed-trash`, Cancel/Escape dismiss, 0 SUCCESS, Stop error thrown.
 *          * H13d: Direct unit tests for `confirmDriveTrashDialogIfPresent` (stale epoch, mid-wait epoch change,
 *            `assertBeforeConfirm` abort, and valid confirm control).
 *          * H13e: `spck-drive-uploader.ts` (`uploadFilesIntoDriveFolder` stale trash via menu-click & Delete-key)
 *            with Stop+Resume at confirmation dialog -> 0 `confirmed-trash`, Stop error thrown.
 *          * H13f: Fresh Demo Sheet export started AFTER `resumeQueue()` succeeds normally with the new `stopEpoch`.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";

function writeMinimalXlsxFixture(
  filePath: string,
  sheetName: string,
  studentLabel: string,
  scoreValue: number
): void {
  const zip = new AdmZip();
  zip.addFile(
    "[Content_Types].xml",
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>` +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
        `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
        `</Types>`,
      "utf8"
    )
  );
  zip.addFile(
    "_rels/.rels",
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
        `</Relationships>`,
      "utf8"
    )
  );
  zip.addFile(
    "xl/workbook.xml",
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>` +
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
        `<sheets><sheet name="${sheetName}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "utf8"
    )
  );
  zip.addFile(
    "xl/_rels/workbook.xml.rels",
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
        `</Relationships>`,
      "utf8"
    )
  );
  zip.addFile(
    "xl/worksheets/sheet1.xml",
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>` +
        `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
        `<row r="1"><c r="A1" t="inlineStr"><is><t>Private marks</t></is></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>${studentLabel}</t></is></c><c r="B2"><v>${scoreValue}</v></c></row>` +
        `</sheetData></worksheet>`,
      "utf8"
    )
  );
  zip.writeZip(filePath);
}

function readMinimalXlsxMarker(filePath: string, expectedSheet: string, expectedVal: number): void {
  const zip = new AdmZip(filePath);
  const wbXml = zip.readAsText("xl/workbook.xml");
  assert.ok(wbXml.includes(`name="${expectedSheet}"`), `Workbook must contain sheet "${expectedSheet}"`);
  const sheetEntries = zip
    .getEntries()
    .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.entryName));
  const combined = sheetEntries.map((e) => e.getData().toString("utf8")).join("\n");
  assert.ok(combined.includes(`<v>${expectedVal}</v>`), `Workbook must contain cell value ${expectedVal}`);
}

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
  path.join(ROOT, "data", "config", "grading_rubrics.json"),
  path.join(ROOT, "next-env.d.ts"),
];
const PROTECTED_SHA_BEFORE = new Map<string, string | null>(
  PROTECTED_REAL_FILES.map((p) => [p, sha256FileIfExists(p)])
);

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3935-demo-"));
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

process.env.MINDX_DB_PATH = path.join(tempRoot, "audit_v3935_demo.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = tempRoleDir;
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = tempRoot;
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";
process.env.MINDX_DISABLE_BROWSER_EXPORT_FALLBACK = "1";
process.env.GEMINI_API_KEY = "AIzaDummyTestKeyV3935Demo_NeverLive";

async function main() {
  const unhandledRejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandledRejections.push(reason);
  process.on("unhandledRejection", onUnhandled);

  const { closeDb, getDb, studentRepo } = await import("../src/lib/db/sqlite");
  const {
    buildDemoScoringWorkbookBuffer,
    createAndUploadClassDemoSheetToDrive,
    getDemoSheetTitleForClass,
  } = await import("../src/lib/playwright/spck-demo-sheet");
  const {
    confirmDriveTrashDialogIfPresent,
    uploadFilesIntoDriveFolder,
  } = await import("../src/lib/playwright/spck-drive-uploader");
  const { taskQueue } = await import("../src/lib/queue/task-queue");

  try {
    console.log("🚀 BẮT ĐẦU KIỂM THỬ CÔ LẬP AUDIT v3.9.35 DEMO SHEET & DRIVE TRASH (H09, H10, H13)");
    console.log("   Thư mục cô lập:", tempRoot);

    const db = getDb();
    const base = "http://127.0.0.1:1";
    const oldId = "old_sheet_39350000000001";
    const newId = "new_sheet_39350000000001";

    type DemoMode =
      | "control"
      | "H10-teacher-xlsx"
      | "H10-bot-edited-xlsx"
      | "H09a-menu"
      | "H09a-delete"
      | "H09a-new-renamed"
      | "H09b-menu"
      | "H09b-delete"
      | "H09b-type-changed"
      | "H09a-confirm-wait"
      | "H09b-confirm-wait"
      | "H13-menu-before-wait"
      | "H13-menu-during-wait"
      | "H13-delete-before-wait"
      | "H13-delete-during-wait"
      | "H13-post-resume-control";

    const runDemoScenario = async (mode: DemoMode, idx: number) => {
      const classId = `VT-C4K-CSI${100 + idx}`;
      const title = getDemoSheetTitleForClass(classId);
      const rootDir = path.join(tempSpckRoot, classId);
      const folder = path.join(rootDir, "Student One");
      const file = path.join(folder, "project.py");
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(file, "def run():\n    return 'V3935'\n", "utf8");

      studentRepo.upsert({ classId, studentId: "A", fullName: "Student One", isActive: 1 });
      db.prepare(
        "INSERT INTO spck_uploads(classId,studentId,localFolderPath,isConfirmedByTeacher,attachmentsJson) VALUES (?,'A',?,1,?)"
      ).run(classId, folder, JSON.stringify([file]));
      db.prepare(
        "INSERT INTO spck_session_submissions(classId,studentId,sessionNumber,localFolderPath,isConfirmedByTeacher,draftStatus,draftVersion) VALUES (?,'A',14,?,1,'WAITING_APPROVAL',4)"
      ).run(classId, folder);

      const localXlsxPath = path.join(rootDir, `${title}.xlsx`);
      let localXlsxShaBefore: string | null = null;
      if (mode === "H10-teacher-xlsx") {
        writeMinimalXlsxFixture(localXlsxPath, "Teacher notes", "Student One", 9);
        readMinimalXlsxMarker(localXlsxPath, "Teacher notes", 9);
        localXlsxShaBefore = sha256FileIfExists(localXlsxPath);
      } else if (mode === "H10-bot-edited-xlsx") {
        const tplBuf = fs.readFileSync(
          path.join(tempConfigDir, "demo-sheet-templates", "CSI.xlsx")
        );
        const botBuf = buildDemoScoringWorkbookBuffer({
          classId,
          sheetTitle: title,
          demoDate: "20/12/2026",
          evalDate: "15/12/2026",
          studentTabs: [
            {
              studentId: "A",
              fullName: "Student One",
              tabName: "Student One",
            },
          ],
          templateBuffer: tplBuf,
        });
        fs.writeFileSync(localXlsxPath, botBuf);
        // Simulate teacher opening bot-created .xlsx and entering final Demo scores
        const editedZip = new AdmZip(localXlsxPath);
        const wbXml = editedZip.readAsText("xl/workbook.xml");
        editedZip.updateFile(
          "xl/workbook.xml",
          Buffer.from(
            wbXml.replace(
              "</sheets>",
              `<sheet name="Judge Final" sheetId="99" r:id="rId99"/></sheets>`
            ),
            "utf8"
          )
        );
        editedZip.addFile(
          "xl/worksheets/sheet99.xml",
          Buffer.from(
            `<?xml version="1.0" encoding="UTF-8"?>` +
              `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
              `<row r="2"><c r="A2" t="inlineStr"><is><t>Student One</t></is></c><c r="B2"><v>9.5</v></c></row>` +
              `</sheetData></worksheet>`,
            "utf8"
          )
        );
        editedZip.writeZip(localXlsxPath);
        readMinimalXlsxMarker(localXlsxPath, "Judge Final", 9.5);
        localXlsxShaBefore = sha256FileIfExists(localXlsxPath);
      }

      const useDeleteFallback =
        mode === "H09a-delete" ||
        mode === "H09b-delete" ||
        mode === "H13-delete-before-wait" ||
        mode === "H13-delete-during-wait";
      const usesConfirmDialog =
        mode === "H09a-confirm-wait" ||
        mode === "H09b-confirm-wait" ||
        mode === "H13-menu-before-wait" ||
        mode === "H13-menu-during-wait" ||
        mode === "H13-delete-before-wait" ||
        mode === "H13-delete-during-wait";

      let url = "";
      let onPopup: ((p: any) => void) | null = null;
      let typed = "";
      let tabs: string[] = [];
      let loaded = false;
      let selected = "";
      let hiddenNew = false;
      let renamedNew = false;
      let renamedOld = false;
      let changedOldType = false;
      let confirmDialogOpen = false;
      let triggeredDuringWait = false;
      const tossed: string[] = [];
      const events: string[] = [];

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
          if (useDeleteFallback && sel.startsWith('[role="menuitem"]') && sel.includes("Move to trash")) {
            return false;
          }
          if (sel.startsWith('[role="dialog"] button:has-text') && sel.includes("Move to trash")) {
            return usesConfirmDialog ? confirmDialogOpen : false;
          }
          if (sel.startsWith('[role="dialog"] button:has-text') && sel.includes("Cancel")) {
            return confirmDialogOpen;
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
            onPopup(sheetPage);
          }
          if (sel.startsWith('[role="dialog"] button:has-text') && sel.includes("Cancel")) {
            confirmDialogOpen = false;
            events.push("cancel-dialog");
            return;
          }
          if (sel.startsWith('[role="dialog"] button:has-text') && sel.includes("Move to trash")) {
            events.push("confirmed-trash");
            tossed.push(selected);
            confirmDialogOpen = false;
            return;
          }
          const m = sel.match(/data-id="([^"]+)"/);
          if (sel.includes("data-target") && m) {
            selected = m[1];
            events.push(`select:${selected}`);
            if (selected === oldId) {
              if ((mode === "H09a-menu" || mode === "H09a-delete") && !hiddenNew) {
                hiddenNew = true;
                events.push("new-disappeared");
              }
              if (mode === "H09a-new-renamed" && !renamedNew) {
                renamedNew = true;
                events.push("new-renamed");
              }
              if ((mode === "H09b-menu" || mode === "H09b-delete") && !renamedOld) {
                renamedOld = true;
                events.push("old-renamed");
              }
              if (mode === "H09b-type-changed" && !changedOldType) {
                changedOldType = true;
                events.push("old-type-changed");
              }
            }
          }
          if (sel.startsWith('[role="menuitem"]') && sel.includes("Move to trash")) {
            if (usesConfirmDialog && selected === oldId) {
              confirmDialogOpen = true;
              events.push("menu-opened-dialog");
              if (mode === "H13-menu-before-wait") {
                taskQueue.stopQueue();
                events.push("stop");
                taskQueue.resumeQueue();
                events.push("resume");
              }
              return;
            }
            tossed.push(selected);
            events.push(`trash:${selected}`);
          }
        },
        setInputFiles: async ([payload]: any[]) => {
          const xml = new AdmZip(payload.buffer)
            .getEntry("xl/workbook.xml")!
            .getData()
            .toString("utf8");
          tabs = Array.from(xml.matchAll(/<sheet\b[^>]*?\bname="([^"]+)"/gi)).map((m) =>
            m[1].trim()
          );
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
        title: async () => `${classId} - Google Drive`,
        url: () => url,
        locator,
        keyboard: {
          press: async (key: string) => {
            events.push(`key:${key}`);
            if (key === "Escape") {
              confirmDialogOpen = false;
            }
            if (key === "Delete") {
              if (usesConfirmDialog && selected === oldId) {
                confirmDialogOpen = true;
                events.push("delete-opened-dialog");
                if (mode === "H13-delete-before-wait") {
                  taskQueue.stopQueue();
                  events.push("stop");
                  taskQueue.resumeQueue();
                  events.push("resume");
                }
                return;
              }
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
        waitForTimeout: async (ms: number) => {
          if (ms === 350 && confirmDialogOpen && !triggeredDuringWait) {
            if (mode === "H13-menu-during-wait" || mode === "H13-delete-during-wait") {
              triggeredDuringWait = true;
              taskQueue.stopQueue();
              events.push("stop-during-wait");
              taskQueue.resumeQueue();
              events.push("resume-during-wait");
            } else if (mode === "H09a-confirm-wait") {
              triggeredDuringWait = true;
              hiddenNew = true;
              events.push("new-disappeared-during-wait");
            } else if (mode === "H09b-confirm-wait") {
              triggeredDuringWait = true;
              renamedOld = true;
              events.push("old-renamed-during-wait");
            }
          }
        },
        reload: async () => {
          loaded = true;
        },
        evaluate: async (fn: any) => {
          if (typeof fn === "string") return;
          const ids = [oldId, ...(loaded && !hiddenNew ? [newId] : [])];
          return ids
            .filter((id) => !tossed.includes(id))
            .map((id) => ({
              id,
              name:
                id === oldId && renamedOld
                  ? "Personal grades"
                  : id === newId && renamedNew
                    ? "Unrelated teacher workbook"
                    : title,
              isGoogleSheet: !(id === oldId && changedOldType),
              isFolder: false,
              isExcelFile: false,
            }));
        },
      };

      const epochBefore = taskQueue.getStatus().stopEpoch;
      let result: any = null;
      let err: any = null;
      try {
        result = await createAndUploadClassDemoSheetToDrive({
          classId,
          localClassFolderPath: rootDir,
          driveFolderUrl: "https://drive.google.com/drive/folders/MOCK_CLASS_FOLDER_393500001",
          enableAiPreScore: true,
          _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
          _testAiScorerOverride: async ({ scorableCriteria }) => ({
            criteria: scorableCriteria.map((c) => ({
              rowNumber: c.rowNumber,
              rating: "Tốt" as const,
              evidenceNote: "v3935 mock",
            })),
            bgkQuestions: [],
          }),
          _testHarness: { page: drivePage as any, driveBaseUrl: base, sheetsBaseUrl: base },
        });
      } catch (e) {
        err = e;
      }

      const successes = (
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM job_logs WHERE jobType='SPCK_DEMO_SHEET' AND classId=? AND level='SUCCESS'"
          )
          .get(classId) as { n: number }
      ).n;
      const warns = db
        .prepare(
          "SELECT message FROM job_logs WHERE jobType='SPCK_DEMO_SHEET' AND classId=? AND level='WARN'"
        )
        .all(classId) as Array<{ message: string }>;

      return {
        mode,
        localXlsxPath,
        localXlsxShaBefore,
        localXlsxShaAfter: sha256FileIfExists(localXlsxPath),
        tossed,
        events,
        successes,
        warns,
        epochBefore,
        epochAfter: taskQueue.getStatus().stopEpoch,
        result,
        err,
      };
    };

    // =========================================================================
    // [H10] NEVER delete local <sheetTitle>.xlsx by filename match
    // =========================================================================
    console.log("\n[H10] Kiểm tra bảo toàn tuyệt đối tệp Excel cục bộ <sheetTitle>.xlsx...");
    const rH10a = await runDemoScenario("H10-teacher-xlsx", 1);
    assert.ifError(rH10a.err);
    assert.equal(rH10a.successes, 1);
    assert.equal(fs.existsSync(rH10a.localXlsxPath), true, "[H10a] Tệp Excel giáo viên PHẢI còn nguyên!");
    assert.equal(
      rH10a.localXlsxShaAfter,
      rH10a.localXlsxShaBefore,
      "[H10a] Nội dung tệp Excel giáo viên phải giữ nguyên từng byte!"
    );
    readMinimalXlsxMarker(rH10a.localXlsxPath, "Teacher notes", 9);

    const rH10b = await runDemoScenario("H10-bot-edited-xlsx", 2);
    assert.ifError(rH10b.err);
    assert.equal(rH10b.successes, 1);
    assert.equal(
      fs.existsSync(rH10b.localXlsxPath),
      true,
      "[H10b] Tệp Excel do bot tạo rồi giáo viên sửa PHẢI còn nguyên!"
    );
    assert.equal(
      rH10b.localXlsxShaAfter,
      rH10b.localXlsxShaBefore,
      "[H10b] Nội dung tệp Excel do giáo viên sửa phải giữ nguyên từng byte!"
    );
    readMinimalXlsxMarker(rH10b.localXlsxPath, "Judge Final", 9.5);
    console.log("  -> PASS [H10] (teacher-xlsx & bot-edited-xlsx 100% byte-for-byte intact).");

    // =========================================================================
    // [H09] Live Drive re-listing right before clicking Trash / Delete / Confirm
    // =========================================================================
    console.log("\n[H09] Kiểm tra đọc lại Drive trực tiếp trước từng lệnh xóa (kể cả tệp đầu tiên)...");
    const rH09aMenu = await runDemoScenario("H09a-menu", 3);
    assert.ok(rH09aMenu.err && /New Demo Sheet Missing/i.test(String(rH09aMenu.err.message)));
    assert.equal(rH09aMenu.tossed.includes(oldId), false, "[H09a-menu] 0 lệnh xóa old_sheet khi new_sheet biến mất!");
    assert.equal(rH09aMenu.tossed.length, 0);
    assert.equal(rH09aMenu.successes, 0, "[H09a-menu] 0 log SUCCESS khi new_sheet biến mất!");
    assert.ok(rH09aMenu.events.includes("key:Escape"), "[H09a-menu] Phải đóng menu bằng Escape!");

    const rH09aDel = await runDemoScenario("H09a-delete", 4);
    assert.ok(rH09aDel.err && /New Demo Sheet Missing/i.test(String(rH09aDel.err.message)));
    assert.equal(rH09aDel.tossed.includes(oldId), false, "[H09a-delete] 0 lệnh xóa old_sheet trên nhánh phím Delete!");
    assert.equal(rH09aDel.events.includes("key:Delete"), false);
    assert.equal(rH09aDel.successes, 0);

    const rH09aNewRen = await runDemoScenario("H09a-new-renamed", 5);
    assert.ok(rH09aNewRen.err && /New Demo Sheet Missing/i.test(String(rH09aNewRen.err.message)));
    assert.equal(rH09aNewRen.tossed.includes(oldId), false, "[H09a-new-renamed] 0 lệnh xóa old_sheet khi new_sheet đổi tên!");
    assert.equal(rH09aNewRen.successes, 0);

    const rH09bMenu = await runDemoScenario("H09b-menu", 6);
    assert.equal(rH09bMenu.tossed.includes(oldId), false, "[H09b-menu] 0 lệnh xóa old_sheet sau khi đổi thành Personal grades!");
    assert.equal(rH09bMenu.tossed.length, 0);
    assert.ok(rH09bMenu.events.includes("key:Escape"), "[H09b-menu] Phải đóng menu bằng Escape!");
    assert.ok(
      rH09bMenu.warns.some((w) => w.message.includes("Personal grades")),
      "[H09b-menu] Phải ghi WARN giải thích lý do bỏ qua tệp đổi tên!"
    );

    const rH09bDel = await runDemoScenario("H09b-delete", 7);
    assert.equal(rH09bDel.tossed.includes(oldId), false, "[H09b-delete] 0 lệnh xóa old_sheet trên nhánh phím Delete!");
    assert.equal(rH09bDel.events.includes("key:Delete"), false);

    const rH09bType = await runDemoScenario("H09b-type-changed", 8);
    assert.equal(rH09bType.tossed.includes(oldId), false, "[H09b-type-changed] 0 lệnh xóa khi tệp cũ đổi loại sang non-sheet!");

    const rH09aConfirm = await runDemoScenario("H09a-confirm-wait", 9);
    assert.ok(rH09aConfirm.err && /New Demo Sheet Missing/i.test(String(rH09aConfirm.err.message)));
    assert.equal(rH09aConfirm.events.includes("confirmed-trash"), false, "[H09a-confirm-wait] 0 confirmed-trash khi new_sheet mất lúc mở hộp thoại!");
    assert.equal(rH09aConfirm.tossed.includes(oldId), false);
    assert.equal(rH09aConfirm.successes, 0);

    const rH09bConfirm = await runDemoScenario("H09b-confirm-wait", 10);
    assert.equal(rH09bConfirm.events.includes("confirmed-trash"), false, "[H09b-confirm-wait] 0 confirmed-trash khi old_sheet đổi tên lúc mở hộp thoại!");
    assert.equal(rH09bConfirm.tossed.includes(oldId), false);

    const rControl = await runDemoScenario("control", 11);
    assert.ifError(rControl.err);
    assert.equal(rControl.successes, 1);
    assert.deepEqual(rControl.tossed, [oldId]);
    console.log("  -> PASS [H09] (menu, Delete-key, new-vanishes, new-renamed, old-renamed, type-changed, confirm-modal & control).");

    // =========================================================================
    // [H13] Stop + Resume protection at confirmDriveTrashDialogIfPresent
    // =========================================================================
    console.log("\n[H13] Kiểm tra chặn xác nhận xóa trên Drive sau Stop -> Resume...");
    for (const [m, idx] of [
      ["H13-menu-before-wait", 12],
      ["H13-menu-during-wait", 13],
      ["H13-delete-before-wait", 14],
      ["H13-delete-during-wait", 15],
    ] as const) {
      const r = await runDemoScenario(m, idx);
      assert.ok(r.err && /Dừng khẩn cấp|Stop Bot/i.test(String(r.err.message)), `[${m}] Phải ném lỗi Stop Bot!`);
      assert.equal(r.events.includes("confirmed-trash"), false, `[${m}] 0 confirmed-trash sau Stop+Resume!`);
      assert.equal(r.tossed.includes(oldId), false, `[${m}] 0 trash của old_sheet!`);
      assert.equal(r.successes, 0, `[${m}] 0 log SUCCESS!`);
      assert.equal(r.epochAfter, r.epochBefore + 1, `[${m}] stopEpoch phải tăng 1!`);
      assert.ok(
        r.events.includes("cancel-dialog") || r.events.includes("key:Escape"),
        `[${m}] Phải đóng hộp thoại xác nhận bằng Cancel/Escape!`
      );
    }

    // H13d: Direct unit tests for confirmDriveTrashDialogIfPresent
    {
      const makeDialogPage = (onWait?: () => void) => {
        const log: string[] = [];
        const loc = (sel: string): any => ({
          first() {
            return this;
          },
          isVisible: async () => true,
          click: async () => {
            if (sel.includes("Move to trash")) log.push("confirm-click");
            else if (sel.includes("Cancel")) log.push("cancel-click");
          },
        });
        const page: any = {
          locator: loc,
          waitForTimeout: async (ms: number) => {
            log.push(`wait:${ms}`);
            if (ms === 350 && onWait) onWait();
          },
          keyboard: {
            press: async (k: string) => {
              log.push(`key:${k}`);
            },
          },
        };
        return { page, log };
      };

      // 1) Stale epoch before 350ms wait
      const ep1 = taskQueue.getStatus().stopEpoch;
      taskQueue.stopQueue();
      taskQueue.resumeQueue();
      const d1 = makeDialogPage();
      await assert.rejects(
        () => confirmDriveTrashDialogIfPresent(d1.page, { startStopEpoch: ep1 }),
        /Stop Bot|Dừng khẩn cấp/i
      );
      assert.equal(d1.log.includes("confirm-click"), false);
      assert.ok(d1.log.includes("cancel-click") && d1.log.includes("key:Escape"));

      // 2) Stop+Resume DURING 350ms wait
      const ep2 = taskQueue.getStatus().stopEpoch;
      const d2 = makeDialogPage(() => {
        taskQueue.stopQueue();
        taskQueue.resumeQueue();
      });
      await assert.rejects(
        () => confirmDriveTrashDialogIfPresent(d2.page, { startStopEpoch: ep2 }),
        /Stop Bot|Dừng khẩn cấp/i
      );
      assert.equal(d2.log.includes("confirm-click"), false);
      assert.ok(d2.log.includes("cancel-click") && d2.log.includes("key:Escape"));

      // 3) assertBeforeConfirm throws on 2nd check (after 350ms wait)
      const ep3 = taskQueue.getStatus().stopEpoch;
      let checks = 0;
      const d3 = makeDialogPage();
      await assert.rejects(
        () =>
          confirmDriveTrashDialogIfPresent(d3.page, {
            startStopEpoch: ep3,
            assertBeforeConfirm: () => {
              checks += 1;
              if (checks >= 2) throw new Error("Simulated late drift");
            },
          }),
        /Simulated late drift/
      );
      assert.equal(checks, 2);
      assert.equal(d3.log.includes("confirm-click"), false);
      assert.ok(d3.log.includes("cancel-click") && d3.log.includes("key:Escape"));

      // 4) Valid control clicks confirm cleanly
      const ep4 = taskQueue.getStatus().stopEpoch;
      const d4 = makeDialogPage();
      const confirmed = await confirmDriveTrashDialogIfPresent(d4.page, {
        startStopEpoch: ep4,
      });
      assert.equal(confirmed, true);
      assert.ok(d4.log.includes("confirm-click"));
    }

    // H13e: spck-drive-uploader.ts uploadFilesIntoDriveFolder stale trash confirm dialog (menu & Delete)
    for (const viaDelete of [false, true]) {
      const staleId = "stale_drive_item_3935001";
      const folderId = "DRIVE_FOLDER_H13_3935001";
      let dialogOpen = false;
      const log: string[] = [];
      const uploaderLoc = (sel: string): any => ({
        first() {
          return this;
        },
        waitFor: async () => {},
        scrollIntoViewIfNeeded: async () => {},
        isVisible: async () => {
          if (viaDelete && sel.startsWith('[role="menuitem"]') && sel.includes("Move to trash")) {
            return false;
          }
          if (sel.startsWith('[role="dialog"] button:has-text') && sel.includes("Move to trash")) {
            return dialogOpen;
          }
          if (sel.startsWith('[role="dialog"] button:has-text') && sel.includes("Cancel")) {
            return dialogOpen;
          }
          return true;
        },
        click: async () => {
          if (sel.startsWith('[role="menuitem"]') && sel.includes("Move to trash")) {
            dialogOpen = true;
            log.push("menu-opened-dialog");
            taskQueue.stopQueue();
            taskQueue.resumeQueue();
            log.push("stop-resume");
            return;
          }
          if (sel.startsWith('[role="dialog"] button:has-text') && sel.includes("Move to trash")) {
            log.push("confirmed-trash");
            dialogOpen = false;
            return;
          }
          if (sel.startsWith('[role="dialog"] button:has-text') && sel.includes("Cancel")) {
            log.push("cancel-dialog");
            dialogOpen = false;
          }
        },
      });
      const uploaderPage: any = {
        url: () => `https://drive.google.com/drive/folders/${folderId}`,
        locator: uploaderLoc,
        waitForTimeout: async () => {},
        keyboard: {
          press: async (k: string) => {
            log.push(`key:${k}`);
            if (k === "Delete") {
              dialogOpen = true;
              log.push("delete-opened-dialog");
              taskQueue.stopQueue();
              taskQueue.resumeQueue();
              log.push("stop-resume");
            } else if (k === "Escape") {
              dialogOpen = false;
            }
          },
        },
        evaluate: async (_fn: any, arg?: any) => {
          if (arg === folderId) {
            return [{ id: staleId, name: "old.zip", isFolder: false }];
          }
          return undefined;
        },
      };

      const startEpoch = taskQueue.getStatus().stopEpoch;
      await assert.rejects(
        () =>
          uploadFilesIntoDriveFolder(uploaderPage, folderId, [], true, undefined, undefined, {
            startStopEpoch: startEpoch,
          }),
        /Stop Bot|Dừng khẩn cấp/i
      );
      assert.equal(
        log.includes("confirmed-trash"),
        false,
        `[H13e viaDelete=${viaDelete}] spck-drive-uploader KHÔNG được bấm confirmed-trash sau Stop+Resume!`
      );
      assert.ok(log.includes("cancel-dialog") || log.includes("key:Escape"));
    }

    // H13f: Fresh run started AFTER resumeQueue() succeeds normally
    assert.equal(taskQueue.getStatus().isStopped, false);
    const rFreshAfterResume = await runDemoScenario("H13-post-resume-control", 16);
    assert.ifError(rFreshAfterResume.err);
    assert.equal(rFreshAfterResume.successes, 1, "[H13f] Lượt mới sau resume phải chạy thành công!");
    assert.deepEqual(rFreshAfterResume.tossed, [oldId]);
    console.log("  -> PASS [H13] (Demo menu/Delete before & during 350ms wait, direct confirm helper, spck-drive-uploader, and fresh post-resume run).");

    assert.equal(unhandledRejections.length, 0, "Không được phát sinh unhandledRejection!");
    for (const [p, beforeSha] of PROTECTED_SHA_BEFORE.entries()) {
      assert.equal(
        sha256FileIfExists(p),
        beforeSha,
        `Dữ liệu thật bị thay đổi ngoài ý muốn: ${p}`
      );
    }

    console.log("\n✅ TOÀN BỘ KIỂM THỬ AUDIT v3.9.35 DEMO SHEET & DRIVE TRASH (H09, H10, H13) PASS 100%!");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    try {
      taskQueue.resumeQueue();
    } catch {}
    try {
      closeDb();
    } catch {}
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("❌ TEST AUDIT v3.9.35 DEMO FAILED:", err);
  process.exit(1);
});
