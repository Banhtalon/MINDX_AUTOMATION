/**
 * MINDX AUTOMATION BOT — ISOLATED REGRESSION SUITE FOR AUDIT v3.9.33 DEMO SHEET FIXES (G07, G08, G10)
 * 100% hermetically isolated in `os.tmpdir()` — zero mutation of real `data/`, `temp_submissions/`, or `next-env.d.ts`.
 *
 * Covers:
 *  - [G08-TITLE] Strict Drive folder title matching & merged-class rejection in both orders
 *                (`HN-C4K-CSI45 / VT-C4K-CSI45`, `VT-C4K-CSI45 / HN-C4K-CSI45`, `VT-C4K-CSI420`, etc.).
 *  - [G08-DOM]   Real Chromium `listDriveFilesInFolder` classification: explicit Google Docs / Tài liệu /
 *                Slides / Trang trình bày / Forms / Word / PDF with identical Demo title MUST NOT be
 *                classified as `isGoogleSheet: true`, while true Google Sheets & Vietnamese list-view
 *                Demo sheets remain `isGoogleSheet: true`.
 *  - [G07]       3-state pre-existing Demo trash tracking (`NOT_DISPATCHED` -> `DISPATCHED_UNCONFIRMED` ->
 *                `CONFIRMED_TRASHED`) via `onTrashDispatched`:
 *                * `stale-then-drift` (menu click & keyboard Delete fallback): trash dispatched + 8s stale
 *                  Drive listing -> preserves `new_sheet` (`0` dual trash), logs WARN, throws drift, `0` SUCCESS.
 *                * `after-trash`: confirmed trash + drift -> preserves `new_sheet`, `0` SUCCESS.
 *                * `before-trash`: drift before dispatch -> keeps `old_sheet`, trashes `new_sheet`, `0` SUCCESS.
 *                * `new-vanishes-before-cleanup` & `new-vanishes-after-cleanup`: aborts if `new_sheet` vanishes
 *                  before trashing `old_sheet` (`0` trash, `0` SUCCESS) or after cleanup (`0` SUCCESS).
 *                * `other-kind`: pre-existing non-sheet item with same title is never trashed.
 *  - [G08-E2E]   Real Chromium DOM E2E `same-title-doc`, `retitled`, `merged-title`, `merged-title-reverse`,
 *                `class-prefix`, and `control`.
 *  - [G10-DEMO]  `stopEpoch` pinning across `stop`, `stop-resume` (mid-Drive verify & mid-AI), plus
 *                verification that a fresh run started AFTER `resumeQueue()` succeeds cleanly.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { chromium, type Browser } from "playwright";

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

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-audit-v3934-demo-"));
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

process.env.MINDX_DB_PATH = path.join(tempRoot, "audit_v3934_demo.db");
process.env.MINDX_CONFIG_DIR = tempConfigDir;
process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tempRoot, "running_classes.json");
process.env.MINDX_LMS_CLASS_IDS_PATH = path.join(tempConfigDir, "lms_class_ids.json");
process.env.MINDX_ROLE_STATE_DIR = tempRoleDir;
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
process.env.MINDX_ALLOWED_EXTRA_PATHS = tempRoot;
process.env.MINDX_DISABLE_PORTAL_TUNNEL = "1";
process.env.MINDX_DISABLE_BROWSER_EXPORT_FALLBACK = "1";
process.env.GEMINI_API_KEY = "AIzaDummyTestKeyV3934Demo_NeverLive";

async function main() {
  const unhandledRejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandledRejections.push(reason);
  process.on("unhandledRejection", onUnhandled);

  const { closeDb, getDb, studentRepo } = await import("../src/lib/db/sqlite");
  const { isDemoSheetOwnershipDriftError } = await import(
    "../src/lib/gemini/spck-demo-sheet-scorer"
  );
  const {
    createAndUploadClassDemoSheetToDrive,
    detectForeignClassCodeInDriveFolderTitle,
    doesDriveFolderTitleMatchClassId,
    getDemoSheetTitleForClass,
    listDriveFilesInFolder,
  } = await import("../src/lib/playwright/spck-demo-sheet");
  const { taskQueue } = await import("../src/lib/queue/task-queue");

  let browser: Browser | null = null;

  try {
    console.log("🚀 BẮT ĐẦU KIỂM THỬ CÔ LẬP AUDIT v3.9.34 DEMO SHEET (G07, G08, G10)");
    console.log("   Thư mục cô lập:", tempRoot);

    // =========================================================================
    // [G08-TITLE] Merged & Foreign Class Drive Folder Title Detection
    // =========================================================================
    console.log("\n[G08-TITLE] Kiểm tra chặn tiêu đề thư mục Drive gộp nhiều lớp...");
    for (const [title, classId, expectedForeign] of [
      ["HN-C4K-CSI45 / VT-C4K-CSI45 - Google Drive", "VT-C4K-CSI45", "HN-C4K-CSI45"],
      ["VT-C4K-CSI45 / HN-C4K-CSI45 - Google Drive", "VT-C4K-CSI45", "HN-C4K-CSI45"],
      ["HN-C4K-CSI45/VT-C4K-CSI45 - Google Drive", "VT-C4K-CSI45", "HN-C4K-CSI45"],
      ["VT-C4K-CSI45/HN-C4K-CSI45 - Google Drive", "VT-C4K-CSI45", "HN-C4K-CSI45"],
      ["VT-C4K-CSI45 + VT-C4K-CSI46 - Google Drive", "VT-C4K-CSI45", "VT-C4K-CSI46"],
      ["VT-C4K-CSI45 (VT-C4K-CSI450) - Google Drive", "VT-C4K-CSI45", "VT-C4K-CSI450"],
      ["VT-C4K-CSI45 & Q7-C4K-CSI45 - Google Drive", "VT-C4K-CSI45", "Q7-C4K-CSI45"],
      ["VT-C4K-CSI420 - Google Drive", "VT-C4K-CSI42", "VT-C4K-CSI420"],
      ["VT-C4K-CSI42-HB - Google Drive", "VT-C4K-CSI42", "VT-C4K-CSI42-HB"],
    ] as const) {
      assert.equal(
        detectForeignClassCodeInDriveFolderTitle(title, classId),
        expectedForeign,
        `[G08-TITLE] '${title}' phải phát hiện mã lớp ngoại lai '${expectedForeign}'`
      );
      assert.equal(
        doesDriveFolderTitleMatchClassId(title, classId),
        false,
        `[G08-TITLE] '${title}' không được khớp duy nhất '${classId}'`
      );
    }

    for (const validTitle of [
      "VT-C4K-CSI45 - Google Drive",
      "VT-C4K-CSI45",
      "Lớp VT-C4K-CSI45 (SPCK) - Google Drive",
      "VT-C4K-CSI45 - 2026 - Google Drive",
    ]) {
      assert.equal(detectForeignClassCodeInDriveFolderTitle(validTitle, "VT-C4K-CSI45"), null);
      assert.equal(doesDriveFolderTitleMatchClassId(validTitle, "VT-C4K-CSI45"), true);
    }
    for (const parentTitle of ["", "CSI - Google Drive", "2. GA - Google Drive", "CODING - SPCK - Google Drive"]) {
      assert.equal(detectForeignClassCodeInDriveFolderTitle(parentTitle, "VT-C4K-CSI45"), null);
      assert.equal(doesDriveFolderTitleMatchClassId(parentTitle, "VT-C4K-CSI45"), false);
    }
    console.log("  -> PASS [G08-TITLE].");

    // =========================================================================
    // [G08-DOM] Real Chromium DOM Classification in listDriveFilesInFolder
    // =========================================================================
    console.log("\n[G08-DOM] Kiểm tra phân loại DOM Google Drive trên Chromium thật...");
    browser = await chromium.launch({ headless: true });
    const domCheckPage = await browser.newPage();
    await domCheckPage.route("**/*", (route) => route.abort());

    const csiTitle = getDemoSheetTitleForClass("VT-C4K-CSI43");
    await domCheckPage.setContent(`
      <html><body><main role="main">
        <div data-target="doc" data-id="doc_same_title_1234567890" data-type="file" aria-label="Google Docs" data-mime-type="application/vnd.google-apps.document">${csiTitle}</div>
        <div data-target="doc" data-id="doc_vi_same_title_123456" aria-label="Google Tài liệu" style="padding:8px;display:flex;gap:12px;"><span>${csiTitle}</span><span>tôi</span><span>—</span></div>
        <div data-target="doc" data-id="slide_same_title_1234567" data-type="file" aria-label="Google Slides" data-mime-type="application/vnd.google-apps.presentation">${csiTitle}</div>
        <div data-target="doc" data-id="slide_vi_same_title_1234" aria-label="Google Trang trình bày" style="padding:8px;display:flex;gap:12px;"><span>${csiTitle}</span><span>—</span></div>
        <div data-target="doc" data-id="pdf_same_title_123456789" data-type="file" aria-label="PDF" data-mime-type="application/pdf">${csiTitle}</div>
        <div data-target="doc" data-id="word_same_title_12345678" data-type="file" aria-label="Microsoft Word">${csiTitle}.docx</div>
        <div data-target="doc" data-id="sheet_real_1234567890123" data-type="file" aria-label="Google Sheets" data-mime-type="application/vnd.google-apps.spreadsheet">${csiTitle}</div>
        <div data-target="doc" data-id="sheet_vi_emdash_12345678" style="padding:8px;display:flex;gap:12px;"><span>PREA14-Bảng chấm điểm buổi cuối khoá</span><span>tôi</span><span>—</span></div>
        <div data-target="doc" data-id="legacy_xlsx_123456789012" data-type="file" data-mime-type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet">${csiTitle}.xlsx</div>
      </main></body></html>
    `);

    const listedDom = await listDriveFilesInFolder(domCheckPage, "PARENT_FOLDER_1234567890");
    const byId = new Map(listedDom.map((item) => [item.id, item]));

    for (const nonSheetId of [
      "doc_same_title_1234567890",
      "doc_vi_same_title_123456",
      "slide_same_title_1234567",
      "slide_vi_same_title_1234",
      "pdf_same_title_123456789",
      "word_same_title_12345678",
    ]) {
      const entry = byId.get(nonSheetId);
      assert.ok(entry, `[G08-DOM] Thiếu phần tử ${nonSheetId}`);
      assert.equal(entry.isGoogleSheet, false, `[G08-DOM] ${nonSheetId} KHÔNG được phân loại isGoogleSheet=true`);
      assert.equal(entry.isExcelFile, false, `[G08-DOM] ${nonSheetId} KHÔNG được phân loại isExcelFile=true`);
      assert.equal(entry.isFolder, false, `[G08-DOM] ${nonSheetId} KHÔNG được phân loại isFolder=true`);
    }

    const realSheet = byId.get("sheet_real_1234567890123");
    assert.ok(realSheet && realSheet.isGoogleSheet && !realSheet.isFolder && !realSheet.isExcelFile);
    const viSheet = byId.get("sheet_vi_emdash_12345678");
    assert.ok(viSheet && viSheet.isGoogleSheet && !viSheet.isFolder && !viSheet.isExcelFile);
    const legacyXlsx = byId.get("legacy_xlsx_123456789012");
    assert.ok(legacyXlsx && legacyXlsx.isExcelFile && !legacyXlsx.isGoogleSheet && !legacyXlsx.isFolder);
    await domCheckPage.close();
    console.log("  -> PASS [G08-DOM].");

    // =========================================================================
    // Shared E2E Runner for [G07], [G08-E2E], [G10-DEMO]
    // =========================================================================
    const db = getDb();
    const base = "http://127.0.0.1:1";
    const oldId = "old_sheet_12345678901234";
    const newId = "new_sheet_12345678901234";
    const otherId = "other_sheet_12345678901234";

    type Mode =
      | "control"
      | "before-trash"
      | "after-trash"
      | "stale-then-drift"
      | "stale-then-drift-keyboard"
      | "new-vanishes-before-cleanup"
      | "new-vanishes-after-cleanup"
      | "other-kind"
      | "dom-same-title-doc"
      | "dom-retitled"
      | "dom-merged-title"
      | "dom-merged-title-reverse"
      | "dom-class-prefix"
      | "stop"
      | "stop-resume"
      | "post-resume-new-run"
      | "stop-resume-during-ai";

    const runScenario = async (mode: Mode, idx: number) => {
      const classId = `VT-C4K-CSI${60 + idx}`;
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

      const useRealDom = mode.startsWith("dom-");
      const domPage = useRealDom ? await browser!.newPage() : null;
      if (domPage) {
        await domPage.route("**/*", (route) => route.abort());
      }

      let url = "";
      let onPopup: ((p: any) => void) | null = null;
      let typed = "";
      let tabs: string[] = [];
      let created = false;
      let imported = false;
      let loaded = false;
      let selected = "";
      let drifted = false;
      let postReloadEvalCount = 0;
      const tossed: string[] = [];
      const events: string[] = [];

      const folderTitle =
        mode === "dom-class-prefix"
          ? `${classId}0 - Google Drive`
          : mode === "dom-merged-title"
            ? `HN-C4K-CSI${60 + idx} / ${classId} - Google Drive`
            : mode === "dom-merged-title-reverse"
              ? `${classId} / HN-C4K-CSI${60 + idx} - Google Drive`
              : `${classId} - Google Drive`;

      const triggerDrift = () => {
        if (drifted) return;
        drifted = true;
        events.push("drift");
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
            mode === "stale-then-drift-keyboard" &&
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
            if (mode === "before-trash" && selected === oldId) triggerDrift();
          }
          if (sel.startsWith('[role="menuitem"]') && sel.includes("Move to trash")) {
            tossed.push(selected);
            events.push(`trash:${selected}`);
            if ((mode === "after-trash" || mode === "stale-then-drift") && selected === oldId) {
              triggerDrift();
            }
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
        title: async () => folderTitle,
        url: () => url,
        locator,
        keyboard: {
          press: async (key: string) => {
            if (key === "Delete") {
              tossed.push(selected);
              events.push(`trash:${selected}`);
              if (mode === "stale-then-drift-keyboard" && selected === oldId) {
                triggerDrift();
              }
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
          if (
            ms === 500 &&
            (mode === "stale-then-drift" || mode === "stale-then-drift-keyboard") &&
            selected === oldId &&
            tossed.includes(oldId)
          ) {
            // Fast deterministic tick while still advancing real clock past the 8s timeout?
            // Use real 500ms sleep so moveDriveItemToTrash genuinely times out after 8s!
            await new Promise((ok) => setTimeout(ok, ms));
          }
        },
        reload: async () => {
          loaded = true;
        },
        evaluate: async (fn: any, arg?: any) => {
          if (typeof fn === "string") {
            if (domPage) return await domPage.evaluate(fn);
            return;
          }
          if (useRealDom && domPage) {
            const ids = [
              oldId,
              ...(loaded ? [newId] : []),
              ...(mode === "dom-same-title-doc" || mode === "dom-retitled" ? [otherId] : []),
            ];
            const html = ids
              .filter((id) => !tossed.includes(id))
              .map((id) => {
                const isDoc = id === otherId && mode === "dom-same-title-doc";
                const name =
                  id === otherId && mode === "dom-retitled" && !loaded
                    ? "Teacher personal draft"
                    : title;
                return `<div data-target="doc" data-id="${id}" data-type="file" aria-label="${
                  isDoc ? "Google Docs" : "Google Sheets"
                }" data-mime-type="application/vnd.google-apps.${
                  isDoc ? "document" : "spreadsheet"
                }">${name}</div>`;
              })
              .join("");
            await domPage.setContent(`<main role="main">${html}</main>`);
            return await domPage.evaluate(fn, arg);
          }

          if (loaded) {
            postReloadEvalCount += 1;
            if ((mode === "stop" || mode === "stop-resume") && !drifted) {
              drifted = true;
              taskQueue.stopQueue();
              events.push("stop");
              if (mode === "stop-resume") {
                taskQueue.resumeQueue();
                events.push("resume");
              }
            }
          }

          const stale =
            (mode === "stale-then-drift" || mode === "stale-then-drift-keyboard") &&
            tossed.includes(oldId) &&
            selected === oldId;
          if (stale) events.push("stale:old-still-listed");

          const hideNew =
            (mode === "new-vanishes-before-cleanup" && loaded && postReloadEvalCount >= 2) ||
            (mode === "new-vanishes-after-cleanup" && loaded && tossed.includes(oldId) && postReloadEvalCount >= 4);
          if (hideNew && !events.includes("gone:new")) {
            events.push("gone:new");
          }

          const ids = [
            oldId,
            ...(mode === "other-kind" ? [otherId] : []),
            ...(loaded && !hideNew ? [newId] : []),
          ];
          return ids
            .filter((id) => !tossed.includes(id) || (stale && id === oldId))
            .map((id) => ({
              id,
              name: title,
              isGoogleSheet: id !== otherId,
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
          driveFolderUrl: "https://drive.google.com/drive/folders/MOCK_CLASS_FOLDER_123456789",
          enableAiPreScore: true,
          _testRetryOptions: { maxRetries: 1, interStudentDelayMs: 0, recoveryCooldownMs: 0 },
          _testAiScorerOverride: async ({ scorableCriteria }) => {
            if (mode === "stop-resume-during-ai") {
              taskQueue.stopQueue();
              taskQueue.resumeQueue();
              events.push("ai-stop-resume");
            }
            return {
              criteria: scorableCriteria.map((c) => ({
                rowNumber: c.rowNumber,
                rating: "Tốt" as const,
                evidenceNote: "v3934 mock",
              })),
              bgkQuestions: [],
            };
          },
          _testHarness: { page: drivePage as any, driveBaseUrl: base, sheetsBaseUrl: base },
        });
      } catch (e) {
        err = e;
      } finally {
        if (domPage) await domPage.close();
        if (mode === "stop") {
          taskQueue.resumeQueue();
        }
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
        classId,
        created,
        imported,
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
    // [G07] Trash 3-State Machine & New Sheet Presence Verification
    // =========================================================================
    console.log("\n[G07] Kiểm tra 3 trạng thái dọn bảng cũ & chặn biến mất bảng mới...");
    const rControl = await runScenario("control", 1);
    assert.ifError(rControl.err);
    assert.equal(rControl.successes, 1);
    assert.deepEqual(rControl.tossed, [oldId]);
    assert.equal(rControl.result?.driveFileId, newId);

    const rBeforeTrash = await runScenario("before-trash", 2);
    assert.ok(isDemoSheetOwnershipDriftError(rBeforeTrash.err));
    assert.equal(rBeforeTrash.successes, 0);
    assert.deepEqual(rBeforeTrash.tossed, [newId], "[G07 before-trash] Không được xóa old_sheet, chỉ xóa new_sheet");

    const rAfterTrash = await runScenario("after-trash", 3);
    assert.ok(isDemoSheetOwnershipDriftError(rAfterTrash.err));
    assert.equal(rAfterTrash.successes, 0);
    assert.equal(rAfterTrash.tossed.includes(oldId), true);
    assert.equal(rAfterTrash.tossed.includes(newId), false, "[G07 after-trash] Phải giữ nguyên new_sheet");

    const rStaleMenu = await runScenario("stale-then-drift", 4);
    assert.ok(isDemoSheetOwnershipDriftError(rStaleMenu.err), "[G07 stale-then-drift] Phải ném DemoSheetOwnershipDriftError");
    assert.equal(rStaleMenu.successes, 0);
    assert.equal(rStaleMenu.tossed.includes(oldId), true);
    assert.equal(rStaleMenu.tossed.includes(newId), false, "[G07 stale-then-drift] Tuyệt đối không xóa cả new_sheet khi Drive listing chậm 8s!");
    assert.ok(
      rStaleMenu.warns.some((w) => w.message.includes("chưa xác nhận") && w.message.includes(newId)),
      "[G07 stale-then-drift] Phải ghi WARN nêu rõ lệnh dọn chưa xác nhận và giữ bảng mới"
    );

    const rStaleKey = await runScenario("stale-then-drift-keyboard", 5);
    assert.ok(isDemoSheetOwnershipDriftError(rStaleKey.err));
    assert.equal(rStaleKey.successes, 0);
    assert.equal(rStaleKey.tossed.includes(oldId), true);
    assert.equal(rStaleKey.tossed.includes(newId), false, "[G07 stale-then-drift-keyboard] Phải giữ nguyên new_sheet cả ở nhánh phím Delete!");

    const rNewVanishPre = await runScenario("new-vanishes-before-cleanup", 6);
    assert.ok(rNewVanishPre.err && /New Demo Sheet Missing/i.test(String(rNewVanishPre.err.message)));
    assert.equal(rNewVanishPre.successes, 0);
    assert.equal(rNewVanishPre.tossed.includes(oldId), false, "[G07 new-vanishes-before-cleanup] Không được xóa old_sheet khi new_sheet đã biến mất!");

    const rNewVanishPost = await runScenario("new-vanishes-after-cleanup", 7);
    assert.ok(rNewVanishPost.err && /New Demo Sheet Missing/i.test(String(rNewVanishPost.err.message)));
    assert.equal(rNewVanishPost.successes, 0, "[G07 new-vanishes-after-cleanup] Không được ghi SUCCESS khi new_sheet biến mất sau cleanup!");

    const rOtherKind = await runScenario("other-kind", 8);
    assert.ifError(rOtherKind.err);
    assert.equal(rOtherKind.successes, 1);
    assert.deepEqual(rOtherKind.tossed, [oldId], "[G07/G08 other-kind] Tuyệt đối không xóa tệp khác loại trùng tên!");
    console.log("  -> PASS [G07].");

    // =========================================================================
    // [G08-E2E] Real Chromium DOM E2E Cleanup Scope & Merged Folder Title
    // =========================================================================
    console.log("\n[G08-E2E] Kiểm tra same-title-doc, retitled, merged-title, class-prefix trên Chromium thật...");
    const rSameDoc = await runScenario("dom-same-title-doc", 9);
    assert.ifError(rSameDoc.err);
    assert.equal(rSameDoc.successes, 1);
    assert.deepEqual(rSameDoc.tossed, [oldId], "[G08 same-title-doc] Không được xóa Google Docs trùng tên!");

    const rRetitled = await runScenario("dom-retitled", 10);
    assert.ifError(rRetitled.err);
    assert.equal(rRetitled.successes, 1);
    assert.deepEqual(rRetitled.tossed, [oldId], "[G08 retitled] Không được xóa tệp cá nhân đổi tên giữa chừng!");

    const rMerged = await runScenario("dom-merged-title", 11);
    assert.ok(rMerged.err && /Wrong Class Drive Folder/i.test(String(rMerged.err.message)));
    assert.equal(rMerged.created, false);
    assert.equal(rMerged.tossed.length, 0);
    assert.equal(rMerged.successes, 0);

    const rMergedRev = await runScenario("dom-merged-title-reverse", 12);
    assert.ok(rMergedRev.err && /Wrong Class Drive Folder/i.test(String(rMergedRev.err.message)));
    assert.equal(rMergedRev.created, false);
    assert.equal(rMergedRev.tossed.length, 0);
    assert.equal(rMergedRev.successes, 0);

    const rPrefix = await runScenario("dom-class-prefix", 13);
    assert.ok(rPrefix.err && /Wrong Class Drive Folder/i.test(String(rPrefix.err.message)));
    assert.equal(rPrefix.created, false);
    assert.equal(rPrefix.tossed.length, 0);
    assert.equal(rPrefix.successes, 0);
    console.log("  -> PASS [G08-E2E].");

    // =========================================================================
    // [G10-DEMO] Stop & Stop-Resume stopEpoch Enforcement
    // =========================================================================
    console.log("\n[G10-DEMO] Kiểm tra khóa stopEpoch cho stop, stop-resume và lượt chạy mới sau resume...");
    const rStop = await runScenario("stop", 14);
    assert.ok(rStop.err && /Dừng khẩn cấp|Stop Bot/i.test(String(rStop.err.message)));
    assert.equal(rStop.successes, 0);
    assert.equal(rStop.tossed.length, 0, "[G10 stop] Không được xóa old_sheet sau Stop Bot!");

    const rStopResume = await runScenario("stop-resume", 15);
    assert.ok(rStopResume.err && /Dừng khẩn cấp|Stop Bot/i.test(String(rStopResume.err.message)));
    assert.equal(rStopResume.epochAfter, rStopResume.epochBefore + 1);
    assert.equal(taskQueue.getStatus().isStopped, false);
    assert.equal(rStopResume.successes, 0, "[G10 stop-resume] Lượt cũ không được ghi SUCCESS sau Stop->Resume!");
    assert.equal(rStopResume.tossed.length, 0, "[G10 stop-resume] Lượt cũ không được xóa old_sheet sau Stop->Resume!");

    const rStopResumeAi = await runScenario("stop-resume-during-ai", 16);
    assert.ok(rStopResumeAi.err && /Dừng khẩn cấp|Stop Bot/i.test(String(rStopResumeAi.err.message)));
    assert.equal(rStopResumeAi.created, false, "[G10 stop-resume-during-ai] Không được tạo sheet trên Drive sau Stop->Resume trong bước AI!");
    assert.equal(rStopResumeAi.successes, 0);
    assert.equal(rStopResumeAi.tossed.length, 0);

    const rPostResumeNew = await runScenario("post-resume-new-run", 17);
    assert.ifError(rPostResumeNew.err);
    assert.equal(rPostResumeNew.successes, 1, "[G10 post-resume-new-run] Lượt mới sau resume phải chạy thành công với stopEpoch mới!");
    assert.deepEqual(rPostResumeNew.tossed, [oldId]);
    console.log("  -> PASS [G10-DEMO].");

    assert.equal(unhandledRejections.length, 0, "Không được phát sinh unhandledRejection!");
    for (const [p, beforeSha] of PROTECTED_SHA_BEFORE.entries()) {
      assert.equal(
        sha256FileIfExists(p),
        beforeSha,
        `Dữ liệu thật bị thay đổi ngoài ý muốn: ${p}`
      );
    }

    console.log("\n✅ TOÀN BỘ KIỂM THỬ AUDIT v3.9.34 DEMO SHEET (G07, G08, G10) PASS 100%!");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    if (browser) await browser.close().catch(() => {});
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
  console.error("❌ TEST AUDIT v3.9.34 DEMO FAILED:", err);
  process.exit(1);
});
