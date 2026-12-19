import { NextResponse } from "next/server";
import { validateLocalRequest } from "@/lib/security/local-guard";
import {
  resolveRestoredLmsCheckpointScores2dp,
  sessionFeedbackRepo,
  studentRepo,
  syncCheckpointScoresIntoExistingReportCard,
} from "@/lib/db/sqlite";
import { getCoursesSyllabus } from "@/lib/db/json-config";
import {
  COMPETENCY_KEYS,
  DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT,
  DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE,
  LEGO_COMPETENCY_KEYS,
  calculateCompetencyAverageForClassPure,
  calculateCompetencyAveragePure,
  computeTheoryScoreFromQuestionResults,
  deriveAggregateCompetencySource,
  hasCompleteCompetencyScores,
  hasCompleteCompetencyScoresForClassPure,
  isLegoRoboticsClassCodePure,
  normalizeCheckpointAutoScaleTo5,
  parseCheckpointDataJson,
  parseCompetencyScoresForClassPure,
  parseCompetencyScoresPure,
  resolveCheckpointStageForSession,
  sanitizeCompetencyCriterionSource,
  sanitizeCompetencySource,
  sanitizeCompetencySourceByKey,
  sanitizeTheoryQuestionResults,
  type CompetencySourceByKey,
} from "@/lib/checkpoint/checkpoint-competency";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

const safeHasCompleteCompSd =
  typeof hasCompleteCompetencyScoresForClassPure === "function"
    ? hasCompleteCompetencyScoresForClassPure
    : typeof hasCompleteCompetencyScores === "function"
      ? (raw: unknown) => hasCompleteCompetencyScores(raw)
      : () => true;
const safeParseCpDataSd =
  typeof parseCheckpointDataJson === "function" ? parseCheckpointDataJson : () => null;
const safeParseCompScoresSd =
  typeof parseCompetencyScoresForClassPure === "function"
    ? parseCompetencyScoresForClassPure
    : typeof parseCompetencyScoresPure === "function"
      ? (raw: unknown) => parseCompetencyScoresPure(raw)
      : (x: any) => x;
const getSafeSyllabusListSd = () => {
  try {
    return typeof getCoursesSyllabus === "function" ? getCoursesSyllabus() || [] : [];
  } catch {
    return [];
  }
};
const safeCalcCompAvgSd =
  typeof calculateCompetencyAverageForClassPure === "function"
    ? calculateCompetencyAverageForClassPure
    : typeof calculateCompetencyAveragePure === "function"
      ? (scores: any) => calculateCompetencyAveragePure(scores)
      : () => 4;
const safeIsLegoSd =
  typeof isLegoRoboticsClassCodePure === "function" ? isLegoRoboticsClassCodePure : () => false;
const safeNormalizeScoreSd =
  typeof normalizeCheckpointAutoScaleTo5 === "function"
    ? normalizeCheckpointAutoScaleTo5
    : (v: any) => (v === null || v === undefined || v === "" ? null : Number(v));
const safeResolveCpStageSd =
  typeof resolveCheckpointStageForSession === "function"
    ? resolveCheckpointStageForSession
    : () => ({ isCheckpoint: false, isRobotics: false, cpStage: null });
const safeTheoryQCountSd =
  typeof DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT === "number" &&
  Number.isInteger(DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT) &&
  DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT > 0
    ? DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT
    : 10;
const safeTheoryQGradeSd =
  typeof DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE === "number" &&
  Number.isFinite(DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE) &&
  DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE > 0
    ? DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE
    : 0.5;
const safeSanitizeTheoryQResSd = (raw: unknown, expectedLength = safeTheoryQCountSd): boolean[] | null => {
  if (typeof sanitizeTheoryQuestionResults === "function") {
    return sanitizeTheoryQuestionResults(raw, expectedLength);
  }
  if (!Array.isArray(raw) || raw.length !== expectedLength) return null;
  if (!raw.every((item) => typeof item === "boolean")) return null;
  return [...raw];
};
const safeComputeTheoryScoreFromQResSd = (results: readonly boolean[]): number | null => {
  if (typeof computeTheoryScoreFromQuestionResults === "function") {
    return computeTheoryScoreFromQuestionResults(results);
  }
  if (!Array.isArray(results) || results.length === 0) return null;
  const total = results.reduce((sum, ok) => sum + (ok ? safeTheoryQGradeSd : 0), 0);
  return Math.round(total * 100) / 100;
};

function parsePreciseScale5ScoreSd(raw: unknown): number | null {
  if (raw === null || raw === undefined || typeof raw === "boolean" || raw === "") return null;
  const cleaned = typeof raw === "string" ? raw.replace(",", ".").trim() : raw;
  if (cleaned === "") return null;
  const val = Number(cleaned);
  if (!Number.isFinite(val) || val < 0 || val > 100) return null;
  const scaled = val > 10 && val <= 100 ? val / 20 : val > 5 && val <= 10 ? val / 2 : val;
  if (!Number.isFinite(scaled) || scaled < 0 || scaled > 5) return null;
  return Math.round(scaled * 10000) / 10000;
}

interface FieldVersionEntry {
  ver: number;
  cid: string;
  rev: number;
}

interface FeedbackVersionMeta {
  rowVer: number;
  fields: Record<string, FieldVersionEntry>;
}

const fallbackMetaByRow = new Map<string, FeedbackVersionMeta>();

function parseMeta(raw?: string | null): FeedbackVersionMeta | null {
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    const rowVer =
      typeof parsed?.rowVer === "number" && Number.isFinite(parsed.rowVer) ? parsed.rowVer : 0;
    const fields: Record<string, FieldVersionEntry> = {};
    if (parsed?.fields && typeof parsed.fields === "object" && !Array.isArray(parsed.fields)) {
      for (const [k, v] of Object.entries(parsed.fields)) {
        const entry = v as any;
        if (entry && typeof entry === "object") {
          fields[k] = {
            ver: typeof entry.ver === "number" && Number.isFinite(entry.ver) ? entry.ver : 0,
            cid: typeof entry.cid === "string" ? entry.cid : "",
            rev: typeof entry.rev === "number" && Number.isFinite(entry.rev) ? entry.rev : 0,
          };
        }
      }
    }
    return { rowVer, fields };
  } catch {
    return null;
  }
}

