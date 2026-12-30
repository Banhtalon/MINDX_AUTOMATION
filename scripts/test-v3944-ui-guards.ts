/**
 * Isolated UI Guards Test Suite (v3.9.44)
 * Runs 100% inside os.tmpdir() with ZERO writes to production data/ or protected files.
 * Uses real esbuild-transpiled JSX rendering of `src/app/session-comments/page.tsx` (NO brittle line-slicing!).
 *
 * Covers:
 * - Suite 1 (UI-1a): `OK` cache -> `AMBIGUOUS_COLUMNS` (and empty-part2 `NEEDS_REVIEW`) live fetch:
 *     - Non-manual mode: IMMEDIATELY purges stale Part 2 from `zalo-broadcast-textarea` & `copy-zalo-btn` output.
 *     - Manual-edited mode: keeps 100% of teacher's manual edits + renders `zalo-stale-btvn-warning` amber alert.
 * - Suite 2 (UI-1b): `OK` cache -> `NO_HOMEWORK_ASSIGNED` live fetch:
 *     - Non-manual mode: IMMEDIATELY purges stale Part 2 from `zalo-broadcast-textarea` & `copy-zalo-btn` output.
 *     - Manual-edited mode: keeps teacher's manual text + renders `zalo-stale-btvn-warning` when Part 2 exists;
 *       clears warning on session switch.
 * - Suite 3 (UI-3): Clicking `✕ Bỏ Phần 2` (`clear-zalo-part2-btn`) when Part 1 was manually edited:
 *     - Verbatim match: strips ONLY Part 2, keeps 100% of manual Part 1 AND Part 3, keeps `isZaloManuallyEdited = true`.
 *     - Modified Part 2 body with standard heading `📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:`: strips up to next major heading.
 *     - Heavily hand-edited boundary (unrecognized heading): NEVER wipes manual Part 1, shows guidance toast.
 *     - Non-manual mode: cleanly rebuilds auto template without Part 2.
 *     - Shared Zalo builder in `session-comments/page.tsx` preserves Owner Decision #1 (`"ổn định đầu giờ tốt"`).
 * - Suite 4 (UI-2): Typing new text while `✓ Áp dụng` (`handleApplyQuickFixProposal`) is in flight:
 *     - Preserves newly typed text in React state after HTTP 200 resolves (NEVER overwrites with `prop.proposal`).
 *     - Updates `studentServerMetaRef` cleanly to new server `rowVer` and pending debounced save commits teacher's text.
 * - Suite 5 (UI-4 client half): `409 Conflict` on `handleApplyQuickFixProposal`:
 *     - Keeps `studentServerMetaRef` pinned at Tab A's loaded `rowVer: 1` (NEVER adopts Tab B's `rowVer: 2`!).
 *     - Marks `quickFixServerConflictRef[studentId] = true` so retrying Quick Fix without reload is BLOCKED
 *       (0 forged `expectedRowVer: 2` calls!), keeps Tab A text untouched & Tab B SQLite intact.
 *     - Reloading via `loadClassData` clears conflict flag, loads Tab B's fresh state + `rowVer: 2`, and allows clean retry.
 * - Suite 6 (OCR `needsReviewStudents` display):
 *     - `handleUploadBtvnImage` reads `json.data.needsReviewStudents` and renders duplicate full names / off-roster
 *       OCR items in real JSX `[data-testid="btvn-preview-needs-review"]` without auto-overwriting Zalo text.
 * - Suite 7 (Full Combined E2E `UI-4` Two-Tab SQLite Test):
 *     - Two real rendered `session-comments/page.tsx` tabs (Tab A & Tab B) + real `list` + real `generate-ai`
 *       (`mode: "quick_fix"`) + real `save-draft` (`applyAiProposal: true`) + real SQLite DB in `os.tmpdir()`:
 *       Tab A requests quick-fix (`rowVer: 1`) -> Tab B saves `"Bản B mới của GV"` (`rowVer: 2`) -> Tab A applies
 *       -> real `HTTP 409` -> Tab A retries quick-fix WITHOUT reloading -> STILL blocked cleanly (both client guard
 *       and server-side `generate-ai` 409 `ROW_VERSION_CONFLICT` / `DRAFT_CONTENT_CONFLICT` with 0 Gemini calls)
 *       -> `"Bản B mới của GV"` in SQLite is 100% preserved -> after Tab A reloads fresh server data (`rowVer: 2`
 *       + Tab B's text), quick-fix + apply succeeds cleanly (`rowVer: 3`).
 * - Suite 8 (OCR Route `POST /api/session-comments/zalo-btvn-image` E2E):
 *     - Verifies route exports ONLY `POST` (0 non-route exports), confirms `data.needsReviewStudents` carries
 *       `DUPLICATE_FULL_NAME_IN_CLASS` and `NOT_ON_CLASS_ROSTER` while `data.part2Text` excludes them, and verifies
 *       live wiring from `page.tsx` `handleUploadBtvnImage` -> real route -> `[data-testid="btvn-preview-needs-review"]`.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

const req = createRequire(import.meta.url);
const esbuild: any = req("esbuild");

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

interface VNode {
  type: any;
  props: Record<string, any>;
  children: any[];
}

function flattenChildren(items: any[], out: any[] = []): any[] {
  for (const item of items) {
    if (item === null || item === undefined || typeof item === "boolean") continue;
    if (Array.isArray(item)) {
      flattenChildren(item, out);
    } else {
      out.push(item);
    }
  }
  return out;
}

function createVElement(type: any, props: any, ...rawChildren: any[]): VNode {
  const children = flattenChildren(rawChildren);
  return {
    type,
    props: { ...(props || {}), children },
    children,
  };
}

function isVNode(node: any): node is VNode {
  return Boolean(node && typeof node === "object" && "type" in node && "props" in node);
}

function findAllNodes(node: any, predicate: (n: VNode) => boolean, acc: VNode[] = []): VNode[] {
  if (!isVNode(node)) return acc;
  if (predicate(node)) acc.push(node);
  for (const child of node.children || []) {
    findAllNodes(child, predicate, acc);
  }
  return acc;
}

function findByTestId(tree: any, testId: string): VNode | undefined {
  return findAllNodes(tree, (n) => n.props?.["data-testid"] === testId)[0];
}

function getTextContent(node: any): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(getTextContent).join("");
  if (isVNode(node)) return (node.children || []).map(getTextContent).join("");
  return "";
}

function createMockStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
    removeItem(key: string) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
  };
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

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3944-ui-guards-"));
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
  if (!process.env.GEMINI_API_KEY || process.env.GEMINI_API_KEY === "your_gemini_api_key_here") {
    process.env.GEMINI_API_KEY = "TEST_DUMMY_V3944_KEY";
  }

  const { GoogleGenerativeAI } = await import("@google/generative-ai");
  const sqliteMod = await import("../src/lib/db/sqlite");
  const jsonConfigMod = await import("../src/lib/db/json-config");
  const zaloMod = await import("../src/lib/zalo/zalo-summary");
  const qcGuardMod = await import("../src/lib/comments/comment-qc-guard");
  const quickTagMod = await import("../src/lib/quick-tags");
  const cpCompMod = await import("../src/lib/checkpoint/checkpoint-competency");
  const lmsClassUrlMod = await import("../src/lib/lms/lms-class-url");
  const hwCompMod = await import("../src/lib/report-card/homework-completion-helpers");
  const zaloRichMod = await import("../src/lib/zalo/zalo-rich-text");
  const courseProgMod = await import("../src/lib/curriculum/course-progression");
  const { GET: listGET } = await import("../src/app/api/session-comments/list/route");
  const { POST: saveDraftPOST } = await import("../src/app/api/session-comments/save-draft/route");
  const { POST: generateAiPOST } = await import("../src/app/api/session-comments/generate-ai/route");
  const zaloBtvnImageRouteMod = await import("../src/app/api/session-comments/zalo-btvn-image/route");
  const { POST: zaloBtvnImagePOST } = zaloBtvnImageRouteMod;
  const { CommentGenerator } = await import("../src/lib/gemini/comment-generator");

  const { classSessionRepo, closeDb, sessionFeedbackRepo, studentRepo } = sqliteMod;
  const { saveCoursesSyllabus, saveQuickTags, saveRunningClasses, saveZaloTemplates } =
    jsonConfigMod;
  const origQuickFixFn = CommentGenerator.generateQuickFixProposal.bind(CommentGenerator);

  const pagePath = path.resolve(repoRoot, "src/app/session-comments/page.tsx");
  const pageSource = fs.readFileSync(pagePath, "utf8").replaceAll("\r\n", "\n");
  const marker = '\n  return (\n    <div className="space-y-6">';
  assert.equal(
    pageSource.includes(marker),
    true,
    "session-comments/page.tsx must keep canonical return marker"
  );

  // Instrument once to expose live state/refs alongside real rendered JSX tree
  const instrumentedSource = pageSource.replace(
    marker,
    `\n  (globalThis as any).__scApi = {
    classCode, classId, setClassCode, setClassId,
    sessions, setSessions, selectedSessionId, setSelectedSessionId,
    students, setStudents, syllabusList, setSyllabusList,
    zaloBroadcastText, setZaloBroadcastText,
    zaloBtvnPart2Text, setZaloBtvnPart2Text,
    isZaloManuallyEdited, setIsZaloManuallyEdited,
    btvnPreview, setBtvnPreview,
    btvnCacheMissBanner, btvnStaleCopyWarning,
    quickFixProposals, statusMessage,
    studentServerMetaRef, quickFixServerConflictRef, studentEditVersionRef,
    loadClassData, buildAutoZaloBroadcastText,
    handleTextEdit, handleNoteChange,
    handleRequestAiQuickFix, handleApplyQuickFixProposal, handleDiscardQuickFixProposal,
    handleFetchBtvnFromLms, handleUploadBtvnImage, handleConfirmAttachBtvnPreview,
    handleClearZaloPart2, copyToClipboard,
    flushPendingDraftSave, flushAllPendingDraftSaves,
  };\n${marker}`
  );

  const transpiled: string = esbuild.transformSync(instrumentedSource, {
    loader: "tsx",
    jsx: "transform",
    format: "cjs",
    target: "es2022",
    sourcefile: "page.tsx",
  }).code;

  function createRenderedPageHarness(opts: {
    fetchImpl: (url: string, init?: any) => Promise<any>;
    localStorage?: ReturnType<typeof createMockStorage> | null;
    clipboardImpl?: { writeText: (txt: string) => Promise<void> };
    fileReaderResult?: string;
    debounceMs?: number;
  }) {
    const slots: any[] = [];
    const effects: any[] = [];
    let cursor = 0;
    let dirty = true;
    let pendingEffects: Array<() => void> = [];
    let lastTree: VNode | null = null;

    const ReactStub = {
      Fragment: Symbol("Fragment"),
      createElement: createVElement,
      useState(initial: any) {
        const i = cursor++;
        if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
        return [
          slots[i],
          (value: any) => {
            const next = typeof value === "function" ? value(slots[i]) : value;
            if (!Object.is(next, slots[i])) {
              slots[i] = next;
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

    const IconStub = (name: string) => (props: any) =>
      createVElement("svg", { ...props, "data-icon": name });
    const lucideProxy = new Proxy(
      {},
      {
        get(_t, prop: string) {
          return IconStub(String(prop));
        },
      }
    );

    const moduleRegistry: Record<string, any> = {
      react: { __esModule: true, default: ReactStub, ...ReactStub },
      "next/link": {
        __esModule: true,
        default: (props: any) => createVElement("a", props, ...(props?.children || [])),
      },
      "lucide-react": lucideProxy,
      "@/components/class-picker": {
        ClassPicker: (props: any) =>
          createVElement("div", { "data-testid": "class-picker-stub", ...props }),
      },
      "@/lib/lms/lms-class-url": lmsClassUrlMod,
      "@/lib/zalo/zalo-summary": zaloMod,
      "@/lib/zalo/zalo-rich-text": zaloRichMod,
      "@/lib/curriculum/course-progression": courseProgMod,
      "@/components/syllabus-qr-modal": {
        SyllabusQrModal: (props: any) =>
          props?.open ? createVElement("div", { "data-testid": "syllabus-qr-modal-stub", ...props }) : null,
      },
      "@/components/student-progress-drawer": {
        StudentProgressDrawer: (props: any) =>
          props?.open ? createVElement("div", { "data-testid": "student-progress-drawer-stub", ...props }) : null,
      },
      "@/lib/comments/comment-qc-guard": qcGuardMod,
      "@/lib/quick-tags": quickTagMod,
      "@/lib/checkpoint/checkpoint-competency": cpCompMod,
      "@/lib/report-card/homework-completion-helpers": hwCompMod,
    };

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

    const mockWindow =
      opts.localStorage === null
        ? undefined
        : {
            localStorage: opts.localStorage || createMockStorage(),
            location: { search: "" },
          };

    const modObj: any = { exports: {} };
    const sandbox: any = {
      exports: modObj.exports,
      module: modObj,
      require: (id: string) => {
        if (id in moduleRegistry) return moduleRegistry[id];
        throw new Error(`Unexpected require in page harness: ${id}`);
      },
      React: ReactStub,
      window: mockWindow,
      document: mockWindow ? {} : undefined,
      navigator: opts.clipboardImpl ? { clipboard: opts.clipboardImpl } : undefined,
      FileReader: MockFileReader,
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
      URLSearchParams,
      encodeURIComponent,
      decodeURIComponent,
      setTimeout,
      clearTimeout,
      fetch: opts.fetchImpl,
      __MINDX_DEBOUNCE_MS__: opts.debounceMs ?? 0,
    };

    vm.createContext(sandbox);
    vm.runInContext(transpiled, sandbox);
    const Component = modObj.exports.default;
    assert.equal(typeof Component, "function", "Default export SessionCommentsPage must be a function");

    const flush = async (maxRounds = 18) => {
      for (let round = 0; round < maxRounds; round++) {
        await new Promise((r) => setImmediate(r));
        if (dirty) {
          dirty = false;
          cursor = 0;
          lastTree = Component();
          const jobs = pendingEffects;
          pendingEffects = [];
          for (const fn of jobs) {
            fn();
          }
        }
      }
      return lastTree;
    };

    return {
      flush,
      getApi: () => sandbox.__scApi,
      getTree: () => lastTree,
    };
  }

  try {
    console.log("=== BẮT ĐẦU KIỂM THỬ CÔ LẬP v3.9.44 (UI GUARDS: UI-1a/1b, UI-2, UI-3, UI-4 & OCR) ===");

    saveQuickTags([
      {
        category: "regular_coding",
        categoryName: "Lập trình",
        track: "coding",
        tags: [
          { id: "code_good", label: "✅ Tiếp thu tốt", sentiment: "positive", role: "good", hint: "Tiếp thu tốt" },
        ],
      },
    ]);
    saveZaloTemplates([]);
    saveCoursesSyllabus([
      {
        courseCode: "PTA",
        courseName: "Python App Basic",
        description: "PTA",
        studyMaterialsUrl: "https://drive.google.com/drive/folders/PTA-V3944-Materials",
        studyMaterialsLabel: "Slide & Tài liệu PTA",
        sessions: [
          {
            sessionNumber: 2,
            topic: "Cấu trúc rẽ nhánh if-else",
            keyKnowledge: ["Câu lệnh điều kiện if/elif/else"],
            homeworkBrief: "Hoàn thành 2 bài tập rẽ nhánh",
          },
          {
            sessionNumber: 3,
            topic: "Vòng lặp For trong Python",
            keyKnowledge: ["Vòng lặp for và hàm range()"],
            homeworkBrief: "Hoàn thành 2 bài thực hành vòng lặp",
          },
          {
            sessionNumber: 4,
            topic: "Hàm và tham số trong Python",
            keyKnowledge: ["Định nghĩa hàm với def"],
            homeworkBrief: "Thực hành viết hàm",
          },
        ],
      },
    ]);
    saveRunningClasses([
      {
        classCode: "VT-C4K-PTA44",
        courseName: "PTA44",
        status: "Running",
        startDate: "01/12/2026",
        endDate: "01/04/2027",
      },
    ]);

    const cls = "VT-C4K-PTA44";
    const sess2 = `${cls}_SESS_02`;
    const sess3 = `${cls}_SESS_03`;
    classSessionRepo.upsert({
      classId: cls,
      className: cls,
      sessionId: sess2,
      sessionNumber: 2,
      topic: "Cấu trúc rẽ nhánh if-else",
      date: "10/12/2026",
    });
    classSessionRepo.upsert({
      classId: cls,
      className: cls,
      sessionId: sess3,
      sessionNumber: 3,
      topic: "Vòng lặp For trong Python",
      date: "17/12/2026",
    });
    for (const [sid, fullName] of [
      ["ST_UI2", "Nguyễn Minh An"],
      ["ST_UI4", "Trần Gia Bảo"],
    ] as const) {
      studentRepo.upsert({
        studentId: sid,
        classId: cls,
        fullName,
        isActive: 1,
      });
    }

    // =========================================================================
    // [SUITE 1] UI-1a: OK cache -> AMBIGUOUS_COLUMNS / empty-part2 NEEDS_REVIEW
    // =========================================================================
    console.log("\n[SUITE 1] Kiểm tra UI-1a (OK cache -> AMBIGUOUS_COLUMNS/empty-part2 xóa sạch Phần 2 cũ hoặc cảnh báo khi sửa tay)...");
    {
      let copiedText = "";
      let btvnResponder: (body: any) => Promise<any> = async () =>
        Response.json({
          success: true,
          data: {
            status: "OK",
            source: "SCORE_MATRIX_CACHE",
            targetHomeworkSession: 2,
            scrapedAt: "2026-12-17T08:00:00.000Z",
            needsTeacherConfirm: false,
            unsubmittedDisplayNames: ["Minh An (bài 1)"],
            redoDisplayNames: [],
            needsReviewStudents: [],
            part2Text:
              "📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:\nEm xin phép cập nhật tình trạng làm bài của các con:\n- Những bạn chưa nộp bài: Minh An (bài 1)",
          },
        });

      const harness = createRenderedPageHarness({
        clipboardImpl: {
          writeText: async (txt: string) => {
            copiedText = txt;
          },
        },
        fetchImpl: async (url: string, init?: any) => {
          const full = url.startsWith("http") ? url : `http://127.0.0.1:3000${url}`;
          if (full.includes("/api/session-comments/list")) {
            return listGET(new Request(full, { headers: { host: "127.0.0.1:3000" } }));
          }
          if (full.includes("/api/session-comments/btvn-from-lms")) {
            return btvnResponder(JSON.parse(init?.body || "{}"));
          }
          return Response.json({ success: true, data: {} });
        },
      });

      await harness.flush();
      harness.getApi().setClassCode(cls);
      harness.getApi().setClassId(cls);
      harness.getApi().setSelectedSessionId(sess3);
      await harness.flush();

      // Step 1a: OK cache attached "Minh An (bài 1)" into real JSX textarea
      let textarea = findByTestId(harness.getTree(), "zalo-broadcast-textarea");
      assert.ok(textarea, "zalo-broadcast-textarea must render");
      assert.ok(
        String(textarea.props.value).includes("Minh An (bài 1)"),
        "Initial OK cache must attach Part 2 to Zalo textarea"
      );
      assert.equal(findByTestId(harness.getTree(), "zalo-stale-btvn-warning"), undefined);

      // Step 1b: Live refresh returns AMBIGUOUS_COLUMNS -> stale Part 2 MUST be purged immediately!
      btvnResponder = async () =>
        Response.json({
          success: true,
          data: {
            status: "AMBIGUOUS_COLUMNS",
            source: "LIVE_SCRAPE",
            targetHomeworkSession: 2,
            scrapedAt: "2026-12-17T08:05:00.000Z",
            needsTeacherConfirm: true,
            statusMessage: "Phát hiện 2 cột BTVN trùng Buổi 2 trên LMS.",
            unsubmittedDisplayNames: [],
            redoDisplayNames: [],
            needsReviewStudents: [],
            part2Text: "",
          },
        });

      const refreshBtn = findByTestId(harness.getTree(), "btvn-preview-refresh-btn");
      assert.ok(refreshBtn, "btvn-preview-refresh-btn must render");
      refreshBtn.props.onClick();
      await harness.flush();

      textarea = findByTestId(harness.getTree(), "zalo-broadcast-textarea");
      assert.equal(
        String(textarea?.props.value || "").includes("Minh An (bài 1)"),
        false,
        "UI-1a: AMBIGUOUS_COLUMNS MUST immediately purge stale Part 2 names from textarea"
      );
      assert.equal(
        String(textarea?.props.value || "").includes("📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:"),
        false,
        "UI-1a: AMBIGUOUS_COLUMNS MUST purge Part 2 heading from textarea"
      );
      assert.equal(harness.getApi().btvnPreview?.status, "AMBIGUOUS_COLUMNS");
      assert.equal(harness.getApi().btvnPreview?.attached, false);
      assert.equal(harness.getApi().btvnPreview?.canAttach, false);

      // Clicking real Copy Zalo button MUST NOT copy stale BTVN names!
      const copyBtn = findByTestId(harness.getTree(), "copy-zalo-btn");
      assert.ok(copyBtn, "copy-zalo-btn must render");
      copyBtn.props.onClick();
      await harness.flush();
      assert.equal(
        copiedText.includes("Minh An (bài 1)"),
        false,
        "UI-1a: Copied Zalo text MUST NOT contain stale Part 2 after AMBIGUOUS_COLUMNS"
      );

      // Step 1c: Re-attach OK, then test mustConfirmInPreview && !part2.trim() (NEEDS_REVIEW empty part2)
      btvnResponder = async () =>
        Response.json({
          success: true,
          data: {
            status: "OK",
            source: "LIVE_SCRAPE",
            targetHomeworkSession: 2,
            needsTeacherConfirm: false,
            unsubmittedDisplayNames: ["Minh An (bài 1)"],
            redoDisplayNames: [],
            needsReviewStudents: [],
            part2Text:
              "📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:\nEm xin phép cập nhật tình trạng làm bài của các con:\n- Những bạn chưa nộp bài: Minh An (bài 1)",
          },
        });
      await harness.getApi().handleFetchBtvnFromLms(true);
      await harness.flush();
      assert.ok(harness.getApi().zaloBroadcastText.includes("Minh An (bài 1)"));

      btvnResponder = async () =>
        Response.json({
          success: true,
          data: {
            status: "NEEDS_REVIEW",
            source: "LIVE_SCRAPE",
            targetHomeworkSession: 2,
            needsTeacherConfirm: true,
            unsubmittedDisplayNames: [],
            redoDisplayNames: [],
            needsReviewStudents: [
              { studentId: "ST_UI2", fullName: "Nguyễn Minh An", displayName: "Minh An", reason: "Ô trống" },
            ],
            part2Text: "",
          },
        });
      await harness.getApi().handleFetchBtvnFromLms(true);
      await harness.flush();
      assert.equal(
        harness.getApi().zaloBroadcastText.includes("Minh An (bài 1)"),
        false,
        "UI-1a: mustConfirmInPreview && empty part2 MUST purge stale Part 2 in auto mode"
      );

      // Step 1d: Manual-edited mode + AMBIGUOUS_COLUMNS -> preserve manual edits + render amber alert!
      btvnResponder = async () =>
        Response.json({
          success: true,
          data: {
            status: "OK",
            source: "LIVE_SCRAPE",
            targetHomeworkSession: 2,
            needsTeacherConfirm: false,
            unsubmittedDisplayNames: ["Minh An (bài 1)"],
            redoDisplayNames: [],
            needsReviewStudents: [],
            part2Text:
              "📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:\nEm xin phép cập nhật tình trạng làm bài của các con:\n- Những bạn chưa nộp bài: Minh An (bài 1)",
          },
        });
      await harness.getApi().handleFetchBtvnFromLms(true);
      await harness.flush();

      textarea = findByTestId(harness.getTree(), "zalo-broadcast-textarea");
      const manualTextWithOldPart2 = `GHI CHÚ RIÊNG CỦA THẦY PHẦN 1\n${String(textarea?.props.value || "")}`;
      textarea!.props.onChange({ target: { value: manualTextWithOldPart2 } });
      await harness.flush();
      assert.equal(harness.getApi().isZaloManuallyEdited, true);

      btvnResponder = async () =>
        Response.json({
          success: true,
          data: {
            status: "AMBIGUOUS_COLUMNS",
            source: "LIVE_SCRAPE",
            targetHomeworkSession: 2,
            needsTeacherConfirm: true,
            statusMessage: "Trùng cột BTVN Buổi 2.",
            unsubmittedDisplayNames: [],
            redoDisplayNames: [],
            needsReviewStudents: [],
            part2Text: "",
          },
        });
      await harness.getApi().handleFetchBtvnFromLms(true);
      await harness.flush();

      textarea = findByTestId(harness.getTree(), "zalo-broadcast-textarea");
      assert.equal(
        textarea?.props.value,
        manualTextWithOldPart2,
        "UI-1a manual mode: MUST keep teacher's manual Zalo text untouched"
      );
      const staleAlert = findByTestId(harness.getTree(), "zalo-stale-btvn-warning");
      assert.ok(staleAlert, "UI-1a manual mode: MUST render [data-testid='zalo-stale-btvn-warning']");
      assert.ok(
        getTextContent(staleAlert).includes("Copy Zalo"),
        "Stale warning alert must warn teacher to review before Copy Zalo"
      );
    }
    console.log("  -> PASS SUITE 1.");

    // =========================================================================
    // [SUITE 2] UI-1b: OK cache -> NO_HOMEWORK_ASSIGNED
    // =========================================================================
    console.log("\n[SUITE 2] Kiểm tra UI-1b (OK cache -> NO_HOMEWORK_ASSIGNED xóa sạch Phần 2 cũ / cảnh báo khi sửa tay)...");
    {
      let copiedText = "";
      let btvnResponder: (body: any) => Promise<any> = async () =>
        Response.json({
          success: true,
          data: {
            status: "OK",
            source: "SCORE_MATRIX_CACHE",
            targetHomeworkSession: 2,
            needsTeacherConfirm: false,
            unsubmittedDisplayNames: ["Gia Bảo (bài 2)"],
            redoDisplayNames: [],
            needsReviewStudents: [],
            part2Text:
              "📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:\nEm xin phép cập nhật tình trạng làm bài của các con:\n- Những bạn chưa nộp bài: Gia Bảo (bài 2)",
          },
        });

      const harness = createRenderedPageHarness({
        clipboardImpl: {
          writeText: async (txt: string) => {
            copiedText = txt;
          },
        },
        fetchImpl: async (url: string, init?: any) => {
          const full = url.startsWith("http") ? url : `http://127.0.0.1:3000${url}`;
          if (full.includes("/api/session-comments/list")) {
            return listGET(new Request(full, { headers: { host: "127.0.0.1:3000" } }));
          }
          if (full.includes("/api/session-comments/btvn-from-lms")) {
            return btvnResponder(JSON.parse(init?.body || "{}"));
          }
          return Response.json({ success: true, data: {} });
        },
      });

      await harness.flush();
      harness.getApi().setClassCode(cls);
      harness.getApi().setClassId(cls);
      harness.getApi().setSelectedSessionId(sess3);
      await harness.flush();

      assert.ok(harness.getApi().zaloBroadcastText.includes("Gia Bảo (bài 2)"));

      // Live fetch returns NO_HOMEWORK_ASSIGNED -> non-manual mode purges Part 2 immediately!
      btvnResponder = async () =>
        Response.json({
          success: true,
          data: {
            status: "NO_HOMEWORK_ASSIGNED",
            source: "LIVE_SCRAPE",
            targetHomeworkSession: 2,
            part2Text: "",
          },
        });
      await harness.getApi().handleFetchBtvnFromLms(true);
      await harness.flush();

      const textareaAuto = findByTestId(harness.getTree(), "zalo-broadcast-textarea");
      assert.equal(
        String(textareaAuto?.props.value || "").includes("Gia Bảo (bài 2)"),
        false,
        "UI-1b: NO_HOMEWORK_ASSIGNED MUST purge stale Part 2 from textarea"
      );
      assert.equal(
        String(textareaAuto?.props.value || "").includes("📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:"),
        false
      );
      assert.equal(findByTestId(harness.getTree(), "zalo-stale-btvn-warning"), undefined);

      const copyBtn = findByTestId(harness.getTree(), "copy-zalo-btn");
      copyBtn!.props.onClick();
      await harness.flush();
      assert.equal(
        copiedText.includes("Gia Bảo (bài 2)"),
        false,
        "UI-1b: Copy button MUST NOT copy stale Part 2 after NO_HOMEWORK_ASSIGNED"
      );

      // Manual-edited mode with existing Part 2 -> NO_HOMEWORK_ASSIGNED keeps manual text + renders warning!
      btvnResponder = async () =>
        Response.json({
          success: true,
          data: {
            status: "OK",
            source: "LIVE_SCRAPE",
            targetHomeworkSession: 2,
            needsTeacherConfirm: false,
            unsubmittedDisplayNames: ["Gia Bảo (bài 2)"],
            redoDisplayNames: [],
            needsReviewStudents: [],
            part2Text:
              "📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:\nEm xin phép cập nhật tình trạng làm bài của các con:\n- Những bạn chưa nộp bài: Gia Bảo (bài 2)",
          },
        });
      await harness.getApi().handleFetchBtvnFromLms(true);
      await harness.flush();

      const textarea = findByTestId(harness.getTree(), "zalo-broadcast-textarea")!;
      const manualEdited = `TIN NHẮN THẦY CHỈNH TAY PHẦN 1\n${String(textarea.props.value)}`;
      textarea.props.onChange({ target: { value: manualEdited } });
      await harness.flush();

      btvnResponder = async () =>
        Response.json({
          success: true,
          data: {
            status: "NO_HOMEWORK_ASSIGNED",
            source: "LIVE_SCRAPE",
            targetHomeworkSession: 2,
            part2Text: "",
          },
        });
      await harness.getApi().handleFetchBtvnFromLms(true);
      await harness.flush();

      assert.equal(
        findByTestId(harness.getTree(), "zalo-broadcast-textarea")?.props.value,
        manualEdited,
        "UI-1b manual mode: MUST preserve teacher's manual Zalo edits"
      );
      const warnEl = findByTestId(harness.getTree(), "zalo-stale-btvn-warning");
      assert.ok(warnEl, "UI-1b manual mode: MUST show zalo-stale-btvn-warning when old Part 2 remains");
      assert.ok(getTextContent(warnEl).includes("không có cột BTVN"));

      // Switching session MUST clear btvnStaleCopyWarning!
      harness.getApi().setSelectedSessionId(sess2);
      await harness.flush();
      assert.equal(
        findByTestId(harness.getTree(), "zalo-stale-btvn-warning"),
        undefined,
        "Switching session must clear zalo-stale-btvn-warning"
      );
    }
    console.log("  -> PASS SUITE 2.");

    // =========================================================================
    // [SUITE 3] UI-3: Clicking `✕ Bỏ Phần 2` preserves manual Part 1 edits + Owner Decision #1
    // =========================================================================
    console.log("\n[SUITE 3] Kiểm tra UI-3 (Bấm '✕ Bỏ Phần 2' giữ nguyên 100% Phần 1 sửa tay + giữ 'ổn định đầu giờ tốt')...");
    {
      const part2Sample =
        "📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:\nEm xin phép cập nhật tình trạng làm bài của các con:\n- Những bạn chưa nộp bài: Minh An (bài 1)";

      const harness = createRenderedPageHarness({
        fetchImpl: async (url: string) => {
          const full = url.startsWith("http") ? url : `http://127.0.0.1:3000${url}`;
          if (full.includes("/api/session-comments/list")) {
            return listGET(new Request(full, { headers: { host: "127.0.0.1:3000" } }));
          }
          if (full.includes("/api/session-comments/btvn-from-lms")) {
            return Response.json({
              success: true,
              data: {
                status: "OK",
                source: "SCORE_MATRIX_CACHE",
                targetHomeworkSession: 2,
                needsTeacherConfirm: false,
                unsubmittedDisplayNames: ["Minh An (bài 1)"],
                redoDisplayNames: [],
                needsReviewStudents: [],
                part2Text: part2Sample,
              },
            });
          }
          return Response.json({ success: true, data: {} });
        },
      });

      await harness.flush();
      harness.getApi().setClassCode(cls);
      harness.getApi().setClassId(cls);
      harness.getApi().setSelectedSessionId(sess3);
      await harness.flush();

      // 3a: Edit Part 1 manually while Part 2 & Part 3 are attached -> click `clear-zalo-part2-btn`!
      const ta1 = findByTestId(harness.getTree(), "zalo-broadcast-textarea")!;
      const initialVal = String(ta1.props.value);
      assert.ok(initialVal.includes("Minh An (bài 1)"));
      assert.ok(initialVal.includes("📸 HÌNH ẢNH & TÀI LIỆU BUỔI HỌC:"));
      assert.ok(initialVal.includes("https://drive.google.com/drive/folders/PTA-V3944-Materials"));

      const customPart1Line = "- Ghi chú bổ sung riêng của thầy Quang: tuần sau mang theo laptop đầy pin.";
      const editedText = initialVal.replace("📘 NỘI DUNG BUỔI HỌC:", `${customPart1Line}\n📘 NỘI DUNG BUỔI HỌC:`);
      ta1.props.onChange({ target: { value: editedText } });
      await harness.flush();
      assert.equal(harness.getApi().isZaloManuallyEdited, true);

      const clearBtn = findByTestId(harness.getTree(), "clear-zalo-part2-btn");
      assert.ok(clearBtn, "clear-zalo-part2-btn must render when Part 2 is present");
      clearBtn.props.onClick();
      await harness.flush();

      const afterClearText = String(findByTestId(harness.getTree(), "zalo-broadcast-textarea")?.props.value || "");
      assert.ok(
        afterClearText.includes(customPart1Line),
        "UI-3 (verbatim): MUST preserve 100% of teacher's manual Part 1 edits!"
      );
      assert.ok(
        afterClearText.includes("📸 HÌNH ẢNH & TÀI LIỆU BUỔI HỌC:") &&
          afterClearText.includes("https://drive.google.com/drive/folders/PTA-V3944-Materials"),
        "UI-3 (verbatim): MUST preserve Part 3 media & study materials link!"
      );
      assert.equal(
        afterClearText.includes("📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:"),
        false,
        "UI-3 (verbatim): MUST remove Part 2 heading"
      );
      assert.equal(
        afterClearText.includes("Minh An (bài 1)"),
        false,
        "UI-3 (verbatim): MUST remove Part 2 student names"
      );
      assert.equal(
        harness.getApi().isZaloManuallyEdited,
        true,
        "UI-3: MUST keep isZaloManuallyEdited = true so auto-rebuild never overwrites manual Part 1"
      );
      assert.equal(harness.getApi().zaloBtvnPart2Text, "");
      assert.equal(harness.getApi().btvnPreview?.attached, false);

      // 3b: Heading-based fallback when teacher slightly altered Part 2 body text
      const modifiedPart2Manual = [
        "@All Phần 1 thầy sửa tay hoàn toàn mới.",
        "📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:",
        "- Thầy tự sửa dòng BTVN: Minh An, Gia Bảo (còn thiếu bài 1)",
        "📸 HÌNH ẢNH & TÀI LIỆU BUỔI HỌC:",
        "- Link: https://drive.google.com/drive/folders/PTA-V3944-Materials",
      ].join("\n");
      harness.getApi().setZaloBtvnPart2Text(part2Sample);
      await harness.flush();
      findByTestId(harness.getTree(), "zalo-broadcast-textarea")!.props.onChange({
        target: { value: modifiedPart2Manual },
      });
      await harness.flush();
      findByTestId(harness.getTree(), "clear-zalo-part2-btn")!.props.onClick();
      await harness.flush();

      const afterHeadingClear = String(
        findByTestId(harness.getTree(), "zalo-broadcast-textarea")?.props.value || ""
      );
      assert.ok(
        afterHeadingClear.includes("@All Phần 1 thầy sửa tay hoàn toàn mới."),
        "UI-3 (heading fallback): MUST preserve manual Part 1"
      );
      assert.ok(
        afterHeadingClear.includes("📸 HÌNH ẢNH & TÀI LIỆU BUỔI HỌC:"),
        "UI-3 (heading fallback): MUST stop before next major heading and keep Part 3"
      );
      assert.equal(afterHeadingClear.includes("Thầy tự sửa dòng BTVN"), false);
      assert.equal(harness.getApi().isZaloManuallyEdited, true);

      // 3c: Heavily hand-edited boundary (neither verbatim nor standard heading) -> NEVER wipe Part 1!
      const heavilyEdited = "@All Phần 1 quý giá của thầy.\nBTVN cũ thầy tự gõ lại không dùng tiêu đề chuẩn.";
      harness.getApi().setZaloBtvnPart2Text(part2Sample);
      await harness.flush();
      findByTestId(harness.getTree(), "zalo-broadcast-textarea")!.props.onChange({
        target: { value: heavilyEdited },
      });
      await harness.flush();
      findByTestId(harness.getTree(), "clear-zalo-part2-btn")!.props.onClick();
      await harness.flush();

      assert.equal(
        findByTestId(harness.getTree(), "zalo-broadcast-textarea")?.props.value,
        heavilyEdited,
        "UI-3 (unrecognized boundary): MUST NEVER wipe manual Part 1!"
      );
      assert.equal(harness.getApi().zaloBtvnPart2Text, "");
      assert.equal(harness.getApi().isZaloManuallyEdited, true);
      assert.ok(
        String(harness.getApi().statusMessage?.text || "").includes("giữ nguyên"),
        "UI-3 (unrecognized boundary): must notify teacher that manual text was preserved"
      );

      // 3d: Non-manual mode still rebuilds clean auto template without Part 2
      harness.getApi().setIsZaloManuallyEdited(false);
      harness.getApi().setZaloBtvnPart2Text(part2Sample);
      await harness.flush();
      assert.ok(harness.getApi().zaloBroadcastText.includes("Minh An (bài 1)"));
      findByTestId(harness.getTree(), "clear-zalo-part2-btn")!.props.onClick();
      await harness.flush();
      assert.equal(harness.getApi().zaloBroadcastText.includes("Minh An (bài 1)"), false);
      assert.equal(harness.getApi().isZaloManuallyEdited, false);

      // 3e: Owner Decision #1 — shared Zalo builder in page.tsx preserves "ổn định đầu giờ tốt"
      const fallbackHarness = createRenderedPageHarness({
        localStorage: null,
        fetchImpl: async (url: string) => {
          if (url.includes("/api/session-comments/list")) {
            return Response.json({
              success: true,
              data: {
                sessions: [
                  { sessionId: sess3, sessionNumber: 3, topic: "Vòng lặp For", date: "17/12/2026" },
                ],
                students: [
                  { studentId: "ST_UI2", classId: cls, fullName: "Nguyễn Minh An", isActive: true },
                ],
                feedbacks: [
                  { studentId: "ST_UI2", attendanceStatus: "PRESENT", status: "DRAFT" },
                ],
              },
            });
          }
          return Response.json({ success: true, data: {} });
        },
      });
      await fallbackHarness.flush();
      fallbackHarness.getApi().setClassCode(cls);
      fallbackHarness.getApi().setClassId(cls);
      fallbackHarness.getApi().setSelectedSessionId(sess3);
      await fallbackHarness.flush();
      const fallbackText = fallbackHarness.getApi().buildAutoZaloBroadcastText("");
      assert.ok(
        fallbackText.includes("ổn định đầu giờ tốt."),
        `Owner Decision #1: inline Zalo fallback MUST keep 'ổn định đầu giờ tốt.', got:\n${fallbackText}`
      );
    }
    console.log("  -> PASS SUITE 3.");

    // =========================================================================
    // [SUITE 4] UI-2: Typing new text while `✓ Áp dụng` is in flight
    // =========================================================================
    console.log("\n[SUITE 4] Kiểm tra UI-2 (Gõ sửa text trong lúc '✓ Áp dụng' đang chạy giữ nguyên bản mới của GV)...");
    {
      const flawedText =
        "- **Điểm mạnh của học viên:** Con hiểu tốt bài Đićn tử.\n\n- **Điểm cần cải thiện:** Cần cẩn thận hơn.\n\n- **Lời khuyên:** Ba mẹ nhắc con ôn bài.";
      const aiProposalText =
        "- **Điểm mạnh của học viên:** Con hiểu tốt bài học **Python** và làm bài chủ động.\n\n- **Điểm cần cải thiện:** Con cần rà soát kỹ lỗi chính tả câu lệnh.\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con luyện tập đều đặn.";
      const teacherNewTypedText =
        "- **Điểm mạnh của học viên:** BẢN THẦY VỪA GÕ MỚI TRONG LÚC APPLY ĐANG CHẠY.\n\n- **Điểm cần cải thiện:** Con chú ý trình bày code gọn hơn.\n\n- **Lời khuyên:** Ba mẹ khen ngợi con nhé.";

      sessionFeedbackRepo.upsert({
        classId: cls,
        sessionId: sess2,
        studentId: "ST_UI2",
        attendanceStatus: "PRESENT",
        quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
        teacherNote: "Học ổn định",
        strengths: "Con hiểu tốt bài Đićn tử.",
        improvements: "Cần cẩn thận hơn.",
        actionPlan: "Ba mẹ nhắc con ôn bài.",
        finalText: flawedText,
        status: "DRAFT",
        versionMetaJson: JSON.stringify({
          rowVer: 1,
          fields: {
            strengths: { ver: 1, cid: "seed", rev: 1 },
            improvements: { ver: 1, cid: "seed", rev: 1 },
            actionPlan: { ver: 1, cid: "seed", rev: 1 },
            finalText: { ver: 1, cid: "seed", rev: 1 },
          },
        }),
      });

      (CommentGenerator as any).generateQuickFixProposal = async () => ({
        success: true,
        proposal: {
          strengths: "Con hiểu tốt bài học **Python** và làm bài chủ động.",
          improvements: "Con cần rà soát kỹ lỗi chính tả câu lệnh.",
          actionPlan: "Ba mẹ đồng hành cùng con luyện tập đều đặn.",
          formattedFullComment: aiProposalText,
        },
        remainingWarnings: [],
      });

      let holdApply = false;
      let releaseApply: (() => void) | null = null;
      let applyEnteredGate: (() => void) | null = null;
      const applyGateEnteredP = new Promise<void>((r) => {
        applyEnteredGate = r;
      });

      const harness = createRenderedPageHarness({
        debounceMs: 500, // Keep teacher's typed edit in debounced queue until after apply resolves
        fetchImpl: async (url: string, init?: any) => {
          const full = url.startsWith("http") ? url : `http://127.0.0.1:3000${url}`;
          if (full.includes("/api/session-comments/list")) {
            return listGET(new Request(full, { headers: { host: "127.0.0.1:3000" } }));
          }
          if (full.includes("/api/session-comments/generate-ai")) {
            return generateAiPOST(
              new Request(full, {
                method: "POST",
                headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
                body: init?.body,
              })
            );
          }
          if (full.includes("/api/session-comments/save-draft")) {
            const bodyObj = JSON.parse(init?.body || "{}");
            if (bodyObj.applyAiProposal && holdApply) {
              if (applyEnteredGate) applyEnteredGate();
              await new Promise<void>((r) => {
                releaseApply = r;
              });
            }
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
          if (full.includes("/api/session-comments/btvn-from-lms")) {
            return Response.json({
              success: true,
              data: { status: "NO_HOMEWORK_ASSIGNED", targetHomeworkSession: 1, part2Text: "" },
            });
          }
          return Response.json({ success: true, data: {} });
        },
      });

      await harness.flush();
      harness.getApi().setClassCode(cls);
      harness.getApi().setClassId(cls);
      harness.getApi().setSelectedSessionId(sess2);
      await harness.flush();

      // Request proposal
      const propOk = await harness.getApi().handleRequestAiQuickFix("ST_UI2");
      await harness.flush();
      assert.equal(propOk, true);
      assert.ok(harness.getApi().quickFixProposals["ST_UI2"]);

      // Start `✓ Áp dụng` and hold it in flight
      holdApply = true;
      const applyPromise = harness.getApi().handleApplyQuickFixProposal("ST_UI2");
      await applyGateEnteredP;

      // Teacher types brand new text while `✓ Áp dụng` is still in flight!
      harness.getApi().handleTextEdit("ST_UI2", "finalText", teacherNewTypedText, { debounceMs: 500 });
      await harness.flush();
      assert.equal(
        harness.getApi().students.find((s: any) => s.studentId === "ST_UI2")?.finalText,
        teacherNewTypedText
      );

      // Release in-flight `✓ Áp dụng` (server returns HTTP 200 with rowVer = 2)
      holdApply = false;
      if (releaseApply) (releaseApply as () => void)();
      const applyResult = await applyPromise;
      await harness.flush();

      assert.equal(
        applyResult,
        false,
        "UI-2: In-flight apply MUST NOT report success overwrite when teacher typed newer text"
      );
      assert.equal(
        harness.getApi().students.find((s: any) => s.studentId === "ST_UI2")?.finalText,
        teacherNewTypedText,
        "UI-2: Teacher's newly typed text MUST be preserved (NEVER overwritten by prop.proposal)!"
      );
      assert.equal(
        harness.getApi().studentServerMetaRef.current["ST_UI2"]?.rowVer,
        2,
        "UI-2: studentServerMetaRef MUST be updated cleanly to new server rowVer (2)"
      );
      assert.equal(harness.getApi().quickFixProposals["ST_UI2"], undefined);
      assert.equal(harness.getApi().statusMessage?.type, "info");

      // Flush pending debounced save -> must cleanly save teacher's newer text to SQLite (rowVer 3)!
      const flushed = await harness.getApi().flushPendingDraftSave("ST_UI2");
      await harness.flush();
      assert.equal(flushed, true, "UI-2: Pending debounced teacher edit must flush cleanly after apply");
      const dbAfter = sessionFeedbackRepo.findOne(cls, sess2, "ST_UI2")!;
      assert.equal(
        dbAfter.finalText,
        teacherNewTypedText,
        "UI-2: SQLite MUST end up with teacher's newer typed text!"
      );
      assert.equal(harness.getApi().studentServerMetaRef.current["ST_UI2"]?.rowVer, 3);
    }
    console.log("  -> PASS SUITE 4.");

    // =========================================================================
    // [SUITE 5] UI-4 Client Half: 409 Conflict pins rowVer & blocks unreloaded retry
    // =========================================================================
    console.log("\n[SUITE 5] Kiểm tra UI-4 phía client (409 Conflict không nâng rowVer trên Tab A & chặn retry trước khi tải lại)...");
    {
      const tabAText =
        "- **Điểm mạnh của học viên:** Con hiểu tốt bài Đićn tử (Bản Tab A).\n\n- **Điểm cần cải thiện:** Cần rà soát kỹ.\n\n- **Lời khuyên:** Ba mẹ hỗ trợ con thêm.";
      const tabBText =
        "- **Điểm mạnh của học viên:** Con hiểu tốt bài Đićn tử (Bản Tab B mới hơn).\n\n- **Điểm cần cải thiện:** Cần rà soát kỹ.\n\n- **Lời khuyên:** Ba mẹ hỗ trợ con thêm.";
      const fixedCleanText =
        "- **Điểm mạnh của học viên:** Con hiểu tốt bài học **Python** (Bản Tab B đã làm sạch).\n\n- **Điểm cần cải thiện:** Cần rà soát kỹ lỗi cú pháp.\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con.";

      sessionFeedbackRepo.upsert({
        classId: cls,
        sessionId: sess2,
        studentId: "ST_UI4",
        attendanceStatus: "PRESENT",
        quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
        teacherNote: "Ghi chú Tab A",
        strengths: "Con hiểu tốt bài Đićn tử (Bản Tab A).",
        improvements: "Cần rà soát kỹ.",
        actionPlan: "Ba mẹ hỗ trợ con thêm.",
        finalText: tabAText,
        status: "DRAFT",
        versionMetaJson: JSON.stringify({
          rowVer: 1,
          fields: {
            teacherNote: { ver: 1, cid: "tab_a", rev: 1 },
            strengths: { ver: 1, cid: "tab_a", rev: 1 },
            improvements: { ver: 1, cid: "tab_a", rev: 1 },
            actionPlan: { ver: 1, cid: "tab_a", rev: 1 },
            finalText: { ver: 1, cid: "tab_a", rev: 1 },
          },
        }),
      });

      (CommentGenerator as any).generateQuickFixProposal = async () => ({
        success: true,
        proposal: {
          strengths: "Con hiểu tốt bài học **Python** (Bản Tab B đã làm sạch).",
          improvements: "Cần rà soát kỹ lỗi cú pháp.",
          actionPlan: "Ba mẹ đồng hành cùng con.",
          formattedFullComment: fixedCleanText,
        },
        remainingWarnings: [],
      });

      const generateAiRequests: any[] = [];
      const harness = createRenderedPageHarness({
        fetchImpl: async (url: string, init?: any) => {
          const full = url.startsWith("http") ? url : `http://127.0.0.1:3000${url}`;
          if (full.includes("/api/session-comments/list")) {
            return listGET(new Request(full, { headers: { host: "127.0.0.1:3000" } }));
          }
          if (full.includes("/api/session-comments/generate-ai")) {
            generateAiRequests.push(JSON.parse(init?.body || "{}"));
            return generateAiPOST(
              new Request(full, {
                method: "POST",
                headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
                body: init?.body,
              })
            );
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
          if (full.includes("/api/session-comments/btvn-from-lms")) {
            return Response.json({
              success: true,
              data: { status: "NO_HOMEWORK_ASSIGNED", targetHomeworkSession: 1, part2Text: "" },
            });
          }
          return Response.json({ success: true, data: {} });
        },
      });

      await harness.flush();
      harness.getApi().setClassCode(cls);
      harness.getApi().setClassId(cls);
      harness.getApi().setSelectedSessionId(sess2);
      await harness.flush();

      assert.equal(harness.getApi().studentServerMetaRef.current["ST_UI4"]?.rowVer, 1);

      // Tab A requests Quick Fix at rowVer = 1
      const req1 = await harness.getApi().handleRequestAiQuickFix("ST_UI4");
      await harness.flush();
      assert.equal(req1, true);
      assert.equal(generateAiRequests.length, 1);
      assert.equal(generateAiRequests[0].student.expectedRowVer, 1);

      // Tab B (loaded at rowVer=1) saves concurrently -> SQLite moves to rowVer = 2!
      const tabBSaveRes = await saveDraftPOST(
        new Request(
          "http://127.0.0.1:3000/api/session-comments/save-draft?cid=tab_b&rev=50&base=1&fbase=teacherNote:1,finalText:1&f=teacherNote,finalText",
          {
            method: "POST",
            headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
            body: JSON.stringify({
              classId: cls,
              sessionId: sess2,
              studentId: "ST_UI4",
              teacherNote: "Ghi chú Tab B mới",
              finalText: tabBText,
              status: "DRAFT",
            }),
          }
        )
      );
      assert.equal(tabBSaveRes.status, 200);
      const tabBSaveJson = await tabBSaveRes.json();
      assert.equal(tabBSaveJson.versionMeta?.rowVer, 2);

      // Tab A clicks Apply -> hits HTTP 409!
      const apply409 = await harness.getApi().handleApplyQuickFixProposal("ST_UI4");
      await harness.flush();
      assert.equal(apply409, false, "UI-4: Apply must fail with 409 conflict");

      // CRITICAL UI-4 ASSERTION: Tab A MUST NOT adopt Tab B's rowVer: 2 while holding Tab A's stale text!
      assert.equal(
        harness.getApi().studentServerMetaRef.current["ST_UI4"]?.rowVer,
        1,
        "UI-4: studentServerMetaRef MUST remain pinned at rowVer: 1 after 409 conflict (NEVER adopt rowVer: 2!)"
      );
      assert.equal(
        harness.getApi().quickFixServerConflictRef.current["ST_UI4"],
        true,
        "UI-4: quickFixServerConflictRef MUST be flagged true after 409 conflict"
      );
      assert.equal(
        harness.getApi().students.find((s: any) => s.studentId === "ST_UI4")?.finalText,
        tabAText,
        "UI-4: Tab A local text on screen MUST stay untouched after 409"
      );
      assert.equal(harness.getApi().statusMessage?.type, "error");
      assert.ok(
        String(harness.getApi().statusMessage?.text || "").includes("Đồng bộ") ||
          String(harness.getApi().statusMessage?.text || "").includes("tải lại"),
        "UI-4: Status message must clearly instruct teacher to reload/Đồng bộ before retrying"
      );

      // Retry Quick Fix WITHOUT reloading -> MUST be blocked (ZERO forged expectedRowVer: 2 request!)
      const retryBlocked = await harness.getApi().handleRequestAiQuickFix("ST_UI4");
      await harness.flush();
      assert.equal(
        retryBlocked,
        false,
        "UI-4: Retrying Quick Fix without reloading after 409 MUST be blocked!"
      );
      assert.equal(
        generateAiRequests.length,
        1,
        "UI-4: Blocked retry MUST NOT send a forged generate-ai request with expectedRowVer: 2!"
      );

      // Verify Tab B's data in SQLite is 100% intact
      const dbTabB = sessionFeedbackRepo.findOne(cls, sess2, "ST_UI4")!;
      assert.equal(dbTabB.finalText, tabBText);
      assert.equal(dbTabB.teacherNote, "Ghi chú Tab B mới");

      // Now reload via loadClassData -> clears conflict flag, loads Tab B's fresh text & rowVer: 2 -> retry succeeds!
      await harness.getApi().loadClassData(cls, sess2);
      await harness.flush();
      assert.equal(
        Boolean(harness.getApi().quickFixServerConflictRef.current["ST_UI4"]),
        false,
        "UI-4: loadClassData must clear quickFixServerConflictRef"
      );
      assert.equal(harness.getApi().studentServerMetaRef.current["ST_UI4"]?.rowVer, 2);
      assert.equal(
        harness.getApi().students.find((s: any) => s.studentId === "ST_UI4")?.finalText,
        tabBText
      );

      const reqAfterReload = await harness.getApi().handleRequestAiQuickFix("ST_UI4");
      await harness.flush();
      assert.equal(reqAfterReload, true, "Quick Fix must succeed cleanly after reloading fresh data");
      assert.equal(generateAiRequests.length, 2);
      assert.equal(generateAiRequests[1].student.expectedRowVer, 2);

      const applyAfterReload = await harness.getApi().handleApplyQuickFixProposal("ST_UI4");
      await harness.flush();
      assert.equal(applyAfterReload, true, "Apply must succeed cleanly after reloading fresh data");
      assert.equal(sessionFeedbackRepo.findOne(cls, sess2, "ST_UI4")?.finalText, fixedCleanText);
    }
    console.log("  -> PASS SUITE 5.");

    // =========================================================================
    // [SUITE 6] OCR `needsReviewStudents` display in real JSX `btvn-preview-needs-review`
    // =========================================================================
    console.log("\n[SUITE 6] Kiểm tra hiển thị OCR needsReviewStudents trên [data-testid='btvn-preview-needs-review']...");
    {
      const harness = createRenderedPageHarness({
        fetchImpl: async (url: string) => {
          const full = url.startsWith("http") ? url : `http://127.0.0.1:3000${url}`;
          if (full.includes("/api/session-comments/list")) {
            return listGET(new Request(full, { headers: { host: "127.0.0.1:3000" } }));
          }
          if (full.includes("/api/session-comments/btvn-from-lms")) {
            return Response.json({
              success: true,
              data: { status: "NO_HOMEWORK_ASSIGNED", targetHomeworkSession: 2, part2Text: "" },
            });
          }
          if (full.includes("/api/session-comments/zalo-btvn-image")) {
            return Response.json({
              success: true,
              data: {
                previewOnly: true,
                verifiedFullClass: false,
                canClaimAllSubmitted: false,
                unsubmittedShortNames: ["Minh An"],
                redoShortNames: ["Gia Bảo"],
                needsReviewStudents: [
                  {
                    studentId: "",
                    fullName: "Nguyễn Minh Khôi",
                    displayName: "Nguyễn Minh Khôi",
                    reason: "Trùng họ tên trong danh sách lớp",
                  },
                  {
                    studentId: "",
                    fullName: "Trần Ngoài Lớp",
                    displayName: "Trần Ngoài Lớp",
                    reason: "Không khớp danh sách lớp",
                  },
                ],
                part2Text:
                  "📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:\n- Những bạn chưa nộp bài: Minh An\n- Những bạn cần bổ sung/hoàn thiện lại bài: Gia Bảo",
                warning: "Có học viên cần đối chiếu từ ảnh OCR.",
              },
            });
          }
          return Response.json({ success: true, data: {} });
        },
      });

      await harness.flush();
      harness.getApi().setClassCode(cls);
      harness.getApi().setClassId(cls);
      harness.getApi().setSelectedSessionId(sess3);
      await harness.flush();

      const beforeText = String(findByTestId(harness.getTree(), "zalo-broadcast-textarea")?.props.value || "");
      await harness.getApi().handleUploadBtvnImage({ type: "image/png" } as any);
      await harness.flush();

      // Must NOT auto-overwrite Zalo text
      assert.equal(
        findByTestId(harness.getTree(), "zalo-broadcast-textarea")?.props.value,
        beforeText,
        "OCR upload must NEVER auto-overwrite Zalo text"
      );

      const previewBox = findByTestId(harness.getTree(), "btvn-preview-box");
      assert.ok(previewBox, "btvn-preview-box must render for OCR");
      const needsReviewNode = findByTestId(harness.getTree(), "btvn-preview-needs-review");
      assert.ok(
        needsReviewNode,
        "OCR needsReviewStudents MUST render inside [data-testid='btvn-preview-needs-review']!"
      );
      const needsReviewText = getTextContent(needsReviewNode);
      assert.ok(
        needsReviewText.includes("Cần đối chiếu (2):"),
        `Expected count (2) in needsReviewText, got: ${needsReviewText}`
      );
      assert.ok(
        needsReviewText.includes("Nguyễn Minh Khôi (Trùng họ tên trong danh sách lớp)"),
        `Duplicate full name must appear in btvn-preview-needs-review, got: ${needsReviewText}`
      );
      assert.ok(
        needsReviewText.includes("Trần Ngoài Lớp (Không khớp danh sách lớp)"),
        `Off-roster OCR name must appear in btvn-preview-needs-review, got: ${needsReviewText}`
      );
    }
    console.log("  -> PASS SUITE 6.");

    // =========================================================================
    // [SUITE 7] Full Combined E2E `UI-4` Two-Tab SQLite Test
    // =========================================================================
    console.log(
      "\n[SUITE 7] Kiểm tra Full Combined E2E UI-4 (2 Tab thật + generate-ai + save-draft + SQLite trong os.tmpdir())..."
    );
    {
      const e2eStudentId = "ST_UI4_E2E";
      studentRepo.upsert({
        studentId: e2eStudentId,
        classId: cls,
        fullName: "Lê Hoàng Nam",
        isActive: 1,
      });

      const tabAInitialText =
        "- **Điểm mạnh của học viên:** Bản A ban đầu - con hiểu tốt bài Đićn tử.\n\n- **Điểm cần cải thiện:** Cần rà soát kỹ câu lệnh.\n\n- **Lời khuyên:** Ba mẹ đồng hành cùng con ôn bài.";
      const tabBUpdatedText =
        "- **Điểm mạnh của học viên:** Bản B mới của GV - con nắm vững bài Đićn tử và thực hành tốt.\n\n- **Điểm cần cải thiện:** Con chú ý kiểm tra kỹ cú pháp.\n\n- **Lời khuyên:** Ba mẹ khen ngợi sự cố gắng của con.";

      sessionFeedbackRepo.upsert({
        classId: cls,
        sessionId: sess2,
        studentId: e2eStudentId,
        attendanceStatus: "PRESENT",
        quickTagsJson: JSON.stringify(["✅ Tiếp thu tốt"]),
        teacherNote: "Ghi chú ban đầu",
        strengths: "Bản A ban đầu - con hiểu tốt bài Đićn tử.",
        improvements: "Cần rà soát kỹ câu lệnh.",
        actionPlan: "Ba mẹ đồng hành cùng con ôn bài.",
        finalText: tabAInitialText,
        status: "DRAFT",
        versionMetaJson: JSON.stringify({
          rowVer: 1,
          fields: {
            teacherNote: { ver: 1, cid: "seed_e2e", rev: 1 },
            strengths: { ver: 1, cid: "seed_e2e", rev: 1 },
            improvements: { ver: 1, cid: "seed_e2e", rev: 1 },
            actionPlan: { ver: 1, cid: "seed_e2e", rev: 1 },
            finalText: { ver: 1, cid: "seed_e2e", rev: 1 },
          },
        }),
      });

      let geminiQuickFixCalls = 0;
      (CommentGenerator as any).generateQuickFixProposal = async (params: any) => {
        geminiQuickFixCalls += 1;
        const srcText = String(params?.student?.currentCommentText || "");
        const cleanedFull = srcText.replace(/Đićn tử/g, "Python");
        const strengthsMatch = cleanedFull.match(
          /Điểm mạnh của học viên:\*\*\s*([^\n]+)/
        );
        const improvementsMatch = cleanedFull.match(
          /Điểm cần cải thiện:\*\*\s*([^\n]+)/
        );
        const actionMatch = cleanedFull.match(/Lời khuyên:\*\*\s*([^\n]+)/);
        return {
          success: true,
          proposal: {
            strengths: strengthsMatch?.[1]?.trim() || cleanedFull,
            improvements: improvementsMatch?.[1]?.trim() || "Con chú ý kiểm tra kỹ cú pháp.",
            actionPlan: actionMatch?.[1]?.trim() || "Ba mẹ đồng hành cùng con.",
            formattedFullComment: cleanedFull,
          },
          remainingWarnings: [],
        };
      };

      const tabAGenerateAiLog: Array<{ status: number; body: any; response: any }> = [];
      const tabASaveDraftLog: Array<{ status: number; body: any; response: any }> = [];
      const tabBSaveDraftLog: Array<{ status: number; body: any; response: any }> = [];

      const makeRealApiFetch = (
        tag: "tabA" | "tabB"
      ): ((url: string, init?: any) => Promise<any>) => {
        return async (url: string, init?: any) => {
          const full = url.startsWith("http") ? url : `http://127.0.0.1:3000${url}`;
          if (full.includes("/api/session-comments/list")) {
            return listGET(new Request(full, { headers: { host: "127.0.0.1:3000" } }));
          }
          if (full.includes("/api/session-comments/generate-ai")) {
            const parsedReqBody = JSON.parse(init?.body || "{}");
            const res = await generateAiPOST(
              new Request(full, {
                method: "POST",
                headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
                body: init?.body,
              })
            );
            const resClone = res.clone();
            const resJson = await resClone.json().catch(() => null);
            if (tag === "tabA") {
              tabAGenerateAiLog.push({ status: res.status, body: parsedReqBody, response: resJson });
            }
            return res;
          }
          if (full.includes("/api/session-comments/save-draft")) {
            const parsedReqBody = JSON.parse(init?.body || "{}");
            const res = await saveDraftPOST(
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
            const resClone = res.clone();
            const resJson = await resClone.json().catch(() => null);
            if (tag === "tabA") {
              tabASaveDraftLog.push({ status: res.status, body: parsedReqBody, response: resJson });
            } else {
              tabBSaveDraftLog.push({ status: res.status, body: parsedReqBody, response: resJson });
            }
            return res;
          }
          if (full.includes("/api/session-comments/btvn-from-lms")) {
            return Response.json({
              success: true,
              data: { status: "NO_HOMEWORK_ASSIGNED", targetHomeworkSession: 1, part2Text: "" },
            });
          }
          return Response.json({ success: true, data: {} });
        };
      };

      const tabA = createRenderedPageHarness({ fetchImpl: makeRealApiFetch("tabA") });
      const tabB = createRenderedPageHarness({ fetchImpl: makeRealApiFetch("tabB") });

      await tabA.flush();
      tabA.getApi().setClassCode(cls);
      tabA.getApi().setClassId(cls);
      tabA.getApi().setSelectedSessionId(sess2);
      await tabA.flush();

      await tabB.flush();
      tabB.getApi().setClassCode(cls);
      tabB.getApi().setClassId(cls);
      tabB.getApi().setSelectedSessionId(sess2);
      await tabB.flush();

      assert.equal(tabA.getApi().studentServerMetaRef.current[e2eStudentId]?.rowVer, 1);
      assert.equal(tabB.getApi().studentServerMetaRef.current[e2eStudentId]?.rowVer, 1);
      assert.equal(
        tabA.getApi().students.find((s: any) => s.studentId === e2eStudentId)?.finalText,
        tabAInitialText
      );
      assert.equal(
        tabB.getApi().students.find((s: any) => s.studentId === e2eStudentId)?.finalText,
        tabAInitialText
      );

      // Step 1: Tab A requests Quick-Fix at rowVer: 1 -> real generate-ai returns HTTP 200
      const tabAReq1 = await tabA.getApi().handleRequestAiQuickFix(e2eStudentId);
      await tabA.flush();
      assert.equal(tabAReq1, true, "Suite 7 Step 1: Tab A initial quick-fix request must succeed");
      assert.equal(tabAGenerateAiLog.length, 1);
      assert.equal(tabAGenerateAiLog[0].status, 200);
      assert.equal(tabAGenerateAiLog[0].body.student.expectedRowVer, 1);
      assert.equal(geminiQuickFixCalls, 1);

      // Step 2: Tab B edits & saves "Bản B mới của GV" via real page.tsx handler + real save-draft -> rowVer: 2
      tabB.getApi().handleTextEdit(e2eStudentId, "finalText", tabBUpdatedText, { debounceMs: 0 });
      await tabB.flush();
      const tabBFlushed = await tabB.getApi().flushPendingDraftSave(e2eStudentId);
      await tabB.flush();
      assert.equal(tabBFlushed, true, "Suite 7 Step 2: Tab B save-draft must succeed");
      const lastTabBSave = tabBSaveDraftLog[tabBSaveDraftLog.length - 1];
      assert.equal(lastTabBSave?.status, 200);
      assert.equal(lastTabBSave?.response?.versionMeta?.rowVer, 2);

      const dbAfterTabB = sessionFeedbackRepo.findOne(cls, sess2, e2eStudentId)!;
      assert.equal(dbAfterTabB.finalText, tabBUpdatedText);
      assert.ok(dbAfterTabB.finalText.includes("Bản B mới của GV"));
      assert.equal(JSON.parse(dbAfterTabB.versionMetaJson || "{}").rowVer, 2);

      // Step 3: Tab A clicks Apply -> real save-draft(applyAiProposal: true) returns HTTP 409!
      const tabAApply409 = await tabA.getApi().handleApplyQuickFixProposal(e2eStudentId);
      await tabA.flush();
      assert.equal(tabAApply409, false, "Suite 7 Step 3: Tab A apply after Tab B save MUST fail");
      assert.equal(tabASaveDraftLog.length, 1);
      assert.equal(tabASaveDraftLog[0].body.applyAiProposal, true);
      assert.equal(
        tabASaveDraftLog[0].status,
        409,
        "Suite 7 Step 3: Real save-draft(applyAiProposal: true) MUST return HTTP 409"
      );
      assert.equal(tabA.getApi().studentServerMetaRef.current[e2eStudentId]?.rowVer, 1);
      assert.equal(tabA.getApi().quickFixServerConflictRef.current[e2eStudentId], true);
      assert.equal(
        tabA.getApi().students.find((s: any) => s.studentId === e2eStudentId)?.finalText,
        tabAInitialText,
        "Suite 7 Step 3: Tab A on-screen draft must remain untouched after 409"
      );

      // Step 4a: Tab A retries Quick-Fix WITHOUT reloading -> blocked cleanly by client guard!
      const tabARetryWithoutReload = await tabA.getApi().handleRequestAiQuickFix(e2eStudentId);
      await tabA.flush();
      assert.equal(
        tabARetryWithoutReload,
        false,
        "Suite 7 Step 4a: Tab A retry quick-fix without reload MUST be blocked cleanly"
      );
      assert.equal(
        tabAGenerateAiLog.length,
        1,
        "Suite 7 Step 4a: Client guard must block unreloaded retry without issuing a forged generate-ai request"
      );
      assert.equal(geminiQuickFixCalls, 1);

      // Step 4b: Defense-in-depth server check — real POST /api/session-comments/generate-ai rejects BOTH
      // stale expectedRowVer=1 (ROW_VERSION_CONFLICT) AND forged expectedRowVer=2 with Tab A's stale text
      // (DRAFT_CONTENT_CONFLICT) with HTTP 409 and ZERO Gemini calls!
      const staleRowVerServerRes = await generateAiPOST(
        new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({
            mode: "quick_fix",
            session: {
              classId: cls,
              classCode: cls,
              sessionId: sess2,
              sessionNumber: 2,
              topic: "Cấu trúc rẽ nhánh if-else",
              isCheckpointSession: false,
            },
            student: {
              studentId: e2eStudentId,
              fullName: "Lê Hoàng Nam",
              isActive: true,
              attendanceStatus: "PRESENT",
              quickTags: ["✅ Tiếp thu tốt"],
              teacherNote: "Ghi chú ban đầu",
              currentCommentText: tabAInitialText,
              expectedRowVer: 1,
              status: "DRAFT",
            },
          }),
        })
      );
      assert.equal(staleRowVerServerRes.status, 409);
      const staleRowVerJson = await staleRowVerServerRes.json();
      assert.equal(staleRowVerJson.conflict, true);
      assert.equal(staleRowVerJson.reason, "ROW_VERSION_CONFLICT");

      const forgedRowVer2ServerRes = await generateAiPOST(
        new Request("http://127.0.0.1:3000/api/session-comments/generate-ai", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({
            mode: "quick_fix",
            session: {
              classId: cls,
              classCode: cls,
              sessionId: sess2,
              sessionNumber: 2,
              topic: "Cấu trúc rẽ nhánh if-else",
              isCheckpointSession: false,
            },
            student: {
              studentId: e2eStudentId,
              fullName: "Lê Hoàng Nam",
              isActive: true,
              attendanceStatus: "PRESENT",
              quickTags: ["✅ Tiếp thu tốt"],
              teacherNote: "Ghi chú ban đầu",
              currentCommentText: tabAInitialText,
              expectedRowVer: 2, // Forged Tab B rowVer paired with Tab A's stale text!
              status: "DRAFT",
            },
          }),
        })
      );
      assert.equal(forgedRowVer2ServerRes.status, 409);
      const forgedRowVer2Json = await forgedRowVer2ServerRes.json();
      assert.equal(forgedRowVer2Json.conflict, true);
      assert.equal(forgedRowVer2Json.reason, "DRAFT_CONTENT_CONFLICT");
      assert.equal(
        geminiQuickFixCalls,
        1,
        "Suite 7 Step 4b: Server 409 rejections MUST incur 0 Gemini calls"
      );

      // Confirm "Bản B mới của GV" in SQLite is 100% preserved!
      const dbStillTabB = sessionFeedbackRepo.findOne(cls, sess2, e2eStudentId)!;
      assert.equal(
        dbStillTabB.finalText,
        tabBUpdatedText,
        "Suite 7: SQLite MUST 100% preserve Tab B's 'Bản B mới của GV' before Tab A reloads!"
      );
      assert.equal(JSON.parse(dbStillTabB.versionMetaJson || "{}").rowVer, 2);

      // Step 5: Tab A reloads fresh server data (rowVer: 2 + Tab B's text) -> quick-fix & apply succeed cleanly!
      await tabA.getApi().loadClassData(cls, sess2);
      await tabA.flush();
      assert.equal(tabA.getApi().studentServerMetaRef.current[e2eStudentId]?.rowVer, 2);
      assert.equal(Boolean(tabA.getApi().quickFixServerConflictRef.current[e2eStudentId]), false);
      assert.equal(
        tabA.getApi().students.find((s: any) => s.studentId === e2eStudentId)?.finalText,
        tabBUpdatedText
      );

      const tabAReqAfterReload = await tabA.getApi().handleRequestAiQuickFix(e2eStudentId);
      await tabA.flush();
      assert.equal(
        tabAReqAfterReload,
        true,
        "Suite 7 Step 5: Tab A quick-fix after reloading fresh server data MUST succeed"
      );
      assert.equal(tabAGenerateAiLog.length, 2);
      assert.equal(tabAGenerateAiLog[1].status, 200);
      assert.equal(tabAGenerateAiLog[1].body.student.expectedRowVer, 2);
      assert.equal(geminiQuickFixCalls, 2);
      assert.ok(
        String(tabA.getApi().quickFixProposals[e2eStudentId]?.proposal?.formattedFullComment || "").includes(
          "Bản B mới của GV"
        ),
        "Suite 7 Step 5: Quick-fix proposal after reload MUST be computed on Tab B's fresh text"
      );

      const tabAApplyAfterReload = await tabA.getApi().handleApplyQuickFixProposal(e2eStudentId);
      await tabA.flush();
      assert.equal(
        tabAApplyAfterReload,
        true,
        "Suite 7 Step 5: Tab A apply after reloading fresh server data MUST succeed"
      );
      assert.equal(tabASaveDraftLog.length, 2);
      assert.equal(tabASaveDraftLog[1].status, 200);
      assert.equal(tabASaveDraftLog[1].response?.versionMeta?.rowVer, 3);

      const dbFinal = sessionFeedbackRepo.findOne(cls, sess2, e2eStudentId)!;
      const dbFinalText = String(dbFinal.finalText || "");
      assert.ok(
        dbFinalText.includes("Bản B mới của GV"),
        "Suite 7 Step 5: SQLite final text MUST preserve Tab B's content after clean quick-fix"
      );
      assert.ok(
        dbFinalText.includes("Python") && !dbFinalText.includes("Đićn tử"),
        "Suite 7 Step 5: SQLite final text MUST contain the cleaned quick-fix text"
      );
      assert.equal(JSON.parse(dbFinal.versionMetaJson || "{}").rowVer, 3);
    }
    console.log("  -> PASS SUITE 7.");

    // =========================================================================
    // [SUITE 8] OCR Route `POST /api/session-comments/zalo-btvn-image` E2E Check
    // =========================================================================
    console.log(
      "\n[SUITE 8] Kiểm tra E2E route POST /api/session-comments/zalo-btvn-image (needsReviewStudents + loại khỏi part2Text + hiển thị live JSX)..."
    );
    {
      // 8a: Verify route file exports ONLY `POST` (0 non-route exports)
      assert.deepEqual(
        Object.keys(zaloBtvnImageRouteMod).sort(),
        ["POST"],
        "zalo-btvn-image/route.ts MUST export ONLY POST (0 non-route exports)"
      );

      const origGetGenModelProto = GoogleGenerativeAI.prototype.getGenerativeModel;
      let mockOcrResponse = "{}";
      (GoogleGenerativeAI.prototype as any).getGenerativeModel = () => ({
        generateContent: async () => ({
          response: { text: () => mockOcrResponse },
        }),
      });

      try {
        // 8b: Direct E2E HTTP 200 check with DUPLICATE_FULL_NAME_IN_CLASS + NOT_ON_CLASS_ROSTER + valid student
        mockOcrResponse = JSON.stringify({
          totalStudentsInImage: 5,
          unsubmittedStudents: ["Trần Minh An", "Mai Ngọc Anh", "Lê Gia Huy"],
          redoStudents: ["Phạm Ngoại Lai"],
          isTableComplete: true,
          hasTruncationOrCutOff: false,
        });

        const routeRes = await zaloBtvnImagePOST(
          new Request("http://127.0.0.1:3000/api/session-comments/zalo-btvn-image", {
            method: "POST",
            headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
            body: JSON.stringify({
              imageBase64: "data:image/png;base64,iVBORw0KGgo=",
              mimeType: "image/png",
              expectedActiveStudents: 3,
              classRosterFullNames: ["Trần Minh An", "Trần Minh An", "Lê Gia Huy"],
            }),
          })
        );
        assert.equal(routeRes.status, 200);
        const routeJson = await routeRes.json();
        assert.equal(routeJson.success, true);
        assert.equal(routeJson.data.previewOnly, true);
        assert.equal(routeJson.data.verifiedFullClass, false);
        assert.equal(routeJson.data.canClaimAllSubmitted, false);
        assert.deepEqual(routeJson.data.unsubmittedShortNames, ["Gia Huy"]);
        assert.deepEqual(routeJson.data.redoShortNames, []);

        assert.ok(
          Array.isArray(routeJson.data.needsReviewStudents),
          "Suite 8: route JSON data.needsReviewStudents MUST be an array"
        );
        assert.equal(
          routeJson.data.needsReviewStudents.length,
          3,
          `Expected 3 needsReviewStudents (1 duplicate + 2 off-roster), got: ${JSON.stringify(routeJson.data.needsReviewStudents)}`
        );
        assert.ok(
          routeJson.data.needsReviewStudents.some(
            (s: any) =>
              s.fullName === "Trần Minh An" && s.reason === "DUPLICATE_FULL_NAME_IN_CLASS"
          ),
          "Suite 8: data.needsReviewStudents MUST carry DUPLICATE_FULL_NAME_IN_CLASS"
        );
        assert.ok(
          routeJson.data.needsReviewStudents.some(
            (s: any) => s.fullName === "Mai Ngọc Anh" && s.reason === "NOT_ON_CLASS_ROSTER"
          ),
          "Suite 8: data.needsReviewStudents MUST carry NOT_ON_CLASS_ROSTER (unsubmitted)"
        );
        assert.ok(
          routeJson.data.needsReviewStudents.some(
            (s: any) => s.fullName === "Phạm Ngoại Lai" && s.reason === "NOT_ON_CLASS_ROSTER"
          ),
          "Suite 8: data.needsReviewStudents MUST carry NOT_ON_CLASS_ROSTER (redo)"
        );

        const part2 = String(routeJson.data.part2Text || "");
        assert.ok(part2.includes("Gia Huy"), `Verified student Gia Huy must remain in part2Text:\n${part2}`);
        assert.equal(
          part2.includes("Minh An"),
          false,
          `Suite 8: data.part2Text MUST exclude DUPLICATE_FULL_NAME_IN_CLASS:\n${part2}`
        );
        assert.equal(
          part2.includes("Ngọc Anh"),
          false,
          `Suite 8: data.part2Text MUST exclude NOT_ON_CLASS_ROSTER (unsubmitted):\n${part2}`
        );
        assert.equal(
          part2.includes("Ngoại Lai"),
          false,
          `Suite 8: data.part2Text MUST exclude NOT_ON_CLASS_ROSTER (redo):\n${part2}`
        );

        // 8c: Invalid/empty OCR response -> HTTP 422 still returns needsReviewStudents: []
        mockOcrResponse = "{}";
        const invalidRes = await zaloBtvnImagePOST(
          new Request("http://127.0.0.1:3000/api/session-comments/zalo-btvn-image", {
            method: "POST",
            headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
            body: JSON.stringify({
              imageBase64: "data:image/png;base64,iVBORw0KGgo=",
              mimeType: "image/png",
              classRosterFullNames: ["Trần Minh An", "Trần Minh An", "Lê Gia Huy"],
            }),
          })
        );
        assert.equal(invalidRes.status, 422);
        const invalidJson = await invalidRes.json();
        assert.equal(invalidJson.success, false);
        assert.deepEqual(invalidJson.data.needsReviewStudents, []);
        assert.equal(invalidJson.data.part2Text, "");

        // 8d: Live UI -> Real OCR route wiring check (`handleUploadBtvnImage` -> real `zaloBtvnImagePOST` -> live JSX)
        const ocrCls = "VT-C4K-PTA44_OCR";
        const ocrSess3 = `${ocrCls}_SESS_03`;
        classSessionRepo.upsert({
          classId: ocrCls,
          className: ocrCls,
          sessionId: ocrSess3,
          sessionNumber: 3,
          topic: "Vòng lặp For trong Python",
          date: "17/12/2026",
        });
        for (const [sid, fullName] of [
          ["OCR_DUP_1", "Trần Minh An"],
          ["OCR_DUP_2", "Trần Minh An"],
          ["OCR_OK_1", "Lê Gia Huy"],
        ] as const) {
          studentRepo.upsert({
            studentId: sid,
            classId: ocrCls,
            fullName,
            isActive: 1,
          });
        }

        mockOcrResponse = JSON.stringify({
          totalStudentsInImage: 4,
          unsubmittedStudents: ["Trần Minh An", "Mai Ngọc Anh", "Lê Gia Huy"],
          redoStudents: [],
          isTableComplete: true,
          hasTruncationOrCutOff: false,
        });

        const ocrUiHarness = createRenderedPageHarness({
          fetchImpl: async (url: string, init?: any) => {
            const full = url.startsWith("http") ? url : `http://127.0.0.1:3000${url}`;
            if (full.includes("/api/session-comments/list")) {
              return listGET(new Request(full, { headers: { host: "127.0.0.1:3000" } }));
            }
            if (full.includes("/api/session-comments/btvn-from-lms")) {
              return Response.json({
                success: true,
                data: { status: "NO_HOMEWORK_ASSIGNED", targetHomeworkSession: 2, part2Text: "" },
              });
            }
            if (full.includes("/api/session-comments/zalo-btvn-image")) {
              return zaloBtvnImagePOST(
                new Request(full, {
                  method: "POST",
                  headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
                  body: init?.body,
                })
              );
            }
            return Response.json({ success: true, data: {} });
          },
        });

        await ocrUiHarness.flush();
        ocrUiHarness.getApi().setClassCode(ocrCls);
        ocrUiHarness.getApi().setClassId(ocrCls);
        ocrUiHarness.getApi().setSelectedSessionId(ocrSess3);
        await ocrUiHarness.flush();

        const beforeZalo = String(
          findByTestId(ocrUiHarness.getTree(), "zalo-broadcast-textarea")?.props.value || ""
        );
        await ocrUiHarness.getApi().handleUploadBtvnImage({ type: "image/png" } as any);
        await ocrUiHarness.flush();

        assert.equal(
          findByTestId(ocrUiHarness.getTree(), "zalo-broadcast-textarea")?.props.value,
          beforeZalo,
          "Suite 8d: Live OCR route must NEVER auto-overwrite Zalo textarea"
        );
        const liveNeedsReview = findByTestId(ocrUiHarness.getTree(), "btvn-preview-needs-review");
        assert.ok(
          liveNeedsReview,
          "Suite 8d: Live OCR route needsReviewStudents MUST render in [data-testid='btvn-preview-needs-review']"
        );
        const liveText = getTextContent(liveNeedsReview);
        assert.ok(
          liveText.includes("Trùng họ tên trong danh sách lớp") &&
            liveText.includes("Trần Minh An"),
          `Suite 8d: Live JSX must show Vietnamese duplicate full name label, got: ${liveText}`
        );
        assert.ok(
          liveText.includes("Không khớp danh sách lớp") && liveText.includes("Ngọc Anh"),
          `Suite 8d: Live JSX must show Vietnamese off-roster OCR label, got: ${liveText}`
        );
        assert.equal(
          liveText.includes("DUPLICATE_FULL_NAME_IN_CLASS"),
          false,
          `Suite 8d: Raw English code DUPLICATE_FULL_NAME_IN_CLASS must NEVER appear in UI, got: ${liveText}`
        );
        assert.equal(
          liveText.includes("NOT_ON_CLASS_ROSTER"),
          false,
          `Suite 8d: Raw English code NOT_ON_CLASS_ROSTER must NEVER appear in UI, got: ${liveText}`
        );
        const liveUnsubText = getTextContent(
          findByTestId(ocrUiHarness.getTree(), "btvn-preview-unsubmitted")
        );
        assert.ok(liveUnsubText.includes("Gia Huy"));
        assert.equal(liveUnsubText.includes("Minh An"), false);
        assert.equal(liveUnsubText.includes("Ngọc Anh"), false);
      } finally {
        GoogleGenerativeAI.prototype.getGenerativeModel = origGetGenModelProto;
      }
    }
    console.log("  -> PASS SUITE 8.");

    // Verify all 7 protected files SHA-256 unchanged
    for (const item of baselineHashes) {
      assert.equal(
        sha256File(item.abs),
        item.sha,
        `Protected file SHA-256 MUST remain unchanged: ${item.abs}`
      );
    }

    console.log("\n✅ TẤT CẢ 8 SUITE KIỂM THỬ v3.9.44 UI GUARDS ĐẠT 100%!");
  } finally {
    (CommentGenerator as any).generateQuickFixProposal = origQuickFixFn;
    try {
      closeDb();
    } catch {}
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error("❌ TEST v3.9.44 UI GUARDS FAILED:", err);
  process.exit(1);
});
