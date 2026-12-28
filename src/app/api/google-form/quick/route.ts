import { NextResponse } from "next/server";
import {
  googleFormRepo,
  toGoogleFormBatchDto,
  toGoogleFormMappingDto,
  toGoogleFormProfileDto,
  toGoogleFormSubmissionDto,
} from "@/lib/db/sqlite";
import { checkOutboundDispatchGuard } from "@/lib/db/sqlite-backup";
import {
  recoverOrphanedGoogleFormSubmittingRowsIfIdle,
  simulateGoogleFormBatch,
  submitGoogleFormBatch,
} from "@/lib/google-form/form-submitter";
import { hashRequestIdempotencyKey } from "@/lib/google-form/idempotency";
import {
  detectGoogleFormRosterConflicts,
  fetchLmsActiveStudentsForGoogleForm,
  normalizeGoogleFormClassCodes,
} from "@/lib/google-form/lms-roster-fetcher";
import { currentFormWeek, quickFormRevision, ZALO_SURVEY_KEY } from "@/lib/google-form/quick-form";
import { MAX_GOOGLE_FORM_STUDENTS_PER_BATCH } from "@/lib/google-form/types";
import { getQueueStopEpoch, isQueueEmergencyStopped } from "@/lib/queue/task-queue";
import { parseJsonPlainObjectBody, validateLocalRequest } from "@/lib/security/local-guard";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

function fail(status: number, error: string) {
  return NextResponse.json({ success: false, error }, { status, headers });
}

function matchingSurvey(revision: unknown) {
  const row = googleFormRepo.getActiveProfile();
  if (!row || !row.isActive || row.profileKey !== ZALO_SURVEY_KEY || !row.formId) return null;
  const profile = toGoogleFormProfileDto(row);
  const mappings = googleFormRepo.listMappings(row.id, row.configVersion).map(toGoogleFormMappingDto);
  if (mappings.length === 0 || quickFormRevision(profile, mappings) !== revision) return null;
  return profile;
}

