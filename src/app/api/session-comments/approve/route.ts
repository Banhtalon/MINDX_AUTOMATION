import { NextResponse } from "next/server";
import { validateLocalRequest } from "@/lib/security/local-guard";
import {
  sessionFeedbackRepo,
  studentRepo,
  calculateSha256,
  extractCheckpointCoreSnapshotHash,
} from "@/lib/db/sqlite";
import { getCoursesSyllabus } from "@/lib/db/json-config";
import {
  DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT,
  DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE,
  calculateCompetencyAverageForClassPure,
  calculateCompetencyAveragePure,
  computeTheoryScoreFromQuestionResults,
  formatCheckpointScoreHeaderLine,
  hasCompleteCompetencyScores,
  hasCompleteCompetencyScoresForClassPure,
  isLegoRoboticsClassCodePure,
  isRoboticsClassCodePure,
  isTheoryScoreValidForCheckpointQuestions,
  mergeCheckpointStudentData,
  normalizeCheckpointAutoScaleTo5,
  parseCheckpointDataJson,
  parseCompetencyScoresForClassPure,
  parseCompetencyScoresPure,
  resolveCheckpointStageForSession,
  sanitizeTheoryQuestionResults,
  upsertCheckpointHeaderIntoFinalText,
} from "@/lib/checkpoint/checkpoint-competency";
import { computeCheckpointDataForSession } from "@/lib/checkpoint/checkpoint-history-loader";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

const safeHasCompleteCompAp =
  typeof hasCompleteCompetencyScoresForClassPure === "function"
    ? hasCompleteCompetencyScoresForClassPure
    : typeof hasCompleteCompetencyScores === "function"
      ? (raw: unknown) => hasCompleteCompetencyScores(raw)
      : () => true;
const safeParseCpDataAp =
  typeof parseCheckpointDataJson === "function" ? parseCheckpointDataJson : () => null;
const safeMergeCpDataAp =
  typeof mergeCheckpointStudentData === "function"
    ? mergeCheckpointStudentData
    : (a: any, b: any) => a ?? b ?? null;
const safeParseCompScoresAp =
  typeof parseCompetencyScoresForClassPure === "function"
    ? parseCompetencyScoresForClassPure
    : typeof parseCompetencyScoresPure === "function"
      ? (raw: unknown) => parseCompetencyScoresPure(raw)
      : (x: any) => x;
const getSafeSyllabusListAp = () => {
  try {
    return typeof getCoursesSyllabus === "function" ? getCoursesSyllabus() || [] : [];
  } catch {
    return [];
  }
};
const safeCalcCompAvgAp =
  typeof calculateCompetencyAverageForClassPure === "function"
    ? calculateCompetencyAverageForClassPure
    : typeof calculateCompetencyAveragePure === "function"
      ? (scores: any) => calculateCompetencyAveragePure(scores)
      : () => 4;
const safeIsLegoAp =
  typeof isLegoRoboticsClassCodePure === "function" ? isLegoRoboticsClassCodePure : () => false;
const safeIsRoboticsAp =
  typeof isRoboticsClassCodePure === "function" ? isRoboticsClassCodePure : () => false;
const safeFormatCpHeaderAp =
  typeof formatCheckpointScoreHeaderLine === "function"
    ? formatCheckpointScoreHeaderLine
    : () => "";
const safeUpsertCpHeaderAp =
  typeof upsertCheckpointHeaderIntoFinalText === "function"
    ? upsertCheckpointHeaderIntoFinalText
    : (t: string) => t;
const safeComputeCheckpointAp =
  typeof computeCheckpointDataForSession === "function" ? computeCheckpointDataForSession : null;
const safeNormalizeScoreAp =
  typeof normalizeCheckpointAutoScaleTo5 === "function"
    ? normalizeCheckpointAutoScaleTo5
    : (v: any) =>
        v === null || v === undefined || v === "" || typeof v === "boolean"
          ? null
          : Number(v);
const safeResolveCpStageAp =
  typeof resolveCheckpointStageForSession === "function"
    ? resolveCheckpointStageForSession
    : () => ({ isCheckpoint: false, isRobotics: false, cpStage: null });
const safeTheoryQCountAp =
  typeof DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT === "number" &&
  Number.isInteger(DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT) &&
  DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT > 0
    ? DEFAULT_CHECKPOINT_THEORY_QUESTION_COUNT
    : 10;
const safeTheoryQGradeAp =
  typeof DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE === "number" &&
  Number.isFinite(DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE) &&
  DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE > 0
    ? DEFAULT_CHECKPOINT_THEORY_QUESTION_GRADE
    : 0.5;
