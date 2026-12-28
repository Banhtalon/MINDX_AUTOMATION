"use client";

import React, { useState, useEffect, useRef } from "react";
import Link from "next/link";
import {
  Sparkles,
  Download,
  Send,
  ChevronDown,
  ChevronRight,
  AlertTriangle,
  FileCode2,
  Save,
  Plus,
  Trash2,
  RefreshCw,
  Upload,
  Loader2,
  MessageSquareShare,
  ShieldAlert,
  UserX,
} from "lucide-react";
import { isRoboticsClassCodePure } from "@/lib/checkpoint/checkpoint-competency";

interface RubricCriterion {
  criterionId: string;
  name: string;
  maxPoints: number;
  description: string;
  expectedSnippetOrConcept: string;
}

interface GradingRubricDto {
  rubricId: string;
  courseCode: string;
  sessionNumber: number;
  lessonKind?: "CHECKPOINT" | "HOMEWORK";
  assignmentTitle: string;
  assignmentPrompt: string;
  maxTotalScore: number;
  criteria: RubricCriterion[];
}

function doesPanelRubricMatchCurrentScope(
  r: GradingRubricDto | null | undefined,
  targetClassCode: string,
  targetSessionNumber: number,
  targetLessonKind: "CHECKPOINT" | "HOMEWORK"
): boolean {
  if (!r || typeof r !== "object") return false;
  const cleanClass = String(targetClassCode || "").trim().toUpperCase();
  const cleanCourse = String(r.courseCode || "").trim().toUpperCase();
  if (!cleanClass || !cleanCourse) return false;
  const escaped = cleanCourse.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tokenRegex = new RegExp(`^${escaped}(?:$|\\d+$)`);
  const classMatches =
    cleanClass === cleanCourse ||
    cleanClass
      .split(/[^A-Z0-9]+/)
      .filter(Boolean)
      .some((seg) => tokenRegex.test(seg));
  if (!classMatches) return false;
  const rSession = Number(r.sessionNumber);
  if (!Number.isInteger(rSession) || rSession !== Number(targetSessionNumber)) return false;

  const isHwId = /_HW_\d+$/i.test(String(r.rubricId || "").trim());
  const rawKind =
    typeof r.lessonKind === "string" ? r.lessonKind.trim().toUpperCase() : "";
  let inferredKind: "CHECKPOINT" | "HOMEWORK" | null = null;
  if (rawKind === "CHECKPOINT" || rawKind === "HOMEWORK") {
    inferredKind = rawKind === "CHECKPOINT" && isHwId ? null : rawKind;
  } else if (!rawKind) {
    if (isHwId) inferredKind = "HOMEWORK";
    else inferredKind = rSession === 5 || rSession === 9 ? "CHECKPOINT" : "HOMEWORK";
  }
  return inferredKind === targetLessonKind;
}

interface CriterionGradeDto {
  criterionId: string;
  criterionName?: string;
  earnedPoints: number;
  maxPoints?: number;
  evidenceSnippet: string;
  deductionReason: string;
}

interface SubmissionItemDto {
  classId: string;
  sessionId: string;
  studentId: string;
  submissionId: string;
  fullName: string;
  isActive: boolean;
  originalFileName: string;
  localFilePath: string;
  fileHash: string;
  parseStatus: "PENDING" | "PARSED" | "PARSE_ERROR";
  parseErrorReason: string | null;
  criteriaGrades: CriterionGradeDto[];
  calculatedScore: number;
  teacherOverrideScore: number | null;
  decision: "GRADE" | "REDO";
  feedbackHtml: string;
  contentHash: string;
  status:
    | "PENDING"
    | "WAITING_APPROVAL"
    | "APPROVED"
    | "SAVING"
    | "PENDING_VERIFICATION"
    | "VERIFIED"
    | "FAILED";
  errorMessage: string | null;
  quizScore: number | null;
  lmsCellStatus: string | null;
  lmsSubmittedCount?: number | null;
  lmsSubmittedAt?: string | null;
  lmsAttachmentsFingerprint?: string | null;
  lmsSubmissionStatus?: string | null;
  submissionVersionToken?: string;
  draftVersion?: number;
  draftSeq?: number;
  taskIndex?: number;
  taskLabel?: string;
  codePreview?: string;
  subjectType?: string;
}

interface AbsentStudentDto {
  studentId: string;
  fullName: string;
  isActive: boolean;
  quizScore: number | null;
}

interface ColumnInfoDto {
  columnId: string;
  lessonId: string;
  title: string;
  isCheckpoint: boolean;
}

interface AvailableColumnDto {
  columnId: string;
  lessonId: string;
  title: string;
  sessionNumber: number;
  lessonType: string;
  isCheckpoint: boolean;
  cpStage: 1 | 2 | null;
  submittedCount: number;
  ungradedCount: number;
  gradedCount: number;
}

export interface ExternalGraderTargetRequest {
  kind: "CHECKPOINT" | "HOMEWORK";
  sessionNumber: number;
  lessonId?: string;
  stage?: 1 | 2;
  seq: number;
}

interface CheckpointGraderPanelProps {
  classId: string;
  classCode: string;
  onGradesSaved?: () => void;
  externalTarget?: ExternalGraderTargetRequest | null;
}

function htmlToEditableText(html?: string | null): string {
  if (!html) return "";
  return String(html)
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, "\n")
    .replace(/<\s*li\b[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function editableTextToSafeHtml(text: string): string {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return "";
  const escape = (s: string) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  return lines.map((line) => `<p>${escape(line)}</p>`).join("");
}

function parseCriteriaGradesSafe(
  rawJson?: string | null,
  fallback: CriterionGradeDto[] = []
): CriterionGradeDto[] {
  if (!rawJson) return fallback;
  try {
    const parsed = JSON.parse(rawJson);
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function isManualTeacherCriteria(criteria?: CriterionGradeDto[] | null): boolean {
  if (!Array.isArray(criteria) || criteria.length !== 1) return false;
  const cid = criteria[0]?.criterionId;
  return cid === "MANUAL_TEACHER_GRADE" || cid === "MANUAL_PARSE_ERROR_GRADE";
}

type HomeworkGradingMode = "ENCOURAGING" | "STRICT";
const GRADING_MODE_STORAGE_KEY = "mindx_hw_grading_mode_v1";

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error(`Không thể đọc tệp '${file.name}'.`));
    reader.readAsDataURL(file);
  });
}

export interface ExpectedSaveTarget {
  submissionId: string;
  expectedContentHash: string;
  expectedDraftVersion: number;
  expectedSubmissionVersionToken: string;
}

export function isRowReconciliationLocked(
  sub: Pick<SubmissionItemDto, "status" | "errorMessage">
): boolean {
  if (sub.status === "PENDING_VERIFICATION") return true;
  return String(sub.errorMessage || "").includes("[Reconciliation Required]");
}

export interface SaveToLmsGuardSubmission {
  submissionId: string;
  fullName: string;
  parseStatus: "PENDING" | "PARSED" | "PARSE_ERROR";
  status:
    | "PENDING"
    | "WAITING_APPROVAL"
    | "APPROVED"
    | "SAVING"
    | "PENDING_VERIFICATION"
    | "VERIFIED"
    | "FAILED";
  teacherOverrideScore: number | null;
  calculatedScore?: number;
  isActive?: boolean;
  errorMessage?: string | null;
  feedbackHtml: string;
  decision: "GRADE" | "REDO";
}

export interface OrphanedUnsavedDraft {
  scopeKey: string;
  classId: string;
  sessionId: string;
  lessonId: string;
  submissionId: string;
  studentId: string;
  fullName: string;
  score: string;
  note: string;
  decision: "GRADE" | "REDO";
  savedAtIso: string;
}

export interface LoadPanelDataResult {
  loaded: boolean;
  submissionsLoaded: boolean;
  submissionsError?: string;
  preservedInListIds: string[];
  preservedOrphanIds: string[];
}

export interface SaveToLmsGuardInput {
  submissions: SaveToLmsGuardSubmission[];
  singleSubmissionId?: string;
  submissionIds?: string[];
  isCheckpointTarget: boolean;
  overrideEdits: Record<string, string>;
  noteEdits: Record<string, string>;
  decisionEdits: Record<string, "GRADE" | "REDO">;
  dirtySubIds: Record<string, boolean>;
  pendingDraftSubIds: Record<string, unknown>;
  orphanedDrafts?: Record<string, Pick<OrphanedUnsavedDraft, "submissionId" | "fullName">>;
}

export type SaveToLmsGuardResult =
  | { ok: true }
  | {
      ok: false;
      reason: "INVALID_SCORE" | "DRAFT_SAVE_IN_FLIGHT" | "UNSAVED_LOCAL_EDITS";
      submissionId: string;
      fullName: string;
      message: string;
    };

function hasUnsavedLocalEditsForRow(params: {
  row: Pick<
    SaveToLmsGuardSubmission,
    "submissionId" | "parseStatus" | "teacherOverrideScore" | "feedbackHtml" | "decision"
  >;
  isCheckpointTarget: boolean;
  overrideEdits: Record<string, string>;
  noteEdits: Record<string, string>;
  decisionEdits: Record<string, "GRADE" | "REDO">;
  dirtySubIds: Record<string, boolean>;
  pendingDraftSubIds?: Record<string, unknown>;
}): boolean {
  const {
    row,
    isCheckpointTarget,
    overrideEdits,
    noteEdits,
    decisionEdits,
    dirtySubIds,
    pendingDraftSubIds,
  } = params;
  if (Boolean(dirtySubIds[row.submissionId]) || Boolean(pendingDraftSubIds?.[row.submissionId])) {
    return true;
  }
  const savedOverride =
    typeof row.teacherOverrideScore === "number" && Number.isFinite(row.teacherOverrideScore)
      ? String(row.teacherOverrideScore)
      : "";
  const hasOverrideKey = Object.prototype.hasOwnProperty.call(overrideEdits, row.submissionId);
  const curOverride = (
    hasOverrideKey ? String(overrideEdits[row.submissionId] ?? "") : savedOverride
  ).trim();

  const savedNote = htmlToEditableText(row.feedbackHtml).trim();
  const hasNoteKey = Object.prototype.hasOwnProperty.call(noteEdits, row.submissionId);
  const curNote = (hasNoteKey ? String(noteEdits[row.submissionId] ?? "") : savedNote).trim();

  const savedDecision: "GRADE" | "REDO" =
    isCheckpointTarget || row.parseStatus === "PARSE_ERROR"
      ? "GRADE"
      : row.decision === "REDO"
      ? "REDO"
      : "GRADE";
  const curDecision: "GRADE" | "REDO" =
    isCheckpointTarget || row.parseStatus === "PARSE_ERROR"
      ? "GRADE"
      : decisionEdits[row.submissionId] ?? savedDecision;

  return curOverride !== savedOverride || curNote !== savedNote || curDecision !== savedDecision;
}

export interface UnsavedRubricEditInput {
  savedRubric: Pick<
    GradingRubricDto,
    "assignmentTitle" | "assignmentPrompt" | "criteria"
  > | null;
  rubricTitle: string;
  rubricPrompt: string;
  rubricCriteria: Array<
    Pick<
      RubricCriterion,
      "criterionId" | "name" | "maxPoints" | "description" | "expectedSnippetOrConcept"
    >
  >;
  showRubricEditor: boolean;
  rubricDirty?: boolean;
  hasPendingRubricAttachments?: boolean;
}

export function hasUnsavedRubricEdits(input: UnsavedRubricEditInput): boolean {
  if (input.rubricDirty || input.hasPendingRubricAttachments) {
    return true;
  }
  const saved = input.savedRubric;
  if (!saved) {
    return Boolean(String(input.rubricPrompt || "").trim());
  }
  if (String(input.rubricTitle || "") !== String(saved.assignmentTitle || "")) {
    return true;
  }
  if (String(input.rubricPrompt || "") !== String(saved.assignmentPrompt || "")) {
    return true;
  }
  const savedCriteria = Array.isArray(saved.criteria) ? saved.criteria : [];
  const curCriteria = Array.isArray(input.rubricCriteria) ? input.rubricCriteria : [];
  if (curCriteria.length !== savedCriteria.length) {
    return true;
  }
  for (let i = 0; i < curCriteria.length; i++) {
    const cur = curCriteria[i];
    const base = savedCriteria[i];
    if (!cur || !base) return true;
    if (
      String(cur.name || "") !== String(base.name || "") ||
      Math.round(Number(cur.maxPoints) || 0) !== Math.round(Number(base.maxPoints) || 0) ||
      String(cur.description || "") !== String(base.description || "") ||
      String(cur.expectedSnippetOrConcept || "") !== String(base.expectedSnippetOrConcept || "")
    ) {
      return true;
    }
  }
  return false;
}

export function validateBeforeSaveToLms(input: SaveToLmsGuardInput): SaveToLmsGuardResult {
  const {
    submissions,
    singleSubmissionId,
    submissionIds,
    isCheckpointTarget,
    overrideEdits,
    noteEdits,
    decisionEdits,
    dirtySubIds,
    pendingDraftSubIds,
  } = input;

  const explicitIdSet = Array.isArray(submissionIds) ? new Set(submissionIds) : null;
  const targetRows = singleSubmissionId
    ? submissions.filter((s) => s.submissionId === singleSubmissionId)
    : explicitIdSet
    ? submissions.filter((s) => explicitIdSet.has(s.submissionId))
    : submissions;

  if (singleSubmissionId && targetRows.length === 0) {
    const rawOverride = (overrideEdits[singleSubmissionId] ?? "").trim();
    if (rawOverride !== "") {
      const n = Number(rawOverride);
      const curDec = isCheckpointTarget
        ? "GRADE"
        : decisionEdits[singleSubmissionId] ?? "GRADE";
      const requiresInteger = isCheckpointTarget || curDec === "GRADE";
      if (
        !Number.isFinite(n) ||
        n < 0 ||
        n > 100 ||
        (requiresInteger && !Number.isInteger(n))
      ) {
        return {
          ok: false,
          reason: "INVALID_SCORE",
          submissionId: singleSubmissionId,
          fullName: singleSubmissionId,
          message: requiresInteger
            ? `Điểm chốt của '${singleSubmissionId}' bắt buộc là số nguyên từ 0 đến 100. Vui lòng sửa hợp lệ, lưu và duyệt lại trước khi đẩy lên LMS.`
            : `Điểm chốt của '${singleSubmissionId}' phải nằm trong khoảng 0 đến 100. Vui lòng sửa hợp lệ, lưu và duyệt lại trước khi đẩy lên LMS.`,
        };
      }
    }
    if (Boolean(pendingDraftSubIds[singleSubmissionId])) {
      return {
        ok: false,
        reason: "DRAFT_SAVE_IN_FLIGHT",
        submissionId: singleSubmissionId,
        fullName: singleSubmissionId,
        message: `Đang lưu bản chỉnh sửa cho '${singleSubmissionId}'. Vui lòng chờ lưu xong và duyệt lại trước khi đẩy lên LMS.`,
      };
    }
    if (Boolean(dirtySubIds[singleSubmissionId])) {
      return {
        ok: false,
        reason: "UNSAVED_LOCAL_EDITS",
        submissionId: singleSubmissionId,
        fullName: singleSubmissionId,
        message: `Học viên '${singleSubmissionId}' có chỉnh sửa chưa lưu/chưa duyệt lại. Vui lòng lưu và bấm Duyệt lại trước khi đẩy lên LMS.`,
      };
    }
    return { ok: true };
  }

  // Pass 1: Invalid score input blocks immediately (even if also dirty or saving).
  for (const s of targetRows) {
    if (s.isActive === false) continue;
    const effectiveDecision: "GRADE" | "REDO" =
      isCheckpointTarget || s.parseStatus === "PARSE_ERROR"
        ? "GRADE"
        : decisionEdits[s.submissionId] ?? (s.decision === "REDO" ? "REDO" : "GRADE");
    const requiresInteger =
      isCheckpointTarget || s.parseStatus === "PARSE_ERROR" || effectiveDecision === "GRADE";
    const hasOverrideKey = Object.prototype.hasOwnProperty.call(overrideEdits, s.submissionId);
    const curOverride = hasOverrideKey ? String(overrideEdits[s.submissionId] ?? "").trim() : "";
    if (curOverride !== "") {
      const n = Number(curOverride);
      if (!Number.isFinite(n) || n < 0 || n > 100 || (requiresInteger && !Number.isInteger(n))) {
        return {
          ok: false,
          reason: "INVALID_SCORE",
          submissionId: s.submissionId,
          fullName: s.fullName,
          message: requiresInteger
            ? `Điểm chốt của '${s.fullName}' bắt buộc là số nguyên từ 0 đến 100. Vui lòng sửa hợp lệ, lưu và duyệt lại trước khi đẩy lên LMS.`
            : `Điểm chốt của '${s.fullName}' phải nằm trong khoảng 0 đến 100. Vui lòng sửa hợp lệ, lưu và duyệt lại trước khi đẩy lên LMS.`,
        };
      }
      continue;
    }
    if (requiresInteger && s.parseStatus !== "PARSE_ERROR" && s.status !== "VERIFIED") {
      const storedScore =
        typeof s.teacherOverrideScore === "number" && Number.isFinite(s.teacherOverrideScore)
          ? s.teacherOverrideScore
          : typeof s.calculatedScore === "number" && Number.isFinite(s.calculatedScore)
          ? s.calculatedScore
          : null;
      if (
        storedScore !== null &&
        (!Number.isFinite(storedScore) ||
          storedScore < 0 ||
          storedScore > 100 ||
          !Number.isInteger(storedScore))
      ) {
        return {
          ok: false,
          reason: "INVALID_SCORE",
          submissionId: s.submissionId,
          fullName: s.fullName,
          message: `Điểm chốt của '${s.fullName}' (${storedScore}) bắt buộc là số nguyên từ 0 đến 100. Vui lòng sửa hợp lệ, lưu và duyệt lại trước khi đẩy lên LMS.`,
        };
      }
    }
  }

  // Pass 2: In-flight draft save blocks pushing stale approved score.
  for (const s of targetRows) {
    if (Boolean(pendingDraftSubIds[s.submissionId])) {
      return {
        ok: false,
        reason: "DRAFT_SAVE_IN_FLIGHT",
        submissionId: s.submissionId,
        fullName: s.fullName,
        message: `Đang lưu bản chỉnh sửa cho '${s.fullName}'. Vui lòng chờ lưu xong và duyệt lại trước khi đẩy lên LMS.`,
      };
    }
  }

  // Pass 3: Unsaved local edits (dirty flag OR local edit differing from saved/approved snapshot).
  for (const s of targetRows) {
    if (
      hasUnsavedLocalEditsForRow({
        row: s,
        isCheckpointTarget,
        overrideEdits,
        noteEdits,
        decisionEdits,
        dirtySubIds,
      })
    ) {
      return {
        ok: false,
        reason: "UNSAVED_LOCAL_EDITS",
        submissionId: s.submissionId,
        fullName: s.fullName,
        message: `Học viên '${s.fullName}' có chỉnh sửa chưa lưu/chưa duyệt lại. Vui lòng lưu và bấm Duyệt lại trước khi đẩy lên LMS.`,
      };
    }
  }

  // Pass 4 (batch push only): Block pushing all rows while an orphaned unsaved draft still awaits
  // explicit recovery or discard (so teacher never silently forgets an unsaved manual draft).
  if (!singleSubmissionId) {
    const inTableIdSet = new Set(submissions.map((s) => s.submissionId));
    for (const [orphanSubId, isDirty] of Object.entries(dirtySubIds)) {
      if (!isDirty || inTableIdSet.has(orphanSubId)) continue;
      const orphanMeta = input.orphanedDrafts?.[orphanSubId];
      const orphanName = orphanMeta?.fullName || orphanSubId;
      return {
        ok: false,
        reason: "UNSAVED_LOCAL_EDITS",
        submissionId: orphanSubId,
        fullName: orphanName,
        message: `Còn bản nháp chưa lưu của '${orphanName}' (${orphanSubId}) không còn trong danh sách tải lại. Vui lòng sao chép hoặc bỏ bản nháp đó trước khi đẩy hàng loạt lên LMS.`,
      };
    }
  }

  return { ok: true };
}

export interface BatchApproveAndSavePlan {
  toApproveRows: SubmissionItemDto[];
  alreadyPushableRows: SubmissionItemDto[];
  blockedManualParseErrorRows: SubmissionItemDto[];
  actionableRows: SubmissionItemDto[];
  actionableCount: number;
  gradeCount: number;
  redoCount: number;
  excludedParseErrorCount: number;
  excludedPendingVerificationCount: number;
  excludedRedoLockedCount: number;
  excludedVerifiedCount: number;
  excludedInactiveCount: number;
  excludedInvalidScoreCount: number;
  excludedNotReadyCount: number;
}

export function computeBatchApproveAndSavePlan(params: {
  submissions: SubmissionItemDto[];
  isCheckpointTarget: boolean;
  overrideEdits: Record<string, string>;
  noteEdits: Record<string, string>;
  decisionEdits: Record<string, "GRADE" | "REDO">;
  dirtySubIds: Record<string, boolean>;
  pendingDraftSubIds?: Record<string, unknown>;
}): BatchApproveAndSavePlan {
  const {
    submissions,
    isCheckpointTarget,
    overrideEdits,
    noteEdits,
    decisionEdits,
    dirtySubIds,
    pendingDraftSubIds,
  } = params;

  const toApproveRows: SubmissionItemDto[] = [];
  const alreadyPushableRows: SubmissionItemDto[] = [];
  const blockedManualParseErrorRows: SubmissionItemDto[] = [];
  let gradeCount = 0;
  let redoCount = 0;
  let excludedParseErrorCount = 0;
  let excludedPendingVerificationCount = 0;
  let excludedRedoLockedCount = 0;
  let excludedVerifiedCount = 0;
  let excludedInactiveCount = 0;
  let excludedInvalidScoreCount = 0;
  let excludedNotReadyCount = 0;

  for (const s of submissions) {
    if (isRowReconciliationLocked(s)) {
      excludedPendingVerificationCount += 1;
      continue;
    }
    if (s.status === "VERIFIED") {
      excludedVerifiedCount += 1;
      continue;
    }
    if (s.status === "SAVING") {
      excludedNotReadyCount += 1;
      continue;
    }
    if (s.isActive === false) {
      excludedInactiveCount += 1;
      continue;
    }

    const effectiveDecision: "GRADE" | "REDO" =
      isCheckpointTarget || s.parseStatus === "PARSE_ERROR"
        ? "GRADE"
        : decisionEdits[s.submissionId] ?? (s.decision === "REDO" ? "REDO" : "GRADE");

    if (s.lmsCellStatus === "REDO_REQUESTED" && effectiveDecision === "GRADE") {
      excludedRedoLockedCount += 1;
      continue;
    }

    const hasUnsaved = hasUnsavedLocalEditsForRow({
      row: s,
      isCheckpointTarget,
      overrideEdits,
      noteEdits,
      decisionEdits,
      dirtySubIds,
      pendingDraftSubIds,
    });

    if (s.parseStatus === "PARSE_ERROR") {
      const isManuallyApprovedPushable =
        s.status === "APPROVED" || (s.status === "FAILED" && Boolean(s.contentHash));
      if (!isManuallyApprovedPushable) {
        excludedParseErrorCount += 1;
        continue;
      }
      const savedOverrideStr =
        typeof s.teacherOverrideScore === "number" && Number.isFinite(s.teacherOverrideScore)
          ? String(s.teacherOverrideScore)
          : "";
      const curOverrideStr = (
        Object.prototype.hasOwnProperty.call(overrideEdits, s.submissionId)
          ? String(overrideEdits[s.submissionId] ?? "")
          : savedOverrideStr
      ).trim();
      const scoreVal =
        curOverrideStr !== "" ? Number(curOverrideStr) : Number(s.calculatedScore ?? 0);
      if (
        !Number.isFinite(scoreVal) ||
        scoreVal < 0 ||
        scoreVal > 100 ||
        !Number.isInteger(scoreVal)
      ) {
        excludedInvalidScoreCount += 1;
        continue;
      }
      if (hasUnsaved) {
        blockedManualParseErrorRows.push(s);
      } else {
        alreadyPushableRows.push(s);
      }
      gradeCount += 1;
      continue;
    }

    if (s.parseStatus !== "PARSED") {
      excludedNotReadyCount += 1;
      continue;
    }

    // Unified integer 0..100 rule whenever decision === "GRADE" (both Checkpoint & Homework)
    const savedOverrideStr =
      typeof s.teacherOverrideScore === "number" && Number.isFinite(s.teacherOverrideScore)
        ? String(s.teacherOverrideScore)
        : "";
    const curOverrideStr = (
      Object.prototype.hasOwnProperty.call(overrideEdits, s.submissionId)
        ? String(overrideEdits[s.submissionId] ?? "")
        : savedOverrideStr
    ).trim();
    const requiresIntegerScore = isCheckpointTarget || effectiveDecision === "GRADE";
    if (curOverrideStr !== "") {
      const n = Number(curOverrideStr);
      if (
        !Number.isFinite(n) ||
        n < 0 ||
        n > 100 ||
        (requiresIntegerScore && !Number.isInteger(n))
      ) {
        excludedInvalidScoreCount += 1;
        continue;
      }
    } else if (requiresIntegerScore) {
      const hasAiCriteria =
        s.criteriaGrades.length > 0 && !isManualTeacherCriteria(s.criteriaGrades);
      const hasStoredScore =
        hasAiCriteria ||
        (typeof s.teacherOverrideScore === "number" && Number.isFinite(s.teacherOverrideScore)) ||
        (s.status !== "PENDING" && s.status !== "FAILED");
      if (hasStoredScore) {
        const baseScore =
          typeof s.teacherOverrideScore === "number" && Number.isFinite(s.teacherOverrideScore)
            ? s.teacherOverrideScore
            : Number(s.calculatedScore ?? 0);
        if (
          !Number.isFinite(baseScore) ||
          baseScore < 0 ||
          baseScore > 100 ||
          !Number.isInteger(baseScore)
        ) {
          excludedInvalidScoreCount += 1;
          continue;
        }
      }
    }

    const isCleanAlreadyPushable =
      (s.status === "APPROVED" || (s.status === "FAILED" && Boolean(s.contentHash))) && !hasUnsaved;
    if (isCleanAlreadyPushable) {
      alreadyPushableRows.push(s);
      if (effectiveDecision === "REDO") {
        redoCount += 1;
      } else {
        gradeCount += 1;
      }
      continue;
    }

    if (!s.fileHash) {
      excludedNotReadyCount += 1;
      continue;
    }

    if (s.status === "PENDING" || (s.status === "FAILED" && !s.contentHash)) {
      const hasAiCriteria =
        s.criteriaGrades.length > 0 && !isManualTeacherCriteria(s.criteriaGrades);
      const curNotePlain = (
        Object.prototype.hasOwnProperty.call(noteEdits, s.submissionId)
          ? String(noteEdits[s.submissionId] ?? "")
          : htmlToEditableText(s.feedbackHtml)
      ).trim();
      const hasManualInput = curOverrideStr !== "" && curNotePlain.length > 0;
      if (!hasAiCriteria && !hasManualInput) {
        excludedNotReadyCount += 1;
        continue;
      }
    }

    toApproveRows.push(s);
    if (effectiveDecision === "REDO") {
      redoCount += 1;
    } else {
      gradeCount += 1;
    }
  }

  const actionableRows = [
    ...toApproveRows,
    ...alreadyPushableRows,
    ...blockedManualParseErrorRows,
  ];
  return {
    toApproveRows,
    alreadyPushableRows,
    blockedManualParseErrorRows,
    actionableRows,
    actionableCount: actionableRows.length,
    gradeCount,
    redoCount,
    excludedParseErrorCount,
    excludedPendingVerificationCount,
    excludedRedoLockedCount,
    excludedVerifiedCount,
    excludedInactiveCount,
    excludedInvalidScoreCount,
    excludedNotReadyCount,
  };
}

