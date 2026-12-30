/**
 * Isolated Checkpoint UI & Draft/Approve Routes Test Suite (v3.9.50)
 * Runs 100% inside os.tmpdir() with ZERO writes to production data/ or playwright-auth/.
 * Uses real esbuild-transpiled JSX rendering of `src/app/session-comments/page.tsx` + real SQLite + real route handlers.
 *
 * Covers:
 * - Suite 1: Route export hygiene (0 non-route exports) & client secret / VM-compatibility / modal DOM invariants.
 * - Suite 2: `POST /api/session-comments/save-draft`: strict `theoryQuestionResults` boolean[10] validation,
 *            score consistency (`<= 0.001`), 2dp `practiceScore` preservation, stale `theoryQuestionResults` cleanup,
 *            hash demotion on question-pattern edit, `rowVer` CAS guard, and `resolveRestoredLmsCheckpointScores2dp`.
 * - Suite 3: `POST /api/session-comments/approve`: strict `theoryQuestionResults`, Robotics 0.5-step enforcement,
 *            Coding manual-empty-LMS 0.5-step enforcement, Coding Denise 2dp non-regression (`3.75`), LEGO pass-through,
 *            `approvedSnapshotHash` integrity & `📊 Kết quả Checkpoint` header synchronization.
 * - Suite 4: Real rendered JSX Robotics Checkpoint 4/8 inline LT/TH inputs, Cách A `Q1..Q10` toggle/popover,
 *            1-to-1 sync with `[ĐNL]` modal, typing LT resets `theoryQuestionResults: null`, status pills (`Sẽ ghi lên LMS`, `Khác LMS`).
 * - Suite 5: Real rendered JSX Coding Checkpoint 5/9 Denise read-only priority (`🔒 Điểm Denise/LMS`) vs empty-LMS unlock.
 * - Suite 6: Real rendered JSX Phương án 1 LMS Overwrite Confirmation Modal (open, cancel, pinned snapshot confirm,
 *            bulk subset targeting, and race-condition LMS drift re-prompt).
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
    if (Array.isArray(item)) flattenChildren(item, out);
    else out.push(item);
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

function jsonPostReq(url: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      host: "127.0.0.1:3000",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

async function main() {
  const repoRoot = process.cwd();
  const protectedFiles = [
    "data/mindx_bot.db",
    "data/running_classes.json",
    "data/config/lms_class_ids.json",
    "data/config/grading_rubrics.json",
    "next-env.d.ts",
  ];
  const baselineHashes = protectedFiles
    .map((rel) => path.resolve(repoRoot, rel))
    .filter((abs) => fs.existsSync(abs))
    .map((abs) => ({ abs, sha: sha256File(abs) }));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3950-cp-ui-routes-"));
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
    process.env.GEMINI_API_KEY = "TEST_DUMMY_V3950_KEY";
  }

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
  const saveDraftMod = await import("../src/app/api/session-comments/save-draft/route");
  const approveMod = await import("../src/app/api/session-comments/approve/route");
  const listMod = await import("../src/app/api/session-comments/list/route");
  const cpSyncMod = await import("../src/app/api/session-comments/checkpoint-sync/route");

  const {
    calculateSha256,
    classSessionRepo,
    closeDb,
    extractCheckpointCoreSnapshotHash,
    reportCardRepo,
    sessionFeedbackRepo,
    studentRepo,
  } = sqliteMod;
  const { saveCoursesSyllabus, saveQuickTags, saveRunningClasses, saveZaloTemplates } =
    jsonConfigMod;
  const { POST: saveDraftPOST } = saveDraftMod;
  const { POST: approvePOST } = approveMod;
  const { GET: listGET } = listMod;
  const { POST: cpSyncPOST } = cpSyncMod;
  const { parseCheckpointDataJson } = cpCompMod;

  const pagePath = path.resolve(repoRoot, "src/app/session-comments/page.tsx");
  const pageSource = fs.readFileSync(pagePath, "utf8").replaceAll("\r\n", "\n");
  const marker = '\n  return (\n    <div className="space-y-6">';

  const instrumentedSource = pageSource.replace(
    marker,
    `\n  (globalThis as any).__scApi = {
    classCode, classId, setClassCode, setClassId,
    sessions, setSessions, selectedSessionId, setSelectedSessionId,
    students, setStudents, syllabusList, setSyllabusList,
    editingCompetencyStudentId, setEditingCompetencyStudentId,
    manualTheoryInput, manualPracticeInput,
    inlineCpDraftInputs, openTheoryQuestionsStudentId,
    checkpointOverwriteModal, isConfirmingCpOverwrite,
    statusMessage, studentServerMetaRef, studentEditVersionRef,
    loadClassData,
    handleCommitManualCpScore, handleResetManualCpScore,
    handleToggleTheoryQuestion, handleResetTheoryQuestionPattern,
    handleSaveToLms, handleApproveAndSaveLms, handleApproveAndSaveSingle,
    handleConfirmOverwriteCheckpointScores,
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

    const mockWindow = {
      localStorage: createMockStorage(),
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
      document: {},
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
    assert.equal(typeof Component, "function");

    const flush = async (maxRounds = 20) => {
      for (let round = 0; round < maxRounds; round++) {
        await new Promise((r) => setImmediate(r));
        if (dirty) {
          dirty = false;
          cursor = 0;
          lastTree = Component();
          const jobs = pendingEffects;
          pendingEffects = [];
          for (const fn of jobs) fn();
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

  const full9Comp = {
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
  const full7LegoComp = {
    knowledgeInClass: 5,
    skillComputational: 4,
    skillProblemSolving: 4,
    skillCreativity: 5,
    skillComputerUse: 4,
    skillCommunication: 4,
    attitudeInClass: 5,
  };

  try {
    console.log("=== BẮT ĐẦU KIỂM THỬ CÔ LẬP v3.9.50 (CHECKPOINT UI + SAVE-DRAFT + APPROVE) ===");

    // =========================================================================
    // [SUITE 1] Route Hygiene & Client Security / VM Contract
    // =========================================================================
    console.log("\n[SUITE 1] Kiểm tra 0 non-route exports, 0 secret leaks & VM compatibility...");
    assert.deepEqual(
      Object.keys(saveDraftMod),
      ["POST"],
      "save-draft/route.ts MUST export ONLY POST"
    );
    assert.deepEqual(
      Object.keys(approveMod),
      ["POST"],
      "approve/route.ts MUST export ONLY POST"
    );
    for (const secret of ["TEACHING_PASSWORD", "LMS_PASSWORD", "GEMINI_API_KEY"]) {
      assert.equal(
        pageSource.includes(secret),
        false,
        `session-comments/page.tsx must NEVER reference ${secret}`
      );
    }
    assert.equal(pageSource.includes("useMemo("), false, "page.tsx must not use useMemo");
    assert.equal(pageSource.includes("useCallback("), false, "page.tsx must not use useCallback");
    assert.equal(
      pageSource.includes(marker),
      true,
      "page.tsx must preserve canonical VM harness return marker"
    );
    console.log("  -> PASS SUITE 1.");

    // Seed isolated classes, sessions, syllabus & students
    saveQuickTags([
      {
        category: "regular_robotics",
        categoryName: "Robotics",
        track: "robotics",
        tags: [
          {
            id: "rob_good",
            label: "🤖 Lắp ráp & lập trình tốt",
            sentiment: "positive",
            role: "good",
            hint: "Lắp ráp và lập trình robot tốt",
          },
        ],
      },
      {
        category: "regular_coding",
        categoryName: "Lập trình",
        track: "coding",
        tags: [
          {
            id: "code_good",
            label: "✅ Tiếp thu tốt",
            sentiment: "positive",
            role: "good",
            hint: "Tiếp thu tốt",
          },
        ],
      },
    ]);
    saveZaloTemplates([]);
    saveCoursesSyllabus([
      {
        courseCode: "VEX",
        courseName: "VEX GO Robotics",
        description: "VEX",
        checkpointSessions: [4, 8],
        sessions: [
          {
            sessionNumber: 4,
            topic: "Kiểm tra Checkpoint 1 Robotics",
            keyKnowledge: ["Lắp ráp và điều khiển robot"],
            homeworkBrief: "Ôn tập sau Checkpoint 1",
          },
        ],
      },
      {
        courseCode: "PTA",
        courseName: "Python App Basic",
        description: "PTA",
        checkpointSessions: [5, 9],
        sessions: [
          {
            sessionNumber: 5,
            topic: "Kiểm tra Checkpoint 1 Python",
            keyKnowledge: ["Tổng hợp kiến thức buổi 1–5"],
            homeworkBrief: "Ôn tập sau Checkpoint 1",
          },
        ],
      },
      {
        courseCode: "ROB4I",
        courseName: "LEGO Robotics 4+",
        description: "LEGO",
        checkpointSessions: [5, 9],
        sessions: [
          {
            sessionNumber: 5,
            topic: "Checkpoint 1 LEGO",
            keyKnowledge: ["Mô hình LEGO"],
            homeworkBrief: "Ôn tập",
          },
        ],
      },
    ]);
    saveRunningClasses([
      { classCode: "VT-ROB-VEX50", courseName: "VEX50", status: "Running" },
      { classCode: "VT-C4K-PTA50", courseName: "PTA50", status: "Running" },
      { classCode: "VT-KIND-ROB4I50", courseName: "ROB4I50", status: "Running" },
    ]);

    const robClass = "VT-ROB-VEX50";
    const robSess = `${robClass}_SESS_04`;
    const codClass = "VT-C4K-PTA50";
    const codSess = `${codClass}_SESS_05`;
    const legoClass = "VT-KIND-ROB4I50";
    const legoSess = `${legoClass}_SESS_05`;

    classSessionRepo.upsert({
      classId: robClass,
      className: robClass,
      sessionId: robSess,
      sessionNumber: 4,
      topic: "Kiểm tra Checkpoint 1 Robotics",
      date: "19/12/2026",
    });
    classSessionRepo.upsert({
      classId: codClass,
      className: codClass,
      sessionId: codSess,
      sessionNumber: 5,
      topic: "Kiểm tra Checkpoint 1 Python",
      date: "19/12/2026",
    });
    classSessionRepo.upsert({
      classId: legoClass,
      className: legoClass,
      sessionId: legoSess,
      sessionNumber: 5,
      topic: "Checkpoint 1 LEGO",
      date: "19/12/2026",
    });

    studentRepo.upsert({
      studentId: "ST_ROB_1",
      classId: robClass,
      fullName: "Nguyễn Minh Khôi",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "ST_ROB_2",
      classId: robClass,
      fullName: "Trần Gia Hân",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "ST_COD_DENISE",
      classId: codClass,
      fullName: "Lê Hoàng Nam",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "ST_COD_TAB3",
      classId: codClass,
      fullName: "Phạm Bảo Châu",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "ST_COD_EMPTY",
      classId: codClass,
      fullName: "Võ Quốc Anh",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "ST_LEGO_1",
      classId: legoClass,
      fullName: "Đỗ Gia Minh",
      isActive: 1,
    });

    // =========================================================================
    // [SUITE 2] POST /api/session-comments/save-draft: Validation, CAS, Demotion & 2dp
    // =========================================================================
    console.log("\n[SUITE 2] Kiểm tra save-draft: validate theoryQuestionResults, 2dp TH, CAS & hạ trạng thái...");
    {
      const baseComment =
        "📊 **Kết quả Checkpoint 1:** Lý thuyết **3.5/5.0** | Thực hành **3.75/5.0** | Điểm năng lực **4.00/5.0**\n- **Điểm mạnh của học viên:** Con lắp ráp và lập trình robot chắc chắn.\n- **Điểm cần cải thiện:** Con cần rà soát kỹ cảm biến trước khi chạy thử.\n- **Lời khuyên:** Ba mẹ động viên con tiếp tục phát huy.";

      // 2a: Invalid theoryQuestionResults shapes MUST return HTTP 400
      for (const badTqr of [
        "invalid",
        [true, false], // len 2
        Array(9).fill(true), // len 9
        Array(11).fill(true), // len 11
        [1, 0, true, false, true, false, true, false, true, false], // non-boolean
        [true, true, true, true, true, true, true, false, false, null], // null element
      ]) {
        const res = await saveDraftPOST(
          jsonPostReq("http://127.0.0.1:3000/api/session-comments/save-draft", {
            classId: robClass,
            sessionId: robSess,
            studentId: "ST_ROB_1",
            checkpointData: { cpStage: 1, isRobotics: true, theoryQuestionResults: badTqr },
          })
        );
        assert.equal(res.status, 400, `Phải trả 400 cho theoryQuestionResults lỗi: ${JSON.stringify(badTqr)}`);
      }

      // 2b: Mismatched theoryQuestionResults vs theoryScore (> 0.001 or null) MUST return HTTP 400
      const q7Pattern = [false, true, true, true, true, true, true, true, false, false]; // 7 × 0.5 = 3.5
      for (const mismatchedLt of [4.0, 3.51, 3.0, null]) {
        const res = await saveDraftPOST(
          jsonPostReq("http://127.0.0.1:3000/api/session-comments/save-draft", {
            classId: robClass,
            sessionId: robSess,
            studentId: "ST_ROB_1",
            checkpointData: {
              cpStage: 1,
              isRobotics: true,
              theoryScore: mismatchedLt,
              theoryQuestionResults: q7Pattern,
            },
          })
        );
        assert.equal(
          res.status,
          400,
          `Phải trả 400 khi theoryScore (${mismatchedLt}) lệch theoryQuestionResults (3.5)`
        );
      }

      // 2c: Malformed lmsTheoryQuestionResults MUST return HTTP 400
      const badLmsTqrRes = await saveDraftPOST(
        jsonPostReq("http://127.0.0.1:3000/api/session-comments/save-draft", {
          classId: robClass,
          sessionId: robSess,
          studentId: "ST_ROB_1",
          checkpointData: { cpStage: 1, lmsTheoryQuestionResults: ["yes"] },
        })
      );
      assert.equal(badLmsTqrRes.status, 400);

      // 2d: Valid save-draft with boolean[10] + matching LT=3.5 + 2dp TH=3.75 succeeds & persists cleanly!
      const saveOkRes = await saveDraftPOST(
        jsonPostReq(
          "http://127.0.0.1:3000/api/session-comments/save-draft?cid=tabA&rev=1&base=0",
          {
            classId: robClass,
            sessionId: robSess,
            studentId: "ST_ROB_1",
            attendanceStatus: "PRESENT",
            finalText: baseComment,
            checkpointData: {
              cpStage: 1,
              isRobotics: true,
              theoryScore: 3.5,
              practiceScore: 3.75,
              theoryQuestionResults: q7Pattern,
              userEditedTheory: true,
              userEditedPractice: true,
              competencyScores: full9Comp,
            },
          }
        )
      );
      assert.equal(saveOkRes.status, 200);
      const saveOkJson = await saveOkRes.json();
      assert.equal(saveOkJson.success, true);

      const dbRow1 = sessionFeedbackRepo.findOne(robClass, robSess, "ST_ROB_1")!;
      const cpRow1 = parseCheckpointDataJson(dbRow1.checkpointDataJson)!;
      assert.equal(cpRow1.theoryScore, 3.5);
      assert.equal(cpRow1.practiceScore, 3.75, "save-draft phải giữ nguyên 2 chữ số thập phân 3.75 cho TH");
      assert.deepEqual(cpRow1.theoryQuestionResults, q7Pattern);

      // 2e: Omitting theoryScore when sending valid theoryQuestionResults derives theoryScore automatically
      const q8Pattern = [true, true, true, true, true, true, true, true, false, false]; // 4.0
      const deriveRes = await saveDraftPOST(
        jsonPostReq(
          `http://127.0.0.1:3000/api/session-comments/save-draft?cid=tabA&rev=2&base=${saveOkJson.versionMeta.rowVer}`,
          {
            classId: robClass,
            sessionId: robSess,
            studentId: "ST_ROB_1",
            checkpointData: {
              cpStage: 1,
              isRobotics: true,
              theoryQuestionResults: q8Pattern,
              userEditedTheory: true,
            },
          }
        )
      );
      assert.equal(deriveRes.status, 200);
      const deriveJson = await deriveRes.json();
      const cpAfterDerive = parseCheckpointDataJson(
        sessionFeedbackRepo.findOne(robClass, robSess, "ST_ROB_1")!.checkpointDataJson
      )!;
      assert.equal(cpAfterDerive.theoryScore, 4.0);
      assert.deepEqual(cpAfterDerive.theoryQuestionResults, q8Pattern);

      // 2f: Multi-tab CAS — stale tabB (fbase checkpointData:0) MUST be ignored & preserve tabA's q8Pattern!
      const staleRes = await saveDraftPOST(
        jsonPostReq(
          "http://127.0.0.1:3000/api/session-comments/save-draft?cid=tabB&rev=1&base=0&fbase=checkpointData:0&f=checkpointData",
          {
            classId: robClass,
            sessionId: robSess,
            studentId: "ST_ROB_1",
            checkpointData: {
              cpStage: 1,
              isRobotics: true,
              theoryScore: 1.0,
              theoryQuestionResults: [true, true, false, false, false, false, false, false, false, false],
            },
          }
        )
      );
      assert.equal(staleRes.status, 200);
      const staleJson = await staleRes.json();
      assert.equal(staleJson.staleIgnored, true, "Stale tabB checkpointData MUST be ignored by CAS");
      assert.deepEqual(
        parseCheckpointDataJson(
          sessionFeedbackRepo.findOne(robClass, robSess, "ST_ROB_1")!.checkpointDataJson
        )?.theoryQuestionResults,
        q8Pattern
      );

      // 2g: Updating theoryScore without theoryQuestionResults MUST clear stale theoryQuestionResults to null
      const changeLtOnlyRes = await saveDraftPOST(
        jsonPostReq(
          `http://127.0.0.1:3000/api/session-comments/save-draft?cid=tabA&rev=3&base=${deriveJson.versionMeta.rowVer}`,
          {
            classId: robClass,
            sessionId: robSess,
            studentId: "ST_ROB_1",
            checkpointData: {
              cpStage: 1,
              isRobotics: true,
              theoryScore: 3.5,
              userEditedTheory: true,
            },
          }
        )
      );
      assert.equal(changeLtOnlyRes.status, 200);
      const changeLtJson = await changeLtOnlyRes.json();
      const cpCleared = parseCheckpointDataJson(
        sessionFeedbackRepo.findOne(robClass, robSess, "ST_ROB_1")!.checkpointDataJson
      )!;
      assert.equal(cpCleared.theoryScore, 3.5);
      assert.equal(cpCleared.theoryQuestionResults, null);

      // 2h: Approve ST_ROB_1, then change ONLY theoryQuestionResults pattern (same LT=3.5) -> MUST demote APPROVED -> DRAFT!
      const app1Res = await approvePOST(
        jsonPostReq(
          `http://127.0.0.1:3000/api/session-comments/approve?cid=tabA&rev=3&base=${changeLtJson.versionMeta.rowVer}`,
          {
            classId: robClass,
            sessionId: robSess,
            studentId: "ST_ROB_1",
            approvedText: baseComment,
            expectedRowVer: changeLtJson.versionMeta.rowVer,
            checkpointData: cpCleared,
          }
        )
      );
      assert.equal(app1Res.status, 200, `Approve ST_ROB_1 phải trả 200`);
      const app1Json = await app1Res.json();
      assert.equal(
        sessionFeedbackRepo.findOne(robClass, robSess, "ST_ROB_1")?.status,
        "APPROVED"
      );

      const demoteRes = await saveDraftPOST(
        jsonPostReq(
          `http://127.0.0.1:3000/api/session-comments/save-draft?cid=tabA&rev=4&base=${app1Json.versionMeta.rowVer}`,
          {
            classId: robClass,
            sessionId: robSess,
            studentId: "ST_ROB_1",
            checkpointData: {
              cpStage: 1,
              isRobotics: true,
              theoryScore: 3.5,
              theoryQuestionResults: q7Pattern, // custom pattern differs from null!
              userEditedTheory: true,
            },
          }
        )
      );
      assert.equal(demoteRes.status, 200);
      assert.equal(
        sessionFeedbackRepo.findOne(robClass, robSess, "ST_ROB_1")?.status,
        "DRAFT",
        "Đổi pattern theoryQuestionResults sau khi duyệt PHẢI hạ APPROVED -> DRAFT!"
      );

      // 2i: Preserves resolveRestoredLmsCheckpointScores2dp -> resetting userEditedPractice restores 2dp slot score to Report Card
      reportCardRepo.saveLmsSnapshot(robClass, {
        classId: robClass,
        classCode: robClass,
        isRobotics: true,
        btvnSessions: [],
        students: [
          {
            studentId: "ST_ROB_1",
            fullName: "Nguyễn Minh Khôi",
            isActive: true,
            btvnBySession: {},
            stageScores: {
              cp1Theory: 3.5,
              cp1Practice: 3.75,
              cp1Competency: 4.0,
              cp2Theory: null,
              cp2Practice: null,
              cp2Competency: null,
              demoScore: null,
              finalCompetency: null,
            },
          },
        ],
        scrapedAt: new Date().toISOString(),
      } as any);
      const latestMeta = JSON.parse(
        sessionFeedbackRepo.findOne(robClass, robSess, "ST_ROB_1")?.versionMetaJson || '{"rowVer":0}'
      );
      const restoreRes = await saveDraftPOST(
        jsonPostReq(
          `http://127.0.0.1:3000/api/session-comments/save-draft?cid=tabA&rev=5&base=${latestMeta.rowVer}`,
          {
            classId: robClass,
            sessionId: robSess,
            studentId: "ST_ROB_1",
            checkpointData: {
              cpStage: 1,
              isRobotics: true,
              slotPracticeScore: 4.25,
              practiceScore: 4.25,
              userEditedPractice: false,
            },
          }
        )
      );
      assert.equal(restoreRes.status, 200);
      const rcAfterRestore = reportCardRepo.findOne(robClass);
      const rcSnap = JSON.parse(rcAfterRestore?.lmsSnapshotJson || "{}");
      assert.equal(
        rcSnap.students?.[0]?.stageScores?.cp1Practice,
        4.25,
        "resolveRestoredLmsCheckpointScores2dp phải khôi phục chính xác 4.25 vào Report Card"
      );
    }
    console.log("  -> PASS SUITE 2.");

    // =========================================================================
    // [SUITE 3] POST /api/session-comments/approve: 0.5-Step, Denise Non-Regression & Header Sync
    // =========================================================================
    console.log("\n[SUITE 3] Kiểm tra approve: 0.5-step Robotics/Coding manual, giữ Denise 3.75 & đồng bộ header...");
    {
      // 3a: Robotics non-0.5 theoryScore (3.3 & 3.75) MUST be rejected with HTTP 400
      sessionFeedbackRepo.upsert({
        classId: robClass,
        sessionId: robSess,
        studentId: "ST_ROB_2",
        attendanceStatus: "PRESENT",
        finalText:
          "📊 **Kết quả Checkpoint 1:** Lý thuyết **3.0/5.0** | Thực hành **4.0/5.0** | Điểm năng lực **4.00/5.0**\n- **Điểm mạnh của học viên:** Con học tốt.\n- **Điểm cần cải thiện:** Chưa có.\n- **Lời khuyên:** Tiếp tục cố gắng.",
        status: "DRAFT",
        checkpointDataJson: JSON.stringify({
          cpStage: 1,
          isRobotics: true,
          theoryScore: 3.3,
          practiceScore: 4.0,
          userEditedTheory: true,
          competencyScores: full9Comp,
          competencyAverage: 4.0,
        }),
      });
      // Reject even when checkpointData omitted in approve request (stored DB has 3.3!)
      const robBadStoredRes = await approvePOST(
        jsonPostReq("http://127.0.0.1:3000/api/session-comments/approve", {
          classId: robClass,
          sessionId: robSess,
          studentId: "ST_ROB_2",
          approvedText: sessionFeedbackRepo.findOne(robClass, robSess, "ST_ROB_2")!.finalText,
        })
      );
      assert.equal(robBadStoredRes.status, 400, "Approve Robotics với LT=3.3 lưu sẵn phải trả HTTP 400");
      const robBadStoredJson = await robBadStoredRes.json();
      assert.ok(String(robBadStoredJson.error || "").includes("0.5"));

      // Reject explicit 3.75 on Robotics
      const robBadBodyRes = await approvePOST(
        jsonPostReq("http://127.0.0.1:3000/api/session-comments/approve", {
          classId: robClass,
          sessionId: robSess,
          studentId: "ST_ROB_2",
          approvedText: sessionFeedbackRepo.findOne(robClass, robSess, "ST_ROB_2")!.finalText,
          checkpointData: {
            cpStage: 1,
            isRobotics: true,
            theoryScore: 3.75,
            practiceScore: 4.0,
            userEditedTheory: true,
            competencyScores: full9Comp,
          },
        })
      );
      assert.equal(robBadBodyRes.status, 400, "Approve Robotics với LT=3.75 phải trả HTTP 400");

      // 3b: Robotics valid LT=3.5 + 2dp TH=3.75 + custom Q pattern + STALE header in text -> 200 & header synced!
      const staleHeaderText =
        "📊 **Kết quả Checkpoint 1:** Lý thuyết **3.0/5.0** | Thực hành **4.0/5.0** | Điểm năng lực **4.00/5.0**\n- **Điểm mạnh của học viên:** Con học tốt.\n- **Điểm cần cải thiện:** Chưa có.\n- **Lời khuyên:** Tiếp tục cố gắng.";
      const q7Custom = [true, false, true, true, true, true, true, true, false, false];
      sessionFeedbackRepo.upsert({
        classId: robClass,
        sessionId: robSess,
        studentId: "ST_ROB_2",
        attendanceStatus: "PRESENT",
        finalText: staleHeaderText,
        status: "DRAFT",
        checkpointDataJson: JSON.stringify({
          cpStage: 1,
          isRobotics: true,
          theoryScore: 3.5,
          practiceScore: 3.75,
          theoryQuestionResults: q7Custom,
          userEditedTheory: true,
          userEditedPractice: true,
          competencyScores: full9Comp,
          competencyAverage: 4.0,
        }),
      });
      const robValidRes = await approvePOST(
        jsonPostReq("http://127.0.0.1:3000/api/session-comments/approve", {
          classId: robClass,
          sessionId: robSess,
          studentId: "ST_ROB_2",
          approvedText: staleHeaderText,
          checkpointData: {
            cpStage: 1,
            isRobotics: true,
            theoryScore: 3.5,
            practiceScore: 3.75,
            theoryQuestionResults: q7Custom,
            userEditedTheory: true,
            userEditedPractice: true,
            competencyScores: full9Comp,
          },
        })
      );
      assert.equal(robValidRes.status, 200, "Approve Robotics hợp lệ (LT=3.5, TH=3.75) phải trả 200");
      const robValidJson = await robValidRes.json();
      const robApprovedRow = sessionFeedbackRepo.findOne(robClass, robSess, "ST_ROB_2")!;
      const robApprovedText = String(robApprovedRow.finalText || "");
      assert.equal(robApprovedRow.status, "APPROVED");
      assert.ok(
        robApprovedText.includes("Lý thuyết **3.5/5.0** | Thực hành **3.75/5.0**"),
        `Header Checkpoint phải tự đồng bộ về 3.5 / 3.75 (actual=${robApprovedText})`
      );
      assert.equal(
        robApprovedRow.contentHash,
        calculateSha256(robApprovedText),
        "contentHash phải khớp với finalText đã đồng bộ header"
      );
      const parsedApprovedCp = parseCheckpointDataJson(robApprovedRow.checkpointDataJson)!;
      assert.equal(
        parsedApprovedCp.approvedSnapshotHash,
        extractCheckpointCoreSnapshotHash(robApprovedRow.checkpointDataJson, robClass),
        "approvedSnapshotHash phải khớp extractCheckpointCoreSnapshotHash"
      );
      assert.equal(robValidJson.contentHash, robApprovedRow.contentHash);

      // 3b-neg: Stale checkpointData (practiceScore=4.5 vs DB 3.75) MUST STILL return HTTP 409 (never bypass drift!)
      const robDriftRes = await approvePOST(
        jsonPostReq("http://127.0.0.1:3000/api/session-comments/approve", {
          classId: robClass,
          sessionId: robSess,
          studentId: "ST_ROB_2",
          approvedText: robApprovedText,
          expectedRowVer: robValidJson.versionMeta?.rowVer,
          checkpointData: {
            cpStage: 1,
            isRobotics: true,
            theoryScore: 3.5,
            practiceScore: 4.5, // mismatched vs DB 3.75!
            theoryQuestionResults: q7Custom,
            userEditedTheory: true,
            userEditedPractice: true,
            competencyScores: full9Comp,
          },
        })
      );
      assert.equal(
        robDriftRes.status,
        409,
        "Approve với checkpointData lệch DB (4.5 !== 3.75) PHẢI trả 409 Conflict (không được bỏ qua drift qua đồng bộ header)"
      );

      // 3c: Coding Denise NON-REGRESSION — Denise score LT=3.75 (slotTheoryScore=3.75 & #tab-3 slotTheoryScore=null) MUST PASS 200!
      const deniseText =
        "📊 **Kết quả Checkpoint 1:** Lý thuyết **3.75/5.0** | Thực hành **4.25/5.0** | Điểm năng lực **4.00/5.0**\n- **Điểm mạnh của học viên:** Con nắm vững Python.\n- **Điểm cần cải thiện:** Chú ý tên biến.\n- **Lời khuyên:** Tiếp tục luyện tập.";
      sessionFeedbackRepo.upsert({
        classId: codClass,
        sessionId: codSess,
        studentId: "ST_COD_DENISE",
        attendanceStatus: "PRESENT",
        finalText: deniseText,
        status: "DRAFT",
        checkpointDataJson: JSON.stringify({
          cpStage: 1,
          isRobotics: false,
          theoryScore: 3.75,
          practiceScore: 4.25,
          slotTheoryScore: 3.75,
          slotPracticeScore: 4.25,
          userEditedTheory: false,
          userEditedPractice: false,
          competencyScores: full9Comp,
          competencyAverage: 4.0,
        }),
      });
      const deniseSlotRes = await approvePOST(
        jsonPostReq("http://127.0.0.1:3000/api/session-comments/approve", {
          classId: codClass,
          sessionId: codSess,
          studentId: "ST_COD_DENISE",
          approvedText: deniseText,
          checkpointData: {
            cpStage: 1,
            isRobotics: false,
            theoryScore: 3.75,
            practiceScore: 4.25,
            slotTheoryScore: 3.75,
            slotPracticeScore: 4.25,
            userEditedTheory: false,
            userEditedPractice: false,
            competencyScores: full9Comp,
          },
        })
      );
      assert.equal(deniseSlotRes.status, 200, "Coding Denise (slot LT=3.75) TUYỆT ĐỐI KHÔNG được bị chặn!");

      sessionFeedbackRepo.upsert({
        classId: codClass,
        sessionId: codSess,
        studentId: "ST_COD_TAB3",
        attendanceStatus: "PRESENT",
        finalText: deniseText,
        status: "DRAFT",
        checkpointDataJson: JSON.stringify({
          cpStage: 1,
          isRobotics: false,
          theoryScore: 3.75,
          practiceScore: 4.25,
          slotTheoryScore: null,
          slotPracticeScore: null,
          userEditedTheory: false,
          userEditedPractice: false,
          competencyScores: full9Comp,
          competencyAverage: 4.0,
        }),
      });
      const deniseTab3Res = await approvePOST(
        jsonPostReq("http://127.0.0.1:3000/api/session-comments/approve", {
          classId: codClass,
          sessionId: codSess,
          studentId: "ST_COD_TAB3",
          approvedText: deniseText,
          checkpointData: {
            cpStage: 1,
            isRobotics: false,
            theoryScore: 3.75,
            practiceScore: 4.25,
            slotTheoryScore: null,
            slotPracticeScore: null,
            userEditedTheory: false,
            userEditedPractice: false,
            competencyScores: full9Comp,
          },
        })
      );
      assert.equal(deniseTab3Res.status, 200, "Coding Denise (#tab-3 LT=3.75, userEditedTheory=false) phải PASS 200!");

      // 3d: Coding manual entry when LMS has NO score (slotTheoryScore=null, userEditedTheory=true): 3.3 -> 400, 4.5 -> 200
      const codManualText =
        "📊 **Kết quả Checkpoint 1:** Lý thuyết **4.5/5.0** | Thực hành **4.0/5.0** | Điểm năng lực **4.00/5.0**\n- **Điểm mạnh của học viên:** Tốt.\n- **Điểm cần cải thiện:** Không.\n- **Lời khuyên:** Cố gắng.";
      sessionFeedbackRepo.upsert({
        classId: codClass,
        sessionId: codSess,
        studentId: "ST_COD_EMPTY",
        attendanceStatus: "PRESENT",
        finalText: codManualText,
        status: "DRAFT",
      });
      const codManualBadRes = await approvePOST(
        jsonPostReq("http://127.0.0.1:3000/api/session-comments/approve", {
          classId: codClass,
          sessionId: codSess,
          studentId: "ST_COD_EMPTY",
          approvedText: codManualText,
          checkpointData: {
            cpStage: 1,
            isRobotics: false,
            slotTheoryScore: null,
            slotPracticeScore: null,
            theoryScore: 3.3,
            practiceScore: 4.0,
            userEditedTheory: true,
            userEditedPractice: true,
            competencyScores: full9Comp,
          },
        })
      );
      assert.equal(codManualBadRes.status, 400, "Coding sửa tay khi LMS trống với LT=3.3 phải trả 400");

      const codManualGoodRes = await approvePOST(
        jsonPostReq("http://127.0.0.1:3000/api/session-comments/approve", {
          classId: codClass,
          sessionId: codSess,
          studentId: "ST_COD_EMPTY",
          approvedText: codManualText,
          checkpointData: {
            cpStage: 1,
            isRobotics: false,
            slotTheoryScore: null,
            slotPracticeScore: null,
            theoryScore: 4.5,
            practiceScore: 4.0,
            userEditedTheory: true,
            userEditedPractice: true,
            competencyScores: full9Comp,
          },
        })
      );
      assert.equal(codManualGoodRes.status, 200, "Coding sửa tay khi LMS trống với LT=4.5 phải PASS 200");

      // 3e: LEGO Robotics pass-through (theoryScore=null, 7 stars) -> 200
      const legoText =
        "📊 **Kết quả Checkpoint 1:** Điểm năng lực **4.43/5.0**\n- **Điểm mạnh của học viên:** Con lắp LEGO khéo.\n- **Điểm cần cải thiện:** Không.\n- **Lời khuyên:** Duy trì.";
      sessionFeedbackRepo.upsert({
        classId: legoClass,
        sessionId: legoSess,
        studentId: "ST_LEGO_1",
        attendanceStatus: "PRESENT",
        finalText: legoText,
        status: "DRAFT",
        checkpointDataJson: JSON.stringify({
          cpStage: 1,
          isRobotics: true,
          isLego: true,
          theoryScore: null,
          practiceScore: null,
          competencyScores: full7LegoComp,
        }),
      });
      const legoRes = await approvePOST(
        jsonPostReq("http://127.0.0.1:3000/api/session-comments/approve", {
          classId: legoClass,
          sessionId: legoSess,
          studentId: "ST_LEGO_1",
          approvedText: legoText,
          checkpointData: {
            cpStage: 1,
            isRobotics: true,
            isLego: true,
            theoryScore: null,
            practiceScore: null,
            competencyScores: full7LegoComp,
          },
        })
      );
      assert.equal(legoRes.status, 200, "LEGO Robotics Checkpoint 7 sao phải PASS 200");
    }
    console.log("  -> PASS SUITE 3.");

    // =========================================================================
    // [SUITE 4] Real JSX: Robotics Inline LT/TH + Cách A Q1..Q10 + Modal Sync + Status Pills
    // =========================================================================
    console.log("\n[SUITE 4] Kiểm tra JSX Robotics inline LT/TH, Cách A Q1..Q10, đồng bộ modal [ĐNL] & status pills...");
    {
      // Reset ST_ROB_1 to clean Robotics Buổi 4 row with empty LMS scores
      sessionFeedbackRepo.upsert({
        classId: robClass,
        sessionId: robSess,
        studentId: "ST_ROB_1",
        attendanceStatus: "PRESENT",
        quickTagsJson: JSON.stringify(["🤖 Lắp ráp & lập trình tốt"]),
        finalText:
          "📊 **Kết quả Checkpoint 1:** Lý thuyết **Chưa nhập** | Thực hành **Chưa nhập** | Điểm năng lực **4.00/5.0**\n- **Điểm mạnh của học viên:** Con lắp ráp chắc chắn.\n- **Điểm cần cải thiện:** Rà soát kỹ dây nối.\n- **Lời khuyên:** Tiếp tục phát huy.",
        status: "DRAFT",
        checkpointDataJson: JSON.stringify({
          cpStage: 1,
          isRobotics: true,
          theoryScore: null,
          practiceScore: null,
          slotTheoryScore: null,
          slotPracticeScore: null,
          theoryQuestionResults: null,
          userEditedTheory: false,
          userEditedPractice: false,
          competencyScores: full9Comp,
          competencyAverage: 4.0,
        }),
      });

      const realBackendFetch = async (url: string, init?: any) => {
        const full = url.startsWith("http") ? url : `http://127.0.0.1:3000${url}`;
        if (full.includes("/api/session-comments/list")) {
          return listGET(new Request(full, { headers: { host: "127.0.0.1:3000" } }));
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
        if (full.includes("/api/session-comments/approve")) {
          return approvePOST(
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
        if (full.includes("/api/session-comments/checkpoint-sync")) {
          return cpSyncPOST(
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
        return Response.json({ success: true, data: {} });
      };

      const h = createRenderedPageHarness({ fetchImpl: realBackendFetch });
      await h.flush();
      h.getApi().setClassCode(robClass);
      h.getApi().setClassId(robClass);
      h.getApi().setSelectedSessionId(robSess);
      await h.flush();

      // 4a: Inline LT/TH inputs & Q1..Q10 toggle render by default for Robotics!
      let tree = h.getTree();
      const ltInput = findByTestId(tree, "cp-inline-lt-input-ST_ROB_1");
      const thInput = findByTestId(tree, "cp-inline-th-input-ST_ROB_1");
      const qToggle = findByTestId(tree, "cp-theory-questions-toggle-ST_ROB_1");
      assert.ok(ltInput, "Robotics Buổi 4 phải hiển thị cp-inline-lt-input");
      assert.ok(thInput, "Robotics Buổi 4 phải hiển thị cp-inline-th-input");
      assert.ok(qToggle, "Robotics Buổi 4 phải hiển thị cp-theory-questions-toggle");
      assert.equal(findByTestId(tree, "cp-readonly-denise-chip-ST_ROB_1"), undefined);

      // 4b: Invalid LT=3.3 inline shows error and does NOT corrupt SQLite!
      await h.getApi().handleCommitManualCpScore("ST_ROB_1", "theory", "3.3");
      await h.flush();
      assert.equal(h.getApi().statusMessage?.type, "error");
      assert.ok(String(h.getApi().statusMessage?.text || "").includes("0.5"));
      assert.equal(
        parseCheckpointDataJson(sessionFeedbackRepo.findOne(robClass, robSess, "ST_ROB_1")!.checkpointDataJson)?.theoryScore,
        null
      );

      // 4c: Commit valid LT=3.5 & TH=4.25 inline -> persists, updates badge & header, shows "Sẽ ghi lên LMS"!
      await h.getApi().handleCommitManualCpScore("ST_ROB_1", "theory", "3.5");
      await h.flush();
      await h.getApi().handleCommitManualCpScore("ST_ROB_1", "practice", "4.25");
      await h.flush();

      tree = h.getTree();
      const badgeText = getTextContent(findByTestId(tree, "cp-score-badge-ST_ROB_1"));
      assert.ok(badgeText.includes("LT: 3.5"), `Badge phải hiện LT: 3.5 (actual=${badgeText})`);
      assert.ok(badgeText.includes("TH: 4.25"), `Badge phải hiện TH: 4.25 (actual=${badgeText})`);
      const syncPill = findByTestId(tree, "cp-score-sync-pill-ST_ROB_1");
      assert.ok(syncPill, "Phải hiển thị status pill khi LMS chưa có điểm");
      assert.equal(getTextContent(syncPill).trim(), "Sẽ ghi lên LMS");
      const robStu1 = h.getApi().students.find((s: any) => s.studentId === "ST_ROB_1");
      assert.ok(
        String(robStu1?.finalText || "").includes("Lý thuyết **3.5/5.0** | Thực hành **4.25/5.0**"),
        `Header Checkpoint phải cập nhật ngay sau khi nhập inline (actual=${robStu1?.finalText})`
      );

      // 4d: Open Cách A Q1..Q10 popover -> 7/10 auto-checked (Q1..Q7 true, Q8..Q10 false)
      findByTestId(tree, "cp-theory-questions-toggle-ST_ROB_1")!.props.onClick();
      await h.flush();
      tree = h.getTree();
      const popover = findByTestId(tree, "cp-theory-questions-popover-ST_ROB_1");
      assert.ok(popover, "Bấm nút Câu phải mở cp-theory-questions-popover");
      for (let q = 1; q <= 10; q++) {
        const cb = findByTestId(tree, `cp-theory-q-ST_ROB_1-${q}`);
        assert.ok(cb, `Phải có checkbox Q${q}`);
        assert.equal(cb.props.checked, q <= 7, `Q${q} phải là ${q <= 7} khi LT=3.5`);
      }

      // 4e: Open [ĐNL] modal simultaneously and verify 1-to-1 sync on checkbox toggle!
      h.getApi().setEditingCompetencyStudentId("ST_ROB_1");
      await h.flush();
      assert.equal(h.getApi().manualTheoryInput, "3.5");
      assert.equal(h.getApi().manualPracticeInput, "4.25");

      // Uncheck Q1 -> LT immediately becomes 3.0 (6/10) with custom theoryQuestionResults = [F, T*6, F*3]!
      await h.getApi().handleToggleTheoryQuestion("ST_ROB_1", 0);
      await h.flush();
      tree = h.getTree();
      assert.equal(
        findByTestId(tree, "cp-inline-lt-input-ST_ROB_1")?.props.value,
        "3.0",
        "Bỏ tích Q1 phải cập nhật ngay cp-inline-lt-input thành 3.0"
      );
      assert.equal(
        h.getApi().manualTheoryInput,
        "3.0",
        "Bỏ tích Q1 phải đồng bộ ngay manualTheoryInput trong modal [ĐNL] thành 3.0"
      );
      const stuAfterQ1 = h.getApi().students.find((s: any) => s.studentId === "ST_ROB_1");
      const expectedAfterQ1 = [false, true, true, true, true, true, true, false, false, false];
      assert.equal(stuAfterQ1.checkpointData.theoryScore, 3.0);
      assert.deepEqual(
        stuAfterQ1.checkpointData.theoryQuestionResults,
        expectedAfterQ1,
        "Sau khi bỏ tích Q1 + checkpoint-sync + loadClassData phải giữ nguyên mảng theoryQuestionResults tùy chỉnh"
      );
      assert.deepEqual(
        parseCheckpointDataJson(
          sessionFeedbackRepo.findOne(robClass, robSess, "ST_ROB_1")!.checkpointDataJson
        )?.theoryQuestionResults,
        expectedAfterQ1,
        "SQLite phải giữ nguyên theoryQuestionResults sau checkpoint-sync"
      );
      assert.ok(
        String(stuAfterQ1.finalText || "").includes("Lý thuyết **3.0/5.0**"),
        "Header Checkpoint phải cập nhật ngay về 3.0/5.0 khi bỏ tích Q1"
      );
      assert.equal(
        findByTestId(tree, "cp-theory-q-ST_ROB_1-1")?.props.checked,
        false
      );
      assert.equal(
        findByTestId(tree, "cp-theory-q-ST_ROB_1-2")?.props.checked,
        true
      );
      assert.equal(
        findByTestId(tree, "cp-modal-theory-q-1")?.props.checked,
        false,
        "Checkbox Q1 trong modal [ĐNL] phải đồng bộ 1-1 với inline popover"
      );

      // 4f: Typing LT=4.0 directly resets theoryQuestionResults to null (auto-ticks Q1..Q8)!
      await h.getApi().handleCommitManualCpScore("ST_ROB_1", "theory", "4.0");
      await h.flush();
      tree = h.getTree();
      const dbAfterDirectLt = parseCheckpointDataJson(
        sessionFeedbackRepo.findOne(robClass, robSess, "ST_ROB_1")!.checkpointDataJson
      )!;
      assert.equal(dbAfterDirectLt.theoryScore, 4.0);
      assert.equal(
        dbAfterDirectLt.theoryQuestionResults,
        null,
        "Gõ trực tiếp LT phải đặt lại theoryQuestionResults = null (auto-tick N câu đầu)"
      );
      assert.equal(findByTestId(tree, "cp-theory-q-ST_ROB_1-1")?.props.checked, true);
      assert.equal(findByTestId(tree, "cp-theory-q-ST_ROB_1-8")?.props.checked, true);
      assert.equal(findByTestId(tree, "cp-theory-q-ST_ROB_1-9")?.props.checked, false);

      // 4g: When LMS slot already has different score (slotTheoryScore: 3.0, slotPracticeScore: 4.0), status pill shows "Khác LMS"!
      h.getApi().setStudents((prev: any[]) =>
        prev.map((s) =>
          s.studentId === "ST_ROB_1"
            ? {
                ...s,
                checkpointData: {
                  ...s.checkpointData,
                  slotTheoryScore: 3.0,
                  slotPracticeScore: 4.0,
                },
              }
            : s
        )
      );
      await h.flush();
      assert.equal(
        getTextContent(findByTestId(h.getTree(), "cp-score-sync-pill-ST_ROB_1")).trim(),
        "Khác LMS",
        "Khi điểm Bot khác điểm LMS phải hiện pill 'Khác LMS'"
      );
    }
    console.log("  -> PASS SUITE 4.");

    // =========================================================================
    // [SUITE 5] Real JSX: Coding Denise Read-Only Priority vs Empty-LMS Manual Unlock
    // =========================================================================
    console.log("\n[SUITE 5] Kiểm tra JSX Coding Denise chỉ đọc vs mở khóa khi LMS chưa có điểm...");
    {
      // Reset ST_COD_EMPTY to have NO LMS/Denise score yet
      sessionFeedbackRepo.upsert({
        classId: codClass,
        sessionId: codSess,
        studentId: "ST_COD_EMPTY",
        attendanceStatus: "PRESENT",
        finalText:
          "📊 **Kết quả Checkpoint 1:** Lý thuyết **Chưa nhập** | Thực hành **Chưa nhập** | Điểm năng lực **4.00/5.0**\n- **Điểm mạnh của học viên:** Tốt.\n- **Điểm cần cải thiện:** Không.\n- **Lời khuyên:** Cố gắng.",
        status: "DRAFT",
        checkpointDataJson: JSON.stringify({
          cpStage: 1,
          isRobotics: false,
          theoryScore: null,
          practiceScore: null,
          slotTheoryScore: null,
          slotPracticeScore: null,
          userEditedTheory: false,
          userEditedPractice: false,
          competencyScores: full9Comp,
          competencyAverage: 4.0,
        }),
      });

      const h = createRenderedPageHarness({
        fetchImpl: async (url: string, init?: any) => {
          const full = url.startsWith("http") ? url : `http://127.0.0.1:3000${url}`;
          if (full.includes("/api/session-comments/list")) {
            return listGET(new Request(full, { headers: { host: "127.0.0.1:3000" } }));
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
          if (full.includes("/api/session-comments/checkpoint-sync")) {
            return cpSyncPOST(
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
          return Response.json({ success: true, data: {} });
        },
      });
      await h.flush();
      h.getApi().setClassCode(codClass);
      h.getApi().setClassId(codClass);
      h.getApi().setSelectedSessionId(codSess);
      await h.flush();

      const tree = h.getTree();
      // ST_COD_DENISE (slotTheoryScore=3.75, slotPracticeScore=4.25): MUST be read-only Denise priority!
      assert.ok(
        findByTestId(tree, "cp-readonly-denise-chip-ST_COD_DENISE"),
        "Coding có điểm Denise/LMS phải hiện chip chỉ đọc cp-readonly-denise-chip"
      );
      assert.equal(
        findByTestId(tree, "cp-inline-lt-input-ST_COD_DENISE"),
        undefined,
        "Coding đã có điểm Denise KHÔNG được hiện ô nhập inline LT"
      );
      assert.equal(
        findByTestId(tree, "cp-inline-th-input-ST_COD_DENISE"),
        undefined,
        "Coding đã có điểm Denise KHÔNG được hiện ô nhập inline TH"
      );
      assert.equal(findByTestId(tree, "cp-theory-questions-toggle-ST_COD_DENISE"), undefined);
      assert.ok(
        getTextContent(findByTestId(tree, "cp-score-badge-ST_COD_DENISE")).includes("LT: 3.75")
      );

      // ST_COD_TAB3 (#tab-3 Denise score, userEditedTheory=false): ALSO read-only Denise priority!
      assert.ok(findByTestId(tree, "cp-readonly-denise-chip-ST_COD_TAB3"));
      assert.equal(findByTestId(tree, "cp-inline-lt-input-ST_COD_TAB3"), undefined);

      // ST_COD_EMPTY (no LMS/Denise score yet): MUST unlock inline LT/TH inputs & Q1..Q10 toggle!
      assert.equal(findByTestId(tree, "cp-readonly-denise-chip-ST_COD_EMPTY"), undefined);
      assert.ok(
        findByTestId(tree, "cp-inline-lt-input-ST_COD_EMPTY"),
        "Coding chưa có điểm LMS/Denise phải mở khóa ô nhập inline LT"
      );
      assert.ok(findByTestId(tree, "cp-inline-th-input-ST_COD_EMPTY"));
      assert.ok(findByTestId(tree, "cp-theory-questions-toggle-ST_COD_EMPTY"));

      // Entering LT=4.0 manually keeps inline unlocked & shows "Sẽ ghi lên LMS"
      await h.getApi().handleCommitManualCpScore("ST_COD_EMPTY", "theory", "4.0");
      await h.flush();
      assert.ok(findByTestId(h.getTree(), "cp-inline-lt-input-ST_COD_EMPTY"));
      assert.equal(
        getTextContent(findByTestId(h.getTree(), "cp-score-sync-pill-ST_COD_EMPTY")).trim(),
        "Sẽ ghi lên LMS"
      );
    }
    console.log("  -> PASS SUITE 5.");

    // =========================================================================
    // [SUITE 6] Real JSX: Phương án 1 LMS Overwrite Confirmation Modal + Drift Protection
    // =========================================================================
    console.log("\n[SUITE 6] Kiểm tra JSX Modal xác nhận ghi đè điểm LMS (Phương án 1: Hủy, Xác nhận & Drift)...");
    {
      const saveLmsRequests: any[] = [];
      let saveLmsCallIdx = 0;

      const h = createRenderedPageHarness({
        fetchImpl: async (url: string, init?: any) => {
          const full = url.startsWith("http") ? url : `http://127.0.0.1:3000${url}`;
          if (full.includes("/api/session-comments/list")) {
            return listGET(new Request(full, { headers: { host: "127.0.0.1:3000" } }));
          }
          if (full.includes("/api/session-comments/save-lms")) {
            const parsedBody = JSON.parse(init?.body || "{}");
            saveLmsRequests.push(parsedBody);
            saveLmsCallIdx++;
            if (saveLmsCallIdx === 1) {
              // First bulk call: ST_ROB_2 verified, ST_ROB_1 needs overwrite confirmation!
              return Response.json({
                success: false,
                error: "Cần xác nhận ghi đè điểm Checkpoint cho 1 học viên.",
                checkpointScoreConflicts: [
                  {
                    code: "CHECKPOINT_SCORE_OVERWRITE_CONFIRM_REQUIRED",
                    studentId: "ST_ROB_1",
                    fullName: "Nguyễn Minh Khôi",
                    liveTheoryScore: 3.0,
                    livePracticeScore: 4.0,
                    localTheoryScore: 4.0,
                    localPracticeScore: 4.25,
                    reason: "Điểm trên Bot khác điểm hiện có trên LMS.",
                  },
                ],
                data: {
                  totalCandidates: 2,
                  verifiedCount: 1,
                  failedCount: 1,
                  skippedVerifiedCount: 0,
                  results: [
                    { studentId: "ST_ROB_2", success: true },
                    {
                      studentId: "ST_ROB_1",
                      success: false,
                      errorCode: "CHECKPOINT_SCORE_OVERWRITE_CONFIRM_REQUIRED",
                      error: "Cần xác nhận ghi đè điểm Kiểm tra.",
                    },
                  ],
                },
              });
            }
            if (saveLmsCallIdx === 2) {
              // Re-triggered call -> returns 2 conflicts (to test multi-student studentIds + snapshots!)
              return Response.json({
                success: false,
                error: "Cần xác nhận ghi đè điểm Checkpoint cho 2 học viên.",
                checkpointScoreConflicts: [
                  {
                    code: "CHECKPOINT_SCORE_OVERWRITE_CONFIRM_REQUIRED",
                    studentId: "ST_ROB_1",
                    fullName: "Nguyễn Minh Khôi",
                    liveTheoryScore: 3.0,
                    livePracticeScore: 4.0,
                    localTheoryScore: 4.0,
                    localPracticeScore: 4.25,
                    reason: "Khác LMS",
                  },
                  {
                    code: "CHECKPOINT_SCORE_OVERWRITE_CONFIRM_REQUIRED",
                    studentId: "ST_ROB_2",
                    fullName: "Trần Gia Hân",
                    liveTheoryScore: 2.5,
                    livePracticeScore: 3.5,
                    localTheoryScore: 3.5,
                    localPracticeScore: 3.75,
                    reason: "Khác LMS",
                  },
                ],
                data: {
                  totalCandidates: 2,
                  verifiedCount: 0,
                  failedCount: 2,
                  results: [],
                },
              });
            }
            if (saveLmsCallIdx === 3) {
              // Confirm attempt hits race-condition LMS drift on ST_ROB_1 (live score changed 3.0 -> 3.5)!
              return Response.json({
                success: false,
                error: "Điểm trên LMS vừa thay đổi.",
                checkpointScoreConflicts: [
                  {
                    code: "CHECKPOINT_SCORE_OVERWRITE_CONFIRM_REQUIRED",
                    studentId: "ST_ROB_1",
                    fullName: "Nguyễn Minh Khôi",
                    liveTheoryScore: 3.5,
                    livePracticeScore: 4.0,
                    localTheoryScore: 4.0,
                    localPracticeScore: 4.25,
                    reason: "Điểm LMS đã đổi trong lúc xác nhận",
                  },
                ],
                data: {
                  totalCandidates: 2,
                  verifiedCount: 1,
                  failedCount: 1,
                  results: [
                    { studentId: "ST_ROB_2", success: true },
                    {
                      studentId: "ST_ROB_1",
                      success: false,
                      errorCode: "CHECKPOINT_SCORE_OVERWRITE_CONFIRM_REQUIRED",
                    },
                  ],
                },
              });
            }
            // Call 4: Confirm refreshed snapshot succeeds cleanly!
            return Response.json({
              success: true,
              data: {
                totalCandidates: 1,
                verifiedCount: 1,
                failedCount: 0,
                skippedVerifiedCount: 0,
                results: [{ studentId: "ST_ROB_1", success: true }],
              },
            });
          }
          return Response.json({ success: true, data: {} });
        },
      });
      await h.flush();
      h.getApi().setClassCode(robClass);
      h.getApi().setClassId(robClass);
      h.getApi().setSelectedSessionId(robSess);
      await h.flush();

      // 6a: Trigger bulk save-lms -> opens Overwrite Confirmation Modal comparing LMS vs Bot
      await h.getApi().handleSaveToLms();
      await h.flush();
      let tree = h.getTree();
      const modal = findByTestId(tree, "cp-overwrite-confirm-modal");
      assert.ok(modal, "Phải mở modal cp-overwrite-confirm-modal khi save-lms trả checkpointScoreConflicts");
      const row1Text = getTextContent(findByTestId(tree, "cp-overwrite-row-ST_ROB_1"));
      assert.ok(row1Text.includes("Nguyễn Minh Khôi"), `Hàng modal phải hiện tên học viên: ${row1Text}`);
      assert.ok(row1Text.includes("LT: 3.0 / TH: 4.0"), `Phải hiện điểm LMS cũ: ${row1Text}`);
      assert.ok(row1Text.includes("LT: 4.0 / TH: 4.25"), `Phải hiện điểm Bot mới: ${row1Text}`);

      // 6b: Click "Hủy (Giữ nguyên LMS)" -> closes modal cleanly with 0 extra save-lms calls!
      const cancelBtn = findByTestId(tree, "cp-overwrite-cancel-btn");
      assert.ok(cancelBtn);
      assert.equal(getTextContent(cancelBtn).trim(), "Hủy (Giữ nguyên LMS)");
      cancelBtn.props.onClick();
      await h.flush();
      assert.equal(findByTestId(h.getTree(), "cp-overwrite-confirm-modal"), undefined);
      assert.equal(saveLmsRequests.length, 1, "Bấm Hủy tuyệt đối không được gọi lại save-lms");

      // 6c: Trigger 2-student conflict -> click Confirm -> sends ONLY those 2 studentIds + pinned snapshots!
      await h.getApi().handleSaveToLms();
      await h.flush();
      const confirmBtn = findByTestId(h.getTree(), "cp-overwrite-confirm-btn");
      assert.ok(confirmBtn);
      assert.equal(getTextContent(confirmBtn).trim(), "Xác nhận ghi đè điểm lên LMS");
      confirmBtn.props.onClick();
      await h.flush();

      assert.equal(saveLmsRequests.length, 3);
      const confirmReq = saveLmsRequests[2];
      assert.deepEqual(confirmReq.studentIds, ["ST_ROB_1", "ST_ROB_2"]);
      assert.equal(confirmReq.studentId, undefined);
      assert.deepEqual(confirmReq.confirmOverwriteCheckpointStudentIds, ["ST_ROB_1", "ST_ROB_2"]);
      assert.deepEqual(confirmReq.confirmOverwriteCheckpointSnapshots, {
        ST_ROB_1: {
          liveTheoryScore: 3.0,
          livePracticeScore: 4.0,
          localTheoryScore: 4.0,
          localPracticeScore: 4.25,
        },
        ST_ROB_2: {
          liveTheoryScore: 2.5,
          livePracticeScore: 3.5,
          localTheoryScore: 3.5,
          localPracticeScore: 3.75,
        },
      });

      // 6d: Because call 3 simulated LMS drift (3.0 -> 3.5 on ST_ROB_1), modal MUST stay open with drift alert & fresh live score!
      tree = h.getTree();
      assert.ok(findByTestId(tree, "cp-overwrite-confirm-modal"), "Khi LMS drift phải giữ modal mở");
      assert.ok(findByTestId(tree, "cp-overwrite-drift-alert"), "Khi LMS drift phải hiện cảnh báo drift");
      assert.ok(
        getTextContent(findByTestId(tree, "cp-overwrite-row-ST_ROB_1")).includes("LT: 3.5 / TH: 4.0"),
        "Modal phải cập nhật điểm live LMS mới nhất (3.5 / 4.0)"
      );
      assert.equal(
        findByTestId(tree, "cp-overwrite-row-ST_ROB_2"),
        undefined,
        "ST_ROB_2 đã lưu xong không được xuất hiện lại trong modal"
      );

      // 6e: Confirm refreshed single-student snapshot -> passes studentId="ST_ROB_1" + pinned live=3.5 -> succeeds & closes modal!
      findByTestId(tree, "cp-overwrite-confirm-btn")!.props.onClick();
      await h.flush();
      assert.equal(saveLmsRequests.length, 4);
      const retryReq = saveLmsRequests[3];
      assert.equal(retryReq.studentId, "ST_ROB_1");
      assert.equal(retryReq.studentIds, undefined);
      assert.deepEqual(retryReq.confirmOverwriteCheckpointStudentIds, ["ST_ROB_1"]);
      assert.deepEqual(retryReq.confirmOverwriteCheckpointSnapshots, {
        ST_ROB_1: {
          liveTheoryScore: 3.5,
          livePracticeScore: 4.0,
          localTheoryScore: 4.0,
          localPracticeScore: 4.25,
        },
      });
      assert.equal(
        findByTestId(h.getTree(), "cp-overwrite-confirm-modal"),
        undefined,
        "Sau khi xác nhận thành công phải đóng modal"
      );
      assert.equal(h.getApi().statusMessage?.type, "success");
    }
    console.log("  -> PASS SUITE 6.");

    console.log("\n✅ TẤT CẢ 6 SUITE KIỂM THỬ v3.9.50 (CHECKPOINT UI + SAVE-DRAFT + APPROVE) ĐẠT 100%!");
  } finally {
    closeDb();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
    for (const item of baselineHashes) {
      assert.equal(
        sha256File(item.abs),
        item.sha,
        `CRITICAL: Tệp bảo vệ đã bị thay đổi ngoài ý muốn: ${item.abs}`
      );
    }
  }
}

main().catch((err) => {
  console.error("❌ KIỂM THỬ v3.9.50 THẤT BẠI:", err);
  process.exit(1);
});