const safeSanitizeTheoryQResAp = (raw: unknown, expectedLength = safeTheoryQCountAp): boolean[] | null => {
  if (typeof sanitizeTheoryQuestionResults === "function") {
    return sanitizeTheoryQuestionResults(raw, expectedLength);
  }
  if (!Array.isArray(raw) || raw.length !== expectedLength) return null;
  if (!raw.every((item) => typeof item === "boolean")) return null;
  return [...raw];
};
const safeComputeTheoryScoreFromQResAp = (results: readonly boolean[]): number | null => {
  if (typeof computeTheoryScoreFromQuestionResults === "function") {
    return computeTheoryScoreFromQuestionResults(results);
  }
  if (!Array.isArray(results) || results.length === 0) return null;
  const total = results.reduce((sum, ok) => sum + (ok ? safeTheoryQGradeAp : 0), 0);
  return Math.round(total * 100) / 100;
};
const safeIsTheoryScoreValidForQAp = (theoryScore: number | null | undefined): boolean => {
  if (typeof isTheoryScoreValidForCheckpointQuestions === "function") {
    return isTheoryScoreValidForCheckpointQuestions(theoryScore);
  }
  if (typeof theoryScore !== "number" || !Number.isFinite(theoryScore)) return false;
  if (theoryScore < -0.001 || theoryScore > 5 + 0.001) return false;
  const steps = Math.round(theoryScore / safeTheoryQGradeAp);
  return Math.abs(theoryScore - steps * safeTheoryQGradeAp) <= 0.001;
};

function parsePreciseScale5ScoreAp(raw: unknown): number | null {
  if (raw === null || raw === undefined || typeof raw === "boolean" || raw === "") return null;
  const cleaned = typeof raw === "string" ? raw.replace(",", ".").trim() : raw;
  if (cleaned === "") return null;
  const val = Number(cleaned);
  if (!Number.isFinite(val) || val < 0 || val > 100) return null;
  const scaled = val > 10 && val <= 100 ? val / 20 : val > 5 && val <= 10 ? val / 2 : val;
  if (!Number.isFinite(scaled) || scaled < 0 || scaled > 5) return null;
  return Math.round(scaled * 10000) / 10000;
}

