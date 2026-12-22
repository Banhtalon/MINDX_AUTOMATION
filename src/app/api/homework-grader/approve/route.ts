import { NextResponse } from "next/server";
import {
  parseJsonPlainObjectBody,
  validateLocalRequest,
} from "@/lib/security/local-guard";
import {
  checkClientSubmissionVersionConflict,
  computeSubmissionVersionToken,
  getDb,
  homeworkSubmissionRepo,
  studentRepo,
  isResubmissionStatusTransition,
  scoreMatrixRepo,
  computeHomeworkContentHash,
  computeLmsAttachmentsFingerprint,
  normalizeLmsAttachmentsFingerprint,
  normalizeLmsSubmissionStatus,
  normalizeLmsSubmittedAt,
  normalizeLmsSubmittedCount,
  verifyHomeworkContentIntegrity,
  type HomeworkSubmissionRecord,
} from "@/lib/db/sqlite";
import {
  auditCriterionGrades,
  calculateTotalScoreFromCriteria,
} from "@/lib/gemini/score-auditor";
import { sanitizeFeedbackHtml } from "@/lib/gemini/homework-grader";
import { isManualTeacherCriteriaArray } from "@/lib/lms/lms-homework-grade-helpers";
import {
  getCheckpointStageFromSessionNumber,
  isDedicatedCheckpointColumn,
  resolveTargetMatrixColumn,
} from "@/lib/checkpoint/checkpoint-column-resolver";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

function stripHtmlToPlainText(raw: string): string {
  return String(raw || "")
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/\s*(p|div|li|tr|h[1-6])\s*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function isReconciliationLockedError(errorMessage?: string | null): boolean {
  return String(errorMessage || "").includes("[Reconciliation Required]");
}

function buildManualTeacherCriteria(
  rec: Pick<HomeworkSubmissionRecord, "originalFileName" | "localFilePath" | "submissionId">,
  effectiveScore: number
) {
  return [
    {
      criterionId: "MANUAL_TEACHER_GRADE",
      criterionName: "Chấm tay bởi giáo viên",
      maxPoints: 100,
      earnedPoints: effectiveScore,
      evidenceSnippet: rec.originalFileName || rec.localFilePath || rec.submissionId,
      deductionReason: "Giáo viên chấm điểm và nhận xét trực tiếp.",
      manualTeacherGrade: true,
    },
  ];
}

function buildLockedRubric(existingCriteria: any[], fallbackRubric?: any) {
  const usableExisting = isManualTeacherCriteriaArray(existingCriteria)
    ? []
    : existingCriteria;
  const sourceCriteria =
    Array.isArray(fallbackRubric?.criteria) && fallbackRubric.criteria.length > 0
      ? fallbackRubric.criteria
      : Array.isArray(usableExisting) && usableExisting.length > 0
      ? usableExisting
      : [];
  const criteria = sourceCriteria.map((c: any) => ({
    criterionId: String(c?.criterionId || "").trim(),
    name: String(c?.criterionName || c?.name || c?.criterionId || "").trim(),
    maxPoints: Number(c?.maxPoints),
    description: String(c?.description || ""),
    expectedSnippetOrConcept: String(c?.expectedSnippetOrConcept || ""),
  }));
  const maxSum = criteria.reduce(
    (sum: number, c: any) => sum + (Number.isFinite(c.maxPoints) ? c.maxPoints : 0),
    0
  );
  return {
    criteria,
    maxTotalScore: maxSum > 0 ? maxSum : Number(fallbackRubric?.maxTotalScore || 100),
  };
}

interface MatrixVersionMeta {
  submittedCount: number | null;
  submittedAt: string | null;
  attachmentsFingerprint: string | null;
  rawLmsStatus: string | null;
}

function parseExpectedDraftVersion(
  obj: Record<string, any> | null | undefined
): number | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  const raw = obj.expectedDraftVersion !== undefined ? obj.expectedDraftVersion : obj.draftVersion;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.floor(raw);
  }
  return undefined;
}