export async function POST(req: Request) {
  const localErr = validateLocalRequest(req);
  if (localErr) {
    localErr.headers.set("Cache-Control", "no-store");
    return localErr;
  }
  const parsed = await parseJsonPlainObjectBody(req);
  if (!parsed.ok) {
    parsed.response.headers.set("Cache-Control", "no-store");
    return parsed.response;
  }
  const body = parsed.body;
  const codes = normalizeGoogleFormClassCodes(body.classCodes);
  if (!codes.ok) return fail(400, codes.error);
  if (body.confirmApproval !== true || typeof body.requestIdempotencyKey !== "string" ||
      !/^[a-zA-Z0-9_-]{8,128}$/.test(body.requestIdempotencyKey)) {
    return fail(400, "Thiếu xác nhận nộp hoặc mã yêu cầu.");
  }

  try {
    const epoch = getQueueStopEpoch();
    const periodKey = currentFormWeek();
    const profile = matchingSurvey(body.revision);
    if (!profile || periodKey !== body.periodKey) {
      return fail(409, "Mẫu hoặc tuần nộp đã thay đổi. Hãy tải lại trang.");
    }

    // Tier-1 idempotency replay MUST run BEFORE LMS fetch & PENDING/locked filtering
    // so retrying the exact same key after a dropped HTTP response attaches to Batch #1 (0 LMS calls).
    recoverOrphanedGoogleFormSubmittingRowsIfIdle();
    const requestKeySha256 = hashRequestIdempotencyKey(body.requestIdempotencyKey);
    const existingKey = googleFormRepo.findRequestKey(requestKeySha256);
    if (existingKey) {
      const existingBatch =
        existingKey.executionMode === "production"
          ? googleFormRepo.getBatch(existingKey.batchId)
          : undefined;
      let meta: { revision?: unknown; classCodes?: unknown; skipped?: unknown } | null = null;
      if (existingBatch?.approvedPayloadJson) {
        try {
          const payload = JSON.parse(existingBatch.approvedPayloadJson) as {
            quickRequestMeta?: { revision?: unknown; classCodes?: unknown; skipped?: unknown };
          };
          if (payload?.quickRequestMeta && typeof payload.quickRequestMeta === "object") {
            meta = payload.quickRequestMeta;
          }
        } catch {
          meta = null;
        }
      }
      const sortedReqCodes = [...codes.classCodes].sort();
      const metaCodes = Array.isArray(meta?.classCodes)
        ? [...meta.classCodes].map((c) => String(c)).sort()
        : null;
      const codesMatch =
        metaCodes !== null &&
        metaCodes.length === sortedReqCodes.length &&
        metaCodes.every((c, idx) => c === sortedReqCodes[idx]);

      if (
        existingBatch &&
        meta !== null &&
        existingBatch.executionMode === "production" &&
        existingBatch.profileId === profile.id &&
        existingBatch.configVersion === profile.configVersion &&
        existingBatch.formId === profile.formId &&
        existingBatch.periodKey === periodKey &&
        meta.revision === body.revision &&
        codesMatch
      ) {
        const existingSubs = googleFormRepo.listSubmissions({
          batchId: existingBatch.batchId,
          includeHidden: true,
          limit: MAX_GOOGLE_FORM_STUDENTS_PER_BATCH + 10,
          order: "asc",
        });
        return NextResponse.json(
          {
            success: true,
            batch: toGoogleFormBatchDto(existingBatch),
            submissions: existingSubs.map(toGoogleFormSubmissionDto),
            skipped: typeof meta.skipped === "number" ? meta.skipped : 0,
            replayed: true,
          },
          { headers }
        );
      }
      return fail(409, "Mã yêu cầu đã được dùng cho lượt nộp khác. Hãy thử lại.");
    }

    if (isQueueEmergencyStopped(epoch)) return fail(409, "Bot đang dừng.");
    const guard = checkOutboundDispatchGuard();
    if (!guard.allowed) return fail(423, guard.reason);

    // The click approves the displayed template for the active LMS roster of these classes.
    // Only the server resolves identities and answers. Never accept student rows from this request.
    const options = {
      classCodes: codes.classCodes, role: "TEACHER" as const,
      httpOnlyNoPlaywright: true, allowDirectAuthBootstrap: true,
    };
    const roster = await fetchLmsActiveStudentsForGoogleForm(options);
    if (!roster.ok) return fail(409, roster.error);
    if (isQueueEmergencyStopped(epoch) || req.signal.aborted) return fail(409, "Đã dừng trước khi gửi.");
    if (!matchingSurvey(body.revision) || periodKey !== currentFormWeek()) {
      return fail(409, "Mẫu hoặc tuần nộp đã thay đổi trong lúc lấy danh sách.");
    }

    recoverOrphanedGoogleFormSubmittingRowsIfIdle();
    const check = detectGoogleFormRosterConflicts({
      students: roster.students, formId: profile.formId, periodKey, executionMode: "production",
    });
    if (!check.ok) return fail(409, check.error || "Không xác minh được danh sách.");
    const conflict = check.conflicts.find(c =>
      !c.resolved && c.severity === "BLOCKING" && c.kind !== "ALREADY_LOCKED_SUBMISSION"
    );
    if (conflict) return fail(409, conflict.message);
    const students = check.resolvedStudents.filter(s => !s.lockedStatus);
    const skipped = roster.students.length - students.length;
    if (!students.length) return fail(409, "Không còn lượt mới. Hãy đối chiếu lịch sử MindX và Zalo của tuần này.");
    const params = {
      executionMode: "production" as const, profileId: profile.id, students, periodKey,
      allowLocalTestOrigin: process.env.MINDX_GOOGLE_FORM_ALLOW_LOCAL_TEST === "1",
    };
    const preview = simulateGoogleFormBatch(params);
    if (!preview.ok) return fail(preview.httpStatus, preview.error);
    if (!preview.canApprove || !preview.approvedSnapshotHash) {
      return fail(409, preview.urlError || preview.conflicts[0]?.message || preview.outboundGuardReason);
    }
    const result = await submitGoogleFormBatch({
      ...params, expectedApprovedSnapshotHash: preview.approvedSnapshotHash,
      confirmApproval: true, requestIdempotencyKey: body.requestIdempotencyKey,
      quickRequestMeta: {
        revision: String(body.revision),
        classCodes: [...codes.classCodes].sort(),
        skipped,
      },
      headless: true, waitForCompletion: false,
    });
    if (!result.ok) return fail(result.httpStatus, result.error);
    return NextResponse.json(
      {
        success: true,
        batch: result.batch,
        submissions: result.submissions,
        skipped,
        replayed: result.replayed,
      },
      { headers }
    );
  } catch {
    return fail(500, "Không xác định được kết quả. Xem lịch sử trước khi nộp lại.");
  }
}
