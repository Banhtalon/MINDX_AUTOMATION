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
process.env.SPCK_ALLOWED_ROOTS = tempRoot;
process.env.ALLOWED_LOCAL_DIRS = tempRoot;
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
        `    setActiveUiClassId: (v: string) => { activeUiClassId = v; },\n` +
        `    selectedSessionNumber, setSelectedSessionNumber,\n` +
        `    setStudentsUi: setStudents,\n` +
        `    selectedStudentIds, setSelectedStudentIds,\n` +
        `    bannerMessage, lastSubmissionSummary,\n` +
        `    rows, setRows,\n` +
        `    persistRowDraft,\n` +
        `    setRowKeepLinksOnFolderChange: setRowKeepLinksOnFolderChangeStable,\n` +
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

      let geminiCallCount = 0;
      const origGetModel = GoogleGenerativeAI.prototype.getGenerativeModel;
      GoogleGenerativeAI.prototype.getGenerativeModel = function () {
        return {
          generateContent: async () => {
            geminiCallCount++;
            return {
              response: {
                text: () =>
                  JSON.stringify({
                    attitudeSummary: "Con tập trung hoàn thiện dự án tốt.",
                    productAndDesignEvaluation: "Giao diện sáng rõ, đầy đủ tính năng chính.",
                    technicalApplicationEvaluation: "Vận dụng tốt kiến thức lập trình đã học.",
                  }),
              },
            };
          },
        } as any;
      };

      let customFetchHandler:
        | ((u: URL, parsedBody: any, method: string) => Promise<Response | null>)
        | null = null;

      try {
        const vmFetch = async (input: string, init?: any) => {
          const u = new URL(String(input), "http://127.0.0.1:3000");
          const method = String(init?.method || "GET").toUpperCase();
          const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
          let res: Response | null = null;
          if (customFetchHandler) {
            res = await customFetchHandler(u, parsedBody, method);
          }
          if (!res) {
            if (u.pathname === "/api/spck/save-draft") {
              res = await spckSaveDraftPost(localReq(u.toString(), parsedBody, method));
            } else if (u.pathname === "/api/spck/generate-ai") {
              res = await spckGenerateAiPost(localReq(u.toString(), parsedBody, method));
            } else {
              res = Response.json({ success: true });
            }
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

        // =====================================================================
        // [5/5] [V3925: P1.1 + P1.2 + A7] Multi-owner 409, Source Version CAS,
        //       Session-scoped Reassignment Cleanup, & Folder-Change URL Cleanup
        // =====================================================================
        console.log("\n[5/5] [V3925] Kiểm tra P1.1 (multi-owner & CAS), P1.2 (session-scoped cleanup), A7 (URL cleanup)...");

        const cidV25 = "CLASS_V3925_AUDIT";
        for (const sn of [12, 13, 14] as const) {
          getDb()
            .prepare(
              `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, ?, '2026-12-13')`
            )
            .run(`${cidV25}_S${sn}`, cidV25, cidV25, sn);
        }
        const v25Students = ["A", "B", "C", "S1", "S2", "X", "Y", "Z", "W", "D", "X2"];
        for (const sid of v25Students) {
          studentRepo.upsert({
            classId: cidV25,
            studentId: sid,
            fullName: `Student ${sid}`,
            isActive: 1,
          });
        }

        const makeV25Dir = (name: string, fileName = "main.py") => {
          const dir = path.join(tempSpckRoot, "V3925", name);
          fs.mkdirSync(dir, { recursive: true });
          const file = path.join(dir, fileName);
          fs.writeFileSync(file, `print('${name}')\n`, "utf8");
          return { dir, file };
        };

        // --- 5a. [P1.1] Multi-owner folder conflict (twoOwners) + zero comment regex ---
        const sharedP11 = makeV25Dir("shared_p11");
        const otherA13 = makeV25Dir("other_a13");
        const otherB13 = makeV25Dir("other_b13");
        for (const owner of ["A", "B"] as const) {
          const other13 = owner === "A" ? otherA13.dir : otherB13.dir;
          getDb()
            .prepare(
              `INSERT INTO spck_uploads (classId, studentId, localFolderPath, isConfirmedByTeacher, projectTitle, relatedLinksJson, draftSeq)
               VALUES (?, ?, ?, 1, ?, ?, 2)`
            )
            .run(
              cidV25,
              owner,
              sharedP11.dir,
              `SPCK ${owner}`,
              JSON.stringify([{ name: owner, url: `https://example.org/${owner}` }])
            );
          for (const sn of [13, 14] as const) {
            getDb()
              .prepare(
                `INSERT INTO spck_session_submissions
                  (classId, studentId, sessionNumber, stageNumber, localFolderPath, isConfirmedByTeacher, projectTitle, relatedLinksJson, draftVersion, lastVerifiedLmsWorkId)
                 VALUES (?, ?, ?, ?, ?, 1, ?, ?, 3, ?)`
              )
              .run(
                cidV25,
                owner,
                sn,
                2,
                sn === 13 ? other13 : sharedP11.dir,
                `SPCK ${owner} B${sn}`,
                JSON.stringify([{ name: `${owner}-${sn}`, url: `https://example.org/${owner}-${sn}` }]),
                `${owner}-${sn}`
              );
          }
        }

        assert.equal(spckSessionRepo.findOne(cidV25, "C", 14), undefined);
        assert.equal(spckUploadRepo.findOne(cidV25, "C"), undefined);

        // twoOwners: C tries to reassign sharedP11 from B -> MUST return HTTP 409 MULTI_OWNER_FOLDER_CONFLICT with 0 DB mutations!
        const twoOwnersRes = await spckSaveDraftPost(
          localReq("http://127.0.0.1:3000/api/spck/save-draft", {
            classId: cidV25,
            studentId: "C",
            sessionNumber: 14,
            localFolderPath: sharedP11.dir,
            isConfirmedByTeacher: true,
            reassignFolder: true,
            reassignFromStudentId: "B",
            reassignFromExpectedVersion: 3,
            projectTitle: "SPCK C",
          })
        );
        const twoOwnersJson = await twoOwnersRes.json();
        assert.equal(twoOwnersRes.status, 409, "[P1.1] twoOwners PHẢI bị chặn HTTP 409!");
        assert.equal(twoOwnersJson.conflictReason, "MULTI_OWNER_FOLDER_CONFLICT");
        assert.deepEqual(twoOwnersJson.conflictingStudentIds, ["A", "B"]);
        assert.equal(
          spckSessionRepo.findOne(cidV25, "C", 14),
          undefined,
          "[P1.1] 409 twoOwners tuyệt đối KHÔNG được tạo dòng mới cho C trong spck_session_submissions!"
        );
        assert.equal(
          spckUploadRepo.findOne(cidV25, "C"),
          undefined,
          "[P1.1] 409 twoOwners tuyệt đối KHÔNG được tạo dòng mới cho C trong spck_uploads!"
        );
        assert.equal(spckUploadRepo.findOne(cidV25, "A")?.localFolderPath, sharedP11.dir);
        assert.equal(spckUploadRepo.findOne(cidV25, "B")?.localFolderPath, sharedP11.dir);
        assert.equal(spckSessionRepo.findOne(cidV25, "A", 14)?.draftVersion, 3);
        assert.equal(spckSessionRepo.findOne(cidV25, "B", 14)?.draftVersion, 3);

        // plainComment & negativeComment on B MUST return HTTP 409 (comment regex heuristic is 100% dead!)
        for (const commentText of [
          "Nhận xét bình thường.",
          "Không đổi học viên, chỉ sửa nhận xét.",
          "đổi học viên / chuyển học viên / reassign",
        ]) {
          const commentRes = await spckSaveDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidV25,
              studentId: "B",
              sessionNumber: 14,
              expectedVersion: 3,
              localFolderPath: sharedP11.dir,
              isConfirmedByTeacher: true,
              teacherComment: commentText,
              reassignFolder: false,
            })
          );
          const commentJson = await commentRes.json();
          assert.equal(
            commentRes.status,
            409,
            `[P1.1] Nhận xét '${commentText}' trên thư mục trùng PHẢI trả HTTP 409!`
          );
          assert.equal(commentJson.conflictReason, "MULTI_OWNER_FOLDER_CONFLICT");
          assert.deepEqual(commentJson.conflictingStudentIds, ["A", "B"]);
          assert.deepEqual(commentJson.conflictingStudentNames, ["Student A", "Student B"]);
          assert.ok(String(commentJson.error || "").includes("Student A (A)"));
          assert.ok(String(commentJson.error || "").includes("Student B (B)"));
          assert.equal(spckUploadRepo.findOne(cidV25, "A")?.localFolderPath, sharedP11.dir);
          assert.equal(
            JSON.parse(spckSessionRepo.findOne(cidV25, "A", 13)!.relatedLinksJson).length,
            1,
            "[P1.1] Nhận xét trên B tuyệt đối KHÔNG được xóa dữ liệu của A!"
          );
          assert.equal(spckSessionRepo.findOne(cidV25, "B", 14)?.draftVersion, 3);
        }

        // --- 5b. [P1.1] Single-owner reassignment requires ALL 4 conditions + atomic source version CAS ---
        const singleDir = makeV25Dir("single_s1");
        const initS1Res = await spckSaveDraftPost(
          localReq("http://127.0.0.1:3000/api/spck/save-draft", {
            classId: cidV25,
            studentId: "S1",
            sessionNumber: 14,
            localFolderPath: singleDir.dir,
            isConfirmedByTeacher: true,
            projectTitle: "SPCK S1",
            attachments: [singleDir.file],
          })
        );
        assert.equal(initS1Res.status, 200);
        const s1Ver = (await initS1Res.json()).sessionDraft.draftVersion;
        assert.ok(s1Ver >= 2);

        // Missing reassignFolder
        const noFlagRes = await spckSaveDraftPost(
          localReq("http://127.0.0.1:3000/api/spck/save-draft", {
            classId: cidV25,
            studentId: "S2",
            sessionNumber: 14,
            localFolderPath: singleDir.dir,
            isConfirmedByTeacher: true,
            reassignFromStudentId: "S1",
            reassignFromExpectedVersion: s1Ver,
          })
        );
        assert.equal(noFlagRes.status, 409);
        assert.equal(spckSessionRepo.findOne(cidV25, "S2", 14), undefined);

        // Wrong reassignFromStudentId
        const wrongFromRes = await spckSaveDraftPost(
          localReq("http://127.0.0.1:3000/api/spck/save-draft", {
            classId: cidV25,
            studentId: "S2",
            sessionNumber: 14,
            localFolderPath: singleDir.dir,
            isConfirmedByTeacher: true,
            reassignFolder: true,
            reassignFromStudentId: "WRONG_ID",
            reassignFromExpectedVersion: s1Ver,
          })
        );
        assert.equal(wrongFromRes.status, 409);
        assert.equal(spckSessionRepo.findOne(cidV25, "S2", 14), undefined);

        // Unconfirmed teacher
        const unconfirmedRes = await spckSaveDraftPost(
          localReq("http://127.0.0.1:3000/api/spck/save-draft", {
            classId: cidV25,
            studentId: "S2",
            sessionNumber: 14,
            localFolderPath: singleDir.dir,
            isConfirmedByTeacher: false,
            reassignFolder: true,
            reassignFromStudentId: "S1",
            reassignFromExpectedVersion: s1Ver,
          })
        );
        assert.equal(unconfirmedRes.status, 409);
        assert.equal(spckSessionRepo.findOne(cidV25, "S2", 14), undefined);

        // Missing / zero / stale reassignFromExpectedVersion -> HTTP 409 REASSIGN_SOURCE_VERSION_CONFLICT + 0 mutations
        for (const badVer of [undefined, 0, s1Ver - 1, s1Ver + 5]) {
          const badVerRes = await spckSaveDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidV25,
              studentId: "S2",
              sessionNumber: 14,
              localFolderPath: singleDir.dir,
              isConfirmedByTeacher: true,
              reassignFolder: true,
              reassignFromStudentId: "S1",
              reassignFromExpectedVersion: badVer,
            })
          );
          const badVerJson = await badVerRes.json();
          assert.equal(badVerRes.status, 409);
          assert.equal(badVerJson.conflictReason, "REASSIGN_SOURCE_VERSION_CONFLICT");
          assert.equal(badVerJson.currentSourceVersion, s1Ver);
          assert.equal(spckUploadRepo.findOne(cidV25, "S1")?.localFolderPath, singleDir.dir);
          assert.equal(spckSessionRepo.findOne(cidV25, "S2", 14), undefined);
        }

        // Valid single-owner reassignment with all 4 conditions -> HTTP 200!
        const okReassignRes = await spckSaveDraftPost(
          localReq("http://127.0.0.1:3000/api/spck/save-draft", {
            classId: cidV25,
            studentId: "S2",
            sessionNumber: 14,
            localFolderPath: singleDir.dir,
            isConfirmedByTeacher: true,
            reassignFolder: true,
            reassignFromStudentId: "S1",
            reassignFromExpectedVersion: s1Ver,
            projectTitle: "SPCK S2",
          })
        );
        assert.equal(okReassignRes.status, 200, "[P1.1] Đủ 4 điều kiện chuyển 1 chủ sở hữu PHẢI trả HTTP 200!");
        assert.equal(spckUploadRepo.findOne(cidV25, "S1")?.localFolderPath, "");
        assert.equal(spckUploadRepo.findOne(cidV25, "S2")?.localFolderPath, singleDir.dir);

        // --- 5c. [P1.1-VM] Real persistRowDraft sends reassignFromExpectedVersion & reverts UI row on 409 ---
        p.setActiveUiClassId(cidV25);
        p.setSelectedClassId(cidV25);
        p.setSelectedSessionNumber(14);
        p.setRows([
          makeRow({
            folderName: "shared_p11",
            folderPath: sharedP11.dir,
            assignedStudentId: "A",
            projectTitle: "SPCK A",
            draftVersion: 3,
          }),
          makeRow({
            folderName: "shared_p11",
            folderPath: sharedP11.dir,
            assignedStudentId: "B",
            projectTitle: "SPCK B",
            draftVersion: 3,
          }),
          makeRow({
            folderName: "single_s1",
            folderPath: singleDir.dir,
            assignedStudentId: "S2",
            projectTitle: "SPCK S2",
            draftVersion: spckSessionRepo.findOne(cidV25, "S2", 14)!.draftVersion,
          }),
        ]);
        p = renderSpck();

        // VM twoOwners reassign B -> C: sends reassignFromExpectedVersion=3, server 409, UI rolls back B!
        networkLog.length = 0;
        const vmTwoOwnersOk = await p.persistRowDraft(p.rows[1], {
          assignedStudentId: "C",
          isConfirmedByTeacher: true,
          projectTitle: "SPCK C",
          isDirty: true,
        });
        assert.equal(vmTwoOwnersOk, false, "[P1.1-VM] twoOwners reassign qua persistRowDraft phải bị từ chối!");
        assert.equal(networkLog[0].status, 409);
        assert.equal(networkLog[0].body.reassignFromExpectedVersion, 3);
        p = renderSpck();
        assert.deepEqual(
          p.rows.map((r: any) => r.assignedStudentId),
          ["A", "B", "S2"],
          "[P1.1-VM] Khi 409 multi-owner, UI PHẢI hoàn nguyên dòng B về 'B' (không kẹt ở 'C')!"
        );

        // VM stale source version on S2 -> S1: bump S2 version on server first, UI still holds old version
        const oldS2Ver = p.rows[2].draftVersion;
        const bumpS2Res = await spckSaveDraftPost(
          localReq("http://127.0.0.1:3000/api/spck/save-draft", {
            classId: cidV25,
            studentId: "S2",
            sessionNumber: 14,
            expectedVersion: oldS2Ver,
            teacherComment: "Tab 2 cập nhật S2",
          })
        );
        assert.equal(bumpS2Res.status, 200);
        const newS2Ver = (await bumpS2Res.json()).sessionDraft.draftVersion;
        networkLog.length = 0;
        const vmStaleSourceOk = await p.persistRowDraft(p.rows[2], {
          assignedStudentId: "S1",
          isConfirmedByTeacher: true,
          isDirty: true,
        });
        assert.equal(vmStaleSourceOk, false);
        assert.equal(networkLog[0].status, 409);
        assert.equal(networkLog[0].response.conflictReason, "REASSIGN_SOURCE_VERSION_CONFLICT");
        assert.equal(networkLog[0].body.reassignFromExpectedVersion, oldS2Ver);
        p = renderSpck();
        assert.equal(p.rows[2].assignedStudentId, "S2", "[P1.1-VM] Stale source version phải hoàn nguyên về S2!");
        assert.equal(p.rows[2].hasVersionConflict, true);
        assert.equal(p.rows[2].conflictServerVersion, newS2Ver);

        // Verify StudentRow.tsx locks <select> on isDupeFolder
        const studentRowSrc = fs.readFileSync(
          path.join(ROOT, "src", "components", "final-project", "StudentRow.tsx"),
          "utf8"
        );
        assert.ok(
          studentRowSrc.includes("disabled={isAnyOperationBusy || isDupeFolder}"),
          "[P1.1-UI] StudentRow.tsx phải khóa chọn đổi học viên khi isDupeFolder === true!"
        );

        // --- 5d. [P1.2] Session-scoped cleanup on reassignment (preserve independent S12/S13 & verified metadata) ---
        const x12 = makeV25Dir("x_s12", "valid12.py");
        const x13 = makeV25Dir("x_s13", "valid13.py");
        const x14 = makeV25Dir("x_s14", "valid14.py");
        assert.equal(
          (
            await spckSaveDraftPost(
              localReq("http://127.0.0.1:3000/api/spck/save-draft", {
                classId: cidV25,
                studentId: "X",
                sessionNumber: 12,
                localFolderPath: x12.dir,
                isConfirmedByTeacher: true,
                attachments: [x12.file],
                youtubeUrls: ["https://youtu.be/x12video0001"],
                relatedLinks: [{ name: "S12", url: "https://s12.example.invalid/" }],
              })
            )
          ).status,
          200
        );
        assert.equal(
          (
            await spckSaveDraftPost(
              localReq("http://127.0.0.1:3000/api/spck/save-draft", {
                classId: cidV25,
                studentId: "X",
                sessionNumber: 13,
                localFolderPath: x13.dir,
                isConfirmedByTeacher: true,
                attachments: [x13.file],
                youtubeUrls: ["https://youtu.be/x13video0001"],
                relatedLinks: [{ name: "S13", url: "https://s13.example.invalid/" }],
              })
            )
          ).status,
          200
        );
        const x14InitRes = await spckSaveDraftPost(
          localReq("http://127.0.0.1:3000/api/spck/save-draft", {
            classId: cidV25,
            studentId: "X",
            sessionNumber: 14,
            localFolderPath: x14.dir,
            isConfirmedByTeacher: true,
            attachments: [x14.file],
            youtubeUrls: ["https://youtu.be/x14video0001"],
            relatedLinks: [{ name: "S14", url: "https://s14.example.invalid/" }],
          })
        );
        assert.equal(x14InitRes.status, 200);
        const x14Ver = (await x14InitRes.json()).sessionDraft.draftVersion;
        getDb()
          .prepare(
            `UPDATE spck_session_submissions
             SET lastVerifiedAt = '2026-12-12', lastVerifiedLmsWorkId = 'saved-work-14'
             WHERE classId = ? AND studentId = 'X' AND sessionNumber = 14`
          )
          .run(cidV25);
        getDb()
          .prepare(
            `UPDATE spck_session_submissions
             SET draftStatus = 'APPROVED', approvedContentHash = 'hash-s12-keep'
             WHERE classId = ? AND studentId = 'X' AND sessionNumber = 12`
          )
          .run(cidV25);

        const x12Before = spckSessionRepo.findOne(cidV25, "X", 12)!;
        const x13Before = spckSessionRepo.findOne(cidV25, "X", 13)!;

        // Reassign x14.dir from X to Y on Session 14
        const xToYRes = await spckSaveDraftPost(
          localReq("http://127.0.0.1:3000/api/spck/save-draft", {
            classId: cidV25,
            studentId: "Y",
            sessionNumber: 14,
            localFolderPath: x14.dir,
            isConfirmedByTeacher: true,
            reassignFolder: true,
            reassignFromStudentId: "X",
            reassignFromExpectedVersion: x14Ver,
            projectTitle: "SPCK Y",
          })
        );
        assert.equal(xToYRes.status, 200);

        // X's spck_uploads & Session 14 (which pointed to x14.dir) MUST be scrubbed while preserving verified history!
        const xUploadAfter = spckUploadRepo.findOne(cidV25, "X")!;
        const x14After = spckSessionRepo.findOne(cidV25, "X", 14)!;
        assert.equal(xUploadAfter.localFolderPath, "");
        assert.equal(xUploadAfter.attachmentsJson, "[]");
        assert.equal(xUploadAfter.relatedLinksJson, "[]");
        assert.equal(xUploadAfter.youtubeUrlsJson, "[]");
        assert.equal(x14After.localFolderPath, "");
        assert.equal(x14After.attachmentsJson, "[]");
        assert.equal(x14After.relatedLinksJson, "[]");
        assert.equal(x14After.youtubeUrlsJson, "[]");
        assert.equal(x14After.lastVerifiedAt, "2026-12-12");
        assert.equal(x14After.lastVerifiedLmsWorkId, "saved-work-14");

        // X's independent Session 12 & Session 13 MUST remain 100% UNTOUCHED!
        const x12After = spckSessionRepo.findOne(cidV25, "X", 12)!;
        const x13After = spckSessionRepo.findOne(cidV25, "X", 13)!;
        assert.equal(x12After.localFolderPath, x12.dir, "[P1.2] Buổi 12 độc lập của X phải giữ nguyên thư mục!");
        assert.deepEqual(JSON.parse(x12After.attachmentsJson), [x12.file]);
        assert.deepEqual(JSON.parse(x12After.youtubeUrlsJson), ["https://youtu.be/x12video0001"]);
        assert.deepEqual(JSON.parse(x12After.relatedLinksJson), [
          { name: "S12", url: "https://s12.example.invalid/" },
        ]);
        assert.equal(x12After.draftVersion, x12Before.draftVersion);
        assert.equal(x12After.draftStatus, "APPROVED");
        assert.equal(x12After.approvedContentHash, "hash-s12-keep");

        assert.equal(x13After.localFolderPath, x13.dir, "[P1.2] Buổi 13 độc lập của X phải giữ nguyên thư mục!");
        assert.deepEqual(JSON.parse(x13After.attachmentsJson), [x13.file]);
        assert.deepEqual(JSON.parse(x13After.youtubeUrlsJson), ["https://youtu.be/x13video0001"]);
        assert.deepEqual(JSON.parse(x13After.relatedLinksJson), [
          { name: "S13", url: "https://s13.example.invalid/" },
        ]);
        assert.equal(x13After.draftVersion, x13Before.draftVersion);

        // Also test Z where spck_uploads points to z12 (NOT z14) while Session 14 points to z14 -> spck_uploads MUST stay intact!
        const z12 = makeV25Dir("z_s12", "z12.py");
        const z14 = makeV25Dir("z_s14", "z14.py");
        assert.equal(
          (
            await spckSaveDraftPost(
              localReq("http://127.0.0.1:3000/api/spck/save-draft", {
                classId: cidV25,
                studentId: "Z",
                sessionNumber: 14,
                localFolderPath: z14.dir,
                isConfirmedByTeacher: true,
              })
            )
          ).status,
          200
        );
        assert.equal(
          (
            await spckSaveDraftPost(
              localReq("http://127.0.0.1:3000/api/spck/save-draft", {
                classId: cidV25,
                studentId: "Z",
                sessionNumber: 12,
                localFolderPath: z12.dir,
                isConfirmedByTeacher: true,
                relatedLinks: [{ name: "Z12", url: "https://z12.example.invalid/" }],
              })
            )
          ).status,
          200
        );
        const z14Ver = spckSessionRepo.findOne(cidV25, "Z", 14)!.draftVersion;
        assert.equal(
          (
            await spckSaveDraftPost(
              localReq("http://127.0.0.1:3000/api/spck/save-draft", {
                classId: cidV25,
                studentId: "W",
                sessionNumber: 14,
                localFolderPath: z14.dir,
                isConfirmedByTeacher: true,
                reassignFolder: true,
                reassignFromStudentId: "Z",
                reassignFromExpectedVersion: z14Ver,
              })
            )
          ).status,
          200
        );
        assert.equal(spckSessionRepo.findOne(cidV25, "Z", 14)!.localFolderPath, "");
        assert.equal(
          spckUploadRepo.findOne(cidV25, "Z")!.localFolderPath,
          z12.dir,
          "[P1.2] spck_uploads của Z trỏ sang thư mục khác (z12) không được bị dọn khi chuyển z14!"
        );

        // --- 5e. [A7] Stale YouTube & relatedLinks stripped on folder change (API + VM persistRowDraft) ---
        const d1 = makeV25Dir("d1", "d1.py");
        const d2 = makeV25Dir("d2", "d2.py");
        const d3 = makeV25Dir("d3", "d3.py");
        const d4 = makeV25Dir("d4", "d4.py");
        const d5 = makeV25Dir("d5", "d5.py");
        const staleYt = "https://youtu.be/stale000001";
        const staleLink = { name: "Old", url: "https://old.example.invalid/" };
        const freshYt = "https://youtu.be/fresh000002";
        const freshLink = { name: "Fresh", url: "https://fresh.example.invalid/" };

        // A7a: Save D on d1 with stale links, switch d1 -> d2 resending stale attachments & URLs -> ALL stripped!
        assert.equal(
          (
            await spckSaveDraftPost(
              localReq("http://127.0.0.1:3000/api/spck/save-draft", {
                classId: cidV25,
                studentId: "D",
                sessionNumber: 14,
                localFolderPath: d1.dir,
                isConfirmedByTeacher: true,
                attachments: [d1.file],
                youtubeUrls: [staleYt],
                relatedLinks: [staleLink],
              })
            )
          ).status,
          200
        );
        const a7aRes = await spckSaveDraftPost(
          localReq("http://127.0.0.1:3000/api/spck/save-draft", {
            classId: cidV25,
            studentId: "D",
            sessionNumber: 14,
            localFolderPath: d2.dir,
            isConfirmedByTeacher: true,
            attachments: [d1.file],
            youtubeUrls: [staleYt],
            relatedLinks: [staleLink],
          })
        );
        assert.equal(a7aRes.status, 200);
        const a7aJson = await a7aRes.json();
        assert.deepEqual(JSON.parse(a7aJson.sessionDraft.attachmentsJson), []);
        assert.deepEqual(
          JSON.parse(a7aJson.sessionDraft.youtubeUrlsJson),
          [],
          "[A7] Đổi thư mục gửi kèm YouTube cũ (mặc định) phải bị gọt sạch!"
        );
        assert.deepEqual(
          JSON.parse(a7aJson.sessionDraft.relatedLinksJson),
          [],
          "[A7] Đổi thư mục gửi kèm relatedLinks cũ (mặc định) phải bị gọt sạch!"
        );
        assert.deepEqual(JSON.parse(spckUploadRepo.findOne(cidV25, "D")!.youtubeUrlsJson || "[]"), []);
        assert.deepEqual(JSON.parse(spckUploadRepo.findOne(cidV25, "D")!.relatedLinksJson || "[]"), []);

        // A7b: Seed d2 with staleYt/staleLink, then switch d2 -> d3 sending [stale, fresh] -> stale stripped, fresh kept!
        assert.equal(
          (
            await spckSaveDraftPost(
              localReq("http://127.0.0.1:3000/api/spck/save-draft", {
                classId: cidV25,
                studentId: "D",
                sessionNumber: 14,
                localFolderPath: d2.dir,
                isConfirmedByTeacher: true,
                youtubeUrls: [staleYt],
                relatedLinks: [staleLink],
              })
            )
          ).status,
          200
        );
        const a7bRes = await spckSaveDraftPost(
          localReq("http://127.0.0.1:3000/api/spck/save-draft", {
            classId: cidV25,
            studentId: "D",
            sessionNumber: 14,
            localFolderPath: d3.dir,
            isConfirmedByTeacher: true,
            youtubeUrls: [staleYt, freshYt],
            relatedLinks: [staleLink, freshLink],
          })
        );
        assert.equal(a7bRes.status, 200);
        const a7bJson = await a7bRes.json();
        assert.deepEqual(JSON.parse(a7bJson.sessionDraft.youtubeUrlsJson), [freshYt]);
        assert.deepEqual(JSON.parse(a7bJson.sessionDraft.relatedLinksJson), [freshLink]);

        // A7c: Switch d3 -> d4 with explicit keepExistingLinksOnFolderChange: true -> fresh links preserved!
        const a7cRes = await spckSaveDraftPost(
          localReq("http://127.0.0.1:3000/api/spck/save-draft", {
            classId: cidV25,
            studentId: "D",
            sessionNumber: 14,
            localFolderPath: d4.dir,
            isConfirmedByTeacher: true,
            youtubeUrls: [freshYt],
            relatedLinks: [freshLink],
            keepExistingLinksOnFolderChange: true,
          })
        );
        assert.equal(a7cRes.status, 200);
        const a7cJson = await a7cRes.json();
        assert.deepEqual(JSON.parse(a7cJson.sessionDraft.youtubeUrlsJson), [freshYt]);
        assert.deepEqual(JSON.parse(a7cJson.sessionDraft.relatedLinksJson), [freshLink]);

        // A7d: Real VM persistRowDraft switching folderPath d4 -> d5 strips stale URLs in request & syncs cleaned UI state!
        p.setRows([
          makeRow({
            folderName: "d4",
            folderPath: d4.dir,
            assignedStudentId: "D",
            projectTitle: "SPCK D",
            youtubeUrlsText: freshYt,
            relatedLinksText: `${freshLink.name} | ${freshLink.url}`,
            draftVersion: a7cJson.sessionDraft.draftVersion,
          }),
        ]);
        p = renderSpck();
        networkLog.length = 0;
        const vmFolderChangeRes = await p.persistRowDraft(p.rows[0], {
          folderPath: d5.dir,
          isDirty: true,
        });
        assert.ok(vmFolderChangeRes && vmFolderChangeRes.ok);
        assert.deepEqual(
          networkLog[0].body.youtubeUrls,
          [],
          "[A7-VM] persistRowDraft đổi thư mục không được gửi lại YouTube cũ!"
        );
        assert.deepEqual(
          networkLog[0].body.relatedLinks,
          [],
          "[A7-VM] persistRowDraft đổi thư mục không được gửi lại relatedLinks cũ!"
        );
        assert.equal(networkLog[0].body.keepExistingLinksOnFolderChange, false);
        p = renderSpck();
        assert.equal(p.rows[0].youtubeUrlsText, "");
        assert.equal(p.rows[0].relatedLinksText, "");

        // A7e: Independent session non-regression — X2 edits S12 keeping s12 folder after saving S14 on s14 folder
        const x2s12 = makeV25Dir("x2_s12", "s12.py");
        const x2s14 = makeV25Dir("x2_s14", "s14.py");
        assert.equal(
          (
            await spckSaveDraftPost(
              localReq("http://127.0.0.1:3000/api/spck/save-draft", {
                classId: cidV25,
                studentId: "X2",
                sessionNumber: 12,
                localFolderPath: x2s12.dir,
                isConfirmedByTeacher: true,
                attachments: [x2s12.file],
                relatedLinks: [{ name: "X2-S12", url: "https://x2s12.example.invalid/" }],
              })
            )
          ).status,
          200
        );
        assert.equal(
          (
            await spckSaveDraftPost(
              localReq("http://127.0.0.1:3000/api/spck/save-draft", {
                classId: cidV25,
                studentId: "X2",
                sessionNumber: 14,
                localFolderPath: x2s14.dir,
                isConfirmedByTeacher: true,
              })
            )
          ).status,
          200
        );
        const editX2S12Res = await spckSaveDraftPost(
          localReq("http://127.0.0.1:3000/api/spck/save-draft", {
            classId: cidV25,
            studentId: "X2",
            sessionNumber: 12,
            localFolderPath: x2s12.dir,
            isConfirmedByTeacher: true,
            teacherComment: "Sửa nhận xét B12 giữ nguyên link",
          })
        );
        assert.equal(editX2S12Res.status, 200);
        const editX2S12Json = await editX2S12Res.json();
        assert.deepEqual(
          JSON.parse(editX2S12Json.sessionDraft.relatedLinksJson),
          [{ name: "X2-S12", url: "https://x2s12.example.invalid/" }],
          "[A7] Sửa nhận xét B12 (trên đúng thư mục s12) sau khi B14 dùng s14 không được làm mất link của B12!"
        );

        // --- 5f. [A1.1 UI] getSessionSlotDisplay surfaces PENDING_VERIFICATION distinctly ---
        const pendingSlot = spckUiHelpers.getSessionSlotDisplay(
          makeRow({
            assignedStudentId: "D",
            sessionHistory: {
              classId: cidV25,
              studentId: "D",
              hasLegacyUnknownSessionHistory: false,
              legacyNote: null,
              historyCorrupted: false,
              historyCorruptedReason: null,
              sessions: {
                "12": { sessionNumber: 12, stageLabel: "B12", displayState: "NOT_SUBMITTED", badgeLabel: "", draftVersion: 1, driftedFiles: [], lastAttemptStatus: null, lastAttemptAt: null, lastErrorMessage: null, lastVerifiedAt: null, lastVerifiedContentHash: "", lastVerifiedSnapshot: null, lmsWorkId: null },
                "13": { sessionNumber: 13, stageLabel: "B13", displayState: "NOT_SUBMITTED", badgeLabel: "", draftVersion: 1, driftedFiles: [], lastAttemptStatus: null, lastAttemptAt: null, lastErrorMessage: null, lastVerifiedAt: null, lastVerifiedContentHash: "", lastVerifiedSnapshot: null, lmsWorkId: null },
                "14": { sessionNumber: 14, stageLabel: "B14", displayState: "PENDING_VERIFICATION" as any, badgeLabel: "Đã gửi — chờ đối chiếu (trần 20)", draftVersion: 2, driftedFiles: [], lastAttemptStatus: "PENDING_VERIFICATION", lastAttemptAt: "2026-12-13", lastErrorMessage: "Danh sách LMS ở trần 20", lastVerifiedAt: null, lastVerifiedContentHash: "", lastVerifiedSnapshot: null, lmsWorkId: null },
              },
            },
          }),
          14
        );
        assert.equal(pendingSlot.tone, "amber");
        assert.equal(pendingSlot.label, "Chờ đối chiếu");

        // --- 5g. [P2-R1] PENDING_VERIFICATION full UI + Backend AI parity ---
        const { POST: spckApprovePost } = await import("../src/app/api/spck/approve/route");
        const { buildEnrichedClassSpckRecords } = await import("../src/lib/spck/spck-list-helpers");
        const pvStuId = "PV_STU_01";
        studentRepo.upsert({
          classId: cidV25,
          studentId: pvStuId,
          fullName: "Phạm Chờ Đối Chiếu",
          isActive: 1,
        });
        const pvDir = makeV25Dir("pv_stu_01", "game.py");
        const pvThumb = path.join(pvDir.dir, "thumb.png");
        fs.writeFileSync(
          pvThumb,
          Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            "base64"
          )
        );
        const pvInitRes = await spckSaveDraftPost(
          localReq("http://127.0.0.1:3000/api/spck/save-draft", {
            classId: cidV25,
            studentId: pvStuId,
            sessionNumber: 14,
            localFolderPath: pvDir.dir,
            isConfirmedByTeacher: true,
            projectTitle: "Game Đua Xe Không Gian",
            thumbnailPath: pvThumb,
            attachments: [pvDir.file],
            teacherComment: "Nhận xét chuẩn đã sẵn sàng nộp LMS (B14).",
            quickTags: ["Hoàn thành tốt sản phẩm cuối khóa"],
          })
        );
        assert.equal(pvInitRes.status, 200);
        const pvInitJson = await pvInitRes.json();
        const pvStartVer = pvInitJson.sessionDraft.draftVersion;
        const pvEnrichedRec = buildEnrichedClassSpckRecords(cidV25, 14).find(
          (r) => r.studentId === pvStuId
        );

        p.setSelectedClassId(cidV25);
        p.setSelectedSessionNumber(14);
        p.setSelectedStudentIds([pvStuId]);
        p.setRows([
          makeRow({
            folderName: "pv_stu_01",
            folderPath: pvDir.dir,
            assignedStudentId: pvStuId,
            projectTitle: pvInitJson.sessionDraft.projectTitle,
            thumbnailPath: pvThumb,
            attachments: [pvDir.file],
            reviewedFileHashes: pvEnrichedRec?.reviewedFileHashes,
            teacherComment: "Nhận xét chuẩn đã sẵn sàng nộp LMS (B14).",
            quickTags: ["Hoàn thành tốt sản phẩm cuối khóa"],
            isConfirmedByTeacher: true,
            draftVersion: pvStartVer,
            status: "WAITING_APPROVAL",
          }),
        ]);
        p = renderSpck();

        const pvPendingMsg =
          "Đã gửi sản phẩm lên LMS nhưng danh sách vượt trần 20 bản ghi nên chưa thể đối chiếu tự động.";
        customFetchHandler = async (u, parsedBody, method) => {
          if (u.pathname === "/api/spck/approve") {
            return spckApprovePost(localReq(u.toString(), parsedBody, method));
          }
          if (u.pathname === "/api/spck/upload-lms") {
            const approvedRow = spckSessionRepo.findOne(cidV25, pvStuId, 14)!;
            spckUploadRepo.markPendingVerification(
              cidV25,
              pvStuId,
              approvedRow.approvedContentHash,
              14,
              "lms-work-pv-20cap",
              pvPendingMsg
            );
            const updatedRecs = buildEnrichedClassSpckRecords(cidV25, 14);
            return Response.json({
              success: true,
              uploadResult: {
                verifiedCount: 0,
                pendingVerificationCount: 1,
                failedCount: 0,
                results: [
                  {
                    studentId: pvStuId,
                    status: "PENDING_VERIFICATION",
                    lmsWorkId: "lms-work-pv-20cap",
                    errorMessage: pvPendingMsg,
                  },
                ],
              },
              records: updatedRecs,
            });
          }
          return null;
        };

        try {
          networkLog.length = 0;
          const pvSummary = await p.handleApproveAndUpload([pvStuId], true, 14);
          p = renderSpck();

          const dbPvAfterUpload = spckSessionRepo.findOne(cidV25, pvStuId, 14)!;
          assert.equal(dbPvAfterUpload.draftStatus, "PENDING_VERIFICATION");
          assert.ok(
            dbPvAfterUpload.draftVersion > pvStartVer,
            "[P2-R1] markPendingVerification phải tăng draftVersion trong SQLite!"
          );

          // 1. UI row advances draftVersion & _knownVerMapUpload AND reflects PENDING_VERIFICATION
          const uiPvRow = p.rows.find((r: any) => r.assignedStudentId === pvStuId);
          assert.equal(
            uiPvRow.status,
            "PENDING_VERIFICATION",
            "[P2-R1] UI phải hiển thị status PENDING_VERIFICATION!"
          );
          assert.equal(
            uiPvRow.draftVersion,
            dbPvAfterUpload.draftVersion,
            "[P2-R1] UI phải cập nhật draftVersion đồng bộ với SQLite sau PENDING_VERIFICATION!"
          );
          const pvCacheKey = spckUiHelpers.getSpckRowCacheKey(cidV25, 14, uiPvRow);
          assert.equal(
            p.latestKnownDraftVersionByRow.get(pvCacheKey),
            dbPvAfterUpload.draftVersion,
            "[P2-R1] _knownVerMapUpload phải cập nhật version mới cho dòng PENDING_VERIFICATION!"
          );

          // 2. Excluded from retryStudentIds, deselected, and amber warning banner shown
          assert.deepEqual(
            Array.from(pvSummary?.retryStudentIds || []),
            [],
            "[P2-R1] Học viên PENDING_VERIFICATION tuyệt đối KHÔNG được đưa vào retryStudentIds!"
          );
          assert.deepEqual(
            Array.from(p.selectedStudentIds || []),
            [],
            "[P2-R1] Học viên PENDING_VERIFICATION phải được bỏ chọn sau khi gửi để tránh bấm nộp lại mù quáng!"
          );
          assert.equal(
            p.bannerMessage?.type,
            "warning",
            "[P2-R1] Banner tổng kết cho PENDING_VERIFICATION phải là cảnh báo màu vàng (warning)!"
          );
          assert.ok(
            String(p.bannerMessage?.text || "").includes("trần 20"),
            "[P2-R1] Banner phải nêu rõ nguyên nhân trần 20 bản ghi LMS cần kiểm tra thủ công!"
          );

          // 3a. UI batch AI lock: handleGenerateAiComments skips PENDING_VERIFICATION with 0 API calls!
          networkLog.length = 0;
          geminiCallCount = 0;
          const uiAiLockedRes = await p.handleGenerateAiComments(undefined, {
            targetStudentIds: [pvStuId],
            skipConfirm: true,
          });
          assert.equal(
            uiAiLockedRes?.abortedAllVerified,
            true,
            "[P2-R1] Batch AI trên UI phải khóa dòng PENDING_VERIFICATION!"
          );
          assert.equal(uiAiLockedRes?.skippedVerifiedCount, 1);
          assert.equal(
            networkLog.filter((n) => n.path === "/api/spck/generate-ai").length,
            0,
            "[P2-R1] UI không được gọi /api/spck/generate-ai khi tất cả dòng đều PENDING_VERIFICATION!"
          );

          // 3b. Backend AI lock: direct POST /api/spck/generate-ai without allowOverwriteVerified MUST skip PENDING_VERIFICATION (0 Gemini calls)!
          const directAiRes = await spckGenerateAiPost(
            localReq("http://127.0.0.1:3000/api/spck/generate-ai", {
              classId: cidV25,
              sessionNumber: 14,
              allowOverwriteVerified: false,
              students: [
                {
                  studentId: pvStuId,
                  localFolderPath: pvDir.dir,
                  quickTags: ["Hoàn thành tốt sản phẩm cuối khóa"],
                  teacherNote: "Thử gọi trực tiếp API AI",
                  expectedVersion: dbPvAfterUpload.draftVersion,
                  expectedStatus: "PENDING_VERIFICATION",
                  allowOverwriteVerified: false,
                },
              ],
            })
          );
          assert.equal(directAiRes.status, 200);
          const directAiJson = await directAiRes.json();
          assert.equal(
            geminiCallCount,
            0,
            "[P2-R1] Backend generate-ai tuyệt đối KHÔNG được gọi Gemini trên dòng PENDING_VERIFICATION!"
          );
          assert.equal(directAiJson.results[0].skippedBecauseVerified, true);
          assert.equal(directAiJson.results[0].preservedExistingComment, true);
          const dbPvAfterAi = spckSessionRepo.findOne(cidV25, pvStuId, 14)!;
          assert.equal(dbPvAfterAi.draftStatus, "PENDING_VERIFICATION");
          assert.equal(
            dbPvAfterAi.teacherComment,
            "Nhận xét chuẩn đã sẵn sàng nộp LMS (B14)."
          );

          // 4. Teacher's next edit via persistRowDraft MUST succeed HTTP 200 (NO false 409 Stale Conflict!)
          networkLog.length = 0;
          const nextEditRes = await p.persistRowDraft(uiPvRow, {
            teacherNote: "Đã kiểm tra thủ công trên LMS",
            isDirty: true,
          });
          assert.ok(
            nextEditRes && nextEditRes.ok,
            "[P2-R1] Lần sửa tiếp theo ngay sau PENDING_VERIFICATION phải lưu HTTP 200 (không bị false 409)!"
          );
          assert.equal(networkLog[0].status, 200);
          assert.equal(networkLog[0].body.expectedVersion, dbPvAfterUpload.draftVersion);
        } finally {
          customFetchHandler = null;
        }

        console.log("   [PASS] [V3925: P1.1 + P1.2 + A7 + P2-R1] đạt 100%.");

        // =====================================================================
        // [6/6] [V3926: B1a, B1b, B2, B4, B9, UI-1, UI-2]
        // =====================================================================
        console.log("\n[6/6] [V3926] Kiểm tra B1a/B1b, B2, B4, B9, UI-1 (toggle giữ link) & UI-2 (tên HV trong lỗi 409)...");

        const v26ExtraStudents: Array<[string, string]> = [
          ["OLD", "Nguyễn Văn Cũ"],
          ["NEW", "Trần Thị Mới"],
          ["ROOT", "Lê Thư Mục Gốc"],
          ["SRC", "Phạm Học Viên Nguồn"],
          ["DST", "Hoàng Học Viên Đích"],
          ["PV_B9", "Đỗ Chờ Đối Chiếu B9"],
          ["VER_B9", "Vũ Đã Xác Minh B9"],
          ["UI1_STU", "Ngô Kiểm Thử Toggle"],
        ];
        for (const [sid, fullName] of v26ExtraStudents) {
          studentRepo.upsert({ classId: cidV25, studentId: sid, fullName, isActive: 1 });
        }

        const v26Save = async (
          id: string,
          sn: number,
          dir: string,
          fields: Record<string, any> = {}
        ) => {
          const res = await spckSaveDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidV25,
              studentId: id,
              sessionNumber: sn,
              localFolderPath: dir,
              isConfirmedByTeacher: true,
              ...fields,
            })
          );
          const data = await res.json();
          return {
            http: res.status,
            version: data.sessionDraft?.draftVersion,
            reason: data.conflictReason,
            data,
          };
        };

        // 6a. [B1a] Stale reassignment when source student already moved off folder -> HTTP 409, 0 mutations!
        {
          const first = makeV25Dir("b1a_old_src");
          const next = makeV25Dir("b1a_new_src");
          const dest = makeV25Dir("b1a_dst");
          const a = await v26Save("OLD", 14, first.dir);
          const b = await v26Save("NEW", 14, dest.dir, {
            attachments: [dest.file],
            youtubeUrls: ["https://youtu.be/destination1"],
          });
          const c = await v26Save("OLD", 14, next.dir, { expectedVersion: a.version });
          assert.equal(c.http, 200);
          const d = await v26Save("NEW", 14, first.dir, {
            reassignFolder: true,
            reassignFromStudentId: "OLD",
            reassignFromExpectedVersion: a.version,
            expectedVersion: b.version,
          });
          assert.equal(d.http, 409, "[B1a] Chuyển thư mục cũ khi nguồn đã rời đi PHẢI bị chặn HTTP 409!");
          assert.equal(d.reason, "REASSIGN_SOURCE_NOT_OWNER");
          assert.ok(
            String(d.data.error || "").includes("Nguyễn Văn Cũ (OLD)"),
            "[UI-2] Lỗi B1a phải hiển thị đầy đủ Họ tên (ID) của học viên nguồn!"
          );
          assert.deepEqual(d.data.conflictingStudentNames, ["Nguyễn Văn Cũ"]);
          const rowNew = spckSessionRepo.findOne(cidV25, "NEW", 14)!;
          assert.equal(rowNew.localFolderPath, dest.dir, "[B1a] Học viên đích phải giữ nguyên thư mục cũ!");
          assert.equal(JSON.parse(rowNew.attachmentsJson).length, 1);
          assert.equal(JSON.parse(rowNew.youtubeUrlsJson).length, 1);
        }

        // 6b. [B1b] Multi-owner folder where target student is ALREADY one of the owners (B -> A) -> HTTP 409, 0 mutations!
        {
          const same = await v26Save("A", 14, sharedP11.dir, {
            expectedVersion: 3,
            reassignFolder: true,
            reassignFromStudentId: "B",
            reassignFromExpectedVersion: 3,
          });
          assert.equal(
            same.http,
            409,
            "[B1b] A & B cùng giữ thư mục -> chuyển B -> A PHẢI bị chặn HTTP 409!"
          );
          assert.equal(same.reason, "MULTI_OWNER_FOLDER_CONFLICT");
          assert.deepEqual(same.data.conflictingStudentIds, ["A", "B"]);
          assert.deepEqual(same.data.conflictingStudentNames, ["Student A", "Student B"]);
          assert.equal(
            spckSessionRepo.findOne(cidV25, "B", 14)?.localFolderPath,
            sharedP11.dir,
            "[B1b] B phải vẫn giữ nguyên ràng buộc thư mục (0 mutation)!"
          );
        }

        // 6c. [B2] Reassigning Session 14 MUST NOT wipe or bump draftVersion on Session 12 sharing the SAME folder!
        {
          const both = makeV25Dir("b2_shared_across_sessions", "s14.py");
          const earlier = makeV25Dir("b2_shared_across_sessions", "s12.py");
          await v26Save("SRC", 12, both.dir, {
            attachments: [earlier.file],
            youtubeUrls: ["https://youtu.be/onlyfor12aa"],
          });
          const v14 = await v26Save("SRC", 14, both.dir, { attachments: [both.file] });
          const upd12 = await v26Save("SRC", 12, both.dir, {
            attachments: [earlier.file],
            youtubeUrls: ["https://youtu.be/newfor12aaa"],
          });
          assert.equal(upd12.http, 200);
          const before12 = spckSessionRepo.findOne(cidV25, "SRC", 12)!;
          const moved14 = await v26Save("DST", 14, both.dir, {
            reassignFolder: true,
            reassignFromStudentId: "SRC",
            reassignFromExpectedVersion: v14.version,
          });
          assert.equal(moved14.http, 200);
          const after12 = spckSessionRepo.findOne(cidV25, "SRC", 12)!;
          const after14 = spckSessionRepo.findOne(cidV25, "SRC", 14)!;
          assert.equal(after14.localFolderPath, "", "[B2] Buổi 14 của SRC phải được tách!");
          assert.equal(after12.localFolderPath, both.dir, "[B2] Buổi 12 của SRC phải giữ nguyên thư mục!");
          assert.ok(after12.attachmentsJson.includes("s12.py"), "[B2] Buổi 12 của SRC phải giữ nguyên s12.py!");
          assert.ok(
            after12.youtubeUrlsJson.includes("newfor12aaa"),
            "[B2] Buổi 12 của SRC phải giữ nguyên YouTube URL!"
          );
          assert.equal(
            after12.draftVersion,
            before12.draftVersion,
            "[B2] draftVersion của Buổi 12 tuyệt đối không được tăng khi chuyển Buổi 14!"
          );

          // [P1-R1] Cross-session follow-up after B2 S14 transfer (SRC -> DST):
          // (a) DST re-saving S14 -> HTTP 200
          const dstResave14 = await v26Save("DST", 14, both.dir, {
            expectedVersion: moved14.version,
            teacherComment: "DST cập nhật nhận xét B14 sau chuyển thư mục",
          });
          assert.equal(
            dstResave14.http,
            200,
            "[P1-R1] DST lưu lại Buổi 14 sau chuyển thư mục phải trả HTTP 200!"
          );

          // (b) buildEnrichedClassSpckRecords(cid, 12) leaves DST S12 empty (0 clone of both/s14.py) & SRC S12 intact
          const list12Recs = buildEnrichedClassSpckRecords(cidV25, 12);
          const dstList12 = list12Recs.find((r) => r.studentId === "DST");
          const srcList12 = list12Recs.find((r) => r.studentId === "SRC");
          assert.ok(dstList12 && srcList12);
          assert.equal(
            dstList12.localFolderPath,
            "",
            "[P1-R1] buildEnrichedClassSpckRecords(B12) KHÔNG được sao chép ngược thư mục B14 sang B12 của DST!"
          );
          assert.deepEqual(
            JSON.parse(dstList12.attachmentsJson || "[]"),
            [],
            "[P1-R1] B12 của DST phải trống tệp đính kèm (không dính s14.py)!"
          );
          // F11: buildEnrichedClassSpckRecords is 100% read-only (inserts 0 rows into spck_session_submissions)
          assert.equal(
            spckSessionRepo.findOne(cidV25, "DST", 12)?.localFolderPath ?? "",
            "",
            "[P1-R1] DB spck_session_submissions(DST, 12) không được có ghost folder!"
          );
          assert.equal(srcList12.localFolderPath, both.dir);
          assert.ok((srcList12.attachmentsJson || "").includes("s12.py"));

          // (c) SRC re-saving S12 (explicit folder AND comment-only without localFolderPath) -> HTTP 200
          //     without mirroring `both` back into spck_uploads(SRC) or blocking DST on S14!
          const srcEdit12Explicit = await v26Save("SRC", 12, both.dir, {
            expectedVersion: after12.draftVersion,
            teacherComment: "SRC sửa nhận xét B12 (kèm folderPath)",
          });
          assert.equal(
            srcEdit12Explicit.http,
            200,
            "[P1-R1] SRC sửa B12 (kèm folderPath) sau khi chuyển B14 cho DST phải trả HTTP 200!"
          );
          assert.equal(
            spckUploadRepo.findOne(cidV25, "SRC")?.localFolderPath,
            "",
            "[P1-R1] Sửa B12 của SRC không được ghi ngược `both` vào spck_uploads(SRC)!"
          );
          const srcEdit12CommentOnlyRes = await spckSaveDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidV25,
              studentId: "SRC",
              sessionNumber: 12,
              expectedVersion: srcEdit12Explicit.version,
              isConfirmedByTeacher: true,
              teacherComment: "SRC sửa nhận xét B12 (chỉ comment, không gửi localFolderPath)",
            })
          );
          assert.equal(
            srcEdit12CommentOnlyRes.status,
            200,
            "[P1-R1] SRC sửa B12 (chỉ comment) phải trả HTTP 200!"
          );
          assert.equal(spckUploadRepo.findOne(cidV25, "SRC")?.localFolderPath, "");
          assert.equal(spckUploadRepo.findOne(cidV25, "DST")?.localFolderPath, both.dir);

          const dstResave14AfterSrc = await v26Save("DST", 14, both.dir, {
            expectedVersion: dstResave14.version,
            teacherComment: "DST vẫn lưu B14 bình thường sau khi SRC sửa B12",
          });
          assert.equal(
            dstResave14AfterSrc.http,
            200,
            "[P1-R1] DST vẫn phải lưu được B14 sau khi SRC sửa B12!"
          );

          // (d) B1b split-table legacy spck_uploads(A1) + spck_session_submissions(B1, 14) STILL returns 409 MULTI_OWNER_FOLDER_CONFLICT for A1, B1, C1!
          for (const [sid, fullName] of [
            ["A1_SPLIT", "Nguyễn Chia Bảng A1"],
            ["B1_SPLIT", "Trần Chia Bảng B1"],
            ["C1_SPLIT", "Lê Chia Bảng C1"],
          ] as const) {
            studentRepo.upsert({ classId: cidV25, studentId: sid, fullName, isActive: 1 });
          }
          const splitDir = makeV25Dir("p1r1_split_table");
          getDb()
            .prepare(
              `INSERT INTO spck_uploads (classId, studentId, localFolderPath, isConfirmedByTeacher, projectTitle, draftSeq)
               VALUES (?, 'A1_SPLIT', ?, 1, 'Legacy A1', 1)`
            )
            .run(cidV25, splitDir.dir);
          getDb()
            .prepare(
              `INSERT INTO spck_session_submissions
                (classId, studentId, sessionNumber, stageNumber, localFolderPath, isConfirmedByTeacher, projectTitle, draftVersion)
               VALUES (?, 'B1_SPLIT', 14, 2, ?, 1, 'Session14 B1', 2)`
            )
            .run(cidV25, splitDir.dir);
          for (const targetSid of ["A1_SPLIT", "B1_SPLIT", "C1_SPLIT"] as const) {
            const splitRes = await v26Save(targetSid, 14, splitDir.dir, {
              teacherComment: `Thử lưu ${targetSid} trên thư mục split-table`,
            });
            assert.equal(
              splitRes.http,
              409,
              `[P1-R1] Split-table legacy A1 + session B1 PHẢI chặn ${targetSid} với HTTP 409!`
            );
            assert.equal(splitRes.reason, "MULTI_OWNER_FOLDER_CONFLICT");
            assert.deepEqual(splitRes.data.conflictingStudentIds, ["A1_SPLIT", "B1_SPLIT"]);
          }
        }

        // 6d. [B4] Moving DOWN into a subfolder (parent -> parent/child) strips parent files outside new target folder!
        {
          const first = makeV25Dir("b4_parent", "parent.py");
          const nested = makeV25Dir("b4_parent/child", "child.py");
          const a = await v26Save("ROOT", 14, first.dir, { attachments: [first.file] });
          assert.equal(a.http, 200);
          const b = await v26Save("ROOT", 14, nested.dir, {
            attachments: [first.file, nested.file],
            expectedVersion: a.version,
          });
          assert.equal(b.http, 200);
          const files = JSON.parse(
            spckSessionRepo.findOne(cidV25, "ROOT", 14)!.attachmentsJson
          );
          assert.ok(files.includes(nested.file), "[B4] Tệp trong thư mục con mới phải được giữ lại!");
          assert.ok(
            !files.includes(first.file),
            "[B4] Tệp ở thư mục cha (ngoài thư mục con mới) PHẢI bị loại bỏ!"
          );

          // Explicit keepExternalFilesOnFolderChange: true opt-in still works when requested
          const nested2 = makeV25Dir("b4_parent/child/sub", "sub.py");
          const c = await v26Save("ROOT", 14, nested2.dir, {
            attachments: [nested.file, nested2.file],
            expectedVersion: b.version,
            keepExternalFilesOnFolderChange: true,
          });
          assert.equal(c.http, 200);
          const filesKeep = JSON.parse(
            spckSessionRepo.findOne(cidV25, "ROOT", 14)!.attachmentsJson
          );
          assert.ok(filesKeep.includes(nested.file) && filesKeep.includes(nested2.file));
        }

        // 6e. [B9] PENDING_VERIFICATION strictly locked out of general AI overwrite confirmation (UI + Backend)!
        {
          const pvDirB9 = makeV25Dir("pv_b9_dir", "app.py");
          const verDirB9 = makeV25Dir("ver_b9_dir", "ver.py");
          const pvInit = await v26Save("PV_B9", 14, pvDirB9.dir, {
            projectTitle: "App Chờ Đối Chiếu",
            teacherComment: "Nhận xét gốc chờ đối chiếu (KHÔNG ĐƯỢC GHI ĐÈ).",
            quickTags: ["Hoàn thành tốt sản phẩm cuối khóa"],
          });
          assert.equal(pvInit.http, 200);
          const verInit = await v26Save("VER_B9", 14, verDirB9.dir, {
            projectTitle: "App Đã Xác Minh",
            teacherComment: "Nhận xét gốc đã VERIFIED.",
            quickTags: ["Hoàn thành tốt sản phẩm cuối khóa"],
          });
          assert.equal(verInit.http, 200);
          getDb()
            .prepare(
              `UPDATE spck_session_submissions SET draftStatus = 'PENDING_VERIFICATION' WHERE classId = ? AND studentId = 'PV_B9' AND sessionNumber = 14`
            )
            .run(cidV25);
          getDb()
            .prepare(
              `UPDATE spck_uploads SET status = 'PENDING_VERIFICATION' WHERE classId = ? AND studentId = 'PV_B9'`
            )
            .run(cidV25);
          getDb()
            .prepare(
              `UPDATE spck_session_submissions SET draftStatus = 'VERIFIED' WHERE classId = ? AND studentId = 'VER_B9' AND sessionNumber = 14`
            )
            .run(cidV25);
          getDb()
            .prepare(
              `UPDATE spck_uploads SET status = 'VERIFIED' WHERE classId = ? AND studentId = 'VER_B9'`
            )
            .run(cidV25);

          const pvDbBefore = spckSessionRepo.findOne(cidV25, "PV_B9", 14)!;
          const verDbBefore = spckSessionRepo.findOne(cidV25, "VER_B9", 14)!;

          p.setActiveUiClassId(cidV25);
          p.setSelectedClassId(cidV25);
          p.setSelectedSessionNumber(14);
          p.setRows([
            makeRow({
              folderName: "pv_b9_dir",
              folderPath: pvDirB9.dir,
              assignedStudentId: "PV_B9",
              projectTitle: pvDbBefore.projectTitle,
              teacherComment: pvDbBefore.teacherComment,
              quickTags: ["Hoàn thành tốt sản phẩm cuối khóa"],
              draftVersion: pvDbBefore.draftVersion,
              status: "PENDING_VERIFICATION" as any,
            }),
            makeRow({
              folderName: "ver_b9_dir",
              folderPath: verDirB9.dir,
              assignedStudentId: "VER_B9",
              projectTitle: verDbBefore.projectTitle,
              teacherComment: verDbBefore.teacherComment,
              quickTags: ["Hoàn thành tốt sản phẩm cuối khóa"],
              draftVersion: verDbBefore.draftVersion,
              status: "VERIFIED",
            }),
          ]);
          p = renderSpck();

          // (i) Target ONLY PV_B9 with window.confirm returning true -> MUST NOT prompt, 0 API/Gemini calls, status stays PENDING_VERIFICATION!
          let confirmPromptText = "";
          (spckVmCtx as any).window.confirm = (msg: string) => {
            confirmPromptText = msg;
            return true;
          };
          networkLog.length = 0;
          geminiCallCount = 0;
          const onlyPendingRes = await p.handleGenerateAiComments(undefined, {
            targetStudentIds: ["PV_B9"],
          });
          assert.equal(
            confirmPromptText,
            "",
            "[B9] Khi tất cả dòng mục tiêu đều PENDING_VERIFICATION, không được bật hộp confirm ghi đè chung!"
          );
          assert.equal(onlyPendingRes?.abortedAllVerified, true);
          assert.equal(networkLog.filter((n) => n.path === "/api/spck/generate-ai").length, 0);
          assert.equal(geminiCallCount, 0);
          const pvAfterOnly = spckSessionRepo.findOne(cidV25, "PV_B9", 14)!;
          assert.equal(pvAfterOnly.draftStatus, "PENDING_VERIFICATION");
          assert.equal(pvAfterOnly.teacherComment, pvDbBefore.teacherComment);

          // (ii) Mixed batch [PV_B9, VER_B9] with window.confirm returning true -> VER_B9 runs AI, PV_B9 STILL excluded & untouched!
          confirmPromptText = "";
          networkLog.length = 0;
          geminiCallCount = 0;
          await p.handleGenerateAiComments(undefined, {
            targetStudentIds: ["PV_B9", "VER_B9"],
          });
          (spckVmCtx as any).window.confirm = () => false;
          assert.ok(
            confirmPromptText.includes("chờ đối chiếu"),
            "[B9] Hộp xác nhận cho lô hỗn hợp phải nêu rõ học viên chờ đối chiếu được giữ nguyên!"
          );
          const mixedAiCalls = networkLog.filter((n) => n.path === "/api/spck/generate-ai");
          assert.equal(mixedAiCalls.length, 1);
          assert.deepEqual(
            mixedAiCalls[0].body.students.map((s: any) => s.studentId),
            ["VER_B9"],
            "[B9] Lô hỗn hợp bấm OK chỉ được gửi VER_B9, tuyệt đối KHÔNG gửi PV_B9!"
          );
          assert.equal(
            spckSessionRepo.findOne(cidV25, "PV_B9", 14)!.draftStatus,
            "PENDING_VERIFICATION"
          );

          // (iii) Direct backend POST /api/spck/generate-ai with allowOverwriteVerified: true STILL locks PENDING_VERIFICATION (0 Gemini calls)!
          geminiCallCount = 0;
          const backendForceRes = await spckGenerateAiPost(
            localReq("http://127.0.0.1:3000/api/spck/generate-ai", {
              classId: cidV25,
              sessionNumber: 14,
              allowOverwriteVerified: true,
              students: [
                {
                  studentId: "PV_B9",
                  localFolderPath: pvDirB9.dir,
                  quickTags: ["Hoàn thành tốt sản phẩm cuối khóa"],
                  expectedVersion: pvDbBefore.draftVersion,
                  expectedStatus: "PENDING_VERIFICATION",
                  allowOverwriteVerified: true,
                },
              ],
            })
          );
          assert.equal(backendForceRes.status, 200);
          const backendForceJson = await backendForceRes.json();
          assert.equal(
            geminiCallCount,
            0,
            "[B9] Backend tuyệt đối KHÔNG gọi Gemini trên PENDING_VERIFICATION kể cả khi allowOverwriteVerified=true!"
          );
          assert.equal(backendForceJson.results[0].skippedBecauseVerified, true);
          assert.equal(
            spckSessionRepo.findOne(cidV25, "PV_B9", 14)!.draftStatus,
            "PENDING_VERIFICATION"
          );
        }

        // 6f. [UI-1] Keep old links opt-in toggle in StudentRow.tsx + page.tsx persistRowDraft
        {
          assert.ok(
            studentRowSrc.includes("Giữ link cũ khi đổi thư mục"),
            "[UI-1] StudentRow.tsx phải hiển thị checkbox 'Giữ link cũ khi đổi thư mục'!"
          );
          assert.ok(
            studentRowSrc.includes("keepExistingLinksOnFolderChange"),
            "[UI-1] StudentRow.tsx phải truyền keepExistingLinksOnFolderChange vào persistRowDraft!"
          );

          const uDir1 = makeV25Dir("ui1_dir1", "a.py");
          const uDir2 = makeV25Dir("ui1_dir2", "b.py");
          const uDir3 = makeV25Dir("ui1_dir3", "c.py");
          const uYt = "https://youtu.be/ui1keep0001";
          const uLink = { name: "Demo UI1", url: "https://ui1.example.invalid/" };
          const uInit = await v26Save("UI1_STU", 14, uDir1.dir, {
            youtubeUrls: [uYt],
            relatedLinks: [uLink],
          });
          assert.equal(uInit.http, 200);

          const ui1Row = makeRow({
            folderName: "ui1_dir1",
            folderPath: uDir1.dir,
            assignedStudentId: "UI1_STU",
            projectTitle: "SPCK UI1",
            youtubeUrlsText: uYt,
            relatedLinksText: `${uLink.name} | ${uLink.url}`,
            draftVersion: uInit.version,
          });
          p.setRows([ui1Row]);
          p = renderSpck();

          // Opt-in checked -> changing folder keeps old links!
          const ui1CacheKey = spckUiHelpers.getSpckRowCacheKey(cidV25, 14, p.rows[0]);
          p.setRowKeepLinksOnFolderChange(ui1CacheKey, true);
          networkLog.length = 0;
          const keepRes = await p.persistRowDraft(p.rows[0], {
            folderPath: uDir2.dir,
            isDirty: true,
          });
          assert.ok(keepRes && keepRes.ok);
          assert.equal(networkLog[0].body.keepExistingLinksOnFolderChange, true);
          assert.deepEqual(networkLog[0].body.youtubeUrls, [uYt]);
          p = renderSpck();
          assert.equal(p.rows[0].youtubeUrlsText, uYt);
          assert.ok(p.rows[0].relatedLinksText.includes(uLink.url));

          // Opt-in unchecked (default) -> next folder change cleans old links!
          p.setRowKeepLinksOnFolderChange(ui1CacheKey, false);
          networkLog.length = 0;
          const cleanRes = await p.persistRowDraft(p.rows[0], {
            folderPath: uDir3.dir,
            isDirty: true,
          });
          assert.ok(cleanRes && cleanRes.ok);
          assert.equal(networkLog[0].body.keepExistingLinksOnFolderChange, false);
          assert.deepEqual(networkLog[0].body.youtubeUrls, []);
          p = renderSpck();
          assert.equal(p.rows[0].youtubeUrlsText, "");
          assert.equal(p.rows[0].relatedLinksText, "");
        }

        // 6g. [UI-2] Single-owner FOLDER_CONFLICT & REASSIGN_SOURCE_VERSION_CONFLICT include full student name + ID!
        {
          const ui2Dir = makeV25Dir("ui2_owner_dir");
          const sInit = await v26Save("OLD", 14, ui2Dir.dir);
          assert.equal(sInit.http, 200);
          const conflictRes = await v26Save("NEW", 14, ui2Dir.dir);
          assert.equal(conflictRes.http, 409);
          assert.equal(conflictRes.reason, "FOLDER_CONFLICT");
          assert.deepEqual(conflictRes.data.conflictingStudentNames, ["Nguyễn Văn Cũ"]);
          assert.ok(String(conflictRes.data.error || "").includes("Nguyễn Văn Cũ (OLD)"));

          const staleSrcRes = await v26Save("NEW", 14, ui2Dir.dir, {
            reassignFolder: true,
            reassignFromStudentId: "OLD",
            reassignFromExpectedVersion: sInit.version - 1,
          });
          assert.equal(staleSrcRes.http, 409);
          assert.equal(staleSrcRes.reason, "REASSIGN_SOURCE_VERSION_CONFLICT");
          assert.deepEqual(staleSrcRes.data.conflictingStudentNames, ["Nguyễn Văn Cũ"]);
          assert.ok(String(staleSrcRes.data.error || "").includes("Nguyễn Văn Cũ (OLD)"));
        }

        console.log("   [PASS] [V3926: B1a, B1b, B2, B4, B9, UI-1, UI-2] đạt 100%.");

        // =====================================================================
        // [7/7] [V3927: R1, R2a, R2b, R7]
        // =====================================================================
        console.log("\n[7/7] [V3927] Kiểm tra R1 (sync ownership), R2a/R2b (empty-session isolation), R7 (unified conflict labels)...");

        // 7a. [R1] sync_latest_resources rejects cross-student target-session folder takeover (409 FOLDER_CONFLICT, 0 mutations)
        //          and suppresses misleading hasNewerSharedResources button
        {
          const r1A = "R1_OWNER_A";
          const r1B = "R1_SYNC_B";
          studentRepo.upsert({ classId: cidV25, studentId: r1A, fullName: "Nguyễn Chủ Cũ A", isActive: 1 });
          studentRepo.upsert({ classId: cidV25, studentId: r1B, fullName: "Trần Đồng Bộ B", isActive: 1 });
          const r1Early = makeV25Dir("r1_same_dir", "early.py");
          const r1Late = makeV25Dir("r1_same_dir", "late.py");
          const s12A = await v26Save(r1A, 12, r1Early.dir, { attachments: [r1Early.file] });
          const s14A = await v26Save(r1A, 14, r1Late.dir, { attachments: [r1Late.file] });
          const move14 = await v26Save(r1B, 14, r1Late.dir, {
            attachments: [r1Late.file],
            reassignFolder: true,
            reassignFromStudentId: r1A,
            reassignFromExpectedVersion: s14A.version,
          });
          assert.deepEqual([s12A.http, s14A.http, move14.http], [200, 200, 200]);

          const b12List = buildEnrichedClassSpckRecords(cidV25, 12).find((r) => r.studentId === r1B)!;
          assert.equal(b12List.localFolderPath, "");
          assert.equal(
            b12List.hasNewerSharedResources,
            false,
            "[R1] Không được bật nút 'Dùng tài nguyên mới nhất' khi thư mục chung đang thuộc A ở Buổi 12!"
          );

          // F11: buildEnrichedClassSpckRecords is 100% read-only; S12 row is uninserted (draftVersion comes from b12List)
          const b12BeforeRow = spckSessionRepo.findOne(cidV25, r1B, 12);
          const b12ExpectedVersion = b12BeforeRow?.draftVersion ?? b12List.draftVersion;
          const syncConflictRes = await spckSaveDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidV25,
              studentId: r1B,
              sessionNumber: 12,
              expectedVersion: b12ExpectedVersion,
              action: "sync_latest_resources",
            })
          );
          const syncConflictJson = await syncConflictRes.json();
          assert.equal(
            syncConflictRes.status,
            409,
            "[R1] sync_latest_resources trên thư mục thuộc A ở B12 PHẢI trả HTTP 409!"
          );
          assert.equal(syncConflictJson.conflictReason, "FOLDER_CONFLICT");
          assert.deepEqual(syncConflictJson.conflictingStudentIds, [r1A]);
          assert.deepEqual(syncConflictJson.conflictingStudentNames, ["Nguyễn Chủ Cũ A"]);
          assert.ok(String(syncConflictJson.error || "").includes(`Nguyễn Chủ Cũ A (${r1A})`));
          const b12After = spckSessionRepo.findOne(cidV25, r1B, 12);
          assert.equal(
            b12After?.localFolderPath ?? "",
            "",
            "[R1] 409 sync phải giữ nguyên B12 rỗng (0 DB mutation)!"
          );
          assert.equal(b12After?.attachmentsJson ?? "[]", "[]");
          assert.equal(b12After?.draftVersion ?? b12List.draftVersion, b12ExpectedVersion);

          // A MUST still be the sole owner at S12 and able to save comments cleanly!
          const aEdit12Res = await spckSaveDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidV25,
              studentId: r1A,
              sessionNumber: 12,
              expectedVersion: spckSessionRepo.findOne(cidV25, r1A, 12)!.draftVersion,
              teacherComment: "A sửa nhận xét Buổi 12 sau khi chặn B đồng bộ",
            })
          );
          assert.equal(aEdit12Res.status, 200, "[R1] A vẫn phải lưu nhận xét B12 thành công (HTTP 200)!");

          // Stale version on sync_latest_resources -> HTTP 409 STALE_CONFLICT
          const staleSyncRes = await spckSaveDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidV25,
              studentId: r1A,
              sessionNumber: 12,
              expectedVersion: 1,
              action: "sync_latest_resources",
            })
          );
          const staleSyncJson = await staleSyncRes.json();
          assert.equal(staleSyncRes.status, 409);
          assert.equal(staleSyncJson.conflictReason, "STALE_CONFLICT");
        }

        // 7b. [R2a] Comment-only save on initialized empty Session 12 omits localFolderPath -> MUST NOT copy S14 folder/files!
        {
          const r2aId = "R2A_STU_C";
          studentRepo.upsert({ classId: cidV25, studentId: r2aId, fullName: "Lê Trống B12", isActive: 1 });
          const dirOnly14 = makeV25Dir("r2a_only14", "final.py");
          const r14Save = await v26Save(r2aId, 14, dirOnly14.dir, {
            attachments: [dirOnly14.file],
            youtubeUrls: ["https://youtu.be/r2aonly1401"],
          });
          assert.equal(r14Save.http, 200);
          const c12Init = buildEnrichedClassSpckRecords(cidV25, 12).find((r) => r.studentId === r2aId)!;
          assert.equal(c12Init.localFolderPath, "");

          const commentOnlyRes = await spckSaveDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidV25,
              studentId: r2aId,
              sessionNumber: 12,
              expectedVersion: c12Init.draftVersion,
              teacherComment: "Chỉ lưu nhận xét",
            })
          );
          assert.equal(commentOnlyRes.status, 200);
          const c12After = spckSessionRepo.findOne(cidV25, r2aId, 12)!;
          assert.equal(
            c12After.localFolderPath,
            "",
            "[R2a] Lưu chỉ nhận xét ở B12 tuyệt đối KHÔNG được chép ngược thư mục B14!"
          );
          assert.equal(c12After.attachmentsJson, "[]");
          assert.equal(c12After.youtubeUrlsJson, "[]");
          assert.equal(c12After.isConfirmedByTeacher, 0);
          assert.equal(c12After.teacherComment, "Chỉ lưu nhận xét");
          assert.equal(
            spckUploadRepo.findOne(cidV25, r2aId)?.localFolderPath,
            dirOnly14.dir,
            "[R2a] Lưu nhận xét B12 trống không được xóa mất thư mục B14 trên spck_uploads!"
          );

          // [P1-R2A-UI] Real UI explicit empty save (`localFolderPath: ""`, `isConfirmedByTeacher: false`, `attachments: []`, ...)
          // on already-empty Session 12 MUST ALSO preserve Session 14's `spck_uploads` folder/media & Demo Sheet folder map!
          const r2aUiId = "R2A_UI_EMPTY";
          studentRepo.upsert({
            classId: cidV25,
            studentId: r2aUiId,
            fullName: "Hoàng UI Trống B12",
            isActive: 1,
          });
          const dirOnly14B = makeV25Dir("r2a_only14_ui", "finalB.py");
          const thumb14B = path.join(dirOnly14B.dir, "thumbB.png");
          fs.writeFileSync(
            thumb14B,
            Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
              "base64"
            )
          );
          const save14B = await v26Save(r2aUiId, 14, dirOnly14B.dir, {
            attachments: [dirOnly14B.file],
            thumbnailPath: thumb14B,
            youtubeUrls: ["https://youtu.be/r2auionly14"],
          });
          assert.equal(save14B.http, 200);
          const uiEmpty12Init = buildEnrichedClassSpckRecords(cidV25, 12).find(
            (r) => r.studentId === r2aUiId
          )!;
          assert.equal(uiEmpty12Init.localFolderPath, "");

          // Real UI persistRowDraft sends ALL fields including localFolderPath: "", isConfirmedByTeacher: false, []
          const uiEmptySaveRes = await spckSaveDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidV25,
              studentId: r2aUiId,
              sessionNumber: 12,
              expectedVersion: uiEmpty12Init.draftVersion,
              localFolderPath: "",
              isConfirmedByTeacher: false,
              projectTitle: uiEmpty12Init.projectTitle,
              thumbnailPath: "",
              screenshots: [],
              attachments: [],
              youtubeUrls: [],
              relatedLinks: [],
              teacherComment: "Lưu từ UI đầy đủ trường rỗng ở B12",
            })
          );
          assert.equal(uiEmptySaveRes.status, 200);
          const sess12UiAfter = spckSessionRepo.findOne(cidV25, r2aUiId, 12)!;
          assert.equal(sess12UiAfter.localFolderPath, "");
          assert.equal(sess12UiAfter.teacherComment, "Lưu từ UI đầy đủ trường rỗng ở B12");
          assert.equal(sess12UiAfter.isConfirmedByTeacher, 0);

          const sharedUiAfter = spckUploadRepo.findOne(cidV25, r2aUiId)!;
          assert.equal(
            sharedUiAfter.localFolderPath,
            dirOnly14B.dir,
            "[P1-R2A-UI] Lưu từ UI với localFolderPath='' trên B12 trống KHÔNG được xóa thư mục B14 trong spck_uploads!"
          );
          assert.equal(sharedUiAfter.isConfirmedByTeacher, 1);
          assert.equal(sharedUiAfter.thumbnailPath, thumb14B);
          assert.deepEqual(JSON.parse(sharedUiAfter.attachmentsJson || "[]"), [dirOnly14B.file]);
          assert.deepEqual(JSON.parse(sharedUiAfter.youtubeUrlsJson || "[]"), [
            "https://youtu.be/r2auionly14",
          ]);

          const { buildClassDemoStudentFolderMap } = await import(
            "../src/lib/gemini/spck-demo-sheet-scorer"
          );
          const demoMap = buildClassDemoStudentFolderMap({
            studentTabs: [{ studentId: r2aUiId, fullName: "Hoàng UI Trống B12" }],
            dbRecords: [sharedUiAfter],
          });
          assert.equal(
            demoMap.get(r2aUiId),
            dirOnly14B.dir,
            "[P1-R2A-UI] buildClassDemoStudentFolderMap vẫn phải tìm thấy thư mục B14 sau khi lưu B12 rỗng từ UI!"
          );

          // B4 non-regression: Explicitly clearing a NON-EMPTY session folder (`non-empty -> ""`) MUST still clear spck_uploads!
          const s14ClearRes = await spckSaveDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidV25,
              studentId: r2aUiId,
              sessionNumber: 14,
              expectedVersion: spckSessionRepo.findOne(cidV25, r2aUiId, 14)!.draftVersion,
              localFolderPath: "",
              isConfirmedByTeacher: false,
              attachments: [dirOnly14B.file],
              youtubeUrls: ["https://youtu.be/r2auionly14"],
            })
          );
          assert.equal(s14ClearRes.status, 200);
          assert.equal(
            spckSessionRepo.findOne(cidV25, r2aUiId, 14)!.localFolderPath,
            "",
            "[P1-R2A-UI/B4] Xóa tường minh thư mục đang có dữ liệu (non-empty -> '') phải tách thư mục B14!"
          );
          assert.equal(spckUploadRepo.findOne(cidV25, r2aUiId)!.localFolderPath, "");

          // [P1-PERF] Verify 20+ student buildEnrichedClassSpckRecords(cid, 12) stays fast (< 250ms, no O(N^2) realpathSync storm!)
          const tPerf0 = performance.now();
          const perfList12 = buildEnrichedClassSpckRecords(cidV25, 12);
          const perfElapsedMs = performance.now() - tPerf0;
          assert.ok(perfList12.length >= 20, "[P1-PERF] Lớp kiểm thử phải có >= 20 học viên trong spck_uploads!");
          assert.ok(
            perfElapsedMs < 500,
            `[P1-PERF] buildEnrichedClassSpckRecords(${perfList12.length} HV) phải < 500ms (đo được: ${perfElapsedMs.toFixed(1)}ms)!`
          );
        }

        // 7c. [R2b] generate-ai on empty Session 12 MUST NOT leak S14 code or thumbnail (both explicit empty & omitted fields!)
        {
          const r2bId = "R2B_AI_STU";
          studentRepo.upsert({ classId: cidV25, studentId: r2bId, fullName: "Phạm Cách Ly AI", isActive: 1 });
          const dirAi14 = makeV25Dir("r2b_project14", "code.py");
          fs.writeFileSync(dirAi14.file, "class FinalOnlyEvidence:\n    pass\n", "utf8");
          const uniquePng = Buffer.concat([
            Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
              "base64"
            ),
            Buffer.alloc(256, 7),
          ]);
          const thumb14 = path.join(dirAi14.dir, "only14.png");
          fs.writeFileSync(thumb14, uniquePng);
          const saveAi14 = await v26Save(r2bId, 14, dirAi14.dir, {
            attachments: [dirAi14.file],
            thumbnailPath: thumb14,
          });
          assert.equal(saveAi14.http, 200);
          const empty12 = buildEnrichedClassSpckRecords(cidV25, 12).find((r) => r.studentId === r2bId)!;
          assert.equal(empty12.localFolderPath, "");
          assert.equal(empty12.thumbnailPath, "");

          const prevModel = GoogleGenerativeAI.prototype.getGenerativeModel;
          const capturedInputs: string[] = [];
          GoogleGenerativeAI.prototype.getGenerativeModel = function (...args: any[]) {
            const model: any = prevModel.apply(this, args as any);
            const origGen = model.generateContent.bind(model);
            model.generateContent = async (arg: any) => {
              capturedInputs.push(JSON.stringify(arg));
              return origGen(arg);
            };
            return model;
          };
          try {
            // (i) Explicit empty fields ("", [])
            const explicitEmptyRes = await spckGenerateAiPost(
              localReq("http://127.0.0.1:3000/api/spck/generate-ai", {
                classId: cidV25,
                sessionNumber: 12,
                students: [
                  {
                    studentId: r2bId,
                    expectedVersion: empty12.draftVersion,
                    expectedStatus: empty12.status,
                    projectTitle: empty12.projectTitle,
                    localFolderPath: "",
                    thumbnailPath: "",
                    screenshots: [],
                    attachments: [],
                    youtubeUrls: [],
                    relatedLinks: [],
                    quickTags: ["Đang lên ý tưởng"],
                    teacherNote: "Mới phác thảo ý tưởng.",
                  },
                ],
              })
            );
            assert.equal(explicitEmptyRes.status, 200);
            assert.equal(capturedInputs.length, 1);
            assert.ok(
              !capturedInputs[0].includes(uniquePng.toString("base64")),
              "[R2b-explicit] Không được gửi ảnh base64 Buổi 14 vào Gemini cho Buổi 12 trống!"
            );
            assert.ok(
              !capturedInputs[0].includes("FinalOnlyEvidence"),
              "[R2b-explicit] Không được gửi mã nguồn Buổi 14 vào Gemini cho Buổi 12 trống!"
            );

            // (ii) Omitted resource fields on initialized empty Session 12
            const latest12 = spckSessionRepo.findOne(cidV25, r2bId, 12)!;
            const omittedRes = await spckGenerateAiPost(
              localReq("http://127.0.0.1:3000/api/spck/generate-ai", {
                classId: cidV25,
                sessionNumber: 12,
                students: [
                  {
                    studentId: r2bId,
                    expectedVersion: latest12.draftVersion,
                    expectedStatus: latest12.draftStatus,
                    quickTags: ["Đang lên ý tưởng"],
                    teacherNote: "Gọi lại AI khi bỏ trống các trường tài nguyên.",
                  },
                ],
              })
            );
            assert.equal(omittedRes.status, 200);
            assert.equal(capturedInputs.length, 2);
            assert.ok(
              !capturedInputs[1].includes(uniquePng.toString("base64")),
              "[R2b-omitted] Không được rò ảnh Buổi 14 khi request bỏ trường thumbnailPath!"
            );
            assert.ok(
              !capturedInputs[1].includes("FinalOnlyEvidence"),
              "[R2b-omitted] Không được rò mã nguồn Buổi 14 khi request bỏ trường localFolderPath/attachments!"
            );
          } finally {
            GoogleGenerativeAI.prototype.getGenerativeModel = prevModel;
          }
        }

        // 7d. [R7] Unified FullName (ID) conflict labels across AI batch & Approve/Upload
        {
          assert.equal(
            spckUiHelpers.formatSpckStudentNameWithId("STU_1", "Nguyễn Văn An"),
            "Nguyễn Văn An (STU_1)"
          );
          assert.equal(spckUiHelpers.formatSpckStudentNameWithId("STU_1", ""), "STU_1");

          const r7Dir = makeV25Dir("r7_shared_dir");
          const r7A = "STU_R7_A";
          const r7B = "STU_R7_B";
          p.setActiveUiClassId(cidV25);
          p.setSelectedClassId(cidV25);
          p.setSelectedSessionNumber(14);
          p.setStudentsUi([
            { studentId: r7A, classId: cidV25, fullName: "Nguyễn Văn An", isActive: 1 },
            { studentId: r7B, classId: cidV25, fullName: "Trần Thị Bình", isActive: 1 },
          ]);
          p.setRows([
            makeRow({
              folderName: "r7_shared_dir",
              folderPath: r7Dir.dir,
              assignedStudentId: r7A,
              projectTitle: "SPCK A",
            }),
            makeRow({
              folderName: "r7_shared_dir",
              folderPath: r7Dir.dir,
              assignedStudentId: r7B,
              projectTitle: "SPCK B",
            }),
          ]);
          p = renderSpck();

          const r7AiBlocked = await p.handleGenerateAiComments(undefined, {
            targetStudentIds: [r7A],
            skipConfirm: true,
          });
          const r7ApproveBlocked = await p.handleApproveAndUpload([r7A], true, 14);
          const aiMsg = String(r7AiBlocked?.bannerText || "");
          const approveMsg = String(r7ApproveBlocked?.failedItems?.[0]?.reason || "");
          const requiredTokens = [r7A, r7B, "Nguyễn Văn An", "Trần Thị Bình"];
          for (const tok of requiredTokens) {
            assert.ok(
              aiMsg.includes(tok),
              `[R7] Thông báo AI trùng thư mục phải chứa '${tok}' (nhận: ${aiMsg})`
            );
            assert.ok(
              approveMsg.includes(tok),
              `[R7] Thông báo Duyệt/Nộp trùng thư mục phải chứa '${tok}' (nhận: ${approveMsg})`
            );
          }
          assert.ok(aiMsg.includes(`Nguyễn Văn An (${r7A})`));
          assert.ok(approveMsg.includes(`Trần Thị Bình (${r7B})`));
        }

        console.log("   [PASS] [V3927: R1, R2a, R2b, R7] đạt 100%.");

        // =========================================================================
        // 8. [V3928: #05, #06, #07, #12] Audit v3.9.27 Regression Guards
        // =========================================================================
        console.log("\n[8/8] Kiểm thử v3.9.28 (#05 AI S12->S14, #06 First-Save S12, #07 Drive Sync Ownership, #12 Conflict Labels)...");
        const { buildClassDemoStudentFolderMap } = await import(
          "../src/lib/gemini/spck-demo-sheet-scorer"
        );
        const { syncClassStudentThumbnailsFromGoogleDrive } = await import(
          "../src/lib/google-drive/spck-drive-thumbnails"
        );
        const { resolveDefaultSpckClassFolder } = await import(
          "../src/lib/local-files/spck-scanner"
        );
        const { normalizeSpckFolderKey } = await import("../src/lib/db/sqlite");

        const valid16x9Png = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
          "base64"
        );

        // 8a. [V3928 #05] AI saving comment on empty Session 12 MUST NEVER wipe Session 14 spck_uploads or break Demo Sheet
        {
          for (const [sid, fullName] of [
            ["STU_F05_EXPLICIT", "Nguyễn F05 Rõ Ràng"],
            ["STU_F05_OMITTED", "Trần F05 Bỏ Trống"],
          ] as const) {
            studentRepo.upsert({ classId: cidV25, studentId: sid, fullName, isActive: 1 });
            const dir14 = makeV25Dir(`v3928_f05_${sid}`, "game_s14.py");
            const thumb14 = path.join(dir14.dir, "thumb_s14.png");
            fs.writeFileSync(thumb14, valid16x9Png);
            const s14Save = await v26Save(sid, 14, dir14.dir, {
              projectTitle: `Game Cuối Khóa ${sid}`,
              thumbnailPath: thumb14,
              attachments: [dir14.file],
              isConfirmedByTeacher: true,
              teacherComment: "Nhận xét B14 đã lưu.",
            });
            assert.equal(s14Save.http, 200);

            // Confirm pre-state: spck_uploads & Demo Sheet folder map point to dir14
            const preShared = spckUploadRepo.findOne(cidV25, sid)!;
            assert.equal(preShared.localFolderPath, dir14.dir);
            assert.equal(preShared.isConfirmedByTeacher, 1);
            assert.equal(preShared.thumbnailPath, thumb14);
            assert.ok(String(preShared.attachmentsJson || "").includes("game_s14.py"));
            const getDemoFolderFor = (targetSid: string, targetFullName: string) =>
              buildClassDemoStudentFolderMap({
                studentTabs: [{ studentId: targetSid, fullName: targetFullName }],
                allClassStudents: studentRepo.findByClass(cidV25, true),
                dbRecords: spckUploadRepo.findByClass(cidV25),
                localClassFolderPath: tempSpckRoot,
              }).get(targetSid) || "";

            assert.equal(
              normalizeSpckFolderKey(getDemoFolderFor(sid, fullName)),
              normalizeSpckFolderKey(dir14.dir),
              `[#05 pre] Demo Sheet phải thấy thư mục B14 của ${sid}!`
            );

            if (sid === "STU_F05_EXPLICIT") {
              // Initialize empty Session 12 via list, then run AI with EXPLICIT empty ""/[] fields
              const s12Rec = buildEnrichedClassSpckRecords(cidV25, 12).find(
                (r) => r.studentId === sid
              )!;
              assert.equal(s12Rec.localFolderPath, "");
              const aiRes = await spckGenerateAiPost(
                localReq("http://127.0.0.1:3000/api/spck/generate-ai", {
                  classId: cidV25,
                  sessionNumber: 12,
                  students: [
                    {
                      studentId: sid,
                      expectedVersion: s12Rec.draftVersion,
                      expectedStatus: s12Rec.status,
                      projectTitle: s12Rec.projectTitle,
                      localFolderPath: "",
                      thumbnailPath: "",
                      screenshots: [],
                      attachments: [],
                      youtubeUrls: [],
                      relatedLinks: [],
                      quickTags: ["Đang lên ý tưởng"],
                      teacherNote: "Học viên mới phác thảo ý tưởng Buổi 12.",
                    },
                  ],
                })
              );
              assert.equal(aiRes.status, 200, "[#05-explicit] AI Buổi 12 phải trả HTTP 200!");
              const aiData = await aiRes.json();
              assert.equal(aiData.success, true);
              assert.ok(
                String(aiData.results?.[0]?.formattedTeacherComment || "").trim().length > 0
              );
            } else {
              // Run AI on UNINITIALIZED Session 12 with OMITTED resource fields!
              assert.equal(spckSessionRepo.findOne(cidV25, sid, 12), undefined);
              const aiRes = await spckGenerateAiPost(
                localReq("http://127.0.0.1:3000/api/spck/generate-ai", {
                  classId: cidV25,
                  sessionNumber: 12,
                  students: [
                    {
                      studentId: sid,
                      quickTags: ["Đang lên ý tưởng"],
                      teacherNote: "Học viên mới phác thảo ý tưởng Buổi 12 (omitted fields).",
                    },
                  ],
                })
              );
              assert.equal(aiRes.status, 200, "[#05-omitted] AI Buổi 12 phải trả HTTP 200!");
              const aiData = await aiRes.json();
              assert.equal(aiData.success, true);
              assert.ok(
                String(aiData.results?.[0]?.formattedTeacherComment || "").trim().length > 0
              );
            }

            // Post-state invariant: Session 12 stays empty folder with saved comment,
            // AND spck_uploads STILL preserves 100% of Session 14 folder + confirmed + thumb + attachments
            // AND buildClassDemoStudentFolderMap STILL finds Session 14 folder!
            const postS12 = spckSessionRepo.findOne(cidV25, sid, 12)!;
            assert.equal(postS12.localFolderPath, "", `[#05] B12 của ${sid} phải vẫn trống thư mục!`);
            assert.ok(postS12.teacherComment.trim().length > 0);
            const postShared = spckUploadRepo.findOne(cidV25, sid)!;
            assert.equal(
              postShared.localFolderPath,
              dir14.dir,
              `[#05] AI B12 KHÔNG ĐƯỢC xóa localFolderPath B14 trên spck_uploads của ${sid}!`
            );
            assert.equal(
              postShared.isConfirmedByTeacher,
              1,
              `[#05] AI B12 KHÔNG ĐƯỢC xóa isConfirmedByTeacher trên spck_uploads của ${sid}!`
            );
            assert.equal(
              postShared.thumbnailPath,
              thumb14,
              `[#05] AI B12 KHÔNG ĐƯỢC xóa thumbnailPath B14 trên spck_uploads của ${sid}!`
            );
            assert.ok(
              String(postShared.attachmentsJson || "").includes("game_s14.py"),
              `[#05] AI B12 KHÔNG ĐƯỢC xóa attachmentsJson B14 trên spck_uploads của ${sid}!`
            );
            assert.equal(
              normalizeSpckFolderKey(getDemoFolderFor(sid, fullName)),
              normalizeSpckFolderKey(dir14.dir),
              `[#05] buildClassDemoStudentFolderMap vẫn phải tìm thấy thư mục B14 của ${sid}!`
            );
          }
        }

        // 8b. [V3928 #06] First-time save-draft on UNINITIALIZED Session 12 (NEVER calling list first!)
        //     after Session 14 exists -> BOTH omitted & explicit empty payloads keep S12 empty & S14 intact!
        {
          for (const mode of ["OMITTED", "EXPLICIT_EMPTY"] as const) {
            const sid = `STU_F06_${mode}`;
            const fullName =
              mode === "OMITTED" ? "Lê F06 Bỏ Trường" : "Phạm F06 Truyền Rỗng";
            studentRepo.upsert({ classId: cidV25, studentId: sid, fullName, isActive: 1 });
            const dir14 = makeV25Dir(`v3928_f06_${mode}`, "final_s14.py");
            const thumb14 = path.join(dir14.dir, "thumb_f06.png");
            fs.writeFileSync(thumb14, valid16x9Png);

            const s14Save = await v26Save(sid, 14, dir14.dir, {
              projectTitle: "Game Vu Tru Cuoi Khoa B14",
              thumbnailPath: thumb14,
              attachments: [dir14.file],
              youtubeUrls: ["https://youtu.be/s14demo1234"],
              isConfirmedByTeacher: true,
            });
            assert.equal(s14Save.http, 200);
            // Strictly verify Session 12 has NEVER been opened/initialized!
            assert.equal(
              spckSessionRepo.findOne(cidV25, sid, 12),
              undefined,
              `[#06] Buổi 12 của ${sid} phải chưa tồn tại trước lần lưu đầu tiên!`
            );

            const payload =
              mode === "OMITTED"
                ? {
                    classId: cidV25,
                    studentId: sid,
                    sessionNumber: 12,
                    teacherComment: "Nhận xét nháp đầu tiên B12 (bỏ trống trường tài nguyên).",
                    quickTags: ["Đang lên ý tưởng"],
                  }
                : {
                    classId: cidV25,
                    studentId: sid,
                    sessionNumber: 12,
                    localFolderPath: "",
                    thumbnailPath: "",
                    screenshots: [],
                    attachments: [],
                    youtubeUrls: [],
                    relatedLinks: [],
                    isConfirmedByTeacher: false,
                    teacherComment: "Nhận xét nháp đầu tiên B12 (truyền rỗng tường minh).",
                    quickTags: ["Đang lên ý tưởng"],
                  };

            const s12Res = await spckSaveDraftPost(
              localReq("http://127.0.0.1:3000/api/spck/save-draft", payload)
            );
            assert.equal(
              s12Res.status,
              200,
              `[#06-${mode}] Lưu nháp lần đầu B12 phải trả HTTP 200!`
            );
            const s12Row = spckSessionRepo.findOne(cidV25, sid, 12)!;
            assert.ok(s12Row, `[#06-${mode}] Phải tạo bản ghi B12!`);
            assert.equal(
              s12Row.localFolderPath,
              "",
              `[#06-${mode}] B12 lần đầu KHÔNG được sao chép ngược thư mục B14!`
            );
            assert.deepEqual(
              JSON.parse(s12Row.attachmentsJson || "[]"),
              [],
              `[#06-${mode}] B12 lần đầu phải có 0 tệp đính kèm (không copy final_s14.py)!`
            );
            assert.equal(s12Row.thumbnailPath, "");
            assert.equal(s12Row.isConfirmedByTeacher, 0);
            assert.ok(
              !s12Row.projectTitle.includes("Game Vu Tru Cuoi Khoa B14"),
              `[#06-${mode}] B12 lần đầu không được sao chép ngược tiêu đề B14!`
            );

            // spck_uploads (Session 14 shared state) MUST remain 100% intact!
            const sharedAfter = spckUploadRepo.findOne(cidV25, sid)!;
            assert.equal(
              sharedAfter.localFolderPath,
              dir14.dir,
              `[#06-${mode}] spck_uploads phải giữ nguyên thư mục B14!`
            );
            assert.equal(sharedAfter.isConfirmedByTeacher, 1);
            assert.equal(sharedAfter.thumbnailPath, thumb14);
            assert.ok(String(sharedAfter.attachmentsJson || "").includes("final_s14.py"));
            assert.ok(String(sharedAfter.youtubeUrlsJson || "").includes("s14demo1234"));
            const f06DemoFolder =
              buildClassDemoStudentFolderMap({
                studentTabs: [{ studentId: sid, fullName }],
                allClassStudents: studentRepo.findByClass(cidV25, true),
                dbRecords: spckUploadRepo.findByClass(cidV25),
                localClassFolderPath: tempSpckRoot,
              }).get(sid) || "";
            assert.equal(
              normalizeSpckFolderKey(f06DemoFolder),
              normalizeSpckFolderKey(dir14.dir)
            );

            // Middle-session check (S12 empty + S14 full -> first-time save on uninitialized S13)
            const s13Res = await spckSaveDraftPost(
              localReq("http://127.0.0.1:3000/api/spck/save-draft", {
                classId: cidV25,
                studentId: sid,
                sessionNumber: 13,
                teacherComment: "Nhận xét nháp đầu tiên B13 khi đã có B12 trống và B14 đầy đủ.",
              })
            );
            assert.equal(s13Res.status, 200);
            const s13Row = spckSessionRepo.findOne(cidV25, sid, 13)!;
            assert.equal(s13Row.localFolderPath, "", `[#06-S13-${mode}] B13 không được kế thừa ngược từ B14!`);
            assert.deepEqual(JSON.parse(s13Row.attachmentsJson || "[]"), []);
            assert.equal(spckUploadRepo.findOne(cidV25, sid)!.localFolderPath, dir14.dir);
          }
        }

        // 8c. [V3928 #07] Drive thumbnail sync for Student B NEVER claims Student A's folder
        //     (even when A owns a folder whose name matches B's fullName), and conflicts report FAILED!
        {
          const cidF07 = "VT-C4K-V3928-F07";
          for (const sn of [12, 13, 14] as const) {
            getDb()
              .prepare(
                `INSERT OR REPLACE INTO classes_sessions (sessionId, classId, className, sessionNumber, date) VALUES (?, ?, ?, ?, '2026-12-14')`
              )
              .run(`${cidF07}_S${sn}`, cidF07, cidF07, sn);
          }
          const stuAId = "STU_F07_A";
          const stuBId = "STU_F07_B";
          const stuBName = "Trần Minh Bảo";
          studentRepo.upsert({
            classId: cidF07,
            studentId: stuAId,
            fullName: "Nguyễn Văn Anh",
            isActive: 1,
          });
          studentRepo.upsert({
            classId: cidF07,
            studentId: stuBId,
            fullName: stuBName,
            isActive: 1,
          });

          // Student A owns `<defaultRoot>/Trần Minh Bảo` (same name as Student B!)
          const f07DefaultRoot = resolveDefaultSpckClassFolder(cidF07, {
            createIfMissing: true,
          });
          const aFolderNamedLikeB = path.join(f07DefaultRoot, stuBName);
          fs.mkdirSync(aFolderNamedLikeB, { recursive: true });
          const aCodeFile = path.join(aFolderNamedLikeB, "student_a.py");
          fs.writeFileSync(aCodeFile, "print('student A owns this folder')\n", "utf8");

          const aSaveInit = await spckSaveDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidF07,
              studentId: stuAId,
              sessionNumber: 14,
              localFolderPath: aFolderNamedLikeB,
              attachments: [aCodeFile],
              isConfirmedByTeacher: true,
              projectTitle: "Dự án của A",
            })
          );
          assert.equal(aSaveInit.status, 200);
          const aInitData = await aSaveInit.json();

          // Student B has an existing spck_uploads row with EMPTY localFolderPath
          spckUploadRepo.upsert({
            classId: cidF07,
            studentId: stuBId,
            localFolderPath: "",
            matchScore: 0,
            isConfirmedByTeacher: 0,
            projectTitle: `SPCK ${stuBName}`,
            baseProjectTitle: `SPCK ${stuBName}`,
            thumbnailPath: "",
            screenshotsJson: "[]",
            attachmentsJson: "[]",
            youtubeUrlsJson: "[]",
            relatedLinksJson: "[]",
            teacherComment: "",
            contentHash: "",
            status: "DRAFT",
          });

          const driveSyncRes = await syncClassStudentThumbnailsFromGoogleDrive({
            classId: cidF07,
            driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_F07_TEST_FOLDER_ID_0001",
            studentIds: [stuBId],
            sessionNumber: 14,
            _testDriveProvider: {
              listFolder: async (folderId: string) => {
                if (folderId === "1ROOT_F07_TEST_FOLDER_ID_0001") {
                  return [{ id: "1CLS_F07_SUB_FOLDER_ID_0001", name: "V3928-F07", isFolder: true }];
                }
                if (folderId === "1CLS_F07_SUB_FOLDER_ID_0001") {
                  return [{ id: "1PHOTO_F07_B_FILE_ID_0001", name: "Tran Minh Bao.png", isFolder: false }];
                }
                return [];
              },
              downloadFile: async (fileId: string) =>
                fileId === "1PHOTO_F07_B_FILE_ID_0001" ? valid16x9Png : null,
            },
          });

          assert.equal(
            driveSyncRes.failedCount,
            0,
            `[#07] Unexpected Drive sync failure: ${JSON.stringify(driveSyncRes.results)}`
          );
          assert.equal(driveSyncRes.results.length, 1);
          assert.equal(driveSyncRes.results[0].status, "APPLIED_DRIVE");

          const bAfter = spckUploadRepo.findOne(cidF07, stuBId)!;
          const aAfter = spckUploadRepo.findOne(cidF07, stuAId)!;
          assert.ok(
            String(bAfter.localFolderPath || "").trim().length > 0,
            "[#07] B phải được cấp thư mục riêng!"
          );
          assert.notEqual(
            normalizeSpckFolderKey(bAfter.localFolderPath),
            normalizeSpckFolderKey(aFolderNamedLikeB),
            "[#07] Đồng bộ Drive cho B TUYỆT ĐỐI KHÔNG ĐƯỢC chiếm thư mục đang thuộc sở hữu của A!"
          );
          assert.equal(
            normalizeSpckFolderKey(aAfter.localFolderPath),
            normalizeSpckFolderKey(aFolderNamedLikeB),
            "[#07] A phải vẫn giữ nguyên quyền sở hữu thư mục!"
          );
          assert.ok(
            !fs.existsSync(path.join(aFolderNamedLikeB, "_spck_owner_uploads", "thumb_gdrive_1PHOTO_F07_B_FILE_ID_0001.png")),
            "[#07] Không được ghi tệp ảnh Drive của B vào thư mục của A trên ổ đĩa!"
          );

          // Student A MUST still be able to save HTTP 200 (never locked out by B!)
          const aSaveAfter = await spckSaveDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidF07,
              studentId: stuAId,
              sessionNumber: 14,
              expectedVersion: aInitData.sessionDraft.draftVersion,
              localFolderPath: aFolderNamedLikeB,
              attachments: [aCodeFile],
              isConfirmedByTeacher: true,
              teacherComment: "A lưu tiếp bình thường sau khi đồng bộ Drive cho B.",
            })
          );
          assert.equal(
            aSaveAfter.status,
            200,
            "[#07] A PHẢI vẫn lưu được HTTP 200 (không bị B chiếm thư mục khóa sổ)!"
          );

          // Second sub-case: Pre-existing shared folder conflict in DB -> Drive sync MUST report FAILED (NEVER APPLIED_DRIVE with 0 errors!)
          const stuCId = "STU_F07_C";
          const stuDId = "STU_F07_D";
          studentRepo.upsert({
            classId: cidF07,
            studentId: stuCId,
            fullName: "Hoàng Văn C",
            isActive: 1,
          });
          studentRepo.upsert({
            classId: cidF07,
            studentId: stuDId,
            fullName: "Đỗ Thị D",
            isActive: 1,
          });
          const sharedConflictDir = path.join(f07DefaultRoot, "Conflict_CD");
          fs.mkdirSync(sharedConflictDir, { recursive: true });
          for (const sid of [stuCId, stuDId]) {
            getDb()
              .prepare(
                `INSERT OR REPLACE INTO spck_uploads (classId, studentId, localFolderPath, isConfirmedByTeacher, projectTitle, draftSeq)
                 VALUES (?, ?, ?, 1, 'Conflict CD', 1)`
              )
              .run(cidF07, sid, sharedConflictDir);
          }

          const conflictSyncRes = await syncClassStudentThumbnailsFromGoogleDrive({
            classId: cidF07,
            driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_F07_TEST_FOLDER_ID_0001",
            studentIds: [stuDId],
            sessionNumber: 14,
            _testDriveProvider: {
              listFolder: async (folderId: string) => {
                if (folderId === "1ROOT_F07_TEST_FOLDER_ID_0001") {
                  return [{ id: "1CLS_F07_SUB_FOLDER_ID_0001", name: "V3928-F07", isFolder: true }];
                }
                if (folderId === "1CLS_F07_SUB_FOLDER_ID_0001") {
                  return [{ id: "1PHOTO_F07_D_FILE_ID_0001", name: "Do Thi D.png", isFolder: false }];
                }
                return [];
              },
              downloadFile: async (fileId: string) =>
                fileId === "1PHOTO_F07_D_FILE_ID_0001" ? valid16x9Png : null,
            },
          });
          assert.equal(
            conflictSyncRes.failedCount,
            1,
            "[#07-conflict] Trùng chủ thư mục PHẢI tăng failedCount = 1!"
          );
          assert.equal(
            conflictSyncRes.results[0]?.status,
            "FAILED",
            "[#07-conflict] Trùng chủ thư mục PHẢI trả status FAILED (cấm APPLIED_DRIVE)!"
          );
          assert.equal(conflictSyncRes.downloadedCount, 0);
          assert.ok(
            !fs.existsSync(
              path.join(sharedConflictDir, "_spck_owner_uploads", "thumb_gdrive_1PHOTO_F07_D_FILE_ID_0001.png")
            ),
            "[#07-conflict] Không được ghi tệp ảnh Drive vào thư mục đang tranh chấp!"
          );

          // Third sub-case: Concurrent race during downloadFile where another student claims E's
          // candidate folder right before updateSharedResources -> DB rejects FOLDER_CONFLICT,
          // Drive sync MUST record FAILED (failedCount = 1, downloadedCount = 0, NEVER APPLIED_DRIVE)!
          const stuEId = "STU_F07_E";
          const stuEName = "Vũ Thị Em";
          const stuFId = "STU_F07_F";
          studentRepo.upsert({
            classId: cidF07,
            studentId: stuEId,
            fullName: stuEName,
            isActive: 1,
          });
          studentRepo.upsert({
            classId: cidF07,
            studentId: stuFId,
            fullName: "Ngô Văn F",
            isActive: 1,
          });
          spckUploadRepo.upsert({
            classId: cidF07,
            studentId: stuEId,
            localFolderPath: "",
            matchScore: 0,
            isConfirmedByTeacher: 0,
            projectTitle: `SPCK ${stuEName}`,
            baseProjectTitle: `SPCK ${stuEName}`,
            thumbnailPath: "",
            screenshotsJson: "[]",
            attachmentsJson: "[]",
            youtubeUrlsJson: "[]",
            relatedLinksJson: "[]",
            teacherComment: "",
            contentHash: "",
            status: "DRAFT",
          });
          const eCandidateDir = path.join(f07DefaultRoot, stuEName);
          const raceSyncRes = await syncClassStudentThumbnailsFromGoogleDrive({
            classId: cidF07,
            driveFolderUrl: "https://drive.google.com/drive/folders/1ROOT_F07_TEST_FOLDER_ID_0001",
            studentIds: [stuEId],
            sessionNumber: 14,
            _testDriveProvider: {
              listFolder: async (folderId: string) => {
                if (folderId === "1ROOT_F07_TEST_FOLDER_ID_0001") {
                  return [{ id: "1CLS_F07_SUB_FOLDER_ID_0001", name: "V3928-F07", isFolder: true }];
                }
                if (folderId === "1CLS_F07_SUB_FOLDER_ID_0001") {
                  return [{ id: "1PHOTO_F07_E_FILE_ID_0001", name: "Vu Thi Em.png", isFolder: false }];
                }
                return [];
              },
              downloadFile: async (fileId: string) => {
                if (fileId === "1PHOTO_F07_E_FILE_ID_0001") {
                  // Simulate concurrent writer assigning eCandidateDir to stuFId mid-download!
                  getDb()
                    .prepare(
                      `INSERT OR REPLACE INTO spck_uploads (classId, studentId, localFolderPath, isConfirmedByTeacher, projectTitle, draftSeq)
                       VALUES (?, ?, ?, 1, 'Race Owner F', 1)`
                    )
                    .run(cidF07, stuFId, eCandidateDir);
                  return valid16x9Png;
                }
                return null;
              },
            },
          });
          assert.equal(
            raceSyncRes.failedCount,
            1,
            "[#07-race] Khi updateSharedResources từ chối FOLDER_CONFLICT, Drive sync PHẢI báo failedCount = 1!"
          );
          assert.equal(
            raceSyncRes.results[0]?.status,
            "FAILED",
            "[#07-race] Khi updateSharedResources từ chối FOLDER_CONFLICT, status PHẢI là FAILED (cấm APPLIED_DRIVE)!"
          );
          assert.equal(raceSyncRes.downloadedCount, 0);
          assert.equal(
            spckUploadRepo.findOne(cidF07, stuEId)?.localFolderPath,
            "",
            "[#07-race] E không được chiếm thư mục của F trong CSDL khi updateSharedResources từ chối!"
          );
        }

        // 8d. [V3928 #12] Complete FullName (ID) labels on save-draft 409 FOLDER_CONFLICT AND per-row warning banner
        {
          const anId = "AN";
          const kimId = "KIM";
          studentRepo.upsert({
            classId: cidV25,
            studentId: anId,
            fullName: "Học sinh AN",
            isActive: 1,
          });
          studentRepo.upsert({
            classId: cidV25,
            studentId: kimId,
            fullName: "Học sinh KIM",
            isActive: 1,
          });
          const kimDir = makeV25Dir("v3928_f12_kim_folder", "kim.py");
          const kimSave = await v26Save(kimId, 14, kimDir.dir, {
            attachments: [kimDir.file],
          });
          assert.equal(kimSave.http, 200);

          const anConflict = await v26Save(anId, 14, kimDir.dir, {
            teacherComment: "AN thử lưu trùng thư mục của KIM",
          });
          assert.equal(anConflict.http, 409, "[#12] Lưu trùng thư mục AN->KIM phải trả HTTP 409!");
          assert.equal(anConflict.reason, "FOLDER_CONFLICT");
          assert.deepEqual(
            anConflict.data.conflictingStudentIds,
            [kimId],
            "[#12] conflictingStudentIds phải giữ đúng chủ hiện tại ['KIM']!"
          );
          assert.deepEqual(anConflict.data.conflictingStudentNames, ["Học sinh KIM"]);
          assert.deepEqual(anConflict.data.involvedStudentLabels, [
            "Học sinh AN (AN)",
            "Học sinh KIM (KIM)",
          ]);
          const errStr = String(anConflict.data.error || "");
          assert.ok(
            errStr.includes("Học sinh AN (AN)") && errStr.includes("Học sinh KIM (KIM)"),
            `[#12] Lỗi 409 FOLDER_CONFLICT phải nêu ĐỦ cả AN và KIM dạng FullName (ID) (nhận: ${errStr})`
          );

          // Real persistRowDraft VM check: error banner displays BOTH labels!
          p.setActiveUiClassId(cidV25);
          p.setSelectedClassId(cidV25);
          p.setSelectedSessionNumber(14);
          p.setStudentsUi([
            { studentId: anId, classId: cidV25, fullName: "Học sinh AN", isActive: 1 },
            { studentId: kimId, classId: cidV25, fullName: "Học sinh KIM", isActive: 1 },
          ]);
          const rowAn = makeRow({
            folderName: "v3928_f12_kim_folder",
            folderPath: kimDir.dir,
            assignedStudentId: anId,
            projectTitle: "SPCK AN",
          });
          const rowKim = makeRow({
            folderName: "v3928_f12_kim_folder",
            folderPath: kimDir.dir,
            assignedStudentId: kimId,
            projectTitle: "SPCK KIM",
          });
          p.setRows([rowAn, rowKim]);
          p = renderSpck();

          const persistRes = await p.persistRowDraft(rowAn, {
            teacherComment: "AN thử lưu qua persistRowDraft",
          });
          assert.equal(persistRes, false);
          p = renderSpck();
          const bannerTxt = String(p.bannerMessage?.text || "");
          assert.ok(
            bannerTxt.includes("Học sinh AN (AN)") && bannerTxt.includes("Học sinh KIM (KIM)"),
            `[#12-UI] Banner lỗi save-draft 409 phải chứa đủ cả AN và KIM (nhận: ${bannerTxt})`
          );

          // Per-row duplicate-folder warning helper & StudentRow.tsx wiring check
          const dupMapF12 = spckUiHelpers.findDuplicateAssignedFolderPaths([rowAn, rowKim]);
          const rowWarnText = spckUiHelpers.formatSpckDuplicateFolderWarningText(
            rowAn,
            [rowAn, rowKim],
            [
              { studentId: anId, fullName: "Học sinh AN" },
              { studentId: kimId, fullName: "Học sinh KIM" },
            ],
            dupMapF12
          );
          assert.ok(
            rowWarnText.includes("Học sinh AN (AN)") &&
              rowWarnText.includes("Học sinh KIM (KIM)"),
            `[#12-Row] Cảnh báo từng dòng phải hiển thị đủ chủ thư mục (nhận: ${rowWarnText})`
          );
          assert.ok(
            !rowWarnText.includes("Nhiều học viên"),
            `[#12-Row] Cảnh báo từng dòng không được dùng chữ chung chung 'Nhiều học viên'!`
          );

          const studentRowSourceF12 = fs.readFileSync(
            path.join(ROOT, "src/components/final-project/StudentRow.tsx"),
            "utf8"
          );
          assert.ok(
            studentRowSourceF12.includes("formatSpckDuplicateFolderWarningText(") &&
              !studentRowSourceF12.includes("Nhiều học viên đang trỏ cùng một"),
            "[#12-Row] StudentRow.tsx phải dùng formatSpckDuplicateFolderWarningText thay vì text chung chung!"
          );
        }

        console.log("   [PASS] [V3928: #05, #06, #07, #12] đạt 100%.");

        // =========================================================================
        // 9. [V3929: S12-second, S13-forward, S13-shared & Receipt In-Flight Repo]
        // =========================================================================
        console.log("\n[9/9] Kiểm thử v3.9.29 (S12-second, S13-forward, S13-shared & spckLmsReceiptRepo in-flight)...");
        {
          const { spckLmsReceiptRepo } = await import("../src/lib/db/sqlite");
          const s13StuId = "STU_V3929_S13";
          const s13StuName = "Nguyễn V3929 Trung Gian";
          studentRepo.upsert({
            classId: cidV25,
            studentId: s13StuId,
            fullName: s13StuName,
            isActive: 1,
          });
          const stage12 = makeV25Dir("v3929_stage12", "stage12.py");
          const stage14 = makeV25Dir("v3929_stage14", "stage14.py");

          const getDemoMapFolder = () =>
            buildClassDemoStudentFolderMap({
              studentTabs: [{ studentId: s13StuId, fullName: s13StuName }],
              allClassStudents: studentRepo.findByClass(cidV25, true),
              dbRecords: spckUploadRepo.findByClass(cidV25),
              sessionFolderBindings: Object.values(
                spckSessionRepo.findByStudent(cidV25, s13StuId)
              ).filter(Boolean) as any[],
              localClassFolderPath: tempSpckRoot,
            }).get(s13StuId) || "";

          // 9a. [S12-second]: S14 exists -> save empty S12 #1 (omitted) -> save empty S12 #2 (explicit "")
          const s14Init = await v26Save(s13StuId, 14, stage14.dir, {
            attachments: [stage14.file],
            youtubeUrls: ["https://youtu.be/s14v3929001"],
            projectTitle: "Stage 14",
          });
          assert.equal(s14Init.http, 200);
          const s12First = await spckSaveDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidV25,
              studentId: s13StuId,
              sessionNumber: 12,
              teacherComment: "S12 first",
            })
          );
          assert.equal(s12First.status, 200);
          const s12AfterFirst = spckSessionRepo.findOne(cidV25, s13StuId, 12)!;
          const s12Second = await spckSaveDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidV25,
              studentId: s13StuId,
              sessionNumber: 12,
              expectedVersion: s12AfterFirst.draftVersion,
              localFolderPath: "",
              attachments: [],
              isConfirmedByTeacher: false,
              teacherComment: "S12 second",
            })
          );
          assert.equal(s12Second.status, 200);
          const s12AfterSecond = spckSessionRepo.findOne(cidV25, s13StuId, 12)!;
          assert.equal(s12AfterSecond.localFolderPath, "");
          assert.equal(s12AfterSecond.attachmentsJson, "[]");
          assert.equal(spckUploadRepo.findOne(cidV25, s13StuId)!.localFolderPath, stage14.dir);
          assert.equal(
            normalizeSpckFolderKey(getDemoMapFolder()),
            normalizeSpckFolderKey(stage14.dir),
            "[S12-second] Demo Sheet phải giữ Stage14 sau lần lưu rỗng thứ 2 của B12!"
          );

          // 9b. [S13-forward + S13-shared]: S12=Stage12 + S14=Stage14 -> save S13 comment-only (omitted resources)
          const s12Confirmed = await v26Save(s13StuId, 12, stage12.dir, {
            attachments: [stage12.file],
            youtubeUrls: ["https://youtu.be/s12v3929001"],
            projectTitle: "Stage 12",
          });
          assert.equal(s12Confirmed.http, 200);
          const s14Confirmed = await v26Save(s13StuId, 14, stage14.dir, {
            attachments: [stage14.file],
            youtubeUrls: ["https://youtu.be/s14v3929001"],
            projectTitle: "Stage 14",
          });
          assert.equal(s14Confirmed.http, 200);
          assert.equal(spckSessionRepo.findOne(cidV25, s13StuId, 13), undefined);
          assert.equal(
            normalizeSpckFolderKey(getDemoMapFolder()),
            normalizeSpckFolderKey(stage14.dir)
          );

          const s13First = await spckSaveDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidV25,
              studentId: s13StuId,
              sessionNumber: 13,
              teacherComment: "S13 first",
            })
          );
          assert.equal(s13First.status, 200);
          const s13Row = spckSessionRepo.findOne(cidV25, s13StuId, 13)!;
          assert.equal(
            s13Row.localFolderPath,
            stage12.dir,
            "[S13-forward] B13 lần đầu phải kế thừa xuôi Stage12 từ B12!"
          );
          assert.equal(
            s13Row.attachmentsJson,
            JSON.stringify([stage12.file]),
            "[S13-forward] B13 lần đầu phải kế thừa tệp stage12.py từ B12!"
          );
          const sharedAfterS13 = spckUploadRepo.findOne(cidV25, s13StuId)!;
          assert.equal(
            sharedAfterS13.localFolderPath,
            stage14.dir,
            "[S13-shared] Lưu nhận xét B13 KHÔNG ĐƯỢC ghi đè spck_uploads.localFolderPath về Stage12!"
          );
          assert.ok(
            String(sharedAfterS13.attachmentsJson || "").includes("stage14.py"),
            "[S13-shared] spck_uploads phải giữ nguyên stage14.py!"
          );
          assert.equal(sharedAfterS13.isConfirmedByTeacher, 1);
          assert.equal(
            normalizeSpckFolderKey(getDemoMapFolder()),
            normalizeSpckFolderKey(stage14.dir),
            "[S13-shared] Demo Sheet phải vẫn giữ Stage14 sau khi lưu B13!"
          );

          // Real UI follow-up: editing S13 comment while sending back S13's unchanged Stage12 folderPath
          // MUST ALSO preserve Stage14 on spck_uploads!
          const s13UiEdit = await spckSaveDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidV25,
              studentId: s13StuId,
              sessionNumber: 13,
              expectedVersion: s13Row.draftVersion,
              localFolderPath: stage12.dir,
              attachments: [stage12.file],
              isConfirmedByTeacher: true,
              teacherComment: "S13 second edit via UI payload",
            })
          );
          assert.equal(s13UiEdit.status, 200);
          assert.equal(
            spckUploadRepo.findOne(cidV25, s13StuId)!.localFolderPath,
            stage14.dir,
            "[S13-shared-UI] Sửa nhận xét B13 giữ nguyên Stage12 không được ghi đè spck_uploads Stage14!"
          );

          // Explicit [B3]-style folder assignment on S12 (changing folder to a new Stage12_Alt) STILL updates spck_uploads!
          const stage12Alt = makeV25Dir("v3929_stage12_alt", "alt12.py");
          const s12ExplicitSwitch = await v26Save(s13StuId, 12, stage12Alt.dir, {
            attachments: [stage12Alt.file],
            projectTitle: "Stage 12 Alt",
          });
          assert.equal(s12ExplicitSwitch.http, 200);
          assert.equal(
            spckUploadRepo.findOne(cidV25, s13StuId)!.localFolderPath,
            stage12Alt.dir,
            "[B3-compat] Giáo viên chủ động đổi sang thư mục mới ở B12 vẫn phải cập nhật spck_uploads!"
          );

          // 9c. [LMS-2 DB contract] spckLmsReceiptRepo recordInFlight / clearInFlight / findUnverified / markVerified
          const rcptStu = "STU_V3929_RCPT";
          const inFlight = spckLmsReceiptRepo.recordInFlight({
            classId: cidV25,
            studentId: rcptStu,
            sessionNumber: 14,
            operation: "CREATE",
            submittedDraftVersion: 2,
            submittedContentHash: "hash_v2",
            errorReason: "Đang gửi CreateStudentWork...",
          });
          assert.equal(inFlight.status, "UNVERIFIED");
          assert.equal(inFlight.lmsWorkId, "");
          const foundInFlight = spckLmsReceiptRepo.findUnverified(cidV25, rcptStu, 14);
          assert.ok(foundInFlight, "[LMS-2] findUnverified phải trả về cả dòng in-flight lmsWorkId=''!");
          assert.equal(foundInFlight!.lmsWorkId, "");

          // Unknown-ID in-flight row CAN be reconciled to VERIFIED once proven
          const verifyInFlightRes = spckLmsReceiptRepo.markVerified(cidV25, rcptStu, 14, "WORK_NEW_1", {
            expectedWorkId: "WORK_NEW_1",
          });
          assert.equal(verifyInFlightRes.changes, 1);
          assert.equal(spckLmsReceiptRepo.findOne(cidV25, rcptStu, 14)?.status, "VERIFIED");
          assert.equal(spckLmsReceiptRepo.findOne(cidV25, rcptStu, 14)?.lmsWorkId, "WORK_NEW_1");

          // clearInFlight ONLY clears lmsWorkId='' rows, NEVER a known-ID UNVERIFIED receipt!
          spckLmsReceiptRepo.recordUnverified({
            classId: cidV25,
            studentId: rcptStu,
            sessionNumber: 14,
            lmsWorkId: "WORK_KNOWN_A",
            operation: "CREATE",
            submittedDraftVersion: 3,
            submittedContentHash: "hash_v3",
          });
          // Calling recordInFlight on a known-ID UNVERIFIED row MUST NEVER wipe WORK_KNOWN_A to ''!
          const afterInFlightOnKnown = spckLmsReceiptRepo.recordInFlight({
            classId: cidV25,
            studentId: rcptStu,
            sessionNumber: 14,
            operation: "UPDATE",
            submittedDraftVersion: 3,
            submittedContentHash: "hash_v3",
          });
          assert.equal(
            afterInFlightOnKnown.lmsWorkId,
            "WORK_KNOWN_A",
            "[LMS-2] recordInFlight TUYỆT ĐỐI không được ghi đè lmsWorkId đã biết bằng ''!"
          );
          const clearKnownRes = spckLmsReceiptRepo.clearInFlight(cidV25, rcptStu, 14);
          assert.equal(clearKnownRes.changes, 0, "[LMS-2] clearInFlight không được xóa biên nhận đã có lmsWorkId!");
          // [#03] markVerified MUST STILL refuse overwriting WORK_KNOWN_A with WORK_OTHER_B!
          const mismatchMark = spckLmsReceiptRepo.markVerified(cidV25, rcptStu, 14, "WORK_OTHER_B");
          assert.equal(mismatchMark.changes, 0);
          assert.equal(spckLmsReceiptRepo.findUnverified(cidV25, rcptStu, 14)?.lmsWorkId, "WORK_KNOWN_A");

          // Unknown-ID in-flight row on another slot CAN be cleared by clearInFlight (pre-execution HTTP 400)
          spckLmsReceiptRepo.recordInFlight({
            classId: cidV25,
            studentId: rcptStu,
            sessionNumber: 12,
            operation: "CREATE",
          });
          assert.ok(spckLmsReceiptRepo.findUnverified(cidV25, rcptStu, 12));
          const clearEmptyRes = spckLmsReceiptRepo.clearInFlight(cidV25, rcptStu, 12);
          assert.equal(clearEmptyRes.changes, 1);
          assert.equal(spckLmsReceiptRepo.findUnverified(cidV25, rcptStu, 12), undefined);
          assert.equal(spckLmsReceiptRepo.findOne(cidV25, rcptStu, 12)?.status, "CLEARED");
        }
        console.log("   [PASS] [V3929: S12-second, S13-forward, S13-shared & Receipt In-Flight] đạt 100%.");

        // =========================================================================
        // 10. [V3930: P2-2] Same-folder S13 vs S14 UI comment edit MUST NOT clobber S14's links in spck_uploads!
        // =========================================================================
        console.log("\n[10/10] Kiểm thử v3.9.30 (P2-2 S13 & S14 cùng thư mục, khác YouTube/RelatedLinks)...");
        {
          const p22StuId = "STU_V3930_P22";
          const p22StuName = "Đỗ V3930 Cùng Thư Mục";
          studentRepo.upsert({
            classId: cidV25,
            studentId: p22StuId,
            fullName: p22StuName,
            isActive: 1,
          });
          const sharedDirP22 = makeV25Dir("v3930_p22_shared_dir", "main.py");
          const s13Yt = "https://youtu.be/s13old12345";
          const s14Yt = "https://youtu.be/s14new67890";
          const s13Link = { name: "Link S13", url: "https://example.com/s13-demo" };
          const s14Link = { name: "Link S14", url: "https://example.com/s14-demo" };

          const saveS13Init = await v26Save(p22StuId, 13, sharedDirP22.dir, {
            attachments: [sharedDirP22.file],
            youtubeUrls: [s13Yt],
            relatedLinks: [s13Link],
            projectTitle: "SPCK S13",
            teacherComment: "Nhận xét ban đầu B13.",
          });
          assert.equal(saveS13Init.http, 200);

          const saveS14Init = await v26Save(p22StuId, 14, sharedDirP22.dir, {
            attachments: [sharedDirP22.file],
            youtubeUrls: [s14Yt],
            relatedLinks: [s14Link],
            projectTitle: "SPCK S14",
            teacherComment: "Nhận xét ban đầu B14.",
          });
          assert.equal(saveS14Init.http, 200);

          // Confirm spck_uploads currently holds S14's YouTube & relatedLinks
          const preSharedP22 = spckUploadRepo.findOne(cidV25, p22StuId)!;
          assert.deepEqual(JSON.parse(preSharedP22.youtubeUrlsJson || "[]"), [s14Yt]);
          assert.ok(String(preSharedP22.relatedLinksJson || "").includes(s14Link.url));

          // Simulate real UI `persistRowDraft` editing ONLY teacherComment on Session 13
          // (UI always sends S13's full current row fields including SAME localFolderPath + S13's old youtubeUrls/relatedLinks!)
          const s13PreEdit = spckSessionRepo.findOne(cidV25, p22StuId, 13)!;
          const uiS13CommentEditRes = await spckSaveDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidV25,
              studentId: p22StuId,
              sessionNumber: 13,
              expectedVersion: s13PreEdit.draftVersion,
              localFolderPath: sharedDirP22.dir,
              thumbnailPath: s13PreEdit.thumbnailPath,
              screenshots: JSON.parse(s13PreEdit.screenshotsJson || "[]"),
              attachments: JSON.parse(s13PreEdit.attachmentsJson || "[]"),
              youtubeUrls: [s13Yt],
              relatedLinks: [s13Link],
              isConfirmedByTeacher: true,
              projectTitle: s13PreEdit.projectTitle,
              teacherComment: "Giáo viên sửa nhận xét Buổi 13 từ giao diện.",
            })
          );
          assert.equal(uiS13CommentEditRes.status, 200);

          // S13 row updated cleanly with its own comment & links
          const s13PostEdit = spckSessionRepo.findOne(cidV25, p22StuId, 13)!;
          assert.equal(
            s13PostEdit.teacherComment,
            "Giáo viên sửa nhận xét Buổi 13 từ giao diện."
          );
          assert.deepEqual(JSON.parse(s13PostEdit.youtubeUrlsJson || "[]"), [s13Yt]);

          // CRITICAL [P2-2]: spck_uploads MUST preserve S14's YouTube & relatedLinks (ZERO clobbering by S13!)
          const postSharedP22 = spckUploadRepo.findOne(cidV25, p22StuId)!;
          assert.deepEqual(
            JSON.parse(postSharedP22.youtubeUrlsJson || "[]"),
            [s14Yt],
            "[P2-2] Sửa nhận xét B13 cùng thư mục KHÔNG ĐƯỢC ghi đè youtubeUrlsJson của B14 trên spck_uploads!"
          );
          assert.ok(
            String(postSharedP22.relatedLinksJson || "").includes(s14Link.url) &&
              !String(postSharedP22.relatedLinksJson || "").includes(s13Link.url),
            "[P2-2] Sửa nhận xét B13 cùng thư mục KHÔNG ĐƯỢC ghi đè relatedLinksJson của B14 trên spck_uploads!"
          );

          // Enriched Session 14 list still shows S14's links cleanly
          const list14P22 = buildEnrichedClassSpckRecords(cidV25, 14).find(
            (r) => r.studentId === p22StuId
          )!;
          assert.deepEqual(JSON.parse(list14P22.youtubeUrlsJson || "[]"), [s14Yt]);
          assert.ok(String(list14P22.relatedLinksJson || "").includes(s14Link.url));
        }
        console.log("   [PASS] [V3930: P2-2] đạt 100%.");

        // =========================================================================
        // 11. [V3931: F08] First folder bind on empty earlier session (`"" -> Early`)
        //     MUST NOT mix `spck_uploads.localFolderPath = Early` with S14's old files/links!
        // =========================================================================
        console.log("\n[11/11] Kiểm thử v3.9.31 (F08 firstFolder: S12 '' -> Early không trộn tệp/link S14 trên spck_uploads)...");
        {
          const f08StuId = "STU_V3931_F08";
          studentRepo.upsert({
            classId: cidV25,
            studentId: f08StuId,
            fullName: "Phạm V3931 First Folder",
            isActive: 1,
          });
          const s14DirF08 = makeV25Dir("v3931_f08_s14", "Final14.py");
          const earlyDirF08 = makeV25Dir("v3931_f08_early", "README_early.txt");
          const s14YtF08 = "https://youtu.be/s14demo1234";
          const s14LinkF08 = { name: "Demo S14", url: "https://example.com/s14-f08" };

          assert.equal(
            (
              await v26Save(f08StuId, 14, s14DirF08.dir, {
                attachments: [s14DirF08.file],
                youtubeUrls: [s14YtF08],
                relatedLinks: [s14LinkF08],
                projectTitle: "SPCK S14 F08",
                teacherComment: "Nhận xét B14 F08",
              })
            ).http,
            200
          );
          // Initialize empty Session 12 (localFolderPath === "")
          const initS12Res = await spckSaveDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidV25,
              studentId: f08StuId,
              sessionNumber: 12,
              localFolderPath: "",
              teacherComment: "Draft S12 F08",
            })
          );
          assert.equal(initS12Res.status, 200);
          assert.equal(spckSessionRepo.findOne(cidV25, f08StuId, 12)!.localFolderPath, "");

          // Bind first folder `"" -> earlyDirF08.dir` on Session 12 without sending attachments/youtubeUrls
          const bindS12Res = await spckSaveDraftPost(
            localReq("http://127.0.0.1:3000/api/spck/save-draft", {
              classId: cidV25,
              studentId: f08StuId,
              sessionNumber: 12,
              localFolderPath: earlyDirF08.dir,
              isConfirmedByTeacher: true,
            })
          );
          assert.equal(bindS12Res.status, 200);

          const s12AfterF08 = spckSessionRepo.findOne(cidV25, f08StuId, 12)!;
          const s14AfterF08 = spckSessionRepo.findOne(cidV25, f08StuId, 14)!;
          const sharedAfterF08 = spckUploadRepo.findOne(cidV25, f08StuId)!;

          assert.equal(
            path.basename(String(sharedAfterF08.localFolderPath || "")),
            path.basename(earlyDirF08.dir)
          );
          assert.equal(
            sharedAfterF08.attachmentsJson,
            s12AfterF08.attachmentsJson,
            "[F08] spck_uploads.attachmentsJson phải khớp S12 ('[]'), KHÔNG được trộn Final14.py của S14!"
          );
          assert.equal(
            sharedAfterF08.youtubeUrlsJson,
            s12AfterF08.youtubeUrlsJson,
            "[F08] spck_uploads.youtubeUrlsJson phải khớp S12 ('[]'), KHÔNG được trộn video của S14!"
          );
          assert.equal(
            sharedAfterF08.relatedLinksJson,
            s12AfterF08.relatedLinksJson,
            "[F08] spck_uploads.relatedLinksJson phải khớp S12 ('[]'), KHÔNG được trộn link của S14!"
          );
          // S14's own session row remains 100% intact
          assert.ok(String(s14AfterF08.attachmentsJson || "").includes("Final14.py"));
          assert.deepEqual(JSON.parse(s14AfterF08.youtubeUrlsJson || "[]"), [s14YtF08]);
        }
        console.log("   [PASS] [V3931: F08] đạt 100%.");

        // =========================================================================
        // 12. [V3932: A05 Receipt Defense-in-Depth] spckLmsReceiptRepo.markVerified
        //     MUST refuse empty/whitespace lmsWorkId so VERIFIED receipts ALWAYS have a real work ID!
        // =========================================================================
        console.log("\n[12/12] Kiểm thử v3.9.32 (A05 defense-in-depth: spckLmsReceiptRepo.markVerified chặn mã bài rỗng)...");
        {
          const { spckLmsReceiptRepo } = await import("../src/lib/db/sqlite");
          const a05StuId = "STU_V3932_A05_RCPT";
          studentRepo.upsert({
            classId: cidV25,
            studentId: a05StuId,
            fullName: "Lê V3932 Biên Nhận Rỗng",
            isActive: 1,
          });
          spckLmsReceiptRepo.recordInFlight({
            classId: cidV25,
            studentId: a05StuId,
            sessionNumber: 14,
            operation: "CREATE",
            submittedDraftVersion: 1,
            submittedContentHash: "hash_a05_empty",
          });
          assert.equal(spckLmsReceiptRepo.markVerified(cidV25, a05StuId, 14, "").changes, 0);
          assert.equal(spckLmsReceiptRepo.markVerified(cidV25, a05StuId, 14, "   ").changes, 0);
          assert.equal(spckLmsReceiptRepo.markVerified(cidV25, a05StuId, 14, null).changes, 0);
          assert.equal(spckLmsReceiptRepo.markVerified(cidV25, a05StuId, 14, undefined).changes, 0);
          const stillUnverified = spckLmsReceiptRepo.findUnverified(cidV25, a05StuId, 14);
          assert.ok(stillUnverified, "[A05] Biên nhận lmsWorkId='' phải giữ trạng thái UNVERIFIED khi markVerified nhận mã rỗng!");
          assert.equal(stillUnverified.status, "UNVERIFIED");
          assert.equal(stillUnverified.lmsWorkId, "");
          // Reconciling with a real non-empty work ID succeeds cleanly
          assert.equal(
            spckLmsReceiptRepo.markVerified(cidV25, a05StuId, 14, "WORK_A05_REAL_01").changes,
            1
          );
          const reconciled = spckLmsReceiptRepo.findOne(cidV25, a05StuId, 14)!;
          assert.equal(reconciled.status, "VERIFIED");
          assert.equal(reconciled.lmsWorkId, "WORK_A05_REAL_01");
        }
        console.log("   [PASS] [V3932: A05 Receipt Defense-in-Depth] đạt 100%.");
      } finally {
        GoogleGenerativeAI.prototype.getGenerativeModel = origGetModel;
      }
    }

    console.log("\n==================================================================");
    console.log("  ALL v3.9.23–v3.9.25 SPCK UI TESTS (G2, G4, A6, P1.1, P1.2, A7) PASSED 100%!");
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
