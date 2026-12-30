/**
 * Isolated Wave 2 UI + Fast Pure-API BTVN Test Suite (v3.9.43)
 * Runs 100% inside os.tmpdir() with ZERO writes to production data/ or protected files.
 *
 * Covers:
 * - Suite 1 (Item 1 — Collapsible Session & Topic Panel in real rendered JSX tree):
 *   - Default initial render is EXPANDED (`session-topic-input` + `<select>` visible, `toggle-session-panel-btn`
 *     has `aria-expanded=true` and text `Ẩn chọn buổi ▴`, `collapsed-session-summary-bar` hidden).
 *   - Clicking `toggle-session-panel-btn` collapses the 3-column grid into `collapsed-session-summary-bar`
 *     showing `📅 Buổi X (dd/mm/yyyy)`, `[Checkpoint]` (when Checkpoint), `currentTopic`, `⚠️ Gợi ý Summary`
 *     (when `sessionSummaryQc.hasWarning`), and button `Hiện chọn buổi ▾` (`aria-expanded=false`).
 *   - ALWAYS keeps visible when collapsed: `statusMessage` toast, `pendingUnknownConfirmCount` banner,
 *     and Checkpoint Session Banner (`checkpoint-sync-btn`).
 *   - Persists `"true"` / `"false"` to `localStorage["mindx_sc_session_panel_collapsed"]`, restores on fresh mount,
 *     and stays 100% safe when `localStorage` is unavailable or throws.
 *   - Clicking `toggle-session-panel-btn` again expands cleanly back to the 3-column grid.
 * - Suite 2 (Item 3 — Shared Zalo template in `session-comments/page.tsx`):
 *   - Via the single authoritative `sharedBuildAutoZaloBroadcastText`, BOTH Coding and Robotics
 *     omit the initial generic feedback lines (`- Lớp đã hoàn thành nội dung buổi học theo kế hoạch.` and
 *     `🌟 TÌNH HÌNH HỌC TẬP` / `roboticsGeneralFeedback`).
 * - Suite 3 (Item 4 — BTVN Preview Box per-task display polish in `session-comments/page.tsx`):
 *   - Renders `btvn-preview-unsubmitted` & `btvn-preview-redo` with `Hoàng Long (bài 1, bài 2)`.
 *   - Renders `btvn-preview-needs-review` with `taskIndices: [1, 2]` as `Minh Quân (bài 1, bài 2 - ...)`
 *     and without `taskIndices` as `Lê Trùng (...)`.
 *   - Verifies clean success toast when auto-attaching BTVN with per-task unsubmitted names.
 * - Suite 4 (Item 5 — Fast pure-API bypass in `src/lib/homework/lms-btvn-lookup.ts`):
 *   - Case A: `tryFastPureApiScrapeClassScores` returns `{ handled: true, result }` -> `taskQueue.enqueue`
 *     call count === 0, returns `source: "LIVE_SCRAPE"` with per-task `(bài 1, bài 2)` preserved!
 *   - Case B: `tryFastPureApiScrapeClassScores` returns `{ handled: true, authError }` -> `taskQueue.enqueue`
 *     call count === 0, throws `BtvnLookupError` (`statusCode: 401`, `code: "LMS_AUTH_ERROR"`), NEVER falls back
 *     to `taskQueue` or stale cache, and `POST /api/session-comments/btvn-from-lms` returns HTTP 401!
 *   - Case C: `cacheOnly: true` -> BOTH `tryFastPureApiScrapeClassScores` AND `taskQueue.enqueue` call count === 0!
 *   - Case D: `tryFastPureApiScrapeClassScores` returns `{ handled: false }` -> falls back cleanly to
 *     `taskQueue.enqueue` exactly once!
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
    _dump() {
      return Object.fromEntries(map.entries());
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

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3943-ui-collapse-"));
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
  process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "TEST_DUMMY_V3943_KEY";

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
  const { ScoreScraper } = await import("../src/lib/playwright/scrape-scores");
  const { taskQueue } = await import("../src/lib/queue/task-queue");
  const {
    BtvnLookupError,
    lookupPreviousSessionUnsubmittedBtvn,
  } = await import("../src/lib/homework/lms-btvn-lookup");
  const { POST: btvnFromLmsPOST } = await import("../src/app/api/session-comments/btvn-from-lms/route");

  const { closeDb, reportCardRepo, scoreMatrixRepo, studentRepo } = sqliteMod;
  const { saveCoursesSyllabus, saveQuickTags, saveRunningClasses, saveZaloTemplates } =
    jsonConfigMod;

  const pagePath = path.resolve(repoRoot, "src/app/session-comments/page.tsx");
  const pageSource = fs.readFileSync(pagePath, "utf8").replaceAll("\r\n", "\n");

  const origTryFastPureApi = ScoreScraper.tryFastPureApiScrapeClassScores.bind(ScoreScraper);
  const origScrapeClassScores = ScoreScraper.scrapeClassScores.bind(ScoreScraper);
  const origEnqueue = taskQueue.enqueue.bind(taskQueue);

  // Compile `src/app/session-comments/page.tsx` once into CommonJS with JSX -> React.createElement
  const marker = '\n  return (\n    <div className="space-y-6">';
  assert.equal(
    pageSource.includes(marker),
    true,
    "session-comments/page.tsx must keep canonical return marker"
  );
  const instrumentedSource = pageSource.replace(
    marker,
    `\n  (globalThis as any).__scApi = {
    classCode, classId, setClassCode, setClassId,
    sessions, setSessions, selectedSessionId, setSelectedSessionId,
    students, setStudents, syllabusList, setSyllabusList,
    currentTopic, setCurrentTopic, handleTopicChange,
    currentKeyKnowledge, setCurrentKeyKnowledge,
    currentHomeworkBrief, setCurrentHomeworkBrief,
    isSessionPanelCollapsed, handleToggleSessionPanelCollapsed,
    statusMessage, setStatusMessage,
    pendingUnknownConfirmCount, setPendingUnknownConfirmCount,
    isCurrentSessionCheckpoint, sessionSummaryQc,
    btvnPreview, setBtvnPreview,
    zaloBroadcastText, buildAutoZaloBroadcastText,
    handleFetchBtvnFromLms,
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
    localStorage?: ReturnType<typeof createMockStorage> | { getItem: () => never; setItem: () => never } | null;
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

    const IconStub = (name: string) => (props: any) => createVElement("svg", { ...props, "data-icon": name });
    const lucideProxy = new Proxy(
      {},
      {
        get(_t, prop: string) {
          return IconStub(String(prop));
        },
      }
    );

    const moduleRegistry: Record<string, any> = {
      react: {
        __esModule: true,
        default: ReactStub,
        ...ReactStub,
      },
      "next/link": {
        __esModule: true,
        default: (props: any) => createVElement("a", props, ...(props?.children || [])),
      },
      "lucide-react": lucideProxy,
      "@/components/class-picker": {
        ClassPicker: (props: any) => createVElement("div", { "data-testid": "class-picker-stub", ...props }),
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

    const mockWindow =
      opts.localStorage === null
        ? undefined
        : {
            localStorage: opts.localStorage,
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
      __MINDX_DEBOUNCE_MS__: 0,
    };

    vm.createContext(sandbox);
    vm.runInContext(transpiled, sandbox);
    const Component = modObj.exports.default;
    assert.equal(typeof Component, "function", "Default export SessionCommentsPage must be a function");

    const flush = async (maxRounds = 14) => {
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
    console.log("=== BẮT ĐẦU KIỂM THỬ CÔ LẬP v3.9.43 (UI COLLAPSE + ZALO FALLBACK + BTVN FAST API) ===");

    saveQuickTags([]);
    saveZaloTemplates([]);
    saveCoursesSyllabus([]);
    saveRunningClasses([]);

    // =========================================================================
    // [SUITE 1] Item 1 — Collapsible Session & Topic Selection Card
    // =========================================================================
    console.log("\n[SUITE 1] Kiểm tra khung Chọn buổi & Chủ đề thu gọn + localStorage + cảnh báo luôn hiện...");
    {
      const storage = createMockStorage();
      const s1Sessions = [
        {
          sessionId: "VT-C4K-JSA15_SESS_03",
          sessionNumber: 3,
          topic: "Cấu trúc điều kiện switch case trong JavaScript",
          date: "13/12/2026",
        },
        {
          sessionId: "VT-C4K-JSA15_SESS_05",
          sessionNumber: 5,
          topic: "Ngắn", // < min summary length -> triggers sessionSummaryQc warning!
          date: "27/12/2026",
        },
      ];
      const baseFetch = async (url: string) => {
        if (url.includes("/api/session-comments/list")) {
          return Response.json({
            success: true,
            data: {
              sessions: s1Sessions,
              students: [
                {
                  studentId: "ST1",
                  classId: "VT-C4K-JSA15",
                  fullName: "Nguyễn Minh Quân",
                  isActive: true,
                },
              ],
              feedbacks: [],
            },
          });
        }
        return Response.json({ success: true, data: {} });
      };
      const h = createRenderedPageHarness({ fetchImpl: baseFetch, localStorage: storage });
      await h.flush();

      // Seed active Checkpoint session 5 with short topic (triggers sessionSummaryQc warning) + statusMessage + pendingUnknownConfirmCount
      const api = h.getApi();
      api.setClassCode("VT-C4K-JSA15");
      api.setClassId("VT-C4K-JSA15");
      api.setSelectedSessionId("VT-C4K-JSA15_SESS_05");
      await h.flush();
      h.getApi().handleTopicChange("Ngắn");
      h.getApi().setCurrentKeyKnowledge([]);
      h.getApi().setStatusMessage({ type: "success", text: "Thông báo trạng thái phải luôn hiển thị!" });
      h.getApi().setPendingUnknownConfirmCount(2);
      await h.flush();

      // 1a. Initial state MUST be expanded (default false -> 0 breaking changes to existing tests!)
      assert.equal(h.getApi().isSessionPanelCollapsed, false, "Mặc định khi mount phải mở rộng (false)");
      assert.equal(h.getApi().isCurrentSessionCheckpoint, true, "Buổi 5 Coding phải là Checkpoint");
      assert.equal(h.getApi().sessionSummaryQc?.hasWarning, true, "Summary ngắn phải bật cảnh báo sessionSummaryQc");

      let tree = h.getTree();
      assert.ok(findByTestId(tree, "session-topic-input"), "Khi mở rộng phải hiện ô session-topic-input");
      assert.equal(findByTestId(tree, "collapsed-session-summary-bar"), undefined, "Khi mở rộng không hiện thanh thu gọn");
      const expandToggleBtn = findByTestId(tree, "toggle-session-panel-btn");
      assert.ok(expandToggleBtn, "Phải có nút toggle-session-panel-btn khi mở rộng");
      assert.equal(expandToggleBtn.props["aria-expanded"], true);
      assert.ok(getTextContent(expandToggleBtn).includes("Ẩn chọn buổi"));

      // 1b. Click `toggle-session-panel-btn` -> collapses cleanly & persists to localStorage!
      expandToggleBtn.props.onClick();
      await h.flush();

      assert.equal(h.getApi().isSessionPanelCollapsed, true, "Sau khi bấm Ẩn chọn buổi phải thu gọn");
      assert.equal(
        storage.getItem("mindx_sc_session_panel_collapsed"),
        "true",
        "Trạng thái thu gọn phải được lưu vào localStorage['mindx_sc_session_panel_collapsed']"
      );

      tree = h.getTree();
      assert.equal(findByTestId(tree, "session-topic-input"), undefined, "Khi thu gọn phải ẩn ô session-topic-input");
      assert.equal(findAllNodes(tree, (n) => n.type === "select").length, 0, "Khi thu gọn phải ẩn <select> chọn buổi");

      const collapsedBar = findByTestId(tree, "collapsed-session-summary-bar");
      assert.ok(collapsedBar, "Khi thu gọn phải hiện thanh collapsed-session-summary-bar");
      const barText = getTextContent(collapsedBar);
      assert.ok(barText.includes("Buổi 5 (27/12/2026)"), `Thanh thu gọn phải hiện buổi + ngày: ${barText}`);
      assert.ok(barText.includes("[Checkpoint]"), `Thanh thu gọn phải hiện nhãn [Checkpoint]: ${barText}`);
      assert.ok(barText.includes("Ngắn"), `Thanh thu gọn phải hiện chủ đề hiện tại: ${barText}`);
      assert.ok(barText.includes("⚠️ Gợi ý Summary"), `Thanh thu gọn phải hiện badge ⚠️ Gợi ý Summary khi có cảnh báo: ${barText}`);
      assert.ok(findByTestId(tree, "collapsed-session-summary-qc-badge"), "Phải có badge collapsed-session-summary-qc-badge");

      // ALWAYS VISIBLE checks when collapsed:
      const fullText = getTextContent(tree);
      assert.ok(
        fullText.includes("Thông báo trạng thái phải luôn hiển thị!"),
        "statusMessage toast PHẢI luôn hiển thị khi thu gọn"
      );
      assert.ok(
        fullText.includes("bạn chưa điểm danh"),
        "pendingUnknownConfirmCount banner PHẢI luôn hiển thị khi thu gọn"
      );
      assert.ok(
        findByTestId(tree, "checkpoint-sync-btn"),
        "Checkpoint Session Banner PHẢI luôn hiển thị khi thu gọn"
      );

      const collapsedToggleBtn = findByTestId(tree, "toggle-session-panel-btn");
      assert.ok(collapsedToggleBtn, "Phải có nút Hiện chọn buổi ▾ trong thanh thu gọn");
      assert.equal(collapsedToggleBtn.props["aria-expanded"], false);
      assert.ok(getTextContent(collapsedToggleBtn).includes("Hiện chọn buổi"));

      // 1c. Switch to normal Session 3 with clean long topic -> no [Checkpoint], no ⚠️ Gợi ý Summary!
      h.getApi().setSelectedSessionId("VT-C4K-JSA15_SESS_03");
      await h.flush();
      h.getApi().handleTopicChange("Cấu trúc điều kiện switch case trong JavaScript");
      await h.flush();
      const s3Bar = findByTestId(h.getTree(), "collapsed-session-summary-bar");
      assert.ok(s3Bar);
      const s3BarText = getTextContent(s3Bar);
      assert.ok(s3BarText.includes("Buổi 3 (13/12/2026)"));
      assert.ok(s3BarText.includes("Cấu trúc điều kiện switch case trong JavaScript"));
      assert.equal(s3BarText.includes("[Checkpoint]"), false);
      assert.equal(findByTestId(h.getTree(), "collapsed-session-summary-qc-badge"), undefined);

      // 1d. Fresh mount with persisted localStorage="true" restores collapsed state after mount!
      const hReload = createRenderedPageHarness({ fetchImpl: baseFetch, localStorage: storage });
      await hReload.flush();
      assert.equal(
        hReload.getApi().isSessionPanelCollapsed,
        true,
        "Mount lại với localStorage='true' phải khôi phục trạng thái thu gọn"
      );
      assert.ok(findByTestId(hReload.getTree(), "collapsed-session-summary-bar"));

      // 1e. Click `Hiện chọn buổi ▾` again -> expands cleanly and persists `"false"`!
      const reopenBtn = findByTestId(hReload.getTree(), "toggle-session-panel-btn")!;
      reopenBtn.props.onClick();
      await hReload.flush();
      assert.equal(hReload.getApi().isSessionPanelCollapsed, false, "Bấm lại phải mở rộng sạch sẽ");
      assert.equal(storage.getItem("mindx_sc_session_panel_collapsed"), "false");
      assert.ok(findByTestId(hReload.getTree(), "session-topic-input"));
      assert.equal(findByTestId(hReload.getTree(), "collapsed-session-summary-bar"), undefined);

      // 1f. Safe when localStorage is unavailable (SSR / VM) OR throws SecurityError!
      const hNoStorage = createRenderedPageHarness({ fetchImpl: baseFetch, localStorage: null });
      await hNoStorage.flush();
      assert.equal(hNoStorage.getApi().isSessionPanelCollapsed, false);
      hNoStorage.getApi().handleToggleSessionPanelCollapsed();
      await hNoStorage.flush();
      assert.equal(hNoStorage.getApi().isSessionPanelCollapsed, true);

      const throwingStorage = {
        getItem() {
          throw new Error("SecurityError: blocked");
        },
        setItem() {
          throw new Error("QuotaExceededError");
        },
      };
      const hThrowing = createRenderedPageHarness({
        fetchImpl: baseFetch,
        localStorage: throwingStorage as any,
      });
      await hThrowing.flush();
      assert.equal(hThrowing.getApi().isSessionPanelCollapsed, false);
      hThrowing.getApi().handleToggleSessionPanelCollapsed();
      await hThrowing.flush();
      assert.equal(hThrowing.getApi().isSessionPanelCollapsed, true);
    }
    console.log("  -> PASS SUITE 1.");

    // =========================================================================
    // [SUITE 2] Item 3 — Shared Zalo template omits initial generic feedback line (Coding & Robotics)
    // =========================================================================
    console.log("\n[SUITE 2] Kiểm tra mẫu Zalo dùng chung (Coding & Robotics) bỏ hoàn toàn câu nhận xét chung mặc định...");
    {
      let s2Sessions = [
        {
          sessionId: "VT-C4K-JSA15_SESS_03",
          sessionNumber: 3,
          topic: "Vòng lặp trong JavaScript",
          date: "13/12/2026",
        },
      ];
      const h = createRenderedPageHarness({
        fetchImpl: async (url: string) => {
          if (url.includes("/api/session-comments/list")) {
            return Response.json({
              success: true,
              data: {
                sessions: s2Sessions,
                students: [
                  {
                    studentId: "ST1",
                    classId: "VT-C4K-JSA15",
                    fullName: "Nguyễn Minh Quân",
                    isActive: true,
                  },
                ],
                feedbacks: [],
              },
            });
          }
          return Response.json({ success: true, data: {} });
        },
        localStorage: null,
      });
      await h.flush();

      // 2a. Coding class inline fallback
      h.getApi().setClassCode("VT-C4K-JSA15");
      h.getApi().setClassId("VT-C4K-JSA15");
      h.getApi().setSelectedSessionId("VT-C4K-JSA15_SESS_03");
      await h.flush();
      h.getApi().setCurrentTopic("Vòng lặp trong JavaScript");
      h.getApi().setCurrentKeyKnowledge(["Sử dụng vòng lặp for và while"]);
      h.getApi().setStudents([
        {
          studentId: "ST1",
          classId: "VT-C4K-JSA15",
          fullName: "Nguyễn Minh Quân",
          isActive: true,
          attendanceStatus: "PRESENT",
        },
      ]);
      await h.flush();

      const codingFallback = h.getApi().buildAutoZaloBroadcastText("");
      assert.equal(
        codingFallback.includes("Lớp đã hoàn thành nội dung buổi học theo kế hoạch."),
        false,
        `Coding inline fallback KHÔNG được chứa câu nhận xét chung mặc định:\n${codingFallback}`
      );
      const codingLines = codingFallback.split("\n");
      const attIdx = codingLines.findIndex((l: string) => l.startsWith("- Lớp sĩ số "));
      assert.ok(attIdx >= 0, `Coding inline fallback thiếu dòng sĩ số:\n${codingFallback}`);
      assert.equal(
        codingLines[attIdx + 1],
        "📘 NỘI DUNG BUỔI HỌC:",
        `Sau '- Lớp sĩ số' phải đi thẳng tới '📘 NỘI DUNG BUỔI HỌC:':\n${codingFallback}`
      );

      // 2b. Robotics class inline fallback
      s2Sessions = [
        {
          sessionId: "VT-ROB-RBT02_SESS_03",
          sessionNumber: 3,
          topic: "Lắp ráp cánh tay Robot",
          date: "13/12/2026",
        },
      ];
      h.getApi().setClassCode("VT-ROB-RBT02");
      h.getApi().setClassId("VT-ROB-RBT02");
      h.getApi().setSelectedSessionId("VT-ROB-RBT02_SESS_03");
      await h.flush();
      h.getApi().setCurrentTopic("Lắp ráp cánh tay Robot");
      h.getApi().setCurrentKeyKnowledge(["Nguyên lý đòn bẩy và động cơ servo"]);
      await h.flush();

      const roboticsFallback = h.getApi().buildAutoZaloBroadcastText("");
      assert.equal(
        roboticsFallback.includes("🌟 TÌNH HÌNH HỌC TẬP"),
        false,
        `Robotics inline fallback KHÔNG được chứa mục '🌟 TÌNH HÌNH HỌC TẬP':\n${roboticsFallback}`
      );
      assert.equal(
        roboticsFallback.includes("lớp đã hoàn thành nội dung bài học theo kế hoạch"),
        false,
        `Robotics inline fallback KHÔNG được chứa câu roboticsGeneralFeedback mặc định:\n${roboticsFallback}`
      );
      const robLines = roboticsFallback.split("\n");
      const knowIdx = robLines.findIndex((l: string) => l.includes("Nguyên lý đòn bẩy"));
      assert.ok(knowIdx >= 0);
      assert.equal(
        robLines[knowIdx + 1],
        "🏡 BÀI TẬP VỀ NHÀ",
        `Robotics inline fallback phải đi thẳng từ kiến thức sang '🏡 BÀI TẬP VỀ NHÀ':\n${roboticsFallback}`
      );
    }
    console.log("  -> PASS SUITE 2.");

    // =========================================================================
    // [SUITE 3] Item 4 — BTVN Preview Box per-task display polish in `page.tsx`
    // =========================================================================
    console.log("\n[SUITE 3] Kiểm tra BTVN Preview Box hiển thị `(bài 1, bài 2)` cho chưa nộp, làm lại & cần đối chiếu...");
    {
      const h = createRenderedPageHarness({
        fetchImpl: async (url: string) => {
          if (url.includes("/api/session-comments/list")) {
            return Response.json({
              success: true,
              data: {
                sessions: [
                  {
                    sessionId: "VT-C4K-JSA15_SESS_03",
                    sessionNumber: 3,
                    topic: "Cấu trúc điều kiện",
                    date: "13/12/2026",
                  },
                ],
                students: [],
                feedbacks: [],
              },
            });
          }
          if (url.includes("/api/session-comments/btvn-from-lms")) {
            return Response.json({
              success: true,
              data: {
                status: "OK",
                source: "LIVE_SCRAPE",
                targetHomeworkSession: 2,
                scrapedAt: "2026-12-17T08:30:00.000Z",
                needsTeacherConfirm: false,
                unsubmittedDisplayNames: ["Hoàng Long (bài 1, bài 2)", "Quốc Bảo (bài 2)"],
                redoDisplayNames: [],
                needsReviewStudents: [],
                part2Text:
                  "📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:\n- Những bạn chưa nộp bài: Hoàng Long (bài 1, bài 2), Quốc Bảo (bài 2)",
              },
            });
          }
          return Response.json({ success: true, data: {} });
        },
        localStorage: null,
      });
      await h.flush();

      h.getApi().setClassCode("VT-C4K-JSA15");
      h.getApi().setClassId("VT-C4K-JSA15");
      h.getApi().setSelectedSessionId("VT-C4K-JSA15_SESS_03");
      await h.flush();

      // 3a. Preview Box with unsubmitted, redo, and needsReviewStudents (with & without taskIndices)
      h.getApi().setBtvnPreview({
        source: "LMS_LIVE",
        classId: "VT-C4K-JSA15",
        sessionId: "VT-C4K-JSA15_SESS_03",
        targetHomeworkSession: 2,
        status: "NEEDS_REVIEW",
        scrapedAt: "2026-12-17T08:30:00.000Z",
        needsTeacherConfirm: true,
        unsubmittedDisplayNames: ["Hoàng Long (bài 1, bài 2)"],
        redoDisplayNames: ["Minh Anh (bài 1)"],
        needsReviewStudents: [
          {
            studentId: "ST_1",
            fullName: "Nguyễn Minh Quân",
            displayName: "Minh Quân",
            reason: "Ô trống",
            taskIndices: [1, 2],
          },
          {
            studentId: "ST_2",
            fullName: "Lê Trùng",
            displayName: "Lê Trùng",
            reason: "Thiếu dữ liệu",
          },
        ],
        part2Text: "📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:\n- Những bạn chưa nộp bài: Hoàng Long (bài 1, bài 2)",
        canAttach: true,
        attached: false,
      });
      await h.flush();

      const tree = h.getTree();
      assert.ok(
        getTextContent(findByTestId(tree, "btvn-preview-unsubmitted")).includes("Hoàng Long (bài 1, bài 2)"),
        "btvn-preview-unsubmitted phải hiển thị rõ 'Hoàng Long (bài 1, bài 2)'"
      );
      assert.ok(
        getTextContent(findByTestId(tree, "btvn-preview-redo")).includes("Minh Anh (bài 1)"),
        "btvn-preview-redo phải hiển thị rõ 'Minh Anh (bài 1)'"
      );
      const needsReviewText = getTextContent(findByTestId(tree, "btvn-preview-needs-review"));
      assert.ok(
        needsReviewText.includes("Minh Quân (bài 1, bài 2 - Ô trống)"),
        `btvn-preview-needs-review phải hiển thị taskIndices: ${needsReviewText}`
      );
      assert.ok(
        needsReviewText.includes("Lê Trùng (Thiếu dữ liệu)"),
        `btvn-preview-needs-review phải giữ định dạng gọn khi không có taskIndices: ${needsReviewText}`
      );

      // 3b. Auto-attach live fetch toast reads cleanly with per-task unsubmitted names
      await h.getApi().handleFetchBtvnFromLms(true);
      await h.flush();
      assert.equal(h.getApi().statusMessage?.type, "success");
      assert.ok(
        String(h.getApi().statusMessage?.text || "").includes(
          "2 bạn chưa nộp: Hoàng Long (bài 1, bài 2), Quốc Bảo (bài 2)"
        ),
        `Success toast phải hiển thị sạch tên kèm số bài: ${h.getApi().statusMessage?.text}`
      );
    }
    console.log("  -> PASS SUITE 3.");

    // =========================================================================
    // [SUITE 4] Item 5 — Fast Pure-API Bypass in `lms-btvn-lookup.ts`
    // =========================================================================
    console.log("\n[SUITE 4] Kiểm tra nhánh Fast Pure-API Bypass trong lms-btvn-lookup.ts...");
    {
      const fastCls = "VT-C4K-FASTAPI01";
      studentRepo.upsert({
        studentId: "FAST_ST1",
        classId: fastCls,
        fullName: "Trần Hoàng Long",
        isActive: 1,
      });
      studentRepo.upsert({
        studentId: "FAST_ST2",
        classId: fastCls,
        fullName: "Nguyễn Minh Anh",
        isActive: 1,
      });

      // Seed a stale cache so we can verify authError NEVER falls back to stale cache!
      const staleCols = [
        {
          colIndex: 0,
          columnId: "HW1_STALE",
          lessonId: "HW1_STALE",
          title: "Homework 1",
          sessionNumber: 1,
          lessonType: "REVIEW_AND_PRACTICE" as const,
        },
      ];
      scoreMatrixRepo.save(fastCls, {
        success: true,
        columns: staleCols,
        rows: [
          {
            studentId: "FAST_ST1",
            fullName: "Trần Hoàng Long",
            isActive: true,
            cells: {
              HW1_STALE: {
                columnId: "HW1_STALE",
                sessionNumber: 1,
                status: "GRADED",
                score: 100,
                maxScore: 100,
                observationKind: "EXPLICIT_STATUS",
                rawText: "GRADED",
              },
            },
            averageScore: 100,
            averageQuizScore: null,
            gradedCount: 1,
            submittedUngradedCount: 0,
            notSubmittedCount: 0,
            redoCount: 0,
          },
          {
            studentId: "FAST_ST2",
            fullName: "Nguyễn Minh Anh",
            isActive: true,
            cells: {
              HW1_STALE: {
                columnId: "HW1_STALE",
                sessionNumber: 1,
                status: "GRADED",
                score: 100,
                maxScore: 100,
                observationKind: "EXPLICIT_STATUS",
                rawText: "GRADED",
              },
            },
            averageScore: 100,
            averageQuizScore: null,
            gradedCount: 1,
            submittedUngradedCount: 0,
            notSubmittedCount: 0,
            redoCount: 0,
          },
        ],
        scrapedAt: "2026-12-10T08:00:00.000Z",
      });

      const liveCols = [
        {
          colIndex: 0,
          columnId: "HW1_LIVE",
          lessonId: "HW1_LIVE",
          title: "Homework 1",
          sessionNumber: 1,
          lessonType: "REVIEW_AND_PRACTICE" as const,
        },
      ];
      const liveRows = [
        {
          studentId: "FAST_ST1",
          fullName: "Trần Hoàng Long",
          isActive: true,
          cells: {
            HW1_LIVE: {
              columnId: "HW1_LIVE",
              sessionNumber: 1,
              status: "NOT_SUBMITTED",
              score: null,
              maxScore: 100,
              observationKind: "EXPLICIT_STATUS",
              expectedPracticeTaskCount: 2,
              practiceTasks: [
                { taskIndex: 1, category: "PRACTICE_TASK1", status: "NOT_SUBMITTED", rawLmsStatus: "NOT_SUBMITTED" },
                { taskIndex: 2, category: "PRACTICE_TASK2", status: "NOT_SUBMITTED", rawLmsStatus: "NOT_SUBMITTED" },
              ],
              rawText: "NOT_SUBMITTED",
            },
          },
          averageScore: null,
          averageQuizScore: null,
          gradedCount: 0,
          submittedUngradedCount: 0,
          notSubmittedCount: 1,
          redoCount: 0,
        },
        {
          studentId: "FAST_ST2",
          fullName: "Nguyễn Minh Anh",
          isActive: true,
          cells: {
            HW1_LIVE: {
              columnId: "HW1_LIVE",
              sessionNumber: 1,
              status: "GRADED",
              score: 95,
              maxScore: 100,
              observationKind: "EXPLICIT_STATUS",
              expectedPracticeTaskCount: 2,
              practiceTasks: [
                { taskIndex: 1, category: "PRACTICE_TASK1", status: "GRADED", rawLmsStatus: "MARKED", score: 100 },
                { taskIndex: 2, category: "PRACTICE_TASK2", status: "GRADED", rawLmsStatus: "MARKED", score: 90 },
              ],
              rawText: "GRADED",
            },
          },
          averageScore: 95,
          averageQuizScore: null,
          gradedCount: 1,
          submittedUngradedCount: 0,
          notSubmittedCount: 0,
          redoCount: 0,
        },
      ];

      let fastApiCalls = 0;
      let queueCalls = 0;
      (taskQueue as any).enqueue = async (job: any) => {
        queueCalls++;
        return origEnqueue(job);
      };

      // Case A: tryFastPureApiScrapeClassScores returns `{ handled: true, result }` -> 0 queue calls, LIVE_SCRAPE + (bài 1, bài 2)!
      (ScoreScraper as any).tryFastPureApiScrapeClassScores = async () => {
        fastApiCalls++;
        return {
          handled: true,
          result: {
            success: true,
            classId: fastCls,
            columns: liveCols,
            rows: liveRows,
            scrapedAt: "2026-12-17T09:00:00.000Z",
          },
        };
      };

      const resA = await lookupPreviousSessionUnsubmittedBtvn({
        classId: fastCls,
        sessionNumber: 2,
        forceLiveScrape: true,
      });
      assert.equal(fastApiCalls, 1, "Case A: tryFastPureApiScrapeClassScores phải được gọi đúng 1 lần");
      assert.equal(queueCalls, 0, "Case A: khi fast pure-API thành công, taskQueue.enqueue PHẢI là 0 lần!");
      assert.equal(resA.source, "LIVE_SCRAPE");
      assert.equal(resA.status, "OK");
      assert.deepEqual(resA.unsubmittedDisplayNames, ["Hoàng Long (bài 1, bài 2)"]);
      assert.ok(resA.part2Text.includes("Hoàng Long (bài 1, bài 2)"));

      // Case B: tryFastPureApiScrapeClassScores returns `{ handled: true, authError }` -> 0 queue calls, throws 401 LMS_AUTH_ERROR (no stale fallback!)
      fastApiCalls = 0;
      queueCalls = 0;
      (ScoreScraper as any).tryFastPureApiScrapeClassScores = async () => {
        fastApiCalls++;
        return {
          handled: true,
          authError: "[Auth Error] Phiên đăng nhập LMS đã hết hạn, vui lòng đăng nhập lại.",
        };
      };

      await assert.rejects(
        () =>
          lookupPreviousSessionUnsubmittedBtvn({
            classId: fastCls,
            sessionNumber: 2,
            forceLiveScrape: true,
          }),
        (err: unknown) =>
          err instanceof BtvnLookupError &&
          err.statusCode === 401 &&
          err.code === "LMS_AUTH_ERROR" &&
          err.message.includes("[Auth Error]")
      );
      assert.equal(fastApiCalls, 1);
      assert.equal(queueCalls, 0, "Case B: authError tuyệt đối 0 lần gọi taskQueue.enqueue!");

      // Also test via HTTP POST route -> HTTP 401 + code LMS_AUTH_ERROR, even when !forceLiveScrape with reportCard fallback!
      reportCardRepo.saveLmsSnapshot(fastCls, {
        classId: fastCls,
        classCode: fastCls,
        isRobotics: false,
        scrapedAt: "2026-12-16T08:00:00.000Z",
        btvnSessions: [
          {
            sessionNumber: 1,
            lessonId: "HW1_RC",
            title: "Homework 1",
            hasTheory: true,
            hasPractice: true,
            practiceTaskCount: 2,
            maxTheoryScore: 10,
            maxPracticeScore: 100,
          },
        ],
        students: [
          {
            studentId: "FAST_ST1",
            fullName: "Trần Hoàng Long",
            isActive: true,
            stageScores: {
              cp1Theory: null,
              cp1Practice: null,
              cp1Competency: null,
              cp2Theory: null,
              cp2Practice: null,
              cp2Competency: null,
              finalProduct: null,
              finalCompetency: null,
            },
            btvnScores: {
              1: {
                sessionNumber: 1,
                practiceRaw: null,
                theoryRaw: null,
                theoryMax: 10,
                practiceMax: 100,
              },
            }, // inferred -> forces live scrape!
          },
          {
            studentId: "FAST_ST2",
            fullName: "Nguyễn Minh Anh",
            isActive: true,
            stageScores: {
              cp1Theory: null,
              cp1Practice: null,
              cp1Competency: null,
              cp2Theory: null,
              cp2Practice: null,
              cp2Competency: null,
              finalProduct: null,
              finalCompetency: null,
            },
            btvnScores: {
              1: {
                sessionNumber: 1,
                practiceRaw: 100,
                theoryRaw: 10,
                theoryMax: 10,
                practiceMax: 100,
              },
            },
          },
        ],
      });
      queueCalls = 0;
      const route401Res = await btvnFromLmsPOST(
        new Request("http://127.0.0.1:3000/api/session-comments/btvn-from-lms", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({ classId: fastCls, sessionNumber: 2 }),
        })
      );
      assert.equal(route401Res.status, 401, "Route btvn-from-lms phải trả HTTP 401 khi fast API báo authError");
      const route401Json = await route401Res.json();
      assert.equal(route401Json.code, "LMS_AUTH_ERROR");
      assert.equal(queueCalls, 0, "Case B (non-forceLive): authError tuyệt đối không rơi về taskQueue hay cache cũ!");

      // Case C: cacheOnly: true -> BOTH tryFastPureApiScrapeClassScores AND taskQueue.enqueue === 0!
      fastApiCalls = 0;
      queueCalls = 0;
      const resC = await lookupPreviousSessionUnsubmittedBtvn({
        classId: fastCls,
        sessionNumber: 2,
        cacheOnly: true,
      });
      assert.equal(fastApiCalls, 0, "Case C: cacheOnly=true tuyệt đối 0 lần gọi tryFastPureApiScrapeClassScores!");
      assert.equal(queueCalls, 0, "Case C: cacheOnly=true tuyệt đối 0 lần gọi taskQueue.enqueue!");
      assert.equal(resC.cacheHit, true);

      // Even when cache misses in cacheOnly mode -> STILL 0 calls to BOTH!
      const emptyCls = "VT-C4K-FASTEMPTY";
      studentRepo.upsert({
        studentId: "FE_ST1",
        classId: emptyCls,
        fullName: "Lê Quốc Bảo",
        isActive: 1,
      });
      const resCMiss = await lookupPreviousSessionUnsubmittedBtvn({
        classId: emptyCls,
        sessionNumber: 2,
        cacheOnly: true,
      });
      assert.equal(resCMiss.status, "CACHE_MISS");
      assert.equal(fastApiCalls, 0, "Case C (CACHE_MISS): cacheOnly=true tuyệt đối 0 lần gọi fast pure-API!");
      assert.equal(queueCalls, 0, "Case C (CACHE_MISS): cacheOnly=true tuyệt đối 0 lần gọi taskQueue!");

      // Case D: tryFastPureApiScrapeClassScores returns `{ handled: false }` -> falls back cleanly to taskQueue.enqueue ONCE!
      fastApiCalls = 0;
      queueCalls = 0;
      (ScoreScraper as any).tryFastPureApiScrapeClassScores = async () => {
        fastApiCalls++;
        return { handled: false, reason: "NO_CACHED_TOKEN" };
      };
      (ScoreScraper as any).scrapeClassScores = async () => ({
        success: true,
        classId: fastCls,
        columns: liveCols,
        rows: liveRows,
        scrapedAt: "2026-12-17T09:05:00.000Z",
      });

      const resD = await lookupPreviousSessionUnsubmittedBtvn({
        classId: fastCls,
        sessionNumber: 2,
        forceLiveScrape: true,
      });
      assert.equal(fastApiCalls, 1, "Case D: thử fast pure-API 1 lần trước");
      assert.equal(queueCalls, 1, "Case D: khi handled=false phải fallback sang taskQueue.enqueue đúng 1 lần!");
      assert.equal(resD.source, "LIVE_SCRAPE");
      assert.deepEqual(resD.unsubmittedDisplayNames, ["Hoàng Long (bài 1, bài 2)"]);
    }
    console.log("  -> PASS SUITE 4.");

    console.log("\n✅ TẤT CẢ 4 SUITE KIỂM THỬ v3.9.43 (UI COLLAPSE + ZALO FALLBACK + BTVN FAST API) ĐẠT 100%!");
  } finally {
    (ScoreScraper as any).tryFastPureApiScrapeClassScores = origTryFastPureApi;
    (ScoreScraper as any).scrapeClassScores = origScrapeClassScores;
    (taskQueue as any).enqueue = origEnqueue;
    closeDb();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
    for (const item of baselineHashes) {
      assert.equal(
        sha256File(item.abs),
        item.sha,
        `SHA-256 protected file was unexpectedly modified: ${item.abs}`
      );
    }
  }
}

main().catch((err) => {
  console.error("❌ TEST v3.9.43 UI COLLAPSE + FAST API THẤT BẠI:", err);
  process.exit(1);
});
