import { NextResponse } from "next/server";
import {
  assertClassHasSpckSession,
  formatSpckSessionTitle,
  getSession14DemoLimitsForClass,
  isDefaultSpckProductTitle,
  parseSession14DemoScores,
  session14EvalRepo,
  spckSessionRepo,
  spckUploadRepo,
  stripSpckSessionSuffix,
  studentRepo,
} from "@/lib/db/sqlite";
import {
  SpckCommentGenerator,
  type SpckStudentCommentInput,
} from "@/lib/gemini/spck-comment";
import {
  buildAutoSuggestedSpckBaseTitle,
  inspectStudentProjectCodeSignals,
  isWeakOrJunkSpckTopic,
} from "@/lib/local-files/spck-scanner";
import { validateLocalRequest } from "@/lib/security/local-guard";
import {
  isPresentationQuickTag,
  suggestSession14PresentationTagFromDemoScore,
  suggestSpckQuickTagsFromProject,
} from "@/lib/spck/spck-quick-tags";
import { buildEnrichedClassSpckRecords } from "@/lib/spck/spck-list-helpers";
import { sanitizeErrorMessage } from "@/lib/security/secret-redactor";

export async function POST(req: Request) {
  const guard = validateLocalRequest(req);
  if (guard) return guard;

  try {
    const body = await req.json();
    const classId = String(body?.classId || "").trim().toUpperCase();
    const allowOverwriteVerified = body?.allowOverwriteVerified === true;
    const rawStudents: any[] = Array.isArray(body?.students) ? body.students : [];

    if (!classId || rawStudents.length === 0) {
      return NextResponse.json(
        {
          success: false,
          error: "Thiếu classId hoặc danh sách học viên (students) để AI soạn nhận xét.",
        },
        { status: 400 }
      );
    }

    let stageInfo;
    try {
      stageInfo = assertClassHasSpckSession(
        classId,
        body?.sessionNumber,
        "API /api/spck/generate-ai"
      );
    } catch (err) {
      return NextResponse.json(
        {
          success: false,
          error: sanitizeErrorMessage(err),
        },
        { status: 400 }
      );
    }

    const classStudents = studentRepo.findByClass(classId, false);
    const studentMap = new Map(classStudents.map((s) => [s.studentId, s]));
    const demoLimits =
      stageInfo.sessionNumber === 14 ? getSession14DemoLimitsForClass(classId) : undefined;

    const inputs: SpckStudentCommentInput[] = [];
    for (let idx = 0; idx < rawStudents.length; idx++) {
      const s = rawStudents[idx];
      const studentId = String(s?.studentId || "").trim();
      const dbStu = studentMap.get(studentId);
      if (!dbStu) {
        return NextResponse.json(
          {
            success: false,
            error: `Học viên "${studentId}" không thuộc lớp ${classId}.`,
          },
          { status: 400 }
        );
      }

      let sessDraft = spckSessionRepo.getOrInitSessionDraft(
        classId,
        studentId,
        stageInfo.sessionNumber,
        dbStu.fullName
      );
      const initialDraftVersionBeforeRouteMutation = sessDraft.draftVersion;
      const callerExpectedVersion =
        typeof s?.expectedVersion === "number" && Number.isFinite(s.expectedVersion)
          ? Number(s.expectedVersion)
          : undefined;
      const callerExpectedStatus =
        typeof s?.expectedStatus === "string" ? s.expectedStatus : undefined;
      const callerExpectedApprovedHash =
        typeof s?.expectedApprovedHash === "string" ? s.expectedApprovedHash : undefined;
      // P1-08 + B9 MANDATORY: Per-student overwrite authorization ONLY — NEVER copy body.allowOverwriteVerified
      // into student items, and NEVER unlock PENDING_VERIFICATION via general allowOverwriteVerified!
      const itemAllowOverwriteVerified = s?.allowOverwriteVerified === true;
      const itemAllowOverwritePendingVerification =
        s?.allowOverwritePendingVerification === true;
      const isCallerVersionStale =
        callerExpectedVersion !== undefined &&
        callerExpectedVersion > 0 &&
        callerExpectedVersion !== initialDraftVersionBeforeRouteMutation;
      const isCallerStatusMismatch =
        callerExpectedStatus !== undefined &&
        callerExpectedStatus !== sessDraft.draftStatus;
      const isCallerHashMismatch =
        callerExpectedApprovedHash !== undefined &&
        callerExpectedApprovedHash !== (sessDraft.approvedContentHash ?? "");
      const isRowBlockedFromRouteAutoUpgrade =
        isCallerVersionStale ||
        isCallerStatusMismatch ||
        isCallerHashMismatch ||
        sessDraft.draftStatus === "APPROVED" ||
        sessDraft.draftStatus === "VERIFIED" ||
        sessDraft.draftStatus === "PENDING_VERIFICATION" ||
        sessDraft.draftStatus === "SAVING";
      const dbSpck = spckUploadRepo.findOne(classId, studentId);
      // R2b: Respect explicit empty values ("", []) sent by caller AND empty values on an initialized
      // session row (sessDraft.isDraftInitialized === 1) — NEVER fall back to dbSpck (another session's
      // spck_uploads) via `||`!
      const hasInitializedSession = Boolean(
        sessDraft && Number(sessDraft.isDraftInitialized ?? 0) === 1
      );
      const parseJsonArraySafeAi = (raw?: string | null): any[] => {
        if (!raw) return [];
        try {
          const parsed = JSON.parse(raw);
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      };
      const effectiveFolderPath =
        s?.localFolderPath !== undefined
          ? String(s.localFolderPath ?? "").trim()
          : hasInitializedSession
          ? String(sessDraft.localFolderPath ?? "").trim()
          : String(dbSpck?.localFolderPath ?? "").trim();

      const screenshots = Array.isArray(s?.screenshots)
        ? s.screenshots
        : hasInitializedSession
        ? parseJsonArraySafeAi(sessDraft.screenshotsJson)
        : parseJsonArraySafeAi(dbSpck?.screenshotsJson);
      const attachments = Array.isArray(s?.attachments)
        ? s.attachments
        : hasInitializedSession
        ? parseJsonArraySafeAi(sessDraft.attachmentsJson)
        : parseJsonArraySafeAi(dbSpck?.attachmentsJson);
      const youtubeUrls = Array.isArray(s?.youtubeUrls)
        ? s.youtubeUrls
        : hasInitializedSession
        ? parseJsonArraySafeAi(sessDraft.youtubeUrlsJson)
        : parseJsonArraySafeAi(dbSpck?.youtubeUrlsJson);
      const relatedLinks = Array.isArray(s?.relatedLinks)
        ? s.relatedLinks
        : hasInitializedSession
        ? parseJsonArraySafeAi(sessDraft.relatedLinksJson)
        : parseJsonArraySafeAi(dbSpck?.relatedLinksJson);
      const effectiveThumbnailPath =
        s?.thumbnailPath !== undefined
          ? String(s.thumbnailPath ?? "").trim()
          : hasInitializedSession
          ? String(sessDraft.thumbnailPath ?? "").trim()
          : String(dbSpck?.thumbnailPath ?? "").trim();

      // 1. Auto-upgrade default/weak title ("SPCK <Tên>", "BLANK GAME5", "GI-34", "tanphat", ...)
      //    using real topic extracted from HTML/GameMaker/Python/Scratch (and strip any legacy Buổi 12/13 suffix).
      let resolvedProjectTitle = String(
        s?.projectTitle !== undefined && String(s.projectTitle).trim()
          ? s.projectTitle
          : hasInitializedSession
          ? sessDraft.projectTitle || `SPCK ${dbStu.fullName}`
          : sessDraft.projectTitle || dbSpck?.projectTitle || `SPCK ${dbStu.fullName}`
      ).trim();
      let didMutateUnapprovedDraft = false;

      const isTitleDefaultOrWeak =
        isDefaultSpckProductTitle(resolvedProjectTitle, dbStu.fullName) ||
        isWeakOrJunkSpckTopic(stripSpckSessionSuffix(resolvedProjectTitle), dbStu.fullName, classId);

      if (effectiveFolderPath && isTitleDefaultOrWeak) {
        try {
          const suggestedBase = buildAutoSuggestedSpckBaseTitle(
            effectiveFolderPath,
            dbStu.fullName,
            classId
          );
          const suggestedIsClean =
            Boolean(suggestedBase) &&
            !isDefaultSpckProductTitle(suggestedBase, dbStu.fullName) &&
            !isWeakOrJunkSpckTopic(suggestedBase, dbStu.fullName, classId);
          if (suggestedIsClean) {
            const upgradedSessionTitle = formatSpckSessionTitle(
              suggestedBase,
              stageInfo.sessionNumber,
              dbStu.fullName
            );
            resolvedProjectTitle = upgradedSessionTitle;
            if (!isRowBlockedFromRouteAutoUpgrade) {
              const savedTitleRes = spckSessionRepo.saveSessionDraft({
                classId,
                studentId,
                sessionNumber: stageInfo.sessionNumber,
                expectedVersion: sessDraft.draftVersion,
                expectedStatus: sessDraft.draftStatus,
                expectedApprovedHash: sessDraft.approvedContentHash ?? "",
                expectedLastVerifiedAt: sessDraft.lastVerifiedAt ?? null,
                requireExplicitOverwriteForLocked: true,
                allowOverwriteVerified: false,
                projectTitle: upgradedSessionTitle,
                updateSharedPool:
                  !dbSpck?.projectTitle ||
                  isDefaultSpckProductTitle(dbSpck.projectTitle, dbStu.fullName) ||
                  isWeakOrJunkSpckTopic(
                    stripSpckSessionSuffix(dbSpck.projectTitle),
                    dbStu.fullName,
                    classId
                  ),
              });
              if (!savedTitleRes.conflict) {
                sessDraft = savedTitleRes.record;
                didMutateUnapprovedDraft = true;
              }
            }
          }
        } catch {
          // Keep existing fallback title if folder cannot be read
        }
      }

      const dbQuickTags: string[] = (() => {
        try {
          const parsed = sessDraft.quickTagsJson ? JSON.parse(sessDraft.quickTagsJson) : [];
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      })();
      let resolvedQuickTags: string[] =
        Array.isArray(s?.quickTags) && s.quickTags.length > 0
          ? s.quickTags.map((t: unknown) => String(t || "").trim()).filter(Boolean)
          : dbQuickTags;
      const resolvedTeacherNote =
        String(s?.teacherNote || "").trim() || String(sessDraft.teacherNote || "").trim();

      // 2. Auto-suggest Quick Tags:
      // - In Session 14 when BGK Demo score exists (`demoTotalScore > 0`), ensure both presentation tag (from `communication` score)
      //   and verified product observation tags are populated so 1 click generates the 2-part Session 14 comment.
      // - When `body.autoSuggestQuickTags === true`, also auto-suggest verified code tags on Sessions 12/13/14 if empty.
      const s14Eval =
        stageInfo.sessionNumber === 14
          ? session14EvalRepo.findOne(classId, studentId)
          : undefined;
      const hasS14DemoScore = Boolean(s14Eval && Number(s14Eval.demoTotalScore) > 0);
      const parsedS14Demo =
        hasS14DemoScore && s14Eval
          ? parseSession14DemoScores(s14Eval.demoScoresJson, classId)
          : undefined;
      const shouldAutoSuggestTags =
        (stageInfo.sessionNumber === 14 && hasS14DemoScore) ||
        (body?.autoSuggestQuickTags === true && resolvedQuickTags.length === 0);

      if (shouldAutoSuggestTags) {
        let nextTags = [...resolvedQuickTags];
        if (stageInfo.sessionNumber === 14 && hasS14DemoScore && demoLimits && parsedS14Demo) {
          const hasPresTag = nextTags.some((t) => isPresentationQuickTag(t));
          if (!hasPresTag) {
            const presTag = suggestSession14PresentationTagFromDemoScore(
              Number(parsedS14Demo.communication || 0),
              demoLimits.communication
            );
            if (presTag) {
              nextTags = [presTag, ...nextTags];
            }
          }
        }

        const hasProductTag = nextTags.some((t) => !isPresentationQuickTag(t));
        if (!hasProductTag && effectiveFolderPath) {
          try {
            const signals = inspectStudentProjectCodeSignals(
              effectiveFolderPath,
              Array.isArray(attachments) ? attachments : []
            );
            const codeSuggested = suggestSpckQuickTagsFromProject({
              classId,
              sessionNumber: stageInfo.sessionNumber,
              screenshotCount: Array.isArray(screenshots) ? screenshots.length : 0,
              attachmentCount: Array.isArray(attachments) ? attachments.length : 0,
              youtubeCount: Array.isArray(youtubeUrls) ? youtubeUrls.length : 0,
              ...signals,
              demoCommunicationScore: parsedS14Demo
                ? Number(parsedS14Demo.communication || 0)
                : undefined,
              demoCommunicationMax: demoLimits?.communication,
              includeSession14ProductEvidence: stageInfo.sessionNumber === 14 && hasS14DemoScore,
            });
            for (const tag of codeSuggested) {
              if (!nextTags.includes(tag) && nextTags.length < 4) {
                nextTags.push(tag);
              }
            }
          } catch {
            // Keep existing tags if code inspection fails
          }
        }

        if (nextTags.length > resolvedQuickTags.length) {
          resolvedQuickTags = nextTags;
          if (
            !isRowBlockedFromRouteAutoUpgrade &&
            sessDraft.draftStatus !== "APPROVED" &&
            sessDraft.draftStatus !== "VERIFIED" &&
            sessDraft.draftStatus !== "PENDING_VERIFICATION" &&
            sessDraft.draftStatus !== "SAVING"
          ) {
            const savedTagsRes = spckSessionRepo.saveSessionDraft({
              classId,
              studentId,
              sessionNumber: stageInfo.sessionNumber,
              expectedVersion: sessDraft.draftVersion,
              expectedStatus: sessDraft.draftStatus,
              expectedApprovedHash: sessDraft.approvedContentHash ?? "",
              expectedLastVerifiedAt: sessDraft.lastVerifiedAt ?? null,
              requireExplicitOverwriteForLocked: true,
              allowOverwriteVerified: false,
              quickTagsJson: JSON.stringify(resolvedQuickTags),
              updateSharedPool: false,
            });
            if (!savedTagsRes.conflict) {
              sessDraft = savedTagsRes.record;
              didMutateUnapprovedDraft = true;
            }
          }
        }
      }

      // If we just upgraded title/tags on an unapproved draft AND caller's expectedVersion/status/hash matched prior state,
      // align them with the updated draft so SpckCommentGenerator doesn't trigger a false self-conflict!
      const effectiveExpectedVersion =
        didMutateUnapprovedDraft &&
        callerExpectedVersion !== undefined &&
        callerExpectedVersion === initialDraftVersionBeforeRouteMutation
          ? sessDraft.draftVersion
          : callerExpectedVersion;
      const effectiveExpectedStatus =
        didMutateUnapprovedDraft &&
        callerExpectedStatus !== undefined &&
        !isCallerStatusMismatch
          ? sessDraft.draftStatus
          : callerExpectedStatus;
      const effectiveExpectedApprovedHash =
        didMutateUnapprovedDraft &&
        callerExpectedApprovedHash !== undefined &&
        !isCallerHashMismatch
          ? sessDraft.approvedContentHash ?? ""
          : callerExpectedApprovedHash;

      const resolvedIncludePresentation =
        typeof s?.includePresentation === "boolean"
          ? s.includePresentation
          : stageInfo.sessionNumber === 14 &&
            (hasS14DemoScore || resolvedQuickTags.some((t) => isPresentationQuickTag(t)))
          ? true
          : undefined;

      inputs.push({
        studentId,
        fullName: dbStu.fullName,
        projectTitle: resolvedProjectTitle,
        localFolderPath: effectiveFolderPath,
        thumbnailPath: effectiveThumbnailPath,
        screenshots,
        attachments,
        youtubeUrls,
        relatedLinks,
        quickTags: resolvedQuickTags,
        teacherNote: resolvedTeacherNote,
        includePresentation: resolvedIncludePresentation,
        expectedVersion: effectiveExpectedVersion,
        expectedStatus: effectiveExpectedStatus,
        expectedApprovedHash: effectiveExpectedApprovedHash,
        allowOverwriteVerified: itemAllowOverwriteVerified,
        allowOverwritePendingVerification: itemAllowOverwritePendingVerification,
        priorSession12Summary:
          typeof s?.priorSession12Summary === "string"
            ? s.priorSession12Summary
            : undefined,
      });
    }

    const results = await SpckCommentGenerator.generateBatchSpckComments(
      {
        classId,
        sessionNumber: stageInfo.sessionNumber,
        courseName: body?.courseName || classId,
        allowOverwriteVerified,
      },
      inputs
    );

    const updatedRecords = buildEnrichedClassSpckRecords(
      classId,
      stageInfo.sessionNumber
    );

    return NextResponse.json({
      success: true,
      sessionNumber: stageInfo.sessionNumber,
      stageNumber: stageInfo.stageNumber,
      stageCode: stageInfo.stageCode,
      stageLabel: stageInfo.stageLabel,
      results,
      records: updatedRecords,
    });
  } catch (err) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(err),
      },
      { status: 500 }
    );
  }
}
