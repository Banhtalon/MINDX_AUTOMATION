/**
 * ISOLATED REGRESSION & VERIFICATION SUITE — v3.9.49
 * Workstream 2:
 *   - Real MindX LMS BTVN `IN_PROGRESS` 3-state contract (evidence -> DONE,
 *     explicit integer submittedCount===0 & 0 evidence -> NOT_SUBMITTED,
 *     missing/non-zero submittedCount & 0 evidence -> fail-closed NEEDS_REVIEW).
 *   - Vietnamese `formatBtvnNeedsReviewReasonVi` mapping (0 raw ALL_CAPS codes in UI)
 *     + crisp unattached preview explanation note.
 *   - `Copy Zalo` (`copyToClipboard`) primary + offscreen read-only `<textarea>` +
 *     `document.execCommand("copy")` fallback + DOM cleanup + both-fail error banner.
 *   - Optional `--live` flag: 100% isolated read-only live verification against `VT-C4K-PTI12` S6
 *     (copies token & DB into `os.tmpdir()`; NEVER touches live `data/` or `playwright-auth/`).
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

const LIVE_MODE = process.argv.includes("--live");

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
  return { type, props: { ...(props || {}), children }, children };
}

function isVNode(node: any): node is VNode {
  return Boolean(node && typeof node === "object" && "type" in node && "props" in node);
}

function findAllNodes(node: any, predicate: (n: VNode) => boolean, acc: VNode[] = []): VNode[] {
  if (!isVNode(node)) return acc;
  if (predicate(node)) acc.push(node);
  for (const child of node.children || []) findAllNodes(child, predicate, acc);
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

async function main() {
  const repoRoot = process.cwd();
  const protectedPaths = [
    "data/mindx_bot.db",
    "data/running_classes.json",
    "data/config/lms_class_ids.json",
    "playwright-auth/lms_token_teacher.json",
  ]
    .map((rel) => path.resolve(repoRoot, rel))
    .filter((abs) => fs.existsSync(abs))
    .map((abs) => ({ abs, sha: sha256File(abs) }));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-v3949-btvn-copy-"));
  const tmpDataDir = path.join(tmpRoot, "data");
  const tmpConfigDir = path.join(tmpDataDir, "config");
  const tmpTokenDir = path.join(tmpRoot, "tokens");
  const tmpDbPath = path.join(tmpDataDir, "mindx_bot.db");
  const tmpLmsClassIdsPath = path.join(tmpConfigDir, "lms_class_ids.json");
  fs.mkdirSync(tmpConfigDir, { recursive: true });
  fs.mkdirSync(tmpTokenDir, { recursive: true });

  process.env.MINDX_DATA_DIR = tmpDataDir;
  process.env.MINDX_CONFIG_DIR = tmpConfigDir;
  process.env.MINDX_DB_PATH = tmpDbPath;
  process.env.MINDX_LMS_TOKEN_DIR = tmpTokenDir;
  process.env.MINDX_ROLE_STATE_DIR = path.join(tmpRoot, "role-state");
  process.env.MINDX_TEACHING_SESSION_DIR = path.join(tmpRoot, "teaching-session");
  process.env.MINDX_LMS_CLASS_IDS_PATH = tmpLmsClassIdsPath;
  process.env.MINDX_RUNNING_CLASSES_PATH = path.join(tmpDataDir, "running_classes.json");
  process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
  process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
  process.env.MINDX_ALLOW_TEST_HOSTS = "1";
  process.env.MINDX_LMS_API_READ = "true";

  const sqliteMod = await import("../src/lib/db/sqlite");
  const hwCompMod = await import("../src/lib/report-card/homework-completion-helpers");
  const { ScoreScraper } = await import("../src/lib/playwright/scrape-scores");
  const { lookupPreviousSessionUnsubmittedBtvn } = await import(
    "../src/lib/homework/lms-btvn-lookup"
  );
  const zaloMod = await import("../src/lib/zalo/zalo-summary");
  const qcGuardMod = await import("../src/lib/comments/comment-qc-guard");
  const quickTagMod = await import("../src/lib/quick-tags");
  const cpCompMod = await import("../src/lib/checkpoint/checkpoint-competency");
  const lmsClassUrlMod = await import("../src/lib/lms/lms-class-url");
  const zaloRichMod = await import("../src/lib/zalo/zalo-rich-text");
  const courseProgMod = await import("../src/lib/curriculum/course-progression");

  const { closeDb, studentRepo, scoreMatrixRepo } = sqliteMod;
  const {
    evaluateZaloHomeworkCellStatus,
    formatBtvnNeedsReviewReasonVi,
    isConfirmedUnsubmittedInProgress,
  } = hwCompMod;

  try {
    console.log("=== BỘ KIỂM THỬ v3.9.49: BTVN IN_PROGRESS + VIETNAMESE REASONS + COPY ZALO FALLBACK ===");

    // =========================================================================
    // SUITE 1: All 3 IN_PROGRESS states (unit, scraper, cell-level, E2E PTI12 shape)
    // =========================================================================
    console.log("\n[1] Kiểm tra 3 trạng thái IN_PROGRESS (có minh chứng / submittedCount=0 / thiếu submittedCount)...");

    // 1a. Helper `isConfirmedUnsubmittedInProgress`
    assert.equal(
      isConfirmedUnsubmittedInProgress({
        rawLmsStatus: "IN_PROGRESS",
        submittedCount: 0,
        submittedAt: "",
        attachments: [],
      }),
      true
    );
    assert.equal(
      isConfirmedUnsubmittedInProgress({
        status: "IN_PROGRESS",
        submittedCount: 0,
        submittedAt: null,
        content: { attachments: [] },
      }),
      true
    );
    assert.equal(
      isConfirmedUnsubmittedInProgress({
        rawLmsStatus: "IN_PROGRESS",
        submittedCount: 1,
        submittedAt: "",
        attachments: [],
      }),
      false,
      "submittedCount > 0 must NOT be treated as unsubmitted"
    );
    assert.equal(
      isConfirmedUnsubmittedInProgress({
        rawLmsStatus: "IN_PROGRESS",
        submittedCount: 0,
        submittedAt: "2026-12-18T10:00:00Z",
        attachments: [],
      }),
      false,
      "Non-empty submittedAt must NOT be treated as unsubmitted"
    );
    assert.equal(
      isConfirmedUnsubmittedInProgress({
        rawLmsStatus: "IN_PROGRESS",
        submittedCount: 0,
        submittedAt: "",
        attachments: ["uploads/btvn1.py"],
      }),
      false,
      "Non-empty attachments must NOT be treated as unsubmitted"
    );
    assert.equal(
      isConfirmedUnsubmittedInProgress({
        rawLmsStatus: "IN_PROGRESS",
        submittedCount: 0,
        content: { attachments: ["uploads/btvn1.py"] },
      }),
      false,
      "Non-empty content.attachments must NOT be treated as unsubmitted"
    );
    for (const ambiguousCount of [undefined, null, Number.NaN, -1, 0.5] as any[]) {
      assert.equal(
        isConfirmedUnsubmittedInProgress({
          rawLmsStatus: "IN_PROGRESS",
          submittedCount: ambiguousCount,
          submittedAt: "",
          attachments: [],
        }),
        false,
        `Ambiguous submittedCount=${String(ambiguousCount)} MUST fail closed (false)`
      );
    }

    // 1b. Cell-level fallback (no practiceTasks array)
    const cellLevelZero = evaluateZaloHomeworkCellStatus(
      {
        status: "NOT_SUBMITTED",
        rawLmsStatus: "IN_PROGRESS",
        submittedCount: 0,
        submittedAt: "",
        attachments: [],
        observationKind: "EXPLICIT_STATUS", // Pre-v3.9.49 cached shape must also self-heal!
        expectedPracticeTaskCount: 1,
      },
      { expectedPracticeTasks: 1, expectedPracticeTaskIndices: [1] }
    );
    assert.equal(cellLevelZero.status, "NOT_SUBMITTED");
    assert.equal(cellLevelZero.reason, "EXPLICIT_NOT_SUBMITTED");
    assert.deepEqual(cellLevelZero.unsubmittedTaskIndices, [1]);

    const cellLevelAmbiguous = evaluateZaloHomeworkCellStatus(
      {
        status: "NOT_SUBMITTED",
        rawLmsStatus: "IN_PROGRESS",
        submittedAt: "",
        attachments: [],
        observationKind: "EXPLICIT_STATUS",
      },
      { expectedPracticeTasks: 1, expectedPracticeTaskIndices: [1] }
    );
    assert.equal(cellLevelAmbiguous.status, "NEEDS_REVIEW");
    assert.equal(cellLevelAmbiguous.reason, "IN_PROGRESS_UNVERIFIED");
    assert.deepEqual(cellLevelAmbiguous.needsReviewTaskIndices, [1]);

    const cellLevelContradictoryGraded = evaluateZaloHomeworkCellStatus({
      status: "GRADED",
      rawLmsStatus: "IN_PROGRESS",
      submittedCount: 0,
      observationKind: "EXPLICIT_STATUS",
    });
    assert.equal(cellLevelContradictoryGraded.status, "NEEDS_REVIEW");
    assert.equal(cellLevelContradictoryGraded.reason, "IN_PROGRESS_UNVERIFIED");

    // 1c. Scraper + E2E lookup on realistic VT-C4K-PTI12 S6 shape (2 MARKED + 3 IN_PROGRESS submittedCount=0 + 1 IN_PROGRESS with evidence)
    const ptiCls = "VT-C4K-PTI12_SIM";
    const simRoster = [
      { studentId: "PTI_1", fullName: "Nguyễn Phúc Kiên" },
      { studentId: "PTI_2", fullName: "Trần Trí Dũng" },
      { studentId: "PTI_3", fullName: "Lê Gia An" },
      { studentId: "PTI_4", fullName: "Phạm Minh Khôi" },
      { studentId: "PTI_5", fullName: "Vũ Hoàng Nam" },
      { studentId: "PTI_6", fullName: "Đỗ Bảo Trâm" },
    ];
    for (const st of simRoster) {
      studentRepo.upsert({ studentId: st.studentId, classId: ptiCls, fullName: st.fullName, isActive: 1 });
    }

    const simMat = await ScoreScraper.buildQuickMatrixFromSubmissionGql({
      classId: ptiCls,
      classCode: ptiCls,
      submissionGqlData: {
        lessons: [
          { id: "L_HW5", name: "Homework 5 - Python GUI", type: "REVIEW_AND_PRACTICE", displayOrder: 5 },
        ],
        students: simRoster.map((s) => ({
          id: s.studentId,
          studentUid: s.studentId,
          displayName: s.fullName,
          lessonIds: ["L_HW5"],
        })),
        submissions: [
          // 3 real unsubmitted students: IN_PROGRESS + submittedCount: 0 + 0 attachments + "" / null submittedAt
          {
            id: "s1",
            studentUid: "PTI_1",
            lessonId: "L_HW5",
            category: "PRACTICE_TASK1",
            type: "UPLOAD_FILE",
            status: "IN_PROGRESS",
            score: 0,
            submittedCount: 0,
            submittedAt: "",
            content: { attachments: [] },
          },
          {
            id: "s2",
            studentUid: "PTI_2",
            lessonId: "L_HW5",
            category: "PRACTICE_TASK1",
            type: "UPLOAD_FILE",
            status: "IN_PROGRESS",
            score: 0,
            submittedCount: 0,
            submittedAt: null,
            content: { attachments: [] },
          },
          {
            id: "s3",
            studentUid: "PTI_3",
            lessonId: "L_HW5",
            category: "PRACTICE_TASK1",
            type: "UPLOAD_FILE",
            status: "IN_PROGRESS",
            score: 0,
            submittedCount: 0,
            submittedAt: "",
            content: { attachments: [] },
          },
          // 1 IN_PROGRESS WITH submission evidence (attachment) -> SUBMITTED_UNGRADED -> DONE!
          {
            id: "s4",
            studentUid: "PTI_4",
            lessonId: "L_HW5",
            category: "PRACTICE_TASK1",
            type: "UPLOAD_FILE",
            status: "IN_PROGRESS",
            score: 0,
            submittedCount: 0,
            submittedAt: "",
            content: { attachments: ["uploads/khoi_hw5.py"] },
          },
          // 2 MARKED students -> DONE!
          {
            id: "s5",
            studentUid: "PTI_5",
            lessonId: "L_HW5",
            category: "PRACTICE_TASK1",
            type: "UPLOAD_FILE",
            status: "MARKED",
            score: 95,
            submittedCount: 1,
            submittedAt: "2026-12-18T09:00:00Z",
            content: { attachments: ["uploads/nam_hw5.py"] },
          },
          {
            id: "s6",
            studentUid: "PTI_6",
            lessonId: "L_HW5",
            category: "PRACTICE_TASK1",
            type: "UPLOAD_FILE",
            status: "MARKED",
            score: 100,
            submittedCount: 1,
            submittedAt: "2026-12-18T10:00:00Z",
            content: { attachments: ["uploads/tram_hw5.py"] },
          },
        ],
      },
    });

    // Confirm observationKind on the 3 unsubmitted cells
    for (const sid of ["PTI_1", "PTI_2", "PTI_3"]) {
      const c = simMat.rows.find((r) => r.studentId === sid)!.cells.L_HW5;
      assert.equal(c.status, "NOT_SUBMITTED");
      assert.equal(c.observationKind, "EXPLICIT_NOT_SUBMITTED");
    }
    const cEvidence = simMat.rows.find((r) => r.studentId === "PTI_4")!.cells.L_HW5;
    assert.equal(cEvidence.status, "SUBMITTED_UNGRADED");
    assert.equal(evaluateZaloHomeworkCellStatus(cEvidence).status, "DONE");

    scoreMatrixRepo.save(ptiCls, simMat);
    const simLookup = await lookupPreviousSessionUnsubmittedBtvn({
      classId: ptiCls,
      sessionNumber: 6,
      cacheOnly: true,
    });
    assert.equal(simLookup.status, "OK", "Simulated PTI12 S6 must return OK (no false NEEDS_REVIEW!)");
    assert.equal(simLookup.needsTeacherConfirm, false);
    assert.deepEqual(simLookup.needsReviewStudents, []);
    assert.equal(simLookup.doneStudentIds.length, 3);
    assert.deepEqual(simLookup.unsubmittedDisplayNames.sort(), [
      "Gia An (bài 1)",
      "Phúc Kiên (bài 1)",
      "Trí Dũng (bài 1)",
    ]);
    assert.ok(simLookup.part2Text.includes("Phúc Kiên (bài 1)"));
    assert.ok(simLookup.part2Text.includes("Trí Dũng (bài 1)"));
    assert.ok(simLookup.part2Text.includes("Gia An (bài 1)"));

    // 1d. Mixed REDO + confirmed zero IN_PROGRESS + duplicate conflict + ambiguous mixed
    const mixedRedoZero = evaluateZaloHomeworkCellStatus(
      {
        status: "REDO_REQUESTED",
        observationKind: "EXPLICIT_STATUS",
        practiceTasks: [
          { taskIndex: 1, status: "REDO_REQUESTED", rawLmsStatus: "REDO", submittedCount: 1 },
          {
            taskIndex: 2,
            status: "NOT_SUBMITTED",
            rawLmsStatus: "IN_PROGRESS",
            submittedCount: 0,
            submittedAt: "",
            attachments: [],
          },
        ],
      },
      { expectedPracticeTasks: 2, expectedPracticeTaskIndices: [1, 2] }
    );
    assert.equal(mixedRedoZero.status, "REDO_REQUESTED");
    assert.deepEqual(mixedRedoZero.redoTaskIndices, [1]);
    assert.deepEqual(mixedRedoZero.unsubmittedTaskIndices, [2]);
    assert.equal(mixedRedoZero.needsReviewTaskIndices, undefined);

    const dupZeroVsMarked = evaluateZaloHomeworkCellStatus({
      status: "GRADED",
      observationKind: "EXPLICIT_STATUS",
      practiceTasks: [
        { taskIndex: 1, status: "GRADED", rawLmsStatus: "MARKED", score: 90, submittedCount: 1 },
        { taskIndex: 1, status: "NOT_SUBMITTED", rawLmsStatus: "IN_PROGRESS", submittedCount: 0 },
      ],
    });
    assert.equal(dupZeroVsMarked.status, "NEEDS_REVIEW");
    assert.equal(dupZeroVsMarked.reason, "DUPLICATE_TASK_CONFLICT");

    console.log("  -> [PASS] Suite 1: 3 trạng thái IN_PROGRESS + cell fallback + E2E PTI12 shape.");

    // =========================================================================
    // SUITE 2: Vietnamese reason mapping + real JSX Preview Box rendering
    // =========================================================================
    console.log("\n[2] Kiểm tra formatBtvnNeedsReviewReasonVi (0 rò mã ALL_CAPS) + hiển thị JSX...");

    const allInternalCodes = [
      "PRACTICE_TASK_IN_PROGRESS_UNVERIFIED",
      "IN_PROGRESS_UNVERIFIED",
      "EMPTY_CELL",
      "MISSING_CELL_DATA",
      "UNRECOGNIZED_TEXT",
      "INFERRED_FROM_REPORT_CARD",
      "DUPLICATE_TASK_CONFLICT",
      "CONFLICTING_SUBMISSION_EVIDENCE",
      "PRACTICE_TASK_UNVERIFIED_NOT_SUBMITTED",
      "MISSING_EXPECTED_PRACTICE_TASKS",
      "MIXED_TASK_NEEDS_REVIEW",
      "UNKNOWN_OR_CONFLICTING_SUBMISSION_STATUS",
      "EXTRA_ACTIVE_STUDENT_ON_LMS",
      "DUPLICATE_FULL_NAME_IN_CLASS",
      "AMBIGUOUS_SHORT_NAME_IN_CLASS",
      "NOT_ON_CLASS_ROSTER",
      "MISSING_QUIZ_SCORE",
      "PARTIAL_GRADED_WITHOUT_TASK_DETAILS",
      "LEGACY_OR_UNVERIFIED_NOT_SUBMITTED",
      "UNKNOWN_CELL_STATUS",
      "REPORT_CARD_SCORE_CONFLICTS_WITH_LOCAL_REDO",
      "MISSING_SCORE_ROW",
      "INACTIVE_ROW_CONTRADICTS_ACTIVE_ROSTER",
      "DUPLICATE_ROW_CONFLICT",
      "ROW_ID_COLLISION",
      "ROW_ID_NAME_MISMATCH",
      "ONE_ROW_MULTIPLE_STUDENTS",
      "FUTURE_UNKNOWN_REASON_CODE",
    ];
    for (const code of allInternalCodes) {
      const vi = formatBtvnNeedsReviewReasonVi(code);
      assert.ok(vi.length >= 5, `Empty Vietnamese mapping for ${code}`);
      assert.equal(
        /\b[A-Z]{2,}_[A-Z0-9_]+\b/.test(vi),
        false,
        `Raw ALL_CAPS code leaked for ${code}: ${vi}`
      );
    }
    assert.equal(formatBtvnNeedsReviewReasonVi(""), "Cần đối chiếu trên LMS");
    assert.equal(formatBtvnNeedsReviewReasonVi(null), "Cần đối chiếu trên LMS");
    assert.equal(formatBtvnNeedsReviewReasonVi("Ô trống"), "Ô trống");

    // Compile real `src/app/session-comments/page.tsx` once for Suites 2 & 3
    const pageSource = fs
      .readFileSync(path.resolve(repoRoot, "src/app/session-comments/page.tsx"), "utf8")
      .replaceAll("\r\n", "\n");
    const marker = '\n  return (\n    <div className="space-y-6">';
    assert.ok(pageSource.includes(marker));
    const instrumentedSource = pageSource.replace(
      marker,
      `\n  (globalThis as any).__scApi = {
    setBtvnPreview, btvnPreview, copiedZalo, copiedStudentId, statusMessage, copyToClipboard
  };\n${marker}`
    );
    const transpiled: string = esbuild.transformSync(instrumentedSource, {
      loader: "tsx",
      jsx: "transform",
      format: "cjs",
      target: "es2022",
      sourcefile: "page.tsx",
    }).code;

    function createPageHarness(opts: {
      clipboardImpl?: { writeText: (txt: string) => Promise<void> } | null;
      mockDocument?: any;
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
          if (!effects[i] || !deps || deps.some((v: any, j: number) => !Object.is(v, effects[i][j]))) {
            effects[i] = deps;
            pendingEffects.push(fn);
          }
        },
      };

      const lucideProxy = new Proxy({}, {
        get(_t, prop: string) {
          return (props: any) => createVElement("svg", { ...props, "data-icon": String(prop) });
        },
      });

      const moduleRegistry: Record<string, any> = {
        react: { __esModule: true, default: ReactStub, ...ReactStub },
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

      const modObj: any = { exports: {} };
      const sandbox: any = {
        exports: modObj.exports,
        module: modObj,
        require: (id: string) => {
          if (id in moduleRegistry) return moduleRegistry[id];
          throw new Error(`Unexpected require: ${id}`);
        },
        React: ReactStub,
        window: { location: { search: "" } },
        document: opts.mockDocument,
        navigator: opts.clipboardImpl ? { clipboard: opts.clipboardImpl } : undefined,
        fetch: async () => Response.json({ success: true, data: {} }),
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
      };

      vm.createContext(sandbox);
      vm.runInContext(transpiled, sandbox);
      const Component = modObj.exports.default;

      const flush = async (rounds = 8) => {
        for (let r = 0; r < rounds; r++) {
          await new Promise((res) => setImmediate(res));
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

      return { flush, getApi: () => sandbox.__scApi, getTree: () => lastTree };
    }

    {
      const h = createPageHarness({ clipboardImpl: null, mockDocument: undefined });
      await h.flush();
      h.getApi().setBtvnPreview({
        source: "LMS_LIVE",
        classId: "VT-C4K-PTI12",
        sessionId: "VT-C4K-PTI12_SESS_06",
        targetHomeworkSession: 5,
        status: "NEEDS_REVIEW",
        scrapedAt: "2026-12-19T02:00:00.000Z",
        needsTeacherConfirm: true,
        unsubmittedDisplayNames: [],
        redoDisplayNames: [],
        needsReviewStudents: [
          {
            studentId: "S1",
            fullName: "Nguyễn Phúc Kiên",
            displayName: "Phúc Kiên",
            reason: "PRACTICE_TASK_IN_PROGRESS_UNVERIFIED",
            taskIndices: [1],
          },
          {
            studentId: "S2",
            fullName: "Trần Trí Dũng",
            displayName: "Trí Dũng",
            reason: "EXTRA_ACTIVE_STUDENT_ON_LMS",
          },
        ],
        part2Text: "",
        canAttach: false,
        attached: false,
      });
      await h.flush();

      const nrText = getTextContent(findByTestId(h.getTree(), "btvn-preview-needs-review"));
      assert.ok(nrText.includes("Phúc Kiên (bài 1 - Bài thực hành đang mở nhưng chưa xác minh lượt nộp)"), `Got: ${nrText}`);
      assert.ok(nrText.includes("Trí Dũng (Học viên mới trên LMS chưa đồng bộ vào lớp)"), `Got: ${nrText}`);
      assert.equal(/\b[A-Z]{2,}_[A-Z0-9_]+\b/.test(nrText), false, `Raw ALL_CAPS code leaked in UI: ${nrText}`);

      const noteNode = findByTestId(h.getTree(), "btvn-preview-unattached-note");
      assert.ok(noteNode, "Must display crisp 1-line Vietnamese unattached explanation note");
      assert.ok(getTextContent(noteNode).includes("chưa thể gắn tự động Phần 2"));
    }

    console.log("  -> [PASS] Suite 2: Vietnamese reason formatting (0 raw ALL_CAPS) + unattached note.");

    // =========================================================================
    // SUITE 3: Copy Zalo (`copyToClipboard`) primary + execCommand fallback + cleanup
    // =========================================================================
    console.log("\n[3] Kiểm tra Copy Zalo clipboard primary + execCommand fallback + DOM cleanup...");

    function createMockDom(execCommandImpl: (cmd: string) => boolean) {
      const appended: any[] = [];
      let prevFocusedBack = false;
      let createdTextarea: any = null;
      const activeElement = {
        focus() {
          prevFocusedBack = true;
        },
      };
      const body = {
        children: appended,
        appendChild(el: any) {
          el.parentNode = body;
          appended.push(el);
          return el;
        },
        removeChild(el: any) {
          const idx = appended.indexOf(el);
          if (idx >= 0) appended.splice(idx, 1);
          el.parentNode = null;
          return el;
        },
      };
      const mockDocument = {
        body,
        activeElement,
        createElement(tag: string) {
          assert.equal(tag, "textarea");
          const attrs: Record<string, string> = {};
          const el: any = {
            tagName: "TEXTAREA",
            value: "",
            readOnly: false,
            style: {} as Record<string, string>,
            parentNode: null,
            focused: false,
            selected: false,
            selectionRange: null as [number, number] | null,
            setAttribute(k: string, v: string) {
              attrs[k] = v;
            },
            getAttribute(k: string) {
              return attrs[k];
            },
            focus() {
              el.focused = true;
            },
            select() {
              el.selected = true;
            },
            setSelectionRange(start: number, end: number) {
              el.selectionRange = [start, end];
            },
            remove() {
              body.removeChild(el);
            },
          };
          createdTextarea = el;
          return el;
        },
        execCommand(cmd: string) {
          return execCommandImpl(cmd);
        },
      };
      return {
        mockDocument,
        getAppended: () => appended,
        getCreatedTextarea: () => createdTextarea,
        wasPrevFocusedBack: () => prevFocusedBack,
      };
    }

    // 3a. Primary succeeds -> fallback NOT called
    {
      let primaryCopied = "";
      let execCalls = 0;
      const dom = createMockDom(() => {
        execCalls++;
        return true;
      });
      const h = createPageHarness({
        clipboardImpl: {
          writeText: async (txt: string) => {
            primaryCopied = txt;
          },
        },
        mockDocument: dom.mockDocument,
      });
      await h.flush();
      const ok = await h.getApi().copyToClipboard("Thông báo Zalo chuẩn");
      await h.flush();
      assert.equal(ok, true);
      assert.equal(primaryCopied, "Thông báo Zalo chuẩn");
      assert.equal(execCalls, 0, "Fallback execCommand must NOT run when primary clipboard succeeds");
      assert.equal(h.getApi().copiedZalo, true);
    }

    // 3b. Primary rejects -> execCommand fallback succeeds cleanly + DOM cleaned up + focus restored!
    {
      let copiedByExec = "";
      let execCalls = 0;
      const dom = createMockDom((cmd) => {
        assert.equal(cmd, "copy");
        execCalls++;
        const ta = dom.getCreatedTextarea();
        assert.ok(ta, "Offscreen textarea must be created");
        assert.equal(ta.readOnly, true);
        assert.equal(ta.getAttribute("readonly"), "");
        assert.equal(ta.focused, true);
        assert.equal(ta.selected, true);
        assert.equal(ta.style.position, "fixed");
        assert.equal(dom.getAppended().length, 1, "Textarea must be attached to body during execCommand");
        copiedByExec = ta.value;
        return true;
      });
      const h = createPageHarness({
        clipboardImpl: {
          writeText: async () => {
            throw new Error("NotAllowedError: Document is not focused");
          },
        },
        mockDocument: dom.mockDocument,
      });
      await h.flush();
      const ok = await h.getApi().copyToClipboard("Zalo fallback text\n📊 TÌNH TRẠNG BTVN");
      await h.flush();
      assert.equal(ok, true, "Fallback execCommand must rescue rejected clipboard.writeText");
      assert.equal(execCalls, 1);
      assert.equal(copiedByExec, "Zalo fallback text\n📊 TÌNH TRẠNG BTVN");
      assert.equal(dom.getAppended().length, 0, "Offscreen textarea MUST be cleaned up in finally");
      assert.equal(dom.wasPrevFocusedBack(), true, "Previous activeElement focus should be restored");
      assert.equal(h.getApi().copiedZalo, true);
      assert.equal(h.getApi().statusMessage, null, "Must NOT show error banner when fallback succeeded");
    }

    // 3c. navigator.clipboard unavailable + studentId header stripping -> fallback succeeds
    {
      let copiedByExec = "";
      const dom = createMockDom((cmd) => {
        assert.equal(cmd, "copy");
        copiedByExec = dom.getCreatedTextarea().value;
        return true;
      });
      const h = createPageHarness({
        clipboardImpl: null,
        mockDocument: dom.mockDocument,
      });
      await h.flush();
      const ok = await h.getApi().copyToClipboard(
        "**Nguyễn Phúc Kiên**\n\n- **Điểm mạnh của học viên:** Con học tốt.",
        "STU_1"
      );
      await h.flush();
      assert.equal(ok, true);
      assert.equal(copiedByExec, "- **Điểm mạnh của học viên:** Con học tốt.");
      assert.equal(dom.getAppended().length, 0);
      assert.equal(h.getApi().copiedStudentId, "STU_1");
    }

    // 3d. Primary rejects AND execCommand returns false (or throws) -> DOM cleaned up + error toast + returns false
    for (const mode of ["return_false", "throw_err"] as const) {
      const dom = createMockDom(() => {
        if (mode === "throw_err") throw new Error("execCommand blocked");
        return false;
      });
      const h = createPageHarness({
        clipboardImpl: {
          writeText: async () => {
            throw new Error("NotAllowedError: Denied");
          },
        },
        mockDocument: dom.mockDocument,
      });
      await h.flush();
      const ok = await h.getApi().copyToClipboard("Test fail both");
      await h.flush();
      assert.equal(ok, false, `Both-fail (${mode}) MUST return false`);
      assert.equal(dom.getAppended().length, 0, `Both-fail (${mode}) MUST clean up textarea in finally`);
      assert.equal(h.getApi().copiedZalo, false);
      assert.equal(h.getApi().statusMessage?.type, "error");
    }

    console.log("  -> [PASS] Suite 3: Copy Zalo primary + execCommand fallback + cleanup + both-fail.");

    // =========================================================================
    // SUITE 4 (Optional --live): Isolated Read-Only Check on Live `VT-C4K-PTI12` (Homework 6 via Session 7 + Quiz-only Homework 5 via Session 6)
    // =========================================================================
    if (LIVE_MODE) {
      console.log("\n[4] [--live] Kiểm tra sống cô lập 100% chỉ-đọc trên VT-C4K-PTI12 (BTVN Buổi 6 / Homework 6 & Quiz-only Buổi 5)...");
      closeDb();
      const realDbPath = path.resolve(repoRoot, "data/mindx_bot.db");
      const realLmsIdsPath = path.resolve(repoRoot, "data/config/lms_class_ids.json");
      const realTokenPath = path.resolve(repoRoot, "playwright-auth/lms_token_teacher.json");
      assert.ok(fs.existsSync(realDbPath), "Live mode requires local data/mindx_bot.db (read-only copy)");
      fs.copyFileSync(realDbPath, tmpDbPath);
      for (const suffix of ["-wal", "-shm"]) {
        if (fs.existsSync(realDbPath + suffix)) {
          fs.copyFileSync(realDbPath + suffix, tmpDbPath + suffix);
        }
      }
      if (fs.existsSync(realLmsIdsPath)) {
        fs.copyFileSync(realLmsIdsPath, tmpLmsClassIdsPath);
      }
      if (fs.existsSync(realTokenPath)) {
        fs.copyFileSync(realTokenPath, path.join(tmpTokenDir, "lms_token_teacher.json"));
      }

      // Session 7 checks targetHomeworkSession=6 ("Homework 6" — real practice column with IN_PROGRESS submittedCount=0!)
      const liveHw6Res = await lookupPreviousSessionUnsubmittedBtvn({
        classId: "VT-C4K-PTI12",
        sessionNumber: 7,
        forceLiveScrape: true,
      });
      assert.equal(liveHw6Res.source, "LIVE_SCRAPE", "Live PTI12 HW6 must come from LIVE_SCRAPE");
      assert.equal(liveHw6Res.targetHomeworkSession, 6);
      assert.equal(
        liveHw6Res.status,
        "OK",
        `Live VT-C4K-PTI12 HW6 must return status="OK" (got ${liveHw6Res.status}, needsReview=${JSON.stringify(
          liveHw6Res.needsReviewStudents
        )})`
      );
      assert.equal(liveHw6Res.needsReviewStudents.length, 0, "Live PTI12 HW6 must have 0 needsReviewStudents");
      assert.ok(liveHw6Res.part2Text.includes("📊 TÌNH TRẠNG BÀI TẬP VỀ NHÀ:"), "Live PTI12 HW6 must produce valid part2Text");
      console.log(
        `  -> [PASS] Live VT-C4K-PTI12 HW6 (Session 7): status=${liveHw6Res.status}, done=${liveHw6Res.doneStudentIds.length}, unsubmitted=${JSON.stringify(
          liveHw6Res.unsubmittedDisplayNames
        )}, redo=${JSON.stringify(liveHw6Res.redoDisplayNames)}, needsReview=0`
      );

      // Session 6 checks targetHomeworkSession=5 ("Homework 5" — Quiz-only on CP1 session, 0 practice tasks -> stays fail-closed NEEDS_REVIEW!)
      const liveHw5Res = await lookupPreviousSessionUnsubmittedBtvn({
        classId: "VT-C4K-PTI12",
        sessionNumber: 6,
        cacheOnly: true,
      });
      assert.equal(liveHw5Res.status, "NEEDS_REVIEW", "Quiz-only Homework 5 must stay fail-closed NEEDS_REVIEW");
      assert.ok(liveHw5Res.needsReviewStudents.every((s) => s.reason === "EMPTY_CELL"));
      console.log(
        `  -> [PASS] Live VT-C4K-PTI12 HW5 Quiz-only guard (Session 6): status=${liveHw5Res.status}, needsReview=${liveHw5Res.needsReviewStudents.length} (all EMPTY_CELL)`
      );
    }

    console.log("\n✅ TẤT CẢ KIỂM THỬ v3.9.49 (BTVN IN_PROGRESS + VIETNAMESE REASONS + COPY ZALO) ĐẠT 100%!");
  } finally {
    try {
      closeDb();
    } catch {}
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
    for (const p of protectedPaths) {
      assert.equal(
        sha256File(p.abs),
        p.sha,
        `CRITICAL: Protected file SHA-256 drifted: ${p.abs}`
      );
    }
  }
}

main().catch((err) => {
  console.error("❌ TEST v3.9.49 FAILED:", err);
  process.exit(1);
});