function approveSingleItem(params: {
  defaultClassId: string;
  defaultSessionId: string;
  item: any;
  defaultClientInstanceId: string;
  defaultClientRev: number;
  defaultExpectedRowVer: number | null;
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
    defaultExpectedRowVer,
  } = params;

  const rawClassId = item?.classId ?? defaultClassId;
  const rawSessionId = item?.sessionId ?? defaultSessionId;
  const rawStudentId = item?.studentId;
  const approvedText = item?.approvedText ?? item?.finalText;
  const rawAttendanceStatus = item?.attendanceStatus;
  const rawStatus = item?.status ? String(item.status).trim().toUpperCase() : "";
  const rawCheckpointData = item?.checkpointData;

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

  if (approvedText !== undefined && approvedText !== null && typeof approvedText !== "string") {
    return {
      statusHttp: 400,
      studentId,
      body: {
        success: false,
        studentId,
        error: "Nội dung nhận xét phải là chuỗi ký tự hợp lệ.",
      },
    };
  }

  const textToApprove = String(approvedText || "").trim();
  if (textToApprove.length === 0 || textToApprove.startsWith("Chưa đủ thông tin")) {
    return {
      statusHttp: 400,
      studentId,
      body: {
        success: false,
        studentId,
        error: "Nội dung nhận xét không được để trống hoặc chưa đủ thông tin khi duyệt.",
      },
    };
  }

  const existing = sessionFeedbackRepo.findOne(classId, sessionId, studentId);
  const existingStatus = existing?.status ? String(existing.status).trim().toUpperCase() : "";
  if (
    rawStatus === "INSUFFICIENT_INFO" ||
    rawStatus === "FAILED" ||
    existingStatus === "INSUFFICIENT_INFO" ||
    existingStatus === "FAILED"
  ) {
    return {
      statusHttp: 400,
      studentId,
      body: {
        success: false,
        studentId,
        error: `Không thể duyệt học viên đang ở trạng thái '${rawStatus || existingStatus}'.`,
      },
    };
  }
  if (
    rawAttendanceStatus !== undefined &&
    rawAttendanceStatus !== null &&
    rawAttendanceStatus !== "" &&
    rawAttendanceStatus !== "PRESENT" &&
    rawAttendanceStatus !== "LATE"
  ) {
    return {
      statusHttp: 400,
      studentId,
      body: {
        success: false,
        studentId,
        error: `Không thể duyệt nhận xét cho học viên có điểm danh '${rawAttendanceStatus}'. Chỉ học viên có mặt (PRESENT) hoặc đi muộn (LATE) mới được duyệt.`,
      },
    };
  }

  const effectiveAttendance = existing?.attendanceStatus || rawAttendanceStatus || "UNKNOWN";
  if (effectiveAttendance !== "PRESENT" && effectiveAttendance !== "LATE") {
    return {
      statusHttp: 400,
      studentId,
      body: {
        success: false,
        studentId,
        error: `Không thể duyệt nhận xét khi học viên '${studentId}' chưa được xác nhận có mặt hoặc đi muộn (trạng thái hiện tại: ${effectiveAttendance}).`,
      },
    };
  }

  let effectiveTextToApprove = textToApprove;
  let canonicalCpForHeaderSync: any = null;
  let nextCheckpointDataJson: string | undefined = existing?.checkpointDataJson;
  const sessMatchForCp = sessionId.match(/(?:^|[_-])SESS(?:ION)?[_-]?0*(\d+)$/i);
  const inferredStageInfo = sessMatchForCp
    ? safeResolveCpStageAp(classId, Number(sessMatchForCp[1]), {
        syllabusList: getSafeSyllabusListAp(),
      })
    : null;

  if (rawCheckpointData !== undefined && rawCheckpointData !== null) {
    if (typeof rawCheckpointData !== "object" || Array.isArray(rawCheckpointData)) {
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
      rawCheckpointData.competencyScores !== undefined &&
      rawCheckpointData.competencyScores !== null &&
      !safeHasCompleteCompAp(
        rawCheckpointData.competencyScores,
        rawCheckpointData.isLego ? "LEGO" : classId
      )
    ) {
      return {
        statusHttp: 400,
        studentId,
        body: {
          success: false,
          studentId,
          error: `Bảng điểm [ĐNL] của học viên '${studentId}' phải đủ ${rawCheckpointData.isLego || safeIsLegoAp(classId) ? 7 : 9} tiêu chí từ 1 đến 5.`,
        },
      };
    }
    for (const [scoreKey, scoreVal] of [
      ["theoryScore", rawCheckpointData.theoryScore],
      ["practiceScore", rawCheckpointData.practiceScore],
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
        const parsedScore = safeNormalizeScoreAp(scoreVal);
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

    let validatedTheoryQuestionResults: boolean[] | null | undefined = undefined;
    if (Object.prototype.hasOwnProperty.call(rawCheckpointData, "theoryQuestionResults")) {
      const rawTqr = rawCheckpointData.theoryQuestionResults;
      if (rawTqr === null) {
        validatedTheoryQuestionResults = null;
      } else if (rawTqr !== undefined) {
        if (
          !Array.isArray(rawTqr) ||
          rawTqr.length !== safeTheoryQCountAp ||
          !rawTqr.every((v: unknown) => typeof v === "boolean")
        ) {
          return {
            statusHttp: 400,
            studentId,
            body: {
              success: false,
              studentId,
              error: `Danh sách câu hỏi Lý thuyết ('theoryQuestionResults') của học viên '${studentId}' phải gồm đúng ${safeTheoryQCountAp} giá trị đúng/sai (boolean).`,
            },
          };
        }
        const sanitizedTqr = safeSanitizeTheoryQResAp(rawTqr, safeTheoryQCountAp);
        if (!sanitizedTqr || sanitizedTqr.length !== safeTheoryQCountAp) {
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

        const computedFromQ = safeComputeTheoryScoreFromQResAp(sanitizedTqr);
        if (
          computedFromQ !== null &&
          Object.prototype.hasOwnProperty.call(rawCheckpointData, "theoryScore") &&
          rawCheckpointData.theoryScore !== undefined
        ) {
          if (rawCheckpointData.theoryScore === null || rawCheckpointData.theoryScore === "") {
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
          const preciseTheory = parsePreciseScale5ScoreAp(rawCheckpointData.theoryScore);
          if (preciseTheory === null || Math.abs(preciseTheory - computedFromQ) > 0.001) {
            return {
              statusHttp: 400,
              studentId,
              body: {
                success: false,
                studentId,
                error: `Điểm Lý thuyết ('theoryScore' = ${rawCheckpointData.theoryScore}) không khớp với tổng điểm từ 'theoryQuestionResults' (${computedFromQ.toFixed(1)}đ).`,
              },
            };
          }
        }
      }
    }

    let validatedLmsTheoryQuestionResults: boolean[] | null | undefined = undefined;
    if (Object.prototype.hasOwnProperty.call(rawCheckpointData, "lmsTheoryQuestionResults")) {
      const rawLmsTqr = rawCheckpointData.lmsTheoryQuestionResults;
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
        const sanitizedLmsTqr = safeSanitizeTheoryQResAp(rawLmsTqr, rawLmsTqr.length);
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

    const existingCp = safeParseCpDataAp(existing?.checkpointDataJson);
    const inferredStage = inferredStageInfo?.cpStage ?? null;
    const resolvedStage =
      rawCheckpointData.cpStage === 1 || rawCheckpointData.cpStage === 2
        ? rawCheckpointData.cpStage
        : existingCp?.cpStage ?? inferredStage;
    if (
      rawCheckpointData.cpStage !== undefined &&
      rawCheckpointData.cpStage !== null &&
      rawCheckpointData.cpStage !== 1 &&
      rawCheckpointData.cpStage !== 2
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
    if (!resolvedStage) {
      return {
        statusHttp: 400,
        studentId,
        body: {
          success: false,
          studentId,
          error: `Thiếu 'cpStage' hợp lệ (1 hoặc 2) cho dữ liệu Checkpoint của học viên '${studentId}'.`,
        },
      };
    }

    const isLegoRow = Boolean(
      rawCheckpointData.isLego ?? existingCp?.isLego ?? safeIsLegoAp(classId)
    );
    const legoClassHint = isLegoRow ? "LEGO" : classId;
    const effectiveIsRobotics =
      !isLegoRow &&
      Boolean(
        rawCheckpointData.isRobotics ??
          existingCp?.isRobotics ??
          inferredStageInfo?.isRobotics ??
          safeIsRoboticsAp(classId)
      );
    const nextCompScores = rawCheckpointData.competencyScores
      ? safeParseCompScoresAp(rawCheckpointData.competencyScores, legoClassHint)
      : existingCp?.competencyScores ?? null;
    const nextCompAvg = nextCompScores
      ? safeCalcCompAvgAp(nextCompScores, legoClassHint)
      : existingCp?.competencyAverage ?? null;
    const nextTheoryScore =
      rawCheckpointData.theoryScore === null
        ? null
        : rawCheckpointData.theoryScore !== undefined
          ? safeNormalizeScoreAp(rawCheckpointData.theoryScore)
          : Array.isArray(validatedTheoryQuestionResults)
            ? safeComputeTheoryScoreFromQResAp(validatedTheoryQuestionResults)
            : existingCp?.theoryScore ?? null;
    const nextPracticeScore =
      rawCheckpointData.practiceScore === null
        ? null
        : rawCheckpointData.practiceScore !== undefined
          ? safeNormalizeScoreAp(rawCheckpointData.practiceScore)
          : existingCp?.practiceScore ?? null;
    const effectiveSlotTheory =
      rawCheckpointData.slotTheoryScore !== undefined
        ? rawCheckpointData.slotTheoryScore === null
          ? null
          : safeNormalizeScoreAp(rawCheckpointData.slotTheoryScore)
        : existingCp?.slotTheoryScore ?? null;
    const effectiveUserEditedTheory =
      rawCheckpointData.userEditedTheory !== undefined
        ? Boolean(rawCheckpointData.userEditedTheory)
        : Boolean(existingCp?.userEditedTheory);

    // Enforce 0.5-step theory score for Robotics Checkpoint (10 × 0.5đ) and manual Coding entry when LMS has no score.
    // NEVER reject Coding Denise scores (e.g. 3.75) synced from LMS/Denise!
    const shouldEnforceHalfStepTheory =
      !isLegoRow &&
      (effectiveIsRobotics || (effectiveUserEditedTheory && effectiveSlotTheory === null));
    const preciseTheoryForStepCheck =
      rawCheckpointData.theoryScore !== undefined &&
      rawCheckpointData.theoryScore !== null &&
      rawCheckpointData.theoryScore !== ""
        ? parsePreciseScale5ScoreAp(rawCheckpointData.theoryScore)
        : nextTheoryScore;
    if (
      shouldEnforceHalfStepTheory &&
      preciseTheoryForStepCheck !== null &&
      !safeIsTheoryScoreValidForQAp(preciseTheoryForStepCheck)
    ) {
      return {
        statusHttp: 400,
        studentId,
        body: {
          success: false,
          studentId,
          error: `Điểm Lý thuyết Checkpoint (${preciseTheoryForStepCheck}) của học viên '${studentId}' phải là bội số của 0.5 (tương ứng 10 câu × 0.5đ: 0.0, 0.5, ..., 5.0).`,
        },
      };
    }

    const nextTheoryQuestionResults: boolean[] | null = (() => {
      if (validatedTheoryQuestionResults !== undefined) {
        return validatedTheoryQuestionResults;
      }
      const prevTqr = safeSanitizeTheoryQResAp(
        (existingCp as any)?.theoryQuestionResults,
        safeTheoryQCountAp
      );
      if (!prevTqr || nextTheoryScore === null) return null;
      const prevComputed = safeComputeTheoryScoreFromQResAp(prevTqr);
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

    const mergedRaw = {
      ...(existingCp || {}),
      ...rawCheckpointData,
      ...(isLegoRow ? { isLego: true } : {}),
      isRobotics: Boolean(rawCheckpointData.isRobotics ?? existingCp?.isRobotics ?? effectiveIsRobotics),
      cpStage: resolvedStage,
      theoryScore: nextTheoryScore,
      practiceScore: nextPracticeScore,
      theoryQuestionResults: nextTheoryQuestionResults,
      ...(nextLmsTheoryQuestionResults !== undefined
        ? { lmsTheoryQuestionResults: nextLmsTheoryQuestionResults }
        : {}),
      ...(rawCheckpointData.slotTheoryScore !== undefined
        ? {
            slotTheoryScore:
              rawCheckpointData.slotTheoryScore === null
                ? null
                : safeNormalizeScoreAp(rawCheckpointData.slotTheoryScore),
          }
        : existingCp?.slotTheoryScore !== undefined
          ? { slotTheoryScore: existingCp.slotTheoryScore }
          : {}),
      ...(rawCheckpointData.slotPracticeScore !== undefined
        ? {
            slotPracticeScore:
              rawCheckpointData.slotPracticeScore === null
                ? null
                : safeNormalizeScoreAp(rawCheckpointData.slotPracticeScore),
          }
        : existingCp?.slotPracticeScore !== undefined
          ? { slotPracticeScore: existingCp.slotPracticeScore }
          : {}),
      userEditedTheory: effectiveUserEditedTheory,
      userEditedPractice:
        rawCheckpointData.userEditedPractice !== undefined
          ? Boolean(rawCheckpointData.userEditedPractice)
          : Boolean(existingCp?.userEditedPractice),
      hasUngradedPractice:
        rawCheckpointData.hasUngradedPractice !== undefined
          ? Boolean(rawCheckpointData.hasUngradedPractice)
          : Boolean(existingCp?.hasUngradedPractice),
      competencyScores: nextCompScores,
      competencyAverage: nextCompAvg,
      lmsCompetencyScores:
        rawCheckpointData.lmsCompetencyScores || existingCp?.lmsCompetencyScores || null,
      ...(rawCheckpointData.competencySourceByKey !== undefined
        ? { competencySourceByKey: rawCheckpointData.competencySourceByKey }
        : existingCp?.competencySourceByKey !== undefined
          ? { competencySourceByKey: existingCp.competencySourceByKey }
          : {}),
      ...(rawCheckpointData.competencySource !== undefined
        ? { competencySource: rawCheckpointData.competencySource }
        : existingCp?.competencySource !== undefined
          ? { competencySource: existingCp.competencySource }
          : {}),
      processSummary: rawCheckpointData.processSummary || existingCp?.processSummary || null,
      lmsSyncedAt: rawCheckpointData.lmsSyncedAt || existingCp?.lmsSyncedAt || null,
      computedAt: rawCheckpointData.computedAt || existingCp?.computedAt || null,
    };
    const canonicalCp = safeParseCpDataAp(JSON.stringify(mergedRaw)) || mergedRaw;
    canonicalCpForHeaderSync = canonicalCp;
    const draftCpJson = JSON.stringify(canonicalCp);
    nextCheckpointDataJson = JSON.stringify({
      ...canonicalCp,
      approvedSnapshotHash:
        typeof extractCheckpointCoreSnapshotHash === "function"
          ? extractCheckpointCoreSnapshotHash(draftCpJson, legoClassHint)
          : calculateSha256(draftCpJson),
    });
  } else if (existing?.checkpointDataJson && existing.checkpointDataJson !== "{}") {
    const existingCp = safeParseCpDataAp(existing.checkpointDataJson);
    if (existingCp) {
      let rawStoredTheory: unknown = existingCp.theoryScore;
      let rawStoredTqr: unknown = (existingCp as any).theoryQuestionResults;
      try {
        const rawStoredObj = JSON.parse(existing.checkpointDataJson);
        if (rawStoredObj && typeof rawStoredObj === "object") {
          if (rawStoredObj.theoryScore !== undefined) rawStoredTheory = rawStoredObj.theoryScore;
          if (rawStoredObj.theoryQuestionResults !== undefined) {
            rawStoredTqr = rawStoredObj.theoryQuestionResults;
          }
        }
      } catch {}

      if (rawStoredTqr !== undefined && rawStoredTqr !== null) {
        const sanitizedStoredTqr = safeSanitizeTheoryQResAp(rawStoredTqr, safeTheoryQCountAp);
        if (!sanitizedStoredTqr) {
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
        const computedStoredFromQ = safeComputeTheoryScoreFromQResAp(sanitizedStoredTqr);
        const preciseStoredTheory = parsePreciseScale5ScoreAp(rawStoredTheory);
        if (
          computedStoredFromQ !== null &&
          (preciseStoredTheory === null || Math.abs(preciseStoredTheory - computedStoredFromQ) > 0.001)
        ) {
          return {
            statusHttp: 400,
            studentId,
            body: {
              success: false,
              studentId,
              error: `Điểm Lý thuyết của học viên '${studentId}' không khớp với danh sách câu hỏi 'theoryQuestionResults'.`,
            },
          };
        }
      }

      const existingIsLego = Boolean(existingCp.isLego ?? safeIsLegoAp(classId));
      const existingIsRobotics =
        !existingIsLego &&
        Boolean(existingCp.isRobotics ?? inferredStageInfo?.isRobotics ?? safeIsRoboticsAp(classId));
      const existingSlotTheory = existingCp.slotTheoryScore ?? null;
      const shouldEnforceExistingHalfStep =
        !existingIsLego &&
        (existingIsRobotics ||
          (Boolean(existingCp.userEditedTheory) && existingSlotTheory === null));
      const preciseExistingTheory = parsePreciseScale5ScoreAp(rawStoredTheory);
      if (
        shouldEnforceExistingHalfStep &&
        preciseExistingTheory !== null &&
        !safeIsTheoryScoreValidForQAp(preciseExistingTheory)
      ) {
        return {
          statusHttp: 400,
          studentId,
          body: {
            success: false,
            studentId,
            error: `Điểm Lý thuyết Checkpoint (${preciseExistingTheory}) của học viên '${studentId}' phải là bội số của 0.5 (tương ứng 10 câu × 0.5đ: 0.0, 0.5, ..., 5.0).`,
          },
        };
      }

      canonicalCpForHeaderSync = existingCp;
      const normalizedJson = JSON.stringify(existingCp);
      const existingClassHint = existingCp.isLego ? "LEGO" : classId;
      nextCheckpointDataJson = JSON.stringify({
        ...existingCp,
        approvedSnapshotHash:
          typeof extractCheckpointCoreSnapshotHash === "function"
            ? extractCheckpointCoreSnapshotHash(normalizedJson, existingClassHint)
            : calculateSha256(normalizedJson),
      });
    }
  }

  const clientInstanceId =
    typeof item?.clientInstanceId === "string" && item.clientInstanceId.trim()
      ? item.clientInstanceId.trim()
      : defaultClientInstanceId;
  const itemParsedRev = Number(item?.clientRevision ?? item?.rev ?? NaN);
  const clientRev =
    Number.isFinite(itemParsedRev) && itemParsedRev > 0 ? itemParsedRev : defaultClientRev;

  const itemParsedBase =
    item?.expectedRowVer !== undefined &&
    item?.expectedRowVer !== null &&
    item?.expectedRowVer !== ""
      ? Number(item.expectedRowVer)
      : item?.baseRowVer !== undefined && item?.baseRowVer !== null && item?.baseRowVer !== ""
      ? Number(item.baseRowVer)
      : NaN;
  const expectedRowVer =
    Number.isFinite(itemParsedBase) && itemParsedBase >= 0
      ? itemParsedBase
      : defaultExpectedRowVer;

  let allowServerReconciledCheckpoint:
    | { cpCoreHash: string; refreshedHeaderFinalText?: string }
    | undefined = undefined;
  if (
    existing &&
    nextCheckpointDataJson &&
    safeComputeCheckpointAp &&
    typeof extractCheckpointCoreSnapshotHash === "function"
  ) {
    const existingCpCoreHash = existing.checkpointDataJson
      ? extractCheckpointCoreSnapshotHash(existing.checkpointDataJson, classId)
      : "";
    const incomingCpCoreHash = extractCheckpointCoreSnapshotHash(nextCheckpointDataJson, classId);
    if (existingCpCoreHash && incomingCpCoreHash && existingCpCoreHash !== incomingCpCoreHash) {
      try {
        const liveCpRes = safeComputeCheckpointAp({
          classId,
          sessionId,
          forceRecalculate: false,
          persist: false,
          syllabusList: getSafeSyllabusListAp(),
        });
        const liveStudentCp = liveCpRes?.isCheckpoint ? liveCpRes.byStudent?.[studentId] || null : null;
        if (liveStudentCp) {
          const existingCpParsed = safeParseCpDataAp(existing.checkpointDataJson);
          const liveMergedCp = safeMergeCpDataAp(existingCpParsed, liveStudentCp);
          const liveMergedHash = liveMergedCp
            ? extractCheckpointCoreSnapshotHash(JSON.stringify(liveMergedCp), classId)
            : "";
          const liveDirectHash = extractCheckpointCoreSnapshotHash(
            JSON.stringify(liveStudentCp),
            classId
          );
          const matchedCp =
            liveMergedHash === incomingCpCoreHash
              ? liveMergedCp
              : liveDirectHash === incomingCpCoreHash
                ? liveStudentCp
                : null;
          if (matchedCp) {
            const baseText = String(existing.finalText || "").trim();
            let refreshedHeaderFinalText: string | undefined = undefined;
            if (baseText && !baseText.startsWith("Chưa đủ thông tin")) {
              const freshHeader = safeFormatCpHeaderAp({
                cpStage: matchedCp.cpStage,
                theoryScore: matchedCp.theoryScore,
                practiceScore: matchedCp.practiceScore,
                competencyAverage: matchedCp.competencyAverage ?? null,
                isLego: Boolean(matchedCp.isLego ?? safeIsLegoAp(classId)),
              });
              if (freshHeader) {
                refreshedHeaderFinalText = safeUpsertCpHeaderAp(String(existing.finalText || ""), freshHeader);
              }
            }
            allowServerReconciledCheckpoint = {
              cpCoreHash: incomingCpCoreHash,
              ...(refreshedHeaderFinalText ? { refreshedHeaderFinalText } : {}),
            };
          }
        }
      } catch {}
    }
  }

  // Keep `📊 **Kết quả Checkpoint` header synchronized ONLY when caller's draft AND checkpoint core data match DB
  // (NEVER bypassing CHECKPOINT_DATA_DRIFT or FINAL_TEXT_DRIFT!)
  const hasCheckpointCoreDriftVsDb = Boolean(
    existing &&
      typeof extractCheckpointCoreSnapshotHash === "function" &&
      nextCheckpointDataJson &&
      (() => {
        const dbCoreHash = existing.checkpointDataJson
          ? extractCheckpointCoreSnapshotHash(existing.checkpointDataJson, classId)
          : "";
        const inCoreHash = extractCheckpointCoreSnapshotHash(nextCheckpointDataJson, classId);
        return Boolean(dbCoreHash && inCoreHash && dbCoreHash !== inCoreHash);
      })()
  );

  if (
    !hasCheckpointCoreDriftVsDb &&
    canonicalCpForHeaderSync &&
    (canonicalCpForHeaderSync.cpStage === 1 || canonicalCpForHeaderSync.cpStage === 2) &&
    /^📊\s*\*\*Kết quả Checkpoint/im.test(effectiveTextToApprove)
  ) {
    const expectedHeader = safeFormatCpHeaderAp({
      cpStage: canonicalCpForHeaderSync.cpStage,
      theoryScore: canonicalCpForHeaderSync.theoryScore ?? null,
      practiceScore: canonicalCpForHeaderSync.practiceScore ?? null,
      competencyAverage: canonicalCpForHeaderSync.competencyAverage ?? null,
      isLego: Boolean(canonicalCpForHeaderSync.isLego ?? safeIsLegoAp(classId)),
    });
    if (expectedHeader) {
      const syncedHeaderText = safeUpsertCpHeaderAp(effectiveTextToApprove, expectedHeader).trim();
      if (
        syncedHeaderText &&
        syncedHeaderText !== effectiveTextToApprove &&
        (!existing || String(existing.finalText || "").trim() === textToApprove)
      ) {
        effectiveTextToApprove = syncedHeaderText;
        if (!allowServerReconciledCheckpoint && nextCheckpointDataJson) {
          const syncedCoreHash =
            typeof extractCheckpointCoreSnapshotHash === "function"
              ? extractCheckpointCoreSnapshotHash(nextCheckpointDataJson, classId)
              : "";
          if (syncedCoreHash) {
            allowServerReconciledCheckpoint = {
              cpCoreHash: syncedCoreHash,
              refreshedHeaderFinalText: effectiveTextToApprove,
            };
          }
        }
      }
    }
  }

  const contentHash = calculateSha256(effectiveTextToApprove);

  if (typeof (sessionFeedbackRepo as any).approveConditional === "function") {
    const condRes = (sessionFeedbackRepo as any).approveConditional({
      classId,
      sessionId,
      studentId,
      attendanceStatus: effectiveAttendance,
      finalText: effectiveTextToApprove,
      contentHash,
      checkpointDataJson: nextCheckpointDataJson,
      expectedRowVer,
      clientInstanceId,
      clientRev,
      ...(allowServerReconciledCheckpoint ? { allowServerReconciledCheckpoint } : {}),
    });

    if (!condRes.approved) {
      if ((condRes as any).reason === "INVALID_STATUS") {
        return {
          statusHttp: 400,
          studentId,
          body: {
            success: false,
            studentId,
            error: "Không thể duyệt học viên đang ở trạng thái INSUFFICIENT_INFO hoặc FAILED.",
          },
        };
      }
      return {
        statusHttp: 409,
        studentId,
        body: {
          success: false,
          studentId,
          conflict: Boolean(condRes.conflict),
          error:
            "Xung đột phiên bản: Nội dung nhận xét đã được chỉnh sửa mới hơn trước khi yêu cầu duyệt hoàn tất.",
        },
      };
    }

    return {
      statusHttp: 200,
      studentId,
      body: {
        success: true,
        studentId,
        message: "Đã duyệt nhận xét và lưu mã băm toàn vẹn (contentHash).",
        contentHash,
        versionMeta: condRes.versionMeta,
      },
    };
  }

  // Fallback for lightweight mocks without approveConditional
  if (
    existing &&
    (expectedRowVer !== null || clientInstanceId || clientRev > 0) &&
    (existing.finalText || "").trim() !== textToApprove
  ) {
    return {
      statusHttp: 409,
      studentId,
      body: {
        success: false,
        studentId,
        conflict: true,
        error:
          "Xung đột phiên bản: Nội dung nhận xét đã được chỉnh sửa mới hơn trước khi yêu cầu duyệt hoàn tất.",
      },
    };
  }

  sessionFeedbackRepo.upsert({
    classId,
    sessionId,
    studentId,
    attendanceStatus: effectiveAttendance,
    quickTagsJson: existing?.quickTagsJson,
    teacherNote: existing?.teacherNote,
    strengths: existing?.strengths,
    improvements: existing?.improvements,
    actionPlan: existing?.actionPlan,
    finalText: effectiveTextToApprove,
    contentHash,
    checkpointDataJson: nextCheckpointDataJson,
    status: "APPROVED",
  });

  return {
    statusHttp: 200,
    studentId,
    body: {
      success: true,
      studentId,
      message: "Đã duyệt nhận xét và lưu mã băm toàn vẹn (contentHash).",
      contentHash,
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
    const headerCid =
      typeof req?.headers?.get === "function" ? req.headers.get("x-client-instance") || "" : "";
    const headerRev =
      typeof req?.headers?.get === "function" ? req.headers.get("x-edit-revision") || "" : "";
    const headerBase =
      typeof req?.headers?.get === "function" ? req.headers.get("x-base-revision") || "" : "";

    const defaultClientInstanceId = cidMatch
      ? cidMatch[1]
      : headerCid || String(body?.clientInstanceId || "");
    const parsedRev = Number(
      revMatch ? revMatch[1] : headerRev || String(body?.clientRevision ?? "0")
    );
    const defaultClientRev = Number.isFinite(parsedRev) && parsedRev > 0 ? parsedRev : 0;

    const rawBaseStr = baseMatch
      ? baseMatch[1]
      : headerBase || (body?.expectedRowVer !== undefined ? String(body.expectedRowVer) : "");
    const parsedBase = rawBaseStr !== "" ? Number(rawBaseStr) : NaN;
    const defaultExpectedRowVer =
      Number.isFinite(parsedBase) && parsedBase >= 0 ? parsedBase : null;

    const batchItems: any[] | null = Array.isArray(body?.items)
      ? body.items
      : Array.isArray(body)
      ? body
      : null;

    if (batchItems !== null) {
      if (batchItems.length === 0) {
        return NextResponse.json(
          { success: false, error: "Danh sách nhận xét cần duyệt trống." },
          { status: 400 }
        );
      }

      const defaultClassId = typeof body?.classId === "string" ? body.classId : "";
      const defaultSessionId = typeof body?.sessionId === "string" ? body.sessionId : "";

      const results: Array<Record<string, any>> = [];
      const contentHashByStudent: Record<string, string> = {};
      const versionMetaByStudent: Record<string, any> = {};
      let approvedCount = 0;
      let failedCount = 0;
      let firstError = "";
      let firstFailureStatus = 400;

      for (const rawItem of batchItems) {
        let itemRes: {
          statusHttp: number;
          studentId: string;
          body: Record<string, any>;
        };
        try {
          itemRes = approveSingleItem({
            defaultClassId,
            defaultSessionId,
            item: rawItem,
            defaultClientInstanceId,
            defaultClientRev,
            defaultExpectedRowVer,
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
        if (itemRes.body.success) {
          approvedCount++;
          if (itemRes.studentId && itemRes.body.contentHash) {
            contentHashByStudent[itemRes.studentId] = itemRes.body.contentHash;
          }
          if (itemRes.studentId && itemRes.body.versionMeta) {
            versionMetaByStudent[itemRes.studentId] = itemRes.body.versionMeta;
          }
        } else {
          failedCount++;
          if (!firstError && itemRes.body.error) {
            firstError = itemRes.body.error;
            firstFailureStatus = itemRes.statusHttp;
          }
        }
      }

      if (batchItems.length === 1) {
        const single = results[0];
        return NextResponse.json(
          {
            ...single,
            batch: true,
            approvedCount,
            failedCount,
            results,
            contentHashByStudent,
            versionMetaByStudent,
          },
          { status: failedCount === 0 ? 200 : firstFailureStatus }
        );
      }

      return NextResponse.json(
        {
          success: failedCount === 0,
          batch: true,
          approvedCount,
          failedCount,
          results,
          contentHashByStudent,
          versionMetaByStudent,
          ...(failedCount > 0
            ? { error: firstError || "Một số nhận xét không thể duyệt." }
            : { message: `Đã duyệt hàng loạt ${approvedCount}/${batchItems.length} nhận xét.` }),
        },
        { status: failedCount === 0 ? 200 : firstFailureStatus }
      );
    }

    const singleRes = approveSingleItem({
      defaultClassId: typeof body?.classId === "string" ? body.classId : "",
      defaultSessionId: typeof body?.sessionId === "string" ? body.sessionId : "",
      item: body,
      defaultClientInstanceId,
      defaultClientRev,
      defaultExpectedRowVer,
    });

    return NextResponse.json(singleRes.body, { status: singleRes.statusHttp });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: (typeof sanitizeErrorMessage === "function" ? sanitizeErrorMessage(err) : (err instanceof Error ? err.message : String(err))) },
      { status: 500 }
    );
  }
}
