import { NextResponse } from "next/server";
import { validateLocalRequest } from "@/lib/security/local-guard";
import { CommentGenerator } from "@/lib/gemini/comment-generator";
import {
  calculateCompetencyAverageForClassPure,
  formatCheckpointScoreHeaderLine,
  isLegoRoboticsClassCodePure,
  parseCheckpointDataJson,
  upsertCheckpointHeaderIntoFinalText,
} from "@/lib/checkpoint/checkpoint-competency";
import { computeCheckpointDataForSession } from "@/lib/checkpoint/checkpoint-history-loader";
import { getCoursesSyllabus } from "@/lib/db/json-config";
import {
  computeFeedbackContextPins,
  computeFeedbackQuickTagsHash,
  computeFeedbackTextContextHash,
  extractCheckpointCoreSnapshotHash,
  sessionFeedbackRepo,
  studentRepo,
} from "@/lib/db/sqlite";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";
import { parseJsonArraySafe } from "@/lib/spck/spck-ui-helpers";

function parseRowVerSafe(raw?: string | null): number {
  if (!raw || typeof raw !== "string") return 0;
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed?.rowVer === "number" && Number.isFinite(parsed.rowVer)
      ? parsed.rowVer
      : 0;
  } catch {
    return 0;
  }
}

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json();
    const { mode, session, students } = body || {};

    if (!session || typeof session !== "object") {
      return NextResponse.json(
        { success: false, error: "Dữ liệu buổi học không hợp lệ." },
        { status: 400 }
      );
    }

    const normalizedClassId =
      typeof session.classId === "string" ? session.classId.trim().toUpperCase() : "";
    const normalizedClassCode =
      typeof session.classCode === "string" && session.classCode.trim()
        ? session.classCode.trim().toUpperCase()
        : normalizedClassId;
    const normalizedSessionId =
      typeof session.sessionId === "string" ? session.sessionId.trim() : "";

    if (!normalizedClassId || !normalizedSessionId) {
      return NextResponse.json(
        { success: false, error: "Thiếu classId hoặc sessionId bắt buộc khi gọi AI." },
        { status: 400 }
      );
    }

    if (normalizedClassId !== normalizedClassCode) {
      return NextResponse.json(
        {
          success: false,
          error: `Xung đột mã lớp: classId ('${normalizedClassId}') khác classCode ('${normalizedClassCode}').`,
        },
        { status: 400 }
      );
    }

    const escapedClassId = normalizedClassId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const sessionPrefixRegex = new RegExp(`^${escapedClassId}(?:_SESS_|[^a-zA-Z0-9_-])`, "i");
    if (!sessionPrefixRegex.test(normalizedSessionId)) {
      return NextResponse.json(
        {
          success: false,
          error: `Mã buổi học '${normalizedSessionId}' không thuộc đúng lớp '${normalizedClassId}'.`,
        },
        { status: 400 }
      );
    }

    const usePriorMemory =
      body?.usePriorMemory !== undefined
        ? body.usePriorMemory === true
        : session?.usePriorMemory === true;

    const normalizedSession = {
      ...session,
      classId: normalizedClassId,
      classCode: normalizedClassCode,
      sessionId: normalizedSessionId,
      usePriorMemory,
    };

    // Quick-Fix preview mode: pure preview proposal, ZERO SQLite writes!
    if (mode === "quick_fix") {
      const targetStudent =
        body.student && typeof body.student === "object"
          ? body.student
          : Array.isArray(students) && students.length === 1
            ? students[0]
            : null;

      if (!targetStudent || !targetStudent.studentId) {
        return NextResponse.json(
          { success: false, error: "Thiếu thông tin học viên cần AI sửa nhanh." },
          { status: 400 }
        );
      }

      const sessionNumber = Number(normalizedSession.sessionNumber || 0);
      if (sessionNumber === 14) {
        return NextResponse.json(
          { success: false, error: "Buổi 14 sử dụng biểu mẫu đánh giá riêng, không hỗ trợ AI sửa nhanh ở đây." },
          { status: 400 }
        );
      }

      if (targetStudent.isActive === false || targetStudent.isActive === 0) {
        return NextResponse.json(
          { success: false, error: "Học viên đã ngừng học, không áp dụng AI sửa nhanh." },
          { status: 400 }
        );
      }

      const dbStudent =
        typeof studentRepo?.findOne === "function"
          ? studentRepo.findOne(targetStudent.studentId, normalizedClassId)
          : undefined;
      if (!dbStudent || dbStudent.isActive !== 1) {
        return NextResponse.json(
          {
            success: false,
            error: `Không tìm thấy học viên đang học '${targetStudent.studentId}' trong lớp '${normalizedClassId}'.`,
          },
          { status: 400 }
        );
      }

      const dbClassRoster =
        typeof studentRepo?.findByClass === "function"
          ? studentRepo.findByClass(normalizedClassId, false) || []
          : [];
      const allClassStudentNames = Array.from(
        new Set(
          [
            ...dbClassRoster.map((st) => String(st?.fullName || "").trim()),
            ...(Array.isArray(body.allClassStudentNames) ? body.allClassStudentNames : []),
            String(targetStudent.fullName || dbStudent.fullName || "").trim(),
          ].filter(Boolean)
        )
      );

      const dbRecord =
        typeof sessionFeedbackRepo?.findOne === "function"
          ? sessionFeedbackRepo.findOne(normalizedClassId, normalizedSessionId, targetStudent.studentId)
          : undefined;
      const dbPins =
        dbRecord && typeof computeFeedbackContextPins === "function"
          ? computeFeedbackContextPins(dbRecord, normalizedClassId)
          : null;

      if (dbPins) {
        const hasOwnTarget = (k: string) =>
          Object.prototype.hasOwnProperty.call(targetStudent, k);
        const hasClientExpectedRowVer =
          typeof targetStudent.expectedRowVer === "number" &&
          Number.isFinite(targetStudent.expectedRowVer);

        if (dbPins.expectedStatus === "SAVING") {
          return NextResponse.json(
            {
              success: false,
              mode: "quick_fix",
              conflict: true,
              reason: "ROW_SAVING_CONFLICT",
              error:
                "Nhận xét của học viên đang được đẩy lên LMS. Vui lòng chờ hoàn tất trước khi dùng ✨ AI sửa nhanh.",
            },
            { status: 409 }
          );
        }

        if (hasClientExpectedRowVer && targetStudent.expectedRowVer !== dbPins.expectedRowVer) {
          return NextResponse.json(
            {
              success: false,
              mode: "quick_fix",
              conflict: true,
              reason: "ROW_VERSION_CONFLICT",
              error:
                "Dữ liệu học viên vừa thay đổi ở tab/phiên khác. Vui lòng tải lại trước khi dùng ✨ AI sửa nhanh.",
              contextPin: {
                classId: normalizedClassId,
                sessionId: normalizedSessionId,
                studentId: String(targetStudent.studentId).trim(),
                ...dbPins,
                generatedAt: new Date().toISOString(),
              },
            },
            { status: 409 }
          );
        }

        if (hasClientExpectedRowVer) {
          if (
            typeof targetStudent.status === "string" &&
            targetStudent.status.trim() &&
            dbPins.expectedStatus &&
            targetStudent.status.trim().toUpperCase() !== dbPins.expectedStatus
          ) {
            return NextResponse.json(
              {
                success: false,
                mode: "quick_fix",
                conflict: true,
                reason: "STATUS_CONFLICT",
                error:
                  "Trạng thái nhận xét của học viên vừa thay đổi ở tab/phiên khác. Vui lòng tải lại trước khi dùng ✨ AI sửa nhanh.",
              },
              { status: 409 }
            );
          }

          if (hasOwnTarget("reconciliationAlert")) {
            const clientAlert = targetStudent.reconciliationAlert ?? null;
            if (clientAlert !== dbPins.expectedReconciliationAlert) {
              return NextResponse.json(
                {
                  success: false,
                  mode: "quick_fix",
                  conflict: true,
                  reason: "RECONCILIATION_ALERT_CONFLICT",
                  reconciliationAlert: dbPins.expectedReconciliationAlert,
                  error:
                    "Cảnh báo đối chiếu LMS của học viên vừa thay đổi. Vui lòng tải lại trước khi dùng ✨ AI sửa nhanh.",
                },
                { status: 409 }
              );
            }
          }

          if (
            typeof targetStudent.attendanceStatus === "string" &&
            targetStudent.attendanceStatus.trim() &&
            targetStudent.attendanceStatus.trim().toUpperCase() !== dbPins.expectedAttendanceStatus
          ) {
            return NextResponse.json(
              {
                success: false,
                mode: "quick_fix",
                conflict: true,
                reason: "ATTENDANCE_CONFLICT",
                error:
                  "Trạng thái điểm danh của học viên vừa thay đổi ở tab/phiên khác. Vui lòng tải lại trước khi dùng ✨ AI sửa nhanh.",
              },
              { status: 409 }
            );
          }
        }
      }

      const clientSuppliedDraftText =
        typeof targetStudent.currentCommentText === "string" ||
        typeof targetStudent.finalText === "string" ||
        typeof body.currentCommentText === "string";

      const resolvedCommentText =
        typeof targetStudent.currentCommentText === "string"
          ? targetStudent.currentCommentText
          : typeof targetStudent.finalText === "string"
            ? targetStudent.finalText
            : typeof body.currentCommentText === "string"
              ? body.currentCommentText
              : dbRecord?.finalText ?? "";

      const resolvedTeacherNote =
        typeof targetStudent.teacherNote === "string"
          ? targetStudent.teacherNote
          : dbRecord?.teacherNote ?? "";

      const resolvedQuickTags = Array.isArray(targetStudent.quickTags)
        ? targetStudent.quickTags
        : parseJsonArraySafe<unknown>(dbRecord?.quickTagsJson)
            .map((x) => String(x || "").trim())
            .filter(Boolean);

      const resolvedCheckpointData =
        targetStudent.checkpointData !== undefined
          ? targetStudent.checkpointData
          : typeof parseCheckpointDataJson === "function"
            ? parseCheckpointDataJson(dbRecord?.checkpointDataJson)
            : null;

      // UI-4 Server-Side Guard: Verify client-supplied draft text, teacherNote, quickTags, and checkpointData
      // against authoritative SQLite `dbPins` BEFORE calling Gemini (NEVER stamp `dbPins` onto stale client text!).
      if (dbRecord && dbPins) {
        const buildConflictContextPin = () => ({
          classId: normalizedClassId,
          sessionId: normalizedSessionId,
          studentId: String(targetStudent.studentId).trim(),
          ...dbPins,
          generatedAt: new Date().toISOString(),
        });

        const draftContentConflict = (detailError: string) =>
          NextResponse.json(
            {
              success: false,
              mode: "quick_fix",
              conflict: true,
              reason: "DRAFT_CONTENT_CONFLICT",
              error: detailError,
              contextPin: buildConflictContextPin(),
            },
            { status: 409 }
          );

        let cachedHydratedCp: ReturnType<typeof parseCheckpointDataJson> | undefined = undefined;
        const getHydratedCpOnce = () => {
          if (cachedHydratedCp !== undefined) return cachedHydratedCp;
          if (typeof computeCheckpointDataForSession !== "function" || sessionNumber <= 0) {
            cachedHydratedCp = null;
            return null;
          }
          try {
            const syllabusList =
              typeof getCoursesSyllabus === "function" ? getCoursesSyllabus() || [] : [];
            const computed = computeCheckpointDataForSession({
              classId: normalizedClassId,
              sessionId: normalizedSessionId,
              sessionNumber,
              forceRecalculate: false,
              persist: false,
              syllabusList,
            });
            cachedHydratedCp =
              computed?.byStudent?.[String(targetStudent.studentId).trim()] ?? null;
          } catch {
            cachedHydratedCp = null;
          }
          return cachedHydratedCp;
        };

        // (1) Comment draft text vs dbPins.expectedDraftTextHash
        const dbFinalTrimmed = String(dbRecord.finalText || "").trim();
        const dbHasSavedDraftContent = Boolean(
          dbFinalTrimmed ||
            String(dbRecord.strengths || "").trim() ||
            String(dbRecord.improvements || "").trim() ||
            String(dbRecord.actionPlan || "").trim()
        );
        if (!clientSuppliedDraftText && dbHasSavedDraftContent) {
          return draftContentConflict(
            "Thiếu nội dung nhận xét hiện tại so với bản đã lưu trên hệ thống. Vui lòng tải lại trước khi dùng ✨ AI sửa nhanh."
          );
        }

        const clientDraftHash = computeFeedbackTextContextHash(resolvedCommentText);
        const allowedDraftHashes = new Set<string>([dbPins.expectedDraftTextHash]);

        if (
          !dbFinalTrimmed &&
          (dbRecord.strengths || dbRecord.improvements || dbRecord.actionPlan)
        ) {
          const synthesizedFrom3Parts = [
            `- **Điểm mạnh của học viên:** ${dbRecord.strengths || ""}`,
            "",
            `- **Điểm cần cải thiện:** ${dbRecord.improvements || ""}`,
            "",
            `- **Lời khuyên:** ${dbRecord.actionPlan || ""}`,
          ].join("\n");
          allowedDraftHashes.add(computeFeedbackTextContextHash(synthesizedFrom3Parts));
        }

        if (
          dbFinalTrimmed &&
          !allowedDraftHashes.has(clientDraftHash) &&
          /📊\s*\*\*Kết quả Checkpoint/i.test(dbFinalTrimmed)
        ) {
          const dbCpParsed =
            typeof parseCheckpointDataJson === "function"
              ? parseCheckpointDataJson(dbRecord.checkpointDataJson)
              : null;
          const cpForHeader = dbCpParsed || getHydratedCpOnce();
          if (
            cpForHeader &&
            (cpForHeader.theoryScore !== null ||
              cpForHeader.practiceScore !== null ||
              cpForHeader.competencyAverage !== null)
          ) {
            const isLegoForHeader = Boolean(
              cpForHeader.isLego ?? isLegoRoboticsClassCodePure(normalizedClassId)
            );
            const effectiveCompAvg =
              isLegoForHeader && cpForHeader.competencyScores
                ? calculateCompetencyAverageForClassPure(
                    cpForHeader.competencyScores,
                    normalizedClassId
                  )
                : cpForHeader.competencyAverage ?? null;
            const refreshedHeader = formatCheckpointScoreHeaderLine({
              cpStage: cpForHeader.cpStage,
              theoryScore: cpForHeader.theoryScore,
              practiceScore: cpForHeader.practiceScore,
              competencyAverage: effectiveCompAvg,
              isLego: isLegoForHeader,
            });
            if (refreshedHeader) {
              const refreshedText = upsertCheckpointHeaderIntoFinalText(
                dbRecord.finalText || "",
                refreshedHeader
              );
              allowedDraftHashes.add(computeFeedbackTextContextHash(refreshedText));
            }
          }
        }

        if (!allowedDraftHashes.has(clientDraftHash)) {
          return draftContentConflict(
            "Nội dung nhận xét hiện tại không khớp với bản mới nhất đã lưu trên hệ thống (có thể đã thay đổi ở tab/phiên khác). Vui lòng tải lại trước khi dùng ✨ AI sửa nhanh."
          );
        }

        // (2) Teacher note vs dbPins.expectedTeacherNoteHash
        const clientTeacherNoteHash = computeFeedbackTextContextHash(resolvedTeacherNote);
        if (clientTeacherNoteHash !== dbPins.expectedTeacherNoteHash) {
          return draftContentConflict(
            "Ghi chú giáo viên hiện tại không khớp với bản mới nhất đã lưu trên hệ thống. Vui lòng tải lại trước khi dùng ✨ AI sửa nhanh."
          );
        }

        // (3) Quick Tags vs dbPins.expectedQuickTagsHash
        const clientQuickTagsHash = computeFeedbackQuickTagsHash(resolvedQuickTags);
        if (clientQuickTagsHash !== dbPins.expectedQuickTagsHash) {
          return draftContentConflict(
            "Danh sách Quick Tags hiện tại không khớp với bản mới nhất đã lưu trên hệ thống. Vui lòng tải lại trước khi dùng ✨ AI sửa nhanh."
          );
        }

        // (4) Checkpoint core data vs dbPins.expectedCheckpointCoreHash
        const clientCheckpointCoreHash =
          resolvedCheckpointData !== null && resolvedCheckpointData !== undefined
            ? extractCheckpointCoreSnapshotHash(
                JSON.stringify(resolvedCheckpointData),
                normalizedClassId
              )
            : "";
        if (clientCheckpointCoreHash !== dbPins.expectedCheckpointCoreHash) {
          let matchesUnpersistedHydratedCp = false;
          if (dbPins.expectedCheckpointCoreHash === "" && clientCheckpointCoreHash !== "") {
            const hydratedCp = getHydratedCpOnce();
            if (hydratedCp) {
              const hydratedHash = extractCheckpointCoreSnapshotHash(
                JSON.stringify(hydratedCp),
                normalizedClassId
              );
              if (hydratedHash && hydratedHash === clientCheckpointCoreHash) {
                matchesUnpersistedHydratedCp = true;
              }
            }
          }
          if (!matchesUnpersistedHydratedCp) {
            return draftContentConflict(
              "Dữ liệu điểm Checkpoint hiện tại không khớp với bản mới nhất đã lưu trên hệ thống. Vui lòng tải lại trước khi dùng ✨ AI sửa nhanh."
            );
          }
        }
      }

      const resolvedExpectedRowVer =
        typeof targetStudent.expectedRowVer === "number" &&
        Number.isFinite(targetStudent.expectedRowVer)
          ? targetStudent.expectedRowVer
          : dbRecord
            ? parseRowVerSafe(dbRecord.versionMetaJson)
            : 0;

      const resolvedReconciliationAlert =
        typeof targetStudent.reconciliationAlert === "string"
          ? targetStudent.reconciliationAlert
          : typeof (dbRecord as any)?.reconciliationAlert === "string"
            ? (dbRecord as any).reconciliationAlert
            : null;

      const proposalRes = await CommentGenerator.generateQuickFixProposal({
        classId: normalizedClassId,
        classCode: normalizedClassCode,
        sessionId: normalizedSessionId,
        sessionNumber,
        topic: String(normalizedSession.topic || ""),
        keyKnowledge: Array.isArray(normalizedSession.keyKnowledge)
          ? normalizedSession.keyKnowledge
          : undefined,
        isCheckpointSession:
          typeof normalizedSession.isCheckpointSession === "boolean"
            ? normalizedSession.isCheckpointSession
            : undefined,
        usePriorMemory,
        student: {
          studentId: targetStudent.studentId,
          fullName: String(targetStudent.fullName || dbStudent.fullName || ""),
          isActive: true,
          attendanceStatus:
            targetStudent.attendanceStatus || (dbRecord?.attendanceStatus as any) || "PRESENT",
          quickTags: resolvedQuickTags,
          teacherNote: resolvedTeacherNote,
          currentCommentText: resolvedCommentText,
          checkpointData: resolvedCheckpointData,
          expectedRowVer: resolvedExpectedRowVer,
          status: targetStudent.status ?? dbRecord?.status ?? "DRAFT",
          reconciliationAlert: resolvedReconciliationAlert,
        },
        qcWarnings: Array.isArray(body.qcWarnings) ? body.qcWarnings : undefined,
        allClassStudentNames,
      });

      const authoritativeContextPin = dbPins
        ? {
            ...proposalRes.contextPin,
            classId: normalizedClassId,
            sessionId: normalizedSessionId,
            studentId: String(targetStudent.studentId).trim(),
            expectedRowVer: dbPins.expectedRowVer,
            expectedStatus: dbPins.expectedStatus,
            expectedReconciliationAlert: dbPins.expectedReconciliationAlert,
            expectedDraftTextHash: dbPins.expectedDraftTextHash,
            expectedTeacherNoteHash: dbPins.expectedTeacherNoteHash,
            expectedQuickTagsHash: dbPins.expectedQuickTagsHash,
            expectedAttendanceStatus: dbPins.expectedAttendanceStatus,
            expectedCheckpointCoreHash: dbPins.expectedCheckpointCoreHash,
          }
        : proposalRes.contextPin;

      if (!proposalRes.success) {
        return NextResponse.json(
          {
            success: false,
            mode: "quick_fix",
            rejected: Boolean(proposalRes.rejected),
            error:
              proposalRes.rejectedReason ||
              "Đề xuất AI sửa nhanh không đạt kiểm tra an toàn, giữ nguyên nhận xét gốc.",
            rejectedReason: proposalRes.rejectedReason,
            rejectedCodes: proposalRes.rejectedCodes,
            remainingWarnings: proposalRes.remainingWarnings,
            contextPin: authoritativeContextPin,
          },
          { status: 422 }
        );
      }

      return NextResponse.json({
        success: true,
        mode: "quick_fix",
        proposal: proposalRes.proposal,
        remainingWarnings: proposalRes.remainingWarnings,
        contextPin: authoritativeContextPin,
      });
    }

    // Default batch generation mode (100% backward-compatible)
    if (!students || !Array.isArray(students)) {
      return NextResponse.json(
        { success: false, error: "Dữ liệu buổi học hoặc danh sách học viên không hợp lệ." },
        { status: 400 }
      );
    }

    const eligibleStudents = students.filter((st: any) => {
      if (!st || !st.studentId) return false;
      if (st.isActive === false || st.isActive === 0) return false;
      const dbStudent =
        typeof studentRepo?.findOne === "function"
          ? studentRepo.findOne(st.studentId, normalizedSession.classId)
          : undefined;
      if (!dbStudent || dbStudent.isActive !== 1) return false;
      return st.attendanceStatus === "PRESENT" || st.attendanceStatus === "LATE";
    });

    const results = await CommentGenerator.generateBatchComments(normalizedSession, eligibleStudents);

    return NextResponse.json({
      success: true,
      data: results,
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 500 }
    );
  }
}
