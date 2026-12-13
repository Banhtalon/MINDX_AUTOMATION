/**
 * MindX Automation Bot — v3.9.23 Isolated Audit Regression Test Suite (SPCK UI: G2 & G4)
 *
 * Covers:
 *  - [G2-PURE]: Canonical row identity (`getSpckRowIdentityKey`, `isSameSpckRow`, `updateSpckRowInList`,
 *    `selectSpckRowsForAiGeneration`) for empty-folder rows, whitespace folder paths, folder reassignments,
 *    and adversarial `[""]` AI targeting.
 *  - [G2-VM]: Real `src/app/final-project/page.tsx` + `src/components/final-project/useSpckWorkflow.ts` VM harness
 *    with real `/api/spck/save-draft` & `/api/spck/generate-ai` against isolated `os.tmpdir()` SQLite DB:
 *      * Two students A and B both with `folderPath === ""`: tag toggle on A keeps `[A, B]` (never `[A, A]`),
 *        both during normal save and while conflicted (`isAutoSave: true`).
 *      * Targeting AI retry for empty-folder Student A calls `/api/spck/generate-ai` ONLY for `[A]`.
 *      * Adversarial `handleGenerateAiComments([""])` matches 0 rows (never pulls in both A and B).
 *      * Reassigning student on a non-empty folder row still matches that folder row cleanly.
 *      * Static verification of `StudentRow.tsx` (no bare `handleGenerateAiComments([row.folderPath])`).
 *  - [G4-PURE]: `mergePortalRecordIntoUiRow` & exported `mergeDriveThumbRecords` & `mergeSpckServerRecordSafely`:
 *      * Dirty row (`draftVersion: 1`, `isDirty: true`, `"Nháp cũ"`) receiving server `rec` (`draftVersion: 2`,
 *        `"Nội dung mới"`) keeps `draftVersion: 1`, `isDirty: true`, `"Nháp cũ"`, and sets
 *        `hasVersionConflict: true`, `conflictServerVersion: 2`.
 *      * Security invariant (`v3.4.1 F05`): `isConfirmedByTeacher: 0` still demotes confirmation/status/hash
 *        immediately while NEVER advancing `draftVersion` on a dirty row.
 *      * Clean row (`draftVersion: 1`, `isDirty: false`) receiving newer server `rec` (`draftVersion: 2`)
 *        hydrates ALL draft-versioned fields cleanly together with `draftVersion: 2`.
 *      * Partial/incomplete `rec` missing text fields NEVER advances `draftVersion`.
 *      * Same-version dirty row NEVER resets `isDirty` to `false`.
 *      * Older-version `rec` NEVER downgrades `draftVersion`.
 *  - [G4-E2E]: Real SQLite + real `/api/spck/save-draft` + Portal poll + Drive thumb sync + real `persistRowDraft`:
 *      * Tab B updates v1 -> v2 while Tab A has dirty `"Nháp cũ"` at v1.
 *      * Both Portal poll and Drive thumb sync run on Tab A -> keep v1 + `isDirty: true` + `hasVersionConflict: true`.
 *      * Auto-save on Tab A is blocked (0 requests); manual save gets HTTP 409 Conflict; Tab B's v2 is preserved 100%.
 *
 * 100% isolated in `os.tmpdir()`. NEVER touches real `data/` files.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import esbuild from "esbuild";

const ROOT = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3923-spck-ui-"));
const tempDbPath = path.join(tempRoot, "mindx_bot_v3923_spck_ui.db");
const tempSpckRoot = path.join(tempRoot, "spck_folders");
fs.mkdirSync(tempSpckRoot, { recursive: true });

process.env.MINDX_DB_PATH = tempDbPath;
process.env.SPCK_ALLOWED_ROOTS = tempSpckRoot;
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "TEST_DUMMY_KEY_V3923";

function localReq(url: string, body?: unknown, method = "POST"): Request {
  return new Request(url, {
    method,
    headers: {
      "Content-Type": "application/json",
      host: "127.0.0.1:3000",
      origin: "http://127.0.0.1:3000",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function stripImportsAndExportsForVm(src: string): string {
  return src
    .replace(/^\s*["']use client["'];?\s*$/gm, "")
    .replace(/^\s*import\s+[\s\S]*?\s+from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^\s*import\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^\s*export\s+\{[\s\S]*?\}(?:\s+from\s+["'][^"']+["'])?;?\s*$/gm, "")
    .replace(/\bexport\s+default\s+/g, "")
    .replace(/\bexport\s+(?=(?:async\s+)?(?:function|const|let|var|class|interface|type)\b)/g, "");
}

function createMiniReactHooksRuntime() {
  const states: any[] = [];
  const refs: Array<{ current: any }> = [];
  let stateCursor = 0;
  let refCursor = 0;
  return {
    resetCursor() {
      stateCursor = 0;
      refCursor = 0;
    },
    useState<T>(initial: T | (() => T)) {
      const idx = stateCursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setter = (val: T | ((prev: T) => T)) => {
        states[idx] = typeof val === "function" ? (val as (p: T) => T)(states[idx]) : val;
      };
      return [states[idx], setter] as const;
    },
    useRef<T>(initial: T) {
      const idx = refCursor++;
      if (!(idx in refs)) {
        refs[idx] = { current: initial };
      }
      return refs[idx];
    },
    useCallback<T extends Function>(fn: T) {
      return fn;
    },
    useMemo<T>(fn: () => T) {
      return fn();
    },
    useEffect() {
      // no-op in synchronous VM harness
    },
  };
}

async function main() {
  try {
    console.log("==================================================================");
    console.log("  TEST SUITE v3.9.23 — SPCK UI AUDIT FIXES (G2 & G4) [ISOLATED]");
    console.log("==================================================================");

    const { getDb, studentRepo, spckUploadRepo, spckSessionRepo } = await import(
      "../src/lib/db/sqlite"
    );
    const spckUiHelpers = await import("../src/lib/spck/spck-ui-helpers");
    const spckTypes = await import("../src/components/final-project/types");
    const { mergePortalRecordIntoUiRow, mergeDriveThumbRecords } = await import(
      "../src/components/final-project/useSpckWorkflow"
    );
    const { POST: spckSaveDraftPost } = await import(
      "../src/app/api/spck/save-draft/route"
    );
    const { POST: spckGenerateAiPost } = await import(
      "../src/app/api/spck/generate-ai/route"
    );
    const { GoogleGenerativeAI } = await import("@google/generative-ai");

    const {
      normalizeSpckFolderPath,
      getSpckRowIdentityKey,
      getSpckRowRenderKeys,
      getSpckRowCacheKey,
      isSameSpckRow,
      findDuplicateAssignedFolderPaths,
      hasUnresolvedFolderConflict,
      getRowReadinessSummary,
      updateSpckRowInList,
      selectSpckRowsForAiGeneration,
      mergeSpckServerRecordSafely,
    } = spckUiHelpers;

    const makeRow = (overrides: Partial<any> = {}): any => ({
      folderName: "Hoc Vien A",
      folderPath: "",
      assignedStudentId: "STU_A",
      matchScore: 1,
      requiresManualConfirmation: false,
      isConfirmedByTeacher: true,
      warningReasons: [],
      projectTitle: "SPCK Hoc Vien A",
      baseProjectTitle: "SPCK Hoc Vien A",
      thumbnailPath: "",
      screenshots: [],
      attachments: [],
      youtubeUrlsText: "",
      relatedLinksText: "",
      quickTags: [],
      teacherNote: "",
      includePresentation: false,
      teacherComment: "Nhận xét ban đầu A",
      contentHash: "",
      status: "WAITING_APPROVAL",
      verifiedAt: null,
      errorMessage: null,
      draftVersion: 1,
      isDirty: false,
      hasVersionConflict: false,
      conflictServerVersion: null,
      conflictMessage: null,
      ...overrides,
    });

    const makeServerRec = (overrides: Partial<any> = {}): any => ({
      classId: "VT-C4K-V3923",
      studentId: "STU_A",
      localFolderPath: "",
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "SPCK Server Title",
      baseProjectTitle: "SPCK Server Title",
      thumbnailPath: "/tmp/thumb.png",
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "Nội dung mới từ server",
      teacherNote: "Ghi chú mới từ server",
      quickTagsJson: JSON.stringify(["Hoàn thành tốt sản phẩm cuối khóa"]),
      contentHash: "",
      status: "WAITING_APPROVAL",
      verifiedAt: null,
      errorMessage: null,
      draftVersion: 2,
      ...overrides,
    });

    // =========================================================================
    // [G2-PURE] Canonical Row Identity & Selection Helpers
    // =========================================================================
    console.log("\n[1/4] [G2-PURE] Kiểm tra helper định danh dòng, cập nhật & chọn lọc AI...");
    {
      const rowA = makeRow({
        folderName: "Nguyen Van A",
        folderPath: "",
        assignedStudentId: "STU_A",
        quickTags: ["Tag A cũ"],
        projectTitle: "Game của A",
        teacherComment: "Nhận xét của A",
      });
      const rowB = makeRow({
        folderName: "Tran Thi B",
        folderPath: "",
        assignedStudentId: "STU_B",
        quickTags: ["Tag B nguyên bản"],
        projectTitle: "Game của B",
        teacherComment: "Nhận xét của B",
      });
      const folderCPath = path.join(tempSpckRoot, "Folder_C");
      const rowC = makeRow({
        folderName: "Folder_C",
        folderPath: folderCPath,
        assignedStudentId: "STU_C",
        projectTitle: "Game của C",
      });

      assert.equal(getSpckRowIdentityKey(rowA), "student:STU_A");
      assert.equal(getSpckRowIdentityKey(rowB), "student:STU_B");
      assert.equal(
        getSpckRowIdentityKey(rowC),
        "student:STU_C",
        "[A6] Dòng đã gán học viên phải định danh ưu tiên theo student:<id> (không bao giờ theo folderPath)!"
      );
      assert.equal(
        getSpckRowIdentityKey({
          folderPath: folderCPath,
          assignedStudentId: "",
          folderName: "Folder_C",
        }),
        `folder:${folderCPath}`,
        "[A6] Chỉ dòng chưa gán học viên mới định danh theo folder:<path>!"
      );
      assert.equal(
        getSpckRowIdentityKey({
          folderPath: "   ",
          assignedStudentId: "STU_WS",
          folderName: "WS",
        }),
        "student:STU_WS",
        "[G2] folderPath chỉ có khoảng trắng phải dùng student:<id>!"
      );
      assert.equal(
        getSpckRowIdentityKey({ folderPath: "", assignedStudentId: "", folderName: "Unnamed" }),
        "name:Unnamed"
      );
      assert.equal(
        getSpckRowCacheKey("vt-c4k-v3923", 14, rowA),
        "VT-C4K-V3923::S14::student:STU_A"
      );
      assert.equal(
        getSpckRowCacheKey("vt-c4k-v3923", 14, rowB),
        "VT-C4K-V3923::S14::student:STU_B"
      );
      assert.equal(
        getSpckRowCacheKey("vt-c4k-v3923", 14, rowC),
        "VT-C4K-V3923::S14::student:STU_C"
      );

      assert.equal(isSameSpckRow(rowA, rowB), false, "[G2] Hai HV không có thư mục không bao giờ được trùng!");
      assert.equal(isSameSpckRow(rowA, { ...rowA }), true);
      assert.equal(
        isSameSpckRow(rowA, makeRow({ folderPath: folderCPath, assignedStudentId: "STU_A" })),
        false,
        "[G2] Dòng không có thư mục không được trùng dòng có thư mục!"
      );
      assert.equal(
        isSameSpckRow(rowC, { ...rowC, assignedStudentId: "STU_REASSIGNED" }),
        false,
        "[A6] Hai học viên khác nhau cùng trỏ 1 folderPath tuyệt đối không được coi là cùng 1 dòng!"
      );
      assert.equal(
        isSameSpckRow(
          { folderPath: "", assignedStudentId: "", folderName: "" },
          { folderPath: "", assignedStudentId: "", folderName: "" }
        ),
        false,
        "[G2] Hai dòng trống hoàn toàn (khác tham chiếu) không được tự khớp nhau!"
      );

      // [A6-PURE] Duplicate non-empty folderPath between STU_A and STU_B:
      // Editing A MUST mutate ONLY A; AI targeting A MUST select ONLY A!
      const bothSharedFolder = [
        { ...rowA, folderPath: folderCPath },
        { ...rowB, folderPath: folderCPath },
      ];
      assert.equal(
        isSameSpckRow(bothSharedFolder[0], bothSharedFolder[1]),
        false,
        "[A6] STU_A và STU_B cùng trỏ folderCPath phải là 2 dòng tách biệt!"
      );
      const editedOnlyA = updateSpckRowInList(
        bothSharedFolder,
        bothSharedFolder[0],
        (r) => ({ ...r, teacherComment: "Only A" })
      );
      assert.deepEqual(
        editedOnlyA.map((r) => [r.assignedStudentId, r.teacherComment]),
        [
          ["STU_A", "Only A"],
          ["STU_B", "Nhận xét của B"],
        ],
        "[A6 PROBE edit] Sửa A khi A và B trùng thư mục chỉ được thay đổi A, giữ nguyên B!"
      );
      assert.deepEqual(
        selectSpckRowsForAiGeneration(bothSharedFolder, [folderCPath], {
          targetRowKeys: [getSpckRowIdentityKey(bothSharedFolder[0])],
          targetStudentIds: ["STU_A"],
        }).map((r) => r.assignedStudentId),
        ["STU_A"],
        "[A6 PROBE ai] Chọn AI cho A khi A và B trùng thư mục chỉ được chọn đúng ['STU_A']!"
      );
      assert.deepEqual(
        selectSpckRowsForAiGeneration(bothSharedFolder, [folderCPath], {
          targetRowKeys: [`folder:${folderCPath}`],
          targetStudentIds: ["STU_A"],
        }).map((r) => r.assignedStudentId),
        ["STU_A"],
        "[A6] Ngay cả khi targetRowKeys truyền folder:<path>, targetStudentIds=['STU_A'] vẫn khóa chặt chỉ chọn ['STU_A']!"
      );
      assert.deepEqual(
        selectSpckRowsForAiGeneration(bothSharedFolder, [folderCPath], {
          targetStudentIds: ["STU_A"],
        }).map((r) => r.assignedStudentId),
        ["STU_A"],
        "[A6] targetStudentIds luôn chặn rò rỉ dòng trùng thư mục từ legacy targetFolderPaths!"
      );

      // [A6-PURE] Duplicate-folder conflict detection (including case + trailing slash normalization)
      const sharedMixedSlash = [
        { ...rowA, folderPath: folderCPath },
        { ...rowB, folderPath: `${folderCPath.toUpperCase()}\\` },
      ];
      const dupMapA6 = findDuplicateAssignedFolderPaths(sharedMixedSlash);
      assert.equal(dupMapA6.size, 1, "[A6] Phải phát hiện trùng thư mục bất kể hoa/thường và dấu gạch chéo cuối!");
      assert.deepEqual(
        dupMapA6.get(normalizeSpckFolderPath(folderCPath)),
        ["STU_A", "STU_B"]
      );
      assert.equal(hasUnresolvedFolderConflict(sharedMixedSlash[0], sharedMixedSlash), true);
      assert.equal(hasUnresolvedFolderConflict(sharedMixedSlash[1], sharedMixedSlash), true);
      assert.equal(
        hasUnresolvedFolderConflict(rowA, [rowA, rowB]),
        false,
        "[A6] Hai học viên có folderPath rỗng không bị gắn nhầm lỗi trùng thư mục!"
      );
      const readinessDup = getRowReadinessSummary(
        bothSharedFolder[0],
        new Set(),
        "VT-C4K-V3923",
        findDuplicateAssignedFolderPaths(bothSharedFolder)
      );
      assert.equal(readinessDup.ready, false, "[A6] Dòng trùng thư mục không được tính là sẵn sàng nộp!");
      assert.ok(
        readinessDup.missingItems.some((m) => /trùng thư mục/i.test(m)),
        "[A6] Phải ghi rõ lý do thiếu là trùng thư mục SPCK!"
      );

      // Canonical row updater: toggle tag on A leaves B 100% intact ([A, B] -> [A, B], NEVER [A, A])
      const updatedRows = updateSpckRowInList([rowA, rowB, rowC], rowA, (r) => ({
        ...r,
        quickTags: ["Tag A cũ", "Hoàn thành tốt"],
        isDirty: true,
      }));
      assert.deepEqual(
        updatedRows.map((r) => r.assignedStudentId),
        ["STU_A", "STU_B", "STU_C"],
        "[G2] Cập nhật tag cho HV A phải giữ nguyên danh sách [STU_A, STU_B, STU_C], không bao giờ thành [STU_A, STU_A]!"
      );
      assert.deepEqual(updatedRows[0].quickTags, ["Tag A cũ", "Hoàn thành tốt"]);
      assert.deepEqual(updatedRows[1].quickTags, ["Tag B nguyên bản"]);
      assert.equal(updatedRows[1].teacherComment, "Nhận xét của B");
      assert.equal(updatedRows[1].isDirty, false);

      // Reassigning student on non-empty folder row updates ONLY rowC (even if STU_D already exists on another folder!)
      const folderDPath = path.join(tempSpckRoot, "Folder_D");
      const rowDExisting = makeRow({
        folderName: "Folder_D",
        folderPath: folderDPath,
        assignedStudentId: "STU_D",
        projectTitle: "Game gốc của D",
      });
      const reassignedList = updateSpckRowInList(
        [rowA, rowB, rowC, rowDExisting],
        { ...rowC, assignedStudentId: "STU_D" },
        (r) => ({ ...r, assignedStudentId: "STU_D", projectTitle: "Reassigned C->D" }),
        rowC
      );
      assert.deepEqual(
        reassignedList.map((r) => [r.assignedStudentId, r.projectTitle]),
        [
          ["STU_A", "Game của A"],
          ["STU_B", "Game của B"],
          ["STU_D", "Reassigned C->D"],
          ["STU_D", "Game gốc của D"],
        ],
        "[A6] Gán lại STU_C -> STU_D trên folderC chỉ cập nhật đúng rowC qua fallbackTargetRow, không đụng rowDExisting!"
      );

      // AI targeting selector tests
      const listAll = [rowA, rowB, rowC];
      assert.deepEqual(
        selectSpckRowsForAiGeneration(listAll, undefined, {
          targetRowKeys: [getSpckRowIdentityKey(rowA)],
        }).map((r) => r.assignedStudentId),
        ["STU_A"],
        "[G2] targetRowKeys cho A chỉ được chọn đúng [STU_A]!"
      );
      assert.deepEqual(
        selectSpckRowsForAiGeneration(listAll, undefined, {
          targetStudentIds: ["STU_A"],
        }).map((r) => r.assignedStudentId),
        ["STU_A"],
        "[G2] targetStudentIds cho A chỉ được chọn đúng [STU_A]!"
      );
      assert.deepEqual(
        selectSpckRowsForAiGeneration(listAll, [getSpckRowIdentityKey(rowA)]).map(
          (r) => r.assignedStudentId
        ),
        ["STU_A"],
        "[G2] Canonical key 'student:STU_A' trong targetFolderPaths chỉ được chọn đúng [STU_A]!"
      );
      assert.deepEqual(
        selectSpckRowsForAiGeneration(listAll, [""]).map((r) => r.assignedStudentId),
        [],
        "[G2] Truyền targetFolderPaths=[''] tuyệt đối không được chọn bừa cả A và B!"
      );
      assert.deepEqual(
        selectSpckRowsForAiGeneration(listAll, [folderCPath]).map(
          (r) => r.assignedStudentId
        ),
        ["STU_C"],
        "[G2] Truyền folderPath không rỗng vẫn chọn đúng dòng thư mục C!"
      );
      assert.deepEqual(
        selectSpckRowsForAiGeneration(listAll, undefined).map(
          (r) => r.assignedStudentId
        ),
        ["STU_A", "STU_B", "STU_C"],
        "[G2] Không truyền filter -> chọn tất cả học viên có assignedStudentId!"
      );

      // Static audit on StudentRow.tsx
      const studentRowSrc = fs.readFileSync(
        path.join(ROOT, "src/components/final-project/StudentRow.tsx"),
        "utf8"
      );
      assert.equal(
        /handleGenerateAiComments\(\s*\[\s*row\.folderPath\s*\]\s*\)/.test(studentRowSrc),
        false,
        "[G2] StudentRow.tsx không được gọi handleGenerateAiComments([row.folderPath]) trần nữa!"
      );
      assert.ok(
        studentRowSrc.includes("targetRowKeys: [getSpckRowIdentityKey(row)]"),
        "[G2] StudentRow.tsx phải truyền targetRowKeys: [getSpckRowIdentityKey(row)] khi Thử lại AI!"
      );
      assert.ok(
        studentRowSrc.includes("spck-dupe-folder-warning-") &&
          studentRowSrc.includes("isDupeFolder"),
        "[A6] StudentRow.tsx phải cảnh báo trùng thư mục SPCK và khóa nút AI/duyệt khi isDupeFolder=true!"
      );

      // [P1-F3] StudentTable React key uniqueness & static audit
      const sharedRenderKeys = getSpckRowRenderKeys(bothSharedFolder);
      assert.deepEqual(
        sharedRenderKeys,
        ["student:STU_A", "student:STU_B"],
        "[P1-F3] Hai HV STU_A & STU_B dùng chung folderCPath phải có React key khác nhau (student:STU_A vs student:STU_B)!"
      );
      const dupStudentRenderKeys = getSpckRowRenderKeys([
        makeRow({ folderPath: folderCPath, assignedStudentId: "STU_A" }),
        makeRow({ folderPath: folderDPath, assignedStudentId: "STU_A" }),
      ]);
      assert.deepEqual(
        dupStudentRenderKeys,
        ["student:STU_A::0", "student:STU_A::1"],
        "[P1-F3] Khi trùng assignedStudentId trên 2 thư mục, React key phải tách đuôi ::idx để không bao giờ trùng!"
      );
      const blankRenderKeys = getSpckRowRenderKeys([
        { folderPath: "", assignedStudentId: "", folderName: "" },
        { folderPath: "", assignedStudentId: "", folderName: "" },
      ]);
      assert.equal(
        new Set(blankRenderKeys).size,
        2,
        "[P1-F3] Hai dòng rỗng hoàn toàn vẫn phải có React key duy nhất!"
      );
      const studentTableSrc = fs.readFileSync(
        path.join(ROOT, "src/components/final-project/StudentTable.tsx"),
        "utf8"
      );
      assert.equal(
        /const\s+rowKey\s*=\s*row\.folderPath\s*\|\|\s*row\.assignedStudentId/.test(
          studentTableSrc
        ),
        false,
        "[P1-F3] StudentTable.tsx không được dùng `row.folderPath || row.assignedStudentId` làm React key nữa!"
      );
      assert.ok(
        studentTableSrc.includes("getSpckRowRenderKeys(rows)"),
        "[P1-F3] StudentTable.tsx phải dùng getSpckRowRenderKeys(rows) cho React key của <StudentRow>!"
      );

      console.log("   [PASS] [G2-PURE] đạt 100%.");
    }

    // =========================================================================
    // [G4-PURE] mergePortalRecordIntoUiRow & mergeDriveThumbRecords Invariants
    // =========================================================================
    console.log("\n[2/4] [G4-PURE] Kiểm tra bất biến draftVersion trên Portal poll & Drive thumb sync...");
    {
      // 2a. mergePortalRecordIntoUiRow — dirty row (v1, "Nháp cũ") + server rec (v2, "Nội dung mới")
      const dirtyRowV1 = makeRow({
        assignedStudentId: "STU_A",
        draftVersion: 1,
        isDirty: true,
        projectTitle: "Tiêu đề cũ đang gõ",
        teacherComment: "Nháp cũ",
        teacherNote: "Ghi chú đang gõ",
        quickTags: ["Tag đang chọn"],
      });
      const serverRecV2 = makeServerRec({
        studentId: "STU_A",
        draftVersion: 2,
        projectTitle: "Tiêu đề mới v2",
        teacherComment: "Nội dung mới",
        teacherNote: "Ghi chú mới v2",
        quickTagsJson: JSON.stringify(["Tag mới v2"]),
      });
      const portalDirtyMerged = mergePortalRecordIntoUiRow(dirtyRowV1, serverRecV2);
      assert.equal(
        portalDirtyMerged.draftVersion,
        1,
        "[G4-Portal] Dòng isDirty=true TUYỆT ĐỐI không được nâng draftVersion lên 2!"
      );
      assert.equal(
        portalDirtyMerged.isDirty,
        true,
        "[G4-Portal] Dòng isDirty=true TUYỆT ĐỐI không được reset isDirty về false!"
      );
      assert.equal(
        portalDirtyMerged.teacherComment,
        "Nháp cũ",
        "[G4-Portal] Phải bảo toàn 100% nhận xét giáo viên đang gõ!"
      );
      assert.equal(portalDirtyMerged.projectTitle, "Tiêu đề cũ đang gõ");
      assert.equal(portalDirtyMerged.teacherNote, "Ghi chú đang gõ");
      assert.deepEqual(portalDirtyMerged.quickTags, ["Tag đang chọn"]);
      assert.equal(
        portalDirtyMerged.hasVersionConflict,
        true,
        "[G4-Portal] Phải bật hasVersionConflict=true khi server có draftVersion mới hơn dòng dirty!"
      );
      assert.equal(
        portalDirtyMerged.conflictServerVersion,
        2,
        "[G4-Portal] conflictServerVersion phải ghi nhận đúng phiên bản máy chủ (2)!"
      );
      assert.ok(
        String(portalDirtyMerged.conflictMessage || "").includes("phiên bản mới hơn"),
        "[G4-Portal] conflictMessage phải giải thích rõ cho giáo viên!"
      );

      // 2b. Security invariant (v3.4.1 F05) + G4 combined on dirty APPROVED row
      const dirtyApprovedRow = makeRow({
        assignedStudentId: "STU_A",
        draftVersion: 3,
        isDirty: true,
        isConfirmedByTeacher: true,
        status: "APPROVED",
        contentHash: "APPROVED_HASH_V3",
        teacherComment: "Nháp đang sửa",
      });
      const portalUnconfirmedV4 = makeServerRec({
        studentId: "STU_A",
        draftVersion: 4,
        isConfirmedByTeacher: 0,
        status: "APPROVED",
        contentHash: "STALE_HASH",
        teacherComment: "Server v4",
      });
      const portalSecMerged = mergePortalRecordIntoUiRow(
        dirtyApprovedRow,
        portalUnconfirmedV4
      );
      assert.equal(portalSecMerged.isConfirmedByTeacher, false);
      assert.equal(portalSecMerged.status, "WAITING_APPROVAL");
      assert.equal(portalSecMerged.contentHash, "");
      assert.equal(portalSecMerged.draftVersion, 3, "[G4-F05] Vẫn không được nâng draftVersion lên 4!");
      assert.equal(portalSecMerged.isDirty, true);
      assert.equal(portalSecMerged.hasVersionConflict, true);
      assert.equal(portalSecMerged.conflictServerVersion, 4);
      assert.equal(portalSecMerged.teacherComment, "Nháp đang sửa");

      // 2c. mergePortalRecordIntoUiRow — clean non-dirty row (v1, isDirty: false) + server rec (v2)
      const cleanRowV1 = makeRow({
        assignedStudentId: "STU_A",
        draftVersion: 1,
        isDirty: false,
        projectTitle: "Tiêu đề cũ",
        teacherComment: "Nhận xét cũ",
        teacherNote: "Ghi chú cũ",
        quickTags: ["Tag cũ"],
        youtubeUrlsText: "https://youtu.be/old",
        relatedLinksText: "Old | https://old.example.com",
      });
      const cleanServerRecV2 = makeServerRec({
        studentId: "STU_A",
        draftVersion: 2,
        projectTitle: "Tiêu đề mới từ server",
        baseProjectTitle: "Tiêu đề mới từ server",
        teacherComment: "Nhận xét mới v2",
        teacherNote: "Ghi chú mới v2",
        quickTagsJson: JSON.stringify(["Tag mới A", "Tag mới B"]),
        youtubeUrlsJson: JSON.stringify(["https://youtu.be/new_v2"]),
        relatedLinksJson: JSON.stringify([
          { name: "Web mới", url: "https://new.github.io" },
        ]),
      });
      const portalCleanMerged = mergePortalRecordIntoUiRow(cleanRowV1, cleanServerRecV2);
      assert.equal(portalCleanMerged.draftVersion, 2);
      assert.equal(portalCleanMerged.isDirty, false);
      assert.equal(portalCleanMerged.hasVersionConflict, false);
      assert.equal(portalCleanMerged.projectTitle, "Tiêu đề mới từ server");
      assert.equal(portalCleanMerged.teacherComment, "Nhận xét mới v2");
      assert.equal(portalCleanMerged.teacherNote, "Ghi chú mới v2");
      assert.deepEqual(portalCleanMerged.quickTags, ["Tag mới A", "Tag mới B"]);
      assert.equal(portalCleanMerged.youtubeUrlsText, "https://youtu.be/new_v2");
      assert.equal(
        portalCleanMerged.relatedLinksText,
        "Web mới | https://new.github.io"
      );

      // 2d. mergePortalRecordIntoUiRow — incomplete/partial server rec omitting text MUST NOT bump draftVersion
      const partialRecV3: any = {
        classId: "VT-C4K-V3923",
        studentId: "STU_A",
        draftVersion: 3,
        thumbnailPath: "/tmp/only_thumb.png",
      };
      const portalPartialMerged = mergePortalRecordIntoUiRow(cleanRowV1, partialRecV3);
      assert.equal(
        portalPartialMerged.draftVersion,
        1,
        "[G4-Partial] Bản ghi thiếu projectTitle/teacherComment không được nâng draftVersion!"
      );
      assert.equal(portalPartialMerged.hasVersionConflict, true);
      assert.equal(portalPartialMerged.conflictServerVersion, 3);

      // 2e. mergeDriveThumbRecords — dirty row (v1, isDirty: true) receiving rec (v2)
      const stuMetaMap = new Map<string, any>([
        ["STU_A", { studentId: "STU_A", classId: "VT-C4K-V3923", fullName: "Nguyễn Văn A", isActive: 1 }],
        ["STU_B", { studentId: "STU_B", classId: "VT-C4K-V3923", fullName: "Trần Thị B", isActive: 1 }],
        ["STU_C", { studentId: "STU_C", classId: "VT-C4K-V3923", fullName: "Lê Văn C", isActive: 1 }],
      ]);
      const driveRowADirty = makeRow({
        assignedStudentId: "STU_A",
        draftVersion: 1,
        isDirty: true,
        projectTitle: "Nháp tiêu đề A",
        teacherComment: "Nháp nhận xét A chưa lưu",
        quickTags: ["Tag cũ A"],
        thumbnailPath: "/old/a.png",
      });
      const driveRowBClean = makeRow({
        assignedStudentId: "STU_B",
        draftVersion: 1,
        isDirty: false,
        projectTitle: "Tiêu đề cũ B",
        teacherComment: "Nhận xét cũ B",
        quickTags: ["Tag cũ B"],
        thumbnailPath: "/old/b.png",
      });
      const driveRowCDirtySameVer = makeRow({
        assignedStudentId: "STU_C",
        draftVersion: 2,
        isDirty: true,
        teacherComment: "Nháp C cùng phiên bản",
      });
      const dbByStu = new Map<string, any>([
        [
          "STU_A",
          makeServerRec({
            studentId: "STU_A",
            draftVersion: 2,
            projectTitle: "Tiêu đề server A v2",
            teacherComment: "Nhận xét server A v2",
            quickTagsJson: JSON.stringify(["Tag server A"]),
            thumbnailPath: "/drive/thumb_a_v2.png",
          }),
        ],
        [
          "STU_B",
          makeServerRec({
            studentId: "STU_B",
            draftVersion: 2,
            projectTitle: "Tiêu đề server B v2",
            baseProjectTitle: "Tiêu đề server B v2",
            teacherComment: "Nhận xét server B v2",
            teacherNote: "Note server B v2",
            quickTagsJson: JSON.stringify(["Tag server B"]),
            thumbnailPath: "/drive/thumb_b_v2.png",
            youtubeUrlsJson: JSON.stringify(["https://youtu.be/b_v2"]),
            relatedLinksJson: JSON.stringify([
              { name: "Drive B", url: "https://drive.google.com/drive/folders/B2" },
            ]),
          }),
        ],
        [
          "STU_C",
          makeServerRec({
            studentId: "STU_C",
            draftVersion: 2,
            projectTitle: "Tiêu đề C v2",
            teacherComment: "Nhận xét C v2",
            thumbnailPath: "/drive/thumb_c_v2.png",
          }),
        ],
      ]);

      const driveMerged = mergeDriveThumbRecords(
        [driveRowADirty, driveRowBClean, driveRowCDirtySameVer],
        dbByStu,
        stuMetaMap,
        14
      );
      const resA = driveMerged.find((r) => r.assignedStudentId === "STU_A")!;
      const resB = driveMerged.find((r) => r.assignedStudentId === "STU_B")!;
      const resC = driveMerged.find((r) => r.assignedStudentId === "STU_C")!;

      assert.equal(resA.draftVersion, 1, "[G4-DriveThumb] Dòng dirty A phải giữ draftVersion === 1!");
      assert.equal(resA.isDirty, true, "[G4-DriveThumb] Dòng dirty A phải giữ isDirty === true!");
      assert.equal(resA.hasVersionConflict, true, "[G4-DriveThumb] Dòng dirty A phải bật hasVersionConflict === true!");
      assert.equal(resA.conflictServerVersion, 2, "[G4-DriveThumb] Dòng dirty A phải ghi conflictServerVersion === 2!");
      assert.equal(resA.teacherComment, "Nháp nhận xét A chưa lưu");
      assert.equal(resA.projectTitle, "Nháp tiêu đề A");
      assert.deepEqual(resA.quickTags, ["Tag cũ A"]);

      assert.equal(resB.draftVersion, 2, "[G4-DriveThumb] Dòng sạch B được nâng draftVersion === 2 cùng toàn bộ nội dung mới!");
      assert.equal(resB.isDirty, false);
      assert.equal(resB.hasVersionConflict, false);
      assert.equal(resB.projectTitle, "Tiêu đề server B v2");
      assert.equal(resB.teacherComment, "Nhận xét server B v2");
      assert.equal(resB.teacherNote, "Note server B v2");
      assert.deepEqual(resB.quickTags, ["Tag server B"]);
      assert.equal(resB.thumbnailPath, "/drive/thumb_b_v2.png");
      assert.equal(resB.youtubeUrlsText, "https://youtu.be/b_v2");
      assert.equal(
        resB.relatedLinksText,
        "Drive B | https://drive.google.com/drive/folders/B2"
      );

      assert.equal(resC.draftVersion, 2, "[G4-DriveThumb] Dòng dirty C cùng version giữ nguyên draftVersion === 2!");
      assert.equal(resC.isDirty, true, "[G4-DriveThumb] Dòng dirty C cùng version KHÔNG được reset isDirty về false!");
      assert.equal(resC.teacherComment, "Nháp C cùng phiên bản");

      // 2f. Older server version MUST NOT downgrade draftVersion
      const cleanV5 = makeRow({
        assignedStudentId: "STU_OLD",
        draftVersion: 5,
        isDirty: false,
        teacherComment: "Nội dung v5 mới nhất",
      });
      const olderRecV2 = makeServerRec({
        studentId: "STU_OLD",
        draftVersion: 2,
        teacherComment: "Nội dung v2 cũ rích",
      });
      const olderMerged = mergeSpckServerRecordSafely(cleanV5, olderRecV2, {
        mode: "tool",
      });
      assert.equal(olderMerged.draftVersion, 5);
      assert.equal(olderMerged.teacherComment, "Nội dung v5 mới nhất");

      console.log("   [PASS] [G4-PURE] đạt 100%.");
    }

    // =========================================================================
    // [G2-VM + G4-E2E] Real page.tsx + useSpckWorkflow.ts + Real API + TEMP SQLite
    // =========================================================================
    console.log("\n[3/4] [G2-VM] Kiểm tra page.tsx + useSpckWorkflow.ts thật + API thật cho 2 HV không có thư mục...");
    {
      const cid = "VT-C4K-V3923";
      const sA = "STU_EMPTY_A";
      const sB = "STU_EMPTY_B";
      const sC = "STU_FOLDER_C";
      const sD = "STU_REASSIGN_D";
      const dirC = path.join(tempSpckRoot, "V3923", "Le Van C");
      fs.mkdirSync(dirC, { recursive: true });
      fs.writeFileSync(path.join(dirC, "main.py"), "print('hello')\n", "utf8");

      getDb()
        .prepare(
          `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, 14, '2026-12-13')`
        )
        .run(`${cid}_SESS_14`, cid, cid);

      studentRepo.upsert({ classId: cid, studentId: sA, fullName: "Nguyễn Văn An", isActive: 1 });
      studentRepo.upsert({ classId: cid, studentId: sB, fullName: "Trần Thị Bình", isActive: 1 });
      studentRepo.upsert({ classId: cid, studentId: sC, fullName: "Lê Văn Cường", isActive: 1 });
      studentRepo.upsert({ classId: cid, studentId: sD, fullName: "Phạm Minh Dũng", isActive: 1 });

      for (const [sid, folderPath, title] of [
        [sA, "", "SPCK Nguyễn Văn An"],
        [sB, "", "SPCK Trần Thị Bình"],
        [sC, dirC, "SPCK Lê Văn Cường"],
      ] as const) {
        spckUploadRepo.upsert({
          classId: cid,
          studentId: sid,
          localFolderPath: folderPath,
          isConfirmedByTeacher: 1,
          matchScore: 1,
          projectTitle: title,
          baseProjectTitle: title,
          attachmentsJson: "[]",
          screenshotsJson: "[]",
          youtubeUrlsJson: "[]",
          relatedLinksJson: "[]",
          teacherComment: `Nhận xét ban đầu ${sid}`,
          status: "WAITING_APPROVAL",
        });
        spckSessionRepo.saveSessionDraft({
          classId: cid,
          studentId: sid,
          sessionNumber: 14,
          projectTitle: title,
          teacherComment: `Nhận xét ban đầu ${sid}`,
          quickTagsJson: JSON.stringify([`Tag gốc ${sid}`]),
          draftStatus: "WAITING_APPROVAL",
        });
      }

      delete (globalThis as any).__spckLatestKnownDraftVersionByRow;
      delete (globalThis as any).__spckInFlightRowSavePromises;
      delete (globalThis as any).__s14EvalRuntime;
      delete (globalThis as any).__s14LatestRenderedClassId;

      const pageSrc = fs.readFileSync(
        path.join(ROOT, "src", "app", "final-project", "page.tsx"),
        "utf8"
      );
      const wfSrc = fs.readFileSync(
        path.join(ROOT, "src", "components", "final-project", "useSpckWorkflow.ts"),
        "utf8"
      );
      const pageCut = /\r?\n  return \(\r?\n/.exec(pageSrc);
      assert.ok(pageCut && pageCut.index > 0, "Không tìm thấy điểm return JSX trong page.tsx");

      const wfJs = esbuild.transformSync(stripImportsAndExportsForVm(wfSrc), {
        loader: "ts",
        target: "es2022",
      }).code;
      const pageTs =
        stripImportsAndExportsForVm(pageSrc.slice(0, pageCut.index)) +
        `\n  return {\n` +
        `    selectedClassId, setSelectedClassId,\n` +
        `    selectedSessionNumber, setSelectedSessionNumber,\n` +
        `    rows, setRows,\n` +
        `    persistRowDraft,\n` +
        `    handleGenerateAiComments,\n` +
        `    handleApproveAndUpload,\n` +
        `    duplicateFolderPaths,\n` +
        `    workflow,\n` +
        `    latestKnownDraftVersionByRow,\n` +
        `  };\n` +
        `}\n` +
        `globalThis.__renderSpckPage = () => FinalProjectPage();\n`;
      const pageJs = esbuild.transformSync(pageTs, { loader: "tsx", target: "es2022" }).code;

      const pageHooks = createMiniReactHooksRuntime();
      const networkLog: Array<{ path: string; status: number; body: any; response: any }> = [];

      const origGetModel = GoogleGenerativeAI.prototype.getGenerativeModel;
      GoogleGenerativeAI.prototype.getGenerativeModel = function () {
        return {
          generateContent: async () => ({
            response: {
              text: () =>
                JSON.stringify({
                  attitudeSummary: "Con tập trung hoàn thiện dự án tốt.",
                  productAndDesignEvaluation: "Giao diện sáng rõ, đầy đủ tính năng chính.",
                  technicalApplicationEvaluation: "Vận dụng tốt kiến thức lập trình đã học.",
                }),
            },
          }),
        } as any;
      };

      try {
        const vmFetch = async (input: string, init?: any) => {
          const u = new URL(String(input), "http://127.0.0.1:3000");
          const method = String(init?.method || "GET").toUpperCase();
          const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
          let res: Response;
          if (u.pathname === "/api/spck/save-draft") {
            res = await spckSaveDraftPost(localReq(u.toString(), parsedBody, method));
          } else if (u.pathname === "/api/spck/generate-ai") {
            res = await spckGenerateAiPost(localReq(u.toString(), parsedBody, method));
          } else {
            res = Response.json({ success: true });
          }
          const json = await res.json();
          networkLog.push({ path: u.pathname, status: res.status, body: parsedBody, response: json });
          return Response.json(json, { status: res.status });
        };

        const spckVmCtx = vm.createContext({
          console,
          fetch: vmFetch,
          Response,
          Request,
          URL,
          URLSearchParams,
          setTimeout,
          clearTimeout,
          window: {
            confirm: () => false,
            localStorage: { getItem: () => null, setItem: () => {} },
          },
          navigator: { clipboard: { writeText: async () => {} } },
          React: {},
          useState: pageHooks.useState,
          useEffect: pageHooks.useEffect,
          useRef: pageHooks.useRef,
          useCallback: pageHooks.useCallback,
          useMemo: pageHooks.useMemo,
          spckUiHelpersModule: spckUiHelpers,
          ...spckUiHelpers,
          ...spckTypes,
        });
        vm.runInContext(wfJs, spckVmCtx);
        vm.runInContext(pageJs, spckVmCtx);

        const renderSpck = () => {
          pageHooks.resetCursor();
          return (spckVmCtx as any).__renderSpckPage();
        };

        const initA = spckSessionRepo.findOne(cid, sA, 14)!;
        const initB = spckSessionRepo.findOne(cid, sB, 14)!;
        const initC = spckSessionRepo.findOne(cid, sC, 14)!;

        let p = renderSpck();
        p.setSelectedClassId(cid);
        p.setSelectedSessionNumber(14);
        p.setRows([
          makeRow({
            folderName: "Nguyễn Văn An",
            folderPath: "",
            assignedStudentId: sA,
            projectTitle: "SPCK Nguyễn Văn An",
            teacherComment: `Nhận xét ban đầu ${sA}`,
            quickTags: [`Tag gốc ${sA}`],
            draftVersion: initA.draftVersion,
          }),
          makeRow({
            folderName: "Trần Thị Bình",
            folderPath: "",
            assignedStudentId: sB,
            projectTitle: "SPCK Trần Thị Bình",
            teacherComment: `Nhận xét ban đầu ${sB}`,
            quickTags: [`Tag gốc ${sB}`],
            draftVersion: initB.draftVersion,
          }),
          makeRow({
            folderName: "Le Van C",
            folderPath: dirC,
            assignedStudentId: sC,
            projectTitle: "SPCK Lê Văn Cường",
            teacherComment: `Nhận xét ban đầu ${sC}`,
            quickTags: [`Tag gốc ${sC}`],
            draftVersion: initC.draftVersion,
          }),
        ]);
        p = renderSpck();

        // 3a. Click quick tag on empty-folder Student A -> persists A, leaves B 100% intact!
        const rowABefore = p.rows[0];
        const saveResA = await p.persistRowDraft(rowABefore, {
          quickTags: [`Tag gốc ${sA}`, "Hoàn thành tốt sản phẩm cuối khóa"],
          isDirty: true,
        });
        assert.ok(saveResA && saveResA.ok, "[G2-VM] Lưu tag của HV A phải thành công!");
        p = renderSpck();
        assert.deepEqual(
          p.rows.map((r: any) => r.assignedStudentId),
          [sA, sB, sC],
          "[G2-VM] Sau khi toggle tag cho HV A (folderPath=''), ID các dòng phải giữ nguyên [A, B, C] (KHÔNG thành [A, A, C])!"
        );
        assert.deepEqual(p.rows[0].quickTags, [
          `Tag gốc ${sA}`,
          "Hoàn thành tốt sản phẩm cuối khóa",
        ]);
        assert.deepEqual(
          p.rows[1].quickTags,
          [`Tag gốc ${sB}`],
          "[G2-VM] QuickTags của HV B phải giữ nguyên 100%!"
        );
        assert.equal(
          p.rows[1].teacherComment,
          `Nhận xét ban đầu ${sB}`,
          "[G2-VM] Nhận xét của HV B phải giữ nguyên 100%!"
        );

        // 3b. Conflict auto-save guard on empty-folder Student A MUST also not overwrite Student B!
        p.setRows((prev: any[]) =>
          prev.map((r) =>
            r.assignedStudentId === sA
              ? { ...r, hasVersionConflict: true, conflictServerVersion: 99 }
              : r
          )
        );
        p = renderSpck();
        const autoConflictRes = await p.persistRowDraft(
          p.rows[0],
          { teacherNote: "Sửa local khi conflict" },
          14,
          { isAutoSave: true }
        );
        assert.equal(autoConflictRes, false);
        p = renderSpck();
        assert.deepEqual(
          p.rows.map((r: any) => r.assignedStudentId),
          [sA, sB, sC],
          "[G2-VM] Nhánh khóa auto-save khi xung đột trên HV A không được ghi đè HV B!"
        );
        assert.equal(p.rows[1].teacherNote, "");

        // Clear synthetic conflict flag on A before AI retry test
        p.setRows((prev: any[]) =>
          prev.map((r) =>
            r.assignedStudentId === sA
              ? { ...r, hasVersionConflict: false, conflictServerVersion: null, isDirty: false }
              : r
          )
        );
        p = renderSpck();

        // 3c. AI retry for empty-folder Student A -> selects ONLY [sA], NEVER [sA, sB]!
        networkLog.length = 0;
        await p.handleGenerateAiComments(undefined, {
          targetRowKeys: [getSpckRowIdentityKey(p.rows[0])],
          targetStudentIds: [sA],
          allowOverwriteVerified: false,
          skipConfirm: true,
        });
        const aiCallsA = networkLog.filter((n) => n.path === "/api/spck/generate-ai");
        assert.equal(aiCallsA.length, 1, "[G2-VM] Phải gọi /api/spck/generate-ai đúng 1 lần!");
        assert.deepEqual(
          aiCallsA[0].body.students.map((st: any) => st.studentId),
          [sA],
          "[G2-VM] Thử lại AI cho HV A (folderPath='') CHỈ được gửi [STU_EMPTY_A], tuyệt đối không kéo theo STU_EMPTY_B!"
        );

        // 3d. Adversarial legacy call handleGenerateAiComments([""]) -> 0 API calls!
        networkLog.length = 0;
        await p.handleGenerateAiComments([""], { skipConfirm: true });
        assert.equal(
          networkLog.filter((n) => n.path === "/api/spck/generate-ai").length,
          0,
          "[G2-VM] handleGenerateAiComments(['']) không được gửi bất kỳ yêu cầu AI nào!"
        );

        // 3e. Non-empty folder row student reassignment still matches folder row cleanly
        p = renderSpck();
        const rowCBefore = p.rows.find((r: any) => r.folderPath === dirC);
        const reassignRes = await p.persistRowDraft(rowCBefore, {
          assignedStudentId: sD,
          isConfirmedByTeacher: true,
          isDirty: true,
        });
        assert.ok(reassignRes && reassignRes.ok, "[G2-VM] Gán lại học viên trên dòng có thư mục phải thành công!");
        p = renderSpck();
        assert.deepEqual(
          p.rows.map((r: any) => r.assignedStudentId),
          [sA, sB, sD],
          "[G2-VM] Gán lại HV C -> D trên dòng thư mục vẫn giữ nguyên HV A và HV B!"
        );

        // 3f. [A6-VM] Two distinct students sharing the SAME non-empty folderPath on real page.tsx:
        //  - persistRowDraft on A leaves B 100% intact
        //  - duplicateFolderPaths detects the conflict
        //  - handleGenerateAiComments blocks conflicting rows (0 API calls) while non-conflicting row D still runs!
        //  - handleApproveAndUpload blocks conflicting rows (0 API calls)!
        const sharedDirAB = path.join(tempSpckRoot, "V3923", "Shared_AB");
        fs.mkdirSync(sharedDirAB, { recursive: true });
        fs.writeFileSync(path.join(sharedDirAB, "app.py"), "print('shared')\n", "utf8");
        p.setRows((prev: any[]) =>
          prev.map((r) =>
            r.assignedStudentId === sA || r.assignedStudentId === sB
              ? { ...r, folderPath: sharedDirAB }
              : r
          )
        );
        p = renderSpck();
        assert.equal(
          p.duplicateFolderPaths.size,
          1,
          "[A6-VM] page.tsx duplicateFolderPaths phải phát hiện 1 thư mục bị dùng chung!"
        );
        const sharedRowA = p.rows.find((r: any) => r.assignedStudentId === sA);
        const sharedRowBBefore = p.rows.find((r: any) => r.assignedStudentId === sB);
        const saveSharedA = await p.persistRowDraft(sharedRowA, {
          teacherComment: "Only A VM Comment",
          isDirty: true,
        });
        assert.ok(saveSharedA && saveSharedA.ok);
        p = renderSpck();
        assert.equal(
          p.rows.find((r: any) => r.assignedStudentId === sA).teacherComment,
          "Only A VM Comment"
        );
        assert.equal(
          p.rows.find((r: any) => r.assignedStudentId === sB).teacherComment,
          sharedRowBBefore.teacherComment,
          "[A6-VM] Sửa HV A khi A & B trùng folderPath tuyệt đối không được ghi đè HV B!"
        );

        networkLog.length = 0;
        const blockedAiBatch = await p.handleGenerateAiComments(undefined, {
          skipConfirm: true,
        });
        assert.equal(
          blockedAiBatch?.bannerType,
          "error",
          "[A6-VM] Batch AI phải báo lỗi khi còn dòng trùng thư mục SPCK!"
        );
        assert.equal(
          networkLog.filter((n) => n.path === "/api/spck/generate-ai").length,
          0,
          "[A6-VM] Batch AI trên dòng trùng thư mục phải bị chặn (0 request /api/spck/generate-ai)!"
        );

        // Single-row AI on non-conflicting student sD (own unique dirC) still succeeds cleanly!
        networkLog.length = 0;
        await p.handleGenerateAiComments(undefined, {
          targetStudentIds: [sD],
          allowOverwriteVerified: false,
          skipConfirm: true,
        });
        const aiCallsD = networkLog.filter((n) => n.path === "/api/spck/generate-ai");
        assert.equal(aiCallsD.length, 1);
        assert.deepEqual(
          aiCallsD[0].body.students.map((st: any) => st.studentId),
          [sD],
          "[A6-VM] Học viên không bị trùng thư mục (sD) vẫn chạy AI độc lập bình thường!"
        );

        // Approve & upload on conflicting students sA/sB MUST block with 0 API calls!
        networkLog.length = 0;
        const blockedApprove = await p.handleApproveAndUpload([sA, sB], true, 14);
        assert.equal(
          blockedApprove?.failedItems?.length,
          2,
          "[A6-VM] handleApproveAndUpload phải chặn cả sA và sB đang trùng thư mục!"
        );
        assert.equal(
          networkLog.filter((n) => n.path === "/api/spck/save-draft" || n.path === "/api/spck/approve").length,
          0,
          "[A6-VM] handleApproveAndUpload bị chặn tuyệt đối không được bắn request save-draft/approve!"
        );

        // Restore sA/sB folderPath to "" before G4-E2E test below
        p.setRows((prev: any[]) =>
          prev.map((r) =>
            r.assignedStudentId === sA || r.assignedStudentId === sB
              ? { ...r, folderPath: "" }
              : r
          )
        );
        p = renderSpck();

        console.log("   [PASS] [G2-VM + A6-VM] đạt 100%.");

        // =====================================================================
        // [4/4] [G4-E2E] Real HTTP 409 Conflict Preserved After Portal Poll & Drive Thumb Sync
        // =====================================================================
        console.log("\n[4/4] [G4-E2E] Kiểm tra chống ghi đè im lặng (HTTP 409) sau Portal poll & Drive thumb sync...");

        // Tab A edits STU_EMPTY_B locally (isDirty: true) while still on draftVersion = initB.draftVersion
        p = renderSpck();
        const tabABeforeVersion = p.rows.find((r: any) => r.assignedStudentId === sB).draftVersion;
        p.setRows((prev: any[]) =>
          prev.map((r) =>
            r.assignedStudentId === sB
              ? {
                  ...r,
                  teacherComment: "Nháp cũ Tab A chưa lưu",
                  isDirty: true,
                }
              : r
          )
        );
        p = renderSpck();

        // Tab B saves a newer version of STU_EMPTY_B directly to real /api/spck/save-draft
        const tabBSaveRes = await spckSaveDraftPost(
          localReq("http://127.0.0.1:3000/api/spck/save-draft", {
            classId: cid,
            studentId: sB,
            sessionNumber: 14,
            expectedVersion: tabABeforeVersion,
            localFolderPath: "",
            isConfirmedByTeacher: true,
            projectTitle: "SPCK Trần Thị Bình (Tab B mới)",
            teacherComment: "Nội dung mới Tab B đã lưu",
            teacherNote: "Note Tab B",
            quickTags: ["Tag Tab B"],
            draftSeq: 50,
            clientSessionId: "TAB_B_G4",
          })
        );
        assert.equal(tabBSaveRes.status, 200);
        const tabBSaveJson = await tabBSaveRes.json();
        const serverNewRecB = tabBSaveJson.record;
        const serverNewVerB = tabBSaveJson.sessionDraft.draftVersion;
        assert.equal(serverNewVerB, tabABeforeVersion + 1);

        // Now simulate Student Portal poll AND Drive Thumbnail sync both delivering serverNewRecB to Tab A!
        p.setRows((prev: any[]) =>
          prev.map((r) =>
            r.assignedStudentId === sB
              ? mergePortalRecordIntoUiRow(r, serverNewRecB)
              : r
          )
        );
        p = renderSpck();
        let rowBAfterPortal = p.rows.find((r: any) => r.assignedStudentId === sB);
        assert.equal(
          rowBAfterPortal.draftVersion,
          tabABeforeVersion,
          "[G4-E2E] Sau Portal poll, Tab A PHẢI giữ draftVersion cũ!"
        );
        assert.equal(rowBAfterPortal.isDirty, true);
        assert.equal(rowBAfterPortal.hasVersionConflict, true);
        assert.equal(rowBAfterPortal.conflictServerVersion, serverNewVerB);
        assert.equal(rowBAfterPortal.teacherComment, "Nháp cũ Tab A chưa lưu");

        // Now also run mergeDriveThumbRecords with serverNewRecB on Tab A!
        p.setRows((prev: any[]) =>
          mergeDriveThumbRecords(
            prev,
            new Map([[sB, serverNewRecB]]),
            new Map([
              [sB, { studentId: sB, classId: cid, fullName: "Trần Thị Bình", isActive: 1 }],
            ]),
            14
          )
        );
        p = renderSpck();
        rowBAfterPortal = p.rows.find((r: any) => r.assignedStudentId === sB);
        assert.equal(
          rowBAfterPortal.draftVersion,
          tabABeforeVersion,
          "[G4-E2E] Sau Drive thumb sync, Tab A vẫn PHẢI giữ draftVersion cũ!"
        );
        assert.equal(rowBAfterPortal.isDirty, true);
        assert.equal(rowBAfterPortal.hasVersionConflict, true);
        assert.equal(rowBAfterPortal.conflictServerVersion, serverNewVerB);
        assert.equal(rowBAfterPortal.teacherComment, "Nháp cũ Tab A chưa lưu");

        // Auto-save (onBlur) MUST be blocked (0 network requests!)
        networkLog.length = 0;
        const autoSaveBlocked = await p.persistRowDraft(
          rowBAfterPortal,
          undefined,
          14,
          { isAutoSave: true }
        );
        assert.equal(autoSaveBlocked, false, "[G4-E2E] Auto-save trên dòng xung đột phải bị chặn!");
        assert.equal(
          networkLog.filter((n) => n.path === "/api/spck/save-draft").length,
          0,
          "[G4-E2E] Auto-save bị chặn tuyệt đối không được bắn request /api/spck/save-draft!"
        );

        // Manual save sends old expectedVersion -> HTTP 409 Conflict -> Tab B's comment is 100% preserved!
        const manualSaveOk = await p.persistRowDraft(rowBAfterPortal, undefined, 14);
        assert.equal(
          manualSaveOk,
          false,
          "[G4-E2E] Lưu tay từ Tab A sau Portal/Drive sync phải bị server chặn HTTP 409!"
        );
        const saveCallsB = networkLog.filter((n) => n.path === "/api/spck/save-draft");
        assert.equal(saveCallsB.length, 1);
        assert.equal(saveCallsB[0].status, 409, "[G4-E2E] Server phải trả HTTP 409 Conflict!");
        assert.equal(saveCallsB[0].body.expectedVersion, tabABeforeVersion);
        assert.equal(
          spckSessionRepo.findOne(cid, sB, 14)!.teacherComment,
          "Nội dung mới Tab B đã lưu",
          "[G4-E2E] Nhận xét của Tab B trên SQLite phải được bảo toàn 100%, không bị Tab A ghi đè im lặng!"
        );

        console.log("   [PASS] [G4-E2E] đạt 100%.");
      } finally {
        GoogleGenerativeAI.prototype.getGenerativeModel = origGetModel;
      }
    }

    console.log("\n==================================================================");
    console.log("  ALL v3.9.23 SPCK UI TESTS (G2 & G4) PASSED 100%!");
    console.log("==================================================================");
  } finally {
    try {
      const { closeDb } = await import("../src/lib/db/sqlite");
      closeDb?.();
    } catch {
      // ignore if closeDb not exported
    }
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Windows SQLite WAL handle may linger briefly
    }
  }
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