function parseFbaseMap(rawFbaseStr?: string): Record<string, number> {
  const fieldBaseMap: Record<string, number> = {};
  if (!rawFbaseStr) return fieldBaseMap;
  for (const pair of rawFbaseStr.split(",")) {
    const [k, v] = pair.split(":");
    const num = Number(v);
    if (k && Number.isFinite(num) && num >= 0) {
      fieldBaseMap[k.trim()] = num;
    }
  }
  return fieldBaseMap;
}

function saveSingleDraftItem(params: {
  defaultClassId: string;
  defaultSessionId: string;
  item: any;
  defaultClientInstanceId: string;
  defaultClientRev: number;
  defaultBaseRowVer: number | null;
  defaultFieldBaseMap: Record<string, number>;
  defaultExplicitFields: string[];
  defaultApplyAiProposal?: boolean;
}): {
  statusHttp: number;
  studentId: string;
  body: Record<string, any>;
} {
  const {
    defaultClassId,
    defaultSessionId,
    item,
    defaultClientInstanceId,
    defaultClientRev,
    defaultBaseRowVer,
    defaultFieldBaseMap,
    defaultExplicitFields,
    defaultApplyAiProposal,
  } = params;

  const rawClassId = item?.classId ?? defaultClassId;
  const rawSessionId = item?.sessionId ?? defaultSessionId;
  const rawStudentId = item?.studentId;
  const {
    attendanceStatus,
    quickTags,
    teacherNote,
    strengths,
    improvements,
    actionPlan,
    finalText,
    status,
    checkpointData,
    clearReconciliationAlert,
  } = item || {};
  const isApplyAiProposal = Boolean(item?.applyAiProposal ?? defaultApplyAiProposal);

  const classId = typeof rawClassId === "string" ? rawClassId.trim().toUpperCase() : "";
  const sessionId = typeof rawSessionId === "string" ? rawSessionId.trim() : "";
  const studentId = typeof rawStudentId === "string" ? rawStudentId.trim() : "";

  if (!classId || !sessionId || !studentId) {
    return {
      statusHttp: 400,
      studentId,
      body: {
        success: false,
        studentId,
        error: "Thiếu classId, sessionId hoặc studentId.",
      },
    };
  }

  const escapedClassId = classId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const sessionPrefixRegex = new RegExp(`^${escapedClassId}(?:_SESS_|[^a-zA-Z0-9_-])`, "i");
  if (!sessionPrefixRegex.test(sessionId)) {
    return {
      statusHttp: 400,
      studentId,
      body: {
        success: false,
        studentId,
        error: `Mã buổi học '${sessionId}' không thuộc đúng lớp '${classId}'.`,
      },
    };
  }

  const dbStudent = studentRepo.findOne(studentId, classId);
  if (!dbStudent || dbStudent.classId !== classId || dbStudent.isActive !== 1) {
    return {
      statusHttp: 400,
      studentId,
      body: {
        success: false,
        studentId,
        error: `Học viên '${studentId}' không tồn tại trong lớp '${classId}' hoặc đã nghỉ học.`,
      },
    };
  }

  // Atomic AI Quick-Fix Proposal apply mode (all-or-nothing 4-field update inside SQLite IMMEDIATE tx;
  // preserves L15 reconciliationAlert and rejects any stale context pin with HTTP 409 Conflict).
  if (isApplyAiProposal) {
    for (const [fieldName, fieldVal] of [
      ["strengths", strengths],
      ["improvements", improvements],
      ["actionPlan", actionPlan],
      ["finalText", finalText],
    ] as const) {
      if (typeof fieldVal !== "string") {
        return {
          statusHttp: 400,
          studentId,
          body: {
            success: false,
            studentId,
            error: `Chế độ áp dụng đề xuất AI yêu cầu đầy đủ chuỗi '${fieldName}' hợp lệ.`,
          },
        };
      }
    }
    if (!String(finalText || "").trim()) {
      return {
        statusHttp: 400,
        studentId,
        body: {
          success: false,
          studentId,
          error: "Nội dung 'finalText' trong đề xuất AI không được để trống.",
        },
      };
    }

    const pinSource =
      item?.contextPin && typeof item.contextPin === "object" && !Array.isArray(item.contextPin)
        ? item.contextPin
        : {};
    const hasOwn = (obj: any, k: string) =>
      Boolean(obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, k));

    const pickPin = <T = unknown>(key: string): { provided: boolean; value: T | undefined } => {
      if (hasOwn(item, key)) return { provided: true, value: item[key] };
      if (hasOwn(pinSource, key)) return { provided: true, value: pinSource[key] };
      return { provided: false, value: undefined };
    };

    const rawExpectedRowVer = pickPin<unknown>("expectedRowVer");
    const parsedExpectedRowVer =
      rawExpectedRowVer.provided &&
      rawExpectedRowVer.value !== null &&
      rawExpectedRowVer.value !== undefined &&
      rawExpectedRowVer.value !== ""
        ? Number(rawExpectedRowVer.value)
        : defaultBaseRowVer !== null
          ? defaultBaseRowVer
          : NaN;
    const expectedRowVer =
      Number.isFinite(parsedExpectedRowVer) && parsedExpectedRowVer >= 0
        ? parsedExpectedRowVer
        : undefined;

    const clientInstanceId =
      typeof item?.clientInstanceId === "string" && item.clientInstanceId.trim()
        ? item.clientInstanceId.trim()
        : defaultClientInstanceId;
    const itemParsedRev = Number(item?.clientRevision ?? item?.rev ?? NaN);
    const clientRev =
      Number.isFinite(itemParsedRev) && itemParsedRev > 0 ? itemParsedRev : defaultClientRev;

    const fieldBaseMap: Record<string, number> =
      item?.fieldBaseMap && typeof item.fieldBaseMap === "object"
        ? { ...defaultFieldBaseMap, ...item.fieldBaseMap }
        : pinSource?.fieldBaseMap && typeof pinSource.fieldBaseMap === "object"
          ? { ...defaultFieldBaseMap, ...pinSource.fieldBaseMap }
          : typeof item?.fbase === "string" && item.fbase
            ? { ...defaultFieldBaseMap, ...parseFbaseMap(item.fbase) }
            : defaultFieldBaseMap;

    const expStatus = pickPin<string | null>("expectedStatus");
    const expAlert = pickPin<string | null>("expectedReconciliationAlert");
    const expDraftHash = pickPin<string | null>("expectedDraftTextHash");
    const expNoteHash = pickPin<string | null>("expectedTeacherNoteHash");
    const expTagsHash = pickPin<string | null>("expectedQuickTagsHash");
    const expAtt = pickPin<string | null>("expectedAttendanceStatus");
    const expCpHash = pickPin<string | null>("expectedCheckpointCoreHash");

    const atomicStatus =
      String(status || "").trim().toUpperCase() === "WAITING_APPROVAL"
        ? "WAITING_APPROVAL"
        : "DRAFT";

    const atomicRes = (sessionFeedbackRepo as any).applyAiProposalAtomic({
      classId,
      sessionId,
      studentId,
      strengths,
      improvements,
      actionPlan,
      finalText,
      status: atomicStatus,
      clientInstanceId,
      clientRev,
      ...(expectedRowVer !== undefined ? { expectedRowVer } : {}),
      ...(Object.keys(fieldBaseMap).length > 0 ? { fieldBaseMap } : {}),
      ...(expStatus.provided && expStatus.value !== undefined
        ? { expectedStatus: expStatus.value }
        : {}),
      ...(expAlert.provided ? { expectedReconciliationAlert: expAlert.value ?? null } : {}),
      ...(expDraftHash.provided && expDraftHash.value !== undefined
        ? { expectedDraftTextHash: expDraftHash.value }
        : {}),
      ...(expNoteHash.provided && expNoteHash.value !== undefined
        ? { expectedTeacherNoteHash: expNoteHash.value }
        : {}),
      ...(expTagsHash.provided && expTagsHash.value !== undefined
        ? { expectedQuickTagsHash: expTagsHash.value }
        : {}),
      ...(expAtt.provided && expAtt.value !== undefined
        ? { expectedAttendanceStatus: expAtt.value }
        : {}),
      ...(expCpHash.provided && expCpHash.value !== undefined
        ? { expectedCheckpointCoreHash: expCpHash.value }
        : {}),
    });

    if (!atomicRes?.applied) {
      return {
        statusHttp: 409,
        studentId,
        body: {
          success: false,
          applied: false,
          conflict: true,
          reason: atomicRes?.reason || "CONFLICT",
          studentId,
          versionMeta: atomicRes?.versionMeta,
          reconciliationAlert: atomicRes?.reconciliationAlert ?? null,
          error:
            "Đề xuất AI đã hết hiệu lực do dữ liệu buổi học vừa thay đổi. Bản nháp hiện tại của giáo viên được giữ nguyên (0 ghi dở dang).",
        },
      };
    }

    return {
      statusHttp: 200,
      studentId,
      body: {
        success: true,
        applied: true,
        atomic: true,
        studentId,
        acceptedFields: ["strengths", "improvements", "actionPlan", "finalText"],
        staleFields: [],
        partialStale: false,
        versionMeta: atomicRes.versionMeta,
        reconciliationAlert: atomicRes.reconciliationAlert ?? null,
        message: "Đã áp dụng đề xuất AI nguyên tử (trọn 4 mục) vào SQLite.",
      },
    };
  }

  const validAttendanceStatuses = new Set(["PRESENT", "LATE", "ABSENT", "EXCUSED", "UNKNOWN"]);
  if (attendanceStatus !== undefined && attendanceStatus !== null && attendanceStatus !== "") {
    if (typeof attendanceStatus !== "string" || !validAttendanceStatuses.has(attendanceStatus)) {
      return {
        statusHttp: 400,
        studentId,
        body: {
          success: false,
          studentId,
          error: `Trạng thái điểm danh '${attendanceStatus}' không hợp lệ.`,
        },
      };
    }
  }

  const allowedDraftStatuses = new Set([
    "DRAFT",
    "INSUFFICIENT_INFO",
    "FAILED",
    "WAITING_APPROVAL",
  ]);
  if (status !== undefined && status !== null && typeof status !== "string") {
    return {
      statusHttp: 400,
      studentId,
      body: {
        success: false,
        studentId,
        error: "Trạng thái nháp phải là chuỗi ký tự hợp lệ.",
      },
    };
  }
  const effectiveStatus = status ? String(status).trim().toUpperCase() : "DRAFT";
  if (!allowedDraftStatuses.has(effectiveStatus)) {
    return {
      statusHttp: 400,
      studentId,
      body: {
        success: false,
        studentId,
        error: `Trạng thái nháp '${status}' không hợp lệ.`,
      },
    };
  }

  for (const [fieldName, fieldVal] of [
    ["teacherNote", teacherNote],
    ["strengths", strengths],
    ["improvements", improvements],
    ["actionPlan", actionPlan],
    ["finalText", finalText],
  ] as const) {
    if (fieldVal !== undefined && fieldVal !== null && typeof fieldVal !== "string") {
      return {
        statusHttp: 400,
        studentId,
        body: {
          success: false,
          studentId,
          error: `Trường '${fieldName}' của học viên '${studentId}' phải là chuỗi ký tự hợp lệ.`,
        },
      };
    }
  }

  if (quickTags !== undefined && quickTags !== null) {
    if (!Array.isArray(quickTags) || !quickTags.every((t) => typeof t === "string")) {
      return {
        statusHttp: 400,
        studentId,
        body: {
          success: false,
          studentId,
          error: `Trường 'quickTags' của học viên '${studentId}' phải là mảng chuỗi ký tự hợp lệ.`,
        },
      };
    }
  }

  let validatedTheoryQuestionResults: boolean[] | null | undefined = undefined;
  let validatedLmsTheoryQuestionResults: boolean[] | null | undefined = undefined;

  if (checkpointData !== undefined && checkpointData !== null) {
    if (typeof checkpointData !== "object" || Array.isArray(checkpointData)) {
      return {
        statusHttp: 400,
        studentId,
        body: {
          success: false,
          studentId,
          error: `Trường 'checkpointData' của học viên '${studentId}' không hợp lệ.`,
        },
      };
    }
    if (
      checkpointData.competencyScores !== undefined &&
      checkpointData.competencyScores !== null &&
      !safeHasCompleteCompSd(
        checkpointData.competencyScores,
        checkpointData.isLego ? "LEGO" : classId
      )
    ) {
      return {
        statusHttp: 400,
        studentId,
        body: {
          success: false,
          studentId,
          error: `Bảng điểm [ĐNL] của học viên '${studentId}' phải đủ ${checkpointData.isLego || safeIsLegoSd(classId) ? 7 : 9} tiêu chí với giá trị nguyên từ 1 đến 5.`,
        },
      };
    }
    if (
      checkpointData.cpStage !== undefined &&
      checkpointData.cpStage !== null &&
      checkpointData.cpStage !== 1 &&
      checkpointData.cpStage !== 2
    ) {
      return {
        statusHttp: 400,
        studentId,
        body: {
          success: false,
          studentId,
          error: `Trường 'cpStage' của học viên '${studentId}' không hợp lệ (chỉ nhận 1 hoặc 2).`,
        },
      };
    }
    for (const [scoreKey, scoreVal] of [
      ["theoryScore", checkpointData.theoryScore],
      ["practiceScore", checkpointData.practiceScore],
    ] as const) {
      if (scoreVal !== undefined && scoreVal !== null && scoreVal !== "") {
        if (typeof scoreVal === "boolean") {
          return {
            statusHttp: 400,
            studentId,
            body: {
              success: false,
              studentId,
              error: `Điểm '${scoreKey}' của học viên '${studentId}' không hợp lệ.`,
            },
          };
        }
        const parsedScore = safeNormalizeScoreSd(scoreVal);
        if (parsedScore === null || parsedScore < 0 || parsedScore > 5) {
          return {
            statusHttp: 400,
            studentId,
            body: {
              success: false,
              studentId,
              error: `Điểm '${scoreKey}' của học viên '${studentId}' không hợp lệ.`,
            },
          };
        }
      }
    }

    if (Object.prototype.hasOwnProperty.call(checkpointData, "theoryQuestionResults")) {
      const rawTqr = checkpointData.theoryQuestionResults;
      if (rawTqr === null) {
        validatedTheoryQuestionResults = null;
      } else if (rawTqr !== undefined) {
        if (
          !Array.isArray(rawTqr) ||
          rawTqr.length !== safeTheoryQCountSd ||
          !rawTqr.every((v: unknown) => typeof v === "boolean")
        ) {
          return {
            statusHttp: 400,
            studentId,
            body: {
              success: false,
              studentId,
              error: `Danh sách câu hỏi Lý thuyết ('theoryQuestionResults') của học viên '${studentId}' phải gồm đúng ${safeTheoryQCountSd} giá trị đúng/sai (boolean).`,
            },
          };
        }
        const sanitizedTqr = safeSanitizeTheoryQResSd(rawTqr, safeTheoryQCountSd);
        if (!sanitizedTqr || sanitizedTqr.length !== safeTheoryQCountSd) {
          return {
            statusHttp: 400,
            studentId,
            body: {
              success: false,
              studentId,
              error: `Danh sách câu hỏi Lý thuyết ('theoryQuestionResults') của học viên '${studentId}' không hợp lệ.`,
            },
          };
        }
        validatedTheoryQuestionResults = sanitizedTqr;

        const computedFromQ = safeComputeTheoryScoreFromQResSd(sanitizedTqr);
        if (
          computedFromQ !== null &&
          Object.prototype.hasOwnProperty.call(checkpointData, "theoryScore") &&
          checkpointData.theoryScore !== undefined
        ) {
          if (checkpointData.theoryScore === null || checkpointData.theoryScore === "") {
            return {
              statusHttp: 400,
              studentId,
              body: {
                success: false,
                studentId,
                error: `Điểm Lý thuyết ('theoryScore') đang trống nhưng 'theoryQuestionResults' tương ứng ${computedFromQ.toFixed(1)}đ.`,
              },
            };
          }
          const preciseTheory = parsePreciseScale5ScoreSd(checkpointData.theoryScore);
          if (preciseTheory === null || Math.abs(preciseTheory - computedFromQ) > 0.001) {
            return {
              statusHttp: 400,
              studentId,
              body: {
                success: false,
                studentId,
                error: `Điểm Lý thuyết ('theoryScore' = ${checkpointData.theoryScore}) không khớp với tổng điểm từ 'theoryQuestionResults' (${computedFromQ.toFixed(1)}đ).`,
              },
            };
          }
        }
      }
    }

    if (Object.prototype.hasOwnProperty.call(checkpointData, "lmsTheoryQuestionResults")) {
      const rawLmsTqr = checkpointData.lmsTheoryQuestionResults;
      if (rawLmsTqr === null) {
        validatedLmsTheoryQuestionResults = null;
      } else if (rawLmsTqr !== undefined) {
        if (
          !Array.isArray(rawLmsTqr) ||
          rawLmsTqr.length === 0 ||
          rawLmsTqr.length > 50 ||
          !rawLmsTqr.every((v: unknown) => typeof v === "boolean")
        ) {
          return {
            statusHttp: 400,
            studentId,
            body: {
              success: false,
              studentId,
              error: `Trường 'lmsTheoryQuestionResults' của học viên '${studentId}' phải là mảng boolean hợp lệ (1..50 phần tử) hoặc null.`,
            },
          };
        }
        const sanitizedLmsTqr = safeSanitizeTheoryQResSd(rawLmsTqr, rawLmsTqr.length);
        if (!sanitizedLmsTqr || sanitizedLmsTqr.length !== rawLmsTqr.length) {
          return {
            statusHttp: 400,
            studentId,
            body: {
              success: false,
              studentId,
              error: `Trường 'lmsTheoryQuestionResults' của học viên '${studentId}' không hợp lệ.`,
            },
          };
        }
        validatedLmsTheoryQuestionResults = sanitizedLmsTqr;
      }
    }
  }

  const existing =
    typeof sessionFeedbackRepo?.findOne === "function"
      ? sessionFeedbackRepo.findOne(classId, sessionId, studentId)
      : undefined;

  const clientInstanceId =
    typeof item?.clientInstanceId === "string" && item.clientInstanceId.trim()
      ? item.clientInstanceId.trim()
      : defaultClientInstanceId;
  const itemParsedRev = Number(item?.clientRevision ?? item?.rev ?? NaN);
  const clientRev =
    Number.isFinite(itemParsedRev) && itemParsedRev > 0 ? itemParsedRev : defaultClientRev;

  const itemParsedBase =
    item?.baseRowVer !== undefined && item?.baseRowVer !== null && item?.baseRowVer !== ""
      ? Number(item.baseRowVer)
      : item?.expectedRowVer !== undefined &&
        item?.expectedRowVer !== null &&
        item?.expectedRowVer !== ""
      ? Number(item.expectedRowVer)
      : NaN;
  const baseRowVer =
    Number.isFinite(itemParsedBase) && itemParsedBase >= 0 ? itemParsedBase : defaultBaseRowVer;

  const fieldBaseMap: Record<string, number> =
    item?.fieldBaseMap && typeof item.fieldBaseMap === "object"
      ? { ...defaultFieldBaseMap, ...item.fieldBaseMap }
      : typeof item?.fbase === "string" && item.fbase
      ? { ...defaultFieldBaseMap, ...parseFbaseMap(item.fbase) }
      : defaultFieldBaseMap;

  const explicitFields: string[] = Array.isArray(item?.explicitFields)
    ? item.explicitFields.map((s: any) => String(s || "").trim()).filter(Boolean)
    : typeof item?.f === "string" && item.f
    ? item.f
        .split(",")
        .map((s: string) => s.trim())
        .filter(Boolean)
    : defaultExplicitFields;

  const rowScopeKey = `${classId}::${sessionId}::${studentId}`;
  const dbMeta = parseMeta((existing as any)?.versionMetaJson);
  const meta: FeedbackVersionMeta = dbMeta ||
    fallbackMetaByRow.get(rowScopeKey) || { rowVer: 0, fields: {} };

  let anyFieldProvided = false;
  let anyFieldFresh = false;
  const acceptedFields: string[] = [];
  const staleFields: string[] = [];
  const isFieldFresh = (field: string, value: unknown): boolean => {
    if (value === undefined) return false;
    if (
      field === "finalText" &&
      explicitFields.length > 0 &&
      !explicitFields.includes("finalText") &&
      existing?.finalText
    ) {
      return false;
    }
    anyFieldProvided = true;

    const cur: FieldVersionEntry = meta.fields[field] || { ver: 0, cid: "", rev: 0 };
    const fieldBaseVer: number | null =
      fieldBaseMap[field] !== undefined ? fieldBaseMap[field] : null;

    // Case 1: Same client instance
    if (clientInstanceId && cur.cid === clientInstanceId) {
      if (clientRev > 0 && clientRev < cur.rev) {
        staleFields.push(field);
        return false;
      }
      meta.fields[field] = {
        ver: cur.ver + 1,
        cid: clientInstanceId,
        rev: clientRev > 0 ? clientRev : cur.rev,
      };
      anyFieldFresh = true;
      acceptedFields.push(field);
      return true;
    }

    // Case 2: Different client instance with explicit field base version from SQLite
    if (fieldBaseVer !== null) {
      if (fieldBaseVer < cur.ver) {
        staleFields.push(field);
        return false;
      }
      meta.fields[field] = {
        ver: cur.ver + 1,
        cid: clientInstanceId || cur.cid || "default",
        rev: clientRev,
      };
      anyFieldFresh = true;
      acceptedFields.push(field);
      return true;
    }

    // Case 3: Different client instance with row base version
    if (baseRowVer !== null && cur.ver > 0 && baseRowVer === 0) {
      staleFields.push(field);
      return false;
    }

    // Case 4: Direct API call with clientRev > 0 and no base version
    if (clientRev > 0) {
      const sameOrUnsetCid = !cur.cid || !clientInstanceId || cur.cid === clientInstanceId;
      if (sameOrUnsetCid && clientRev < cur.rev) {
        staleFields.push(field);
        return false;
      }
      if (!sameOrUnsetCid && cur.ver > 0) {
        staleFields.push(field);
        return false;
      }
      meta.fields[field] = {
        ver: cur.ver + 1,
        cid: clientInstanceId || cur.cid || "default",
        rev: clientRev,
      };
      anyFieldFresh = true;
      acceptedFields.push(field);
      return true;
    }

    // Case 5: Legacy direct call without revision metadata
    meta.fields[field] = {
      ver: cur.ver + 1,
      cid: clientInstanceId || cur.cid || "",
      rev: 0,
    };
    anyFieldFresh = true;
    acceptedFields.push(field);
    return true;
  };

  const freshAttendance = isFieldFresh("attendanceStatus", attendanceStatus);
  const freshQuickTags = isFieldFresh("quickTags", quickTags);
  const freshTeacherNote = isFieldFresh("teacherNote", teacherNote);
  const freshStrengths = isFieldFresh("strengths", strengths);
  const freshImprovements = isFieldFresh("improvements", improvements);
  const freshActionPlan = isFieldFresh("actionPlan", actionPlan);
  const freshFinalText = isFieldFresh("finalText", finalText);
  const freshCheckpointData = isFieldFresh("checkpointData", checkpointData);

  if (
    (clientRev > 0 || baseRowVer !== null || Object.keys(fieldBaseMap).length > 0) &&
    anyFieldProvided &&
    !anyFieldFresh
  ) {
    return {
      statusHttp: 200,
      studentId,
      body: {
        success: true,
        studentId,
        staleIgnored: true,
        acceptedFields,
        staleFields,
        partialStale: false,
        message: "Bỏ qua yêu cầu lưu nháp cũ đến muộn.",
        versionMeta: meta,
      },
    };
  }

  meta.rowVer = (meta.rowVer || 0) + 1;
  fallbackMetaByRow.set(rowScopeKey, meta);

  const prevCpBeforeSave = safeParseCpDataSd(existing?.checkpointDataJson);
  let nextCheckpointDataJson: string | undefined = existing?.checkpointDataJson;
  if (freshCheckpointData && checkpointData && typeof checkpointData === "object") {
    const existingCp = prevCpBeforeSave;
    const sessMatch = sessionId.match(/(?:^|[_-])SESS(?:ION)?[_-]?0*(\d+)$/i);
    const inferredStage = sessMatch
      ? safeResolveCpStageSd(classId, Number(sessMatch[1]), {
          syllabusList: getSafeSyllabusListSd(),
        }).cpStage
      : null;
    const resolvedStage =
      checkpointData.cpStage === 1 || checkpointData.cpStage === 2
        ? checkpointData.cpStage
        : existingCp?.cpStage ?? inferredStage ?? 1;
    const isLegoRow = Boolean(
      checkpointData.isLego ?? existingCp?.isLego ?? safeIsLegoSd(classId)
    );
    const legoClassHint = isLegoRow ? "LEGO" : classId;
    const activeCompKeys = isLegoRow ? LEGO_COMPETENCY_KEYS : COMPETENCY_KEYS;
    const nextCompScores = checkpointData.competencyScores
      ? safeParseCompScoresSd(checkpointData.competencyScores, legoClassHint)
      : existingCp?.competencyScores ?? null;
    const nextCompAvg = nextCompScores
      ? safeCalcCompAvgSd(nextCompScores, legoClassHint)
      : existingCp?.competencyAverage ?? null;

    let nextCompSourceByKey: CompetencySourceByKey | undefined = existingCp?.competencySourceByKey;
    let nextCompSource = existingCp?.competencySource;
    if (checkpointData.competencyScores && nextCompScores) {
      const incomingByKey =
        typeof sanitizeCompetencySourceByKey === "function"
          ? sanitizeCompetencySourceByKey(checkpointData.competencySourceByKey, activeCompKeys)
          : undefined;
      const incomingAgg =
        typeof sanitizeCompetencySource === "function"
          ? sanitizeCompetencySource(checkpointData.competencySource)
          : undefined;
      const builtByKey: CompetencySourceByKey = {};
      for (const k of activeCompKeys) {
        const prevVal = existingCp?.competencyScores?.[k];
        const nextVal = nextCompScores[k];
        const explicitKeySrc =
          incomingByKey?.[k] ||
          (typeof sanitizeCompetencyCriterionSource === "function"
            ? sanitizeCompetencyCriterionSource(checkpointData.competencySourceByKey?.[k])
            : undefined);
        if (explicitKeySrc) {
          builtByKey[k] = explicitKeySrc;
        } else if (existingCp?.competencyScores && prevVal !== nextVal) {
          builtByKey[k] = "MANUAL_UI";
        } else if (existingCp?.competencySourceByKey?.[k]) {
          builtByKey[k] = existingCp.competencySourceByKey[k];
        } else if (incomingAgg && incomingAgg !== "MIXED") {
          builtByKey[k] = incomingAgg;
        } else {
          builtByKey[k] = "MANUAL_UI";
        }
      }
      nextCompSourceByKey = builtByKey;
      nextCompSource =
        typeof deriveAggregateCompetencySource === "function"
          ? deriveAggregateCompetencySource(builtByKey, activeCompKeys)
          : incomingAgg || "MANUAL_UI";
    } else if (checkpointData.competencySourceByKey !== undefined || checkpointData.competencySource !== undefined) {
      const incomingByKey =
        typeof sanitizeCompetencySourceByKey === "function"
          ? sanitizeCompetencySourceByKey(checkpointData.competencySourceByKey, activeCompKeys)
          : undefined;
      if (incomingByKey) nextCompSourceByKey = incomingByKey;
      const incomingAgg =
        typeof sanitizeCompetencySource === "function"
          ? sanitizeCompetencySource(checkpointData.competencySource)
          : undefined;
      if (incomingAgg) nextCompSource = incomingAgg;
    }
    const nextTheoryScore =
      checkpointData.theoryScore === null
        ? null
        : checkpointData.theoryScore !== undefined
          ? safeNormalizeScoreSd(checkpointData.theoryScore)
          : Array.isArray(validatedTheoryQuestionResults)
            ? safeComputeTheoryScoreFromQResSd(validatedTheoryQuestionResults)
            : existingCp?.theoryScore ?? null;
    const nextPracticeScore =
      checkpointData.practiceScore === null
        ? null
        : checkpointData.practiceScore !== undefined
          ? safeNormalizeScoreSd(checkpointData.practiceScore)
          : existingCp?.practiceScore ?? null;
    const nextTheoryQuestionResults: boolean[] | null = (() => {
      if (validatedTheoryQuestionResults !== undefined) {
        return validatedTheoryQuestionResults;
      }
      const prevTqr = safeSanitizeTheoryQResSd(
        (existingCp as any)?.theoryQuestionResults,
        safeTheoryQCountSd
      );
      if (!prevTqr || nextTheoryScore === null) return null;
      const prevComputed = safeComputeTheoryScoreFromQResSd(prevTqr);
      if (prevComputed !== null && Math.abs(prevComputed - nextTheoryScore) <= 0.001) {
        return prevTqr;
      }
      return null;
    })();
    const nextLmsTheoryQuestionResults =
      Array.isArray(validatedLmsTheoryQuestionResults)
        ? validatedLmsTheoryQuestionResults
        : (existingCp as any)?.lmsTheoryQuestionResults !== undefined
          ? (existingCp as any).lmsTheoryQuestionResults
          : validatedLmsTheoryQuestionResults === null
            ? null
            : undefined;
    const mergedDraftCp = {
      ...(existingCp || {}),
      ...checkpointData,
      ...(isLegoRow ? { isLego: true } : {}),
      cpStage: resolvedStage,
      theoryScore: nextTheoryScore,
      practiceScore: nextPracticeScore,
      theoryQuestionResults: nextTheoryQuestionResults,
      ...(nextLmsTheoryQuestionResults !== undefined
        ? { lmsTheoryQuestionResults: nextLmsTheoryQuestionResults }
        : {}),
      ...(checkpointData.slotTheoryScore !== undefined
        ? {
            slotTheoryScore:
              checkpointData.slotTheoryScore === null
                ? null
                : safeNormalizeScoreSd(checkpointData.slotTheoryScore),
          }
        : existingCp?.slotTheoryScore !== undefined
          ? { slotTheoryScore: existingCp.slotTheoryScore }
          : {}),
      ...(checkpointData.slotPracticeScore !== undefined
        ? {
            slotPracticeScore:
              checkpointData.slotPracticeScore === null
                ? null
                : safeNormalizeScoreSd(checkpointData.slotPracticeScore),
          }
        : existingCp?.slotPracticeScore !== undefined
          ? { slotPracticeScore: existingCp.slotPracticeScore }
          : {}),
      userEditedTheory:
        checkpointData.userEditedTheory !== undefined
          ? Boolean(checkpointData.userEditedTheory)
          : Boolean(existingCp?.userEditedTheory),
      userEditedPractice:
        checkpointData.userEditedPractice !== undefined
          ? Boolean(checkpointData.userEditedPractice)
          : Boolean(existingCp?.userEditedPractice),
      hasUngradedPractice:
        checkpointData.hasUngradedPractice !== undefined
          ? Boolean(checkpointData.hasUngradedPractice)
          : Boolean(existingCp?.hasUngradedPractice),
      competencyScores: nextCompScores,
      competencyAverage: nextCompAvg,
      lmsCompetencyScores:
        checkpointData.lmsCompetencyScores || existingCp?.lmsCompetencyScores || null,
      ...(nextCompSourceByKey ? { competencySourceByKey: nextCompSourceByKey } : {}),
      ...(nextCompSource ? { competencySource: nextCompSource } : {}),
      processSummary: checkpointData.processSummary || existingCp?.processSummary || null,
      lmsSyncedAt: checkpointData.lmsSyncedAt || existingCp?.lmsSyncedAt || null,
      computedAt: checkpointData.computedAt || existingCp?.computedAt || null,
      userEditedCompetency:
        checkpointData.userEditedCompetency !== undefined
          ? Boolean(checkpointData.userEditedCompetency)
          : checkpointData.competencyScores
          ? true
          : existingCp?.userEditedCompetency ?? false,
      source:
        checkpointData.source ||
        (checkpointData.competencyScores ? "MANUAL_UI" : existingCp?.source || "AUTO_PROCESS"),
    };
    const canonicalDraftCp = safeParseCpDataSd(JSON.stringify(mergedDraftCp)) || mergedDraftCp;
    nextCheckpointDataJson = JSON.stringify(canonicalDraftCp);
  }

  sessionFeedbackRepo.upsert({
    classId,
    sessionId,
    studentId,
    attendanceStatus: freshAttendance
      ? attendanceStatus || existing?.attendanceStatus || "UNKNOWN"
      : existing?.attendanceStatus || "UNKNOWN",
    quickTagsJson: freshQuickTags
      ? Array.isArray(quickTags)
        ? JSON.stringify(quickTags)
        : quickTags ?? existing?.quickTagsJson ?? "[]"
      : existing?.quickTagsJson ?? "[]",
    teacherNote: freshTeacherNote
      ? teacherNote ?? existing?.teacherNote ?? ""
      : existing?.teacherNote ?? "",
    strengths: freshStrengths
      ? strengths ?? existing?.strengths ?? ""
      : existing?.strengths ?? "",
    improvements: freshImprovements
      ? improvements ?? existing?.improvements ?? ""
      : existing?.improvements ?? "",
    actionPlan: freshActionPlan
      ? actionPlan ?? existing?.actionPlan ?? ""
      : existing?.actionPlan ?? "",
    finalText: freshFinalText
      ? finalText ?? existing?.finalText ?? ""
      : existing?.finalText ?? "",
    status: effectiveStatus as any,
    versionMetaJson: JSON.stringify(meta),
    checkpointDataJson: nextCheckpointDataJson,
    ...(clearReconciliationAlert === true ? { clearReconciliationAlert: true } : {}),
  });

  if (
    freshCheckpointData &&
    checkpointData &&
    typeof checkpointData === "object" &&
    typeof syncCheckpointScoresIntoExistingReportCard === "function"
  ) {
    try {
      const savedCp = safeParseCpDataSd(nextCheckpointDataJson);
      if (savedCp && (savedCp.cpStage === 1 || savedCp.cpStage === 2)) {
        const prevEditedTheory = Boolean(prevCpBeforeSave?.userEditedTheory);
        const nextEditedTheory = Boolean(savedCp.userEditedTheory);
        const prevEditedPractice = Boolean(prevCpBeforeSave?.userEditedPractice);
        const nextEditedPractice = Boolean(savedCp.userEditedPractice);

        const syncTheory =
          prevEditedTheory !== nextEditedTheory ||
          (nextEditedTheory &&
            (savedCp.theoryScore ?? null) !== (prevCpBeforeSave?.theoryScore ?? null));
        const syncPractice =
          prevEditedPractice !== nextEditedPractice ||
          (nextEditedPractice &&
            (savedCp.practiceScore ?? null) !== (prevCpBeforeSave?.practiceScore ?? null));

        if (syncTheory || syncPractice) {
          const needsLmsRestore2dp =
            (syncTheory && !nextEditedTheory) || (syncPractice && !nextEditedPractice);
          const restored2dp =
            needsLmsRestore2dp && typeof resolveRestoredLmsCheckpointScores2dp === "function"
              ? resolveRestoredLmsCheckpointScores2dp({
                  classId,
                  cpStage: savedCp.cpStage,
                  isRobotics: Boolean(savedCp.isRobotics),
                  studentId,
                  slotTheoryScore:
                    savedCp.slotTheoryScore !== undefined
                      ? savedCp.slotTheoryScore
                      : !nextEditedTheory
                        ? savedCp.theoryScore ?? null
                        : null,
                  slotPracticeScore:
                    savedCp.slotPracticeScore !== undefined
                      ? savedCp.slotPracticeScore
                      : !nextEditedPractice
                        ? savedCp.practiceScore ?? null
                        : null,
                })
              : {
                  theoryScore: savedCp.theoryScore ?? null,
                  practiceScore: savedCp.practiceScore ?? null,
                };

          syncCheckpointScoresIntoExistingReportCard(classId, savedCp.cpStage, {
            [studentId]: {
              theoryScore: nextEditedTheory
                ? savedCp.theoryScore ?? null
                : restored2dp.theoryScore,
              practiceScore: nextEditedPractice
                ? savedCp.practiceScore ?? null
                : restored2dp.practiceScore,
              syncTheory,
              syncPractice,
            },
          });
        }
      }
    } catch {}
  }

  const persistedReconciliationAlert =
    clearReconciliationAlert === true ? null : (existing as any)?.reconciliationAlert ?? null;

  return {
    statusHttp: 200,
    studentId,
    body: {
      success: true,
      studentId,
      acceptedFields,
      staleFields,
      ...(staleFields.length > 0 ? { partialStale: true } : {}),
      message: "Đã lưu nháp tức thì vào SQLite.",
      versionMeta: meta,
      reconciliationAlert: persistedReconciliationAlert,
    },
  };
}

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json();

    const rawUrl = typeof req?.url === "string" ? req.url : "";
    const cidMatch = rawUrl.match(/[?&]cid=([a-zA-Z0-9_-]+)/);
    const revMatch = rawUrl.match(/[?&]rev=(\d+)/);
    const baseMatch = rawUrl.match(/[?&]base=(\d+)/);
    const fbaseMatch = rawUrl.match(/[?&]fbase=([^&]+)/);
    const fieldsMatch = rawUrl.match(/[?&]f=([^&]+)/);

    const headerCid =
      typeof req?.headers?.get === "function" ? req.headers.get("x-client-instance") || "" : "";
    const headerRev =
      typeof req?.headers?.get === "function" ? req.headers.get("x-edit-revision") || "" : "";
    const headerBase =
      typeof req?.headers?.get === "function" ? req.headers.get("x-base-revision") || "" : "";
    const headerFbase =
      typeof req?.headers?.get === "function"
        ? req.headers.get("x-field-base-revisions") || ""
        : "";
    const headerFields =
      typeof req?.headers?.get === "function" ? req.headers.get("x-edited-fields") || "" : "";

    const defaultClientInstanceId = cidMatch ? cidMatch[1] : headerCid;
    const parsedRev = Number(
      revMatch ? revMatch[1] : headerRev || String(body?.clientRevision || "0")
    );
    const defaultClientRev = Number.isFinite(parsedRev) && parsedRev > 0 ? parsedRev : 0;

    const rawBaseStr = baseMatch ? baseMatch[1] : headerBase;
    const parsedBase = rawBaseStr !== "" ? Number(rawBaseStr) : NaN;
    const defaultBaseRowVer =
      Number.isFinite(parsedBase) && parsedBase >= 0 ? parsedBase : null;

    const rawFbaseStr = fbaseMatch ? decodeURIComponent(fbaseMatch[1]) : headerFbase;
    const defaultFieldBaseMap = parseFbaseMap(rawFbaseStr);

    const rawFieldsStr = fieldsMatch ? decodeURIComponent(fieldsMatch[1]) : headerFields;
    const defaultExplicitFields = rawFieldsStr
      ? rawFieldsStr
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

    const batchItems: any[] | null = Array.isArray(body?.items)
      ? body.items
      : Array.isArray(body)
      ? body
      : null;

    if (batchItems !== null) {
      if (batchItems.length === 0) {
        return NextResponse.json(
          { success: false, error: "Danh sách học viên cần lưu nháp trống." },
          { status: 400 }
        );
      }

      const defaultClassId = typeof body?.classId === "string" ? body.classId : "";
      const defaultSessionId = typeof body?.sessionId === "string" ? body.sessionId : "";

      const results: Array<Record<string, any>> = [];
      const versionMetaByStudent: Record<string, FeedbackVersionMeta> = {};
      let savedCount = 0;
      let failedCount = 0;
      let staleCount = 0;
      let firstError = "";
      let firstFailureStatus = 400;

      for (const rawItem of batchItems) {
        let itemRes: {
          statusHttp: number;
          studentId: string;
          body: Record<string, any>;
        };
        try {
          itemRes = saveSingleDraftItem({
            defaultClassId,
            defaultSessionId,
            item: rawItem,
            defaultClientInstanceId,
            defaultClientRev,
            defaultBaseRowVer,
            defaultFieldBaseMap,
            defaultExplicitFields,
            defaultApplyAiProposal: Boolean(body?.applyAiProposal),
          });
        } catch (itemErr: any) {
          const fallbackStudentId =
            typeof rawItem?.studentId === "string" ? rawItem.studentId.trim() : "";
          itemRes = {
            statusHttp: 500,
            studentId: fallbackStudentId,
            body: {
              success: false,
              studentId: fallbackStudentId,
              error: (typeof sanitizeErrorMessage === "function" ? sanitizeErrorMessage(itemErr) : (itemErr instanceof Error ? itemErr.message : String(itemErr))),
            },
          };
        }
        results.push(itemRes.body);
        if (itemRes.studentId && itemRes.body.versionMeta) {
          versionMetaByStudent[itemRes.studentId] = itemRes.body.versionMeta;
        }
        if (itemRes.body.success) {
          savedCount++;
          if (itemRes.body.staleIgnored) {
            staleCount++;
          }
        } else {
          failedCount++;
          if (!firstError && itemRes.body.error) {
            firstError = itemRes.body.error;
            firstFailureStatus = itemRes.statusHttp || 400;
          }
        }
      }

      if (batchItems.length === 1) {
        const single = results[0];
        return NextResponse.json(
          {
            ...single,
            batch: true,
            savedCount,
            failedCount,
            staleCount,
            results,
            versionMetaByStudent,
          },
          { status: failedCount === 0 ? 200 : firstFailureStatus }
        );
      }

      return NextResponse.json(
        {
          success: failedCount === 0,
          batch: true,
          savedCount,
          failedCount,
          staleCount,
          results,
          versionMetaByStudent,
          ...(failedCount > 0
            ? { error: firstError || "Một số học viên không thể lưu nháp." }
            : { message: `Đã lưu nháp hàng loạt cho ${savedCount}/${batchItems.length} học viên.` }),
        },
        { status: failedCount === 0 ? 200 : firstFailureStatus }
      );
    }

    const singleRes = saveSingleDraftItem({
      defaultClassId: typeof body?.classId === "string" ? body.classId : "",
      defaultSessionId: typeof body?.sessionId === "string" ? body.sessionId : "",
      item: body,
      defaultClientInstanceId,
      defaultClientRev,
      defaultBaseRowVer,
      defaultFieldBaseMap,
      defaultExplicitFields,
      defaultApplyAiProposal: Boolean(body?.applyAiProposal),
    });

    return NextResponse.json(singleRes.body, { status: singleRes.statusHttp });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: (typeof sanitizeErrorMessage === "function" ? sanitizeErrorMessage(err) : (err instanceof Error ? err.message : String(err))) },
      { status: 500 }
    );
  }
}