function checkApprovalLmsVersionConflict(
  rec: HomeworkSubmissionRecord,
  reviewedPayload: Record<string, any> | null,
  matrixMeta: MatrixVersionMeta | undefined
): string | null {
  if (reviewedPayload && typeof reviewedPayload === "object") {
    const clientConflict = checkClientSubmissionVersionConflict(rec, reviewedPayload);
    if (clientConflict) {
      return clientConflict;
    }
  }

  const recCount = normalizeLmsSubmittedCount(rec.lmsSubmittedCount);
  const recAt = normalizeLmsSubmittedAt(rec.lmsSubmittedAt);
  const recFp = normalizeLmsAttachmentsFingerprint(rec.lmsAttachmentsFingerprint);
  const recLmsStatus = normalizeLmsSubmissionStatus(rec.lmsSubmissionStatus);

  if (matrixMeta) {
    if (
      recCount !== null &&
      matrixMeta.submittedCount !== null &&
      recCount !== matrixMeta.submittedCount
    ) {
      return `[Stale Conflict] Học viên đã nộp phiên bản mới trên LMS (submittedCount ${recCount} -> ${matrixMeta.submittedCount}). Vui lòng tải lại bài nộp trước khi duyệt.`;
    }
    if (recAt !== null && matrixMeta.submittedAt !== null && recAt !== matrixMeta.submittedAt) {
      return "[Stale Conflict] Thời điểm nộp bài trên LMS đã thay đổi kể từ lúc tải về. Vui lòng tải lại bài nộp trước khi duyệt.";
    }
    if (
      recFp !== null &&
      matrixMeta.attachmentsFingerprint !== null &&
      recFp !== matrixMeta.attachmentsFingerprint
    ) {
      return "[Stale Conflict] Tệp đính kèm bài nộp trên LMS đã thay đổi kể từ lúc tải về. Vui lòng tải lại bài nộp trước khi duyệt.";
    }
    if (isResubmissionStatusTransition(recLmsStatus, matrixMeta.rawLmsStatus)) {
      return "[Stale Conflict] Bài nộp trên LMS đã chuyển sang phiên bản nộp lại mới hơn kể từ lúc tải về. Vui lòng tải lại bài nộp trước khi duyệt.";
    }
  }

  return null;
}

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const bodyRes = await parseJsonPlainObjectBody(req);
    if (!bodyRes.ok) return bodyRes.response;
    const body = bodyRes.body as Record<string, any>;
    const classId = String(body.classId || "").trim().toUpperCase();
    const sessionId = String(body.sessionId || "").trim();
    const submissionId = body.submissionId ? String(body.submissionId).trim() : "";
    const approveAllInSession = Boolean(body.approveAll);

    if (!classId || !sessionId) {
      return NextResponse.json(
        { success: false, error: "Thiếu classId hoặc sessionId." },
        { status: 400 }
      );
    }

    const sessMatch = sessionId.match(/_SESS_0*(\d+)$/i);
    const parsedSessionNumber = sessMatch ? parseInt(sessMatch[1], 10) : 0;
    const lessonId = body.lessonId ? String(body.lessonId).trim() : undefined;
    const rawKind = String(body.lessonKind || "").trim().toUpperCase();
    const lessonKind: "CHECKPOINT" | "HOMEWORK" | undefined =
      rawKind === "CHECKPOINT" || rawKind === "HOMEWORK" ? rawKind : undefined;

    let isCheckpointSession =
      lessonKind === "HOMEWORK"
        ? false
        : lessonKind === "CHECKPOINT"
        ? true
        : parsedSessionNumber > 0 &&
          getCheckpointStageFromSessionNumber(classId, parsedSessionNumber) !== null;
    const otherColSubIds = new Set<string>();
    const redoLockedSubIds = new Set<string>();
    const matrixVersionBySubId = new Map<string, MatrixVersionMeta>();
    try {
      const cachedMatrix = scoreMatrixRepo.findByClass(classId)?.matrix;
      if (cachedMatrix && Array.isArray(cachedMatrix.columns)) {
        // If explicit lessonId is passed, verify it doesn't contradict lessonKind
        if (lessonId) {
          const explicitCol = cachedMatrix.columns.find(
            (c: any) =>
              String(c?.lessonId || "") === lessonId || String(c?.columnId || "") === lessonId
          );
          if (explicitCol) {
            const actualCp = isDedicatedCheckpointColumn(explicitCol);
            if (
              (lessonKind === "HOMEWORK" && actualCp) ||
              (lessonKind === "CHECKPOINT" && !actualCp)
            ) {
              return NextResponse.json(
                {
                  success: false,
                  error: `[Integrity Violation] Cột bài tập '${lessonId}' (${actualCp ? "CHECKPOINT" : "HOMEWORK"}) không khớp với lessonKind='${lessonKind}'.`,
                },
                { status: 400 }
              );
            }
          }
        }

        const colRes = resolveTargetMatrixColumn(
          cachedMatrix.columns,
          classId,
          parsedSessionNumber,
          lessonId,
          lessonKind
        );
        if (colRes.mismatchError) {
          return NextResponse.json(
            { success: false, error: `[Integrity Violation] ${colRes.mismatchError}` },
            { status: 400 }
          );
        }
        if (colRes.column) {
          // Derive Checkpoint status authoritatively from the resolved LMS matrix column
          isCheckpointSession = isDedicatedCheckpointColumn(colRes.column);
          for (const row of cachedMatrix.rows || []) {
            const targetCell = row.cells?.[colRes.column.columnId];
            if (!targetCell) continue;
            if (Array.isArray(targetCell.practiceTasks) && targetCell.practiceTasks.length > 0) {
              for (const pt of targetCell.practiceTasks) {
                if (pt?.submissionId) {
                  const sid = String(pt.submissionId).trim();
                  if (pt.status === "REDO_REQUESTED") {
                    redoLockedSubIds.add(sid);
                  }
                  matrixVersionBySubId.set(sid, {
                    submittedCount: normalizeLmsSubmittedCount(pt.submittedCount),
                    submittedAt: normalizeLmsSubmittedAt(pt.submittedAt),
                    attachmentsFingerprint: computeLmsAttachmentsFingerprint(pt.attachments),
                    rawLmsStatus: normalizeLmsSubmissionStatus(pt.rawLmsStatus),
                  });
                }
              }
            } else if (targetCell.submissionId) {
              const sid = String(targetCell.submissionId).trim();
              if (targetCell.status === "REDO_REQUESTED") {
                redoLockedSubIds.add(sid);
              }
              matrixVersionBySubId.set(sid, {
                submittedCount: normalizeLmsSubmittedCount(targetCell.submittedCount),
                submittedAt: normalizeLmsSubmittedAt(targetCell.submittedAt),
                attachmentsFingerprint: computeLmsAttachmentsFingerprint(targetCell.attachments),
                rawLmsStatus: normalizeLmsSubmissionStatus(targetCell.rawLmsStatus),
              });
            }
          }
          if (lessonId || lessonKind) {
            for (const col of cachedMatrix.columns) {
              if (col.columnId === colRes.column.columnId) continue;
              for (const row of cachedMatrix.rows || []) {
                const otherCell = row.cells?.[col.columnId];
                if (!otherCell) continue;
                if (otherCell.submissionId) otherColSubIds.add(String(otherCell.submissionId));
                if (Array.isArray(otherCell.practiceTasks)) {
                  for (const pt of otherCell.practiceTasks) {
                    if (pt?.submissionId) otherColSubIds.add(String(pt.submissionId));
                  }
                }
              }
            }
          }
        }

        // Also check owning column of explicit submissionId so a Checkpoint submission can never be approved as HOMEWORK/REDO
        if (submissionId) {
          for (const col of cachedMatrix.columns) {
            let ownsSub = false;
            for (const row of cachedMatrix.rows || []) {
              const cell = row.cells?.[col.columnId];
              if (!cell) continue;
              if (String(cell.submissionId || "") === submissionId) {
                ownsSub = true;
                break;
              }
              if (
                Array.isArray(cell.practiceTasks) &&
                cell.practiceTasks.some((pt: any) => String(pt?.submissionId || "") === submissionId)
              ) {
                ownsSub = true;
                break;
              }
            }
            if (ownsSub) {
              const ownerIsCp = isDedicatedCheckpointColumn(col);
              if (lessonKind === "HOMEWORK" && ownerIsCp) {
                return NextResponse.json(
                  {
                    success: false,
                    error: `[Integrity Violation] Bài nộp '${submissionId}' thuộc cột Checkpoint ('${col.title}'), không thể duyệt dưới chế độ BTVN (HOMEWORK).`,
                  },
                  { status: 400 }
                );
              }
              if (ownerIsCp) isCheckpointSession = true;
              break;
            }
          }
        }
      }
    } catch {}

    // Mode 1: Approve all eligible WAITING_APPROVAL submissions in the session (atomic SQLite transaction)
    if (approveAllInSession && !submissionId) {
      const batchTxResult = getDb()
        .transaction(() => {
          const records = homeworkSubmissionRepo
            .findBySession(classId, sessionId)
            .filter((r) => !otherColSubIds.has(r.submissionId));
          const approvedIds: string[] = [];
          const skippedIds: Array<{ submissionId: string; reason: string }> = [];
          const draftVersions: Record<string, number> = {};
          const contentHashes: Record<string, string> = {};
          const submissionVersionTokens: Record<string, string> = {};
          const reviewedList = Array.isArray(body.reviewedSubmissions)
            ? body.reviewedSubmissions
            : null;

          for (const rec of records) {
            const dbStudent = studentRepo.findOne(rec.studentId, classId);
            if (dbStudent && dbStudent.isActive === 0) {
              skippedIds.push({
                submissionId: rec.submissionId,
                reason: `Học viên '${dbStudent.fullName || rec.studentId}' không còn ở trạng thái hoạt động (isActive=0), không thể duyệt.`,
              });
              continue;
            }
            if (
              rec.parseStatus === "PARSE_ERROR" ||
              rec.parseStatus !== "PARSED" ||
              !String(rec.fileHash || "").trim()
            ) {
              skippedIds.push({
                submissionId: rec.submissionId,
                reason:
                  "Bài nộp chưa tải/chưa phân tích thành công hoặc đang ở trạng thái PARSE_ERROR, không thể duyệt.",
              });
              continue;
            }
            const recMatrixMeta = matrixVersionBySubId.get(rec.submissionId);
            const currentDraftVersion = Number((rec as any)._draftVersion ?? rec.draftVersion ?? 1);
            const rev = reviewedList
              ? reviewedList.find(
                  (x: any) => String(x?.submissionId || "").trim() === rec.submissionId
                )
              : null;
            if (
              rec.status === "PENDING_VERIFICATION" &&
              verifyHomeworkContentIntegrity(rec) &&
              !checkApprovalLmsVersionConflict(rec, null, recMatrixMeta)
            ) {
              skippedIds.push({
                submissionId: rec.submissionId,
                reason:
                  "[Pending Verification] Bài nộp đã gửi điểm lên LMS và đang chờ xác thực chỉ-đọc (PENDING_VERIFICATION) — giữ nguyên để tránh gửi trùng lệnh chấm điểm.",
              });
              continue;
            }
            if (
              isReconciliationLockedError(rec.errorMessage) &&
              !checkApprovalLmsVersionConflict(rec, null, recMatrixMeta)
            ) {
              skippedIds.push({
                submissionId: rec.submissionId,
                reason:
                  "[Reconciliation Required] Bài nộp đã gửi lên LMS và đang khóa chờ đối soát chỉ-đọc/thủ công — không tự động duyệt lại để tránh gửi trùng.",
              });
              continue;
            }
            if (
              (rec.status === "APPROVED" || rec.status === "VERIFIED") &&
              verifyHomeworkContentIntegrity(rec) &&
              !checkApprovalLmsVersionConflict(rec, null, recMatrixMeta)
            ) {
              const revExpectedVerOnApproved = parseExpectedDraftVersion(rev);
              if (
                revExpectedVerOnApproved !== undefined &&
                revExpectedVerOnApproved !== currentDraftVersion
              ) {
                skippedIds.push({
                  submissionId: rec.submissionId,
                  reason: `[Stale Conflict] Phiên bản bản nháp bài nộp (draftVersion) đã thay đổi ở tab hoặc phiên khác (expected=${revExpectedVerOnApproved}, current=${currentDraftVersion}). Vui lòng tải lại trước khi duyệt.`,
                });
                continue;
              }
              approvedIds.push(rec.submissionId);
              draftVersions[rec.submissionId] = currentDraftVersion;
              contentHashes[rec.submissionId] = String(rec.contentHash || "").trim();
              submissionVersionTokens[rec.submissionId] = computeSubmissionVersionToken(rec);
              continue;
            }

            const recGradedFileHash = (rec as any)._gradedFileHash ?? rec.fileHash ?? "";
            if (recGradedFileHash !== (rec.fileHash ?? "")) {
              skippedIds.push({
                submissionId: rec.submissionId,
                reason:
                  "[Stale Conflict] File bài nộp đã thay đổi sang phiên bản mới nhưng chưa được chấm/xem lại.",
              });
              continue;
            }

            let recCriteria: any[] = [];
            try {
              const parsed = JSON.parse(rec.criteriaGradesJson || "[]");
              recCriteria = Array.isArray(parsed) ? parsed : [];
            } catch {
              recCriteria = [];
            }

            const isManualParsedRec =
              (recCriteria.length === 0 || isManualTeacherCriteriaArray(recCriteria)) &&
              typeof rec.teacherOverrideScore === "number" &&
              Number.isFinite(rec.teacherOverrideScore);

            let lockedRubric: ReturnType<typeof buildLockedRubric> | null = null;
            let auditRes: ReturnType<typeof auditCriterionGrades> | null = null;
            if (!isManualParsedRec) {
              lockedRubric = buildLockedRubric(recCriteria, body.rubric);
              auditRes = auditCriterionGrades(recCriteria, lockedRubric);
              if (!auditRes.valid) {
                skippedIds.push({
                  submissionId: rec.submissionId,
                  reason: auditRes.errors.join(" | "),
                });
                continue;
              }
            }

            if (!rev) {
              skippedIds.push({
                submissionId: rec.submissionId,
                reason:
                  "[Stale Conflict] Thiếu thông tin phiên bản bài nộp đã xem trên giao diện (reviewedSubmissions).",
              });
              continue;
            }
            const revExpectedDraftVersion = parseExpectedDraftVersion(rev);
            if (
              revExpectedDraftVersion !== undefined &&
              revExpectedDraftVersion !== currentDraftVersion
            ) {
              skippedIds.push({
                submissionId: rec.submissionId,
                reason: `[Stale Conflict] Phiên bản bản nháp bài nộp (draftVersion) đã thay đổi ở tab hoặc phiên khác (expected=${revExpectedDraftVersion}, current=${currentDraftVersion}). Vui lòng tải lại trước khi duyệt.`,
              });
              continue;
            }
            if (
              typeof rev.fileHash !== "string" ||
              !rev.fileHash.trim() ||
              rev.fileHash.trim() !== String(rec.fileHash || "").trim()
            ) {
              skippedIds.push({
                submissionId: rec.submissionId,
                reason:
                  "[Stale Conflict] Phiên bản file bài nộp (fileHash) đã thay đổi so với bản hiển thị trên giao diện.",
              });
              continue;
            }
            const versionConflict = checkApprovalLmsVersionConflict(rec, rev, recMatrixMeta);
            if (versionConflict) {
              skippedIds.push({
                submissionId: rec.submissionId,
                reason: versionConflict,
              });
              continue;
            }

            if (
              typeof rev.feedbackHtml !== "string" ||
              sanitizeFeedbackHtml(rev.feedbackHtml) !==
                sanitizeFeedbackHtml(rec.feedbackHtml || "")
            ) {
              skippedIds.push({
                submissionId: rec.submissionId,
                reason:
                  "[Stale Conflict] Nội dung nhận xét (feedbackHtml) thiếu hoặc đã thay đổi so với bản hiển thị trên giao diện.",
              });
              continue;
            }
            if (
              typeof rev.decision !== "string" ||
              (rev.decision !== "GRADE" && rev.decision !== "REDO") ||
              rev.decision !== (rec.decision || "GRADE")
            ) {
              skippedIds.push({
                submissionId: rec.submissionId,
                reason:
                  "[Stale Conflict] Quyết định chấm (GRADE/REDO) thiếu hoặc đã thay đổi so với bản hiển thị trên giao diện.",
              });
              continue;
            }
            if (
              !Object.prototype.hasOwnProperty.call(rev, "teacherOverrideScore") ||
              (rev.teacherOverrideScore !== null &&
                (typeof rev.teacherOverrideScore !== "number" ||
                  !Number.isFinite(rev.teacherOverrideScore))) ||
              (rev.teacherOverrideScore ?? null) !== (rec.teacherOverrideScore ?? null)
            ) {
              skippedIds.push({
                submissionId: rec.submissionId,
                reason:
                  "[Stale Conflict] Điểm chỉnh sửa (teacherOverrideScore) thiếu hoặc đã thay đổi so với bản hiển thị trên giao diện.",
              });
              continue;
            }

            if (isManualParsedRec) {
              const revCritMatchesManual =
                rev.criteriaGrades === undefined ||
                (Array.isArray(rev.criteriaGrades) &&
                  (rev.criteriaGrades.length === 0 ||
                    (isManualTeacherCriteriaArray(rev.criteriaGrades) &&
                      isManualTeacherCriteriaArray(recCriteria))));
              if (!revCritMatchesManual) {
                skippedIds.push({
                  submissionId: rec.submissionId,
                  reason:
                    "[Stale Conflict] Điểm tiêu chí (criteriaGrades) đã thay đổi so với bản hiển thị trên giao diện.",
                });
                continue;
              }
            } else {
              if (!Array.isArray(rev.criteriaGrades)) {
                skippedIds.push({
                  submissionId: rec.submissionId,
                  reason:
                    "[Stale Conflict] Thiếu danh sách điểm tiêu chí (criteriaGrades) đã xem trên giao diện.",
                });
                continue;
              }
              const revAudit = auditCriterionGrades(rev.criteriaGrades, lockedRubric!);
              if (
                !revAudit.valid ||
                JSON.stringify(revAudit.auditedCriteria) !==
                  JSON.stringify(auditRes!.auditedCriteria)
              ) {
                skippedIds.push({
                  submissionId: rec.submissionId,
                  reason:
                    "[Stale Conflict] Điểm tiêu chí (criteriaGrades) đã thay đổi so với bản hiển thị trên giao diện.",
                });
                continue;
              }
            }

            const cleanFeedback = sanitizeFeedbackHtml(rec.feedbackHtml || "");
            if (!cleanFeedback || !stripHtmlToPlainText(cleanFeedback)) {
              skippedIds.push({
                submissionId: rec.submissionId,
                reason: "Thiếu nội dung nhận xét (feedbackHtml trống).",
              });
              continue;
            }

            const effectiveScore = isManualParsedRec
              ? (rec.teacherOverrideScore as number)
              : typeof rec.teacherOverrideScore === "number" &&
                Number.isFinite(rec.teacherOverrideScore)
              ? rec.teacherOverrideScore
              : auditRes!.calculatedScore;

            if (!Number.isFinite(effectiveScore) || effectiveScore < 0 || effectiveScore > 100) {
              skippedIds.push({
                submissionId: rec.submissionId,
                reason: `Điểm số không hợp lệ (${effectiveScore}).`,
              });
              continue;
            }
            if (isCheckpointSession && (rec.decision || "GRADE") === "REDO") {
              skippedIds.push({
                submissionId: rec.submissionId,
                reason:
                  "Bài kiểm tra Checkpoint trên MindX LMS không hỗ trợ chọn Yêu cầu làm lại (REDO).",
              });
              continue;
            }
            if (
              redoLockedSubIds.has(rec.submissionId) &&
              (rec.decision || "GRADE") === "GRADE"
            ) {
              skippedIds.push({
                submissionId: rec.submissionId,
                reason:
                  "Bài đang ở trạng thái Yêu cầu làm lại (REDO) trên LMS và học viên chưa nộp lại — LMS khóa chức năng Chấm điểm cho đến khi học viên nộp bài mới.",
              });
              continue;
            }
            if ((rec.decision || "GRADE") === "GRADE" && !Number.isInteger(effectiveScore)) {
              skippedIds.push({
                submissionId: rec.submissionId,
                reason: `Điểm chấm trên MindX LMS bắt buộc là số nguyên 0..100 (hiện tại: ${effectiveScore}).`,
              });
              continue;
            }

            const finalCriteriaJson = isManualParsedRec
              ? JSON.stringify(buildManualTeacherCriteria(rec, effectiveScore))
              : JSON.stringify(auditRes!.auditedCriteria);
            const finalCalculatedScore = isManualParsedRec
              ? effectiveScore
              : auditRes!.calculatedScore;
            const finalTeacherOverrideScore = isManualParsedRec
              ? effectiveScore
              : rec.teacherOverrideScore ?? null;

            const updated: HomeworkSubmissionRecord = {
              ...rec,
              criteriaGradesJson: finalCriteriaJson,
              calculatedScore: finalCalculatedScore,
              teacherOverrideScore: finalTeacherOverrideScore,
              feedbackHtml: cleanFeedback,
              lmsSubmittedCount: normalizeLmsSubmittedCount(rec.lmsSubmittedCount),
              lmsSubmittedAt: normalizeLmsSubmittedAt(rec.lmsSubmittedAt),
              lmsAttachmentsFingerprint: normalizeLmsAttachmentsFingerprint(rec.lmsAttachmentsFingerprint),
              lmsSubmissionStatus: normalizeLmsSubmissionStatus(rec.lmsSubmissionStatus),
              status: "APPROVED",
              verifiedAt: null,
              errorMessage: null,
            };
            updated.contentHash = computeHomeworkContentHash(updated);
            homeworkSubmissionRepo.upsert(updated);
            const savedApproved = homeworkSubmissionRepo.findBySubmissionId(rec.submissionId);
            approvedIds.push(rec.submissionId);
            draftVersions[rec.submissionId] = Number(
              (savedApproved as any)?._draftVersion ?? savedApproved?.draftVersion ?? currentDraftVersion + 1
            );
            contentHashes[rec.submissionId] = String(
              savedApproved?.contentHash || updated.contentHash || ""
            ).trim();
            submissionVersionTokens[rec.submissionId] = computeSubmissionVersionToken(
              savedApproved || updated
            );
          }

          return {
            approvedCount: approvedIds.length,
            approvedIds,
            skippedIds,
            draftVersions,
            contentHashes,
            submissionVersionTokens,
          };
        })
        .immediate();

      return NextResponse.json({
        success: true,
        data: batchTxResult,
      });
    }

    // Mode 2: Approve a single submission (atomic SQLite transaction)
    if (approveAllInSession) {
      return NextResponse.json(
        {
          success: false,
          error: "Không thể kết hợp approveAll: true với duyệt đơn lẻ submissionId.",
        },
        { status: 400 }
      );
    }

    if (!submissionId) {
      return NextResponse.json(
        { success: false, error: "Thiếu submissionId cần duyệt." },
        { status: 400 }
      );
    }

    const singleTxResult = getDb()
      .transaction(() => {
        const existing = homeworkSubmissionRepo.findBySubmissionId(submissionId);
        if (!existing) {
          return {
            httpStatus: 404,
            payload: {
              success: false,
              error: `Không tìm thấy bài nộp submissionId '${submissionId}' trong cơ sở dữ liệu.`,
            },
          };
        }

        if (existing.classId !== classId || existing.sessionId !== sessionId) {
          return {
            httpStatus: 400,
            payload: {
              success: false,
              error: `[Integrity Violation] submissionId '${submissionId}' không thuộc (${classId}, ${sessionId}).`,
            },
          };
        }

        if (otherColSubIds.has(submissionId)) {
          return {
            httpStatus: 400,
            payload: {
              success: false,
              error: `[Integrity Violation] submissionId '${submissionId}' thuộc cột bài tập khác trên bảng điểm LMS, không khớp cột đang chọn.`,
            },
          };
        }

        if (
          body.studentId &&
          String(body.studentId).trim() !== existing.studentId
        ) {
          return {
            httpStatus: 400,
            payload: {
              success: false,
              error: `[Integrity Violation] submissionId '${submissionId}' thuộc học viên '${existing.studentId}', không phải '${body.studentId}'.`,
            },
          };
        }

        const dbStudentSingle = studentRepo.findOne(existing.studentId, classId);
        if (dbStudentSingle && dbStudentSingle.isActive === 0) {
          return {
            httpStatus: 400,
            payload: {
              success: false,
              error: `Học viên '${dbStudentSingle.fullName || existing.studentId}' không còn ở trạng thái hoạt động (isActive=0), không thể duyệt.`,
            },
          };
        }

        if (
          existing.status === "PENDING_VERIFICATION" &&
          verifyHomeworkContentIntegrity(existing)
        ) {
          const pendingVersionConflict = checkApprovalLmsVersionConflict(
            existing,
            body,
            matrixVersionBySubId.get(existing.submissionId)
          );
          if (pendingVersionConflict) {
            return {
              httpStatus: 409,
              payload: { success: false, error: pendingVersionConflict },
            };
          }
          return {
            httpStatus: 409,
            payload: {
              success: false,
              error:
                "[Pending Verification] Bài nộp đã gửi điểm lên LMS và đang chờ xác thực chỉ-đọc (PENDING_VERIFICATION). Không thể duyệt lại bản chưa chỉnh sửa để tránh gửi trùng lệnh chấm điểm — hãy chạy đối chiếu chỉ-đọc hoặc sửa bản nháp trước nếu cần cập nhật.",
            },
          };
        }

        if (
          isReconciliationLockedError(existing.errorMessage) &&
          !checkApprovalLmsVersionConflict(
            existing,
            body,
            matrixVersionBySubId.get(existing.submissionId)
          )
        ) {
          return {
            httpStatus: 409,
            payload: {
              success: false,
              error:
                "[Reconciliation Required] Bài nộp đã gửi lên LMS và đang khóa chờ đối soát chỉ-đọc/thủ công — không thể duyệt lại để tránh gửi trùng lệnh lên LMS.",
            },
          };
        }

        if (existing.parseStatus === "PARSE_ERROR") {
          if (body.manualTeacherGradeOnParseError !== true) {
            return {
              httpStatus: 400,
              payload: {
                success: false,
                error:
                  "Bài nộp đang bị lỗi đọc file (PARSE_ERROR). Cấm tự động duyệt chấm điểm 0 hoặc yêu cầu làm lại khi chưa đọc được file.",
              },
            };
          }

          const reqStudentId =
            typeof body.studentId === "string" ? body.studentId.trim() : "";
          if (!reqStudentId || reqStudentId !== existing.studentId) {
            return {
              httpStatus: 400,
              payload: {
                success: false,
                error:
                  "Thiếu hoặc sai studentId khi duyệt chấm tay cho bài nộp lỗi đọc (PARSE_ERROR).",
              },
            };
          }

          if (body.decision !== "GRADE") {
            return {
              httpStatus: 400,
              payload: {
                success: false,
                error:
                  "Chấm tay bài nộp PARSE_ERROR bắt buộc chọn decision === 'GRADE' (không hỗ trợ REDO).",
              },
            };
          }

          let effectiveMaxScore = 100;
          if (!isCheckpointSession) {
            try {
              const cachedMatrix = scoreMatrixRepo.findByClass(classId)?.matrix;
              if (cachedMatrix?.columns && parsedSessionNumber > 0) {
                const colRes = resolveTargetMatrixColumn(
                  cachedMatrix.columns,
                  classId,
                  parsedSessionNumber
                );
                if (colRes.column && Array.isArray(cachedMatrix.rows)) {
                  for (const row of cachedMatrix.rows) {
                    const cell = row?.cells?.[colRes.column.columnId];
                    if (
                      cell &&
                      typeof cell.maxScore === "number" &&
                      Number.isFinite(cell.maxScore) &&
                      cell.maxScore > 0 &&
                      cell.maxScore <= 100
                    ) {
                      effectiveMaxScore = Math.round(cell.maxScore);
                      break;
                    }
                  }
                }
              }
            } catch {}
            if (
              typeof body.rubric?.maxTotalScore === "number" &&
              Number.isFinite(body.rubric.maxTotalScore) &&
              body.rubric.maxTotalScore > 0 &&
              body.rubric.maxTotalScore <= 100
            ) {
              effectiveMaxScore = Math.round(body.rubric.maxTotalScore);
            }
          }

          const manualScore = body.teacherOverrideScore;
          if (
            typeof manualScore !== "number" ||
            !Number.isFinite(manualScore) ||
            !Number.isInteger(manualScore) ||
            manualScore < 0 ||
            manualScore > effectiveMaxScore
          ) {
            return {
              httpStatus: 400,
              payload: {
                success: false,
                error: `Điểm chấm tay bài PARSE_ERROR phải là số nguyên từ 0 đến ${effectiveMaxScore}.`,
              },
            };
          }

          if (typeof body.feedbackHtml !== "string") {
            return {
              httpStatus: 400,
              payload: {
                success: false,
                error:
                  "Thiếu nội dung nhận xét (feedbackHtml) khi duyệt chấm tay bài PARSE_ERROR.",
              },
            };
          }
          const cleanManualFeedback = sanitizeFeedbackHtml(body.feedbackHtml);
          const plainManualFeedback = stripHtmlToPlainText(cleanManualFeedback);
          if (plainManualFeedback.length < 10) {
            return {
              httpStatus: 400,
              payload: {
                success: false,
                error:
                  "Nhận xét chấm tay cho bài PARSE_ERROR bắt buộc có tối thiểu 10 ký tự văn bản thực tế.",
              },
            };
          }

          const manualVersionConflict = checkApprovalLmsVersionConflict(
            existing,
            body,
            matrixVersionBySubId.get(existing.submissionId)
          );
          if (manualVersionConflict) {
            return {
              httpStatus: 409,
              payload: { success: false, error: manualVersionConflict },
            };
          }

          const expectedManualDraftVer = parseExpectedDraftVersion(body);
          const currentManualDraftVer = Number(
            (existing as any)._draftVersion ?? existing.draftVersion ?? 1
          );
          if (
            expectedManualDraftVer !== undefined &&
            expectedManualDraftVer !== currentManualDraftVer
          ) {
            return {
              httpStatus: 409,
              payload: {
                success: false,
                conflict: true,
                currentDraftVersion: currentManualDraftVer,
                error: `[Stale Conflict] Bản nháp bài nộp đã được cập nhật ở tab hoặc phiên khác (expected=${expectedManualDraftVer}, current=${currentManualDraftVer}). Vui lòng tải lại trước khi duyệt.`,
              },
            };
          }

          const auditReason =
            typeof body.manualReason === "string" && body.manualReason.trim()
              ? body.manualReason.trim().slice(0, 300)
              : `Giáo viên kiểm tra file gốc và chấm tay bài lỗi đọc tự động (${
                  existing.parseErrorReason || "PARSE_ERROR"
                }).`;

          const manualCriteria = [
            {
              criterionId: "MANUAL_PARSE_ERROR_GRADE",
              criterionName: "Chấm tay bởi giáo viên (tệp lỗi đọc tự động)",
              title: "Chấm tay bởi giáo viên (tệp lỗi đọc tự động)",
              maxPoints: effectiveMaxScore,
              earnedPoints: manualScore,
              evidenceSnippet:
                existing.originalFileName ||
                existing.localFilePath ||
                existing.submissionId,
              deductionReason: auditReason,
              reason: auditReason,
              manualTeacherGradeOnParseError: true,
              approvedAt: new Date().toISOString(),
            },
          ];

          const manualRecord: HomeworkSubmissionRecord = {
            ...existing,
            criteriaGradesJson: JSON.stringify(manualCriteria),
            calculatedScore: manualScore,
            teacherOverrideScore: manualScore,
            decision: "GRADE",
            feedbackHtml: cleanManualFeedback,
            lmsSubmittedCount: normalizeLmsSubmittedCount(existing.lmsSubmittedCount),
            lmsSubmittedAt: normalizeLmsSubmittedAt(existing.lmsSubmittedAt),
            lmsAttachmentsFingerprint: normalizeLmsAttachmentsFingerprint(existing.lmsAttachmentsFingerprint),
            lmsSubmissionStatus: normalizeLmsSubmissionStatus(existing.lmsSubmissionStatus),
            status: "APPROVED",
            verifiedAt: null,
            errorMessage: null,
          };
          manualRecord.contentHash = computeHomeworkContentHash(manualRecord);

          homeworkSubmissionRepo.upsert({
            ...manualRecord,
            _freshlyReviewed: true,
          } as any);
          const savedManual = homeworkSubmissionRepo.findBySubmissionId(submissionId);
          const manualDraftVer = savedManual
            ? Number((savedManual as any)._draftVersion ?? savedManual.draftVersion ?? 1)
            : 1;
          const manualVerToken = savedManual ? computeSubmissionVersionToken(savedManual) : "";
          const manualContentHash = String(
            savedManual?.contentHash || manualRecord.contentHash || ""
          ).trim();

          return {
            httpStatus: 200,
            payload: {
              success: true,
              data: savedManual
                ? {
                    ...savedManual,
                    draftVersion: manualDraftVer,
                    draftSeq: Number((savedManual as any)._draftSeq ?? 0),
                    submissionVersionToken: manualVerToken,
                    contentHashes: { [savedManual.submissionId]: manualContentHash },
                    draftVersions: { [savedManual.submissionId]: manualDraftVer },
                    submissionVersionTokens: { [savedManual.submissionId]: manualVerToken },
                  }
                : savedManual,
            },
          };
        }

        if (existing.parseStatus !== "PARSED" || !String(existing.fileHash || "").trim()) {
          return {
            httpStatus: 400,
            payload: {
              success: false,
              error:
                "Bài nộp chưa được tải hoặc chưa có bằng chứng đọc file hợp lệ (thiếu fileHash / parseStatus !== PARSED), không thể duyệt.",
            },
          };
        }

        const expectedSingleDraftVer = parseExpectedDraftVersion(body);
        const currentSingleDraftVer = Number(
          (existing as any)._draftVersion ?? existing.draftVersion ?? 1
        );
        if (
          expectedSingleDraftVer !== undefined &&
          expectedSingleDraftVer !== currentSingleDraftVer
        ) {
          return {
            httpStatus: 409,
            payload: {
              success: false,
              conflict: true,
              currentDraftVersion: currentSingleDraftVer,
              error: `[Stale Conflict] Bản nháp bài nộp đã được cập nhật ở tab hoặc phiên khác (expected=${expectedSingleDraftVer}, current=${currentSingleDraftVer}). Vui lòng tải lại trước khi duyệt.`,
            },
          };
        }

        let existingCriteria: any[] = [];
        try {
          const parsed = JSON.parse(existing.criteriaGradesJson || "[]");
          existingCriteria = Array.isArray(parsed) ? parsed : [];
        } catch {
          existingCriteria = [];
        }

        const isManualParsedGrade =
          (existingCriteria.length === 0 || isManualTeacherCriteriaArray(existingCriteria)) &&
          (body.criteriaGrades === undefined ||
            (Array.isArray(body.criteriaGrades) &&
              (body.criteriaGrades.length === 0 ||
                isManualTeacherCriteriaArray(body.criteriaGrades)))) &&
          typeof existing.teacherOverrideScore === "number" &&
          Number.isFinite(existing.teacherOverrideScore);

        let lockedRubric: ReturnType<typeof buildLockedRubric> | null = null;
        let auditResult: ReturnType<typeof auditCriterionGrades> | null = null;

        if (!isManualParsedGrade) {
          lockedRubric = buildLockedRubric(existingCriteria, body.rubric);
          const candidateCriteria = Array.isArray(body.criteriaGrades)
            ? body.criteriaGrades
            : existingCriteria;

          auditResult = auditCriterionGrades(candidateCriteria, lockedRubric);
          if (!auditResult.valid) {
            return {
              httpStatus: 400,
              payload: {
                success: false,
                error: auditResult.errors.join(" | "),
              },
            };
          }
        }

        // Stale approval & version check: reject if request payload diverges from latest saved draft in SQLite
        const existingGradedFileHash =
          (existing as any)._gradedFileHash ?? existing.fileHash ?? "";
        if (existingGradedFileHash !== (existing.fileHash ?? "")) {
          return {
            httpStatus: 409,
            payload: {
              success: false,
              error:
                "[Stale Conflict] File bài nộp đã thay đổi sang phiên bản mới nhưng chưa được chấm hoặc giáo viên chưa xem lại.",
            },
          };
        }

        if (typeof body.fileHash !== "string" || !body.fileHash.trim()) {
          return {
            httpStatus: 409,
            payload: {
              success: false,
              error:
                "[Stale Conflict] Thiếu mã phiên bản file (fileHash) đã xem trong yêu cầu duyệt.",
            },
          };
        }

        if (
          typeof body.fileHash === "string" &&
          body.fileHash.trim() !== String(existing.fileHash || "").trim()
        ) {
          return {
            httpStatus: 409,
            payload: {
              success: false,
              error:
                "[Stale Conflict] Phiên bản file bài nộp (fileHash) trong yêu cầu duyệt đã cũ so với file hiện tại trong DB. Vui lòng kiểm tra lại bài nộp trước khi duyệt.",
            },
          };
        }

        const singleVersionConflict = checkApprovalLmsVersionConflict(
          existing,
          body,
          matrixVersionBySubId.get(existing.submissionId)
        );
        if (singleVersionConflict) {
          return {
            httpStatus: 409,
            payload: { success: false, error: singleVersionConflict },
          };
        }

        const existingCleanFeedback = sanitizeFeedbackHtml(existing.feedbackHtml || "");
        if (
          typeof body.feedbackHtml !== "string" ||
          sanitizeFeedbackHtml(body.feedbackHtml) !== existingCleanFeedback
        ) {
          return {
            httpStatus: 409,
            payload: {
              success: false,
              error:
                "[Stale Conflict] Nội dung nhận xét trong yêu cầu duyệt thiếu hoặc đã cũ so với bản mới nhất trong DB. Vui lòng kiểm tra lại trước khi duyệt.",
            },
          };
        }

        if (!isManualParsedGrade) {
          if (!Array.isArray(body.criteriaGrades)) {
            return {
              httpStatus: 409,
              payload: {
                success: false,
                error:
                  "[Stale Conflict] Thiếu danh sách điểm tiêu chí (criteriaGrades) đã xem trong yêu cầu duyệt.",
              },
            };
          }
          const existingAudit = auditCriterionGrades(existingCriteria, lockedRubric!);
          if (
            existingAudit.valid &&
            JSON.stringify(auditResult!.auditedCriteria) !==
              JSON.stringify(existingAudit.auditedCriteria)
          ) {
            return {
              httpStatus: 409,
              payload: {
                success: false,
                error:
                  "[Stale Conflict] Điểm tiêu chí trong yêu cầu duyệt đã cũ so với bản mới nhất trong DB. Vui lòng kiểm tra lại trước khi duyệt.",
              },
            };
          }
        }

        if (
          !Object.prototype.hasOwnProperty.call(body, "teacherOverrideScore") ||
          (body.teacherOverrideScore !== null &&
            (typeof body.teacherOverrideScore !== "number" ||
              !Number.isFinite(body.teacherOverrideScore))) ||
          (body.teacherOverrideScore ?? null) !== (existing.teacherOverrideScore ?? null)
        ) {
          return {
            httpStatus: 409,
            payload: {
              success: false,
              error:
                "[Stale Conflict] Điểm chỉnh sửa trong yêu cầu duyệt thiếu hoặc không khớp với bản mới nhất trong DB.",
            },
          };
        }

        if (
          typeof body.decision !== "string" ||
          (body.decision !== "GRADE" && body.decision !== "REDO") ||
          body.decision !== (existing.decision || "GRADE")
        ) {
          return {
            httpStatus: 409,
            payload: {
              success: false,
              error:
                "[Stale Conflict] Quyết định chấm (GRADE/REDO) trong yêu cầu duyệt thiếu hoặc không khớp với bản mới nhất trong DB.",
            },
          };
        }

        const teacherOverrideScore = existing.teacherOverrideScore ?? null;
        const calculatedScore = isManualParsedGrade
          ? (existing.teacherOverrideScore as number)
          : calculateTotalScoreFromCriteria(auditResult!.auditedCriteria);

        const effectiveScore =
          typeof teacherOverrideScore === "number" && Number.isFinite(teacherOverrideScore)
            ? teacherOverrideScore
            : calculatedScore;

        if (!Number.isFinite(effectiveScore) || effectiveScore < 0 || effectiveScore > 100) {
          return {
            httpStatus: 400,
            payload: {
              success: false,
              error: `Tổng điểm duyệt (${effectiveScore}) phải nằm trong [0, 100].`,
            },
          };
        }

        const decision: "GRADE" | "REDO" =
          existing.decision === "REDO" ? "REDO" : "GRADE";
        if (isCheckpointSession && decision === "REDO") {
          return {
            httpStatus: 400,
            payload: {
              success: false,
              error:
                "Bài kiểm tra Checkpoint trên MindX LMS khóa nút Yêu cầu làm lại (REDO). Vui lòng chọn Chấm điểm (GRADE).",
            },
          };
        }
        if (decision === "GRADE" && !Number.isInteger(effectiveScore)) {
          return {
            httpStatus: 400,
            payload: {
              success: false,
              error: `Điểm chấm trên MindX LMS bắt buộc là số nguyên từ 0 đến 100 (hiện tại: ${effectiveScore}).`,
            },
          };
        }
        const feedbackHtml = existingCleanFeedback;

        if (!feedbackHtml || !stripHtmlToPlainText(feedbackHtml)) {
          return {
            httpStatus: 400,
            payload: {
              success: false,
              error: "Không thể duyệt bài chấm khi nội dung Nhận xét (feedbackHtml) đang trống.",
            },
          };
        }

        const criteriaGradesJson = isManualParsedGrade
          ? JSON.stringify(buildManualTeacherCriteria(existing, effectiveScore))
          : JSON.stringify(auditResult!.auditedCriteria);
        const finalTeacherOverrideScore = isManualParsedGrade
          ? effectiveScore
          : teacherOverrideScore;

        const recordToApprove: HomeworkSubmissionRecord = {
          ...existing,
          criteriaGradesJson,
          calculatedScore,
          teacherOverrideScore: finalTeacherOverrideScore,
          decision,
          feedbackHtml,
          lmsSubmittedCount: normalizeLmsSubmittedCount(existing.lmsSubmittedCount),
          lmsSubmittedAt: normalizeLmsSubmittedAt(existing.lmsSubmittedAt),
          lmsAttachmentsFingerprint: normalizeLmsAttachmentsFingerprint(existing.lmsAttachmentsFingerprint),
          lmsSubmissionStatus: normalizeLmsSubmissionStatus(existing.lmsSubmissionStatus),
          status: "APPROVED",
          verifiedAt: null,
          errorMessage: null,
        };
        recordToApprove.contentHash = computeHomeworkContentHash(recordToApprove);

        homeworkSubmissionRepo.upsert(recordToApprove);
        const saved = homeworkSubmissionRepo.findBySubmissionId(submissionId);
        const savedDraftVer = saved
          ? Number((saved as any)._draftVersion ?? saved.draftVersion ?? 1)
          : 1;
        const savedVerToken = saved ? computeSubmissionVersionToken(saved) : "";
        const savedContentHash = String(
          saved?.contentHash || recordToApprove.contentHash || ""
        ).trim();

        return {
          httpStatus: 200,
          payload: {
            success: true,
            data: saved
              ? {
                  ...saved,
                  draftVersion: savedDraftVer,
                  draftSeq: Number((saved as any)._draftSeq ?? 0),
                  submissionVersionToken: savedVerToken,
                  contentHashes: { [saved.submissionId]: savedContentHash },
                  draftVersions: { [saved.submissionId]: savedDraftVer },
                  submissionVersionTokens: { [saved.submissionId]: savedVerToken },
                }
              : saved,
          },
        };
      })
      .immediate();

    return NextResponse.json(singleTxResult.payload, { status: singleTxResult.httpStatus });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err) },
      { status: 500 }
    );
  }
}