export default function CheckpointGraderPanel({
  classId,
  classCode,
  onGradesSaved,
  externalTarget,
}: CheckpointGraderPanelProps) {
  const normalizedClass = String(classCode || classId || "").trim().toUpperCase();
  const isRobotics = isRoboticsClassCodePure(normalizedClass);

  const [isOpen, setIsOpen] = useState(false);
  const [lessonKind, setLessonKind] = useState<"CHECKPOINT" | "HOMEWORK">("CHECKPOINT");
  const [stage, setStage] = useState<1 | 2>(1);
  const [homeworkSessionNumber, setHomeworkSessionNumber] = useState<number>(1);
  const [homeworkLessonId, setHomeworkLessonId] = useState<string>("");
  const [availableColumns, setAvailableColumns] = useState<AvailableColumnDto[]>([]);
  const [gradingMode, setGradingMode] = useState<HomeworkGradingMode>("ENCOURAGING");
  const [hasLoadedGradingMode, setHasLoadedGradingMode] = useState(false);

  const isCheckpointTarget = lessonKind === "CHECKPOINT";
  const sessionNumber = isCheckpointTarget ? (stage === 1 ? 5 : 9) : homeworkSessionNumber;
  const sessionId = `${normalizedClass}_SESS_${String(sessionNumber).padStart(2, "0")}`;
  const activeLessonId = isCheckpointTarget ? "" : homeworkLessonId;

  const panelRootRef = useRef<HTMLDivElement | null>(null);

  // Rubric state
  const [showRubricEditor, setShowRubricEditor] = useState(false);
  const [rubric, setRubric] = useState<GradingRubricDto | null>(null);
  const [courseCode, setCourseCode] = useState("");
  const [datasetFiles, setDatasetFiles] = useState<string[]>([]);
  const [rubricTitle, setRubricTitle] = useState("");
  const [rubricPrompt, setRubricPrompt] = useState("");
  const [rubricCriteria, setRubricCriteria] = useState<RubricCriterion[]>([]);
  const [promptImages, setPromptImages] = useState<Array<{ name: string; dataUrl: string }>>([]);
  const [pendingDatasetFile, setPendingDatasetFile] = useState<{
    fileName: string;
    base64Data: string;
  } | null>(null);

  // Submissions state
  const [columnInfo, setColumnInfo] = useState<ColumnInfoDto | null>(null);
  const [submissions, setSubmissions] = useState<SubmissionItemDto[]>([]);
  const [absentStudents, setAbsentStudents] = useState<AbsentStudentDto[]>([]);
  const [expandedSubIds, setExpandedSubIds] = useState<Record<string, boolean>>({});
  const [noteEdits, setNoteEdits] = useState<Record<string, string>>({});
  const [overrideEdits, setOverrideEdits] = useState<Record<string, string>>({});
  const [decisionEdits, setDecisionEdits] = useState<Record<string, "GRADE" | "REDO">>({});
  const [dirtySubIds, setDirtySubIds] = useState<Record<string, boolean>>({});
  const [savingDraftSubIds, setSavingDraftSubIds] = useState<Record<string, boolean>>({});

  // Busy & Banner state
  const [isLoadingData, setIsLoadingData] = useState(false);
  const [isGeneratingRubric, setIsGeneratingRubric] = useState(false);
  const [isSavingRubric, setIsSavingRubric] = useState(false);
  const [isDownloadingAndGrading, setIsDownloadingAndGrading] = useState(false);
  const [isApprovingAll, setIsApprovingAll] = useState(false);
  const [isSavingLms, setIsSavingLms] = useState(false);
  const [isApprovingAndSavingLms, setIsApprovingAndSavingLms] = useState(false);
  const [isReverifyingLms, setIsReverifyingLms] = useState(false);
  const [busySubId, setBusySubId] = useState<string | null>(null);
  const [singleGradingSubId, setSingleGradingSubId] = useState<string | null>(null);
  const [openingFileSubId, setOpeningFileSubId] = useState<string | null>(null);
  const [approvingManualSubId, setApprovingManualSubId] = useState<string | null>(null);
  const [banner, setBanner] = useState<{
    type: "success" | "error" | "info";
    text: string;
  } | null>(null);
  const [orphanedUnsavedDrafts, setOrphanedUnsavedDrafts] = useState<
    Record<string, OrphanedUnsavedDraft>
  >({});

  const activeScopeRef = useRef("");
  const lastLoadedScopeRef = useRef("");
  const submissionsRef = useRef<SubmissionItemDto[]>([]);
  const noteEditsRef = useRef<Record<string, string>>({});
  const overrideEditsRef = useRef<Record<string, string>>({});
  const decisionEditsRef = useRef<Record<string, "GRADE" | "REDO">>({});
  const dirtySubIdsRef = useRef<Record<string, boolean>>({});
  const orphanedUnsavedDraftsRef = useRef<Record<string, OrphanedUnsavedDraft>>({});
  const rubricRef = useRef<GradingRubricDto | null>(null);
  const rubricTitleRef = useRef("");
  const rubricPromptRef = useRef("");
  const rubricCriteriaRef = useRef<RubricCriterion[]>([]);
  const showRubricEditorRef = useRef(false);
  const rubricDirtyRef = useRef(false);
  const promptImagesRef = useRef<Array<{ name: string; dataUrl: string }>>([]);
  const pendingDatasetFileRef = useRef<{ fileName: string; base64Data: string } | null>(null);
  submissionsRef.current = submissions;
  noteEditsRef.current = noteEdits;
  overrideEditsRef.current = overrideEdits;
  decisionEditsRef.current = decisionEdits;
  dirtySubIdsRef.current = dirtySubIds;
  orphanedUnsavedDraftsRef.current = orphanedUnsavedDrafts;
  rubricRef.current = rubric;
  rubricTitleRef.current = rubricTitle;
  rubricPromptRef.current = rubricPrompt;
  rubricCriteriaRef.current = rubricCriteria;
  showRubricEditorRef.current = showRubricEditor;
  promptImagesRef.current = promptImages;
  pendingDatasetFileRef.current = pendingDatasetFile;

  const loadSeqRef = useRef(0);
  const draftSeqRef = useRef(1);
  const clientSessionIdRef = useRef<string>(
    `hw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
  );
  const latestSubDraftSeqRef = useRef<Record<string, number>>({});
  const latestKnownDraftVersionRef = useRef<Record<string, number>>({});
  const localEditSeqRef = useRef<Record<string, number>>({});
  const pendingDraftPromisesRef = useRef<Record<string, Promise<SubmissionItemDto | null>>>({});
  const suppressBlurSaveRef = useRef<Record<string, boolean>>({});
  const inFlightApproveSaveRef = useRef<string | null>(null);
  const approveSaveOpSeqRef = useRef(0);

  const bumpLocalEditSeq = (subId: string) => {
    localEditSeqRef.current[subId] = (localEditSeqRef.current[subId] ?? 0) + 1;
  };

  const syncLoadedDraftMeta = (rows: SubmissionItemDto[], preservedSubIds?: Set<string>) => {
    let maxServerDraftSeq = 0;
    for (const r of rows) {
      const keepLocalKnownVersion =
        Boolean(preservedSubIds?.has(r.submissionId)) &&
        typeof latestKnownDraftVersionRef.current[r.submissionId] === "number" &&
        latestKnownDraftVersionRef.current[r.submissionId] >= 1;
      if (!keepLocalKnownVersion) {
        latestKnownDraftVersionRef.current[r.submissionId] =
          typeof r.draftVersion === "number" &&
          Number.isFinite(r.draftVersion) &&
          r.draftVersion >= 1
            ? Math.floor(r.draftVersion)
            : 1;
      }
      if (
        typeof r.draftSeq === "number" &&
        Number.isFinite(r.draftSeq) &&
        r.draftSeq > maxServerDraftSeq
      ) {
        maxServerDraftSeq = Math.floor(r.draftSeq);
      }
    }
    if (maxServerDraftSeq > 0) {
      draftSeqRef.current = Math.max(draftSeqRef.current, maxServerDraftSeq);
    }
  };

  const currentScopeKey = `${normalizedClass}::${lessonKind}::${sessionNumber}::${activeLessonId}`;
  activeScopeRef.current = currentScopeKey;

  const syncRubricToEditor = (
    r: GradingRubricDto | null,
    targetKind: "CHECKPOINT" | "HOMEWORK",
    targetStage: 1 | 2,
    targetSessNum: number
  ) => {
    if (r) {
      setRubric(r);
      setRubricTitle(r.assignmentTitle || "");
      setRubricPrompt(r.assignmentPrompt || "");
      setRubricCriteria(
        Array.isArray(r.criteria)
          ? r.criteria.map((c) => ({ ...c, maxPoints: Math.round(Number(c.maxPoints) || 0) }))
          : []
      );
      setShowRubricEditor(false);
    } else {
      setRubric(null);
      setRubricTitle(
        targetKind === "HOMEWORK"
          ? `Bài tập về nhà Buổi ${targetSessNum} (BTVN ${targetSessNum})`
          : `Bài kiểm tra định kỳ lần ${targetStage} (Checkpoint ${targetStage})`
      );
      setRubricPrompt("");
      setRubricCriteria([
        {
          criterionId: "CRIT_01",
          name: "Đọc & làm sạch dữ liệu / Khởi tạo đúng yêu cầu",
          maxPoints: 25,
          description: "Đọc dữ liệu đầu vào và tiền xử lý hợp lý trước khi giải quyết bài toán.",
          expectedSnippetOrConcept: "",
        },
        {
          criterionId: "CRIT_02",
          name: "Yêu cầu thực hành số 1",
          maxPoints: 25,
          description: "Giải quyết đúng logic và kết quả câu 1.",
          expectedSnippetOrConcept: "",
        },
        {
          criterionId: "CRIT_03",
          name: "Yêu cầu thực hành số 2",
          maxPoints: 25,
          description: "Giải quyết đúng logic và kết quả câu 2.",
          expectedSnippetOrConcept: "",
        },
        {
          criterionId: "CRIT_04",
          name: "Yêu cầu thực hành số 3 & Trình bày kết quả",
          maxPoints: 25,
          description: "Giải quyết đúng câu 3 và in/hiển thị rõ kết quả.",
          expectedSnippetOrConcept: "",
        },
      ]);
      setShowRubricEditor(true);
    }
  };

  const loadPanelData = async (
    targetClass: string,
    targetKind: "CHECKPOINT" | "HOMEWORK" = lessonKind,
    targetStage: 1 | 2 = stage,
    targetSessNumOverride?: number,
    targetLessonIdOverride?: string,
    refreshOptions?: {
      preserveUnsavedEdits?: boolean;
      forceDiscardUnsavedEdits?: boolean;
      resetSubIds?: string[];
    }
  ): Promise<LoadPanelDataResult> => {
    const emptyResult: LoadPanelDataResult = {
      loaded: false,
      submissionsLoaded: false,
      preservedInListIds: [],
      preservedOrphanIds: [],
    };
    if (!targetClass || isRoboticsClassCodePure(targetClass)) return emptyResult;
    const targetSessNum =
      targetKind === "CHECKPOINT"
        ? targetStage === 1
          ? 5
          : 9
        : targetSessNumOverride ?? homeworkSessionNumber;
    const targetLessonId =
      targetKind === "CHECKPOINT" ? "" : targetLessonIdOverride ?? homeworkLessonId;
    const targetSessId = `${targetClass}_SESS_${String(targetSessNum).padStart(2, "0")}`;
    const expectedScope = `${targetClass}::${targetKind}::${targetSessNum}::${targetLessonId}`;
    const mySeq = ++loadSeqRef.current;

    setIsLoadingData(true);
    try {
      const subQuery = new URLSearchParams({
        classId: targetClass,
        sessionId: targetSessId,
        lessonKind: targetKind,
      });
      if (targetLessonId) {
        subQuery.set("lessonId", targetLessonId);
      }

      const [rubricRes, subRes] = await Promise.all([
        fetch(
          `/api/homework-grader/rubric-ai?classCode=${encodeURIComponent(
            targetClass
          )}&sessionNumber=${targetSessNum}&lessonKind=${encodeURIComponent(targetKind)}`
        ),
        fetch(`/api/homework-grader/submissions?${subQuery.toString()}`),
      ]);

      const [rubricJson, subJson] = await Promise.all([
        rubricRes.json().catch(() => null),
        subRes.json().catch(() => null),
      ]);

      if (activeScopeRef.current !== expectedScope || loadSeqRef.current !== mySeq) {
        return emptyResult;
      }

      const canPreserveSameScope =
        refreshOptions?.preserveUnsavedEdits !== false &&
        !refreshOptions?.forceDiscardUnsavedEdits &&
        lastLoadedScopeRef.current === expectedScope;

      if (rubricRes.ok && rubricJson?.success && rubricJson.data) {
        setCourseCode(rubricJson.data.courseCode || "");
        setDatasetFiles(
          Array.isArray(rubricJson.data.datasetFiles) ? rubricJson.data.datasetFiles : []
        );
        const incomingRubric: GradingRubricDto | null = rubricJson.data.rubric || null;
        const hasLocalRubricWork =
          canPreserveSameScope &&
          (Boolean(showRubricEditorRef.current) ||
            hasUnsavedRubricEdits({
              savedRubric: rubricRef.current,
              rubricTitle: rubricTitleRef.current,
              rubricPrompt: rubricPromptRef.current,
              rubricCriteria: rubricCriteriaRef.current,
              showRubricEditor: showRubricEditorRef.current,
              rubricDirty: rubricDirtyRef.current,
              hasPendingRubricAttachments:
                promptImagesRef.current.length > 0 || Boolean(pendingDatasetFileRef.current),
            }));
        if (hasLocalRubricWork) {
          // Preserve open rubric editor & all unsaved rubric edits on same-scope reloads!
          if (!rubricRef.current && incomingRubric) {
            setRubric(incomingRubric);
          }
        } else {
          rubricDirtyRef.current = false;
          if (
            refreshOptions?.forceDiscardUnsavedEdits ||
            refreshOptions?.preserveUnsavedEdits === false
          ) {
            promptImagesRef.current = [];
            pendingDatasetFileRef.current = null;
            setPromptImages([]);
            setPendingDatasetFile(null);
          }
          syncRubricToEditor(incomingRubric, targetKind, targetStage, targetSessNum);
        }
      } else if (!rubricRes.ok || rubricJson?.error) {
        setBanner({
          type: "error",
          text: rubricJson?.error || "Không thể tải lại Barem chấm điểm từ máy chủ.",
        });
      }

      const preservedInListIds: string[] = [];
      const preservedOrphanIds: string[] = [];
      let submissionsLoaded = false;
      let submissionsError: string | undefined;

      if (subRes.ok && subJson?.success && subJson.data) {
        submissionsLoaded = true;
        const rows: SubmissionItemDto[] = Array.isArray(subJson.data.submissions)
          ? subJson.data.submissions
          : [];
        const returnedSubIdSet = new Set(rows.map((r) => r.submissionId));
        const resetSubIdSet = new Set(refreshOptions?.resetSubIds || []);
        const prevSubById = new Map(submissionsRef.current.map((s) => [s.submissionId, s]));
        const prevOrphans = canPreserveSameScope ? orphanedUnsavedDraftsRef.current : {};
        const preservedSubIds = new Set<string>();

        const nextNotes: Record<string, string> = {};
        const nextOverrides: Record<string, string> = {};
        const nextDecisions: Record<string, "GRADE" | "REDO"> = {};
        const nextDirty: Record<string, boolean> = {};
        const nextOrphans: Record<string, OrphanedUnsavedDraft> = {};

        for (const r of rows) {
          const serverNote = htmlToEditableText(r.feedbackHtml);
          const serverOverride =
            typeof r.teacherOverrideScore === "number" && Number.isFinite(r.teacherOverrideScore)
              ? String(r.teacherOverrideScore)
              : "";
          const serverDecision: "GRADE" | "REDO" =
            targetKind === "HOMEWORK" && r.decision === "REDO" ? "REDO" : "GRADE";

          const prevRow = prevSubById.get(r.submissionId);
          const matchingPrevOrphan =
            prevOrphans[r.submissionId]?.scopeKey === expectedScope
              ? prevOrphans[r.submissionId]
              : undefined;
          const shouldPreserveRow =
            canPreserveSameScope &&
            !resetSubIdSet.has(r.submissionId) &&
            (Boolean(matchingPrevOrphan) ||
              (Boolean(prevRow) &&
                hasUnsavedLocalEditsForRow({
                  row: prevRow!,
                  isCheckpointTarget: targetKind === "CHECKPOINT",
                  overrideEdits: overrideEditsRef.current,
                  noteEdits: noteEditsRef.current,
                  decisionEdits: decisionEditsRef.current,
                  dirtySubIds: dirtySubIdsRef.current,
                  pendingDraftSubIds: pendingDraftPromisesRef.current,
                })));

          if (shouldPreserveRow) {
            preservedSubIds.add(r.submissionId);
            preservedInListIds.push(r.submissionId);
            nextNotes[r.submissionId] = Object.prototype.hasOwnProperty.call(
              noteEditsRef.current,
              r.submissionId
            )
              ? noteEditsRef.current[r.submissionId]
              : matchingPrevOrphan?.note ?? serverNote;
            nextOverrides[r.submissionId] = Object.prototype.hasOwnProperty.call(
              overrideEditsRef.current,
              r.submissionId
            )
              ? overrideEditsRef.current[r.submissionId]
              : matchingPrevOrphan?.score ?? serverOverride;
            nextDecisions[r.submissionId] =
              decisionEditsRef.current[r.submissionId] ??
              matchingPrevOrphan?.decision ??
              serverDecision;
            nextDirty[r.submissionId] = true;
          } else {
            nextNotes[r.submissionId] = serverNote;
            nextOverrides[r.submissionId] = serverOverride;
            nextDecisions[r.submissionId] = serverDecision;
          }
        }

        // Preserve unsaved local drafts for rows that disappeared from the reload response
        // keyed strictly by (expectedScope, submissionId) — NEVER auto-attaching to any other row!
        if (canPreserveSameScope) {
          for (const [prevSubId, prevRow] of prevSubById.entries()) {
            if (returnedSubIdSet.has(prevSubId) || resetSubIdSet.has(prevSubId)) continue;
            const hasUnsaved = hasUnsavedLocalEditsForRow({
              row: prevRow,
              isCheckpointTarget: targetKind === "CHECKPOINT",
              overrideEdits: overrideEditsRef.current,
              noteEdits: noteEditsRef.current,
              decisionEdits: decisionEditsRef.current,
              dirtySubIds: dirtySubIdsRef.current,
              pendingDraftSubIds: pendingDraftPromisesRef.current,
            });
            if (!hasUnsaved) continue;
            const prevOverrideFallback =
              typeof prevRow.teacherOverrideScore === "number" &&
              Number.isFinite(prevRow.teacherOverrideScore)
                ? String(prevRow.teacherOverrideScore)
                : "";
            const keptOverride = Object.prototype.hasOwnProperty.call(
              overrideEditsRef.current,
              prevSubId
            )
              ? overrideEditsRef.current[prevSubId]
              : prevOverrideFallback;
            const keptNote = Object.prototype.hasOwnProperty.call(noteEditsRef.current, prevSubId)
              ? noteEditsRef.current[prevSubId]
              : htmlToEditableText(prevRow.feedbackHtml);
            const keptDecision: "GRADE" | "REDO" =
              decisionEditsRef.current[prevSubId] ??
              (targetKind === "HOMEWORK" && prevRow.decision === "REDO" ? "REDO" : "GRADE");

            preservedSubIds.add(prevSubId);
            preservedOrphanIds.push(prevSubId);
            nextOverrides[prevSubId] = keptOverride;
            nextNotes[prevSubId] = keptNote;
            nextDecisions[prevSubId] = keptDecision;
            nextDirty[prevSubId] = true;
            nextOrphans[prevSubId] = {
              scopeKey: expectedScope,
              classId: targetClass,
              sessionId: targetSessId,
              lessonId: targetLessonId,
              submissionId: prevSubId,
              studentId: prevRow.studentId,
              fullName: prevRow.fullName || prevRow.studentId,
              score: keptOverride,
              note: keptNote,
              decision: keptDecision,
              savedAtIso: new Date().toISOString(),
            };
          }

          // Carry forward any previously orphaned drafts in this exact scope if still absent
          for (const [orphanSubId, existingOrphan] of Object.entries(prevOrphans)) {
            if (
              existingOrphan.scopeKey !== expectedScope ||
              returnedSubIdSet.has(orphanSubId) ||
              resetSubIdSet.has(orphanSubId) ||
              nextOrphans[orphanSubId]
            ) {
              continue;
            }
            const keptOverride = Object.prototype.hasOwnProperty.call(
              overrideEditsRef.current,
              orphanSubId
            )
              ? overrideEditsRef.current[orphanSubId]
              : existingOrphan.score;
            const keptNote = Object.prototype.hasOwnProperty.call(noteEditsRef.current, orphanSubId)
              ? noteEditsRef.current[orphanSubId]
              : existingOrphan.note;
            const keptDecision: "GRADE" | "REDO" =
              decisionEditsRef.current[orphanSubId] ?? existingOrphan.decision;

            preservedSubIds.add(orphanSubId);
            preservedOrphanIds.push(orphanSubId);
            nextOverrides[orphanSubId] = keptOverride;
            nextNotes[orphanSubId] = keptNote;
            nextDecisions[orphanSubId] = keptDecision;
            nextDirty[orphanSubId] = true;
            nextOrphans[orphanSubId] = {
              ...existingOrphan,
              score: keptOverride,
              note: keptNote,
              decision: keptDecision,
            };
          }
        }

        syncLoadedDraftMeta(rows, preservedSubIds);
        lastLoadedScopeRef.current = expectedScope;
        submissionsRef.current = rows;
        noteEditsRef.current = nextNotes;
        overrideEditsRef.current = nextOverrides;
        decisionEditsRef.current = nextDecisions;
        dirtySubIdsRef.current = nextDirty;
        orphanedUnsavedDraftsRef.current = nextOrphans;
        setSubmissions(rows);
        setAbsentStudents(
          Array.isArray(subJson.data.absentOrUnsubmittedStudents)
            ? subJson.data.absentOrUnsubmittedStudents
            : []
        );
        setColumnInfo(subJson.data.columnInfo || null);
        if (Array.isArray(subJson.data.availableColumns)) {
          setAvailableColumns(subJson.data.availableColumns);
        }
        setNoteEdits(nextNotes);
        setOverrideEdits(nextOverrides);
        setDecisionEdits(nextDecisions);
        setDirtySubIds(nextDirty);
        setOrphanedUnsavedDrafts(nextOrphans);
      } else {
        submissionsError =
          String(subJson?.error || "").trim() ||
          (!subRes.ok
            ? `Máy chủ trả lỗi HTTP ${subRes.status} khi tải danh sách bài nộp.`
            : "Không tải được danh sách bài nộp mới từ máy chủ.");
        setBanner({ type: "error", text: submissionsError });
      }
      return {
        loaded: true,
        submissionsLoaded,
        submissionsError,
        preservedInListIds,
        preservedOrphanIds,
      };
    } catch (err: any) {
      const errMsg = err instanceof Error ? err.message : "Lỗi tải dữ liệu chấm bài.";
      if (activeScopeRef.current === expectedScope) {
        setBanner({
          type: "error",
          text: errMsg,
        });
      }
      return {
        loaded: false,
        submissionsLoaded: false,
        submissionsError: errMsg,
        preservedInListIds: [],
        preservedOrphanIds: [],
      };
    } finally {
      if (activeScopeRef.current === expectedScope && loadSeqRef.current === mySeq) {
        setIsLoadingData(false);
      }
    }
  };

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(GRADING_MODE_STORAGE_KEY);
      if (saved === "STRICT" || saved === "ENCOURAGING") {
        setGradingMode(saved);
      }
    } catch {
      // Ignore storage access errors in restricted contexts
    } finally {
      setHasLoadedGradingMode(true);
    }
  }, []);

  useEffect(() => {
    if (!hasLoadedGradingMode) return;
    try {
      window.localStorage.setItem(GRADING_MODE_STORAGE_KEY, gradingMode);
    } catch {
      // Ignore storage quota/access errors
    }
  }, [gradingMode, hasLoadedGradingMode]);

  useEffect(() => {
    if (!externalTarget || !externalTarget.seq) return;
    setIsOpen(true);
    if (externalTarget.kind === "CHECKPOINT") {
      setLessonKind("CHECKPOINT");
      setStage(externalTarget.stage === 2 || externalTarget.sessionNumber === 9 ? 2 : 1);
      setHomeworkLessonId("");
    } else {
      setLessonKind("HOMEWORK");
      setHomeworkSessionNumber(Math.max(1, Number(externalTarget.sessionNumber) || 1));
      setHomeworkLessonId(String(externalTarget.lessonId || ""));
    }
    setTimeout(() => {
      panelRootRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 60);
  }, [externalTarget?.seq]);

  useEffect(() => {
    setAvailableColumns([]);
    setHomeworkLessonId("");
    if (lessonKind === "HOMEWORK") {
      setLessonKind("CHECKPOINT");
      setStage(1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [normalizedClass]);

  // Effect 1: Scope-change reset ONLY (never triggered by collapsing/reopening `isOpen` on the same scope!)
  useEffect(() => {
    setBanner(null);
    setRubric(null);
    rubricRef.current = null;
    setDatasetFiles([]);
    setSubmissions([]);
    setAbsentStudents([]);
    setColumnInfo(null);
    setPromptImages([]);
    setPendingDatasetFile(null);
    promptImagesRef.current = [];
    pendingDatasetFileRef.current = null;
    setExpandedSubIds({});
    setNoteEdits({});
    setOverrideEdits({});
    setDecisionEdits({});
    setDirtySubIds({});
    setOrphanedUnsavedDrafts({});
    submissionsRef.current = [];
    orphanedUnsavedDraftsRef.current = {};
    dirtySubIdsRef.current = {};
    overrideEditsRef.current = {};
    noteEditsRef.current = {};
    decisionEditsRef.current = {};
    setSavingDraftSubIds({});
    rubricDirtyRef.current = false;
    lastLoadedScopeRef.current = "";
    pendingDraftPromisesRef.current = {};
    suppressBlurSaveRef.current = {};
    inFlightApproveSaveRef.current = null;
    latestSubDraftSeqRef.current = {};
    latestKnownDraftVersionRef.current = {};
    localEditSeqRef.current = {};
    setIsLoadingData(false);
    setIsGeneratingRubric(false);
    setIsSavingRubric(false);
    setIsDownloadingAndGrading(false);
    setIsApprovingAll(false);
    setIsSavingLms(false);
    setIsApprovingAndSavingLms(false);
    setBusySubId(null);
    setSingleGradingSubId(null);
    setOpeningFileSubId(null);
    setApprovingManualSubId(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [normalizedClass, lessonKind, stage, homeworkSessionNumber, homeworkLessonId, isRobotics]);

  // Effect 2: Load data when panel is open and the current scope has not been loaded yet.
  // Reopening the SAME already-loaded scope preserves all unsaved drafts, orphaned recovery items, and rubric edits!
  useEffect(() => {
    if (!isOpen || !normalizedClass || isRobotics) return;
    if (lastLoadedScopeRef.current === currentScopeKey) {
      return;
    }
    void loadPanelData(
      normalizedClass,
      lessonKind,
      stage,
      homeworkSessionNumber,
      homeworkLessonId
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, normalizedClass, lessonKind, stage, homeworkSessionNumber, homeworkLessonId, isRobotics]);

  const criteriaPointsSum = rubricCriteria.reduce(
    (sum, c) => sum + (Number.isFinite(Number(c.maxPoints)) ? Math.round(Number(c.maxPoints)) : 0),
    0
  );

  const handlePromptImagesChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []).slice(0, 3);
    e.target.value = "";
    if (files.length === 0) return;
    try {
      const converted = await Promise.all(
        files.map(async (f) => ({
          name: f.name,
          dataUrl: await readFileAsDataUrl(f),
        }))
      );
      setPromptImages((prev) => [...prev, ...converted].slice(0, 3));
      rubricDirtyRef.current = true;
    } catch (err: any) {
      setBanner({ type: "error", text: err?.message || "Lỗi đọc ảnh đề bài." });
    }
  };

  const handleDatasetFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const dataUrl = await readFileAsDataUrl(file);
      setPendingDatasetFile({
        fileName: file.name,
        base64Data: dataUrl,
      });
      rubricDirtyRef.current = true;
    } catch (err: any) {
      setBanner({ type: "error", text: err?.message || "Lỗi đọc tệp dataset mẫu." });
    }
  };

  const handleGenerateAiRubric = async () => {
    if (!rubricPrompt.trim() && promptImages.length === 0) {
      setBanner({
        type: "error",
        text: "Vui lòng nhập nội dung đề bài hoặc tải lên ít nhất 1 ảnh chụp đề bài để AI tạo Barem.",
      });
      return;
    }
    const scopeAtStart = currentScopeKey;
    setIsGeneratingRubric(true);
    setBanner({ type: "info", text: "Đang phân tích đề bài và tạo Barem 100 điểm chuẩn..." });
    try {
      const res = await fetch("/api/homework-grader/rubric-ai", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "ai",
          classCode: normalizedClass,
          sessionNumber,
          lessonKind,
          assignmentTitle: rubricTitle,
          assignmentPrompt: rubricPrompt,
          images: promptImages.map((img) => img.dataUrl),
          datasetFile: pendingDatasetFile || undefined,
        }),
      });
      const json = await res.json();
      if (activeScopeRef.current !== scopeAtStart) return;
      if (!res.ok || !json?.success) {
        setBanner({ type: "error", text: json?.error || "AI tạo Barem thất bại." });
        return;
      }
      const saved: GradingRubricDto = json.data.rubric;
      rubricDirtyRef.current = false;
      setRubric(saved);
      setRubricTitle(saved.assignmentTitle);
      setRubricPrompt(saved.assignmentPrompt);
      setRubricCriteria(saved.criteria);
      setDatasetFiles(json.data.datasetFiles || []);
      setPendingDatasetFile(null);
      setBanner({
        type: "success",
        text: `Đã tạo và lưu Barem '${saved.rubricId}' (tổng 100 điểm, ${saved.criteria.length} tiêu chí).`,
      });
    } catch (err: any) {
      if (activeScopeRef.current === scopeAtStart) {
        setBanner({ type: "error", text: err?.message || "Lỗi kết nối khi tạo Barem AI." });
      }
    } finally {
      if (activeScopeRef.current === scopeAtStart) {
        setIsGeneratingRubric(false);
      }
    }
  };

  const handleSaveManualRubric = async () => {
    if (criteriaPointsSum !== 100) {
      setBanner({
        type: "error",
        text: `Tổng điểm các tiêu chí hiện tại là ${criteriaPointsSum}/100đ. Vui lòng điều chỉnh đúng bằng 100 điểm nguyên.`,
      });
      return;
    }
    const scopeAtStart = currentScopeKey;
    setIsSavingRubric(true);
    try {
      const res = await fetch("/api/homework-grader/rubric-ai", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "save",
          classCode: normalizedClass,
          sessionNumber,
          lessonKind,
          rubricId:
            rubric &&
            doesPanelRubricMatchCurrentScope(
              rubric,
              normalizedClass,
              sessionNumber,
              lessonKind
            )
              ? rubric.rubricId
              : undefined,
          assignmentTitle: rubricTitle,
          assignmentPrompt: rubricPrompt,
          criteria: rubricCriteria.map((c, idx) => ({
            ...c,
            criterionId: c.criterionId || `CRIT_${String(idx + 1).padStart(2, "0")}`,
            maxPoints: Math.round(Number(c.maxPoints) || 0),
          })),
          datasetFile: pendingDatasetFile || undefined,
        }),
      });
      const json = await res.json();
      if (activeScopeRef.current !== scopeAtStart) return;
      if (!res.ok || !json?.success) {
        setBanner({ type: "error", text: json?.error || "Lưu Barem thất bại." });
        return;
      }
      const saved: GradingRubricDto = json.data.rubric;
      rubricDirtyRef.current = false;
      setRubric(saved);
      setDatasetFiles(json.data.datasetFiles || []);
      setPendingDatasetFile(null);
      setShowRubricEditor(false);
      setBanner({
        type: "success",
        text: `Đã lưu Barem chấm điểm '${saved.rubricId}' (100/100 điểm).`,
      });
    } catch (err: any) {
      if (activeScopeRef.current === scopeAtStart) {
        setBanner({ type: "error", text: err?.message || "Lỗi lưu Barem." });
      }
    } finally {
      if (activeScopeRef.current === scopeAtStart) {
        setIsSavingRubric(false);
      }
    }
  };

  const buildSubmissionVersionPayload = (sub: SubmissionItemDto) => ({
    fileHash: sub.fileHash,
    ...(sub.submissionVersionToken
      ? { submissionVersionToken: sub.submissionVersionToken }
      : {}),
    ...(sub.lmsSubmittedCount !== undefined
      ? { lmsSubmittedCount: sub.lmsSubmittedCount }
      : {}),
    ...(sub.lmsSubmittedAt !== undefined ? { lmsSubmittedAt: sub.lmsSubmittedAt } : {}),
    ...(sub.lmsAttachmentsFingerprint !== undefined
      ? { lmsAttachmentsFingerprint: sub.lmsAttachmentsFingerprint }
      : {}),
  });

  const saveDraftForSubmission = async (
    sub: SubmissionItemDto,
    nextOverrideRaw?: string,
    nextNotePlain?: string,
    nextCriteria?: CriterionGradeDto[],
    nextDecisionOverride?: "GRADE" | "REDO"
  ): Promise<SubmissionItemDto | null> => {
    if (isRowReconciliationLocked(sub)) {
      setDirtySubIds((prev) => {
        if (!prev[sub.submissionId]) return prev;
        const next = { ...prev };
        delete next[sub.submissionId];
        return next;
      });
      return sub;
    }
    const existingPending = pendingDraftPromisesRef.current[sub.submissionId];
    const seq = ++draftSeqRef.current;
    latestSubDraftSeqRef.current[sub.submissionId] = seq;

    const runSave = async (): Promise<SubmissionItemDto | null> => {
      if (existingPending) {
        await existingPending.catch(() => null);
      }
      const scopeAtStart = currentScopeKey;
      const latestSub =
        submissionsRef.current.find((item) => item.submissionId === sub.submissionId) || sub;
      const effectiveDecision: "GRADE" | "REDO" =
        isCheckpointTarget || latestSub.parseStatus === "PARSE_ERROR"
          ? "GRADE"
          : nextDecisionOverride ??
            decisionEditsRef.current[latestSub.submissionId] ??
            latestSub.decision ??
            "GRADE";
      const overrideStr =
        nextOverrideRaw !== undefined
          ? nextOverrideRaw.trim()
          : (overrideEditsRef.current[latestSub.submissionId] ?? "").trim();
      let parsedOverride: number | null = null;
      if (overrideStr !== "") {
        const n = Number(overrideStr);
        const requiresInteger =
          isCheckpointTarget ||
          latestSub.parseStatus === "PARSE_ERROR" ||
          effectiveDecision === "GRADE";
        if (
          !Number.isFinite(n) ||
          n < 0 ||
          n > 100 ||
          (requiresInteger && !Number.isInteger(n))
        ) {
          setBanner({
            type: "error",
            text: requiresInteger
              ? `Điểm chốt của '${latestSub.fullName}' bắt buộc là số nguyên từ 0 đến 100.`
              : `Điểm chốt của '${latestSub.fullName}' phải nằm trong khoảng 0 đến 100.`,
          });
          return null;
        }
        parsedOverride = requiresInteger ? n : Math.round(n * 100) / 100;
      }

      const noteText =
        nextNotePlain !== undefined
          ? nextNotePlain
          : noteEditsRef.current[latestSub.submissionId] ??
            htmlToEditableText(latestSub.feedbackHtml);
      const nextHtml =
        noteText.trim() === htmlToEditableText(latestSub.feedbackHtml).trim() &&
        latestSub.feedbackHtml
          ? latestSub.feedbackHtml
          : editableTextToSafeHtml(noteText);

      const shouldIncludeCriteria =
        nextCriteria !== undefined || latestSub.criteriaGrades.length > 0;
      const expectedDraftVersion =
        latestKnownDraftVersionRef.current[latestSub.submissionId] ??
        latestSub.draftVersion ??
        1;
      const draftPayload: Record<string, unknown> = {
        classId: normalizedClass,
        sessionId,
        lessonId: columnInfo?.lessonId || activeLessonId || undefined,
        lessonKind,
        studentId: latestSub.studentId,
        submissionId: latestSub.submissionId,
        originalFileName: latestSub.originalFileName,
        ...buildSubmissionVersionPayload(latestSub),
        clientSessionId: clientSessionIdRef.current,
        expectedDraftVersion,
        rubric: rubric || undefined,
        teacherOverrideScore: parsedOverride,
        decision: effectiveDecision,
        feedbackHtml: nextHtml,
        draftSeq: seq,
      };
      if (shouldIncludeCriteria) {
        draftPayload.criteriaGrades = nextCriteria ?? latestSub.criteriaGrades;
      }

      const res = await fetch("/api/homework-grader/submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draftPayload),
      });
      const json = await res.json().catch(() => null);
      if (activeScopeRef.current !== scopeAtStart) return null;
      if (!res.ok || !json?.success) {
        // If a newer local save from this tab is already queued behind this one,
        // settle immediately with `null` (never await the newer promise, which awaits this one!)
        // so the queued save unblocks immediately without circular deadlock or stale banner noise.
        const hasNewerLocalSave =
          Boolean(json?.staleIgnored) &&
          (latestSubDraftSeqRef.current[sub.submissionId] ?? 0) > seq;
        if (hasNewerLocalSave) {
          return null;
        }
        setBanner({
          type: "error",
          text: json?.error || `Không thể lưu nháp bài của '${sub.fullName}'.`,
        });
        return null;
      }

      const updatedDb = json.data;
      if (
        typeof updatedDb?.draftVersion === "number" &&
        Number.isFinite(updatedDb.draftVersion) &&
        updatedDb.draftVersion >= 1
      ) {
        latestKnownDraftVersionRef.current[sub.submissionId] = Math.floor(
          updatedDb.draftVersion
        );
      }
      let parsedCriteria: CriterionGradeDto[] = sub.criteriaGrades;
      try {
        parsedCriteria = JSON.parse(updatedDb.criteriaGradesJson || "[]");
      } catch {}

      const merged: SubmissionItemDto = {
        ...latestSub,
        ...updatedDb,
        criteriaGrades: parsedCriteria,
      };

      submissionsRef.current = submissionsRef.current.map((item) =>
        item.submissionId === sub.submissionId ? merged : item
      );
      setSubmissions((prev) =>
        prev.map((item) => (item.submissionId === sub.submissionId ? merged : item))
      );
      if ((latestSubDraftSeqRef.current[sub.submissionId] ?? 0) === seq) {
        const nextDirtyRef = { ...dirtySubIdsRef.current };
        delete nextDirtyRef[sub.submissionId];
        dirtySubIdsRef.current = nextDirtyRef;
      }
      setDirtySubIds((prev) => {
        const next = { ...prev };
        delete next[sub.submissionId];
        return next;
      });
      return merged;
    };

    const p = runSave();
    pendingDraftPromisesRef.current[sub.submissionId] = p;
    setSavingDraftSubIds((prev) =>
      prev[sub.submissionId] ? prev : { ...prev, [sub.submissionId]: true }
    );
    try {
      return await p;
    } finally {
      if (pendingDraftPromisesRef.current[sub.submissionId] === p) {
        delete pendingDraftPromisesRef.current[sub.submissionId];
        setSavingDraftSubIds((prev) => {
          if (!prev[sub.submissionId]) return prev;
          const next = { ...prev };
          delete next[sub.submissionId];
          return next;
        });
      }
    }
  };

  const handleDownloadAndGradeAi = async () => {
    const targetLabel = isCheckpointTarget
      ? `Checkpoint ${stage}`
      : columnInfo?.title || `BTVN Buổi ${sessionNumber}`;
    if (
      !rubric ||
      !doesPanelRubricMatchCurrentScope(rubric, normalizedClass, sessionNumber, lessonKind)
    ) {
      setShowRubricEditor(true);
      setBanner({
        type: "error",
        text: rubric
          ? `Barem hiện tại ('${rubric.rubricId}') không khớp với ${targetLabel} (${lessonKind}). Vui lòng tải lại hoặc lưu Barem đúng buổi trước khi chấm.`
          : `Chưa có Barem 100 điểm cho ${targetLabel}. Vui lòng tải câu hỏi / tạo hoặc lưu Barem trước khi chấm.`,
      });
      return;
    }
    const scopeAtStart = currentScopeKey;
    setIsDownloadingAndGrading(true);
    setBanner({
      type: "info",
      text: `Đang tải toàn bộ bài nộp ${targetLabel} lớp ${normalizedClass}, chạy kiểm chứng Sandbox và chấm nháp AI...`,
    });
    try {
      const res = await fetch("/api/homework-grader/download-and-grade", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId: normalizedClass,
          classCode: normalizedClass,
          sessionId,
          lessonId: columnInfo?.lessonId || activeLessonId || undefined,
          lessonKind,
          rubricId: rubric.rubricId,
          rubric,
          gradingMode,
        }),
      });
      const json = await res.json().catch(() => null);
      if (activeScopeRef.current !== scopeAtStart) return;
      if (!res.ok || !json?.success) {
        setBanner({
          type: "error",
          text: json?.error || "Tải bài & chấm nháp AI thất bại.",
        });
        await loadPanelData(
          normalizedClass,
          lessonKind,
          stage,
          homeworkSessionNumber,
          homeworkLessonId,
          { preserveUnsavedEdits: true }
        );
        return;
      }

      const gradedList: any[] = Array.isArray(json.data?.gradeResults) ? json.data.gradeResults : [];
      const candidateGradedSubIdSet = new Set(
        gradedList
          .filter(
            (g) =>
              Boolean(g?.submissionId) &&
              !g?.staleIgnored &&
              g?.parseStatus !== "PARSE_ERROR" &&
              (g?.status === "WAITING_APPROVAL" ||
                g?.status === "APPROVED" ||
                g?.status === "VERIFIED")
          )
          .map((g) => String(g.submissionId).trim())
          .filter(Boolean)
      );
      // Never force-reset rows with unsaved manual edits during batch AI reload:
      // clean rows automatically sync fresh server results while dirty/failed-save rows stay protected
      // (including rows that disappeared from the reload response, saved separately as orphaned drafts).
      const reloadSummary = await loadPanelData(
        normalizedClass,
        lessonKind,
        stage,
        homeworkSessionNumber,
        homeworkLessonId,
        {
          preserveUnsavedEdits: true,
        }
      );
      if (activeScopeRef.current !== scopeAtStart) return;

      // Compute preservation notice STRICTLY from verified POST-RELOAD state!
      const verifiedPreservedInListIds = reloadSummary.submissionsLoaded
        ? reloadSummary.preservedInListIds.filter(
            (id) =>
              candidateGradedSubIdSet.has(id) &&
              Boolean(dirtySubIdsRef.current[id]) &&
              (Object.prototype.hasOwnProperty.call(overrideEditsRef.current, id) ||
                Object.prototype.hasOwnProperty.call(noteEditsRef.current, id))
          )
        : [];
      const verifiedPreservedOrphanIds = reloadSummary.submissionsLoaded
        ? reloadSummary.preservedOrphanIds.filter(
            (id) =>
              Boolean(dirtySubIdsRef.current[id]) &&
              Boolean(orphanedUnsavedDraftsRef.current[id]) &&
              (Object.prototype.hasOwnProperty.call(overrideEditsRef.current, id) ||
                Object.prototype.hasOwnProperty.call(noteEditsRef.current, id))
          )
        : [];
      const totalVerifiedPreserved =
        verifiedPreservedInListIds.length + verifiedPreservedOrphanIds.length;

      const okCount = gradedList.filter(
        (g) =>
          g.status === "WAITING_APPROVAL" ||
          g.status === "APPROVED" ||
          g.status === "PENDING_VERIFICATION" ||
          g.status === "VERIFIED"
      ).length;
      const parseErrCount = gradedList.filter((g) => g.parseStatus === "PARSE_ERROR").length;
      const failedItems = gradedList.filter(
        (g) => g.status === "FAILED" && g.parseStatus !== "PARSE_ERROR"
      );
      const failedCount = failedItems.length;
      if (!reloadSummary.submissionsLoaded) {
        const reloadErrDetail =
          reloadSummary.submissionsError || "không tải được danh sách bài nộp mới từ máy chủ";
        const hasVisibleLocalDrafts =
          submissionsRef.current.some((s) =>
            hasUnsavedLocalEditsForRow({
              row: s,
              isCheckpointTarget,
              overrideEdits: overrideEditsRef.current,
              noteEdits: noteEditsRef.current,
              decisionEdits: decisionEditsRef.current,
              dirtySubIds: dirtySubIdsRef.current,
              pendingDraftSubIds: pendingDraftPromisesRef.current,
            })
          ) || Object.keys(orphanedUnsavedDraftsRef.current).length > 0;
        setBanner({
          type: "error",
          text: `Đã chấm nháp ${okCount} bài trên máy chủ${
            failedCount > 0 ? ` (${failedCount} bài AI chấm lỗi)` : ""
          }, nhưng tải lại danh sách bài nộp bị lỗi (${reloadErrDetail}). Màn hình chưa được cập nhật — vui lòng bấm "Làm mới" trước khi thực hiện bước tiếp theo!${
            hasVisibleLocalDrafts
              ? " Các chỉnh sửa chưa lưu đang hiển thị trên màn hình vẫn được giữ nguyên."
              : ""
          }`,
        });
        return;
      }
      let preservedUnsavedNote = "";
      if (verifiedPreservedInListIds.length > 0 && verifiedPreservedOrphanIds.length > 0) {
        preservedUnsavedNote = ` (Đã giữ nguyên bản nháp tay chưa lưu của ${verifiedPreservedInListIds.length} học viên trong bảng và lưu tạm riêng ${verifiedPreservedOrphanIds.length} bản nháp không còn trong danh sách tải lại.)`;
      } else if (verifiedPreservedInListIds.length > 0) {
        preservedUnsavedNote = ` (Đã giữ nguyên bản nháp tay chưa lưu của ${verifiedPreservedInListIds.length} học viên thay vì ghi đè bằng kết quả AI.)`;
      } else if (verifiedPreservedOrphanIds.length > 0) {
        preservedUnsavedNote = ` (Đã giữ nguyên bản nháp tay chưa lưu của ${verifiedPreservedOrphanIds.length} học viên ở mục Khôi phục riêng vì bài nộp không còn trong danh sách tải lại.)`;
      }
      if (failedCount > 0) {
        const firstErrRaw = String(
          failedItems[0]?.errorMessage || "AI trả về kết quả không hợp lệ."
        ).trim();
        const firstErrShort =
          firstErrRaw.length > 140 ? `${firstErrRaw.slice(0, 140)}…` : firstErrRaw;
        setBanner({
          type: "error",
          text: `Đã chấm nháp ${okCount} bài hợp lệ, nhưng có ${failedCount} bài AI chấm lỗi${
            parseErrCount > 0 ? ` và ${parseErrCount} bài lỗi file` : ""
          } (${firstErrShort}). Bạn có thể bấm "⚡ Chấm riêng" hoặc nhập điểm + nhận xét trực tiếp rồi bấm "Duyệt".${preservedUnsavedNote}`,
        });
      } else {
        setBanner({
          type: totalVerifiedPreserved > 0 ? "info" : "success",
          text: `Đã tải & chấm nháp xong ${okCount} bài hợp lệ${
            parseErrCount > 0 ? ` (${parseErrCount} bài cảnh báo thiếu file code cần kiểm tra tay)` : ""
          }. Giáo viên kiểm tra và bấm Duyệt!${preservedUnsavedNote}`,
        });
      }
    } catch (err: any) {
      if (activeScopeRef.current === scopeAtStart) {
        setBanner({ type: "error", text: err?.message || "Lỗi tải bài & chấm AI." });
      }
    } finally {
      if (activeScopeRef.current === scopeAtStart) {
        setIsDownloadingAndGrading(false);
      }
    }
  };

  const handleApproveSingle = async (
    subArg: SubmissionItemDto,
    internalOpts?: {
      manageBusyExternally?: boolean;
      expectedScopeKey?: string;
      opToken?: string;
    }
  ): Promise<{ ok: true; updated: SubmissionItemDto } | { ok: false }> => {
    const sub =
      submissionsRef.current.find((item) => item.submissionId === subArg.submissionId) || subArg;
    if (isRowReconciliationLocked(sub)) {
      setBanner({
        type: "info",
        text: `Bài của '${sub.fullName}' đã gửi điểm lên LMS và đang khóa đối chiếu chỉ-đọc. Bấm "🔍 Đối chiếu LMS" để xác thực.`,
      });
      return { ok: false };
    }
    if (sub.isActive === false) {
      setBanner({
        type: "error",
        text: `Học viên '${sub.fullName}' đã ngừng học (inactive) trong lớp nên không thể duyệt hoặc đẩy điểm lên LMS.`,
      });
      return { ok: false };
    }
    const scopeAtStart = internalOpts?.expectedScopeKey || currentScopeKey;
    const isOpStillValid = () =>
      activeScopeRef.current === scopeAtStart &&
      (!internalOpts?.opToken || inFlightApproveSaveRef.current === internalOpts.opToken);
    if (!isOpStillValid()) {
      return { ok: false };
    }
    const isManualNoAiCriteria =
      sub.criteriaGrades.length === 0 || isManualTeacherCriteria(sub.criteriaGrades);
    const currentDecision: "GRADE" | "REDO" =
      isCheckpointTarget || sub.parseStatus === "PARSE_ERROR"
        ? "GRADE"
        : decisionEditsRef.current[sub.submissionId] ?? sub.decision ?? "GRADE";
    const requiresIntegerScore =
      isCheckpointTarget || sub.parseStatus === "PARSE_ERROR" || currentDecision === "GRADE";
    const savedOverrideStr =
      typeof sub.teacherOverrideScore === "number" && Number.isFinite(sub.teacherOverrideScore)
        ? String(sub.teacherOverrideScore)
        : "";
    const currentOverrideStr = (
      Object.prototype.hasOwnProperty.call(overrideEditsRef.current, sub.submissionId)
        ? String(overrideEditsRef.current[sub.submissionId] ?? "")
        : savedOverrideStr
    ).trim();
    const currentNotePlain = (
      Object.prototype.hasOwnProperty.call(noteEditsRef.current, sub.submissionId)
        ? String(noteEditsRef.current[sub.submissionId] ?? "")
        : htmlToEditableText(sub.feedbackHtml)
    ).trim();

    if (isManualNoAiCriteria && currentOverrideStr === "") {
      setBanner({
        type: "error",
        text: `Bài của '${sub.fullName}' chưa có điểm AI. Vui lòng nhập điểm${
          requiresIntegerScore ? " số nguyên (0–100)" : " (0–100)"
        } trước khi duyệt hoặc bấm "⚡ Chấm riêng".`,
      });
      return { ok: false };
    }

    if (currentOverrideStr !== "") {
      const n = Number(currentOverrideStr);
      if (
        !Number.isFinite(n) ||
        n < 0 ||
        n > 100 ||
        (requiresIntegerScore && !Number.isInteger(n))
      ) {
        setBanner({
          type: "error",
          text: requiresIntegerScore
            ? `Điểm chốt của '${sub.fullName}' bắt buộc là số nguyên từ 0 đến 100.`
            : `Điểm chốt của '${sub.fullName}' phải nằm trong khoảng 0 đến 100.`,
        });
        return { ok: false };
      }
    } else if (requiresIntegerScore) {
      const baseScore =
        typeof sub.teacherOverrideScore === "number" && Number.isFinite(sub.teacherOverrideScore)
          ? sub.teacherOverrideScore
          : Number(sub.calculatedScore ?? 0);
      if (
        !Number.isFinite(baseScore) ||
        baseScore < 0 ||
        baseScore > 100 ||
        !Number.isInteger(baseScore)
      ) {
        setBanner({
          type: "error",
          text: `Điểm chốt của '${sub.fullName}' (${baseScore}) bắt buộc là số nguyên từ 0 đến 100.`,
        });
        return { ok: false };
      }
    }

    if (!currentNotePlain) {
      setBanner({
        type: "error",
        text: `Vui lòng nhập nhận xét cho '${sub.fullName}' trước khi duyệt.`,
      });
      return { ok: false };
    }

    if (!internalOpts?.manageBusyExternally) {
      setBusySubId(sub.submissionId);
    }
    try {
      let latest = sub;
      const savedNotePlain = htmlToEditableText(sub.feedbackHtml).trim();
      const savedDecision: "GRADE" | "REDO" = sub.decision === "REDO" ? "REDO" : "GRADE";

      const needsDraftFlush =
        Boolean(dirtySubIdsRef.current[sub.submissionId]) ||
        Boolean(pendingDraftPromisesRef.current[sub.submissionId]) ||
        currentOverrideStr !== savedOverrideStr ||
        currentNotePlain !== savedNotePlain ||
        currentDecision !== savedDecision ||
        (isManualNoAiCriteria &&
          (sub.status === "PENDING" ||
            sub.status === "FAILED" ||
            sub.teacherOverrideScore === null));

      if (needsDraftFlush) {
        const flushed = await saveDraftForSubmission(sub);
        if (!flushed || !isOpStillValid()) return { ok: false };
        latest = flushed;
      }
      if (!isOpStillValid()) return { ok: false };

      const res = await fetch("/api/homework-grader/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId: normalizedClass,
          sessionId,
          lessonId: columnInfo?.lessonId || activeLessonId || undefined,
          lessonKind,
          studentId: latest.studentId,
          submissionId: latest.submissionId,
          ...buildSubmissionVersionPayload(latest),
          expectedDraftVersion:
            latestKnownDraftVersionRef.current[latest.submissionId] ?? latest.draftVersion ?? 1,
          feedbackHtml: latest.feedbackHtml,
          decision: isCheckpointTarget ? "GRADE" : latest.decision || "GRADE",
          teacherOverrideScore: latest.teacherOverrideScore ?? null,
          criteriaGrades: latest.criteriaGrades,
          rubric: rubric || undefined,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!isOpStillValid()) return { ok: false };
      if (
        !res.ok ||
        !json ||
        typeof json !== "object" ||
        Array.isArray(json) ||
        json.success !== true
      ) {
        setBanner({
          type: "error",
          text: json?.error || `Duyệt bài của '${latest.fullName}' thất bại.`,
        });
        return { ok: false };
      }
      const updatedData = json.data || {};
      if (
        typeof updatedData.draftVersion === "number" &&
        Number.isFinite(updatedData.draftVersion) &&
        updatedData.draftVersion >= 1
      ) {
        latestKnownDraftVersionRef.current[latest.submissionId] = Math.floor(
          updatedData.draftVersion
        );
      }
      const parsedCriteria = parseCriteriaGradesSafe(
        updatedData.criteriaGradesJson,
        latest.criteriaGrades
      );
      const mergedRow: SubmissionItemDto = {
        ...latest,
        ...updatedData,
        status: updatedData.status || "APPROVED",
        contentHash:
          typeof updatedData.contentHash === "string" ? updatedData.contentHash.trim() : "",
        criteriaGrades: parsedCriteria,
      };
      const normalizedNote = htmlToEditableText(mergedRow.feedbackHtml);
      const normalizedOverride =
        typeof mergedRow.teacherOverrideScore === "number" &&
        Number.isFinite(mergedRow.teacherOverrideScore)
          ? String(mergedRow.teacherOverrideScore)
          : "";
      const normalizedDecision: "GRADE" | "REDO" =
        isCheckpointTarget || mergedRow.parseStatus === "PARSE_ERROR"
          ? "GRADE"
          : mergedRow.decision === "REDO"
          ? "REDO"
          : "GRADE";

      submissionsRef.current = submissionsRef.current.map((item) =>
        item.submissionId === latest.submissionId ? mergedRow : item
      );
      noteEditsRef.current = {
        ...noteEditsRef.current,
        [latest.submissionId]: normalizedNote,
      };
      overrideEditsRef.current = {
        ...overrideEditsRef.current,
        [latest.submissionId]: normalizedOverride,
      };
      decisionEditsRef.current = {
        ...decisionEditsRef.current,
        [latest.submissionId]: normalizedDecision,
      };
      const nextDirtyRef = { ...dirtySubIdsRef.current };
      delete nextDirtyRef[latest.submissionId];
      dirtySubIdsRef.current = nextDirtyRef;

      setSubmissions((prev) =>
        prev.map((item) => (item.submissionId === latest.submissionId ? mergedRow : item))
      );
      setNoteEdits((prev) => ({
        ...prev,
        [latest.submissionId]: normalizedNote,
      }));
      setOverrideEdits((prev) => ({
        ...prev,
        [latest.submissionId]: normalizedOverride,
      }));
      setDecisionEdits((prev) => ({
        ...prev,
        [latest.submissionId]: normalizedDecision,
      }));
      setDirtySubIds((prev) => {
        const next = { ...prev };
        delete next[latest.submissionId];
        return next;
      });
      setBanner({
        type: "success",
        text: isCheckpointTarget
          ? `Đã duyệt điểm Checkpoint cho học viên ${latest.fullName}.`
          : `Đã duyệt điểm BTVN cho học viên ${latest.fullName}.`,
      });
      return { ok: true, updated: mergedRow };
    } catch (err: any) {
      if (isOpStillValid()) {
        setBanner({
          type: "error",
          text: err?.message || `Lỗi kết nối khi duyệt bài của '${sub.fullName}'.`,
        });
      }
      return { ok: false };
    } finally {
      if (!internalOpts?.manageBusyExternally && activeScopeRef.current === scopeAtStart) {
        setBusySubId(null);
      }
    }
  };

  const handleGradeSingle = async (sub: SubmissionItemDto) => {
    const targetLabel = isCheckpointTarget
      ? `Checkpoint ${stage}`
      : columnInfo?.title || `BTVN Buổi ${sessionNumber}`;
    if (
      !rubric ||
      !doesPanelRubricMatchCurrentScope(rubric, normalizedClass, sessionNumber, lessonKind)
    ) {
      setShowRubricEditor(true);
      setBanner({
        type: "error",
        text: rubric
          ? `Barem hiện tại ('${rubric.rubricId}') không khớp với ${targetLabel} (${lessonKind}). Vui lòng tải lại hoặc lưu Barem đúng buổi trước khi chấm.`
          : `Chưa có Barem 100 điểm cho ${targetLabel}. Vui lòng tạo hoặc lưu Barem trước khi chấm.`,
      });
      return;
    }
    const scopeAtStart = currentScopeKey;
    setSingleGradingSubId(sub.submissionId);
    setBusySubId(sub.submissionId);
    setBanner({
      type: "info",
      text: `Đang tải bài mới nhất và chấm nháp AI riêng cho học viên ${sub.fullName}...`,
    });
    try {
      const res = await fetch("/api/homework-grader/download-and-grade", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId: normalizedClass,
          classCode: normalizedClass,
          sessionId,
          lessonId: columnInfo?.lessonId || activeLessonId || undefined,
          lessonKind,
          studentId: sub.studentId,
          submissionId: sub.submissionId,
          rubricId: rubric.rubricId,
          rubric,
          gradingMode,
        }),
      });
      const json = await res.json().catch(() => null);
      if (activeScopeRef.current !== scopeAtStart) return;
      if (!res.ok || !json?.success) {
        setBanner({
          type: "error",
          text: json?.error || `Tải & chấm riêng cho '${sub.fullName}' thất bại.`,
        });
        return;
      }

      // Refresh ONLY this student's row from SQLite without affecting other students
      const subQuerySingle = new URLSearchParams({
        classId: normalizedClass,
        sessionId,
        lessonKind,
      });
      if (columnInfo?.lessonId || activeLessonId) {
        subQuerySingle.set("lessonId", columnInfo?.lessonId || activeLessonId);
      }
      const subRes = await fetch(
        `/api/homework-grader/submissions?${subQuerySingle.toString()}`
      );
      const subJson = await subRes.json().catch(() => null);
      if (activeScopeRef.current !== scopeAtStart) return;

      if (subJson?.success && subJson.data) {
        const rows: SubmissionItemDto[] = Array.isArray(subJson.data.submissions)
          ? subJson.data.submissions
          : [];
        const refreshedRow =
          rows.find((r) => r.submissionId === sub.submissionId) ||
          (rows.filter((r) => r.studentId === sub.studentId).length === 1
            ? rows.find((r) => r.studentId === sub.studentId)
            : undefined);
        if (refreshedRow) {
          syncLoadedDraftMeta([refreshedRow]);
          setSubmissions((prev) =>
            prev.map((item) =>
              item.submissionId === sub.submissionId ? refreshedRow : item
            )
          );
          setNoteEdits((prev) => ({
            ...prev,
            [refreshedRow.submissionId]: htmlToEditableText(refreshedRow.feedbackHtml),
          }));
          setOverrideEdits((prev) => ({
            ...prev,
            [refreshedRow.submissionId]:
              typeof refreshedRow.teacherOverrideScore === "number" &&
              Number.isFinite(refreshedRow.teacherOverrideScore)
                ? String(
                    isCheckpointTarget
                      ? Math.round(refreshedRow.teacherOverrideScore)
                      : refreshedRow.teacherOverrideScore
                  )
                : "",
          }));
          setDecisionEdits((prev) => ({
            ...prev,
            [refreshedRow.submissionId]:
              !isCheckpointTarget && refreshedRow.decision === "REDO" ? "REDO" : "GRADE",
          }));
          setDirtySubIds((prev) => {
            const next = { ...prev };
            delete next[sub.submissionId];
            delete next[refreshedRow.submissionId];
            return next;
          });
        }
        if (!columnInfo && subJson.data.columnInfo) {
          setColumnInfo(subJson.data.columnInfo);
        }
      }

      const gradedList: any[] = Array.isArray(json.data?.gradeResults)
        ? json.data.gradeResults
        : [];
      const singleResult =
        gradedList.find((g) => g.submissionId === sub.submissionId) ||
        gradedList.find((g) => g.studentId === sub.studentId) ||
        gradedList[0] ||
        null;
      if (singleResult?.staleIgnored) {
        setBanner({
          type: "info",
          text:
            singleResult.errorMessage ||
            `Bài nộp của ${sub.fullName} đã được duyệt trước đó (giữ nguyên).`,
        });
      } else if (singleResult?.parseStatus === "PARSE_ERROR") {
        setBanner({
          type: "error",
          text: `${sub.fullName}: File bài nộp chưa đọc được tự động (PARSE_ERROR). Mở chi tiết dòng để xem file gốc hoặc chấm tay.`,
        });
      } else if (singleResult?.status === "FAILED") {
        setBanner({
          type: "error",
          text: singleResult.errorMessage || `Chấm riêng cho ${sub.fullName} thất bại.`,
        });
      } else if (!singleResult) {
        setBanner({
          type: "info",
          text: `Đã cập nhật trạng thái bài nộp của ${sub.fullName}.`,
        });
      } else {
        setBanner({
          type: "success",
          text: `Đã tải & chấm nháp AI cho ${sub.fullName} (${Math.round(
            singleResult.calculatedScore || 0
          )}/100đ). Kiểm tra và bấm Duyệt!`,
        });
      }
    } catch (err: any) {
      if (activeScopeRef.current === scopeAtStart) {
        setBanner({
          type: "error",
          text: err?.message || `Lỗi kết nối khi chấm riêng cho ${sub.fullName}.`,
        });
      }
    } finally {
      if (activeScopeRef.current === scopeAtStart) {
        setSingleGradingSubId(null);
        setBusySubId(null);
      }
    }
  };

  const handleOpenRawFile = async (sub: SubmissionItemDto) => {
    if (!sub.localFilePath) {
      setBanner({
        type: "error",
        text: `Bài nộp của '${sub.fullName}' chưa có tệp trên máy. Bấm "⚡ Chấm riêng" để tải file gốc về trước.`,
      });
      return;
    }
    const scopeAtStart = currentScopeKey;
    setOpeningFileSubId(sub.submissionId);
    setBusySubId(sub.submissionId);
    try {
      const res = await fetch("/api/homework-grader/open-local-file", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId: normalizedClass,
          classCode: normalizedClass,
          sessionId,
          submissionId: sub.submissionId,
          studentId: sub.studentId,
        }),
      });
      const json = await res.json().catch(() => null);
      if (activeScopeRef.current !== scopeAtStart) return;
      if (!res.ok || !json?.success) {
        setBanner({
          type: "error",
          text: json?.error || `Không thể mở file gốc của '${sub.fullName}'.`,
        });
        return;
      }
      setBanner({
        type: "success",
        text: `Đã mở vị trí file gốc của ${sub.fullName} (${sub.originalFileName || sub.submissionId}).`,
      });
    } catch (err: any) {
      if (activeScopeRef.current === scopeAtStart) {
        setBanner({
          type: "error",
          text: err?.message || `Lỗi kết nối khi mở file gốc của ${sub.fullName}.`,
        });
      }
    } finally {
      if (activeScopeRef.current === scopeAtStart) {
        setOpeningFileSubId(null);
        setBusySubId(null);
      }
    }
  };

  const handleApproveManualParseError = async (sub: SubmissionItemDto) => {
    if (isRowReconciliationLocked(sub)) {
      setBanner({
        type: "info",
        text: `Bài của '${sub.fullName}' đã gửi điểm lên LMS và đang khóa đối chiếu chỉ-đọc.`,
      });
      return;
    }
    if (sub.isActive === false) {
      setBanner({
        type: "error",
        text: `Học viên '${sub.fullName}' đã ngừng học (inactive) trong lớp nên không thể duyệt chấm tay.`,
      });
      return;
    }
    const rawScoreStr = (overrideEdits[sub.submissionId] ?? "").trim();
    const parsedScore = Number(rawScoreStr);
    if (
      rawScoreStr === "" ||
      !Number.isFinite(parsedScore) ||
      !Number.isInteger(parsedScore) ||
      parsedScore < 0 ||
      parsedScore > 100
    ) {
      setBanner({
        type: "error",
        text: `Điểm chấm tay của '${sub.fullName}' bắt buộc là số nguyên từ 0 đến 100.`,
      });
      return;
    }

    const plainNote = (noteEdits[sub.submissionId] ?? "").replace(/\s+/g, " ").trim();
    if (plainNote.length < 10) {
      setBanner({
        type: "error",
        text: `Nhận xét chấm tay cho '${sub.fullName}' phải có ít nhất 10 ký tự thực tế (hiện tại ${plainNote.length} ký tự).`,
      });
      return;
    }

    const feedbackHtml = editableTextToSafeHtml(noteEdits[sub.submissionId] ?? "");
    const scopeAtStart = currentScopeKey;
    setApprovingManualSubId(sub.submissionId);
    setBusySubId(sub.submissionId);
    try {
      const res = await fetch("/api/homework-grader/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId: normalizedClass,
          sessionId,
          lessonId: columnInfo?.lessonId || activeLessonId || undefined,
          lessonKind,
          submissionId: sub.submissionId,
          studentId: sub.studentId,
          ...buildSubmissionVersionPayload(sub),
          expectedDraftVersion:
            latestKnownDraftVersionRef.current[sub.submissionId] ?? sub.draftVersion ?? 1,
          manualTeacherGradeOnParseError: true,
          teacherOverrideScore: parsedScore,
          feedbackHtml,
          decision: "GRADE",
        }),
      });
      const json = await res.json().catch(() => null);
      if (activeScopeRef.current !== scopeAtStart) return;
      if (!res.ok || !json?.success) {
        const baseErr = json?.error || `Duyệt chấm tay cho '${sub.fullName}' thất bại.`;
        setBanner({
          type: "error",
          text:
            res.status === 404
              ? `${baseErr} Bấm "⚡ Chấm riêng" để đồng bộ bài nộp này về máy trước khi chấm tay.`
              : baseErr,
        });
        return;
      }

      const updatedData = json.data || {};
      if (
        typeof updatedData.draftVersion === "number" &&
        Number.isFinite(updatedData.draftVersion) &&
        updatedData.draftVersion >= 1
      ) {
        latestKnownDraftVersionRef.current[sub.submissionId] = Math.floor(
          updatedData.draftVersion
        );
      }
      const parsedCriteria = parseCriteriaGradesSafe(
        updatedData.criteriaGradesJson,
        sub.criteriaGrades
      );
      const mergedManualRow: SubmissionItemDto = {
        ...sub,
        ...updatedData,
        criteriaGrades: parsedCriteria,
      };
      submissionsRef.current = submissionsRef.current.map((item) =>
        item.submissionId === sub.submissionId ? mergedManualRow : item
      );
      setSubmissions((prev) =>
        prev.map((item) =>
          item.submissionId === sub.submissionId ? mergedManualRow : item
        )
      );
      setNoteEdits((prev) => ({
        ...prev,
        [sub.submissionId]: htmlToEditableText(updatedData.feedbackHtml ?? feedbackHtml),
      }));
      setOverrideEdits((prev) => ({
        ...prev,
        [sub.submissionId]: String(parsedScore),
      }));
      setDirtySubIds((prev) => {
        const next = { ...prev };
        delete next[sub.submissionId];
        return next;
      });
      setBanner({
        type: "success",
        text: `Đã duyệt chấm tay cho ${sub.fullName} (${parsedScore}/100đ). Bấm "Lưu LMS" để đẩy điểm lên MindX LMS!`,
      });
    } catch (err: any) {
      if (activeScopeRef.current === scopeAtStart) {
        setBanner({
          type: "error",
          text: err?.message || `Lỗi kết nối khi duyệt chấm tay cho ${sub.fullName}.`,
        });
      }
    } finally {
      if (activeScopeRef.current === scopeAtStart) {
        setApprovingManualSubId(null);
        setBusySubId(null);
      }
    }
  };

  const handleApproveAllEligible = async () => {
    const scopeAtStart = currentScopeKey;
    setIsApprovingAll(true);
    try {
      // Flush any dirty drafts first so reviewed snapshot matches SQLite 100%
      const nextMap = new Map(submissions.map((s) => [s.submissionId, s]));
      for (const s of submissions) {
        if (
          s.parseStatus !== "PARSED" ||
          s.status === "VERIFIED" ||
          isRowReconciliationLocked(s) ||
          s.isActive === false
        ) {
          continue;
        }
        const curOverride = (overrideEdits[s.submissionId] ?? "").trim();
        const savedOverride =
          typeof s.teacherOverrideScore === "number" && Number.isFinite(s.teacherOverrideScore)
            ? String(s.teacherOverrideScore)
            : "";
        const curNote = (noteEdits[s.submissionId] ?? htmlToEditableText(s.feedbackHtml)).trim();
        const savedNote = htmlToEditableText(s.feedbackHtml).trim();
        const curDec: "GRADE" | "REDO" = isCheckpointTarget
          ? "GRADE"
          : decisionEdits[s.submissionId] ?? s.decision ?? "GRADE";
        const savedDec: "GRADE" | "REDO" = s.decision === "REDO" ? "REDO" : "GRADE";
        const hasDiff =
          Boolean(dirtySubIds[s.submissionId]) ||
          Boolean(pendingDraftPromisesRef.current[s.submissionId]) ||
          curOverride !== savedOverride ||
          curNote !== savedNote ||
          curDec !== savedDec;
        if (hasDiff) {
          const flushed = await saveDraftForSubmission(s);
          if (!flushed) {
            return;
          }
          nextMap.set(s.submissionId, flushed);
        }
      }

      const eligibleReviewed = Array.from(nextMap.values())
        .filter(
          (s) =>
            s.parseStatus === "PARSED" &&
            s.isActive !== false &&
            Boolean(s.fileHash) &&
            s.status !== "APPROVED" &&
            s.status !== "VERIFIED" &&
            !isRowReconciliationLocked(s)
        )
        .map((s) => ({
          submissionId: s.submissionId,
          ...buildSubmissionVersionPayload(s),
          expectedDraftVersion:
            latestKnownDraftVersionRef.current[s.submissionId] ?? s.draftVersion ?? 1,
          feedbackHtml: s.feedbackHtml,
          decision: isCheckpointTarget ? "GRADE" : s.decision || "GRADE",
          teacherOverrideScore: s.teacherOverrideScore ?? null,
          criteriaGrades: s.criteriaGrades,
        }));

      const eligibleIdSet = new Set(eligibleReviewed.map((r) => r.submissionId));
      const editSeqBeforeApprove: Record<string, number> = {};
      for (const r of eligibleReviewed) {
        editSeqBeforeApprove[r.submissionId] = localEditSeqRef.current[r.submissionId] ?? 0;
      }

      const res = await fetch("/api/homework-grader/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId: normalizedClass,
          sessionId,
          lessonId: columnInfo?.lessonId || activeLessonId || undefined,
          lessonKind,
          approveAll: true,
          rubric: rubric || undefined,
          reviewedSubmissions: eligibleReviewed,
        }),
      });
      const json = await res.json().catch(() => null);
      if (activeScopeRef.current !== scopeAtStart) return;
      if (!res.ok || !json?.success) {
        setBanner({ type: "error", text: json?.error || "Duyệt hàng loạt thất bại." });
        return;
      }
      const approvedIds: string[] = Array.isArray(json.data?.approvedIds)
        ? json.data.approvedIds
            .map((id: unknown) => String(id || "").trim())
            .filter(Boolean)
        : [];
      const skippedIdSet = new Set<string>(
        Array.isArray(json.data?.skippedIds)
          ? json.data.skippedIds
              .map((item: any) =>
                typeof item === "string" ? item.trim() : String(item?.submissionId || "").trim()
              )
              .filter(Boolean)
          : []
      );
      const resetApprovedSubIds = approvedIds.filter(
        (id) =>
          eligibleIdSet.has(id) &&
          !skippedIdSet.has(id) &&
          (localEditSeqRef.current[id] ?? 0) === (editSeqBeforeApprove[id] ?? 0)
      );
      await loadPanelData(
        normalizedClass,
        lessonKind,
        stage,
        homeworkSessionNumber,
        homeworkLessonId,
        {
          preserveUnsavedEdits: true,
          resetSubIds: resetApprovedSubIds,
        }
      );
      const approvedCount = Number(json.data?.approvedCount || approvedIds.length || 0);
      const skippedCount = Array.isArray(json.data?.skippedIds) ? json.data.skippedIds.length : 0;
      setBanner({
        type: "success",
        text: `Đã duyệt ${approvedCount} bài hợp lệ${
          skippedCount > 0 ? ` (bỏ qua ${skippedCount} bài lỗi/chưa đủ điều kiện)` : ""
        }. Sẵn sàng đẩy điểm lên LMS!`,
      });
    } finally {
      if (activeScopeRef.current === scopeAtStart) {
        setIsApprovingAll(false);
      }
    }
  };

  const handleCopyOrphanedDraft = async (draft: OrphanedUnsavedDraft) => {
    const formatted = [
      `Học viên: ${draft.fullName} (${draft.submissionId})`,
      `Điểm nháp: ${draft.score || "(trống)"}`,
      `Nhận xét: ${draft.note || "(trống)"}`,
    ].join("\n");
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(formatted);
        setBanner({
          type: "success",
          text: `Đã sao chép bản nháp chưa lưu của '${draft.fullName}' (${draft.submissionId}).`,
        });
        return;
      }
    } catch {
      // Fallback below
    }
    setBanner({
      type: "info",
      text: `Bản nháp của '${draft.fullName}' (${draft.submissionId}): Điểm ${draft.score || "(trống)"} — ${draft.note || "(trống)"}`,
    });
  };

  const handleDiscardOrphanedDraft = (submissionId: string, skipConfirm = false) => {
    const existing = orphanedUnsavedDraftsRef.current[submissionId];
    if (!existing) return;
    if (!skipConfirm) {
      const confirmed =
        typeof window !== "undefined" && typeof window.confirm === "function"
          ? window.confirm(
              `Bạn có chắc chắn muốn bỏ bản nháp chưa lưu của '${existing.fullName}' (${submissionId}) không?`
            )
          : false;
      if (!confirmed) return;
    }
    const nextOrphans = { ...orphanedUnsavedDraftsRef.current };
    delete nextOrphans[submissionId];
    orphanedUnsavedDraftsRef.current = nextOrphans;
    setOrphanedUnsavedDrafts(nextOrphans);

    const nextDirty = { ...dirtySubIdsRef.current };
    delete nextDirty[submissionId];
    dirtySubIdsRef.current = nextDirty;
    setDirtySubIds(nextDirty);

    const nextOverrides = { ...overrideEditsRef.current };
    delete nextOverrides[submissionId];
    overrideEditsRef.current = nextOverrides;
    setOverrideEdits(nextOverrides);

    const nextNotes = { ...noteEditsRef.current };
    delete nextNotes[submissionId];
    noteEditsRef.current = nextNotes;
    setNoteEdits(nextNotes);

    const nextDecisions = { ...decisionEditsRef.current };
    delete nextDecisions[submissionId];
    decisionEditsRef.current = nextDecisions;
    setDecisionEdits(nextDecisions);
  };

  const handleRefreshPanelData = async (discardUnsaved = false) => {
    const hasAnyUnsavedStudent = submissionsRef.current.some((s) =>
      hasUnsavedLocalEditsForRow({
        row: s,
        isCheckpointTarget,
        overrideEdits: overrideEditsRef.current,
        noteEdits: noteEditsRef.current,
        decisionEdits: decisionEditsRef.current,
        dirtySubIds: dirtySubIdsRef.current,
        pendingDraftSubIds: pendingDraftPromisesRef.current,
      })
    );
    const hasAnyOrphanedDraft = Object.values(orphanedUnsavedDraftsRef.current).some(
      (d) => d.scopeKey === currentScopeKey
    );
    const hasAnyUnsavedRubric = hasUnsavedRubricEdits({
      savedRubric: rubricRef.current,
      rubricTitle: rubricTitleRef.current,
      rubricPrompt: rubricPromptRef.current,
      rubricCriteria: rubricCriteriaRef.current,
      showRubricEditor: showRubricEditorRef.current,
      rubricDirty: rubricDirtyRef.current,
      hasPendingRubricAttachments:
        promptImagesRef.current.length > 0 || Boolean(pendingDatasetFileRef.current),
    });
    if (discardUnsaved && (hasAnyUnsavedStudent || hasAnyOrphanedDraft || hasAnyUnsavedRubric)) {
      const confirmed =
        typeof window !== "undefined" && typeof window.confirm === "function"
          ? window.confirm(
              "Bạn đang có chỉnh sửa chưa lưu (điểm/nhận xét học viên hoặc Barem). Bạn có chắc chắn muốn tải lại và hủy toàn bộ chỉnh sửa chưa lưu không?"
            )
          : false;
      if (!confirmed) {
        return;
      }
      await loadPanelData(
        normalizedClass,
        lessonKind,
        stage,
        homeworkSessionNumber,
        homeworkLessonId,
        { preserveUnsavedEdits: false, forceDiscardUnsavedEdits: true }
      );
      return;
    }
    await loadPanelData(
      normalizedClass,
      lessonKind,
      stage,
      homeworkSessionNumber,
      homeworkLessonId,
      { preserveUnsavedEdits: true }
    );
  };

  const handleSaveToLms = async (
    target?: string | string[],
    internalOpts?: {
      manageBusyExternally?: boolean;
      latestSubmissions?: SubmissionItemDto[];
      expectedScopeKey?: string;
      opToken?: string;
    }
  ): Promise<boolean> => {
    const singleSubmissionId = typeof target === "string" ? target : undefined;
    const explicitSubmissionIds = Array.isArray(target)
      ? Array.from(new Set(target.map((id) => String(id || "").trim()).filter(Boolean)))
      : undefined;

    if (explicitSubmissionIds && explicitSubmissionIds.length === 0) {
      setBanner({
        type: "info",
        text: "Không có bài nộp hợp lệ nào sẵn sàng đẩy lên MindX LMS.",
      });
      return false;
    }

    const scopeAtStart = internalOpts?.expectedScopeKey || currentScopeKey;
    const isOpStillValid = () =>
      activeScopeRef.current === scopeAtStart &&
      (!internalOpts?.opToken || inFlightApproveSaveRef.current === internalOpts.opToken);
    if (!isOpStillValid()) {
      return false;
    }

    const useFreshRefs = Boolean(internalOpts?.latestSubmissions);
    const saveGuard = validateBeforeSaveToLms({
      submissions: internalOpts?.latestSubmissions ?? submissions,
      singleSubmissionId,
      submissionIds: explicitSubmissionIds,
      isCheckpointTarget,
      overrideEdits: useFreshRefs ? overrideEditsRef.current : overrideEdits,
      noteEdits: useFreshRefs ? noteEditsRef.current : noteEdits,
      decisionEdits: useFreshRefs ? decisionEditsRef.current : decisionEdits,
      dirtySubIds: useFreshRefs ? dirtySubIdsRef.current : dirtySubIds,
      pendingDraftSubIds: pendingDraftPromisesRef.current,
      orphanedDrafts: orphanedUnsavedDraftsRef.current,
    });
    if (!saveGuard.ok) {
      setBanner({
        type: "error",
        text: saveGuard.message,
      });
      return false;
    }

    // Finding B (v3.9.62): Strictly require explicit target IDs + complete 3-lock expectedTargets BEFORE fetch (0 calls!)
    const rowsForTargets = internalOpts?.latestSubmissions ?? submissionsRef.current ?? submissions;
    const rowBySubId = new Map(rowsForTargets.map((r) => [r.submissionId, r]));
    const targetIdsForSnapshot = explicitSubmissionIds
      ? explicitSubmissionIds
      : singleSubmissionId
      ? [singleSubmissionId]
      : rowsForTargets
          .filter(
            (r) =>
              (r.status === "APPROVED" || (r.status === "FAILED" && Boolean(r.contentHash))) &&
              !isRowReconciliationLocked(r) &&
              r.isActive !== false
          )
          .map((r) => r.submissionId);

    if (targetIdsForSnapshot.length === 0) {
      setBanner({
        type: "info",
        text: "Không có bài nộp hợp lệ nào sẵn sàng đẩy lên MindX LMS.",
      });
      return false;
    }

    const builtExpectedTargets: ExpectedSaveTarget[] = [];
    const missingLockLabels: string[] = [];
    for (const tid of targetIdsForSnapshot) {
      const row = rowBySubId.get(tid);
      if (!row) {
        missingLockLabels.push(tid);
        continue;
      }
      const expectedContentHash = String(row.contentHash || "").trim();
      const expectedSubmissionVersionToken = String(row.submissionVersionToken || "").trim();
      const rawVer = latestKnownDraftVersionRef.current[tid] ?? row.draftVersion;
      const expectedDraftVersion =
        typeof rawVer === "number" && Number.isFinite(rawVer) && Number.isInteger(rawVer) && rawVer >= 1
          ? rawVer
          : 0;
      if (!expectedContentHash || !expectedSubmissionVersionToken || expectedDraftVersion < 1) {
        missingLockLabels.push(row.fullName ? `${row.fullName} (${tid})` : tid);
        continue;
      }
      builtExpectedTargets.push({
        submissionId: tid,
        expectedContentHash,
        expectedDraftVersion,
        expectedSubmissionVersionToken,
      });
    }

    if (
      missingLockLabels.length > 0 ||
      builtExpectedTargets.length !== targetIdsForSnapshot.length
    ) {
      const sampleLabels = missingLockLabels.slice(0, 3).join(", ");
      const moreSuffix =
        missingLockLabels.length > 3 ? ` và ${missingLockLabels.length - 3} bài khác` : "";
      setBanner({
        type: "error",
        text: `Thiếu khóa phiên bản duyệt (contentHash / draftVersion / submissionVersionToken) cho ${sampleLabels}${moreSuffix} — đã chặn đẩy LMS (0 lệnh ghi). Vui lòng tải lại và duyệt lại trước khi đẩy!`,
      });
      return false;
    }

    if (!internalOpts?.manageBusyExternally) {
      if (singleSubmissionId) {
        setBusySubId(singleSubmissionId);
      } else {
        setIsSavingLms(true);
      }
    }
    setBanner({
      type: "info",
      text: "Đang đẩy điểm & nhận xét lên MindX LMS qua API trực tiếp và đối chiếu Read-after-Write...",
    });
    try {
      const requestPayload: Record<string, unknown> = {
        classId: normalizedClass,
        classCode: normalizedClass,
        sessionId,
        lessonId: columnInfo?.lessonId || activeLessonId || undefined,
        lessonKind,
        expectedTargets: builtExpectedTargets,
      };
      if (explicitSubmissionIds) {
        requestPayload.submissionIds = explicitSubmissionIds;
      } else if (singleSubmissionId) {
        requestPayload.submissionId = singleSubmissionId;
      } else {
        requestPayload.submissionIds = targetIdsForSnapshot;
      }

      const res = await fetch("/api/homework-grader/save-lms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestPayload),
      });
      const json = await res.json().catch(() => null);
      if (!isOpStillValid()) return false;
      await loadPanelData(
        normalizedClass,
        lessonKind,
        stage,
        homeworkSessionNumber,
        homeworkLessonId,
        {
          preserveUnsavedEdits: true,
          resetSubIds: explicitSubmissionIds
            ? explicitSubmissionIds
            : singleSubmissionId
            ? [singleSubmissionId]
            : undefined,
        }
      );
      if (!isOpStillValid()) return false;
      onGradesSaved?.();
      if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
        window.dispatchEvent(
          new CustomEvent("mindx:report-card-refresh", { detail: { classId: normalizedClass } })
        );
      }

      const saveOk =
        res.ok &&
        json !== null &&
        typeof json === "object" &&
        !Array.isArray(json) &&
        json.success === true;
      const data = json?.data;
      const pendingVerifyNum = Number(data?.pendingVerificationCount || 0);
      const skippedRedoCount = Number(data?.skippedRedoLockedCount || 0);
      const verifiedNum = Number(data?.verifiedCount || 0);
      const failedNum = Number(data?.failedCount || 0);
      const abortedNum = Number(data?.abortedCount || 0);
      const isAborted = Boolean(data?.aborted) || abortedNum > 0;
      const isConflict =
        Boolean(json?.conflict) || Boolean(data?.conflict) || res.status === 409;

      // Finding G (v3.9.62): Exact per-ID Set coverage — reject duplicate, unexpected, or missing requested IDs!
      const requestedIdList = targetIdsForSnapshot;
      const requestedIdSet = new Set(requestedIdList);
      const requestedTotal = requestedIdList.length;
      const rawResults: any[] = Array.isArray(data?.results) ? data.results : [];
      const seenResultIds = new Set<string>();
      const duplicateResultIds: string[] = [];
      const unexpectedResultIds: string[] = [];
      const okResultIdSet = new Set<string>();
      let hasMalformedResultEntry = false;
      for (const r of rawResults) {
        const rid = typeof r?.submissionId === "string" ? r.submissionId.trim() : "";
        if (!rid) {
          hasMalformedResultEntry = true;
          continue;
        }
        if (seenResultIds.has(rid)) {
          duplicateResultIds.push(rid);
        } else {
          seenResultIds.add(rid);
        }
        if (!requestedIdSet.has(rid)) {
          unexpectedResultIds.push(rid);
        }
        if ((r.verified === true && r.success === true) || r.pendingVerification === true) {
          okResultIdSet.add(rid);
        }
      }
      const missingRequestedIds = requestedIdList.filter((id) => !okResultIdSet.has(id));
      const allSkippedRedoOnly =
        verifiedNum === 0 &&
        pendingVerifyNum === 0 &&
        skippedRedoCount >= requestedTotal &&
        rawResults.length === 0;
      const hasContradictoryResults =
        duplicateResultIds.length > 0 ||
        unexpectedResultIds.length > 0 ||
        hasMalformedResultEntry ||
        (!allSkippedRedoOnly && missingRequestedIds.length > 0);
      const accountedOkTotal = verifiedNum + pendingVerifyNum + skippedRedoCount;
      const isIncompleteOutcome =
        (requestedTotal > 0 && accountedOkTotal < requestedTotal) || hasContradictoryResults;

      if (!saveOk || failedNum > 0 || isAborted || isConflict || isIncompleteOutcome) {
        const contradictionMsg =
          duplicateResultIds.length > 0 ||
          unexpectedResultIds.length > 0 ||
          hasMalformedResultEntry ||
          missingRequestedIds.length > 0
            ? `Phản hồi lưu LMS không khớp từng bài yêu cầu (${[
                duplicateResultIds.length > 0
                  ? `trùng mã: ${duplicateResultIds.slice(0, 3).join(", ")}`
                  : "",
                missingRequestedIds.length > 0
                  ? `thiếu xác nhận: ${missingRequestedIds.slice(0, 3).join(", ")}`
                  : "",
                unexpectedResultIds.length > 0
                  ? `mã ngoài danh sách: ${unexpectedResultIds.slice(0, 3).join(", ")}`
                  : "",
                hasMalformedResultEntry ? "thiếu mã submissionId trong kết quả" : "",
              ]
                .filter(Boolean)
                .join("; ")}).`
            : "";
        const firstErr =
          data?.results?.find((r: any) => !r.success && r.conflict && r.error)?.error ||
          data?.results?.find(
            (r: any) => !r.success && !r.pendingVerification && !r.aborted && r.error
          )?.error ||
          data?.results?.find((r: any) => !r.success && !r.pendingVerification && r.error)
            ?.error ||
          data?.results?.find((r: any) => !r.success && r.error)?.error ||
          json?.error ||
          contradictionMsg ||
          (isAborted
            ? "Tác vụ đã bị dừng giữa chừng (Stop Bot) trước khi đẩy hết danh sách."
            : "Một số bài chưa lưu được lên LMS.");
        const denom = requestedTotal > 0 ? requestedTotal : Number(data?.totalCandidates || 0);
        const statusParts: string[] = [];
        if (pendingVerifyNum > 0) statusParts.push(`${pendingVerifyNum} bài đang chờ đối chiếu LMS`);
        if (abortedNum > 0) statusParts.push(`${abortedNum} bài đã dừng chưa đẩy`);
        const extraSuffix = statusParts.length > 0 ? ` (${statusParts.join(", ")})` : "";
        setBanner({
          type: "error",
          text: isConflict
            ? `Xung đột bản duyệt (${verifiedNum}/${denom} bài đã xác minh${extraSuffix}): ${firstErr}`
            : isAborted
            ? `Đã dừng giữa chừng — chỉ xác thực VERIFIED ${verifiedNum}/${denom} bài${extraSuffix}. Chi tiết: ${firstErr}`
            : `Đã xác thực VERIFIED ${verifiedNum}/${denom} bài${extraSuffix}. Chi tiết: ${firstErr}`,
        });
        return false;
      }
      if (pendingVerifyNum > 0) {
        setBanner({
          type: "info",
          text: `Đã gửi điểm lên LMS${
            verifiedNum > 0 ? ` (${verifiedNum} bài đã xác thực VERIFIED)` : ""
          }, còn ${pendingVerifyNum} bài đang chờ đối chiếu nhận xét (⏳ Chờ đối chiếu LMS — đã khóa không gửi trùng). Bấm "🔍 Đối chiếu LMS" để kiểm tra lại chỉ-đọc!`,
        });
        return true;
      }
      if (verifiedNum === 0 && skippedRedoCount > 0) {
        setBanner({
          type: "info",
          text: `Đã bỏ qua ${skippedRedoCount} bài đang bị MindX LMS khóa Chấm điểm (trạng thái Yêu cầu làm lại — chờ học viên nộp lại).`,
        });
        return true;
      }
      if (verifiedNum === 0) {
        setBanner({
          type: "info",
          text: "Chưa có bài nộp nào được xác thực VERIFIED lên MindX LMS (0 bài đã đẩy).",
        });
        return false;
      }
      const skippedSuffix =
        skippedRedoCount > 0
          ? ` (đã bỏ qua ${skippedRedoCount} bài đang chờ HV nộp lại trên LMS)`
          : "";
      setBanner({
        type: "success",
        text: isCheckpointTarget
          ? `Đã đẩy và xác thực Read-after-Write thành công ${verifiedNum} bài Checkpoint lên MindX LMS! Điểm Lý thuyết & Thực hành đã tự động cập nhật sang Nhận xét Buổi ${sessionNumber}.${skippedSuffix}`
          : `Đã đẩy và xác thực Read-after-Write thành công ${verifiedNum} bài BTVN (Buổi ${sessionNumber}) lên MindX LMS!${skippedSuffix}`,
      });
      return true;
    } catch (err: any) {
      if (isOpStillValid()) {
        setBanner({ type: "error", text: err?.message || "Lỗi kết nối khi đẩy điểm lên LMS." });
      }
      return false;
    } finally {
      if (!internalOpts?.manageBusyExternally && activeScopeRef.current === scopeAtStart) {
        setBusySubId(null);
        setIsSavingLms(false);
      }
    }
  };

  const handleApproveAndSaveAllLms = async (): Promise<void> => {
    const scopeAtStart = currentScopeKey;
    if (inFlightApproveSaveRef.current?.startsWith(`${scopeAtStart}::`) || anyBusy) {
      return;
    }
    const myOpToken = `${scopeAtStart}::${++approveSaveOpSeqRef.current}`;
    inFlightApproveSaveRef.current = myOpToken;
    setIsApprovingAndSavingLms(true);
    const isOpStillValid = () =>
      activeScopeRef.current === scopeAtStart && inFlightApproveSaveRef.current === myOpToken;

    try {
      const submissionsSnapshot = submissionsRef.current;
      const overrideSnapshot = overrideEditsRef.current;
      const noteSnapshot = noteEditsRef.current;
      const decisionSnapshot = decisionEditsRef.current;
      const dirtySnapshot = dirtySubIdsRef.current;
      const orphansForScope = Object.values(orphanedUnsavedDraftsRef.current).filter(
        (d) => d.scopeKey === scopeAtStart
      );

      const plan = computeBatchApproveAndSavePlan({
        submissions: submissionsSnapshot,
        isCheckpointTarget,
        overrideEdits: overrideSnapshot,
        noteEdits: noteSnapshot,
        decisionEdits: decisionSnapshot,
        dirtySubIds: dirtySnapshot,
        pendingDraftSubIds: pendingDraftPromisesRef.current,
      });

      // Pre-flight 0: Block invalid scores on active non-locked rows BEFORE flushing any draft (0 writes)
      for (const s of submissionsSnapshot) {
        if (s.isActive === false || isRowReconciliationLocked(s)) continue;
        if (!Object.prototype.hasOwnProperty.call(overrideSnapshot, s.submissionId)) continue;
        const curOverride = String(overrideSnapshot[s.submissionId] ?? "").trim();
        if (curOverride === "") continue;
        const effectiveDecision: "GRADE" | "REDO" =
          isCheckpointTarget || s.parseStatus === "PARSE_ERROR"
            ? "GRADE"
            : decisionSnapshot[s.submissionId] ?? (s.decision === "REDO" ? "REDO" : "GRADE");
        const requiresInteger =
          isCheckpointTarget || s.parseStatus === "PARSE_ERROR" || effectiveDecision === "GRADE";
        const n = Number(curOverride);
        if (!Number.isFinite(n) || n < 0 || n > 100 || (requiresInteger && !Number.isInteger(n))) {
          setBanner({
            type: "error",
            text: requiresInteger
              ? `Điểm chốt của '${s.fullName}' bắt buộc là số nguyên từ 0 đến 100. Vui lòng sửa hợp lệ trước khi duyệt và đẩy lên LMS.`
              : `Điểm chốt của '${s.fullName}' phải nằm trong khoảng 0 đến 100. Vui lòng sửa hợp lệ trước khi duyệt và đẩy lên LMS.`,
          });
          return;
        }
      }

      if (plan.actionableCount === 0) {
        const reasonParts: string[] = [];
        if (plan.excludedInvalidScoreCount > 0) {
          reasonParts.push(`${plan.excludedInvalidScoreCount} bài điểm không hợp lệ (cần số nguyên 0–100)`);
        }
        if (plan.excludedInactiveCount > 0) {
          reasonParts.push(`${plan.excludedInactiveCount} học viên ngừng học`);
        }
        if (plan.excludedPendingVerificationCount > 0) {
          reasonParts.push(`${plan.excludedPendingVerificationCount} bài chờ đối chiếu LMS`);
        }
        if (plan.excludedParseErrorCount > 0) {
          reasonParts.push(`${plan.excludedParseErrorCount} bài lỗi file cần chấm tay`);
        }
        if (plan.excludedRedoLockedCount > 0) {
          reasonParts.push(`${plan.excludedRedoLockedCount} bài đang khóa REDO trên LMS`);
        }
        if (plan.excludedVerifiedCount > 0) {
          reasonParts.push(`${plan.excludedVerifiedCount} bài đã lưu LMS`);
        }
        setBanner({
          type: plan.excludedInvalidScoreCount > 0 ? "error" : "info",
          text: `Không có bài nộp nào sẵn sàng để duyệt và đẩy lên LMS${
            reasonParts.length > 0 ? ` (${reasonParts.join(", ")})` : ""
          }.`,
        });
        return;
      }

      // Pre-flight 1: Block if orphaned unsaved drafts exist in this scope (0 writes)
      if (orphansForScope.length > 0) {
        const firstOrphan = orphansForScope[0];
        setBanner({
          type: "error",
          text: `Còn bản nháp chưa lưu của '${firstOrphan.fullName}' (${firstOrphan.submissionId}) không còn trong danh sách tải lại. Vui lòng sao chép hoặc bỏ bản nháp đó trước khi duyệt và đẩy lên LMS.`,
        });
        return;
      }

      // Pre-flight 2: Block if a manually-approved PARSE_ERROR row has unsaved local edits (0 writes)
      if (plan.blockedManualParseErrorRows.length > 0) {
        const firstBlocked = plan.blockedManualParseErrorRows[0];
        setBanner({
          type: "error",
          text: `Học viên '${firstBlocked.fullName}' (lỗi file PARSE_ERROR) có chỉnh sửa chấm tay chưa duyệt lại. Vui lòng bấm "Duyệt chấm tay" trước khi đẩy lên LMS.`,
        });
        return;
      }

      // Pre-flight 4: Validate feedback notes & required manual scores on toApproveRows BEFORE flushing (0 writes)
      for (const s of plan.toApproveRows) {
        const curNotePlain = (
          Object.prototype.hasOwnProperty.call(noteSnapshot, s.submissionId)
            ? String(noteSnapshot[s.submissionId] ?? "")
            : htmlToEditableText(s.feedbackHtml)
        ).trim();
        if (!curNotePlain) {
          setBanner({
            type: "error",
            text: `Vui lòng nhập nhận xét cho '${s.fullName}' trước khi duyệt và đẩy lên LMS.`,
          });
          return;
        }
        const isManualNoAiCriteria =
          s.criteriaGrades.length === 0 || isManualTeacherCriteria(s.criteriaGrades);
        const savedOverrideStr =
          typeof s.teacherOverrideScore === "number" && Number.isFinite(s.teacherOverrideScore)
            ? String(s.teacherOverrideScore)
            : "";
        const curOverrideStr = (
          Object.prototype.hasOwnProperty.call(overrideSnapshot, s.submissionId)
            ? String(overrideSnapshot[s.submissionId] ?? "")
            : savedOverrideStr
        ).trim();
        if (
          isManualNoAiCriteria &&
          curOverrideStr === "" &&
          (s.status === "PENDING" || s.status === "FAILED")
        ) {
          setBanner({
            type: "error",
            text: `Bài của '${s.fullName}' chưa có điểm AI. Vui lòng nhập điểm số nguyên (0–100) trước khi duyệt và đẩy lên LMS.`,
          });
          return;
        }
      }

      // Step 1: Flush dirty edits ONLY for target rows in toApproveRows; abort immediately on ANY failure (0 /approve, 0 /save-lms)
      const latestBySubId = new Map<string, SubmissionItemDto>(
        submissionsSnapshot.map((s) => [s.submissionId, s])
      );
      for (const s of plan.toApproveRows) {
        if (!isOpStillValid()) return;
        const isManualNoAiCriteria =
          s.criteriaGrades.length === 0 || isManualTeacherCriteria(s.criteriaGrades);
        const needsFlush =
          hasUnsavedLocalEditsForRow({
            row: s,
            isCheckpointTarget,
            overrideEdits: overrideSnapshot,
            noteEdits: noteSnapshot,
            decisionEdits: decisionSnapshot,
            dirtySubIds: dirtySnapshot,
            pendingDraftSubIds: pendingDraftPromisesRef.current,
          }) ||
          (isManualNoAiCriteria &&
            (s.status === "PENDING" ||
              s.status === "FAILED" ||
              s.teacherOverrideScore === null));
        if (needsFlush) {
          const flushed = await saveDraftForSubmission(s);
          if (!isOpStillValid()) return;
          if (!flushed) {
            return;
          }
          latestBySubId.set(s.submissionId, flushed);
        }
      }

      if (!isOpStillValid()) return;

      // Step 2: Approve toApproveRows (if any) and strictly verify EVERY target ID succeeded (Invariant B)
      const toApproveIds = plan.toApproveRows.map((s) => s.submissionId);
      if (toApproveIds.length > 0) {
        setBanner({
          type: "info",
          text: `Đang duyệt ${toApproveIds.length} bài và chuẩn bị đẩy lên MindX LMS...`,
        });
        const toApproveIdSet = new Set(toApproveIds);
        const editSeqBeforeApprove: Record<string, number> = {};
        for (const id of toApproveIds) {
          editSeqBeforeApprove[id] = localEditSeqRef.current[id] ?? 0;
        }
        const reviewedPayload = toApproveIds.map((id) => {
          const s = latestBySubId.get(id)!;
          return {
            submissionId: s.submissionId,
            ...buildSubmissionVersionPayload(s),
            expectedDraftVersion:
              latestKnownDraftVersionRef.current[s.submissionId] ?? s.draftVersion ?? 1,
            feedbackHtml: s.feedbackHtml,
            decision: isCheckpointTarget ? "GRADE" : s.decision || "GRADE",
            teacherOverrideScore: s.teacherOverrideScore ?? null,
            criteriaGrades: s.criteriaGrades,
          };
        });

        const approveRes = await fetch("/api/homework-grader/approve", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            classId: normalizedClass,
            sessionId,
            lessonId: columnInfo?.lessonId || activeLessonId || undefined,
            lessonKind,
            approveAll: true,
            rubric: rubric || undefined,
            reviewedSubmissions: reviewedPayload,
          }),
        });
        const approveJson = await approveRes.json().catch(() => null);
        if (!isOpStillValid()) return;

        const approveOk =
          approveRes.ok &&
          approveJson !== null &&
          typeof approveJson === "object" &&
          !Array.isArray(approveJson) &&
          approveJson.success === true;
        const returnedApprovedIds: string[] = Array.isArray(approveJson?.data?.approvedIds)
          ? approveJson.data.approvedIds
              .map((id: unknown) => String(id || "").trim())
              .filter(Boolean)
          : [];
        const returnedApprovedSet = new Set(returnedApprovedIds);
        const rawSkipped = Array.isArray(approveJson?.data?.skippedIds)
          ? approveJson.data.skippedIds
          : [];
        const skippedReasonById = new Map<string, string>();
        for (const item of rawSkipped) {
          const sid =
            typeof item === "string" ? item.trim() : String(item?.submissionId || "").trim();
          if (sid) {
            const reason =
              typeof item === "object" && item?.reason
                ? String(item.reason).trim()
                : "Bị bỏ qua khi duyệt";
            skippedReasonById.set(sid, reason);
          }
        }

        const conflictedTargetIds = toApproveIds.filter(
          (id) => skippedReasonById.has(id) || !returnedApprovedSet.has(id)
        );

        if (!approveOk || conflictedTargetIds.length > 0) {
          // Strict intersection (#03): ONLY reset target IDs that were approved AND not edited mid-flight.
          // Non-target rows (e.g. VERIFIED Bài 11 with unsaved textarea edits) are NEVER reset!
          const cleanApprovedIds = returnedApprovedIds.filter(
            (id) =>
              toApproveIdSet.has(id) &&
              !skippedReasonById.has(id) &&
              (localEditSeqRef.current[id] ?? 0) === (editSeqBeforeApprove[id] ?? 0)
          );
          await loadPanelData(
            normalizedClass,
            lessonKind,
            stage,
            homeworkSessionNumber,
            homeworkLessonId,
            {
              preserveUnsavedEdits: true,
              resetSubIds: cleanApprovedIds,
            }
          );
          if (!isOpStillValid()) return;
          const detailParts = conflictedTargetIds.slice(0, 3).map((id) => {
            const row = latestBySubId.get(id);
            const label = row?.fullName || id;
            const reason =
              skippedReasonById.get(id) || "không có trong danh sách đã duyệt từ máy chủ";
            return `${label}: ${reason}`;
          });
          const moreSuffix =
            conflictedTargetIds.length > 3
              ? ` (và ${conflictedTargetIds.length - 3} bài khác)`
              : "";
          setBanner({
            type: "error",
            text: !approveOk
              ? approveJson?.error ||
                "Duyệt hàng loạt thất bại — đã dừng trước bước đẩy điểm lên LMS (0 lệnh ghi LMS)."
              : `Đã dừng trước bước đẩy LMS (0 lệnh ghi LMS) vì ${conflictedTargetIds.length}/${toApproveIds.length} bài gặp xung đột hoặc chưa đạt điều kiện duyệt: ${detailParts.join("; ")}${moreSuffix}.`,
          });
          return;
        }

        const approvedDraftVersions: Record<string, unknown> =
          approveJson?.data?.draftVersions && typeof approveJson.data.draftVersions === "object"
            ? approveJson.data.draftVersions
            : {};
        const approvedContentHashes: Record<string, unknown> =
          approveJson?.data?.contentHashes && typeof approveJson.data.contentHashes === "object"
            ? approveJson.data.contentHashes
            : {};
        const approvedVersionTokens: Record<string, unknown> =
          approveJson?.data?.submissionVersionTokens &&
          typeof approveJson.data.submissionVersionTokens === "object"
            ? approveJson.data.submissionVersionTokens
            : {};
        const nextNoteRef = { ...noteEditsRef.current };
        const nextOverrideRef = { ...overrideEditsRef.current };
        const nextDecisionRef = { ...decisionEditsRef.current };
        const nextDirtyRef = { ...dirtySubIdsRef.current };

        for (const id of toApproveIds) {
          const prevRow = latestBySubId.get(id);
          if (!prevRow) continue;
          const serverVer = Number(approvedDraftVersions[id]);
          const nextVer =
            Number.isFinite(serverVer) && serverVer >= 1
              ? Math.floor(serverVer)
              : latestKnownDraftVersionRef.current[id] ?? prevRow.draftVersion ?? 1;
          const serverHash =
            typeof approvedContentHashes[id] === "string"
              ? String(approvedContentHashes[id]).trim()
              : "";
          const serverToken =
            typeof approvedVersionTokens[id] === "string"
              ? String(approvedVersionTokens[id]).trim()
              : "";
          latestKnownDraftVersionRef.current[id] = nextVer;
          const approvedRow: SubmissionItemDto = {
            ...prevRow,
            status: "APPROVED",
            contentHash: serverHash,
            draftVersion: nextVer,
            ...(serverToken ? { submissionVersionToken: serverToken } : {}),
          };
          latestBySubId.set(id, approvedRow);
          const editedMidFlight =
            (localEditSeqRef.current[id] ?? 0) !== (editSeqBeforeApprove[id] ?? 0);
          if (!editedMidFlight) {
            nextNoteRef[id] = htmlToEditableText(approvedRow.feedbackHtml);
            nextOverrideRef[id] =
              typeof approvedRow.teacherOverrideScore === "number" &&
              Number.isFinite(approvedRow.teacherOverrideScore)
                ? String(approvedRow.teacherOverrideScore)
                : "";
            nextDecisionRef[id] =
              isCheckpointTarget || approvedRow.parseStatus === "PARSE_ERROR"
                ? "GRADE"
                : approvedRow.decision === "REDO"
                ? "REDO"
                : "GRADE";
            delete nextDirtyRef[id];
          }
        }

        const nextRowsArr = Array.from(latestBySubId.values());
        submissionsRef.current = nextRowsArr;
        noteEditsRef.current = nextNoteRef;
        overrideEditsRef.current = nextOverrideRef;
        decisionEditsRef.current = nextDecisionRef;
        dirtySubIdsRef.current = nextDirtyRef;
        setSubmissions(nextRowsArr);
        setNoteEdits(nextNoteRef);
        setOverrideEdits(nextOverrideRef);
        setDecisionEdits(nextDecisionRef);
        setDirtySubIds(nextDirtyRef);
      }

      if (!isOpStillValid()) return;

      // Step 3: Build explicitPushIds strictly from locked visible target set (Invariant C)
      const explicitPushIds: string[] = [];
      const seenPushIds = new Set<string>();
      const lockedCandidateIds = [
        ...toApproveIds,
        ...plan.alreadyPushableRows.map((s) => s.submissionId),
      ];
      for (const id of lockedCandidateIds) {
        if (seenPushIds.has(id)) continue;
        const row = latestBySubId.get(id);
        if (!row) continue;
        if (
          row.status === "VERIFIED" ||
          isRowReconciliationLocked(row) ||
          row.status === "SAVING" ||
          row.isActive === false
        ) {
          continue;
        }
        if (
          row.parseStatus === "PARSE_ERROR" &&
          !(row.status === "APPROVED" || (row.status === "FAILED" && Boolean(row.contentHash)))
        ) {
          continue;
        }
        const effectiveDecision: "GRADE" | "REDO" =
          isCheckpointTarget || row.parseStatus === "PARSE_ERROR"
            ? "GRADE"
            : decisionEditsRef.current[row.submissionId] ??
              (row.decision === "REDO" ? "REDO" : "GRADE");
        if (row.lmsCellStatus === "REDO_REQUESTED" && effectiveDecision === "GRADE") {
          continue;
        }
        seenPushIds.add(id);
        explicitPushIds.push(id);
      }

      if (explicitPushIds.length === 0) {
        setBanner({
          type: "info",
          text: "Không có bài nộp hợp lệ nào cần đẩy lên MindX LMS sau khi lọc các bài bị khóa/chờ đối chiếu.",
        });
        return;
      }

      await handleSaveToLms(explicitPushIds, {
        manageBusyExternally: true,
        latestSubmissions: Array.from(latestBySubId.values()),
        expectedScopeKey: scopeAtStart,
        opToken: myOpToken,
      });
    } catch (err: any) {
      if (isOpStillValid()) {
        setBanner({
          type: "error",
          text: err?.message || "Lỗi kết nối khi duyệt và đẩy điểm lên MindX LMS.",
        });
      }
    } finally {
      if (inFlightApproveSaveRef.current === myOpToken) {
        inFlightApproveSaveRef.current = null;
      }
      if (activeScopeRef.current === scopeAtStart) {
        setIsApprovingAndSavingLms(false);
      }
    }
  };

  const handleApproveAndSaveSingleLms = async (subArg: SubmissionItemDto): Promise<void> => {
    const scopeAtStart = currentScopeKey;
    if (inFlightApproveSaveRef.current?.startsWith(`${scopeAtStart}::`) || anyBusy) {
      return;
    }
    const sub =
      submissionsRef.current.find((item) => item.submissionId === subArg.submissionId) || subArg;
    if (isRowReconciliationLocked(sub)) {
      setBanner({
        type: "info",
        text: `Bài của '${sub.fullName}' đã gửi điểm lên LMS và đang khóa đối chiếu chỉ-đọc. Bấm "🔍 Đối chiếu LMS" để xác thực.`,
      });
      return;
    }
    if (sub.isActive === false) {
      setBanner({
        type: "error",
        text: `Học viên '${sub.fullName}' đã ngừng học (inactive) trong lớp nên không thể duyệt hoặc đẩy điểm lên LMS.`,
      });
      return;
    }
    const effectiveDecision: "GRADE" | "REDO" =
      isCheckpointTarget || sub.parseStatus === "PARSE_ERROR"
        ? "GRADE"
        : decisionEditsRef.current[sub.submissionId] ??
          (sub.decision === "REDO" ? "REDO" : "GRADE");
    if (sub.lmsCellStatus === "REDO_REQUESTED" && effectiveDecision === "GRADE") {
      setBanner({
        type: "error",
        text: `Bài của '${sub.fullName}' đang bị MindX LMS khóa Chấm điểm (chờ học viên nộp lại). Hãy chọn "Làm lại" để sửa ghi chú hoặc đợi học viên nộp bài mới.`,
      });
      return;
    }

    const myOpToken = `${scopeAtStart}::${++approveSaveOpSeqRef.current}`;
    inFlightApproveSaveRef.current = myOpToken;
    setIsApprovingAndSavingLms(true);
    setBusySubId(sub.submissionId);
    const isOpStillValid = () =>
      activeScopeRef.current === scopeAtStart && inFlightApproveSaveRef.current === myOpToken;

    try {
      const rowHasUnsaved = hasUnsavedLocalEditsForRow({
        row: sub,
        isCheckpointTarget,
        overrideEdits: overrideEditsRef.current,
        noteEdits: noteEditsRef.current,
        decisionEdits: decisionEditsRef.current,
        dirtySubIds: dirtySubIdsRef.current,
        pendingDraftSubIds: pendingDraftPromisesRef.current,
      });
      const isAlreadyCleanPushable =
        (sub.status === "APPROVED" || (sub.status === "FAILED" && Boolean(sub.contentHash))) &&
        !rowHasUnsaved;

      if (isAlreadyCleanPushable) {
        await handleSaveToLms(sub.submissionId, {
          manageBusyExternally: true,
          latestSubmissions: submissionsRef.current,
          expectedScopeKey: scopeAtStart,
          opToken: myOpToken,
        });
        return;
      }

      const approveResult = await handleApproveSingle(sub, {
        manageBusyExternally: true,
        expectedScopeKey: scopeAtStart,
        opToken: myOpToken,
      });
      if (!approveResult.ok || !isOpStillValid()) {
        return;
      }

      const approvedRow = approveResult.updated;
      const approvedDecision: "GRADE" | "REDO" =
        isCheckpointTarget || approvedRow.parseStatus === "PARSE_ERROR"
          ? "GRADE"
          : approvedRow.decision === "REDO"
          ? "REDO"
          : "GRADE";
      if (approvedRow.lmsCellStatus === "REDO_REQUESTED" && approvedDecision === "GRADE") {
        setBanner({
          type: "info",
          text: `Đã duyệt bài của '${approvedRow.fullName}', nhưng MindX LMS đang khóa Chấm điểm (chờ học viên nộp lại) nên chưa đẩy lên LMS.`,
        });
        return;
      }

      await handleSaveToLms(approvedRow.submissionId, {
        manageBusyExternally: true,
        latestSubmissions: submissionsRef.current,
        expectedScopeKey: scopeAtStart,
        opToken: myOpToken,
      });
    } catch (err: any) {
      if (isOpStillValid()) {
        setBanner({
          type: "error",
          text: err?.message || `Lỗi kết nối khi duyệt và lưu LMS cho '${sub.fullName}'.`,
        });
      }
    } finally {
      if (inFlightApproveSaveRef.current === myOpToken) {
        inFlightApproveSaveRef.current = null;
      }
      if (activeScopeRef.current === scopeAtStart) {
        setIsApprovingAndSavingLms(false);
        setBusySubId(null);
      }
    }
  };

  const handleReverifyLms = async (singleSubmissionId?: string) => {
    const scopeAtStart = currentScopeKey;
    if (singleSubmissionId) {
      setBusySubId(singleSubmissionId);
    } else {
      setIsReverifyingLms(true);
    }
    setBanner({
      type: "info",
      text: "Đang đối chiếu chỉ-đọc (read-only) trạng thái, điểm và nhận xét trên MindX LMS (0 lệnh ghi trùng)...",
    });
    try {
      const res = await fetch("/api/homework-grader/save-lms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId: normalizedClass,
          classCode: normalizedClass,
          sessionId,
          lessonId: columnInfo?.lessonId || activeLessonId || undefined,
          lessonKind,
          submissionId: singleSubmissionId,
          verifyOnly: true,
        }),
      });
      const json = await res.json().catch(() => null);
      if (activeScopeRef.current !== scopeAtStart) return;
      await loadPanelData(
        normalizedClass,
        lessonKind,
        stage,
        homeworkSessionNumber,
        homeworkLessonId,
        {
          preserveUnsavedEdits: true,
          resetSubIds: singleSubmissionId ? [singleSubmissionId] : undefined,
        }
      );
      onGradesSaved?.();
      if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
        window.dispatchEvent(
          new CustomEvent("mindx:report-card-refresh", { detail: { classId: normalizedClass } })
        );
      }

      const data = json?.data;
      const verifiedNum = Number(data?.verifiedCount || 0);
      const pendingVerifyNum = Number(data?.pendingVerificationCount || 0);
      if (!res.ok || !json?.success) {
        const firstErr =
          data?.results?.find((r: any) => !r.success && !r.pendingVerification)?.error ||
          json?.error ||
          "Đối chiếu chỉ-đọc trên LMS phát hiện sai lệch hoặc lỗi kết nối.";
        setBanner({
          type: "error",
          text: `Đối chiếu LMS: xác nhận ${verifiedNum} bài. Chi tiết: ${firstErr}`,
        });
        return;
      }
      if (pendingVerifyNum > 0) {
        setBanner({
          type: "info",
          text: `Đối chiếu chỉ-đọc hoàn tất${
            verifiedNum > 0 ? ` (xác nhận ${verifiedNum} bài VERIFIED)` : ""
          }, còn ${pendingVerifyNum} bài chưa đọc lại được nhận xét từ LMS — vẫn giữ khóa an toàn không gửi trùng.`,
        });
        return;
      }
      setBanner({
        type: "success",
        text: `Đã đối chiếu chỉ-đọc thành công ${verifiedNum} bài trên MindX LMS (✓ Đã lưu LMS, 0 lệnh ghi trùng)!`,
      });
    } catch (err: any) {
      if (activeScopeRef.current === scopeAtStart) {
        setBanner({
          type: "error",
          text: err?.message || "Lỗi kết nối khi đối chiếu chỉ-đọc trên LMS.",
        });
      }
    } finally {
      if (activeScopeRef.current === scopeAtStart) {
        setBusySubId(null);
        setIsReverifyingLms(false);
      }
    }
  };

  const anyBusy =
    isLoadingData ||
    isGeneratingRubric ||
    isSavingRubric ||
    isDownloadingAndGrading ||
    isApprovingAll ||
    isSavingLms ||
    isApprovingAndSavingLms ||
    isReverifyingLms ||
    Boolean(busySubId) ||
    Boolean(singleGradingSubId) ||
    Boolean(openingFileSubId) ||
    Boolean(approvingManualSubId);

  const isSubRedoLockedForGrade = (s: SubmissionItemDto) => {
    const curDec = isCheckpointTarget
      ? "GRADE"
      : decisionEdits[s.submissionId] ?? s.decision ?? "GRADE";
    return s.lmsCellStatus === "REDO_REQUESTED" && curDec === "GRADE";
  };

  const parseErrorCount = submissions.filter((s) => s.parseStatus === "PARSE_ERROR").length;
  const approvedCount = submissions.filter(
    (s) =>
      s.status === "APPROVED" &&
      s.isActive !== false &&
      !isRowReconciliationLocked(s) &&
      !isSubRedoLockedForGrade(s)
  ).length;
  const retryableFailedCount = submissions.filter(
    (s) =>
      s.status === "FAILED" &&
      Boolean(s.contentHash) &&
      s.isActive !== false &&
      !isRowReconciliationLocked(s) &&
      !isSubRedoLockedForGrade(s)
  ).length;
  const pendingVerificationCount = submissions.filter(
    (s) => s.status === "PENDING_VERIFICATION"
  ).length;
  const pushableLmsCount = approvedCount + retryableFailedCount;
  const verifiedCount = submissions.filter((s) => s.status === "VERIFIED").length;
  const waitingCount = submissions.filter(
    (s) =>
      s.parseStatus === "PARSED" &&
      s.status === "WAITING_APPROVAL" &&
      s.isActive !== false &&
      !isRowReconciliationLocked(s) &&
      !isSubRedoLockedForGrade(s)
  ).length;
  const activePendingDraftSubIds = {
    ...savingDraftSubIds,
    ...pendingDraftPromisesRef.current,
  };
  const orphanedDraftList = Object.values(orphanedUnsavedDrafts).filter(
    (d) => d.scopeKey === currentScopeKey
  );
  const batchApproveAndSavePlan = computeBatchApproveAndSavePlan({
    submissions,
    isCheckpointTarget,
    overrideEdits,
    noteEdits,
    decisionEdits,
    dirtySubIds,
    pendingDraftSubIds: activePendingDraftSubIds,
  });
  const actionableApproveAndSaveCount = batchApproveAndSavePlan.actionableCount;
  const approveAndSaveButtonTitle = (() => {
    if (orphanedDraftList.length > 0) {
      return `Còn ${orphanedDraftList.length} bản nháp chưa lưu ở mục Khôi phục riêng — cần sao chép hoặc bỏ nháp trước khi đẩy lên LMS.`;
    }
    if (batchApproveAndSavePlan.blockedManualParseErrorRows.length > 0) {
      return `Có ${batchApproveAndSavePlan.blockedManualParseErrorRows.length} bài lỗi file có chỉnh sửa chấm tay chưa bấm "Duyệt chấm tay".`;
    }
    const excludedParts: string[] = [];
    if (batchApproveAndSavePlan.excludedInvalidScoreCount > 0) {
      excludedParts.push(
        `${batchApproveAndSavePlan.excludedInvalidScoreCount} bài điểm không hợp lệ (cần số nguyên 0–100)`
      );
    }
    if (batchApproveAndSavePlan.excludedInactiveCount > 0) {
      excludedParts.push(`${batchApproveAndSavePlan.excludedInactiveCount} học viên ngừng học`);
    }
    if (batchApproveAndSavePlan.excludedParseErrorCount > 0) {
      excludedParts.push(`${batchApproveAndSavePlan.excludedParseErrorCount} bài lỗi file (PARSE_ERROR)`);
    }
    if (batchApproveAndSavePlan.excludedPendingVerificationCount > 0) {
      excludedParts.push(`${batchApproveAndSavePlan.excludedPendingVerificationCount} bài chờ đối chiếu LMS`);
    }
    if (batchApproveAndSavePlan.excludedRedoLockedCount > 0) {
      excludedParts.push(`${batchApproveAndSavePlan.excludedRedoLockedCount} bài đang khóa REDO trên LMS`);
    }
    if (batchApproveAndSavePlan.excludedVerifiedCount > 0) {
      excludedParts.push(`${batchApproveAndSavePlan.excludedVerifiedCount} bài đã lưu LMS`);
    }
    if (batchApproveAndSavePlan.excludedNotReadyCount > 0) {
      excludedParts.push(`${batchApproveAndSavePlan.excludedNotReadyCount} bài chưa chấm`);
    }
    if (actionableApproveAndSaveCount === 0) {
      return excludedParts.length > 0
        ? `Chưa có bài sẵn sàng đẩy LMS (đang loại trừ: ${excludedParts.join(", ")}).`
        : "Chưa có bài nộp hợp lệ để duyệt và đẩy lên LMS.";
    }
    const modeBreakdown =
      batchApproveAndSavePlan.redoCount > 0
        ? `${batchApproveAndSavePlan.gradeCount} chấm điểm, ${batchApproveAndSavePlan.redoCount} yêu cầu làm lại (REDO)`
        : `${batchApproveAndSavePlan.gradeCount} chấm điểm`;
    const stepBreakdown = `${batchApproveAndSavePlan.toApproveRows.length} bài cần duyệt + ${batchApproveAndSavePlan.alreadyPushableRows.length} bài sẵn sàng đẩy`;
    const excludedSuffix =
      excludedParts.length > 0 ? `. Tự động loại trừ: ${excludedParts.join(", ")}.` : ".";
    return `Duyệt và đẩy ${actionableApproveAndSaveCount} bài lên MindX LMS (${modeBreakdown}; gồm ${stepBreakdown})${excludedSuffix}`;
  })();
  const batchSaveToLmsGuard = validateBeforeSaveToLms({
    submissions,
    isCheckpointTarget,
    overrideEdits,
    noteEdits,
    decisionEdits,
    dirtySubIds,
    pendingDraftSubIds: activePendingDraftSubIds,
    orphanedDrafts: orphanedUnsavedDrafts,
  });
  const hasAnyUnsavedWork =
    !batchSaveToLmsGuard.ok ||
    orphanedDraftList.length > 0 ||
    hasUnsavedRubricEdits({
      savedRubric: rubric,
      rubricTitle,
      rubricPrompt,
      rubricCriteria,
      showRubricEditor,
      rubricDirty: rubricDirtyRef.current,
      hasPendingRubricAttachments: promptImages.length > 0 || Boolean(pendingDatasetFile),
    });

  const homeworkColumns: AvailableColumnDto[] = availableColumns.filter((c) => !c.isCheckpoint);
  const fallbackHomeworkOptions: AvailableColumnDto[] =
    homeworkColumns.length > 0
      ? homeworkColumns
      : [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({
          columnId: `FALLBACK_HW_${n}`,
          lessonId: "",
          title: `Homework ${n}`,
          sessionNumber: n,
          lessonType: "REVIEW_AND_PRACTICE",
          isCheckpoint: false,
          cpStage: null,
          submittedCount: 0,
          ungradedCount: 0,
          gradedCount: 0,
        }));
  const selectedHwOptionValue = isCheckpointTarget
    ? ""
    : homeworkLessonId
    ? `${homeworkSessionNumber}::${homeworkLessonId}`
    : `${homeworkSessionNumber}::`;

  return (
    <div
      ref={panelRootRef}
      data-testid="checkpoint-grader-panel"
      className="mindx-card mindx-card-purple rounded-2xl overflow-hidden shadow-xl"
    >
      {/* Collapsible Header */}
      <button
        type="button"
        data-testid="toggle-checkpoint-grader-btn"
        onClick={() => setIsOpen((prev) => !prev)}
        className="w-full px-4 sm:px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 text-left hover:bg-slate-500/10 transition cursor-pointer"
      >
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="neo-ws-badge-purple px-2.5 py-1 rounded-lg text-xs font-black mindx-dark-keep">
            🎯 CHẤM BTVN &amp; CHECKPOINT AI
          </span>
          <span className="neo-title-text text-sm font-black">
            Chấm Bài Tập &amp; Checkpoint (Thang 100 • BTVN B1–B8 &amp; CP1/CP2)
          </span>
          {!isRobotics && rubric && (
            <span className="px-2 py-0.5 rounded-full text-[11px] mindx-badge-emerald">
              Barem: {rubric.rubricId} (100đ)
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 text-xs font-bold opacity-80">
          <span>{isOpen ? "Thu gọn" : "Mở khung chấm"}</span>
          {isOpen ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        </div>
      </button>

      {isOpen && (
        <div className="border-t border-slate-300 dark:border-slate-700/80 p-5 space-y-4">
          {isRobotics ? (
            <div className="p-4 rounded-xl mindx-warm-box flex items-start gap-3 text-xs leading-relaxed">
              <ShieldAlert className="w-5 h-5 shrink-0 mt-0.5" />
              <div>
                <p className="font-bold text-sm">
                  Lớp Robotics ({normalizedClass}) kiểm tra trực tiếp trên giấy (Buổi 4 &amp; Buổi 8)
                </p>
                <p className="mt-1">
                  Các lớp Robotics không nộp bài thực hành trên Tab Chấm bài (#tab-3) của LMS. Giáo
                  viên nhập điểm Lý thuyết &amp; Thực hành trực tiếp trên LMS, sau đó sang mục{" "}
                  <Link
                    href={`/session-comments?classId=${encodeURIComponent(normalizedClass)}`}
                    className="underline font-bold"
                  >
                    Nhận xét buổi học
                  </Link>{" "}
                  để Bot tự tính 9 ô Điểm Năng lực `[ĐNL]` và viết nhận xét.
                </p>
              </div>
            </div>
          ) : (
            <>
              {/* Stage Selector + Rubric Toggle + Shortcut to Session Comments */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-testid="cp-stage-1-btn"
                    disabled={anyBusy}
                    onClick={() => {
                      setLessonKind("CHECKPOINT");
                      setStage(1);
                      setHomeworkLessonId("");
                    }}
                    className={`px-3.5 py-2 rounded-xl text-xs cursor-pointer ${
                      isCheckpointTarget && stage === 1
                        ? "neo-tab-active"
                        : "neo-tab-idle"
                    }`}
                  >
                    Checkpoint 1 (Buổi 5)
                  </button>
                  <button
                    type="button"
                    data-testid="cp-stage-2-btn"
                    disabled={anyBusy}
                    onClick={() => {
                      setLessonKind("CHECKPOINT");
                      setStage(2);
                      setHomeworkLessonId("");
                    }}
                    className={`px-3.5 py-2 rounded-xl text-xs cursor-pointer ${
                      isCheckpointTarget && stage === 2
                        ? "neo-tab-active"
                        : "neo-tab-idle"
                    }`}
                  >
                    Checkpoint 2 (Buổi 9)
                  </button>

                  <select
                    aria-label="Chọn bài tập về nhà (BTVN)"
                    data-testid="hw-column-select"
                    disabled={anyBusy}
                    value={selectedHwOptionValue}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (!val) return;
                      const [sessStr, lid] = val.split("::");
                      const parsedNum = parseInt(sessStr, 10);
                      if (Number.isFinite(parsedNum) && parsedNum >= 1) {
                        setLessonKind("HOMEWORK");
                        setHomeworkSessionNumber(parsedNum);
                        setHomeworkLessonId(lid || "");
                      }
                    }}
                    className={`px-3 py-2 rounded-xl text-xs font-bold cursor-pointer max-w-[260px] ${
                      !isCheckpointTarget
                        ? "neo-tab-active"
                        : "neo-tab-idle"
                    }`}
                  >
                    <option value="">— Chọn BTVN (B1–B8) —</option>
                    {fallbackHomeworkOptions.map((col) => {
                      const val = `${col.sessionNumber}::${col.lessonId}`;
                      const shortTitle =
                        col.title.length > 34 ? `${col.title.slice(0, 34)}…` : col.title;
                      const badge =
                        col.ungradedCount > 0 ? ` (${col.ungradedCount} chờ chấm)` : "";
                      return (
                        <option key={col.columnId} value={val}>
                          {`B${col.sessionNumber}: ${shortTitle}${badge}`}
                        </option>
                      );
                    })}
                  </select>

                  {columnInfo && (
                    <span className="px-2.5 py-1 rounded-lg text-xs font-semibold bg-slate-200/80 dark:bg-slate-800/80 text-slate-700 dark:text-slate-300">
                      Cột LMS: <strong>{columnInfo.title}</strong>
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-testid="toggle-rubric-editor-btn"
                    onClick={() => setShowRubricEditor((prev) => !prev)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold border border-purple-500/40 bg-purple-500/10 text-purple-800 dark:text-purple-200 hover:bg-purple-500/20 transition cursor-pointer"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>
                      {rubric
                        ? `${showRubricEditor ? "Ẩn" : "Xem / Sửa"} Barem 100đ (${rubric.criteria.length} tiêu chí${
                            datasetFiles.length > 0 ? ` • ${datasetFiles.join(", ")}` : ""
                          })`
                        : "Thiết lập Đề bài & Barem 100đ bằng AI"}
                    </span>
                  </button>

                  <Link
                    href={`/session-comments?classId=${encodeURIComponent(normalizedClass)}`}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold border border-sky-500/40 bg-sky-500/10 text-sky-800 dark:text-sky-200 hover:bg-sky-500/20 transition"
                    title="Sau khi đẩy điểm Checkpoint lên LMS, điểm LT/TH tự đồng bộ sang Nhận xét Buổi 5/9"
                  >
                    <MessageSquareShare className="w-3.5 h-3.5" />
                    <span>Sang Nhận xét Buổi {sessionNumber}</span>
                  </Link>
                </div>
              </div>

              {/* Banner */}
              {banner && (
                <div
                  data-testid="checkpoint-grader-banner"
                  className={`p-3 rounded-xl text-xs font-semibold flex items-start justify-between gap-2 border ${
                    banner.type === "success"
                      ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-900 dark:text-emerald-200"
                      : banner.type === "error"
                      ? "bg-rose-500/15 border-rose-500/40 text-rose-900 dark:text-rose-200"
                      : "bg-sky-500/15 border-sky-500/40 text-sky-900 dark:text-sky-200"
                  }`}
                >
                  <span>{banner.text}</span>
                  <button
                    type="button"
                    onClick={() => setBanner(null)}
                    className="opacity-70 hover:opacity-100 px-1 cursor-pointer"
                  >
                    ✕
                  </button>
                </div>
              )}

              {/* Collapsible Rubric & Dataset Editor */}
              {showRubricEditor && (
                <div
                  data-testid="checkpoint-rubric-editor"
                  className="p-4 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-100/90 dark:bg-slate-900/70 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-xs font-extrabold uppercase tracking-wide text-purple-800 dark:text-purple-300">
                      📋 Đề bài &amp; Barem Chấm Điểm Chuẩn 100 Điểm ({courseCode || normalizedClass}{" "}
                      • Buổi {sessionNumber})
                    </div>
                    <span
                      className={`px-2.5 py-0.5 rounded-full text-xs font-bold ${
                        criteriaPointsSum === 100
                          ? "mindx-badge-emerald"
                          : "mindx-badge-amber"
                      }`}
                    >
                      Tổng điểm tiêu chí: {criteriaPointsSum}/100đ
                    </span>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-bold mb-1">Tiêu đề bài kiểm tra</label>
                      <input
                        type="text"
                        value={rubricTitle}
                        onChange={(e) => {
                          rubricDirtyRef.current = true;
                          setRubricTitle(e.target.value);
                        }}
                        placeholder="VD: Bài kiểm tra định kỳ lần 1 (CP1)"
                        className="w-full px-3 py-2 rounded-lg text-xs border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div className="flex flex-wrap items-end gap-2">
                      <label className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 cursor-pointer hover:border-purple-500">
                        <Upload className="w-3.5 h-3.5 text-purple-600 dark:text-purple-400" />
                        <span>Ảnh chụp đề bài ({promptImages.length}/3)</span>
                        <input
                          type="file"
                          accept="image/png,image/jpeg,image/webp"
                          multiple
                          onChange={handlePromptImagesChange}
                          className="hidden"
                        />
                      </label>

                      <label className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 cursor-pointer hover:border-emerald-500">
                        <FileCode2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                        <span>
                          {pendingDatasetFile
                            ? `Dataset mới: ${pendingDatasetFile.fileName}`
                            : datasetFiles.length > 0
                            ? `Dataset mẫu: ${datasetFiles.join(", ")}`
                            : "Đính kèm Dataset mẫu (.csv)"}
                        </span>
                        <input
                          type="file"
                          accept=".csv,.tsv,.json,.txt"
                          onChange={handleDatasetFileChange}
                          className="hidden"
                        />
                      </label>

                      <button
                        type="button"
                        disabled={anyBusy}
                        onClick={handleGenerateAiRubric}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-extrabold bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white cursor-pointer mindx-dark-keep"
                      >
                        {isGeneratingRubric ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Sparkles className="w-3.5 h-3.5" />
                        )}
                        <span>AI Tạo Barem 100đ</span>
                      </button>
                    </div>
                  </div>

                  {promptImages.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                      {promptImages.map((img, i) => (
                        <span
                          key={i}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-purple-500/15 border border-purple-500/30 font-semibold"
                        >
                          <span>🖼️ {img.name}</span>
                          <button
                            type="button"
                            onClick={() =>
                              setPromptImages((prev) => prev.filter((_, idx) => idx !== i))
                            }
                            className="opacity-75 hover:opacity-100 cursor-pointer"
                          >
                            ✕
                          </button>
                        </span>
                      ))}
                    </div>
                  )}

                  <div>
                    <label className="block text-[11px] font-bold mb-1">
                      Đề bài &amp; hướng dẫn chấm
                    </label>
                    <textarea
                      rows={3}
                      value={rubricPrompt}
                      onChange={(e) => {
                        rubricDirtyRef.current = true;
                        setRubricPrompt(e.target.value);
                      }}
                      placeholder="Dán câu hỏi đề bài Checkpoint, tên file dữ liệu hoặc bấm AI Tạo Barem từ ảnh chụp đề..."
                      className="w-full px-3 py-2 rounded-lg text-xs border-2 border-[#0f172a] dark:border-slate-600 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    />
                  </div>

                  {/* Criteria rows */}
                  <div className="space-y-2">
                    {rubricCriteria.map((crit, idx) => (
                      <div
                        key={crit.criterionId || idx}
                        className="p-2.5 rounded-lg border border-slate-300 dark:border-slate-700/80 bg-white dark:bg-slate-950/80 grid grid-cols-1 md:grid-cols-12 gap-2 items-start"
                      >
                        <div className="md:col-span-4">
                          <label className="block text-[10px] font-bold opacity-75">
                            Tiêu chí #{idx + 1}
                          </label>
                          <input
                            type="text"
                            value={crit.name}
                            onChange={(e) => {
                              rubricDirtyRef.current = true;
                              setRubricCriteria((prev) =>
                                prev.map((c, i) => (i === idx ? { ...c, name: e.target.value } : c))
                              );
                            }}
                            className="w-full px-2.5 py-1.5 rounded text-xs border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                          />
                        </div>
                        <div className="md:col-span-2">
                          <label className="block text-[10px] font-bold opacity-75">
                            Điểm tối đa (nguyên)
                          </label>
                          <input
                            type="number"
                            min={1}
                            max={100}
                            step={1}
                            value={crit.maxPoints}
                            onChange={(e) => {
                              rubricDirtyRef.current = true;
                              setRubricCriteria((prev) =>
                                prev.map((c, i) =>
                                  i === idx
                                    ? { ...c, maxPoints: Math.round(Number(e.target.value) || 0) }
                                    : c
                                )
                              );
                            }}
                            className="w-full px-2.5 py-1.5 rounded text-xs font-bold border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                          />
                        </div>
                        <div className="md:col-span-5">
                          <label className="block text-[10px] font-bold opacity-75">
                            Mô tả &amp; Đáp án / Code đối chiếu
                          </label>
                          <input
                            type="text"
                            value={crit.description}
                            onChange={(e) => {
                              rubricDirtyRef.current = true;
                              setRubricCriteria((prev) =>
                                prev.map((c, i) =>
                                  i === idx ? { ...c, description: e.target.value } : c
                                )
                              );
                            }}
                            className="w-full px-2.5 py-1.5 rounded text-xs border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                          />
                        </div>
                        <div className="md:col-span-1 flex justify-end pt-4">
                          <button
                            type="button"
                            disabled={rubricCriteria.length <= 1}
                            onClick={() => {
                              rubricDirtyRef.current = true;
                              setRubricCriteria((prev) => prev.filter((_, i) => i !== idx));
                            }}
                            className="p-1.5 rounded text-rose-600 dark:text-rose-400 hover:bg-rose-500/15 disabled:opacity-30 cursor-pointer"
                            title="Xóa tiêu chí"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <button
                      type="button"
                      disabled={anyBusy || rubricCriteria.length >= 8}
                      onClick={() => {
                        rubricDirtyRef.current = true;
                        setRubricCriteria((prev) =>
                          prev.length >= 8
                            ? prev
                            : [
                                ...prev,
                                {
                                  criterionId: `CRIT_${String(prev.length + 1).padStart(2, "0")}`,
                                  name: `Tiêu chí ${prev.length + 1}`,
                                  maxPoints: 10,
                                  description: "",
                                  expectedSnippetOrConcept: "",
                                },
                              ]
                        );
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold border border-slate-300 dark:border-slate-700 hover:bg-slate-200/60 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Thêm tiêu chí ({rubricCriteria.length}/8)</span>
                    </button>

                    <button
                      type="button"
                      data-testid="save-manual-rubric-btn"
                      disabled={anyBusy}
                      onClick={handleSaveManualRubric}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-extrabold bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white cursor-pointer mindx-dark-keep"
                    >
                      {isSavingRubric ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Save className="w-3.5 h-3.5" />
                      )}
                      <span>Lưu Barem 100đ</span>
                    </button>
                  </div>
                </div>
              )}

              {/* 2-Step Human-in-the-Loop Action Bar */}
              <div className="p-3.5 rounded-xl border border-slate-300 dark:border-slate-700/80 bg-slate-100/80 dark:bg-slate-900/60 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2 text-xs font-semibold">
                  <span className="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700">
                    Đã nộp: <strong>{submissions.length}</strong>
                  </span>
                  <span className="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700">
                    Nghỉ / Chưa làm: <strong>{absentStudents.length}</strong>
                  </span>
                  {parseErrorCount > 0 && (
                    <span className="px-2.5 py-1 rounded-lg mindx-badge-amber">
                      Cảnh báo file: {parseErrorCount}
                    </span>
                  )}
                  <span className="px-2.5 py-1 rounded-lg mindx-badge-blue">
                    Chờ duyệt: {waitingCount} • Đã duyệt: {approvedCount}
                  </span>
                  {pendingVerificationCount > 0 && (
                    <span
                      data-testid="cp-pending-verification-count"
                      className="px-2.5 py-1 rounded-lg mindx-badge-amber"
                    >
                      ⏳ Chờ đối chiếu LMS: {pendingVerificationCount}
                    </span>
                  )}
                  <span className="px-2.5 py-1 rounded-lg mindx-badge-emerald">
                    Đã lưu LMS: {verifiedCount}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="Chế độ chấm AI"
                    data-testid="hw-grading-mode-select"
                    disabled={anyBusy}
                    value={gradingMode}
                    onChange={(e) =>
                      setGradingMode(e.target.value === "STRICT" ? "STRICT" : "ENCOURAGING")
                    }
                    title="Chấm khuyến khích: cộng điểm phần làm đúng, lỗi chính tả/viết dở trừ nhẹ. Chấm chặt barem: chấm sát từng tiêu chí và kết quả chạy thử."
                    className="neo-tab-idle px-2.5 py-2 rounded-xl text-xs font-bold shadow-[2px_2px_0px_#0f172a] dark:shadow-[2px_2px_0px_#020617] cursor-pointer max-w-[185px] disabled:opacity-50"
                  >
                    <option value="ENCOURAGING">Chấm khuyến khích</option>
                    <option value="STRICT">Chấm chặt barem</option>
                  </select>

                  <button
                    type="button"
                    data-testid="cp-refresh-btn"
                    disabled={anyBusy}
                    onClick={() => void handleRefreshPanelData(false)}
                    className="inline-flex items-center gap-1 px-2.5 py-2 rounded-xl text-xs font-bold border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 hover:opacity-90 disabled:opacity-50 cursor-pointer"
                    title="Làm mới trạng thái bài nộp (giữ nguyên các chỉnh sửa chưa lưu)"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isLoadingData ? "animate-spin" : ""}`} />
                  </button>

                  {hasAnyUnsavedWork && (
                    <button
                      type="button"
                      data-testid="cp-discard-reload-btn"
                      disabled={anyBusy}
                      onClick={() => void handleRefreshPanelData(true)}
                      className="inline-flex items-center gap-1 px-2.5 py-2 rounded-xl text-xs font-bold border border-rose-500/60 bg-rose-100 text-rose-900 dark:bg-rose-950 dark:text-rose-100 dark:border-rose-400/60 hover:opacity-90 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                      title="Hủy các chỉnh sửa chưa lưu (có hộp thoại xác nhận) và tải lại nguyên bản từ máy chủ"
                    >
                      <span>Hủy nháp &amp; tải lại</span>
                    </button>
                  )}

                  <button
                    type="button"
                    data-testid="cp-download-grade-btn"
                    disabled={anyBusy}
                    onClick={handleDownloadAndGradeAi}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-extrabold bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white shadow cursor-pointer mindx-dark-keep"
                  >
                    {isDownloadingAndGrading ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Download className="w-3.5 h-3.5" />
                    )}
                    <span>1. Tải bài &amp; Chấm nháp AI</span>
                  </button>

                  {pendingVerificationCount > 0 && (
                    <button
                      type="button"
                      data-testid="cp-reverify-lms-btn"
                      disabled={anyBusy}
                      onClick={() => void handleReverifyLms()}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-extrabold bg-sky-700 hover:bg-sky-800 disabled:opacity-50 text-white shadow cursor-pointer mindx-dark-keep"
                      title="Đối chiếu chỉ-đọc lại điểm & nhận xét trên LMS (tuyệt đối không gửi lại lệnh chấm điểm)"
                    >
                      {isReverifyingLms ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="w-3.5 h-3.5" />
                      )}
                      <span>🔍 Đối chiếu LMS ({pendingVerificationCount})</span>
                    </button>
                  )}

                  <button
                    type="button"
                    data-testid="cp-approve-and-save-lms-btn"
                    disabled={anyBusy || actionableApproveAndSaveCount === 0}
                    title={approveAndSaveButtonTitle}
                    onMouseDown={() => {
                      suppressBlurSaveRef.current.__ALL__ = true;
                      setTimeout(() => {
                        delete suppressBlurSaveRef.current.__ALL__;
                      }, 600);
                    }}
                    onClick={() => void handleApproveAndSaveAllLms()}
                    className="neo-btn-emerald inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-extrabold disabled:opacity-50 cursor-pointer mindx-dark-keep"
                  >
                    {isApprovingAndSavingLms || isSavingLms || isApprovingAll ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Send className="w-3.5 h-3.5" />
                    )}
                    <span>2. ✅ Duyệt &amp; Đẩy LMS ({actionableApproveAndSaveCount})</span>
                  </button>
                </div>
              </div>

              {orphanedDraftList.length > 0 && (
                <div
                  data-testid="cp-orphaned-drafts-panel"
                  className="rounded-xl border-2 border-slate-900 dark:border-amber-400 bg-amber-50 dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-[3px_3px_0px_#0f172a] dark:shadow-[3px_3px_0px_#020617] p-3 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-extrabold">
                      Bản nháp chưa lưu không còn trong danh sách tải lại ({orphanedDraftList.length})
                    </span>
                  </div>
                  <div className="space-y-1.5">
                    {orphanedDraftList.map((draft) => (
                      <div
                        key={draft.submissionId}
                        data-testid={`cp-orphaned-draft-${draft.submissionId}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-900/25 dark:border-slate-600 bg-white dark:bg-slate-800 px-2.5 py-2 text-xs"
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="font-bold">
                            {draft.fullName} ({draft.submissionId}) — Điểm:{" "}
                            <span className="font-extrabold">{draft.score || "(trống)"}</span>
                          </div>
                          {draft.note && (
                            <div className="text-[11px] text-slate-700 dark:text-slate-300 truncate">
                              {draft.note}
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            data-testid={`cp-copy-orphan-${draft.submissionId}`}
                            onClick={() => void handleCopyOrphanedDraft(draft)}
                            className="neo-btn-neutral px-2 py-1 rounded-lg text-[11px] font-bold cursor-pointer"
                            title="Sao chép điểm và nhận xét chưa lưu để dán lại thủ công"
                          >
                            Sao chép
                          </button>
                          <button
                            type="button"
                            data-testid={`cp-discard-orphan-${draft.submissionId}`}
                            onClick={() => handleDiscardOrphanedDraft(draft.submissionId)}
                            className="px-2 py-1 rounded-lg text-[11px] font-bold border-2 border-slate-900 dark:border-rose-400 bg-rose-100 dark:bg-rose-950 text-rose-900 dark:text-rose-100 cursor-pointer"
                            title="Bỏ bản nháp chưa lưu này"
                          >
                            Bỏ nháp
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Roster Grading Table */}
              <div className="rounded-xl overflow-hidden border border-slate-300 dark:border-slate-700/80">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="mindx-thead text-[11px] uppercase font-bold">
                      <tr>
                        <th className="px-3 py-2.5 w-44">Học viên</th>
                        <th className="px-2.5 py-2.5 w-24 text-center">Quiz (LT)</th>
                        <th className="px-3 py-2.5 min-w-[180px]">Tệp bài nộp thực hành</th>
                        <th className="px-2.5 py-2.5 w-36 text-center">Điểm TH (0-100)</th>
                        <th className="px-3 py-2.5 min-w-[240px]">Nhận xét lưu LMS</th>
                        <th className="px-2.5 py-2.5 w-32 text-center">Trạng thái</th>
                        <th className="px-3 py-2.5 min-w-[180px] text-right">Thao tác</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                      {submissions.map((sub) => {
                        const isExpanded = Boolean(expandedSubIds[sub.submissionId]);
                        const isParseErr = sub.parseStatus === "PARSE_ERROR";
                        const isPendingVerificationStatus = sub.status === "PENDING_VERIFICATION";
                        const isReconciliationLocked = isRowReconciliationLocked(sub);
                        const isInactiveStudent = sub.isActive === false;
                        const isPendingVerification = isReconciliationLocked || isInactiveStudent;
                        const isManualParseErrApproved =
                          isParseErr &&
                          (sub.status === "APPROVED" ||
                            sub.status === "PENDING_VERIFICATION" ||
                            sub.status === "VERIFIED" ||
                            (sub.status === "FAILED" && Boolean(sub.contentHash)));
                        const canPushToLms =
                          !isReconciliationLocked &&
                          !isInactiveStudent &&
                          (sub.status === "APPROVED" ||
                            (sub.status === "FAILED" && Boolean(sub.contentHash)));
                        const canGradeSingle =
                          !isReconciliationLocked &&
                          !isInactiveStudent &&
                          !(
                            isParseErr &&
                            (sub.status === "APPROVED" || sub.status === "VERIFIED")
                          );
                        const isRowBusy = busySubId === sub.submissionId;
                        const isRowSingleGrading = singleGradingSubId === sub.submissionId;
                        const isRowOpeningFile = openingFileSubId === sub.submissionId;
                        const isRowApprovingManual = approvingManualSubId === sub.submissionId;
                        const effectiveScore =
                          typeof sub.teacherOverrideScore === "number" &&
                          Number.isFinite(sub.teacherOverrideScore)
                            ? sub.teacherOverrideScore
                            : Number.isFinite(Number(sub.calculatedScore))
                            ? Number(sub.calculatedScore)
                            : 0;
                        const isManualMarker = isManualTeacherCriteria(sub.criteriaGrades);
                        const hasAiCriteria = sub.criteriaGrades.length > 0 && !isManualMarker;
                        const hasDisplayScore =
                          (typeof sub.teacherOverrideScore === "number" &&
                            Number.isFinite(sub.teacherOverrideScore)) ||
                          hasAiCriteria ||
                          isManualMarker ||
                          (sub.status !== "PENDING" &&
                            sub.status !== "FAILED" &&
                            sub.calculatedScore > 0);
                        const isRedoLockedGrade = isSubRedoLockedForGrade(sub);
                        const rowEffectiveDecision: "GRADE" | "REDO" =
                          isCheckpointTarget || isParseErr
                            ? "GRADE"
                            : decisionEdits[sub.submissionId] ??
                              (sub.decision === "REDO" ? "REDO" : "GRADE");
                        const rowOverrideStr = (
                          Object.prototype.hasOwnProperty.call(overrideEdits, sub.submissionId)
                            ? String(overrideEdits[sub.submissionId] ?? "")
                            : typeof sub.teacherOverrideScore === "number" &&
                              Number.isFinite(sub.teacherOverrideScore)
                            ? String(sub.teacherOverrideScore)
                            : ""
                        ).trim();
                        const rowHasInvalidGradeScore = (() => {
                          if (isParseErr || isReconciliationLocked || isInactiveStudent) return false;
                          const reqInt = isCheckpointTarget || rowEffectiveDecision === "GRADE";
                          if (rowOverrideStr !== "") {
                            const n = Number(rowOverrideStr);
                            return (
                              !Number.isFinite(n) ||
                              n < 0 ||
                              n > 100 ||
                              (reqInt && !Number.isInteger(n))
                            );
                          }
                          if (reqInt && hasDisplayScore) {
                            return (
                              !Number.isFinite(effectiveScore) ||
                              effectiveScore < 0 ||
                              effectiveScore > 100 ||
                              !Number.isInteger(effectiveScore)
                            );
                          }
                          return false;
                        })();
                        const rowHasUnsavedEdits = hasUnsavedLocalEditsForRow({
                          row: sub,
                          isCheckpointTarget,
                          overrideEdits,
                          noteEdits,
                          decisionEdits,
                          dirtySubIds,
                          pendingDraftSubIds: activePendingDraftSubIds,
                        });
                        const isRowRetryableFailedClean =
                          sub.status === "FAILED" &&
                          Boolean(sub.contentHash) &&
                          !isReconciliationLocked &&
                          !rowHasUnsavedEdits;
                        const isRowApprovedClean =
                          sub.status === "APPROVED" && !rowHasUnsavedEdits;
                        const isRowVerifiedClean =
                          sub.status === "VERIFIED" && !rowHasUnsavedEdits;
                        const showParsedContextualActionBtn =
                          !isParseErr &&
                          sub.parseStatus === "PARSED" &&
                          !isReconciliationLocked &&
                          !isInactiveStudent &&
                          !isRedoLockedGrade &&
                          !isRowVerifiedClean;
                        const rowSaveToLmsGuard = canPushToLms
                          ? validateBeforeSaveToLms({
                              submissions,
                              singleSubmissionId: sub.submissionId,
                              isCheckpointTarget,
                              overrideEdits,
                              noteEdits,
                              decisionEdits,
                              dirtySubIds,
                              pendingDraftSubIds: activePendingDraftSubIds,
                            })
                          : { ok: true as const };
                        const showRowErrorNote =
                          Boolean(sub.errorMessage) &&
                          (sub.status === "FAILED" || sub.status === "PENDING") &&
                          !isRedoLockedGrade;

                        return (
                          <React.Fragment key={sub.submissionId}>
                            <tr className="bg-white/90 dark:bg-slate-900/80 hover:bg-slate-100/90 dark:hover:bg-slate-800/60 transition">
                              <td className="px-3 py-2.5 font-bold text-slate-900 dark:text-white">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span>{sub.fullName}</span>
                                  {sub.taskLabel && (
                                    <span className="px-1.5 py-0.5 rounded text-[10px] font-bold mindx-badge-purple">
                                      {sub.taskLabel}
                                    </span>
                                  )}
                                </div>
                                <div className="text-[10px] font-mono opacity-60 truncate max-w-[165px]">
                                  {sub.submissionId}
                                </div>
                              </td>
                              <td className="px-2.5 py-2.5 text-center font-bold text-sky-700 dark:text-sky-300">
                                {typeof sub.quizScore === "number" ? `${sub.quizScore}/100` : "—"}
                              </td>
                              <td className="px-3 py-2.5">
                                <div className="font-mono text-[11px] break-all">
                                  {sub.originalFileName || "(Chưa tải tệp)"}
                                </div>
                                {isParseErr ? (
                                  <button
                                    type="button"
                                    data-testid={`cp-expand-row-btn-${sub.studentId}`}
                                    onClick={() =>
                                      setExpandedSubIds((prev) => ({
                                        ...prev,
                                        [sub.submissionId]: !prev[sub.submissionId],
                                      }))
                                    }
                                    className="mt-1 inline-flex items-center gap-1 text-[11px] font-bold text-amber-800 dark:text-amber-300 hover:underline cursor-pointer"
                                  >
                                    {isExpanded ? (
                                      <ChevronDown className="w-3 h-3" />
                                    ) : (
                                      <ChevronRight className="w-3 h-3" />
                                    )}
                                    <span>
                                      {isExpanded ? "Thu gọn xử lý" : "Mở xem & Chấm tay"}
                                    </span>
                                  </button>
                                ) : (
                                  (sub.criteriaGrades.length > 0 || sub.codePreview) && (
                                    <button
                                      type="button"
                                      data-testid={`cp-expand-row-btn-${sub.studentId}`}
                                      onClick={() =>
                                        setExpandedSubIds((prev) => ({
                                          ...prev,
                                          [sub.submissionId]: !prev[sub.submissionId],
                                        }))
                                      }
                                      className="mt-1 inline-flex items-center gap-1 text-[11px] font-bold text-purple-700 dark:text-purple-300 hover:underline cursor-pointer"
                                    >
                                      {isExpanded ? (
                                        <ChevronDown className="w-3 h-3" />
                                      ) : (
                                        <ChevronRight className="w-3 h-3" />
                                      )}
                                      <span>
                                        {isExpanded ? "Ẩn chi tiết tiêu chí & code" : "Xem tiêu chí & code"}
                                      </span>
                                    </button>
                                  )
                                )}
                              </td>
                              <td className="px-2.5 py-2.5 text-center">
                                {isManualParseErrApproved ? (
                                  <div className="flex flex-col items-center gap-1">
                                    <span className="text-sm font-extrabold text-emerald-700 dark:text-emerald-300">
                                      {effectiveScore}/100
                                    </span>
                                    <span className="px-2 py-0.5 rounded text-[10px] font-bold mindx-badge-amber">
                                      Chấm tay
                                    </span>
                                  </div>
                                ) : isParseErr ? (
                                  <span className="px-2 py-0.5 rounded text-[11px] font-bold mindx-badge-amber">
                                    Khóa an toàn
                                  </span>
                                ) : (
                                  <div className="flex flex-col items-center gap-1">
                                    {hasDisplayScore ? (
                                      <span className="text-sm font-extrabold text-emerald-700 dark:text-emerald-300">
                                        {effectiveScore}/100
                                      </span>
                                    ) : (
                                      <span className="text-sm font-extrabold text-slate-600 dark:text-slate-300">
                                        —/100
                                      </span>
                                    )}
                                    {isManualMarker && (
                                      <span className="px-1.5 py-0.5 rounded text-[10px] font-bold mindx-badge-amber">
                                        Chấm tay
                                      </span>
                                    )}
                                    <input
                                      type="number"
                                      min={0}
                                      max={100}
                                      step={1}
                                      data-testid={`cp-score-input-${sub.submissionId}`}
                                      disabled={anyBusy || isPendingVerification}
                                      placeholder={
                                        hasAiCriteria
                                          ? `AI: ${sub.calculatedScore ?? 0}`
                                          : "Nhập điểm..."
                                      }
                                      value={overrideEdits[sub.submissionId] ?? ""}
                                      onChange={(e) => {
                                        if (isPendingVerification) return;
                                        const val = e.target.value;
                                        bumpLocalEditSeq(sub.submissionId);
                                        setOverrideEdits((prev) => ({
                                          ...prev,
                                          [sub.submissionId]: val,
                                        }));
                                        setDirtySubIds((prev) => ({
                                          ...prev,
                                          [sub.submissionId]: true,
                                        }));
                                      }}
                                      onBlur={() => {
                                        if (
                                          !isPendingVerification &&
                                          dirtySubIds[sub.submissionId] &&
                                          sub.parseStatus === "PARSED" &&
                                          !suppressBlurSaveRef.current[sub.submissionId] &&
                                          !suppressBlurSaveRef.current.__ALL__
                                        ) {
                                          void saveDraftForSubmission(sub);
                                        }
                                      }}
                                      className="w-24 px-2 py-1 rounded text-center text-xs font-bold border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 disabled:opacity-60"
                                      title={
                                        isInactiveStudent
                                          ? "Học viên đã ngừng học (inactive) — không chấm/đẩy LMS."
                                          : isReconciliationLocked
                                          ? "Đang khóa để chờ đối chiếu chỉ-đọc trên LMS — bấm '🔍 Đối chiếu LMS' để hoàn tất xác thực."
                                          : hasAiCriteria
                                          ? "Nhập số nguyên 0..100 nếu muốn chốt điểm khác AI (để trống = lấy tổng điểm tiêu chí)"
                                          : "Nhập điểm nguyên 0..100 để chấm tay trực tiếp rồi bấm Duyệt"
                                      }
                                    />
                                    {rowHasInvalidGradeScore && (
                                      <span
                                        data-testid={`cp-row-invalid-score-note-${sub.submissionId}`}
                                        className="text-[10px] font-bold text-rose-700 dark:text-rose-300"
                                      >
                                        Số nguyên 0–100
                                      </span>
                                    )}
                                    {!isCheckpointTarget && sub.parseStatus === "PARSED" && (
                                      <select
                                        aria-label={`Quyết định chấm của ${sub.fullName}`}
                                        data-testid={`hw-decision-select-${sub.submissionId}`}
                                        disabled={anyBusy || isPendingVerification}
                                        value={decisionEdits[sub.submissionId] ?? sub.decision ?? "GRADE"}
                                        onChange={(e) => {
                                          if (isPendingVerification) return;
                                          const nextDec =
                                            e.target.value === "REDO" ? "REDO" : "GRADE";
                                          bumpLocalEditSeq(sub.submissionId);
                                          setDecisionEdits((prev) => ({
                                            ...prev,
                                            [sub.submissionId]: nextDec,
                                          }));
                                          void saveDraftForSubmission(
                                            sub,
                                            undefined,
                                            undefined,
                                            undefined,
                                            nextDec
                                          );
                                        }}
                                        className="w-28 px-1.5 py-0.5 rounded text-[11px] font-bold border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 cursor-pointer disabled:opacity-60"
                                      >
                                        <option value="GRADE">Chấm điểm</option>
                                        <option value="REDO">Làm lại</option>
                                      </select>
                                    )}
                                  </div>
                                )}
                              </td>
                              <td className="px-3 py-2.5">
                                {isManualParseErrApproved ? (
                                  <div className="p-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 text-[11px] text-slate-900 dark:text-slate-100 whitespace-pre-wrap break-words">
                                    {htmlToEditableText(sub.feedbackHtml)}
                                  </div>
                                ) : isParseErr ? (
                                  <div className="p-2 rounded-lg mindx-warm-box text-[11px] flex items-start gap-1.5">
                                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                                    <span>
                                      {sub.parseErrorReason ||
                                        "Lỗi đọc tệp bài nộp — hệ thống không tự chấm 0đ."}
                                    </span>
                                  </div>
                                ) : (
                                  <div>
                                    <textarea
                                      rows={2}
                                      data-testid={`cp-feedback-input-${sub.submissionId}`}
                                      disabled={anyBusy || isPendingVerification}
                                      value={noteEdits[sub.submissionId] ?? ""}
                                      onChange={(e) => {
                                        if (isPendingVerification) return;
                                        const val = e.target.value;
                                        bumpLocalEditSeq(sub.submissionId);
                                        setNoteEdits((prev) => ({
                                          ...prev,
                                          [sub.submissionId]: val,
                                        }));
                                        setDirtySubIds((prev) => ({
                                          ...prev,
                                          [sub.submissionId]: true,
                                        }));
                                      }}
                                      onBlur={() => {
                                        if (
                                          !isPendingVerification &&
                                          dirtySubIds[sub.submissionId] &&
                                          sub.parseStatus === "PARSED" &&
                                          !suppressBlurSaveRef.current[sub.submissionId] &&
                                          !suppressBlurSaveRef.current.__ALL__
                                        ) {
                                          void saveDraftForSubmission(sub);
                                        }
                                      }}
                                      placeholder={
                                        isCheckpointTarget
                                          ? "Nhập nhận xét Checkpoint..."
                                          : "Nhập nhận xét BTVN..."
                                      }
                                      title={
                                        isPendingVerificationStatus
                                          ? "Đang khóa nhận xét để chờ đối chiếu chỉ-đọc trên LMS — bấm '🔍 Đối chiếu LMS' để hoàn tất xác thực."
                                          : isInactiveStudent
                                          ? "Học viên đã ngừng học (inactive) — không chấm/đẩy LMS."
                                          : isReconciliationLocked
                                          ? "Đang khóa chống gửi trùng — cần đối chiếu trên MindX LMS."
                                          : undefined
                                      }
                                      className="w-full px-2.5 py-1.5 rounded-lg text-xs border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 disabled:opacity-60"
                                    />
                                    {isPendingVerificationStatus && (
                                      <div
                                        data-testid={`cp-row-pending-verify-note-${sub.submissionId}`}
                                        className="mt-1 px-2 py-0.5 rounded text-[11px] font-semibold flex items-center gap-1 mindx-badge-amber"
                                        title={sub.errorMessage || undefined}
                                      >
                                        <AlertTriangle className="w-3 h-3 shrink-0" />
                                        <span>
                                          Đã gửi điểm lên LMS, đang khóa chống gửi trùng — bấm &quot;🔍 Đối chiếu LMS&quot; để xác thực chỉ-đọc.
                                        </span>
                                      </div>
                                    )}
                                    {isRedoLockedGrade && (
                                      <div
                                        data-testid={`cp-row-redo-lock-note-${sub.submissionId}`}
                                        className="mt-1 px-2 py-0.5 rounded text-[11px] font-semibold flex items-center gap-1 mindx-badge-amber"
                                      >
                                        <AlertTriangle className="w-3 h-3 shrink-0" />
                                        <span>
                                          LMS đang khóa Chấm điểm (chờ HV nộp lại). Chọn &quot;Làm lại&quot; để sửa ghi chú hoặc đợi HV nộp bài mới.
                                        </span>
                                      </div>
                                    )}
                                    {showRowErrorNote && (
                                      <div
                                        data-testid={`cp-row-error-note-${sub.submissionId}`}
                                        title={`${sub.errorMessage} — Bấm "⚡ Chấm riêng" để thử lại AI hoặc nhập điểm + nhận xét rồi bấm "Duyệt".`}
                                        className="mt-1 px-2 py-0.5 rounded text-[11px] font-semibold flex items-center gap-1 border border-rose-500/60 bg-rose-100 text-rose-900 dark:bg-rose-950 dark:text-rose-100 dark:border-rose-400/60"
                                      >
                                        <AlertTriangle className="w-3 h-3 shrink-0" />
                                        <span className="truncate max-w-[260px]">
                                          {sub.errorMessage}
                                        </span>
                                      </div>
                                    )}
                                  </div>
                                )}
                              </td>
                              <td className="px-2.5 py-2.5 text-center">
                                <div className="flex flex-col items-center gap-1">
                                  {sub.status === "VERIFIED" ? (
                                    <span className="px-2 py-0.5 rounded-full text-[11px] mindx-badge-emerald">
                                      ✓ Đã lưu LMS
                                    </span>
                                  ) : isInactiveStudent ? (
                                    <span
                                      data-testid={`cp-row-inactive-badge-${sub.studentId}`}
                                      className="px-2 py-0.5 rounded-full text-[11px] bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-bold"
                                      title="Học viên đã ngừng hoạt động (inactive) trong lớp nên bị loại trừ khỏi duyệt và đẩy điểm LMS."
                                    >
                                      Ngừng học
                                    </span>
                                  ) : isPendingVerificationStatus ? (
                                    <span
                                      data-testid={`cp-row-pending-verify-badge-${sub.submissionId}`}
                                      className="px-2 py-0.5 rounded-full text-[11px] mindx-badge-amber"
                                      title={
                                        sub.errorMessage ||
                                        "Đã gửi điểm lên LMS, đang chờ xác thực chỉ-đọc (0 lệnh ghi trùng)."
                                      }
                                    >
                                      ⏳ Chờ đối chiếu LMS
                                    </span>
                                  ) : isReconciliationLocked ? (
                                    <span
                                      data-testid={`cp-row-reconcile-lock-badge-${sub.submissionId}`}
                                      className="px-2 py-0.5 rounded-full text-[11px] mindx-badge-amber"
                                      title={
                                        sub.errorMessage ||
                                        "Cần đối chiếu trạng thái trên MindX LMS trước khi thao tác tiếp (khóa chống gửi trùng)."
                                      }
                                    >
                                      🔒 Cần đối chiếu LMS
                                    </span>
                                  ) : isRedoLockedGrade ? (
                                    <span
                                      data-testid={`cp-row-redo-lock-badge-${sub.submissionId}`}
                                      className="px-2 py-0.5 rounded-full text-[11px] mindx-badge-amber"
                                      title="Học viên đang ở trạng thái Yêu cầu làm lại (REDO) và chưa nộp lại trên LMS nên LMS khóa Chấm điểm."
                                    >
                                      🔁 Chờ HV nộp lại
                                    </span>
                                  ) : sub.status === "APPROVED" ? (
                                    <span className="px-2 py-0.5 rounded-full text-[11px] mindx-badge-blue">
                                      Đã duyệt
                                    </span>
                                  ) : sub.status === "WAITING_APPROVAL" ? (
                                    <span className="px-2 py-0.5 rounded-full text-[11px] mindx-badge-purple">
                                      Chờ duyệt
                                    </span>
                                  ) : sub.status === "FAILED" ? (
                                    <span
                                      className="px-2 py-0.5 rounded-full text-[11px] bg-rose-700 text-white font-bold mindx-dark-keep"
                                      title={
                                        sub.errorMessage
                                          ? `${sub.errorMessage}${
                                              !sub.contentHash
                                                ? ' — Bấm "⚡ Chấm riêng" hoặc nhập điểm trực tiếp rồi bấm "Duyệt".'
                                                : ""
                                            }`
                                          : ""
                                      }
                                    >
                                      {sub.contentHash ? "Lỗi lưu" : "Lỗi chấm AI"}
                                    </span>
                                  ) : !isParseErr ? (
                                    sub.lmsCellStatus === "REDO_REQUESTED" ? (
                                      <span
                                        data-testid={`cp-row-redo-lock-badge-${sub.submissionId}`}
                                        className="px-2 py-0.5 rounded-full text-[11px] mindx-badge-amber"
                                        title="Học viên đang ở trạng thái Yêu cầu làm lại (REDO) và chưa nộp lại trên LMS."
                                      >
                                        🔁 Chờ HV nộp lại
                                      </span>
                                    ) : (
                                      <span className="px-2 py-0.5 rounded-full text-[11px] bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-semibold">
                                        Chưa chấm
                                      </span>
                                    )
                                  ) : null}

                                  {isParseErr && (
                                    <span className="px-2 py-0.5 rounded-full text-[11px] mindx-badge-amber">
                                      PARSE_ERROR
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="px-3 py-2.5 text-right">
                                <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                                  {canGradeSingle && (
                                    <button
                                      type="button"
                                      data-testid={`cp-grade-single-btn-${sub.studentId}`}
                                      disabled={anyBusy}
                                      onClick={() => void handleGradeSingle(sub)}
                                      className="neo-btn-blue px-2.5 py-1 rounded-lg text-[11px] font-bold disabled:opacity-40 cursor-pointer whitespace-nowrap mindx-dark-keep"
                                      title="Tải bài mới nhất từ LMS và chấm nháp AI riêng cho học viên này"
                                    >
                                      {isRowSingleGrading ? "Đang chấm..." : "⚡ Chấm riêng"}
                                    </button>
                                  )}
                                  {isPendingVerificationStatus && (
                                    <button
                                      type="button"
                                      data-testid={`cp-reverify-single-lms-btn-${sub.studentId}`}
                                      disabled={anyBusy}
                                      onClick={() => void handleReverifyLms(sub.submissionId)}
                                      className="px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-sky-700 hover:bg-sky-800 disabled:opacity-40 text-white cursor-pointer mindx-dark-keep whitespace-nowrap"
                                      title="Kiểm tra chỉ-đọc trên MindX LMS để xác nhận VERIFIED (không gửi lại điểm)"
                                    >
                                      {isRowBusy ? "..." : "🔍 Đối chiếu LMS"}
                                    </button>
                                  )}
                                  {showParsedContextualActionBtn && (
                                    <button
                                      type="button"
                                      data-testid={`cp-approve-save-single-btn-${sub.studentId}`}
                                      data-submission-id={sub.submissionId}
                                      disabled={
                                        anyBusy ||
                                        ((isRowApprovedClean || isRowRetryableFailedClean) &&
                                          !rowSaveToLmsGuard.ok)
                                      }
                                      title={
                                        (isRowApprovedClean || isRowRetryableFailedClean) &&
                                        !rowSaveToLmsGuard.ok
                                          ? rowSaveToLmsGuard.message
                                          : isRowRetryableFailedClean
                                          ? "Thử đẩy lại điểm & nhận xét đã duyệt lên MindX LMS"
                                          : isRowApprovedClean
                                          ? "Đẩy điểm & nhận xét đã duyệt lên MindX LMS"
                                          : "Duyệt điểm, khóa hash SHA-256 và đẩy thẳng lên MindX LMS trong 1 chạm"
                                      }
                                      onMouseDown={() => {
                                        suppressBlurSaveRef.current[sub.submissionId] = true;
                                        setTimeout(() => {
                                          delete suppressBlurSaveRef.current[sub.submissionId];
                                        }, 600);
                                      }}
                                      onClick={() => void handleApproveAndSaveSingleLms(sub)}
                                      className="neo-btn-emerald px-2.5 py-1 rounded-lg text-[11px] font-bold disabled:opacity-40 cursor-pointer mindx-dark-keep whitespace-nowrap"
                                    >
                                      {isRowBusy &&
                                      !isRowSingleGrading &&
                                      !isRowOpeningFile &&
                                      !isRowApprovingManual
                                        ? "..."
                                        : isRowRetryableFailedClean
                                        ? "Thử lại LMS"
                                        : isRowApprovedClean
                                        ? "Lưu LMS"
                                        : "Duyệt & Lưu LMS"}
                                    </button>
                                  )}
                                  {isParseErr && canPushToLms && !isRedoLockedGrade && (
                                    <button
                                      type="button"
                                      data-testid={`cp-save-single-lms-btn-${sub.studentId}`}
                                      disabled={anyBusy || !rowSaveToLmsGuard.ok}
                                      title={
                                        !rowSaveToLmsGuard.ok
                                          ? rowSaveToLmsGuard.message
                                          : undefined
                                      }
                                      onClick={() => void handleSaveToLms(sub.submissionId)}
                                      className="neo-btn-emerald px-2.5 py-1 rounded-lg text-[11px] font-bold disabled:opacity-40 cursor-pointer mindx-dark-keep whitespace-nowrap"
                                    >
                                      {sub.status === "FAILED" ? "Thử lại LMS" : "Lưu LMS"}
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>

                            {/* Expanded PARSE_ERROR Inspection & Manual Grading */}
                            {isExpanded && isParseErr && (
                              <tr className="bg-slate-100/95 dark:bg-slate-950/90">
                                <td colSpan={7} className="p-4 space-y-3">
                                  <div className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-xl mindx-warm-box text-xs">
                                    <div className="flex items-start gap-2 min-w-0 flex-1">
                                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                                      <span className="font-semibold break-words">
                                        {sub.parseErrorReason ||
                                          "Lỗi đọc tệp bài nộp — không thể phân tích tự động."}
                                      </span>
                                    </div>
                                    <button
                                      type="button"
                                      data-testid={`cp-open-raw-file-btn-${sub.studentId}`}
                                      disabled={anyBusy || !sub.localFilePath}
                                      onClick={() => void handleOpenRawFile(sub)}
                                      className="neo-btn-neutral px-3 py-1.5 rounded-lg text-xs font-bold disabled:opacity-45 cursor-pointer shrink-0 whitespace-nowrap"
                                      title={
                                        sub.localFilePath
                                          ? "Mở thư mục chứa tệp bài nộp gốc trên máy để xem trực tiếp"
                                          : "Chưa có tệp trên máy — bấm ⚡ Chấm riêng để tải về trước"
                                      }
                                    >
                                      {isRowOpeningFile ? "Đang mở..." : "📂 Xem file gốc"}
                                    </button>
                                  </div>

                                  <div className="neo-section-card p-3.5 rounded-xl space-y-3">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                      <span className="text-xs font-black">✍️ Chấm tay</span>
                                      {isManualParseErrApproved && (
                                        <span className="px-2 py-0.5 rounded-full text-[11px] mindx-badge-emerald">
                                          ✓ Đã duyệt chấm tay ({effectiveScore}/100đ)
                                        </span>
                                      )}
                                    </div>

                                    <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-start">
                                      <div className="md:col-span-3">
                                        <label
                                          htmlFor={`cp-manual-score-${sub.studentId}`}
                                          className="block text-[11px] font-bold mb-1"
                                        >
                                          Điểm nguyên (0–100)
                                        </label>
                                        <input
                                          id={`cp-manual-score-${sub.studentId}`}
                                          type="number"
                                          min={0}
                                          max={100}
                                          step={1}
                                          data-testid={`cp-manual-score-input-${sub.studentId}`}
                                          disabled={anyBusy || isPendingVerification}
                                          value={overrideEdits[sub.submissionId] ?? ""}
                                          onChange={(e) => {
                                            if (isPendingVerification) return;
                                            const val = e.target.value;
                                            bumpLocalEditSeq(sub.submissionId);
                                            setOverrideEdits((prev) => ({
                                              ...prev,
                                              [sub.submissionId]: val,
                                            }));
                                            setDirtySubIds((prev) => ({
                                              ...prev,
                                              [sub.submissionId]: true,
                                            }));
                                          }}
                                          placeholder="0 - 100"
                                          className="w-full px-2.5 py-2 rounded-lg text-xs font-bold border-2 border-[#0f172a] dark:border-slate-500 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                                        />
                                      </div>

                                      <div className="md:col-span-7">
                                        <label
                                          htmlFor={`cp-manual-feedback-${sub.studentId}`}
                                          className="block text-[11px] font-bold mb-1"
                                        >
                                          Nhận xét giáo viên (&ge; 10 ký tự)
                                        </label>
                                        <textarea
                                          id={`cp-manual-feedback-${sub.studentId}`}
                                          rows={2}
                                          data-testid={`cp-manual-feedback-input-${sub.studentId}`}
                                          disabled={anyBusy || isPendingVerification}
                                          value={noteEdits[sub.submissionId] ?? ""}
                                          onChange={(e) => {
                                            if (isPendingVerification) return;
                                            const val = e.target.value;
                                            bumpLocalEditSeq(sub.submissionId);
                                            setNoteEdits((prev) => ({
                                              ...prev,
                                              [sub.submissionId]: val,
                                            }));
                                            setDirtySubIds((prev) => ({
                                              ...prev,
                                              [sub.submissionId]: true,
                                            }));
                                          }}
                                          placeholder="Nhập nhận xét sau khi xem bài làm gốc (tối thiểu 10 ký tự)..."
                                          className="w-full px-3 py-2 rounded-lg text-xs border-2 border-[#0f172a] dark:border-slate-500 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                                        />
                                      </div>

                                      <div className="md:col-span-2 flex md:justify-end md:pt-5">
                                        <button
                                          type="button"
                                          data-testid={`cp-approve-manual-parse-err-btn-${sub.studentId}`}
                                          disabled={anyBusy || isPendingVerification}
                                          onClick={() => void handleApproveManualParseError(sub)}
                                          className="neo-btn-yellow w-full md:w-auto px-3 py-2 rounded-xl text-xs font-black disabled:opacity-45 cursor-pointer whitespace-nowrap"
                                        >
                                          {isRowApprovingManual ? "Đang duyệt..." : "Duyệt chấm tay"}
                                        </button>
                                      </div>
                                    </div>
                                  </div>
                                </td>
                              </tr>
                            )}

                            {/* Expanded Criteria & Code Preview */}
                            {isExpanded && !isParseErr && (
                              <tr className="bg-slate-100/95 dark:bg-slate-950/90">
                                <td colSpan={7} className="p-4 space-y-3">
                                  {sub.criteriaGrades.length > 0 && (
                                    <div className="space-y-1.5">
                                      <div className="text-[11px] font-extrabold uppercase text-purple-800 dark:text-purple-300">
                                        Chi tiết điểm từng tiêu chí (Tự động cộng tổng bằng TypeScript)
                                      </div>
                                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                                        {sub.criteriaGrades.map((cg, cIdx) => (
                                          <div
                                            key={cg.criterionId || cIdx}
                                            className="p-2.5 rounded-lg border border-slate-300 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-1"
                                          >
                                            <div className="flex items-center justify-between gap-2">
                                              <span className="font-bold text-xs">
                                                {cg.criterionName || cg.criterionId}
                                              </span>
                                              <span className="font-extrabold text-emerald-700 dark:text-emerald-300">
                                                {cg.earnedPoints}/{cg.maxPoints ?? "?"}đ
                                              </span>
                                            </div>
                                            {cg.evidenceSnippet && (
                                              <div className="text-[11px] font-mono bg-slate-100 dark:bg-slate-950 px-2 py-1 rounded break-words">
                                                Bằng chứng: {cg.evidenceSnippet}
                                              </div>
                                            )}
                                            {cg.deductionReason && (
                                              <div className="text-[11px] opacity-85">
                                                Nhận xét: {cg.deductionReason}
                                              </div>
                                            )}
                                          </div>
                                        ))}
                                      </div>
                                    </div>
                                  )}

                                  {sub.codePreview && (
                                    <div>
                                      <div className="text-[11px] font-extrabold uppercase mb-1 opacity-80">
                                        Trích xuất bài nộp ({sub.subjectType || "CODE"}):
                                      </div>
                                      <pre className="max-h-64 overflow-auto p-3 rounded-xl bg-slate-950 text-slate-100 text-[11px] font-mono whitespace-pre-wrap break-words border border-slate-800">
                                        {sub.codePreview}
                                      </pre>
                                    </div>
                                  )}
                                </td>
                              </tr>
                            )}
                          </React.Fragment>
                        );
                      })}

                      {/* Absent / Unsubmitted Students */}
                      {absentStudents.map((st) => (
                        <tr
                          key={`absent_${st.studentId}`}
                          className="bg-slate-100/60 dark:bg-slate-900/40 opacity-75"
                        >
                          <td className="px-3 py-2 font-semibold text-slate-700 dark:text-slate-300">
                            {st.fullName}
                          </td>
                          <td className="px-2.5 py-2 text-center font-semibold text-sky-700 dark:text-sky-400">
                            {typeof st.quizScore === "number" ? `${st.quizScore}/100` : "Chưa làm"}
                          </td>
                          <td colSpan={3} className="px-3 py-2 text-slate-600 dark:text-slate-400 italic">
                            <span className="inline-flex items-center gap-1.5">
                              <UserX className="w-3.5 h-3.5 shrink-0" />
                              <span>
                                {isCheckpointTarget
                                  ? "Nghỉ / Chưa nộp bài thực hành Checkpoint — Hệ thống tự động bỏ qua (không chấm 0đ)"
                                  : "Nghỉ / Chưa nộp bài thực hành BTVN — Hệ thống tự động bỏ qua (không chấm 0đ)"}
                              </span>
                            </span>
                          </td>
                          <td className="px-2.5 py-2 text-center">
                            <span className="px-2 py-0.5 rounded-full text-[11px] bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400 font-semibold">
                              Bỏ qua
                            </span>
                          </td>
                          <td className="px-3 py-2" />
                        </tr>
                      ))}

                      {submissions.length === 0 && absentStudents.length === 0 && !isLoadingData && (
                        <tr>
                          <td colSpan={7} className="px-4 py-8 text-center opacity-75">
                            Chưa có dữ liệu bài nộp cho <strong>{normalizedClass}</strong> (Buổi{" "}
                            {sessionNumber}). Bấm{" "}
                            <strong>&quot;1. Tải bài &amp; Chấm nháp AI&quot;</strong> để Bot tải bài từ
                            LMS và chấm tự động!
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
