import crypto from "node:crypto";
import nodemailer from "nodemailer";
import type Mail from "nodemailer/lib/mailer";
import type SMTPTransport from "nodemailer/lib/smtp-transport";
import {
  config,
  getDynamicAdminConfig,
  getDynamicSmtpAndEmailConfig,
  isValidEmailAddress,
  maskEmailAddress,
  maskSmtpHost,
  type DynamicSmtpAndEmailConfig,
} from "../config";
import {
  adminCenterRepo,
  type AdminCenterClassRecord,
  type AdminEmailAuditLogRecord,
  type AdminTeacherDirectoryRecord,
  type AdminTeacherIdentityLinkRecord,
} from "../db/sqlite";
import {
  checkOutboundDispatchGuard,
  readDbOutboundWatermarksReadOnly,
  recordOutboundDispatchWatermark,
  type OutboundDispatchGuardCheckResult,
} from "../db/sqlite-backup";
import {
  getQueueStopEpoch,
  isQueueEmergencyStopped,
} from "../queue/task-queue";
import { sanitizeEmailErrorMessage } from "../security/secret-redactor";
import {
  ADMIN_REPORT_RULE_VERSION,
  buildAdminSnapshotCsv,
  buildImmutableSnapshotPayload,
  formatPublicIssueChannelLabel,
  parseSnapshotRecordToDto,
  sanitizeShortDeadlineText,
} from "./admin-report-builder";
import {
  resolveTeacherIdentity3Tier,
  sanitizeWorkEmailStrict,
  type TeacherIdentity3TierResult,
} from "./admin-teacher-identity";
import type {
  AdminBatchTeacherEmailPreviewDto,
  AdminBatchTeacherEmailPreviewItemDto,
  AdminBtvnCodingSummary,
  AdminClassRowDto,
  AdminEarlyWarningItem,
  AdminEmailAuditSummaryDto,
  AdminEmailConfigPublicStatusDto,
  AdminEmailDeliveryStatus,
  AdminEmailIssueLineDto,
  AdminEmailKind,
  AdminEmailMode,
  AdminEmailSendItemResultDto,
  AdminEmailSendResultDto,
  AdminImmutableSnapshotDto,
  AdminManagerEmailPreviewDto,
  AdminReportIssueChannel,
  AdminSnapshotClassEntry,
  AdminSnapshotIssueItem,
  AdminSpckAuditSummary,
  AdminSpckSlotAuditItem,
  AdminSpckTeachingTasksSummary,
  AdminTeacherEmailPreviewDto,
  AdminTeacherIdentityStatus,
  AdminTeacherPresenceState,
  AdminWeeklyOpsSummary,
} from "./admin-types";

export const MAX_BATCH_TEACHERS = 30;
export const EMAIL_PREVIEW_TOKEN_TTL_MS = 15 * 60 * 1000;
export const EMAIL_DUPLICATE_WINDOW_SECONDS = 300;
export const TEACHER_RECENT_REMINDER_WINDOW_SECONDS = 24 * 60 * 60;
export const MAX_GMAIL_COMPOSE_URL_LEN = 1800;

const DEFAULT_TEACHING_ORIGIN = "https://teachingmindx.top";
const DEFAULT_LMS_ORIGIN = "https://lms.mindx.edu.vn";
const CENTER_CODE_REGEX = /^[A-Z0-9_-]{2,32}$/;
const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/i;
const SQLITE_LOCALTIME_REGEX =
  /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/;

const WEEKLY_URGENT_CHANNELS = new Set<AdminReportIssueChannel>([
  "ATTENDANCE",
  "SUMMARY",
  "LMS_COMMENT",
  "NX_ZALO_TEACHING",
  "NX_LMS",
]);

const STOP_BATCH_UUID_TTL_MS = 15 * 60 * 1000;
const MAX_STOPPED_BATCH_UUIDS = 500;

const globalForStoppedEmailBatches = globalThis as unknown as {
  __mindxAdminEmailStoppedBatchUuids?: Map<string, number>;
  __mindxActiveEmailSendingAuditUuids?: Set<string>;
};

function getActiveEmailSendingSet(): Set<string> {
  if (!globalForStoppedEmailBatches.__mindxActiveEmailSendingAuditUuids) {
    globalForStoppedEmailBatches.__mindxActiveEmailSendingAuditUuids = new Set<string>();
  }
  return globalForStoppedEmailBatches.__mindxActiveEmailSendingAuditUuids;
}

export function isEmailAuditActivelySendingInProcess(
  auditUuid?: string | null
): boolean {
  const clean = String(auditUuid || "").trim();
  if (!clean) return false;
  return getActiveEmailSendingSet().has(clean);
}

function getStoppedBatchMap(): Map<string, number> {
  if (!globalForStoppedEmailBatches.__mindxAdminEmailStoppedBatchUuids) {
    globalForStoppedEmailBatches.__mindxAdminEmailStoppedBatchUuids = new Map<
      string,
      number
    >();
  }
  return globalForStoppedEmailBatches.__mindxAdminEmailStoppedBatchUuids;
}

function pruneExpiredStoppedBatches(nowMs: number = Date.now()): void {
  const map = getStoppedBatchMap();
  for (const [key, requestedAtMs] of map.entries()) {
    if (nowMs - requestedAtMs > STOP_BATCH_UUID_TTL_MS) {
      map.delete(key);
    }
  }
  while (map.size > MAX_STOPPED_BATCH_UUIDS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

export class AdminEmailServiceError extends Error {
  public readonly code: string;
  public readonly statusCode: number;
  public readonly extra: Record<string, unknown>;

  constructor(
    message: string,
    opts: {
      code: string;
      statusCode?: number;
      extra?: Record<string, unknown>;
    }
  ) {
    super(message);
    this.name = "AdminEmailServiceError";
    this.code = opts.code;
    this.statusCode = opts.statusCode ?? 400;
    this.extra = opts.extra ? { ...opts.extra } : {};
  }
}

export interface AdminEmailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
}

export interface AdminEmailMessageInput {
  from: string;
  to: string[];
  subject: string;
  text: string;
  html: string;
  attachments?: AdminEmailAttachment[];
}

export interface AdminEmailTransportResult {
  accepted: string[];
  rejected: string[];
  pending?: string[];
  messageId?: string;
  response?: string;
}

export interface AdminEmailTransport {
  sendMail(message: AdminEmailMessageInput): Promise<AdminEmailTransportResult>;
  close?(): void;
}

export interface AdminTeacherEmailPreviewExtendedDto
  extends AdminTeacherEmailPreviewDto {
  manualGmailComposeUrl: string | null;
  smtpConfigured: boolean;
  outboundDispatchGuardLocked: boolean;
  outboundDispatchGuardReason: string | null;
}

export interface AdminBatchSkippedTeacherItemDto {
  teacherKey: string;
  instructorName: string;
  blockedCode: string;
  blockedReason: string;
}

export interface AdminBatchTeacherEmailPreviewExtendedDto
  extends AdminBatchTeacherEmailPreviewDto {
  skippedItems: AdminBatchSkippedTeacherItemDto[];
  smtpConfigured: boolean;
  outboundDispatchGuardLocked: boolean;
  outboundDispatchGuardReason: string | null;
}

export interface AdminManagerAllowlistOptionDto {
  index: number;
  sha256: string;
  masked: string;
  selected: boolean;
}

export interface AdminManagerEmailPreviewExtendedDto
  extends AdminManagerEmailPreviewDto {
  manualGmailComposeUrl: string | null;
  csvNotAttachedInManualCompose: boolean;
  availableAllowlistRecipients: AdminManagerAllowlistOptionDto[];
  smtpConfigured: boolean;
  outboundDispatchGuardLocked: boolean;
  outboundDispatchGuardReason: string | null;
}

export interface AdminEmailSendResultExtendedDto extends AdminEmailSendResultDto {
  deliveryStatusLabel: string;
}

export interface BuildTeacherEmailPreviewParams {
  centerCode?: string;
  teacherKey: string;
  snapshotId?: string;
  mode?: AdminEmailMode;
  nowIso?: string;
}

export interface SendTeacherReminderEmailParams {
  centerCode?: string;
  teacherKey: string;
  previewToken: string;
  expectedPreviewDigest: string;
  confirmSend: boolean;
  confirmDuplicate?: boolean;
  mode?: AdminEmailMode;
  nowIso?: string;
  transportOverride?: AdminEmailTransport;
}

export interface BuildBatchTeacherEmailPreviewParams {
  centerCode?: string;
  teacherKeys?: string[];
  snapshotId?: string;
  mode?: AdminEmailMode;
  nowIso?: string;
}

export interface SendBatchTeacherReminderEmailsParams {
  centerCode?: string;
  teacherKeys: string[];
  previewToken: string;
  expectedPreviewDigest: string;
  confirmSend: boolean;
  confirmDuplicate?: boolean;
  mode?: AdminEmailMode;
  batchUuid?: string;
  nowIso?: string;
  shouldStop?: () => boolean;
  abortSignal?: AbortSignal;
  transportOverride?: AdminEmailTransport;
}

export interface BuildManagerReportEmailPreviewParams {
  centerCode?: string;
  mode: "trial" | "official";
  recipients?: string[];
  recipientSha256List?: string[];
  recipientIndices?: number[];
  snapshotId?: string;
  viewIncludeMakeup?: boolean;
  onlyIssues?: boolean;
  nowIso?: string;
}

export interface SendManagerReportEmailParams {
  centerCode?: string;
  mode: "trial" | "official";
  recipients?: string[];
  recipientSha256List?: string[];
  recipientIndices?: number[];
  previewToken: string;
  expectedPreviewDigest: string;
  confirmSend: boolean;
  confirmDuplicate?: boolean;
  viewIncludeMakeup?: boolean;
  onlyIssues?: boolean;
  nowIso?: string;
  transportOverride?: AdminEmailTransport;
}

export interface ReconcileAdminEmailAuditParams {
  auditUuid: string;
  resolvedStatus:
    | "RECONCILED_CONFIRMED_SENT"
    | "RECONCILED_CONFIRMED_NOT_SENT"
    | "RECONCILED_NOT_SENT";
  reconcileNote: string;
  reconciledBy?: string;
  acceptedCount?: number;
  rejectedCount?: number;
  nowIso?: string;
}

interface PersistedTeacherPreviewTokenPayload {
  version: 1;
  kind: "TEACHER_SINGLE";
  centerCode: string;
  snapshotId: string;
  mode: AdminEmailMode;
  teacherKey: string;
  lmsTeacherId: string | null;
  instructorName: string;
  recipientSha256: string;
  recipientMasked: string;
  issueKeys: string[];
  classCodes: string[];
  issueCount: number;
  subject: string;
  contentSha256: string;
  previewDigest: string;
}

interface PersistedBatchEligibleItemPayload {
  teacherKey: string;
  lmsTeacherId: string | null;
  instructorName: string;
  recipientSha256: string;
  recipientMasked: string;
  issueKeys: string[];
  classCodes: string[];
  issueCount: number;
  subject: string;
  contentSha256: string;
  itemPreviewDigest: string;
}

interface PersistedBatchPreviewTokenPayload {
  version: 1;
  kind: "TEACHER_BATCH";
  centerCode: string;
  snapshotId: string;
  mode: AdminEmailMode;
  requestedTeacherKeys: string[];
  eligibleItems: PersistedBatchEligibleItemPayload[];
  previewDigest: string;
}

interface PersistedManagerPreviewTokenPayload {
  version: 1;
  kind: "MANAGER_REPORT";
  centerCode: string;
  snapshotId: string;
  mode: "trial" | "official";
  viewIncludeMakeup: boolean;
  onlyIssues: boolean;
  recipientSha256List: string[];
  combinedRecipientsSha256: string;
  recipientsMasked: string[];
  issueKeys: string[];
  classCodes: string[];
  csvFilename: string;
  csvSha256: string;
  csvRowCount: number;
  contentSha256: string;
  subject: string;
  previewDigest: string;
}

interface EvaluatedTeacherPackage {
  teacherKey: string;
  lmsTeacherId: string | null;
  instructorName: string;
  identity: TeacherIdentity3TierResult;
  items: AdminSnapshotIssueItem[];
  issueLines: AdminEmailIssueLineDto[];
  issueKeys: string[];
  classCodes: string[];
  recipientEmail: string | null;
  recipientSha256: string;
  recipientMasked: string;
  subject: string;
  textBody: string;
  htmlBody: string;
  contentSha256: string;
  previewDigest: string;
  lastRemindedAt: string | null;
  recentlyReminded24h: boolean;
  hasUnresolvedAudit: boolean;
  unresolvedAuditUuid: string | null;
  duplicateWindowWarning: { existingAuditUuid: string; secondsAgo: number } | null;
  eligible: boolean;
  blockedCode: string | null;
  blockedReason: string | null;
}

// ============================================================================
// UTILITY HELPERS (HASHING, TIMESTAMPS, SANITIZATION, URLS, HTML)
// ============================================================================

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export function getDeliveryStatusLabel(status: string): string {
  switch (String(status || "").trim().toUpperCase()) {
    case "SENT_SMTP":
      return "Máy chủ đã nhận";
    case "PARTIAL":
      return "Chấp nhận một phần";
    case "REJECTED":
      return "Bị từ chối";
    case "FAILED_BEFORE_SEND":
      return "Lỗi trước khi gửi";
    case "UNKNOWN":
      return "Chưa rõ — cần đối chiếu";
    case "SENDING":
      return "Đang gửi";
    case "DRY_RUN":
      return "Chạy thử (chưa gửi)";
    case "RECONCILED_CONFIRMED_SENT":
      return "Đã đối chiếu: Đã gửi";
    case "RECONCILED_CONFIRMED_NOT_SENT":
      return "Đã đối chiếu: Chưa gửi";
    default:
      return String(status || "Không xác định");
  }
}

export function requestStopAdminEmailBatch(batchUuid: string): void {
  const clean = String(batchUuid || "").trim();
  if (!clean) return;
  const nowMs = Date.now();
  pruneExpiredStoppedBatches(nowMs);
  const map = getStoppedBatchMap();
  // Re-insert so recency ordering stays accurate for LRU cap eviction
  map.delete(clean);
  map.set(clean, nowMs);
}

export function clearStopAdminEmailBatch(batchUuid: string): void {
  const clean = String(batchUuid || "").trim();
  if (clean) getStoppedBatchMap().delete(clean);
}

export function isAdminEmailBatchStopRequested(batchUuid?: string | null): boolean {
  const clean = String(batchUuid || "").trim();
  if (!clean) return false;
  const map = getStoppedBatchMap();
  const requestedAtMs = map.get(clean);
  if (requestedAtMs === undefined) return false;
  if (Date.now() - requestedAtMs > STOP_BATCH_UUID_TTL_MS) {
    map.delete(clean);
    return false;
  }
  return true;
}

function cleanSingleLine(raw: unknown, fallback = ""): string {
  const cleaned = String(raw ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || fallback;
}

function escapeHtml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHttpUrl(rawUrl: unknown, fallback: string): string {
  const candidate = String(rawUrl || "").trim();
  if (/^https?:\/\//i.test(candidate) && !/[\r\n\s"'<>]/.test(candidate)) {
    return candidate;
  }
  return fallback;
}

function getLmsOrigin(): string {
  return String(config.lmsUrl || DEFAULT_LMS_ORIGIN)
    .trim()
    .replace(/\/+$/, "");
}

function buildLmsClassUrl(classCode: string, lmsClassId?: string | null): string {
  const origin = getLmsOrigin();
  const cleanId = String(lmsClassId || "").trim();
  if (cleanId) {
    return `${origin}/class/${encodeURIComponent(cleanId)}?tab=10`;
  }
  return `${origin}/class?search=${encodeURIComponent(classCode)}`;
}

function buildTeachingClassUrl(classCode: string): string {
  return `${DEFAULT_TEACHING_ORIGIN}/diem-tong-ket.php?class_code=${encodeURIComponent(
    classCode
  )}`;
}

function resolveCenterCodeOrThrow(rawCenterCode?: string): string {
  const adminCfg = getDynamicAdminConfig();
  const candidate = String(
    rawCenterCode && rawCenterCode.trim()
      ? rawCenterCode
      : adminCfg.adminCenterCode || "205ALHP"
  )
    .trim()
    .toUpperCase();
  if (!candidate || !CENTER_CODE_REGEX.test(candidate)) {
    throw new AdminEmailServiceError("Mã cơ sở không hợp lệ.", {
      code: "INVALID_CENTER_CODE",
      statusCode: 400,
    });
  }
  return candidate;
}

function resolveNowTimestamp(explicitNowIso?: string): {
  nowMs: number;
  nowIso: string;
} {
  const clean = String(explicitNowIso || "").trim();
  if (clean) {
    const ms = parseTimestampMs(clean);
    if (!Number.isFinite(ms)) {
      throw new AdminEmailServiceError("Thời điểm nowIso không hợp lệ.", {
        code: "INVALID_TIMESTAMP",
        statusCode: 400,
      });
    }
    return { nowMs: ms, nowIso: new Date(ms).toISOString() };
  }
  const nowMs = Date.now();
  return { nowMs, nowIso: new Date(nowMs).toISOString() };
}

function parseTimestampMs(raw: string | null | undefined): number {
  const str = String(raw || "").trim();
  if (!str) return Number.NaN;
  const match = str.match(SQLITE_LOCALTIME_REGEX);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const ms = match[7] ? Number(match[7].padEnd(3, "0")) : 0;
    return new Date(year, month - 1, day, hour, minute, second, ms).getTime();
  }
  return Date.parse(str);
}

function isTimestampStrictlyNewer(
  latestTs: string | null | undefined,
  baselineTs: string | null | undefined
): boolean {
  const a = String(latestTs || "").trim();
  const b = String(baselineTs || "").trim();
  if (!a || !b) return false;
  const msA = parseTimestampMs(a);
  const msB = parseTimestampMs(b);
  if (Number.isFinite(msA) && Number.isFinite(msB)) {
    return msA > msB;
  }
  return a > b;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeEmailAddressList(
  entries: Array<string | Mail.Address> | undefined
): string[] {
  if (!Array.isArray(entries)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of entries) {
    const raw =
      typeof item === "string"
        ? item
        : item && typeof item === "object" && "address" in item
        ? String(item.address || "")
        : "";
    const clean = raw.trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function buildManualGmailComposeUrl(
  recipients: string[],
  subject: string,
  body: string,
  truncationSuffix: string
): string {
  const toJoined = recipients.join(",");
  const encodeUrl = (textBody: string): string =>
    `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(
      toJoined
    )}&su=${encodeURIComponent(subject)}&body=${encodeURIComponent(textBody)}`;

  const full = encodeUrl(body);
  if (full.length <= MAX_GMAIL_COMPOSE_URL_LEN) return full;

  const lines = body.split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    const candidate = `${[...kept, line].join("\n")}${truncationSuffix}`;
    if (encodeUrl(candidate).length > MAX_GMAIL_COMPOSE_URL_LEN) break;
    kept.push(line);
  }
  if (kept.length > 0) {
    return encodeUrl(`${kept.join("\n")}${truncationSuffix}`);
  }
  let clipped = body.slice(0, 400);
  while (
    clipped.length > 40 &&
    encodeUrl(`${clipped}${truncationSuffix}`).length > MAX_GMAIL_COMPOSE_URL_LEN
  ) {
    clipped = clipped.slice(0, Math.floor(clipped.length * 0.75));
  }
  return encodeUrl(`${clipped}${truncationSuffix}`);
}

export function toAdminEmailAuditSummaryDto(
  row: AdminEmailAuditLogRecord
): AdminEmailAuditSummaryDto {
  return {
    id: row.id,
    auditUuid: row.auditUuid,
    kind: row.kind,
    batchUuid: row.batchUuid,
    centerCode: row.centerCode,
    snapshotId: row.snapshotId,
    targetKey: row.targetKey,
    recipientSha256: row.recipientSha256,
    previewDigest: row.previewDigest,
    contentSha256: row.contentSha256,
    csvSha256: row.csvSha256,
    mode: row.mode,
    deliveryStatus: row.deliveryStatus,
    acceptedCount: Number(row.acceptedCount || 0),
    rejectedCount: Number(row.rejectedCount || 0),
    issueCount: Number(row.issueCount || 0),
    errorMessage: row.errorMessage ?? null,
    reconciledAt: row.reconciledAt ?? null,
    reconciledBy: row.reconciledBy ?? null,
    reconcileNote: row.reconcileNote ?? null,
    activelySending:
      row.deliveryStatus === "SENDING" &&
      isEmailAuditActivelySendingInProcess(row.auditUuid),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function getAdminEmailPublicConfigStatus(): AdminEmailConfigPublicStatusDto {
  const smtpCfg = getDynamicSmtpAndEmailConfig();
  const guard = checkOutboundDispatchGuard();
  return {
    hasSmtpConfig: smtpCfg.isConfigured,
    smtpHostMasked: maskSmtpHost(smtpCfg.host),
    smtpPort: smtpCfg.port,
    smtpTlsMode: smtpCfg.tlsMode,
    hasTrialEmail: smtpCfg.hasTrialRecipient,
    trialEmailMasked: smtpCfg.trialRecipientMasked,
    managerAllowlistCount: smtpCfg.managerAllowlistCount,
    managerAllowlistMasked: [...smtpCfg.managerAllowlistMasked],
    configIssues: [...smtpCfg.configIssues],
    outboundDispatchGuardLocked: !guard.allowed,
    outboundDispatchGuardReason: guard.allowed ? null : guard.reason,
  };
}

// ============================================================================
// NODEMAILER TRANSPORT FACTORY (TLS vs MANDATORY STARTTLS)
// ============================================================================

export function buildNodemailerTransportOptions(
  cfg: DynamicSmtpAndEmailConfig
): SMTPTransport.Options {
  return {
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    requireTLS: cfg.requireTLS,
    ignoreTLS: cfg.ignoreTLS,
    auth: {
      user: cfg.username,
      pass: cfg.password,
    },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
    tls: {
      minVersion: "TLSv1.2",
      rejectUnauthorized: true,
    },
  };
}

export function createNodemailerSmtpTransport(
  cfg: DynamicSmtpAndEmailConfig
): AdminEmailTransport {
  const transporter = nodemailer.createTransport(
    buildNodemailerTransportOptions(cfg)
  );
  return {
    async sendMail(
      message: AdminEmailMessageInput
    ): Promise<AdminEmailTransportResult> {
      const info = await transporter.sendMail({
        from: message.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
        html: message.html,
        attachments: (message.attachments || []).map((att) => ({
          filename: att.filename,
          content: att.content,
          contentType: att.contentType,
        })),
      });
      return {
        accepted: normalizeEmailAddressList(info.accepted),
        rejected: normalizeEmailAddressList(info.rejected),
        pending: normalizeEmailAddressList(info.pending),
        messageId: typeof info.messageId === "string" ? info.messageId : undefined,
        response: typeof info.response === "string" ? info.response : undefined,
      };
    },
    close() {
      try {
        transporter.close();
      } catch {
        // ignore close errors
      }
    },
  };
}

// ============================================================================
// STRICT 0-PII ISSUE TEXT FORMATTER (OPTION B NEUTRAL NX_ZALO_TEACHING)
// ============================================================================

/**
 * Formats an immutable snapshot issue item into a strictly 0-PII Vietnamese summary line.
 * - Uses ONLY `(classCode, sessionNumber, channel, issueType, count, validatedDeadline)`.
 * - NEVER reads student names, raw teacher/QC notes, `checkpointAlert.message`, or `zaloReminderText`.
 * - For Option B `NX_ZALO_TEACHING`, always uses neutral truthful wording:
 *   `"Teaching chưa ghi nhận nhận xét Zalo của lớp <classCode> buổi <session>, đã qua hạn..."`
 */
export function formatEmailIssueSummaryText(item: AdminSnapshotIssueItem): string {
  const classCode = cleanSingleLine(item.classCode, "Lớp").toUpperCase();
  const sessionNum = Math.max(0, Math.floor(Number(item.sessionNumber || 0)));
  const sessionText = sessionNum > 0 ? String(sessionNum) : "hiện tại";
  const count = Math.max(1, Math.floor(Number(item.count || 1)));
  const safeDeadline = sanitizeShortDeadlineText(item.deadlineText);

  switch (item.channel) {
    case "NX_ZALO_TEACHING":
      return safeDeadline
        ? `Teaching chưa ghi nhận nhận xét Zalo của lớp ${classCode} buổi ${sessionText}, đã qua hạn (${safeDeadline})`
        : `Teaching chưa ghi nhận nhận xét Zalo của lớp ${classCode} buổi ${sessionText}, đã qua hạn ghi nhận trên hệ thống`;
    case "NX_LMS":
      return safeDeadline
        ? `Teaching chưa ghi nhận nhận xét LMS của lớp ${classCode} buổi ${sessionText}, đã qua hạn (${safeDeadline})`
        : `Teaching chưa ghi nhận nhận xét LMS của lớp ${classCode} buổi ${sessionText}, đã qua hạn ghi nhận trên hệ thống`;
    case "ATTENDANCE":
      if (item.issueType === "ATTENDANCE_NOT_MARKED") {
        return `Chưa điểm danh buổi ${sessionText} (${count} HV)`;
      }
      if (item.issueType === "ATTENDANCE_PARTIAL") {
        return `Điểm danh chưa đủ buổi ${sessionText} (${count} HV)`;
      }
      return `Điểm danh buổi ${sessionText} (${count} HV)`;
    case "SUMMARY":
      return `Thiếu tổng kết buổi học & BTVN buổi ${sessionText}`;
    case "LMS_COMMENT":
      return `Thiếu nhận xét LMS học viên đi học buổi ${sessionText} (${count} HV)`;
    case "CHECKPOINT":
      return `${formatPublicIssueChannelLabel("CHECKPOINT", item.issueType)} buổi ${sessionText} (${count} HV)`;
    case "BTVN_UNGRADED":
      return `BTVN chưa chấm trên LMS (${count} bài · buổi ${sessionText})`;
    case "BTVN_SYNC":
      return `Lệch điểm BTVN LMS ↔ Teaching (${count} ô · buổi ${sessionText})`;
    case "SPCK_UPLOAD":
      return `Thiếu lượt nộp SPCK trên LMS buổi ${sessionText} (${count} HV)`;
    case "SPCK_COMMENT":
      return `Thiếu nhận xét SPCK của giáo viên buổi ${sessionText} (${count} HV)`;
    case "SPCK_TASKS":
      return `${formatPublicIssueChannelLabel("SPCK_TASKS", item.issueType)} (buổi ${sessionText})`;
    case "MAKEUP_DEBT":
      return `Có ${count} ca học bù cần xử lý`;
    default:
      return `${formatPublicIssueChannelLabel(item.channel, item.issueType)} (${count})`;
  }
}

function toEmailIssueLineDto(item: AdminSnapshotIssueItem): AdminEmailIssueLineDto {
  return {
    classCode: cleanSingleLine(item.classCode).toUpperCase(),
    sessionNumber: Math.max(0, Math.floor(Number(item.sessionNumber || 0))),
    channel: item.channel,
    issueType: String(item.issueType || ""),
    count: Math.max(1, Math.floor(Number(item.count || 1))),
    summaryText: formatEmailIssueSummaryText(item),
  };
}

// ============================================================================
// SNAPSHOT, GUARD & LIVE OPERATIONAL FRESHNESS VERIFICATION
// ============================================================================

function assertOutboundGuardAllowed(): OutboundDispatchGuardCheckResult {
  const guard = checkOutboundDispatchGuard();
  if (!guard.allowed) {
    throw new AdminEmailServiceError(guard.reason, {
      code: "OUTBOUND_DISPATCH_GUARD_LOCKED",
      statusCode: 423,
      extra: {
        guardStatus: guard.status,
        lagDetails: guard.lagDetails,
      },
    });
  }
  return guard;
}

function loadLockedSnapshotOrThrow(
  centerCode: string,
  explicitSnapshotId?: string
): AdminImmutableSnapshotDto {
  const cleanSnapId = String(explicitSnapshotId || "").trim();
  const record = cleanSnapId
    ? adminCenterRepo.getScanSnapshotById(cleanSnapId)
    : adminCenterRepo.getLatestScanSnapshot(centerCode, {
        ruleVersion: ADMIN_REPORT_RULE_VERSION,
      }) || adminCenterRepo.getLatestScanSnapshot(centerCode);

  if (!record) {
    throw new AdminEmailServiceError(
      "Chưa có bản chụp quét hoàn tất nào cho cơ sở này. Vui lòng chạy quét đầy đủ trước khi xem trước hoặc gửi email.",
      {
        code: "NO_SNAPSHOT_AVAILABLE",
        statusCode: 404,
      }
    );
  }
  if (String(record.centerCode || "").trim().toUpperCase() !== centerCode) {
    throw new AdminEmailServiceError(
      "Bản chụp được yêu cầu không thuộc cơ sở hiện tại.",
      {
        code: "SNAPSHOT_CENTER_MISMATCH",
        statusCode: 404,
      }
    );
  }
  const dto = parseSnapshotRecordToDto(record);
  if (!dto) {
    throw new AdminEmailServiceError(
      "Bản chụp quét không hợp lệ hoặc bị hỏng dữ liệu — không thể xem trước/gửi email.",
      {
        code: "NO_SNAPSHOT_AVAILABLE",
        statusCode: 404,
      }
    );
  }
  return dto;
}

function assertSnapshotFreshAgainstClasses(
  centerCode: string,
  snapshot: AdminImmutableSnapshotDto,
  phase: "preview" | "send"
): void {
  const latestClassUpdatedAt = adminCenterRepo.getLatestClassUpdatedAt(centerCode);
  if (
    latestClassUpdatedAt &&
    isTimestampStrictlyNewer(latestClassUpdatedAt, snapshot.createdAt)
  ) {
    throw new AdminEmailServiceError(
      phase === "preview"
        ? "Dữ liệu lớp học đã thay đổi sau mốc bản chụp cuối cùng — vui lòng quét lại toàn cơ sở để chốt bản chụp mới trước khi tạo xem trước email."
        : "Dữ liệu lớp học đã thay đổi sau khi tạo bản xem trước — đã khóa gửi bản cũ, vui lòng quét lại và tạo xem trước mới.",
      {
        code: phase === "preview" ? "SNAPSHOT_STALE_MUTATED" : "STALE_AFTER_PREVIEW",
        statusCode: 409,
        extra: {
          snapshotId: snapshot.snapshotId,
          snapshotCreatedAt: snapshot.createdAt,
          latestClassUpdatedAt,
        },
      }
    );
  }

  if (phase === "send") {
    const latestSnap =
      adminCenterRepo.getLatestScanSnapshot(centerCode, {
        ruleVersion: snapshot.ruleVersion || ADMIN_REPORT_RULE_VERSION,
      }) || adminCenterRepo.getLatestScanSnapshot(centerCode);
    if (latestSnap && latestSnap.snapshotId !== snapshot.snapshotId) {
      throw new AdminEmailServiceError(
        "Đã có bản chụp quét mới hơn sau khi tạo bản xem trước — vui lòng mở lại xem trước từ bản chụp mới nhất trước khi gửi.",
        {
          code: "STALE_AFTER_PREVIEW",
          statusCode: 409,
          extra: {
            previewSnapshotId: snapshot.snapshotId,
            latestSnapshotId: latestSnap.snapshotId,
          },
        }
      );
    }
  }
}

interface PersistedWeeklyTeacherMeta {
  mainTeacherId?: string | null;
  mainTeacherUsername?: string;
  assistantTeacherId?: string | null;
  assistantTeacherUsername?: string;
  teachingInstructorUsername?: string;
}

function mapClassRecordToMinimalDto(row: AdminCenterClassRecord): AdminClassRowDto {
  const defaultWeeklyOps: AdminWeeklyOpsSummary = {
    evaluatedSessionNumber: row.currentSessionNumber,
    evaluatedSessionDate: row.currentSessionDate,
    attendanceStatus: "NOT_DUE",
    presentCount: 0,
    absentCount: 0,
    unmarkedCount: 0,
    hasSummaryAndHomework: false,
    commentedPresentCount: 0,
    missingCommentStudentNames: [],
    zaloStatus: "",
    zaloDeadline: "",
    isZaloLateOrMissing: false,
    lmsCheckStatus: "",
    lmsDeadline: "",
    isLmsLateOrMissing: false,
    checkIssueNote: "",
    checkpointAlert: null,
    evaluatedSessionTeacher: row.mainTeacher || "",
    isSessionTeacherDifferent: false,
  };
  const defaultBtvn: AdminBtvnCodingSummary = {
    applicable: row.blockType === "CODING",
    latestHomeworkSessionNumber: 0,
    submittedCount: 0,
    expectedCount: 0,
    submissionRatePercent: 0,
    lowSubmissionWarning: false,
    ungradedCellsCount: 0,
    ungradedSessions: [],
    gradedCellsCount: 0,
    redoCellsCount: 0,
    notSubmittedCellsCount: 0,
    teachingDeclaredBtvnSessions: [],
    teachingScoredCellsCount: 0,
    isOutOfSyncWithTeaching: false,
  };
  const emptySlot = (sn: 12 | 13 | 14): AdminSpckSlotAuditItem => ({
    sessionNumber: sn,
    sessionOccurred: false,
    requiredCount: 0,
    uploadedCount: 0,
    commentedCount: 0,
    missingUploadStudents: [],
    missingImageOrLinkStudents: [],
    missingTeacherCommentStudents: [],
  });
  const defaultSpck: AdminSpckAuditSummary = {
    applicable: false,
    dataUnavailable: false,
    mediaFieldsUnavailable: false,
    slots: { "12": emptySlot(12), "13": emptySlot(13), "14": emptySlot(14) },
    session14FinalEval: {
      applicable: false,
      requiredCount: 0,
      demoScoredCount: 0,
      competencyCompleteCount: 0,
      mindx3PartCommentCount: 0,
      missingEvalStudents: [],
    },
    totalMissingUploads: 0,
    totalMissingMediaOrLinks: 0,
    totalMissingTeacherComments: 0,
  };
  const defaultTasks: AdminSpckTeachingTasksSummary = {
    eligibleGt9: false,
    hasProject: false,
    projectId: null,
    projectName: "",
    startDate: row.startDate,
    endDate: row.endDate,
    taskCount: 0,
    totalWeightPercent: 0,
    assignedStudentCount: 0,
    averageProgressPercent: 0,
    targetProgressPercent: 0,
    taskStatus: "NOT_ELIGIBLE",
  };

  const parsedWeeklyRaw = safeJsonParse<
    Partial<AdminWeeklyOpsSummary> & { _teacherMeta?: PersistedWeeklyTeacherMeta }
  >(row.weeklyOpsJson, {});
  const { _teacherMeta: teacherMeta, ...parsedWeeklyClean } = parsedWeeklyRaw || {};
  const mergedWeeklyOps: AdminWeeklyOpsSummary = {
    ...defaultWeeklyOps,
    ...parsedWeeklyClean,
  };

  return {
    classCode: row.classCode,
    centerCode: row.centerCode,
    lmsClassId: row.lmsClassId,
    courseName: row.courseName,
    blockType: row.blockType,
    isMakeupClass: Boolean(row.isMakeupClass),
    status: row.status,
    startDate: row.startDate,
    endDate: row.endDate,
    currentSessionNumber: row.currentSessionNumber,
    currentSessionDate: row.currentSessionDate,
    timeSlot: row.timeSlot,
    mainTeacher: row.mainTeacher,
    assistantTeacher: row.assistantTeacher,
    specialEvent: row.specialEvent,
    activeStudentCount: row.activeStudentCount,
    teachingStudentCount: row.teachingStudentCount,
    weeklyOps: mergedWeeklyOps,
    btvnSummary: {
      ...defaultBtvn,
      ...safeJsonParse<Partial<AdminBtvnCodingSummary>>(row.btvnSummaryJson, {}),
    },
    spckAudit: {
      ...defaultSpck,
      ...safeJsonParse<Partial<AdminSpckAuditSummary>>(row.spckAuditJson, {}),
    },
    spckTasks: {
      ...defaultTasks,
      ...safeJsonParse<Partial<AdminSpckTeachingTasksSummary>>(row.spckTasksJson, {}),
    },
    earlyWarnings: safeJsonParse<AdminEarlyWarningItem[]>(row.earlyWarningsJson, []),
    btvnSyncStatus: row.btvnSyncStatus,
    btvnSyncedAt: row.btvnSyncedAt,
    btvnLastError: row.btvnLastError,
    spckTasksSyncStatus: row.spckTasksSyncStatus,
    spckTasksSyncedAt: row.spckTasksSyncedAt,
    spckTasksLastError: row.spckTasksLastError,
    lastScannedAt: row.lastScannedAt,
    lastError: row.lastError,
    lmsCommentsUrl: buildLmsClassUrl(row.classCode, row.lmsClassId),
    lmsHomeworkUrl: buildLmsClassUrl(row.classCode, row.lmsClassId),
    teachingScoreBoardUrl: buildTeachingClassUrl(row.classCode),
    teachingStudentsUrl: buildTeachingClassUrl(row.classCode),
    teachingProgressUrl: buildTeachingClassUrl(row.classCode),
    ...(teacherMeta?.mainTeacherId !== undefined
      ? { mainTeacherId: teacherMeta.mainTeacherId }
      : {}),
    ...(teacherMeta?.mainTeacherUsername
      ? { mainTeacherUsername: teacherMeta.mainTeacherUsername }
      : {}),
    ...(teacherMeta?.assistantTeacherId !== undefined
      ? { assistantTeacherId: teacherMeta.assistantTeacherId }
      : {}),
    ...(teacherMeta?.assistantTeacherUsername
      ? { assistantTeacherUsername: teacherMeta.assistantTeacherUsername }
      : {}),
    ...(teacherMeta?.teachingInstructorUsername
      ? { teachingInstructorUsername: teacherMeta.teachingInstructorUsername }
      : {}),
    ...(mergedWeeklyOps.bcnbWeekVerified !== undefined
      ? { bcnbWeekVerified: mergedWeeklyOps.bcnbWeekVerified }
      : {}),
  };
}

function loadLiveDirectoryContext(
  centerCode: string,
  snapshot: AdminImmutableSnapshotDto
): {
  directory: AdminTeacherDirectoryRecord[];
  identityLinks: AdminTeacherIdentityLinkRecord[];
  directoryComplete: boolean;
} {
  const directory = adminCenterRepo.listTeacherDirectory(centerCode);
  const identityLinks = adminCenterRepo.listTeacherIdentityLinks(centerCode);
  const latestRun = adminCenterRepo.getLatestScanRun(centerCode);
  const latestRunSummary = safeJsonParse<Record<string, unknown>>(
    latestRun?.summaryJson,
    {}
  );
  const explicitDirComplete =
    typeof latestRunSummary.teacherDirectoryComplete === "boolean"
      ? latestRunSummary.teacherDirectoryComplete
      : snapshot.sourceCompleteness?.teacherDirectoryComplete;
  const directoryComplete = directory.length > 0 && explicitDirComplete !== false;
  return { directory, identityLinks, directoryComplete };
}

/**
 * Re-evaluates the live operational `admin_center_classes` rows for all referenced classes
 * IMMEDIATELY before sending an email. Even if the teacher completed work within the SAME
 * SQLite timestamp second (`updatedAt === snapshot.createdAt`), this catches the resolved
 * issue and aborts with `409 STALE_AFTER_PREVIEW` so no stale reminder is ever sent.
 */
function assertLiveClassRowsStillHaveOpenIssues(params: {
  centerCode: string;
  snapshot: AdminImmutableSnapshotDto;
  classCodes: string[];
  issueKeys: string[];
  expectedTeacherKey?: string;
  directory: AdminTeacherDirectoryRecord[];
  directoryComplete: boolean;
  identityLinks: AdminTeacherIdentityLinkRecord[];
}): void {
  const liveRows = adminCenterRepo.listClasses({
    centerCode: params.centerCode,
    includeMakeup: true,
  });
  if (liveRows.length === 0) {
    // Only skip when operational table was never seeded for this center
    if (
      params.snapshot.classes.length > 0 &&
      adminCenterRepo.getLatestClassUpdatedAt(params.centerCode) !== null
    ) {
      throw new AdminEmailServiceError(
        "Dữ liệu lớp học hiện tại đã thay đổi sau bản xem trước — vui lòng quét lại và tạo xem trước mới.",
        {
          code: "STALE_AFTER_PREVIEW",
          statusCode: 409,
        }
      );
    }
    return;
  }

  const liveByCode = new Map<string, AdminClassRowDto>();
  for (const row of liveRows) {
    liveByCode.set(
      String(row.classCode || "").trim().toUpperCase(),
      mapClassRecordToMinimalDto(row)
    );
  }

  const relevantDtos: AdminClassRowDto[] = [];
  const seenCodes = new Set<string>();
  for (const rawCode of params.classCodes) {
    const code = String(rawCode || "").trim().toUpperCase();
    if (!code || seenCodes.has(code)) continue;
    seenCodes.add(code);
    const liveDto = liveByCode.get(code);
    if (!liveDto) {
      throw new AdminEmailServiceError(
        `Lớp ${code} không còn tồn tại trong danh sách lớp hiện hành — đã khóa gửi bản cũ, vui lòng xem trước lại.`,
        {
          code: "STALE_AFTER_PREVIEW",
          statusCode: 409,
          extra: { missingClassCode: code },
        }
      );
    }
    relevantDtos.push(liveDto);
  }

  if (relevantDtos.length === 0 || params.issueKeys.length === 0) return;

  const liveEvalSnap = buildImmutableSnapshotPayload({
    runId: params.snapshot.runId || "live-freshness-check",
    centerCode: params.centerCode,
    scanScope: params.snapshot.scanScope || "ALL",
    scanIncludeMakeup: true,
    ruleVersion: params.snapshot.ruleVersion || ADMIN_REPORT_RULE_VERSION,
    sourceCompleteness: params.snapshot.sourceCompleteness,
    classes: relevantDtos,
    directory: params.directory,
    directoryComplete: params.directoryComplete,
    identityLinks: params.identityLinks,
  });

  const liveIssueByKey = new Map<string, AdminSnapshotIssueItem>();
  for (const item of liveEvalSnap.items) {
    liveIssueByKey.set(item.issueKey, item);
  }

  for (const expectedKey of params.issueKeys) {
    const liveItem = liveIssueByKey.get(expectedKey);
    if (!liveItem) {
      throw new AdminEmailServiceError(
        "Một hoặc nhiều đầu việc trong bản xem trước đã được giáo viên hoàn thành hoặc thay đổi — đã khóa gửi bản cũ, vui lòng quét lại và tạo xem trước mới.",
        {
          code: "STALE_AFTER_PREVIEW",
          statusCode: 409,
          extra: { resolvedOrChangedIssueKey: expectedKey },
        }
      );
    }
    if (
      params.expectedTeacherKey &&
      !teacherKeysMatch(liveItem.responsibleTeacherKey, params.expectedTeacherKey)
    ) {
      throw new AdminEmailServiceError(
        "Giáo viên phụ trách đầu việc đã thay đổi sau khi tạo xem trước — đã khóa gửi bản cũ, vui lòng tạo xem trước mới.",
        {
          code: "STALE_AFTER_PREVIEW",
          statusCode: 409,
          extra: { reassignedIssueKey: expectedKey },
        }
      );
    }
  }
}

// ============================================================================
// TEACHER RESOLUTION & EMAIL PACKAGE BUILDER (0-PII)
// ============================================================================

function teacherKeysMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const ca = String(a || "").trim();
  const cb = String(b || "").trim();
  if (!ca || !cb) return false;
  if (ca === cb) return true;
  return ca.toLowerCase() === cb.toLowerCase();
}

function findRecentDuplicateWithinWindow(params: {
  centerCode: string;
  recipientSha256: string;
  matchKinds: AdminEmailKind[];
  nowMs: number;
  windowSeconds?: number;
}): { existingAuditUuid: string; secondsAgo: number } | null {
  const windowSec = params.windowSeconds ?? EMAIL_DUPLICATE_WINDOW_SECONDS;
  if (windowSec <= 0 || !SHA256_HEX_REGEX.test(params.recipientSha256)) return null;
  const kindSet = new Set<string>(params.matchKinds);
  const logs = adminCenterRepo.listEmailAuditLogs(params.centerCode, 100);
  for (const row of logs) {
    if (row.recipientSha256 !== params.recipientSha256) continue;
    if (!kindSet.has(row.kind)) continue;
    if (
      row.deliveryStatus !== "SENT_SMTP" &&
      row.deliveryStatus !== "PARTIAL" &&
      row.deliveryStatus !== "RECONCILED_CONFIRMED_SENT"
    ) {
      continue;
    }
    const sentMs = parseTimestampMs(row.createdAt);
    if (!Number.isFinite(sentMs)) continue;
    const diffMs = params.nowMs - sentMs;
    if (diffMs >= -60_000 && diffMs < windowSec * 1000) {
      return {
        existingAuditUuid: row.auditUuid,
        secondsAgo: Math.max(0, Math.floor(diffMs / 1000)),
      };
    }
  }
  return null;
}

function buildTeacherEmailHtmlAndText(params: {
  instructorName: string;
  centerCode: string;
  snapshot: AdminImmutableSnapshotDto;
  items: AdminSnapshotIssueItem[];
  issueLines: AdminEmailIssueLineDto[];
  mode: AdminEmailMode;
}): {
  subject: string;
  textBody: string;
  htmlBody: string;
  classCodes: string[];
} {
  const safeTeacherName = cleanSingleLine(params.instructorName, "Thầy/Cô");
  const classEntryByCode = new Map<string, AdminSnapshotClassEntry>();
  for (const cls of params.snapshot.classes || []) {
    classEntryByCode.set(String(cls.classCode || "").trim().toUpperCase(), cls);
  }

  // Group issues by classCode (sorted deterministically)
  const itemsByClass = new Map<
    string,
    {
      classCode: string;
      lmsClassId: string;
      blockType: string;
      sessionNumbers: Set<number>;
      isUrgent: boolean;
      lines: AdminEmailIssueLineDto[];
    }
  >();

  for (let i = 0; i < params.items.length; i++) {
    const item = params.items[i];
    const line = params.issueLines[i];
    const code = cleanSingleLine(item.classCode).toUpperCase();
    let group = itemsByClass.get(code);
    if (!group) {
      const snapCls = classEntryByCode.get(code);
      group = {
        classCode: code,
        lmsClassId: String(item.lmsClassId || snapCls?.lmsClassId || "").trim(),
        blockType: item.blockType || snapCls?.blockType || "CODING",
        sessionNumbers: new Set<number>(),
        isUrgent: false,
        lines: [],
      };
      itemsByClass.set(code, group);
    }
    if (item.sessionNumber > 0) group.sessionNumbers.add(item.sessionNumber);
    if (WEEKLY_URGENT_CHANNELS.has(item.channel)) group.isUrgent = true;
    group.lines.push(line);
  }

  const orderedClasses = Array.from(itemsByClass.values()).sort((a, b) => {
    if (a.isUrgent !== b.isUrgent) return a.isUrgent ? -1 : 1;
    return a.classCode.localeCompare(b.classCode);
  });
  const classCodes = orderedClasses.map((c) => c.classCode);

  const prefix = params.mode === "dry_run" ? "[CHẠY THỬ] " : "";
  const subject = cleanSingleLine(
    `${prefix}[MindX ${params.centerCode}] Nhắc hoàn thành công việc LMS/Teaching (${orderedClasses.length} lớp · ${params.items.length} hạng mục) — ${safeTeacherName}`,
    `${prefix}[MindX] Nhắc hoàn thành công việc LMS/Teaching`
  );

  const urgentClassCount = orderedClasses.filter((c) => c.isUrgent).length;
  const btvnTotal = params.items
    .filter((i) => i.channel === "BTVN_UNGRADED")
    .reduce((acc, i) => acc + Math.max(1, i.count), 0);
  const cpTotal = params.items
    .filter((i) => i.channel === "CHECKPOINT")
    .reduce((acc, i) => acc + Math.max(1, i.count), 0);

  const textLines: string[] = [
    `Chào thầy/cô ${safeTeacherName},`,
    "",
    `Cơ sở ${params.centerCode} gửi danh sách ${orderedClasses.length} lớp (${params.items.length} hạng mục) cần thầy/cô rà soát và cập nhật trên MindX LMS & Teaching:`,
  ];

  const htmlRows: string[] = [];
  orderedClasses.forEach((cls, idx) => {
    const sessionsArr = Array.from(cls.sessionNumbers).sort((a, b) => a - b);
    const sessLabel =
      sessionsArr.length > 0 ? sessionsArr.map((n) => `B${n}`).join(", ") : "—";
    const summaryJoined = cls.lines.map((l) => l.summaryText).join("; ");
    textLines.push(`${idx + 1}. ${cls.classCode} (${sessLabel}): ${summaryJoined}`);

    const lmsHref = escapeHtml(
      safeHttpUrl(buildLmsClassUrl(cls.classCode, cls.lmsClassId), `${getLmsOrigin()}/class`)
    );
    const teachingHref = escapeHtml(
      safeHttpUrl(buildTeachingClassUrl(cls.classCode), `${DEFAULT_TEACHING_ORIGIN}/`)
    );
    const bg = cls.isUrgent ? "#fff5f5" : idx % 2 === 0 ? "#ffffff" : "#f8fafc";
    const leftAccent = cls.isUrgent ? "border-left:3px solid #dc2626;" : "";
    const bulletsHtml =
      '<ul style="margin:0;padding-left:16px;">' +
      cls.lines
        .map(
          (l) =>
            `<li style="color:#b91c1c;font-weight:600;margin:0 0 3px;">${escapeHtml(
              l.summaryText
            )}</li>`
        )
        .join("") +
      "</ul>";

    htmlRows.push(
      `<tr>` +
        `<td style="padding:8px 10px;border:1px solid #cbd5e1;text-align:center;font-weight:700;background:${bg};${leftAccent}">${idx + 1}</td>` +
        `<td style="padding:8px 10px;border:1px solid #cbd5e1;font-weight:700;color:#0f172a;background:${bg};">${escapeHtml(
          cls.classCode
        )}<div style="font-size:11px;font-weight:500;color:#64748b;margin-top:2px;">${escapeHtml(
          cls.blockType
        )}</div></td>` +
        `<td style="padding:8px 10px;border:1px solid #cbd5e1;text-align:center;font-weight:700;background:${bg};">${escapeHtml(
          sessLabel
        )}</td>` +
        `<td style="padding:8px 10px;border:1px solid #cbd5e1;font-size:13px;line-height:1.45;background:${bg};">${bulletsHtml}</td>` +
        `<td style="padding:8px 10px;border:1px solid #cbd5e1;text-align:center;white-space:nowrap;background:${bg};">` +
        `<a href="${lmsHref}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:3px 8px;border-radius:4px;background:#eff6ff;border:1px solid #bfdbfe;color:#1d4ed8;font-size:12px;font-weight:700;text-decoration:none;margin-right:4px;">LMS ↗</a>` +
        `<a href="${teachingHref}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:3px 8px;border-radius:4px;background:#f0fdfa;border:1px solid #99f6e4;color:#0f766e;font-size:12px;font-weight:700;text-decoration:none;">Teaching ↗</a>` +
        `</td></tr>`
    );
  });

  textLines.push(
    "",
    `- MindX LMS: ${getLmsOrigin()}/class`,
    `- Teaching: ${DEFAULT_TEACHING_ORIGIN}/check_nhanxet.php`,
    "",
    `Cảm ơn thầy/cô! (Bản chụp: ${params.snapshot.createdAt})`
  );

  const pills: string[] = [
    `<span style="display:inline-block;margin:4px 6px 0 0;padding:3px 9px;border-radius:4px;background:#fee2e2;color:#991b1b;font-size:12px;font-weight:700;border:1px solid #fca5a5;">Lớp có tồn: ${orderedClasses.length}</span>`,
    `<span style="display:inline-block;margin:4px 6px 0 0;padding:3px 9px;border-radius:4px;background:#e2e8f0;color:#0f172a;font-size:12px;font-weight:700;border:1px solid #94a3b8;">Tổng hạng mục: ${params.items.length}</span>`,
  ];
  if (urgentClassCount > 0) {
    pills.push(
      `<span style="display:inline-block;margin:4px 6px 0 0;padding:3px 9px;border-radius:4px;background:#fecaca;color:#991b1b;font-size:12px;font-weight:700;border:1px solid #f87171;">Ưu tiên ĐD/NX: ${urgentClassCount} lớp</span>`
    );
  }
  if (btvnTotal > 0) {
    pills.push(
      `<span style="display:inline-block;margin:4px 6px 0 0;padding:3px 9px;border-radius:4px;background:#fef3c7;color:#92400e;font-size:12px;font-weight:700;border:1px solid #fde68a;">BTVN chờ chấm: ${btvnTotal}</span>`
    );
  }
  if (cpTotal > 0) {
    pills.push(
      `<span style="display:inline-block;margin:4px 6px 0 0;padding:3px 9px;border-radius:4px;background:#ffedd5;color:#9a3412;font-size:12px;font-weight:700;border:1px solid #fdba74;">Checkpoint thiếu điểm: ${cpTotal}</span>`
    );
  }

  const htmlBody =
    `<!DOCTYPE html><html><body style="font-family:Inter,Segoe UI,Arial,sans-serif;color:#0f172a;line-height:1.5;margin:0;padding:16px;background:#f8fafc;">` +
    `<div style="max-width:920px;margin:0 auto;background:#ffffff;border:2px solid #0f172a;border-radius:8px;padding:20px;">` +
    `<p style="margin:0 0 8px;font-size:14px;">Chào thầy/cô <strong>${escapeHtml(
      safeTeacherName
    )}</strong>,</p>` +
    `<p style="margin:0 0 12px;font-size:14px;">Hệ thống <strong>MindX Automation (${escapeHtml(
      params.centerCode
    )})</strong> gửi danh sách <strong>${orderedClasses.length} lớp</strong> (${params.items.length} hạng mục) cần thầy/cô rà soát và cập nhật trên MindX LMS &amp; Teaching:</p>` +
    `<div style="background:#f8fafc;border:1px solid #cbd5e1;border-left:4px solid #0f172a;border-radius:6px;padding:10px 14px;margin:0 0 14px;">` +
    `<div>${pills.join("")}</div>` +
    `<div style="margin-top:10px;padding-top:8px;border-top:1px solid #e2e8f0;">` +
    `<a href="${escapeHtml(
      `${getLmsOrigin()}/class`
    )}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:6px 12px;border-radius:6px;background:#0f172a;color:#ffffff;font-size:12px;font-weight:700;text-decoration:none;margin-right:8px;">📋 Mở MindX LMS ↗</a>` +
    `<a href="${escapeHtml(
      `${DEFAULT_TEACHING_ORIGIN}/check_nhanxet.php`
    )}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:6px 12px;border-radius:6px;background:#0f766e;color:#ffffff;font-size:12px;font-weight:700;text-decoration:none;">📊 Mở Teaching ↗</a>` +
    `</div></div>` +
    `<table style="width:100%;border-collapse:collapse;font-size:13px;margin-bottom:14px;">` +
    `<colgroup><col style="width:6%;"><col style="width:20%;"><col style="width:10%;"><col style="width:44%;"><col style="width:20%;"></colgroup>` +
    `<thead><tr style="background:#0f172a;color:#ffffff;">` +
    `<th style="padding:9px 10px;border:1px solid #0f172a;font-size:12px;font-weight:700;text-align:center;">STT</th>` +
    `<th style="padding:9px 10px;border:1px solid #0f172a;font-size:12px;font-weight:700;text-align:left;">Mã lớp</th>` +
    `<th style="padding:9px 10px;border:1px solid #0f172a;font-size:12px;font-weight:700;text-align:center;">Buổi</th>` +
    `<th style="padding:9px 10px;border:1px solid #0f172a;font-size:12px;font-weight:700;text-align:left;">Hạng mục cần bổ sung</th>` +
    `<th style="padding:9px 10px;border:1px solid #0f172a;font-size:12px;font-weight:700;text-align:center;">Mở nhanh</th>` +
    `</tr></thead><tbody>${htmlRows.join("\n")}</tbody></table>` +
    `<p style="margin:12px 0 0 0;font-size:12px;color:#64748b;">Cảm ơn thầy/cô. (Mốc bản chụp: ${escapeHtml(
      params.snapshot.createdAt
    )})</p>` +
    `</div></body></html>`;

  return {
    subject,
    textBody: textLines.join("\n"),
    htmlBody,
    classCodes,
  };
}

function evaluateTeacherPackageFromSnapshot(params: {
  centerCode: string;
  snapshot: AdminImmutableSnapshotDto;
  teacherKey: string;
  mode: AdminEmailMode;
  directory: AdminTeacherDirectoryRecord[];
  directoryComplete: boolean;
  identityLinks: AdminTeacherIdentityLinkRecord[];
  recent24hMap: Record<string, string>;
  unresolvedByRecipientSha: Map<string, AdminEmailAuditLogRecord>;
  unresolvedByTargetKey: Map<string, AdminEmailAuditLogRecord>;
  nowMs: number;
}): EvaluatedTeacherPackage {
  const cleanKey = String(params.teacherKey || "").trim();
  const matchedItems = [...(params.snapshot.items || [])]
    .filter((item) => teacherKeysMatch(item.responsibleTeacherKey, cleanKey))
    .sort((a, b) => {
      const c = String(a.classCode || "").localeCompare(String(b.classCode || ""));
      if (c !== 0) return c;
      const s = Number(a.sessionNumber || 0) - Number(b.sessionNumber || 0);
      if (s !== 0) return s;
      return String(a.issueKey || "").localeCompare(String(b.issueKey || ""));
    });

  const matchedClasses = (params.snapshot.classes || []).filter((cls) =>
    teacherKeysMatch(cls.mainTeacherKey, cleanKey)
  );

  const canonicalTeacherKey =
    matchedItems[0]?.responsibleTeacherKey ||
    matchedClasses[0]?.mainTeacherKey ||
    cleanKey;

  const teacherExistsInSnapshot =
    matchedItems.length > 0 || matchedClasses.length > 0;

  // Strictly respect snapshot identity tier when re-verifying against live directory & identity links:
  // - Tier-1 (`VERIFIED_ID`): pass single snapshot `lmsTeacherId`.
  // - Tier-2 (`VERIFIED_USERNAME`): snapshot canonicalizes `teacherKey` to `id:<lmsTeacherId>` via
  //   `finalizeVerifiedMatch`, so look up that single snapshot ID in live `params.directory` and pass
  //   `{ lmsTeacherId: null, username: dirRow.username }` (failing closed if missing/inactive/ambiguous).
  // - Tier-3 (`NEEDS_FIRST_CONFIRM` / `VERIFIED_LINKED_NAME`): NEVER promote to Tier-1 (`lmsTeacherId`)
  //   or Tier-2 (`username`), so unconfirmed or later-invalidated Tier-3 links remain fail-closed!
  const allStatuses: AdminTeacherIdentityStatus[] = [
    ...matchedItems
      .map((i) => i.identityStatus)
      .filter((s): s is AdminTeacherIdentityStatus => Boolean(s)),
    ...matchedClasses
      .map((c) => c.mainTeacherIdentityStatus)
      .filter((s): s is AdminTeacherIdentityStatus => Boolean(s)),
  ];
  const hasTier3OnlyStatus = allStatuses.some(
    (s) => s === "NEEDS_FIRST_CONFIRM" || s === "VERIFIED_LINKED_NAME"
  );
  const allVerifiedByUsernameInSnapshot =
    allStatuses.length > 0 &&
    allStatuses.every((s) => s === "VERIFIED_USERNAME");

  const collectSnapshotIds = (): Set<string> => {
    const ids = new Set<string>();
    for (const item of matchedItems) {
      const id = String(item.responsibleTeacherId || "").trim();
      if (id) ids.add(id);
    }
    for (const cls of matchedClasses) {
      const id = String(cls.mainTeacherId || "").trim();
      if (id) ids.add(id);
    }
    if (ids.size === 0 && canonicalTeacherKey.startsWith("id:")) {
      const keyId = canonicalTeacherKey.slice(3).trim();
      if (keyId) ids.add(keyId);
    }
    return ids;
  };

  const distinctIds = !hasTier3OnlyStatus ? collectSnapshotIds() : new Set<string>();

  const sourceConflicts: string[] = [];
  if (distinctIds.size >= 2) {
    sourceConflicts.push("MIXED_TEACHER_IDS_IN_SNAPSHOT");
  }
  if (allStatuses.some((s) => s === "CONFLICT_REVIEW")) {
    sourceConflicts.push("SNAPSHOT_IDENTITY_CONFLICT");
  }

  let lmsTeacherIdHint: string | null = null;
  let usernameHint: string | undefined;

  if (allVerifiedByUsernameInSnapshot) {
    if (distinctIds.size === 1) {
      const singleTier2Id = Array.from(distinctIds)[0];
      const normCenter = String(params.centerCode || "").trim().toUpperCase();
      const matchedDirRow = (params.directory || []).find(
        (row) =>
          String(row.centerCode || "").trim().toUpperCase() === normCenter &&
          String(row.lmsTeacherId || "").trim() === singleTier2Id
      );
      if (!matchedDirRow) {
        // Disappeared from live directory -> pass lmsTeacherId so resolveTeacherIdentity3Tier fails closed as UNRESOLVED (never Tier-3 fallback)
        lmsTeacherIdHint = singleTier2Id;
      } else if (matchedDirRow.isActive !== 1) {
        // Deactivated in live directory -> fail closed as CONFLICT_REVIEW (TEACHER_ID_INACTIVE)
        lmsTeacherIdHint = singleTier2Id;
      } else {
        const dirUsername = String(matchedDirRow.username || "")
          .trim()
          .toLowerCase();
        if (dirUsername) {
          lmsTeacherIdHint = null;
          usernameHint = dirUsername;
        } else {
          sourceConflicts.push("TIER2_DIRECTORY_USERNAME_MISSING");
        }
      }
    } else if (distinctIds.size === 0 && canonicalTeacherKey.startsWith("user:")) {
      usernameHint = canonicalTeacherKey.slice(5).trim().toLowerCase() || undefined;
    }
  } else if (!hasTier3OnlyStatus && distinctIds.size === 1) {
    lmsTeacherIdHint = Array.from(distinctIds)[0];
  }

  const displayNameHint =
    matchedItems[0]?.responsibleTeacherName ||
    matchedClasses[0]?.mainTeacherName ||
    cleanKey;

  // Determine worst presence state across all open issues (fail-closed!)
  let worstPresence: AdminTeacherPresenceState | undefined;
  for (const item of matchedItems) {
    if (
      item.teacherPresenceState === "MULTI_TEACHER" ||
      item.responsibleRole === "MULTI_TEACHER"
    ) {
      worstPresence = "MULTI_TEACHER";
      break;
    }
    if (item.teacherPresenceState === "ABSENT") {
      worstPresence = "ABSENT";
    } else if (
      item.teacherPresenceState === "MISSING_STATUS" &&
      worstPresence !== "ABSENT"
    ) {
      worstPresence = "MISSING_STATUS";
    } else if (
      item.teacherPresenceState === "PRESENT" &&
      !worstPresence
    ) {
      worstPresence = "PRESENT";
    }
  }

  const isTaFlag =
    matchedItems.length > 0 &&
    matchedItems.every((i) => i.responsibleRole === "TA");

  const identity = resolveTeacherIdentity3Tier({
    centerCode: params.centerCode,
    lmsTeacherId: lmsTeacherIdHint,
    username: usernameHint,
    displayName: displayNameHint,
    sourceConflicts,
    presenceState: worstPresence,
    isTaFlag,
    directory: params.directory,
    directoryComplete: params.directoryComplete,
    identityLinks: params.identityLinks,
  });

  const verifiedEmail =
    identity.canSendEmail && identity.workEmail
      ? sanitizeWorkEmailStrict(identity.workEmail)
      : "";
  const recipientEmail = verifiedEmail || null;
  const recipientSha256 = recipientEmail ? sha256Hex(recipientEmail) : "";
  const recipientMasked = recipientEmail
    ? maskEmailAddress(recipientEmail)
    : identity.workEmailMasked || "";

  const issueLines = matchedItems.map((item) => toEmailIssueLineDto(item));
  const issueKeys = matchedItems.map((item) => item.issueKey);

  const rendered = buildTeacherEmailHtmlAndText({
    instructorName: identity.displayName || displayNameHint,
    centerCode: params.centerCode,
    snapshot: params.snapshot,
    items: matchedItems,
    issueLines,
    mode: params.mode,
  });

  const contentSha256 = sha256Hex(
    `${rendered.subject}\n${rendered.textBody}\n${rendered.htmlBody}`
  );
  const previewDigest = sha256Hex(
    [
      params.snapshot.snapshotId,
      "TEACHER_SINGLE",
      params.mode,
      recipientSha256,
      rendered.subject,
      rendered.textBody,
      rendered.htmlBody,
      "",
    ].join("|")
  );

  const lastRemindedAt =
    params.recent24hMap[canonicalTeacherKey] ??
    params.recent24hMap[cleanKey] ??
    null;
  const recentlyReminded24h = Boolean(lastRemindedAt);

  const unresolvedAudit =
    (recipientSha256 ? params.unresolvedByRecipientSha.get(recipientSha256) : undefined) ??
    params.unresolvedByTargetKey.get(canonicalTeacherKey) ??
    params.unresolvedByTargetKey.get(cleanKey) ??
    null;
  const hasUnresolvedAudit = Boolean(unresolvedAudit);
  const unresolvedAuditUuid = unresolvedAudit?.auditUuid ?? null;

  const duplicateWindowWarning = recipientSha256
    ? findRecentDuplicateWithinWindow({
        centerCode: params.centerCode,
        recipientSha256,
        matchKinds: ["TEACHER_SINGLE", "TEACHER_BATCH"],
        nowMs: params.nowMs,
      })
    : null;

  let eligible = true;
  let blockedCode: string | null = null;
  let blockedReason: string | null = null;

  if (!teacherExistsInSnapshot) {
    eligible = false;
    blockedCode = "TEACHER_NOT_FOUND";
    blockedReason = "Không tìm thấy giáo viên trong bản chụp báo cáo hiện tại.";
  } else if (matchedItems.length === 0) {
    eligible = false;
    blockedCode = "TEACHER_NO_ISSUES_TO_REMIND";
    blockedReason = `Giáo viên ${identity.displayName} hiện không còn tồn đọng công việc cần nhắc.`;
  } else if (!identity.canSendEmail || !recipientEmail) {
    eligible = false;
    blockedCode = identity.emailBlockedReason || "TEACHER_EMAIL_UNAVAILABLE";
    blockedReason = describeTeacherIdentityBlockReason(
      identity.displayName,
      identity.status,
      identity.emailBlockedReason
    );
  } else if (hasUnresolvedAudit) {
    eligible = false;
    blockedCode = "UNRESOLVED_EMAIL_PENDING_RECONCILE";
    blockedReason = `Đang có bản ghi gửi email chưa đối chiếu (${unresolvedAudit?.deliveryStatus}, mã ${unresolvedAuditUuid}) cho giáo viên này — khóa gửi mới cho đến khi đối chiếu xong.`;
  }

  return {
    teacherKey: canonicalTeacherKey,
    lmsTeacherId: identity.lmsTeacherId,
    instructorName: identity.displayName || displayNameHint,
    identity,
    items: matchedItems,
    issueLines,
    issueKeys,
    classCodes: rendered.classCodes,
    recipientEmail,
    recipientSha256,
    recipientMasked,
    subject: rendered.subject,
    textBody: rendered.textBody,
    htmlBody: rendered.htmlBody,
    contentSha256,
    previewDigest,
    lastRemindedAt,
    recentlyReminded24h,
    hasUnresolvedAudit,
    unresolvedAuditUuid,
    duplicateWindowWarning,
    eligible,
    blockedCode,
    blockedReason,
  };
}

function describeTeacherIdentityBlockReason(
  displayName: string,
  status: AdminTeacherIdentityStatus,
  reasonCode: string | null | undefined
): string {
  switch (reasonCode) {
    case "DIRECTORY_INCOMPLETE":
      return `Danh bạ giáo viên LMS chưa đầy đủ — khóa gửi email cho ${displayName}.`;
    case "NEEDS_FIRST_CONFIRM":
      return `Giáo viên ${displayName} khớp theo tên (Tầng 3) và chưa được xác nhận liên kết lần đầu.`;
    case "TA_ROLE_NOT_ELIGIBLE_FOR_AUTO_EMAIL":
      return `Tài khoản ${displayName} mang vai trò Trợ giảng (TA) — không gửi email nhắc tự động.`;
    case "TEACHER_PRESENCE_ABSENT":
      return `Giáo viên ${displayName} có trạng thái vắng mặt (ABSENT) — khóa gửi email nhắc.`;
    case "TEACHER_PRESENCE_MISSING_STATUS":
      return `Giáo viên ${displayName} thiếu trạng thái điểm danh giảng viên (MISSING_STATUS) — chưa đủ căn cứ gửi email.`;
    case "MULTI_TEACHER_AMBIGUOUS":
      return `Lớp có nhiều giảng viên cùng đứng lớp (MULTI_TEACHER) — cần quản lý đối chiếu trước khi gửi.`;
    case "MISSING_OR_INVALID_WORK_EMAIL":
      return `Giáo viên ${displayName} chưa có địa chỉ email công việc hợp lệ trên danh bạ MindX LMS.`;
    case "SHARED_WORK_EMAIL_CONFLICT":
      return `Phát hiện trùng địa chỉ email công việc giữa nhiều giảng viên đang hoạt động — khóa gửi email.`;
    default:
      if (status === "CONFLICT_REVIEW") {
        return `Danh tính giáo viên ${displayName} đang có xung đột (${reasonCode || "CONFLICT_REVIEW"}) — cần quản lý đối chiếu.`;
      }
      return `Giáo viên ${displayName} chưa đủ điều kiện xác minh 3 tầng để gửi email (${reasonCode || status}).`;
  }
}

function indexUnresolvedAudits(centerCode: string): {
  list: AdminEmailAuditLogRecord[];
  byRecipientSha: Map<string, AdminEmailAuditLogRecord>;
  byTargetKey: Map<string, AdminEmailAuditLogRecord>;
} {
  const list = adminCenterRepo.listUnresolvedEmailAudits(centerCode);
  const byRecipientSha = new Map<string, AdminEmailAuditLogRecord>();
  const byTargetKey = new Map<string, AdminEmailAuditLogRecord>();
  for (const row of list) {
    if (row.recipientSha256 && !byRecipientSha.has(row.recipientSha256)) {
      byRecipientSha.set(row.recipientSha256, row);
    }
    if (row.targetKey && !byTargetKey.has(row.targetKey)) {
      byTargetKey.set(row.targetKey, row);
    }
  }
  return { list, byRecipientSha, byTargetKey };
}

// ============================================================================
// UNIFIED SINGLE AUDITED SMTP DISPATCH PIPELINE
// ============================================================================

function classifySmtpThrownError(err: unknown): {
  status: "REJECTED" | "UNKNOWN";
  errorCode: string;
} {
  const anyErr = err as {
    code?: unknown;
    responseCode?: unknown;
    command?: unknown;
  } | null;
  const code = String(anyErr?.code || "").trim().toUpperCase();
  const command = String(anyErr?.command || "").trim().toUpperCase();
  const responseCode = Number(anyErr?.responseCode);

  // Explicit pre-DATA auth/envelope rejections where SMTP server definitely rejected before accepting message body
  if (
    code === "EAUTH" ||
    code === "EENVELOPE" ||
    code === "EMESSAGE" ||
    command === "AUTH" ||
    command === "MAIL FROM" ||
    command === "RCPT TO" ||
    command === "EHLO" ||
    command === "HELO" ||
    command === "STARTTLS" ||
    (Number.isInteger(responseCode) &&
      responseCode >= 500 &&
      responseCode <= 559 &&
      command !== "DATA" &&
      command !== "BDAT")
  ) {
    return {
      status: "REJECTED",
      errorCode: code === "EAUTH" || responseCode === 535 ? "SMTP_AUTH_FAILED" : "SMTP_RECIPIENT_REJECTED",
    };
  }

  // Any network disconnect, socket drop, timeout, or DATA-phase ambiguity MUST fail closed as UNKNOWN!
  return {
    status: "UNKNOWN",
    errorCode: "SMTP_DELIVERY_UNKNOWN",
  };
}

function classifySmtpResult(
  requestedRecipients: string[],
  result: AdminEmailTransportResult
): {
  deliveryStatus: "SENT_SMTP" | "PARTIAL" | "REJECTED" | "UNKNOWN";
  acceptedCount: number;
  rejectedCount: number;
  errorCode: string | null;
  errorMessage: string | null;
} {
  const requested = Array.from(
    new Set(requestedRecipients.map((r) => r.trim().toLowerCase()).filter(Boolean))
  );
  const acceptedSet = new Set(
    (result.accepted || []).map((r) => String(r || "").trim().toLowerCase()).filter(Boolean)
  );
  const rejectedSet = new Set(
    (result.rejected || []).map((r) => String(r || "").trim().toLowerCase()).filter(Boolean)
  );

  const matchedAccepted = requested.filter((r) => acceptedSet.has(r));
  const matchedRejected = requested.filter((r) => rejectedSet.has(r) && !acceptedSet.has(r));
  const unaccounted = requested.filter((r) => !acceptedSet.has(r) && !rejectedSet.has(r));

  if (
    requested.length > 0 &&
    matchedAccepted.length === requested.length &&
    matchedRejected.length === 0 &&
    rejectedSet.size === 0
  ) {
    return {
      deliveryStatus: "SENT_SMTP",
      acceptedCount: matchedAccepted.length,
      rejectedCount: 0,
      errorCode: null,
      errorMessage: null,
    };
  }

  if (
    matchedAccepted.length > 0 &&
    (matchedRejected.length > 0 || unaccounted.length > 0 || rejectedSet.size > 0)
  ) {
    const rejCount = Math.max(
      matchedRejected.length,
      requested.length - matchedAccepted.length,
      rejectedSet.size
    );
    return {
      deliveryStatus: "PARTIAL",
      acceptedCount: matchedAccepted.length,
      rejectedCount: rejCount,
      errorCode: "SMTP_PARTIAL_ACCEPTANCE",
      errorMessage: `Máy chủ SMTP chỉ chấp nhận ${matchedAccepted.length}/${requested.length} người nhận (${rejCount} bị từ chối/chưa xác nhận).`,
    };
  }

  if (matchedAccepted.length === 0 && (matchedRejected.length > 0 || rejectedSet.size > 0)) {
    return {
      deliveryStatus: "REJECTED",
      acceptedCount: 0,
      rejectedCount: Math.max(matchedRejected.length, requested.length),
      errorCode: "SMTP_RECIPIENT_REJECTED",
      errorMessage: `Máy chủ SMTP đã từ chối toàn bộ ${requested.length} địa chỉ người nhận.`,
    };
  }

  return {
    deliveryStatus: "UNKNOWN",
    acceptedCount: 0,
    rejectedCount: 0,
    errorCode: "SMTP_DELIVERY_UNKNOWN",
    errorMessage:
      "Máy chủ SMTP không trả về xác nhận rõ ràng cho người nhận — giữ trạng thái UNKNOWN chờ đối chiếu thủ công.",
  };
}

interface DispatchSingleAuditedEmailParams {
  kind: AdminEmailKind;
  mode: AdminEmailMode;
  centerCode: string;
  snapshotId: string;
  targetKey: string;
  instructorName?: string;
  batchUuid?: string | null;
  previewTokenSha256: string | null;
  previewDigest: string;
  contentSha256: string;
  csvSha256?: string | null;
  issueCount: number;
  recipients: string[];
  recipientSha256: string;
  recipientMasked: string;
  subject: string;
  text: string;
  html: string;
  attachments?: AdminEmailAttachment[];
  duplicateMatchKinds: AdminEmailKind[];
  confirmDuplicate: boolean;
  smtpConfig: DynamicSmtpAndEmailConfig;
  nowIso?: string;
  transportOverride?: AdminEmailTransport;
  preSendFreshnessCheck?: () => void;
}

interface DispatchSingleAuditedEmailOutcome {
  success: boolean;
  auditUuid: string;
  deliveryStatus: AdminEmailDeliveryStatus;
  deliveryStatusLabel: string;
  acceptedCount: number;
  rejectedCount: number;
  errorCode: string | null;
  errorMessage: string | null;
}

/**
 * Single unified audited email dispatch pipeline shared across:
 *   1. Single Teacher Reminder (`TEACHER_SINGLE`)
 *   2. Batch Teacher Reminder (`TEACHER_BATCH`, 1 email per teacher)
 *   3. Manager Summary Report (`MANAGER_REPORT`, with UTF-8 BOM CSV attachment)
 *
 * Enforces:
 *  - Pre-send `outbound_dispatch_guard` check + live freshness re-check
 *  - Atomic `BEGIN IMMEDIATE` `reserveEmailSendIntent` (`SENDING` committed BEFORE SMTP!)
 *  - Monotonic `outbound_dispatch_guard` watermark update
 *  - Per-recipient `accepted`/`rejected` classification (`SENT_SMTP` / `PARTIAL` / `REJECTED` / `UNKNOWN`)
 *  - Zero raw passwords and zero raw emails in audit logs and errors
 */
async function dispatchSingleAuditedEmail(
  params: DispatchSingleAuditedEmailParams
): Promise<DispatchSingleAuditedEmailOutcome> {
  // 1. Outbound dispatch guard check immediately before dispatch
  assertOutboundGuardAllowed();

  // 2. Live freshness re-check immediately before reserving intent
  if (params.preSendFreshnessCheck) {
    params.preSendFreshnessCheck();
  }

  // 3. Validate recipients & headers strictly (prevent CRLF header injection)
  const cleanRecipients = Array.from(
    new Set(
      params.recipients
        .map((r) => String(r || "").trim().toLowerCase())
        .filter((r) => isValidEmailAddress(r))
    )
  ).sort();
  if (cleanRecipients.length === 0 || cleanRecipients.length !== params.recipients.length) {
    throw new AdminEmailServiceError("Danh sách người nhận email không hợp lệ.", {
      code: "INVALID_EMAIL_RECIPIENTS",
      statusCode: 422,
    });
  }

  const cleanSubject = cleanSingleLine(params.subject);
  if (!cleanSubject) {
    throw new AdminEmailServiceError("Thiếu tiêu đề email.", {
      code: "INVALID_EMAIL_SUBJECT",
      statusCode: 400,
    });
  }

  if (
    params.mode !== "dry_run" &&
    !params.transportOverride &&
    !params.smtpConfig.isConfigured
  ) {
    throw new AdminEmailServiceError(
      "Chưa cấu hình SMTP hợp lệ trong .env.local — không thể gửi email trực tiếp.",
      {
        code: "SMTP_NOT_CONFIGURED",
        statusCode: 422,
        extra: { configIssues: params.smtpConfig.configIssues },
      }
    );
  }

  const { nowIso } = resolveNowTimestamp(params.nowIso);

  // 4. Durable atomic reservation (`deliveryStatus = 'SENDING'`) BEFORE calling SMTP!
  const reserved = adminCenterRepo.reserveEmailSendIntent({
    kind: params.kind,
    batchUuid: params.batchUuid ?? null,
    centerCode: params.centerCode,
    snapshotId: params.snapshotId,
    targetKey: params.targetKey,
    recipientSha256: params.recipientSha256,
    previewTokenSha256: params.previewTokenSha256,
    previewDigest: params.previewDigest,
    contentSha256: params.contentSha256,
    csvSha256: params.csvSha256 ?? null,
    mode: params.mode,
    issueCount: params.issueCount,
    duplicateWindowSeconds: EMAIL_DUPLICATE_WINDOW_SECONDS,
    duplicateMatchKinds: params.duplicateMatchKinds,
    confirmDuplicate: params.confirmDuplicate,
    nowIso,
  });

  if (!reserved.ok) {
    if (reserved.code === "UNRESOLVED_EMAIL_PENDING_RECONCILE") {
      throw new AdminEmailServiceError(reserved.error, {
        code: "UNRESOLVED_EMAIL_PENDING_RECONCILE",
        statusCode: 409,
        extra: {
          existingAuditUuid: reserved.existingAuditUuid,
          existingDeliveryStatus: reserved.existingDeliveryStatus,
        },
      });
    }
    throw new AdminEmailServiceError(reserved.error, {
      code: "DUPLICATE_EMAIL_WINDOW_300S",
      statusCode: 409,
      extra: {
        existingAuditUuid: reserved.existingAuditUuid,
        secondsAgo: reserved.secondsAgo,
        canConfirmDuplicate: true,
      },
    });
  }

  const auditUuid = reserved.auditUuid;
  const activeSendingSet = getActiveEmailSendingSet();
  activeSendingSet.add(auditUuid);

  try {
    // 5. Dry-run short-circuit (0 network / 0 SMTP)
    if (params.mode === "dry_run") {
      adminCenterRepo.finalizeEmailSendAudit({
        auditUuid,
        deliveryStatus: "DRY_RUN",
        acceptedCount: 0,
        rejectedCount: 0,
        errorMessage: null,
        nowIso,
      });
      return {
        success: true,
        auditUuid,
        deliveryStatus: "DRY_RUN",
        deliveryStatusLabel: getDeliveryStatusLabel("DRY_RUN"),
        acceptedCount: 0,
        rejectedCount: 0,
        errorCode: null,
        errorMessage: null,
      };
    }

    const extraSecrets = [
      params.smtpConfig.rawPassword,
      params.smtpConfig.password,
      params.smtpConfig.username,
      params.smtpConfig.fromAddress,
      params.smtpConfig.trialRecipient,
      ...params.smtpConfig.managerAllowlist,
      ...cleanRecipients,
    ].filter(Boolean);

    // 6. Advance monotonic outbound guard watermark BEFORE calling SMTP (fail-closed if guard vanishes/corrupts)
    try {
      const dbWm = readDbOutboundWatermarksReadOnly();
      recordOutboundDispatchWatermark({
        emailAuditMaxId: Math.max(Number(reserved.record.id || 0), dbWm.emailAuditMaxId),
        emailAuditCount: Math.max(1, dbWm.emailAuditCount),
      });
    } catch (guardErr) {
      const latestGuard = checkOutboundDispatchGuard();
      const safeGuardErr = sanitizeEmailErrorMessage(guardErr, extraSecrets);
      adminCenterRepo.finalizeEmailSendAudit({
        auditUuid,
        deliveryStatus: "FAILED_BEFORE_SEND",
        acceptedCount: 0,
        rejectedCount: 0,
        errorMessage: safeGuardErr,
        nowIso,
      });
      throw new AdminEmailServiceError(
        `Không thể ghi mốc bảo vệ outbound_dispatch_guard trước khi gửi: ${safeGuardErr}`,
        {
          code: "OUTBOUND_DISPATCH_GUARD_LOCKED",
          statusCode: 423,
          extra: {
            auditUuid,
            guardStatus: latestGuard.status,
            lagDetails: latestGuard.lagDetails,
          },
        }
      );
    }

    // 7. Call SMTP outside SQLite transaction
    const fromHeader = cleanSingleLine(
      params.smtpConfig.from || params.smtpConfig.username || "mindx-ops@localhost"
    );

    const transport =
      params.transportOverride ?? createNodemailerSmtpTransport(params.smtpConfig);
    const shouldCloseTransport =
      !params.transportOverride && typeof transport.close === "function";

    let deliveryStatus: AdminEmailDeliveryStatus;
    let acceptedCount = 0;
    let rejectedCount = 0;
    let errorCode: string | null = null;
    let errorMessage: string | null = null;

    try {
      const sendResult = await transport.sendMail({
        from: fromHeader,
        to: cleanRecipients,
        subject: cleanSubject,
        text: params.text,
        html: params.html,
        attachments: params.attachments,
      });
      const classified = classifySmtpResult(cleanRecipients, sendResult);
      deliveryStatus = classified.deliveryStatus;
      acceptedCount = classified.acceptedCount;
      rejectedCount = classified.rejectedCount;
      errorCode = classified.errorCode;
      errorMessage = classified.errorMessage
        ? sanitizeEmailErrorMessage(classified.errorMessage, extraSecrets)
        : null;
    } catch (smtpErr) {
      const classifiedErr = classifySmtpThrownError(smtpErr);
      deliveryStatus = classifiedErr.status;
      acceptedCount = 0;
      rejectedCount = deliveryStatus === "REJECTED" ? cleanRecipients.length : 0;
      errorCode = classifiedErr.errorCode;
      const safeDetail = sanitizeEmailErrorMessage(smtpErr, extraSecrets);
      errorMessage =
        deliveryStatus === "UNKNOWN"
          ? `Mất kết nối hoặc hết thời gian chờ sau khi bắt đầu gửi SMTP (chưa rõ đã gửi hay chưa — cần đối chiếu thủ công): ${safeDetail}`
          : `Máy chủ SMTP từ chối gửi email: ${safeDetail}`;
    } finally {
      if (shouldCloseTransport) {
        try {
          transport.close?.();
        } catch {
          // ignore close errors
        }
      }
    }

    const finishedNowIso = params.nowIso ? nowIso : new Date().toISOString();

    // 8. Finalize audit record durably in SQLite (P2-1: preserves RECONCILED_CONFIRMED_SENT;
    //    Item #3: reopens RECONCILED_CONFIRMED_NOT_SENT + late SENT_SMTP/PARTIAL as UNKNOWN conflict!)
    const finalizedRow = adminCenterRepo.finalizeEmailSendAudit({
      auditUuid,
      deliveryStatus,
      acceptedCount,
      rejectedCount,
      errorMessage,
      nowIso: finishedNowIso,
    });

    if (finalizedRow && finalizedRow.reconciledAt !== null) {
      const reconciledStatus = finalizedRow.deliveryStatus as AdminEmailDeliveryStatus;
      return {
        success: reconciledStatus === "RECONCILED_CONFIRMED_SENT",
        auditUuid,
        deliveryStatus: reconciledStatus,
        deliveryStatusLabel: getDeliveryStatusLabel(reconciledStatus),
        acceptedCount: Number(finalizedRow.acceptedCount || 0),
        rejectedCount: Number(finalizedRow.rejectedCount || 0),
        errorCode: null,
        errorMessage: finalizedRow.errorMessage ?? null,
      };
    }

    const effectiveStatus = (finalizedRow?.deliveryStatus ||
      deliveryStatus) as AdminEmailDeliveryStatus;
    const effectiveAccepted = finalizedRow
      ? Number(finalizedRow.acceptedCount || 0)
      : acceptedCount;
    const effectiveRejected = finalizedRow
      ? Number(finalizedRow.rejectedCount || 0)
      : rejectedCount;
    const isReopenedConflict =
      Boolean(finalizedRow) &&
      effectiveStatus === "UNKNOWN" &&
      effectiveStatus !== deliveryStatus &&
      String(finalizedRow?.errorMessage || "").includes("[LATE_SMTP_CONFLICT]");
    const effectiveErrorMessage = isReopenedConflict
      ? finalizedRow?.errorMessage ?? errorMessage
      : errorMessage;
    const effectiveErrorCode = isReopenedConflict ? "LATE_SMTP_CONFLICT" : errorCode;

    // 9. Update outbound dispatch guard timestamp monotonically for any sent/partial/unknown dispatch
    if (
      effectiveStatus === "SENT_SMTP" ||
      effectiveStatus === "PARTIAL" ||
      effectiveStatus === "UNKNOWN"
    ) {
      try {
        const dbWm = readDbOutboundWatermarksReadOnly();
        recordOutboundDispatchWatermark({
          emailAuditMaxId: Math.max(Number(reserved.record.id || 0), dbWm.emailAuditMaxId),
          emailAuditCount: Math.max(1, dbWm.emailAuditCount),
          emailLastDispatchedAt: finishedNowIso,
        });
      } catch {
        // Never mask the actual SMTP delivery outcome after SMTP already completed
      }
    }

    return {
      success: effectiveStatus === "SENT_SMTP",
      auditUuid,
      deliveryStatus: effectiveStatus,
      deliveryStatusLabel: getDeliveryStatusLabel(effectiveStatus),
      acceptedCount: effectiveAccepted,
      rejectedCount: effectiveRejected,
      errorCode: effectiveErrorCode,
      errorMessage: effectiveErrorMessage,
    };
  } finally {
    activeSendingSet.delete(auditUuid);
  }
}

// ============================================================================
// 1. SINGLE TEACHER EMAIL PREVIEW & SEND
// ============================================================================

export function buildTeacherEmailPreview(
  params: BuildTeacherEmailPreviewParams
): AdminTeacherEmailPreviewExtendedDto {
  const centerCode = resolveCenterCodeOrThrow(params.centerCode);
  const teacherKey = String(params.teacherKey || "").trim();
  if (!teacherKey) {
    throw new AdminEmailServiceError("Thiếu mã giáo viên (teacherKey).", {
      code: "MISSING_TEACHER_KEY",
      statusCode: 400,
    });
  }

  const mode: AdminEmailMode = params.mode === "dry_run" ? "dry_run" : "official";
  const { nowMs, nowIso } = resolveNowTimestamp(params.nowIso);

  // Fail-closed if outbound_dispatch_guard is locked / missing / corrupt / lagging
  assertOutboundGuardAllowed();

  // Load locked immutable snapshot & enforce freshness against operational classes
  const snapshot = loadLockedSnapshotOrThrow(centerCode, params.snapshotId);
  assertSnapshotFreshAgainstClasses(centerCode, snapshot, "preview");

  const { directory, identityLinks, directoryComplete } = loadLiveDirectoryContext(
    centerCode,
    snapshot
  );
  const recent24hMap = adminCenterRepo.listRecentTeacherReminderTimestamps(
    centerCode,
    TEACHER_RECENT_REMINDER_WINDOW_SECONDS,
    nowIso
  );
  const unresolved = indexUnresolvedAudits(centerCode);
  const smtpCfg = getDynamicSmtpAndEmailConfig();

  const evaluated = evaluateTeacherPackageFromSnapshot({
    centerCode,
    snapshot,
    teacherKey,
    mode,
    directory,
    directoryComplete,
    identityLinks,
    recent24hMap,
    unresolvedByRecipientSha: unresolved.byRecipientSha,
    unresolvedByTargetKey: unresolved.byTargetKey,
    nowMs,
  });

  if (evaluated.blockedCode === "TEACHER_NOT_FOUND") {
    throw new AdminEmailServiceError(evaluated.blockedReason || "Không tìm thấy giáo viên.", {
      code: "TEACHER_NOT_FOUND",
      statusCode: 404,
    });
  }
  if (evaluated.blockedCode === "TEACHER_NO_ISSUES_TO_REMIND") {
    throw new AdminEmailServiceError(
      evaluated.blockedReason || "Giáo viên hiện không còn tồn đọng công việc.",
      {
        code: "TEACHER_NO_ISSUES_TO_REMIND",
        statusCode: 422,
      }
    );
  }
  if (!evaluated.identity.canSendEmail || !evaluated.recipientEmail) {
    throw new AdminEmailServiceError(
      evaluated.blockedReason || "Giáo viên chưa có địa chỉ email xác minh.",
      {
        code: evaluated.blockedCode || "TEACHER_EMAIL_UNAVAILABLE",
        statusCode: 422,
        extra: { identityStatus: evaluated.identity.status },
      }
    );
  }

  const expiresAt = new Date(nowMs + EMAIL_PREVIEW_TOKEN_TTL_MS).toISOString();
  let previewToken = "";
  let canSend = false;
  let blockedCode = evaluated.blockedCode;
  let blockedReason = evaluated.blockedReason;
  let manualGmailComposeUrl: string | null = null;

  if (!evaluated.hasUnresolvedAudit) {
    if (smtpCfg.isConfigured || mode === "dry_run") {
      canSend = true;
      blockedCode = null;
      blockedReason = null;
      previewToken = crypto.randomBytes(32).toString("hex");
      const tokenPayload: PersistedTeacherPreviewTokenPayload = {
        version: 1,
        kind: "TEACHER_SINGLE",
        centerCode,
        snapshotId: snapshot.snapshotId,
        mode,
        teacherKey: evaluated.teacherKey,
        lmsTeacherId: evaluated.lmsTeacherId,
        instructorName: evaluated.instructorName,
        recipientSha256: evaluated.recipientSha256,
        recipientMasked: evaluated.recipientMasked,
        issueKeys: evaluated.issueKeys,
        classCodes: evaluated.classCodes,
        issueCount: evaluated.items.length,
        subject: evaluated.subject,
        contentSha256: evaluated.contentSha256,
        previewDigest: evaluated.previewDigest,
      };
      adminCenterRepo.createEmailPreviewToken({
        tokenSha256: sha256Hex(previewToken),
        kind: "TEACHER_SINGLE",
        centerCode,
        snapshotId: snapshot.snapshotId,
        mode,
        previewDigest: evaluated.previewDigest,
        payloadJson: JSON.stringify(tokenPayload),
        expiresAt,
        nowIso,
      });
    } else {
      canSend = false;
      blockedCode = "SMTP_NOT_CONFIGURED";
      blockedReason =
        "Chưa cấu hình SMTP trong .env.local — chỉ có thể mở khung soạn Gmail thủ công (không tự đánh dấu đã gửi).";
      manualGmailComposeUrl = buildManualGmailComposeUrl(
        [evaluated.recipientEmail],
        evaluated.subject,
        evaluated.textBody,
        "\n... (Xem chi tiết đầy đủ trên hệ thống MindX Automation)"
      );
    }
  }

  return {
    previewToken,
    previewDigest: evaluated.previewDigest,
    expiresAt,
    centerCode,
    snapshotId: snapshot.snapshotId,
    mode,
    teacherKey: evaluated.teacherKey,
    lmsTeacherId: evaluated.lmsTeacherId,
    instructorName: evaluated.instructorName,
    identityStatus: evaluated.identity.status,
    recipientMasked: evaluated.recipientMasked,
    recipientSha256: evaluated.recipientSha256,
    subject: evaluated.subject,
    textBody: evaluated.textBody,
    htmlBody: evaluated.htmlBody,
    issueCount: evaluated.items.length,
    classCodes: evaluated.classCodes,
    issues: evaluated.issueLines,
    canSend,
    blockedReason,
    blockedCode,
    lastRemindedAt: evaluated.lastRemindedAt,
    recentlyReminded24h: evaluated.recentlyReminded24h,
    hasUnresolvedAudit: evaluated.hasUnresolvedAudit,
    unresolvedAuditUuid: evaluated.unresolvedAuditUuid,
    duplicateWindowWarning: evaluated.duplicateWindowWarning,
    manualGmailComposeUrl,
    smtpConfigured: smtpCfg.isConfigured,
    outboundDispatchGuardLocked: false,
    outboundDispatchGuardReason: null,
  };
}

function validatePreviewTokenBeforeConsume(params: {
  rawPreviewToken: string;
  expectedPreviewDigest: string;
  expectedKind: AdminEmailKind;
  expectedCenterCode: string;
  nowMs: number;
}): {
  tokenSha256: string;
  record: NonNullable<ReturnType<typeof adminCenterRepo.getEmailPreviewToken>>;
} {
  const cleanToken = String(params.rawPreviewToken || "").trim();
  const cleanDigest = String(params.expectedPreviewDigest || "").trim().toLowerCase();
  if (!cleanToken || !cleanDigest) {
    throw new AdminEmailServiceError(
      "Thiếu mã xác nhận bản xem trước (previewToken) hoặc mã đối chiếu nội dung (expectedPreviewDigest).",
      {
        code: "PREVIEW_TOKEN_INVALID",
        statusCode: 400,
      }
    );
  }

  const tokenSha256 = sha256Hex(cleanToken);
  const existing = adminCenterRepo.getEmailPreviewToken(tokenSha256);
  if (!existing) {
    throw new AdminEmailServiceError(
      "Không tìm thấy bản xem trước email tương ứng — vui lòng tạo xem trước mới.",
      {
        code: "PREVIEW_TOKEN_NOT_FOUND",
        statusCode: 409,
      }
    );
  }
  if (existing.kind !== params.expectedKind) {
    throw new AdminEmailServiceError(
      "Mã xác nhận xem trước không khớp loại email đang gửi.",
      {
        code: "PREVIEW_TOKEN_KIND_MISMATCH",
        statusCode: 409,
      }
    );
  }
  if (
    String(existing.centerCode || "").trim().toUpperCase() !==
    params.expectedCenterCode
  ) {
    throw new AdminEmailServiceError(
      "Mã xác nhận xem trước không khớp cơ sở hiện tại.",
      {
        code: "PREVIEW_TOKEN_CENTER_MISMATCH",
        statusCode: 409,
      }
    );
  }
  if (existing.consumedAt !== null) {
    throw new AdminEmailServiceError(
      "Bản xem trước email này đã được sử dụng (mỗi mã chỉ dùng 1 lần) — vui lòng tạo xem trước mới.",
      {
        code: "PREVIEW_TOKEN_ALREADY_CONSUMED",
        statusCode: 409,
      }
    );
  }
  const expiresMs = parseTimestampMs(existing.expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= params.nowMs) {
    throw new AdminEmailServiceError(
      "Bản xem trước email đã hết hạn (quá 15 phút) — vui lòng tạo xem trước mới.",
      {
        code: "PREVIEW_TOKEN_EXPIRED",
        statusCode: 409,
      }
    );
  }
  if (existing.previewDigest.toLowerCase() !== cleanDigest) {
    throw new AdminEmailServiceError(
      "Nội dung email đã thay đổi so với bản xem trước (expectedPreviewDigest không khớp).",
      {
        code: "PREVIEW_DIGEST_MISMATCH",
        statusCode: 409,
      }
    );
  }
  return { tokenSha256, record: existing };
}

export async function sendTeacherReminderEmail(
  params: SendTeacherReminderEmailParams
): Promise<AdminEmailSendResultExtendedDto> {
  if (params.confirmSend !== true) {
    throw new AdminEmailServiceError(
      "Cần xác nhận xem trước (confirmSend=true) trước khi gửi email nhắc giáo viên.",
      {
        code: "EMAIL_CONFIRMATION_REQUIRED",
        statusCode: 400,
      }
    );
  }

  const centerCode = resolveCenterCodeOrThrow(params.centerCode);
  const teacherKey = String(params.teacherKey || "").trim();
  if (!teacherKey) {
    throw new AdminEmailServiceError("Thiếu mã giáo viên (teacherKey).", {
      code: "MISSING_TEACHER_KEY",
      statusCode: 400,
    });
  }

  const { nowMs, nowIso } = resolveNowTimestamp(params.nowIso);

  // 1. Fail-closed outbound_dispatch_guard check
  assertOutboundGuardAllowed();

  // 2. Validate preview token metadata & digest BEFORE burning token
  const { tokenSha256, record: tokenRecord } = validatePreviewTokenBeforeConsume({
    rawPreviewToken: params.previewToken,
    expectedPreviewDigest: params.expectedPreviewDigest,
    expectedKind: "TEACHER_SINGLE",
    expectedCenterCode: centerCode,
    nowMs,
  });

  const payload = safeJsonParse<PersistedTeacherPreviewTokenPayload | null>(
    tokenRecord.payloadJson,
    null
  );
  if (!payload || payload.kind !== "TEACHER_SINGLE") {
    throw new AdminEmailServiceError("Dữ liệu bản xem trước bị hỏng — vui lòng tạo xem trước mới.", {
      code: "PREVIEW_TOKEN_INVALID",
      statusCode: 409,
    });
  }
  if (!teacherKeysMatch(payload.teacherKey, teacherKey)) {
    throw new AdminEmailServiceError(
      "Mã giáo viên gửi lên không khớp bản xem trước đã duyệt.",
      {
        code: "PREVIEW_DIGEST_MISMATCH",
        statusCode: 409,
      }
    );
  }

  const effectiveMode: AdminEmailMode =
    payload.mode === "dry_run" ? "dry_run" : "official";
  const smtpCfg = getDynamicSmtpAndEmailConfig();
  if (effectiveMode !== "dry_run" && !params.transportOverride && !smtpCfg.isConfigured) {
    throw new AdminEmailServiceError(
      "Chưa cấu hình SMTP hợp lệ trong .env.local — không thể gửi email.",
      {
        code: "SMTP_NOT_CONFIGURED",
        statusCode: 422,
      }
    );
  }

  // 3. Pre-send freshness & live identity/recipient verification helper
  let liveEvaluated: EvaluatedTeacherPackage | null = null;
  const runPreSendFreshnessCheck = () => {
    const snapshot = loadLockedSnapshotOrThrow(centerCode, payload.snapshotId);
    assertSnapshotFreshAgainstClasses(centerCode, snapshot, "send");

    const { directory, identityLinks, directoryComplete } = loadLiveDirectoryContext(
      centerCode,
      snapshot
    );
    assertLiveClassRowsStillHaveOpenIssues({
      centerCode,
      snapshot,
      classCodes: payload.classCodes,
      issueKeys: payload.issueKeys,
      expectedTeacherKey: payload.teacherKey,
      directory,
      directoryComplete,
      identityLinks,
    });

    const recent24hMap = adminCenterRepo.listRecentTeacherReminderTimestamps(
      centerCode,
      TEACHER_RECENT_REMINDER_WINDOW_SECONDS,
      nowIso
    );
    const unresolved = indexUnresolvedAudits(centerCode);
    const freshEval = evaluateTeacherPackageFromSnapshot({
      centerCode,
      snapshot,
      teacherKey: payload.teacherKey,
      mode: effectiveMode,
      directory,
      directoryComplete,
      identityLinks,
      recent24hMap,
      unresolvedByRecipientSha: unresolved.byRecipientSha,
      unresolvedByTargetKey: unresolved.byTargetKey,
      nowMs,
    });

    if (!freshEval.identity.canSendEmail || !freshEval.recipientEmail) {
      throw new AdminEmailServiceError(
        freshEval.blockedReason ||
          "Thông tin xác minh giáo viên đã thay đổi sau khi tạo xem trước — vui lòng xem trước lại.",
        {
          code: "STALE_AFTER_PREVIEW",
          statusCode: 409,
        }
      );
    }
    if (freshEval.recipientSha256 !== payload.recipientSha256) {
      throw new AdminEmailServiceError(
        "Địa chỉ email công việc của giáo viên trong danh bạ đã thay đổi sau khi xem trước — vui lòng xem trước lại.",
        {
          code: "STALE_AFTER_PREVIEW",
          statusCode: 409,
        }
      );
    }
    if (freshEval.previewDigest !== payload.previewDigest) {
      throw new AdminEmailServiceError(
        "Nội dung đầu việc đã thay đổi sau bản xem trước — vui lòng tạo xem trước mới.",
        {
          code: "STALE_AFTER_PREVIEW",
          statusCode: 409,
        }
      );
    }
    liveEvaluated = freshEval;
  };

  runPreSendFreshnessCheck();
  const checkedEval = liveEvaluated!;

  // 4. Pre-consume checks for unresolved audit & 300s duplicate window (preserves valid token for confirmDuplicate UX!)
  if (checkedEval.hasUnresolvedAudit) {
    throw new AdminEmailServiceError(
      checkedEval.blockedReason ||
        "Đang có bản ghi gửi email chưa đối chiếu — khóa gửi mới cho đến khi đối chiếu xong.",
      {
        code: "UNRESOLVED_EMAIL_PENDING_RECONCILE",
        statusCode: 409,
        extra: { existingAuditUuid: checkedEval.unresolvedAuditUuid },
      }
    );
  }
  if (!params.confirmDuplicate && checkedEval.duplicateWindowWarning) {
    throw new AdminEmailServiceError(
      `Giáo viên ${checkedEval.instructorName} vừa được gửi email nhắc cách đây ${checkedEval.duplicateWindowWarning.secondsAgo} giây (trong cửa sổ chống gửi trùng ${EMAIL_DUPLICATE_WINDOW_SECONDS} giây). Tích xác nhận gửi lại nếu bạn vẫn muốn gửi tiếp.`,
      {
        code: "DUPLICATE_EMAIL_WINDOW_300S",
        statusCode: 409,
        extra: {
          existingAuditUuid: checkedEval.duplicateWindowWarning.existingAuditUuid,
          secondsAgo: checkedEval.duplicateWindowWarning.secondsAgo,
          canConfirmDuplicate: true,
        },
      }
    );
  }

  // 5. Atomically consume single-use preview token (`BEGIN IMMEDIATE`)
  const consumed = adminCenterRepo.consumeEmailPreviewToken(
    tokenSha256,
    payload.previewDigest,
    nowIso
  );
  if (!consumed.ok) {
    throw new AdminEmailServiceError(consumed.error, {
      code: consumed.code,
      statusCode: 409,
    });
  }

  // 6. Execute unified audited dispatch pipeline
  const outcome = await dispatchSingleAuditedEmail({
    kind: "TEACHER_SINGLE",
    mode: effectiveMode,
    centerCode,
    snapshotId: payload.snapshotId,
    targetKey: checkedEval.teacherKey,
    instructorName: checkedEval.instructorName,
    previewTokenSha256: tokenSha256,
    previewDigest: payload.previewDigest,
    contentSha256: checkedEval.contentSha256,
    issueCount: checkedEval.items.length,
    recipients: [checkedEval.recipientEmail!],
    recipientSha256: checkedEval.recipientSha256,
    recipientMasked: checkedEval.recipientMasked,
    subject: checkedEval.subject,
    text: checkedEval.textBody,
    html: checkedEval.htmlBody,
    duplicateMatchKinds: ["TEACHER_SINGLE", "TEACHER_BATCH"],
    confirmDuplicate: params.confirmDuplicate === true,
    smtpConfig: smtpCfg,
    nowIso,
    transportOverride: params.transportOverride,
    preSendFreshnessCheck: runPreSendFreshnessCheck,
  });

  const itemResult: AdminEmailSendItemResultDto = {
    targetKey: checkedEval.teacherKey,
    instructorName: checkedEval.instructorName,
    recipientMasked: checkedEval.recipientMasked,
    auditUuid: outcome.auditUuid,
    deliveryStatus: outcome.deliveryStatus,
    acceptedCount: outcome.acceptedCount,
    rejectedCount: outcome.rejectedCount,
    errorCode: outcome.errorCode,
    errorMessage: outcome.errorMessage,
  };

  return {
    success: outcome.success,
    mode: effectiveMode,
    kind: "TEACHER_SINGLE",
    centerCode,
    snapshotId: payload.snapshotId,
    auditUuid: outcome.auditUuid,
    deliveryStatus: outcome.deliveryStatus,
    deliveryStatusLabel: outcome.deliveryStatusLabel,
    acceptedCount: outcome.acceptedCount,
    rejectedCount: outcome.rejectedCount,
    sentCount: outcome.deliveryStatus === "SENT_SMTP" ? 1 : 0,
    failedCount:
      outcome.deliveryStatus === "REJECTED" ||
      outcome.deliveryStatus === "FAILED_BEFORE_SEND"
        ? 1
        : 0,
    skippedCount: 0,
    unknownCount: outcome.deliveryStatus === "UNKNOWN" ? 1 : 0,
    errorCode: outcome.errorCode,
    errorMessage: outcome.errorMessage,
    items: [itemResult],
  };
}

// ============================================================================
// 2. BATCH TEACHER EMAIL PREVIEW & SEND (<= 30 TEACHERS, 1 EMAIL PER TEACHER)
// ============================================================================

function normalizeBatchTeacherKeysOrThrow(
  snapshot: AdminImmutableSnapshotDto,
  rawTeacherKeys: string[] | undefined
): string[] {
  if (rawTeacherKeys === undefined) {
    const autoKeys: string[] = [];
    const seen = new Set<string>();
    for (const item of snapshot.items || []) {
      const k = String(item.responsibleTeacherKey || "").trim();
      if (!k || seen.has(k.toLowerCase())) continue;
      seen.add(k.toLowerCase());
      autoKeys.push(k);
    }
    if (autoKeys.length === 0) {
      throw new AdminEmailServiceError(
        "Không có giáo viên nào còn tồn đọng công việc trong bản chụp hiện tại.",
        {
          code: "EMPTY_TEACHER_SELECTION",
          statusCode: 422,
        }
      );
    }
    if (autoKeys.length > MAX_BATCH_TEACHERS) {
      throw new AdminEmailServiceError(
        `Danh sách có ${autoKeys.length} giáo viên, vượt giới hạn tối đa ${MAX_BATCH_TEACHERS} giáo viên mỗi đợt — vui lòng chọn cụ thể tối đa ${MAX_BATCH_TEACHERS} giáo viên.`,
        {
          code: "BATCH_LIMIT_EXCEEDED",
          statusCode: 422,
          extra: { maxBatchSize: MAX_BATCH_TEACHERS, requestedCount: autoKeys.length },
        }
      );
    }
    return autoKeys;
  }

  if (!Array.isArray(rawTeacherKeys)) {
    throw new AdminEmailServiceError("Danh sách teacherKeys phải là mảng chuỗi hợp lệ.", {
      code: "INVALID_TEACHER_SELECTION",
      statusCode: 422,
    });
  }

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawTeacherKeys) {
    if (typeof raw !== "string") {
      throw new AdminEmailServiceError("Mỗi phần tử trong teacherKeys phải là chuỗi hợp lệ.", {
        code: "INVALID_TEACHER_SELECTION",
        statusCode: 422,
      });
    }
    const clean = raw.trim();
    if (!clean) continue;
    const norm = clean.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    deduped.push(clean);
  }

  if (deduped.length === 0) {
    throw new AdminEmailServiceError(
      "Vui lòng chọn ít nhất 1 giáo viên để xem trước/gửi nhắc hàng loạt.",
      {
        code: "EMPTY_TEACHER_SELECTION",
        statusCode: 422,
      }
    );
  }

  if (deduped.length > MAX_BATCH_TEACHERS) {
    throw new AdminEmailServiceError(
      `Mỗi đợt chỉ hỗ trợ gửi tối đa ${MAX_BATCH_TEACHERS} giáo viên (đã chọn ${deduped.length}).`,
      {
        code: "BATCH_LIMIT_EXCEEDED",
        statusCode: 422,
        extra: { maxBatchSize: MAX_BATCH_TEACHERS, requestedCount: deduped.length },
      }
    );
  }

  return deduped;
}

export function buildBatchTeacherEmailPreview(
  params: BuildBatchTeacherEmailPreviewParams
): AdminBatchTeacherEmailPreviewExtendedDto {
  const centerCode = resolveCenterCodeOrThrow(params.centerCode);
  const mode: AdminEmailMode = params.mode === "dry_run" ? "dry_run" : "official";
  const { nowMs, nowIso } = resolveNowTimestamp(params.nowIso);

  assertOutboundGuardAllowed();

  const snapshot = loadLockedSnapshotOrThrow(centerCode, params.snapshotId);
  assertSnapshotFreshAgainstClasses(centerCode, snapshot, "preview");

  const candidateKeys = normalizeBatchTeacherKeysOrThrow(snapshot, params.teacherKeys);

  const { directory, identityLinks, directoryComplete } = loadLiveDirectoryContext(
    centerCode,
    snapshot
  );
  const recent24hMap = adminCenterRepo.listRecentTeacherReminderTimestamps(
    centerCode,
    TEACHER_RECENT_REMINDER_WINDOW_SECONDS,
    nowIso
  );
  const unresolved = indexUnresolvedAudits(centerCode);
  const smtpCfg = getDynamicSmtpAndEmailConfig();

  const evaluatedList: EvaluatedTeacherPackage[] = candidateKeys.map((tkey) =>
    evaluateTeacherPackageFromSnapshot({
      centerCode,
      snapshot,
      teacherKey: tkey,
      mode,
      directory,
      directoryComplete,
      identityLinks,
      recent24hMap,
      unresolvedByRecipientSha: unresolved.byRecipientSha,
      unresolvedByTargetKey: unresolved.byTargetKey,
      nowMs,
    })
  );

  // Deduplicate by resolved canonical teacherKey (in case two aliases mapped to same teacher)
  const items: AdminBatchTeacherEmailPreviewItemDto[] = [];
  const skippedItems: AdminBatchSkippedTeacherItemDto[] = [];
  const eligiblePackages: EvaluatedTeacherPackage[] = [];
  const seenCanonicalKeys = new Set<string>();

  for (const ev of evaluatedList) {
    const canonLower = ev.teacherKey.toLowerCase();
    if (seenCanonicalKeys.has(canonLower)) continue;
    seenCanonicalKeys.add(canonLower);

    const itemDto: AdminBatchTeacherEmailPreviewItemDto = {
      teacherKey: ev.teacherKey,
      lmsTeacherId: ev.lmsTeacherId,
      instructorName: ev.instructorName,
      identityStatus: ev.identity.status,
      recipientMasked: ev.recipientMasked,
      recipientSha256: ev.recipientSha256,
      subject: ev.subject,
      textBody: ev.textBody,
      issueCount: ev.items.length,
      classCodes: ev.classCodes,
      issues: ev.issueLines,
      eligible: ev.eligible,
      defaultSelected: ev.eligible && !ev.recentlyReminded24h,
      blockedReason: ev.blockedReason,
      blockedCode: ev.blockedCode,
      lastRemindedAt: ev.lastRemindedAt,
      recentlyReminded24h: ev.recentlyReminded24h,
      hasUnresolvedAudit: ev.hasUnresolvedAudit,
      unresolvedAuditUuid: ev.unresolvedAuditUuid,
    };
    items.push(itemDto);

    if (ev.eligible) {
      eligiblePackages.push(ev);
    } else {
      skippedItems.push({
        teacherKey: ev.teacherKey,
        instructorName: ev.instructorName,
        blockedCode: ev.blockedCode || "INELIGIBLE_TEACHER",
        blockedReason: ev.blockedReason || "Giáo viên không đủ điều kiện gửi email.",
      });
    }
  }

  const sortedEligible = [...eligiblePackages].sort((a, b) =>
    a.teacherKey.toLowerCase().localeCompare(b.teacherKey.toLowerCase())
  );

  const batchPreviewDigest = sha256Hex(
    [
      snapshot.snapshotId,
      "TEACHER_BATCH",
      mode,
      ...sortedEligible.map(
        (p) => `${p.teacherKey}:${p.recipientSha256}:${p.previewDigest}`
      ),
    ].join("|")
  );

  const expiresAt = new Date(nowMs + EMAIL_PREVIEW_TOKEN_TTL_MS).toISOString();
  let previewToken = "";
  if (sortedEligible.length > 0 && (smtpCfg.isConfigured || mode === "dry_run")) {
    previewToken = crypto.randomBytes(32).toString("hex");
    const tokenPayload: PersistedBatchPreviewTokenPayload = {
      version: 1,
      kind: "TEACHER_BATCH",
      centerCode,
      snapshotId: snapshot.snapshotId,
      mode,
      requestedTeacherKeys: candidateKeys,
      eligibleItems: sortedEligible.map((p) => ({
        teacherKey: p.teacherKey,
        lmsTeacherId: p.lmsTeacherId,
        instructorName: p.instructorName,
        recipientSha256: p.recipientSha256,
        recipientMasked: p.recipientMasked,
        issueKeys: p.issueKeys,
        classCodes: p.classCodes,
        issueCount: p.items.length,
        subject: p.subject,
        contentSha256: p.contentSha256,
        itemPreviewDigest: p.previewDigest,
      })),
      previewDigest: batchPreviewDigest,
    };
    adminCenterRepo.createEmailPreviewToken({
      tokenSha256: sha256Hex(previewToken),
      kind: "TEACHER_BATCH",
      centerCode,
      snapshotId: snapshot.snapshotId,
      mode,
      previewDigest: batchPreviewDigest,
      payloadJson: JSON.stringify(tokenPayload),
      expiresAt,
      nowIso,
    });
  }

  return {
    previewToken,
    previewDigest: batchPreviewDigest,
    expiresAt,
    centerCode,
    snapshotId: snapshot.snapshotId,
    mode,
    maxBatchSize: MAX_BATCH_TEACHERS,
    totalTeachers: items.length,
    eligibleCount: sortedEligible.length,
    blockedCount: skippedItems.length,
    recentlyReminded24hCount: items.filter((i) => i.recentlyReminded24h).length,
    items,
    skippedItems,
    smtpConfigured: smtpCfg.isConfigured,
    outboundDispatchGuardLocked: false,
    outboundDispatchGuardReason: null,
  };
}

export async function sendBatchTeacherReminderEmails(
  params: SendBatchTeacherReminderEmailsParams
): Promise<AdminEmailSendResultExtendedDto> {
  if (params.confirmSend !== true) {
    throw new AdminEmailServiceError(
      "Cần xác nhận xem trước (confirmSend=true) trước khi gửi email nhắc hàng loạt.",
      {
        code: "EMAIL_CONFIRMATION_REQUIRED",
        statusCode: 400,
      }
    );
  }

  const centerCode = resolveCenterCodeOrThrow(params.centerCode);
  const { nowMs, nowIso } = resolveNowTimestamp(params.nowIso);

  if (!Array.isArray(params.teacherKeys) || params.teacherKeys.length === 0) {
    throw new AdminEmailServiceError(
      "Vui lòng chọn ít nhất 1 giáo viên để gửi nhắc hàng loạt.",
      {
        code: "EMPTY_TEACHER_SELECTION",
        statusCode: 422,
      }
    );
  }
  const dedupedSubmittedKeys = Array.from(
    new Set(
      params.teacherKeys
        .map((k) => (typeof k === "string" ? k.trim() : ""))
        .filter(Boolean)
    )
  );
  if (dedupedSubmittedKeys.length === 0) {
    throw new AdminEmailServiceError(
      "Vui lòng chọn ít nhất 1 giáo viên hợp lệ để gửi nhắc hàng loạt.",
      {
        code: "EMPTY_TEACHER_SELECTION",
        statusCode: 422,
      }
    );
  }
  if (dedupedSubmittedKeys.length > MAX_BATCH_TEACHERS) {
    throw new AdminEmailServiceError(
      `Mỗi đợt chỉ hỗ trợ gửi tối đa ${MAX_BATCH_TEACHERS} giáo viên.`,
      {
        code: "BATCH_LIMIT_EXCEEDED",
        statusCode: 422,
      }
    );
  }

  // 1. Fail-closed outbound_dispatch_guard check
  assertOutboundGuardAllowed();

  // 2. Validate batch preview token & digest
  const { tokenSha256, record: tokenRecord } = validatePreviewTokenBeforeConsume({
    rawPreviewToken: params.previewToken,
    expectedPreviewDigest: params.expectedPreviewDigest,
    expectedKind: "TEACHER_BATCH",
    expectedCenterCode: centerCode,
    nowMs,
  });

  const payload = safeJsonParse<PersistedBatchPreviewTokenPayload | null>(
    tokenRecord.payloadJson,
    null
  );
  if (!payload || payload.kind !== "TEACHER_BATCH" || !Array.isArray(payload.eligibleItems)) {
    throw new AdminEmailServiceError(
      "Dữ liệu bản xem trước hàng loạt bị hỏng — vui lòng tạo xem trước mới.",
      {
        code: "PREVIEW_TOKEN_INVALID",
        statusCode: 409,
      }
    );
  }
  if (payload.eligibleItems.length === 0) {
    throw new AdminEmailServiceError(
      "Không có giáo viên hợp lệ nào trong bản xem trước hàng loạt.",
      {
        code: "NO_ELIGIBLE_TEACHERS",
        statusCode: 422,
      }
    );
  }

  // Match submitted teacherKeys against previewed eligible items (must be non-empty subset; any unknown key -> 409!)
  const eligibleByLowerKey = new Map<string, PersistedBatchEligibleItemPayload>();
  for (const item of payload.eligibleItems) {
    eligibleByLowerKey.set(item.teacherKey.toLowerCase(), item);
  }
  const targetItems: PersistedBatchEligibleItemPayload[] = [];
  for (const key of dedupedSubmittedKeys) {
    const matched = eligibleByLowerKey.get(key.toLowerCase());
    if (!matched) {
      throw new AdminEmailServiceError(
        "Danh sách giáo viên gửi đi không khớp với bản xem trước đã duyệt — vui lòng xem trước lại.",
        {
          code: "PREVIEW_DIGEST_MISMATCH",
          statusCode: 409,
        }
      );
    }
    targetItems.push(matched);
  }

  const effectiveMode: AdminEmailMode =
    payload.mode === "dry_run" ? "dry_run" : "official";
  const smtpCfg = getDynamicSmtpAndEmailConfig();
  if (effectiveMode !== "dry_run" && !params.transportOverride && !smtpCfg.isConfigured) {
    throw new AdminEmailServiceError(
      "Chưa cấu hình SMTP hợp lệ trong .env.local — không thể gửi email hàng loạt.",
      {
        code: "SMTP_NOT_CONFIGURED",
        statusCode: 422,
      }
    );
  }

  // Verify snapshot is still fresh before consuming token
  const initialSnapshot = loadLockedSnapshotOrThrow(centerCode, payload.snapshotId);
  assertSnapshotFreshAgainstClasses(centerCode, initialSnapshot, "send");

  // 3. Atomically consume batch preview token (`BEGIN IMMEDIATE`)
  const consumed = adminCenterRepo.consumeEmailPreviewToken(
    tokenSha256,
    payload.previewDigest,
    nowIso
  );
  if (!consumed.ok) {
    throw new AdminEmailServiceError(consumed.error, {
      code: consumed.code,
      statusCode: 409,
    });
  }

  const startStopEpoch = getQueueStopEpoch();
  const batchUuid =
    String(params.batchUuid || "").trim() || `batch_${crypto.randomUUID()}`;
  const itemResults: AdminEmailSendItemResultDto[] = [];
  let sentCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let unknownCount = 0;
  let totalAccepted = 0;
  let totalRejected = 0;
  let stoppedEarly = false;

  const isStopTriggered = (): boolean =>
    Boolean(
      params.shouldStop?.() ||
        params.abortSignal?.aborted ||
        isAdminEmailBatchStopRequested(batchUuid) ||
        isQueueEmergencyStopped(startStopEpoch)
    );

  try {
    for (let idx = 0; idx < targetItems.length; idx++) {
      const target = targetItems[idx];

      // Mid-batch stop signal check IMMEDIATELY before every single email!
      if (isStopTriggered()) {
        stoppedEarly = true;
        for (let rem = idx; rem < targetItems.length; rem++) {
          const remaining = targetItems[rem];
          skippedCount += 1;
          itemResults.push({
            targetKey: remaining.teacherKey,
            instructorName: remaining.instructorName,
            recipientMasked: remaining.recipientMasked,
            auditUuid: null,
            deliveryStatus: "FAILED_BEFORE_SEND",
            acceptedCount: 0,
            rejectedCount: 0,
            skipped: true,
            errorCode: "BATCH_STOPPED_BY_OPERATOR",
            errorMessage: "Đã dừng đợt gửi hàng loạt theo yêu cầu trước khi gửi giáo viên này.",
          });
        }
        break;
      }

      // Per-email live freshness, guard & identity re-check inside dispatchSingleAuditedEmail!
      let freshEvalForTeacher: EvaluatedTeacherPackage | null = null;
      const perTeacherFreshnessCheck = () => {
        const snap = loadLockedSnapshotOrThrow(centerCode, payload.snapshotId);
        assertSnapshotFreshAgainstClasses(centerCode, snap, "send");
        const { directory, identityLinks, directoryComplete } =
          loadLiveDirectoryContext(centerCode, snap);
        assertLiveClassRowsStillHaveOpenIssues({
          centerCode,
          snapshot: snap,
          classCodes: target.classCodes,
          issueKeys: target.issueKeys,
          expectedTeacherKey: target.teacherKey,
          directory,
          directoryComplete,
          identityLinks,
        });

        const recent24hMap = adminCenterRepo.listRecentTeacherReminderTimestamps(
          centerCode,
          TEACHER_RECENT_REMINDER_WINDOW_SECONDS,
          nowIso
        );
        const unresolved = indexUnresolvedAudits(centerCode);
        const evaluated = evaluateTeacherPackageFromSnapshot({
          centerCode,
          snapshot: snap,
          teacherKey: target.teacherKey,
          mode: effectiveMode,
          directory,
          directoryComplete,
          identityLinks,
          recent24hMap,
          unresolvedByRecipientSha: unresolved.byRecipientSha,
          unresolvedByTargetKey: unresolved.byTargetKey,
          nowMs,
        });

        if (!evaluated.identity.canSendEmail || !evaluated.recipientEmail) {
          throw new AdminEmailServiceError(
            evaluated.blockedReason ||
              "Thông tin xác minh giáo viên đã thay đổi sau khi tạo xem trước.",
            {
              code: "STALE_AFTER_PREVIEW",
              statusCode: 409,
            }
          );
        }
        if (
          evaluated.recipientSha256 !== target.recipientSha256 ||
          evaluated.previewDigest !== target.itemPreviewDigest
        ) {
          throw new AdminEmailServiceError(
            "Dữ liệu hoặc địa chỉ email của giáo viên đã thay đổi sau bản xem trước — đã khóa gửi bản cũ.",
            {
              code: "STALE_AFTER_PREVIEW",
              statusCode: 409,
            }
          );
        }
        freshEvalForTeacher = evaluated;
      };

      try {
        // Resolve live verified email via perTeacherFreshnessCheck before calling unified dispatcher
        assertOutboundGuardAllowed();
        perTeacherFreshnessCheck();
        const readyEval = freshEvalForTeacher!;

        const outcome = await dispatchSingleAuditedEmail({
          kind: "TEACHER_BATCH",
          mode: effectiveMode,
          centerCode,
          snapshotId: payload.snapshotId,
          targetKey: readyEval.teacherKey,
          instructorName: readyEval.instructorName,
          batchUuid,
          previewTokenSha256: tokenSha256,
          previewDigest: target.itemPreviewDigest,
          contentSha256: readyEval.contentSha256,
          issueCount: readyEval.items.length,
          recipients: [readyEval.recipientEmail!],
          recipientSha256: readyEval.recipientSha256,
          recipientMasked: readyEval.recipientMasked,
          subject: readyEval.subject,
          text: readyEval.textBody,
          html: readyEval.htmlBody,
          duplicateMatchKinds: ["TEACHER_SINGLE", "TEACHER_BATCH"],
          confirmDuplicate: params.confirmDuplicate === true,
          smtpConfig: smtpCfg,
          nowIso,
          transportOverride: params.transportOverride,
          preSendFreshnessCheck: perTeacherFreshnessCheck,
        });

        totalAccepted += outcome.acceptedCount;
        totalRejected += outcome.rejectedCount;
        if (outcome.deliveryStatus === "SENT_SMTP" || outcome.deliveryStatus === "DRY_RUN") {
          sentCount += 1;
        } else if (outcome.deliveryStatus === "UNKNOWN") {
          unknownCount += 1;
        } else {
          failedCount += 1;
        }

        itemResults.push({
          targetKey: readyEval.teacherKey,
          instructorName: readyEval.instructorName,
          recipientMasked: readyEval.recipientMasked,
          auditUuid: outcome.auditUuid,
          deliveryStatus: outcome.deliveryStatus,
          acceptedCount: outcome.acceptedCount,
          rejectedCount: outcome.rejectedCount,
          errorCode: outcome.errorCode,
          errorMessage: outcome.errorMessage,
        });
      } catch (err) {
        const svcErr =
          err instanceof AdminEmailServiceError
            ? err
            : new AdminEmailServiceError(
                sanitizeEmailErrorMessage(
                  err,
                  [
                    smtpCfg.rawPassword,
                    smtpCfg.password,
                    smtpCfg.username,
                    smtpCfg.fromAddress,
                  ].filter(Boolean)
                ),
                { code: "BATCH_ITEM_FAILED", statusCode: 500 }
              );

        if (svcErr.code === "OUTBOUND_DISPATCH_GUARD_LOCKED") {
          // Guard locked mid-batch -> abort all remaining items immediately!
          stoppedEarly = true;
          for (let rem = idx; rem < targetItems.length; rem++) {
            const remaining = targetItems[rem];
            failedCount += 1;
            itemResults.push({
              targetKey: remaining.teacherKey,
              instructorName: remaining.instructorName,
              recipientMasked: remaining.recipientMasked,
              auditUuid: null,
              deliveryStatus: "FAILED_BEFORE_SEND",
              acceptedCount: 0,
              rejectedCount: 0,
              skipped: rem > idx,
              errorCode: "OUTBOUND_DISPATCH_GUARD_LOCKED",
              errorMessage: svcErr.message,
            });
          }
          break;
        }

        if (svcErr.code === "DUPLICATE_EMAIL_WINDOW_300S") {
          skippedCount += 1;
          itemResults.push({
            targetKey: target.teacherKey,
            instructorName: target.instructorName,
            recipientMasked: target.recipientMasked,
            auditUuid: null,
            deliveryStatus: "FAILED_BEFORE_SEND",
            acceptedCount: 0,
            rejectedCount: 0,
            skipped: true,
            errorCode: "DUPLICATE_EMAIL_WINDOW_300S",
            errorMessage: svcErr.message,
          });
        } else {
          failedCount += 1;
          itemResults.push({
            targetKey: target.teacherKey,
            instructorName: target.instructorName,
            recipientMasked: target.recipientMasked,
            auditUuid: null,
            deliveryStatus: "FAILED_BEFORE_SEND",
            acceptedCount: 0,
            rejectedCount: 0,
            errorCode: svcErr.code,
            errorMessage: svcErr.message,
          });
        }
      }
    }
  } finally {
    clearStopAdminEmailBatch(batchUuid);
  }

  let overallStatus: AdminEmailDeliveryStatus;
  if (effectiveMode === "dry_run" && failedCount === 0 && unknownCount === 0) {
    overallStatus = "DRY_RUN";
  } else if (
    sentCount === targetItems.length &&
    failedCount === 0 &&
    unknownCount === 0 &&
    skippedCount === 0 &&
    !stoppedEarly
  ) {
    overallStatus = "SENT_SMTP";
  } else if (sentCount > 0) {
    overallStatus = "PARTIAL";
  } else if (unknownCount > 0) {
    overallStatus = "UNKNOWN";
  } else {
    overallStatus = "REJECTED";
  }

  return {
    success:
      failedCount === 0 &&
      unknownCount === 0 &&
      !stoppedEarly &&
      (sentCount > 0 || (effectiveMode === "dry_run" && sentCount === targetItems.length)),
    mode: effectiveMode,
    kind: "TEACHER_BATCH",
    centerCode,
    snapshotId: payload.snapshotId,
    batchUuid,
    deliveryStatus: overallStatus,
    deliveryStatusLabel: getDeliveryStatusLabel(overallStatus),
    acceptedCount: totalAccepted,
    rejectedCount: totalRejected,
    sentCount,
    failedCount,
    skippedCount,
    unknownCount,
    stoppedEarly,
    errorCode:
      stoppedEarly
        ? "BATCH_STOPPED_BY_OPERATOR"
        : unknownCount > 0
        ? "SMTP_DELIVERY_UNKNOWN"
        : failedCount > 0
        ? "BATCH_PARTIAL_OR_FAILED"
        : null,
    errorMessage:
      stoppedEarly
        ? `Đợt gửi đã dừng giữa chừng sau khi gửi ${sentCount}/${targetItems.length} giáo viên.`
        : unknownCount > 0
        ? `Có ${unknownCount} giáo viên ở trạng thái UNKNOWN — cần đối chiếu thủ công trước khi gửi lại.`
        : failedCount > 0
        ? `Hoàn tất gửi hàng loạt: thành công ${sentCount}, bỏ qua ${skippedCount}, lỗi ${failedCount}.`
        : null,
    items: itemResults,
  };
}

// ============================================================================
// 3. MANAGER SUMMARY REPORT EMAIL PREVIEW & SEND (TRIAL vs OFFICIAL + CSV)
// ============================================================================

function resolveManagerRecipientsStrict(params: {
  mode: string;
  smtpCfg: DynamicSmtpAndEmailConfig;
  recipients?: string[];
  recipientSha256List?: string[];
  recipientIndices?: number[];
}): {
  mode: "trial" | "official";
  resolvedRecipients: string[];
  recipientSha256List: string[];
  combinedRecipientsSha256: string;
  recipientsMasked: string[];
  availableAllowlistRecipients: AdminManagerAllowlistOptionDto[];
} {
  const mode = String(params.mode || "").trim().toLowerCase();
  if (mode !== "trial" && mode !== "official") {
    throw new AdminEmailServiceError(
      "Chế độ gửi Báo cáo Quản lý không hợp lệ (chỉ hỗ trợ 'trial' hoặc 'official').",
      {
        code: "INVALID_RECIPIENT_MODE",
        statusCode: 422,
      }
    );
  }

  const allowlistEntries = params.smtpCfg.managerAllowlist.map((email, index) => ({
    index,
    email,
    sha256: sha256Hex(email),
    masked: maskEmailAddress(email),
  }));

  if (mode === "trial") {
    if (!params.smtpCfg.hasTrialRecipient || !params.smtpCfg.trialRecipient) {
      throw new AdminEmailServiceError(
        params.smtpCfg.trialRecipientIssue ||
          "Chưa cấu hình địa chỉ email thử nghiệm (ADMIN_EMAIL_TRIAL_TO) trong .env.local — không thể gửi chế độ thử nghiệm.",
        {
          code: "TRIAL_RECIPIENT_NOT_CONFIGURED",
          statusCode: 422,
        }
      );
    }

    const trialEmail = params.smtpCfg.trialRecipient.toLowerCase();
    const trialSha = sha256Hex(trialEmail);

    // If caller explicitly passed recipients/hashes/indices in trial mode, reject any non-trial target!
    if (params.recipients !== undefined) {
      if (!Array.isArray(params.recipients) || params.recipients.length === 0) {
        throw new AdminEmailServiceError("Danh sách người nhận không hợp lệ.", {
          code: "INVALID_EMAIL_RECIPIENTS",
          statusCode: 422,
        });
      }
      for (const raw of params.recipients) {
        const clean = typeof raw === "string" ? raw.trim().toLowerCase() : "";
        if (!clean || clean !== trialEmail) {
          throw new AdminEmailServiceError(
            "Chế độ thử nghiệm (trial) chỉ cho phép gửi duy nhất tới ADMIN_EMAIL_TRIAL_TO trong .env.local.",
            {
              code: "UNAUTHORIZED_EMAIL_RECIPIENT",
              statusCode: 422,
            }
          );
        }
      }
    }
    if (params.recipientSha256List !== undefined) {
      if (
        !Array.isArray(params.recipientSha256List) ||
        params.recipientSha256List.length === 0
      ) {
        throw new AdminEmailServiceError("Danh sách mã băm người nhận không hợp lệ.", {
          code: "INVALID_EMAIL_RECIPIENTS",
          statusCode: 422,
        });
      }
      for (const raw of params.recipientSha256List) {
        const clean = typeof raw === "string" ? raw.trim().toLowerCase() : "";
        if (!clean || clean !== trialSha) {
          throw new AdminEmailServiceError(
            "Chế độ thử nghiệm (trial) chỉ cho phép gửi duy nhất tới ADMIN_EMAIL_TRIAL_TO trong .env.local.",
            {
              code: "UNAUTHORIZED_EMAIL_RECIPIENT",
              statusCode: 422,
            }
          );
        }
      }
    }

    return {
      mode: "trial",
      resolvedRecipients: [trialEmail],
      recipientSha256List: [trialSha],
      combinedRecipientsSha256: sha256Hex(trialEmail),
      recipientsMasked: [maskEmailAddress(trialEmail)],
      availableAllowlistRecipients: allowlistEntries.map((e) => ({
        index: e.index,
        sha256: e.sha256,
        masked: e.masked,
        selected: false,
      })),
    };
  }

  // Official mode: MUST have non-empty ADMIN_EMAIL_MANAGER_ALLOWLIST AND explicit allowlisted selection!
  if (allowlistEntries.length === 0) {
    throw new AdminEmailServiceError(
      "Danh sách email Quản lý được phép (ADMIN_EMAIL_MANAGER_ALLOWLIST) đang trống trong .env.local — chặn gửi chế độ chính thức (fail-closed).",
      {
        code: "MANAGER_ALLOWLIST_EMPTY",
        statusCode: 422,
      }
    );
  }

  const byEmail = new Map(allowlistEntries.map((e) => [e.email, e]));
  const bySha = new Map(allowlistEntries.map((e) => [e.sha256, e]));
  const byIndex = new Map(allowlistEntries.map((e) => [e.index, e]));

  const hasRecipients = params.recipients !== undefined;
  const hasHashes = params.recipientSha256List !== undefined;
  const hasIndices = params.recipientIndices !== undefined;

  if (!hasRecipients && !hasHashes && !hasIndices) {
    throw new AdminEmailServiceError(
      "Chế độ Chính thức yêu cầu chọn tường minh ít nhất 1 người nhận nằm trong ADMIN_EMAIL_MANAGER_ALLOWLIST.",
      {
        code: "OFFICIAL_RECIPIENTS_REQUIRED",
        statusCode: 422,
      }
    );
  }

  const resolvedSets: Set<string>[] = [];

  if (hasRecipients) {
    if (!Array.isArray(params.recipients) || params.recipients.length === 0) {
      throw new AdminEmailServiceError(
        "Danh sách email người nhận chính thức không được để trống.",
        {
          code: "OFFICIAL_RECIPIENTS_REQUIRED",
          statusCode: 422,
        }
      );
    }
    const set = new Set<string>();
    for (const raw of params.recipients) {
      if (typeof raw !== "string") {
        throw new AdminEmailServiceError("Địa chỉ email người nhận không hợp lệ.", {
          code: "UNAUTHORIZED_EMAIL_RECIPIENT",
          statusCode: 422,
        });
      }
      const clean = raw.trim().toLowerCase();
      const matched = byEmail.get(clean);
      if (!matched) {
        throw new AdminEmailServiceError(
          "Phát hiện địa chỉ email không nằm trong ADMIN_EMAIL_MANAGER_ALLOWLIST (.env.local) — từ chối gửi.",
          {
            code: "UNAUTHORIZED_EMAIL_RECIPIENT",
            statusCode: 422,
          }
        );
      }
      set.add(matched.email);
    }
    resolvedSets.push(set);
  }

  if (hasHashes) {
    if (
      !Array.isArray(params.recipientSha256List) ||
      params.recipientSha256List.length === 0
    ) {
      throw new AdminEmailServiceError(
        "Danh sách người nhận chính thức không được để trống.",
        {
          code: "OFFICIAL_RECIPIENTS_REQUIRED",
          statusCode: 422,
        }
      );
    }
    const set = new Set<string>();
    for (const raw of params.recipientSha256List) {
      if (typeof raw !== "string") {
        throw new AdminEmailServiceError("Mã băm người nhận không hợp lệ.", {
          code: "UNAUTHORIZED_EMAIL_RECIPIENT",
          statusCode: 422,
        });
      }
      const clean = raw.trim().toLowerCase();
      const matched = bySha.get(clean);
      if (!matched) {
        throw new AdminEmailServiceError(
          "Phát hiện người nhận không nằm trong ADMIN_EMAIL_MANAGER_ALLOWLIST (.env.local) — từ chối gửi.",
          {
            code: "UNAUTHORIZED_EMAIL_RECIPIENT",
            statusCode: 422,
          }
        );
      }
      set.add(matched.email);
    }
    resolvedSets.push(set);
  }

  if (hasIndices) {
    if (
      !Array.isArray(params.recipientIndices) ||
      params.recipientIndices.length === 0
    ) {
      throw new AdminEmailServiceError(
        "Vui lòng chọn ít nhất 1 Quản lý trong danh sách được phép.",
        {
          code: "OFFICIAL_RECIPIENTS_REQUIRED",
          statusCode: 422,
        }
      );
    }
    const set = new Set<string>();
    for (const rawIdx of params.recipientIndices) {
      if (typeof rawIdx !== "number" || !Number.isInteger(rawIdx)) {
        throw new AdminEmailServiceError("Chỉ số người nhận Quản lý không hợp lệ.", {
          code: "UNAUTHORIZED_EMAIL_RECIPIENT",
          statusCode: 422,
        });
      }
      const matched = byIndex.get(rawIdx);
      if (!matched) {
        throw new AdminEmailServiceError(
          "Chỉ số người nhận nằm ngoài danh sách ADMIN_EMAIL_MANAGER_ALLOWLIST (.env.local).",
          {
            code: "UNAUTHORIZED_EMAIL_RECIPIENT",
            statusCode: 422,
          }
        );
      }
      set.add(matched.email);
    }
    resolvedSets.push(set);
  }

  const canonicalEmails = Array.from(resolvedSets[0]).sort();
  for (let i = 1; i < resolvedSets.length; i++) {
    const other = Array.from(resolvedSets[i]).sort();
    if (
      other.length !== canonicalEmails.length ||
      other.some((e, idx) => e !== canonicalEmails[idx])
    ) {
      throw new AdminEmailServiceError(
        "Danh sách người nhận Quản lý không nhất quán giữa các tham số.",
        {
          code: "INVALID_EMAIL_RECIPIENTS",
          statusCode: 422,
        }
      );
    }
  }

  const selectedSet = new Set(canonicalEmails);
  const recipientSha256List = canonicalEmails.map((email) => sha256Hex(email));
  const combinedRecipientsSha256 = sha256Hex(canonicalEmails.join(","));

  return {
    mode: "official",
    resolvedRecipients: canonicalEmails,
    recipientSha256List,
    combinedRecipientsSha256,
    recipientsMasked: canonicalEmails.map((email) => maskEmailAddress(email)),
    availableAllowlistRecipients: allowlistEntries.map((e) => ({
      index: e.index,
      sha256: e.sha256,
      masked: e.masked,
      selected: selectedSet.has(e.email),
    })),
  };
}

function applySnapshotViewMakeupFilter(
  snapshot: AdminImmutableSnapshotDto,
  viewIncludeMakeup: boolean
): AdminImmutableSnapshotDto {
  if (viewIncludeMakeup) return snapshot;
  const makeupClassKeys = new Set<string>();
  for (const cls of snapshot.classes || []) {
    if (!cls.isMakeupClass) continue;
    if (cls.lmsClassId) makeupClassKeys.add(String(cls.lmsClassId).trim());
    if (cls.classCode) makeupClassKeys.add(String(cls.classCode).trim().toUpperCase());
  }
  const filteredClasses = (snapshot.classes || []).filter((c) => !c.isMakeupClass);
  const filteredItems = (snapshot.items || []).filter((item) => {
    if (item.isMakeupClass) return false;
    const idKey = String(item.lmsClassId || "").trim();
    const codeKey = String(item.classCode || "").trim().toUpperCase();
    if (idKey && makeupClassKeys.has(idKey)) return false;
    if (codeKey && makeupClassKeys.has(codeKey)) return false;
    return true;
  });
  return {
    ...snapshot,
    classes: filteredClasses,
    items: filteredItems,
  };
}

function buildManagerEmailContentAndCsv(params: {
  centerCode: string;
  snapshot: AdminImmutableSnapshotDto;
  mode: "trial" | "official";
  viewIncludeMakeup: boolean;
  onlyIssues: boolean;
}): {
  subject: string;
  textBody: string;
  htmlBody: string;
  csvFilename: string;
  csvBytes: Buffer;
  csvRowCount: number;
  csvSha256: string;
  totalOpenIssues: number;
  affectedClassesCount: number;
  affectedTeachersCount: number;
  issueKeys: string[];
  classCodes: string[];
} {
  const effectiveSnap = applySnapshotViewMakeupFilter(
    params.snapshot,
    params.viewIncludeMakeup
  );

  // Build strict 4-column UTF-8 BOM OWASP-safe CSV directly from immutable snapshot (0 student PII!)
  const csvResult = buildAdminSnapshotCsv(effectiveSnap);
  const csvFilename =
    params.mode === "trial"
      ? csvResult.filename.replace(/\.csv$/i, "-THU_NGHIEM.csv")
      : csvResult.filename;
  const csvBytes = Buffer.from(csvResult.contentUtf8Bom, "utf8");
  const csvSha256 = sha256Hex(csvBytes);

  // Aggregate teacher rows strictly from snapshot classes & snapshot items (0 student PII!)
  interface TeacherSummaryRow {
    teacherKey: string;
    teacherName: string;
    classCodes: Set<string>;
    issueClassCodes: Set<string>;
    attSummaryCount: number;
    lmsCommentAndNxCount: number;
    zaloOverdueCount: number;
    btvnCount: number;
    cpCount: number;
    spckMakeupCount: number;
    totalIssues: number;
    urgent: boolean;
    items: AdminSnapshotIssueItem[];
  }

  const teacherMap = new Map<string, TeacherSummaryRow>();
  const ensureTeacher = (key: string, name: string): TeacherSummaryRow => {
    const cleanKey = key || "unassigned";
    let existing = teacherMap.get(cleanKey);
    if (!existing) {
      existing = {
        teacherKey: cleanKey,
        teacherName: cleanSingleLine(name, "Chưa phân công GV"),
        classCodes: new Set<string>(),
        issueClassCodes: new Set<string>(),
        attSummaryCount: 0,
        lmsCommentAndNxCount: 0,
        zaloOverdueCount: 0,
        btvnCount: 0,
        cpCount: 0,
        spckMakeupCount: 0,
        totalIssues: 0,
        urgent: false,
        items: [],
      };
      teacherMap.set(cleanKey, existing);
    }
    return existing;
  };

  for (const cls of effectiveSnap.classes || []) {
    const row = ensureTeacher(cls.mainTeacherKey, cls.mainTeacherName);
    row.classCodes.add(String(cls.classCode || "").trim().toUpperCase());
  }

  const issueClassesMap = new Map<
    string,
    {
      classCode: string;
      lmsClassId: string;
      blockType: string;
      sessionNumber: number;
      teacherName: string;
      items: AdminSnapshotIssueItem[];
    }
  >();

  for (const item of effectiveSnap.items || []) {
    const tRow = ensureTeacher(
      item.responsibleTeacherKey,
      item.responsibleTeacherName
    );
    const code = cleanSingleLine(item.classCode).toUpperCase();
    tRow.classCodes.add(code);
    tRow.issueClassCodes.add(code);
    tRow.totalIssues += 1;
    tRow.items.push(item);

    if (item.channel === "ATTENDANCE" || item.channel === "SUMMARY") {
      tRow.attSummaryCount += 1;
      tRow.urgent = true;
    } else if (item.channel === "LMS_COMMENT" || item.channel === "NX_LMS") {
      tRow.lmsCommentAndNxCount += 1;
      tRow.urgent = true;
    } else if (item.channel === "NX_ZALO_TEACHING") {
      tRow.zaloOverdueCount += 1;
      tRow.urgent = true;
    } else if (item.channel === "BTVN_UNGRADED" || item.channel === "BTVN_SYNC") {
      tRow.btvnCount += Math.max(1, item.count);
    } else if (item.channel === "CHECKPOINT") {
      tRow.cpCount += Math.max(1, item.count);
    } else {
      tRow.spckMakeupCount += Math.max(1, item.count);
    }

    let cEntry = issueClassesMap.get(code);
    if (!cEntry) {
      const snapCls = (effectiveSnap.classes || []).find(
        (c) => String(c.classCode || "").trim().toUpperCase() === code
      );
      cEntry = {
        classCode: code,
        lmsClassId: String(item.lmsClassId || snapCls?.lmsClassId || "").trim(),
        blockType: item.blockType || snapCls?.blockType || "CODING",
        sessionNumber: snapCls?.currentSessionNumber || item.sessionNumber || 0,
        teacherName: snapCls?.mainTeacherName || item.responsibleTeacherName,
        items: [],
      };
      issueClassesMap.set(code, cEntry);
    }
    cEntry.items.push(item);
  }

  const allTeachers = Array.from(teacherMap.values());
  const affectedTeachers = allTeachers.filter((t) => t.totalIssues > 0);
  const cleanTeachers = allTeachers.filter((t) => t.totalIssues === 0);
  const displayTeachers = (params.onlyIssues ? affectedTeachers : allTeachers).sort(
    (a, b) => {
      if (a.urgent !== b.urgent) return a.urgent ? -1 : 1;
      if (b.totalIssues !== a.totalIssues) return b.totalIssues - a.totalIssues;
      return a.teacherName.localeCompare(b.teacherName, "vi");
    }
  );
  const orderedIssueClasses = Array.from(issueClassesMap.values()).sort((a, b) =>
    a.classCode.localeCompare(b.classCode)
  );

  const totalOpenIssues = (effectiveSnap.items || []).length;
  const affectedClassesCount = orderedIssueClasses.length;
  const affectedTeachersCount = affectedTeachers.length;
  const totalTeachersCount = allTeachers.length;
  const totalClassesCount = (effectiveSnap.classes || []).length;

  const prefix = params.mode === "trial" ? "[THỬ NGHIỆM] " : "";
  const subject = cleanSingleLine(
    `${prefix}[MindX ${params.centerCode}] Báo cáo công việc Giáo viên (${affectedTeachersCount}/${totalTeachersCount} GV có tồn · ${affectedClassesCount} lớp · ${totalOpenIssues} hạng mục)`,
    `${prefix}[MindX ${params.centerCode}] Báo cáo công việc Giáo viên`
  );

  // Plain-text body (strictly 0 student PII!)
  const textLines: string[] = [
    "Kính gửi Quản lý,",
    "",
    `Hệ thống MindX Automation (${params.centerCode}) gửi tổng hợp tình hình công việc Giáo viên LMS & Teaching (mốc bản chụp: ${effectiveSnap.createdAt}):`,
    `- Quy mô đang theo dõi: ${totalTeachersCount} GV · ${totalClassesCount} lớp`,
    `- Giáo viên còn tồn việc: ${affectedTeachersCount}/${totalTeachersCount} GV (${affectedClassesCount} lớp · ${totalOpenIssues} hạng mục)`,
    "",
  ];
  if (displayTeachers.length === 0) {
    textLines.push(
      "✅ 100% giáo viên đã hoàn thành đầy đủ công việc LMS & Teaching tại mốc bản chụp này."
    );
  } else {
    displayTeachers.forEach((t, idx) => {
      textLines.push(
        `${idx + 1}. ${t.teacherName} (${t.classCodes.size} lớp) | ĐD/TK:${t.attSummaryCount} · NX LMS:${t.lmsCommentAndNxCount} · NX Zalo (Teaching):${t.zaloOverdueCount} · BTVN:${t.btvnCount} · CP:${t.cpCount} · SPCK/Bù:${t.spckMakeupCount}`
      );
      for (const item of t.items.slice(0, 5)) {
        textLines.push(
          `   • ${item.classCode} (B${item.sessionNumber || "?"}): ${formatEmailIssueSummaryText(item)}`
        );
      }
      if (t.items.length > 5) {
        textLines.push(`   • + ${t.items.length - 5} hạng mục khác (xem file CSV đính kèm)`);
      }
    });
  }
  textLines.push(
    "",
    `- File CSV đính kèm: ${csvFilename} (${csvResult.rowCount} dòng · 0 tên học viên)`,
    `- MindX LMS: ${getLmsOrigin()}/class`,
    `- Teaching BCNB: ${DEFAULT_TEACHING_ORIGIN}/check_nhanxet.php`,
    "",
    "Trân trọng,",
    "MindX Automation"
  );

  // HTML body (strictly escaped & 0 student PII!)
  const modeBadgeHtml =
    params.mode === "trial"
      ? `<span style="display:inline-block;margin-left:6px;padding:2px 7px;border-radius:4px;background:#fef3c7;color:#92400e;border:1px solid #fcd34d;font-size:11px;font-weight:700;">THỬ NGHIỆM</span>`
      : "";

  const metricPill = (n: number, tone: "rose" | "amber" | "indigo") => {
    if (n <= 0) return '<span style="color:#15803d;font-weight:700;">✓</span>';
    const colors =
      tone === "amber"
        ? ["#fef3c7", "#b45309", "#fcd34d"]
        : tone === "indigo"
        ? ["#e0e7ff", "#3730a3", "#a5b4fc"]
        : ["#fee2e2", "#b91c1c", "#fca5a5"];
    return `<span style="display:inline-block;min-width:22px;padding:2px 7px;border-radius:999px;background:${colors[0]};color:${colors[1]};border:1px solid ${colors[2]};font-size:12px;font-weight:700;">${n}</span>`;
  };

  let teacherTableHtml = "";
  if (displayTeachers.length === 0) {
    teacherTableHtml =
      `<div style="margin:12px 0;padding:14px 16px;border-radius:6px;background:#ecfdf5;border:1px solid #6ee7b7;border-left:4px solid #059669;color:#065f46;font-weight:700;font-size:14px;">` +
      `✅ 100% giáo viên đã hoàn thành đầy đủ công việc LMS &amp; Teaching tại mốc bản chụp này.</div>`;
  } else {
    const rowsHtml = displayTeachers
      .map((t, idx) => {
        const bg = t.urgent ? "#fff5f5" : idx % 2 === 0 ? "#ffffff" : "#f8fafc";
        const accent = t.urgent ? "border-left:3px solid #dc2626;" : "";
        const detailList =
          t.items.length > 0
            ? `<ul style="margin:0;padding-left:16px;">${t.items
                .slice(0, 6)
                .map(
                  (it) =>
                    `<li style="margin:0 0 3px;"><strong>${escapeHtml(
                      it.classCode
                    )} (B${it.sessionNumber || "?"})</strong>: <span style="color:#b91c1c;">${escapeHtml(
                      formatEmailIssueSummaryText(it)
                    )}</span></li>`
                )
                .join("")}${
                t.items.length > 6
                  ? `<li style="color:#64748b;font-style:italic;">+ ${
                      t.items.length - 6
                    } hạng mục khác (xem CSV)</li>`
                  : ""
              }</ul>`
            : '<span style="color:#15803d;font-weight:700;">✓ Đã hoàn thành đủ</span>';
        return (
          `<tr>` +
          `<td style="border:1px solid #cbd5e1;padding:7px 8px;text-align:center;font-weight:700;background:${bg};${accent}">${idx + 1}</td>` +
          `<td style="border:1px solid #cbd5e1;padding:7px 10px;font-weight:700;background:${bg};">${escapeHtml(
            t.teacherName
          )}</td>` +
          `<td style="border:1px solid #cbd5e1;padding:7px 6px;text-align:center;font-weight:700;background:${bg};">${t.classCodes.size}</td>` +
          `<td style="border:1px solid #cbd5e1;padding:7px 6px;text-align:center;background:${bg};">${metricPill(
            t.attSummaryCount,
            "rose"
          )}</td>` +
          `<td style="border:1px solid #cbd5e1;padding:7px 6px;text-align:center;background:${bg};">${metricPill(
            t.lmsCommentAndNxCount,
            "rose"
          )}</td>` +
          `<td style="border:1px solid #cbd5e1;padding:7px 6px;text-align:center;background:${bg};">${metricPill(
            t.zaloOverdueCount,
            "rose"
          )}</td>` +
          `<td style="border:1px solid #cbd5e1;padding:7px 6px;text-align:center;background:${bg};">${metricPill(
            t.btvnCount,
            "amber"
          )}</td>` +
          `<td style="border:1px solid #cbd5e1;padding:7px 6px;text-align:center;background:${bg};">${metricPill(
            t.cpCount,
            "rose"
          )}</td>` +
          `<td style="border:1px solid #cbd5e1;padding:7px 6px;text-align:center;background:${bg};">${metricPill(
            t.spckMakeupCount,
            "indigo"
          )}</td>` +
          `<td style="border:1px solid #cbd5e1;padding:7px 10px;font-size:12px;line-height:1.45;background:${bg};">${detailList}</td>` +
          `</tr>`
        );
      })
      .join("\n");

    teacherTableHtml =
      `<table style="border-collapse:collapse;width:100%;max-width:1120px;margin-top:12px;font-size:13px;">` +
      `<thead><tr style="background:#0f172a;color:#ffffff;">` +
      `<th style="border:1px solid #0f172a;padding:8px;text-align:center;">STT</th>` +
      `<th style="border:1px solid #0f172a;padding:8px;text-align:left;">Giáo viên</th>` +
      `<th style="border:1px solid #0f172a;padding:8px;text-align:center;">Lớp</th>` +
      `<th style="border:1px solid #0f172a;padding:8px;text-align:center;">ĐD/TK</th>` +
      `<th style="border:1px solid #0f172a;padding:8px;text-align:center;">NX LMS</th>` +
      `<th style="border:1px solid #0f172a;padding:8px;text-align:center;">NX Zalo (Teaching)</th>` +
      `<th style="border:1px solid #0f172a;padding:8px;text-align:center;">BTVN</th>` +
      `<th style="border:1px solid #0f172a;padding:8px;text-align:center;">CP</th>` +
      `<th style="border:1px solid #0f172a;padding:8px;text-align:center;">SPCK/Bù</th>` +
      `<th style="border:1px solid #0f172a;padding:8px;text-align:left;">Chi tiết tồn đọng (0 PII)</th>` +
      `</tr></thead><tbody>${rowsHtml}</tbody></table>`;
  }

  const cleanCalloutHtml =
    params.onlyIssues && cleanTeachers.length > 0
      ? `<div style="margin-top:14px;padding:10px 14px;max-width:1120px;border-radius:6px;background:#ecfdf5;border:1px solid #86efac;border-left:4px solid #16a34a;font-size:12.5px;color:#14532d;">` +
        `<strong>✅ ${cleanTeachers.length} giáo viên đã hoàn thành đầy đủ:</strong> ${cleanTeachers
          .map((t) => escapeHtml(t.teacherName))
          .join(", ")}</div>`
      : "";

  const htmlBody =
    `<!DOCTYPE html><html><body style="margin:0;padding:16px;background:#ffffff;font-family:Inter,Segoe UI,Arial,sans-serif;color:#0f172a;line-height:1.5;font-size:14px;">` +
    `<div style="max-width:1140px;margin:0 auto;">` +
    `<p style="margin:0 0 8px;">Kính gửi Quản lý,</p>` +
    `<p style="margin:0 0 10px;">Hệ thống <strong>MindX Automation (${escapeHtml(
      params.centerCode
    )}) — Báo cáo Giáo viên</strong> gửi tổng hợp tình hình công việc LMS &amp; Teaching (bản chụp: <strong>${escapeHtml(
      effectiveSnap.createdAt
    )}</strong>)${modeBadgeHtml}:</p>` +
    `<div style="background:#f8fafc;border:1px solid #cbd5e1;border-left:4px solid #0f172a;border-radius:6px;padding:12px 16px;margin:0 0 12px;">` +
    `<ul style="margin:0;padding-left:18px;">` +
    `<li>Quy mô theo dõi: <strong>${totalTeachersCount} giáo viên</strong> · <strong>${totalClassesCount} lớp</strong></li>` +
    `<li>Còn tồn đọng: <strong style="color:#dc2626;">${affectedTeachersCount}/${totalTeachersCount} GV</strong> (${affectedClassesCount} lớp · ${totalOpenIssues} hạng mục)</li>` +
    `</ul></div>` +
    `${teacherTableHtml}` +
    `${cleanCalloutHtml}` +
    `<p style="margin-top:16px;font-size:12px;color:#475569;">Đính kèm tệp CSV chuẩn UTF-8 BOM (<strong>${escapeHtml(
      csvFilename
    )}</strong>, ${csvResult.rowCount} dòng, 0 tên học viên).<br>Trân trọng,<br>MindX Automation</p>` +
    `</div></body></html>`;

  const issueKeys = (effectiveSnap.items || []).map((i) => i.issueKey);
  const classCodes = Array.from(
    new Set(
      (effectiveSnap.items || [])
        .map((i) => String(i.classCode || "").trim().toUpperCase())
        .filter(Boolean)
    )
  ).sort();

  return {
    subject,
    textBody: textLines.join("\n"),
    htmlBody,
    csvFilename,
    csvBytes,
    csvRowCount: csvResult.rowCount,
    csvSha256,
    totalOpenIssues,
    affectedClassesCount,
    affectedTeachersCount,
    issueKeys,
    classCodes,
  };
}

function findUnresolvedManagerAudit(
  centerCode: string,
  combinedRecipientsSha256: string,
  recipientSha256List: string[]
): AdminEmailAuditLogRecord | null {
  const unresolved = adminCenterRepo.listUnresolvedEmailAudits(centerCode);
  const hashPrefixes = recipientSha256List.map((h) => h.slice(0, 12));
  for (const row of unresolved) {
    if (row.recipientSha256 === combinedRecipientsSha256) return row;
    if (recipientSha256List.includes(row.recipientSha256)) return row;
    if (
      row.kind === "MANAGER_REPORT" &&
      hashPrefixes.some((p) => row.targetKey.includes(p))
    ) {
      return row;
    }
  }
  return null;
}

export function buildManagerReportEmailPreview(
  params: BuildManagerReportEmailPreviewParams
): AdminManagerEmailPreviewExtendedDto {
  const centerCode = resolveCenterCodeOrThrow(params.centerCode);
  const { nowMs, nowIso } = resolveNowTimestamp(params.nowIso);

  // Fail-closed outbound_dispatch_guard check
  assertOutboundGuardAllowed();

  const smtpCfg = getDynamicSmtpAndEmailConfig();
  const recipientResolution = resolveManagerRecipientsStrict({
    mode: params.mode,
    smtpCfg,
    recipients: params.recipients,
    recipientSha256List: params.recipientSha256List,
    recipientIndices: params.recipientIndices,
  });

  const snapshot = loadLockedSnapshotOrThrow(centerCode, params.snapshotId);
  assertSnapshotFreshAgainstClasses(centerCode, snapshot, "preview");

  const viewIncludeMakeup = params.viewIncludeMakeup !== false;
  const onlyIssues = params.onlyIssues !== false;

  const built = buildManagerEmailContentAndCsv({
    centerCode,
    snapshot,
    mode: recipientResolution.mode,
    viewIncludeMakeup,
    onlyIssues,
  });

  const previewDigest = sha256Hex(
    [
      snapshot.snapshotId,
      "MANAGER_REPORT",
      recipientResolution.mode,
      recipientResolution.combinedRecipientsSha256,
      built.subject,
      built.textBody,
      built.htmlBody,
      built.csvSha256,
    ].join("|")
  );
  const contentSha256 = sha256Hex(
    `${built.subject}\n${built.textBody}\n${built.htmlBody}\n${built.csvSha256}`
  );

  const unresolvedAudit = findUnresolvedManagerAudit(
    centerCode,
    recipientResolution.combinedRecipientsSha256,
    recipientResolution.recipientSha256List
  );
  const hasUnresolvedAudit = Boolean(unresolvedAudit);
  const unresolvedAuditUuid = unresolvedAudit?.auditUuid ?? null;

  const expiresAt = new Date(nowMs + EMAIL_PREVIEW_TOKEN_TTL_MS).toISOString();
  let previewToken = "";
  let canSend = false;
  let blockedCode: string | null = null;
  let blockedReason: string | null = null;
  let manualGmailComposeUrl: string | null = null;

  if (hasUnresolvedAudit) {
    canSend = false;
    blockedCode = "UNRESOLVED_EMAIL_PENDING_RECONCILE";
    blockedReason = `Đang có bản ghi gửi Báo cáo Quản lý chưa đối chiếu (${unresolvedAudit?.deliveryStatus}, mã ${unresolvedAuditUuid}) — khóa gửi mới và khóa mở Gmail thủ công cho đến khi đối chiếu xong.`;
  } else if (smtpCfg.isConfigured) {
    canSend = true;
    previewToken = crypto.randomBytes(32).toString("hex");
    const tokenPayload: PersistedManagerPreviewTokenPayload = {
      version: 1,
      kind: "MANAGER_REPORT",
      centerCode,
      snapshotId: snapshot.snapshotId,
      mode: recipientResolution.mode,
      viewIncludeMakeup,
      onlyIssues,
      recipientSha256List: recipientResolution.recipientSha256List,
      combinedRecipientsSha256: recipientResolution.combinedRecipientsSha256,
      recipientsMasked: recipientResolution.recipientsMasked,
      issueKeys: built.issueKeys,
      classCodes: built.classCodes,
      csvFilename: built.csvFilename,
      csvSha256: built.csvSha256,
      csvRowCount: built.csvRowCount,
      contentSha256,
      subject: built.subject,
      previewDigest,
    };
    adminCenterRepo.createEmailPreviewToken({
      tokenSha256: sha256Hex(previewToken),
      kind: "MANAGER_REPORT",
      centerCode,
      snapshotId: snapshot.snapshotId,
      mode: recipientResolution.mode,
      previewDigest,
      payloadJson: JSON.stringify(tokenPayload),
      expiresAt,
      nowIso,
    });
  } else {
    canSend = false;
    blockedCode = "SMTP_NOT_CONFIGURED";
    blockedReason =
      "Chưa cấu hình SMTP trong .env.local — chỉ có thể mở khung soạn Gmail thủ công (LƯU Ý: tệp CSV không tự đính kèm khi mở Gmail thủ công, vui lòng tải CSV riêng).";
    manualGmailComposeUrl = buildManualGmailComposeUrl(
      recipientResolution.resolvedRecipients,
      built.subject,
      `${built.textBody}\n\n[LƯU Ý] Tệp CSV (${built.csvFilename}) không tự đính kèm khi mở Gmail thủ công — vui lòng tải CSV từ bảng điều khiển để đính kèm.`,
      "\n... (Tệp CSV không tự đính kèm trong Gmail thủ công)"
    );
  }

  return {
    previewToken,
    previewDigest,
    expiresAt,
    centerCode,
    snapshotId: snapshot.snapshotId,
    mode: recipientResolution.mode,
    recipientsMasked: recipientResolution.recipientsMasked,
    recipientCount: recipientResolution.resolvedRecipients.length,
    recipientSha256List: recipientResolution.recipientSha256List,
    subject: built.subject,
    textBody: built.textBody,
    htmlBody: built.htmlBody,
    csvFilename: built.csvFilename,
    csvRowCount: built.csvRowCount,
    csvSha256: built.csvSha256,
    totalOpenIssues: built.totalOpenIssues,
    affectedClassesCount: built.affectedClassesCount,
    affectedTeachersCount: built.affectedTeachersCount,
    canSend,
    blockedReason,
    blockedCode,
    hasUnresolvedAudit,
    unresolvedAuditUuid,
    manualGmailComposeUrl,
    csvNotAttachedInManualCompose: true,
    availableAllowlistRecipients: recipientResolution.availableAllowlistRecipients,
    smtpConfigured: smtpCfg.isConfigured,
    outboundDispatchGuardLocked: false,
    outboundDispatchGuardReason: null,
  };
}

export async function sendManagerReportEmail(
  params: SendManagerReportEmailParams
): Promise<AdminEmailSendResultExtendedDto> {
  if (params.confirmSend !== true) {
    throw new AdminEmailServiceError(
      "Cần xác nhận xem trước (confirmSend=true) trước khi gửi Báo cáo Quản lý.",
      {
        code: "EMAIL_CONFIRMATION_REQUIRED",
        statusCode: 400,
      }
    );
  }

  const centerCode = resolveCenterCodeOrThrow(params.centerCode);
  const { nowMs, nowIso } = resolveNowTimestamp(params.nowIso);

  // 1. Fail-closed outbound_dispatch_guard check
  assertOutboundGuardAllowed();

  // 2. Validate recipients against live `.env.local` FIRST (fail-closed 422 on empty allowlist / unauthorized!)
  const smtpCfg = getDynamicSmtpAndEmailConfig();
  const recipientResolution = resolveManagerRecipientsStrict({
    mode: params.mode,
    smtpCfg,
    recipients: params.recipients,
    recipientSha256List: params.recipientSha256List,
    recipientIndices: params.recipientIndices,
  });

  if (!params.transportOverride && !smtpCfg.isConfigured) {
    throw new AdminEmailServiceError(
      "Chưa cấu hình SMTP hợp lệ trong .env.local — không thể gửi Báo cáo Quản lý.",
      {
        code: "SMTP_NOT_CONFIGURED",
        statusCode: 422,
      }
    );
  }

  // 3. Validate preview token & digest BEFORE consuming
  const { tokenSha256, record: tokenRecord } = validatePreviewTokenBeforeConsume({
    rawPreviewToken: params.previewToken,
    expectedPreviewDigest: params.expectedPreviewDigest,
    expectedKind: "MANAGER_REPORT",
    expectedCenterCode: centerCode,
    nowMs,
  });

  const payload = safeJsonParse<PersistedManagerPreviewTokenPayload | null>(
    tokenRecord.payloadJson,
    null
  );
  if (!payload || payload.kind !== "MANAGER_REPORT") {
    throw new AdminEmailServiceError(
      "Dữ liệu bản xem trước Báo cáo Quản lý bị hỏng — vui lòng xem trước lại.",
      {
        code: "PREVIEW_TOKEN_INVALID",
        statusCode: 409,
      }
    );
  }

  if (
    payload.mode !== recipientResolution.mode ||
    payload.combinedRecipientsSha256 !== recipientResolution.combinedRecipientsSha256 ||
    (params.viewIncludeMakeup !== undefined &&
      Boolean(params.viewIncludeMakeup) !== payload.viewIncludeMakeup) ||
    (params.onlyIssues !== undefined &&
      Boolean(params.onlyIssues) !== payload.onlyIssues)
  ) {
    throw new AdminEmailServiceError(
      "Chế độ gửi, bộ lọc hoặc danh sách người nhận Quản lý không khớp bản xem trước đã duyệt — vui lòng xem trước lại.",
      {
        code: "PREVIEW_DIGEST_MISMATCH",
        statusCode: 409,
      }
    );
  }

  // 4. Pre-send freshness & live allowlist/snapshot re-check
  let liveBuilt: ReturnType<typeof buildManagerEmailContentAndCsv> | null = null;
  let liveRecipients: string[] = recipientResolution.resolvedRecipients;

  const runPreSendFreshnessCheck = () => {
    const liveSmtpCfg = getDynamicSmtpAndEmailConfig();
    const liveRecip = resolveManagerRecipientsStrict({
      mode: payload.mode,
      smtpCfg: liveSmtpCfg,
      recipientSha256List: payload.mode === "official" ? payload.recipientSha256List : undefined,
    });
    if (liveRecip.combinedRecipientsSha256 !== payload.combinedRecipientsSha256) {
      throw new AdminEmailServiceError(
        "Cấu hình danh sách người nhận Quản lý trong .env.local đã thay đổi sau khi xem trước — vui lòng xem trước lại.",
        {
          code: "STALE_AFTER_PREVIEW",
          statusCode: 409,
        }
      );
    }

    const snapshot = loadLockedSnapshotOrThrow(centerCode, payload.snapshotId);
    assertSnapshotFreshAgainstClasses(centerCode, snapshot, "send");

    const { directory, identityLinks, directoryComplete } = loadLiveDirectoryContext(
      centerCode,
      snapshot
    );
    assertLiveClassRowsStillHaveOpenIssues({
      centerCode,
      snapshot,
      classCodes: payload.classCodes,
      issueKeys: payload.issueKeys,
      directory,
      directoryComplete,
      identityLinks,
    });

    const rebuilt = buildManagerEmailContentAndCsv({
      centerCode,
      snapshot,
      mode: payload.mode,
      viewIncludeMakeup: payload.viewIncludeMakeup,
      onlyIssues: payload.onlyIssues,
    });
    const liveDigest = sha256Hex(
      [
        snapshot.snapshotId,
        "MANAGER_REPORT",
        payload.mode,
        liveRecip.combinedRecipientsSha256,
        rebuilt.subject,
        rebuilt.textBody,
        rebuilt.htmlBody,
        rebuilt.csvSha256,
      ].join("|")
    );
    if (liveDigest !== payload.previewDigest || rebuilt.csvSha256 !== payload.csvSha256) {
      throw new AdminEmailServiceError(
        "Nội dung báo cáo hoặc tệp CSV đã thay đổi sau khi tạo xem trước — vui lòng tạo xem trước mới.",
        {
          code: "STALE_AFTER_PREVIEW",
          statusCode: 409,
        }
      );
    }

    liveBuilt = rebuilt;
    liveRecipients = liveRecip.resolvedRecipients;
  };

  runPreSendFreshnessCheck();
  const checkedBuilt = liveBuilt!;

  // 5. Check unresolved manager audit & 300s duplicate window before burning token
  const unresolvedAudit = findUnresolvedManagerAudit(
    centerCode,
    payload.combinedRecipientsSha256,
    payload.recipientSha256List
  );
  if (unresolvedAudit) {
    throw new AdminEmailServiceError(
      `Đang có bản ghi gửi Báo cáo Quản lý chưa đối chiếu (${unresolvedAudit.deliveryStatus}, mã ${unresolvedAudit.auditUuid}) — khóa gửi mới cho đến khi đối chiếu xong.`,
      {
        code: "UNRESOLVED_EMAIL_PENDING_RECONCILE",
        statusCode: 409,
        extra: { existingAuditUuid: unresolvedAudit.auditUuid },
      }
    );
  }

  if (!params.confirmDuplicate) {
    const dup = findRecentDuplicateWithinWindow({
      centerCode,
      recipientSha256: payload.combinedRecipientsSha256,
      matchKinds: ["MANAGER_REPORT"],
      nowMs,
    });
    if (dup) {
      throw new AdminEmailServiceError(
        `Báo cáo Quản lý vừa được gửi tới nhóm người nhận này cách đây ${dup.secondsAgo} giây (trong cửa sổ chống gửi trùng ${EMAIL_DUPLICATE_WINDOW_SECONDS} giây). Tích xác nhận gửi lại nếu bạn vẫn muốn gửi tiếp.`,
        {
          code: "DUPLICATE_EMAIL_WINDOW_300S",
          statusCode: 409,
          extra: {
            existingAuditUuid: dup.existingAuditUuid,
            secondsAgo: dup.secondsAgo,
            canConfirmDuplicate: true,
          },
        }
      );
    }
  }

  // 6. Atomically consume preview token (`BEGIN IMMEDIATE`)
  const consumed = adminCenterRepo.consumeEmailPreviewToken(
    tokenSha256,
    payload.previewDigest,
    nowIso
  );
  if (!consumed.ok) {
    throw new AdminEmailServiceError(consumed.error, {
      code: consumed.code,
      statusCode: 409,
    });
  }

  const targetKey = `manager:${payload.mode}:${payload.recipientSha256List
    .map((h) => h.slice(0, 12))
    .join(",")}`;

  // 7. Execute unified audited dispatch pipeline with exact UTF-8 BOM CSV Buffer attachment
  const outcome = await dispatchSingleAuditedEmail({
    kind: "MANAGER_REPORT",
    mode: payload.mode,
    centerCode,
    snapshotId: payload.snapshotId,
    targetKey,
    previewTokenSha256: tokenSha256,
    previewDigest: payload.previewDigest,
    contentSha256: payload.contentSha256,
    csvSha256: checkedBuilt.csvSha256,
    issueCount: checkedBuilt.totalOpenIssues,
    recipients: liveRecipients,
    recipientSha256: payload.combinedRecipientsSha256,
    recipientMasked: payload.recipientsMasked.join(", "),
    subject: checkedBuilt.subject,
    text: checkedBuilt.textBody,
    html: checkedBuilt.htmlBody,
    attachments: [
      {
        filename: checkedBuilt.csvFilename,
        content: checkedBuilt.csvBytes,
        contentType: "text/csv; charset=utf-8",
      },
    ],
    duplicateMatchKinds: ["MANAGER_REPORT"],
    confirmDuplicate: params.confirmDuplicate === true,
    smtpConfig: smtpCfg,
    nowIso,
    transportOverride: params.transportOverride,
    preSendFreshnessCheck: runPreSendFreshnessCheck,
  });

  return {
    success: outcome.success,
    mode: payload.mode,
    kind: "MANAGER_REPORT",
    centerCode,
    snapshotId: payload.snapshotId,
    auditUuid: outcome.auditUuid,
    deliveryStatus: outcome.deliveryStatus,
    deliveryStatusLabel: outcome.deliveryStatusLabel,
    acceptedCount: outcome.acceptedCount,
    rejectedCount: outcome.rejectedCount,
    sentCount: outcome.deliveryStatus === "SENT_SMTP" ? 1 : 0,
    failedCount:
      outcome.deliveryStatus === "REJECTED" ||
      outcome.deliveryStatus === "FAILED_BEFORE_SEND" ||
      outcome.deliveryStatus === "PARTIAL"
        ? 1
        : 0,
    skippedCount: 0,
    unknownCount: outcome.deliveryStatus === "UNKNOWN" ? 1 : 0,
    errorCode: outcome.errorCode,
    errorMessage: outcome.errorMessage,
    items: [
      {
        targetKey,
        recipientMasked: payload.recipientsMasked.join(", "),
        auditUuid: outcome.auditUuid,
        deliveryStatus: outcome.deliveryStatus,
        acceptedCount: outcome.acceptedCount,
        rejectedCount: outcome.rejectedCount,
        errorCode: outcome.errorCode,
        errorMessage: outcome.errorMessage,
      },
    ],
  };
}

// ============================================================================
// 4. RECONCILIATION OF UNRESOLVED `SENDING` / `UNKNOWN` AUDITS
// ============================================================================

export function reconcileAdminEmailAudit(
  params: ReconcileAdminEmailAuditParams
): AdminEmailAuditSummaryDto {
  const auditUuid = String(params.auditUuid || "").trim();
  if (!auditUuid) {
    throw new AdminEmailServiceError("Thiếu mã bản ghi cần đối chiếu (auditUuid).", {
      code: "MISSING_AUDIT_UUID",
      statusCode: 400,
    });
  }

  const rawStatus = String(params.resolvedStatus || "").trim().toUpperCase();
  let normalizedStatus: "RECONCILED_CONFIRMED_SENT" | "RECONCILED_CONFIRMED_NOT_SENT";
  if (rawStatus === "RECONCILED_CONFIRMED_SENT") {
    normalizedStatus = "RECONCILED_CONFIRMED_SENT";
  } else if (
    rawStatus === "RECONCILED_CONFIRMED_NOT_SENT" ||
    rawStatus === "RECONCILED_NOT_SENT"
  ) {
    normalizedStatus = "RECONCILED_CONFIRMED_NOT_SENT";
  } else {
    throw new AdminEmailServiceError(
      "Trạng thái đối chiếu không hợp lệ (chỉ chấp nhận RECONCILED_CONFIRMED_SENT hoặc RECONCILED_CONFIRMED_NOT_SENT / RECONCILED_NOT_SENT).",
      {
        code: "INVALID_RECONCILE_STATUS",
        statusCode: 400,
      }
    );
  }

  const cleanNote = String(params.reconcileNote || "").trim();
  if (!cleanNote) {
    throw new AdminEmailServiceError(
      "Vui lòng nhập ghi chú đối chiếu bắt buộc (reconcileNote).",
      {
        code: "MISSING_RECONCILE_NOTE",
        statusCode: 400,
      }
    );
  }

  const reconciledBy =
    String(params.reconciledBy || "local-admin").trim().slice(0, 120) || "local-admin";

  const existing = adminCenterRepo.getEmailAuditLogByUuid(auditUuid);
  if (!existing) {
    throw new AdminEmailServiceError(
      `Không tìm thấy bản ghi email auditUuid='${auditUuid}'.`,
      {
        code: "EMAIL_AUDIT_NOT_FOUND",
        statusCode: 404,
      }
    );
  }
  if (existing.reconciledAt !== null) {
    throw new AdminEmailServiceError(
      `Bản ghi email auditUuid='${auditUuid}' đã được đối chiếu trước đó.`,
      {
        code: "EMAIL_AUDIT_ALREADY_RECONCILED",
        statusCode: 409,
      }
    );
  }
  if (existing.deliveryStatus !== "SENDING" && existing.deliveryStatus !== "UNKNOWN") {
    throw new AdminEmailServiceError(
      `Chỉ hỗ trợ đối chiếu bản ghi đang ở trạng thái SENDING hoặc UNKNOWN (hiện tại: ${existing.deliveryStatus}).`,
      {
        code: "EMAIL_AUDIT_NOT_UNRESOLVED",
        statusCode: 409,
      }
    );
  }
  if (
    existing.deliveryStatus === "SENDING" &&
    isEmailAuditActivelySendingInProcess(auditUuid)
  ) {
    throw new AdminEmailServiceError(
      "Email này đang được gửi trực tiếp tới máy chủ SMTP trong tiến trình hiện tại — vui lòng chờ hoàn tất trước khi đối chiếu.",
      {
        code: "EMAIL_AUDIT_STILL_SENDING",
        statusCode: 409,
        extra: { auditUuid, activelySending: true },
      }
    );
  }

  const acceptedCount =
    params.acceptedCount !== undefined
      ? Math.max(0, Math.floor(Number(params.acceptedCount) || 0))
      : normalizedStatus === "RECONCILED_CONFIRMED_SENT"
      ? Math.max(1, Number(existing.acceptedCount || 0))
      : 0;
  const rejectedCount =
    params.rejectedCount !== undefined
      ? Math.max(0, Math.floor(Number(params.rejectedCount) || 0))
      : Number(existing.rejectedCount || 0);

  const updated = adminCenterRepo.reconcileEmailAudit({
    auditUuid,
    resolvedStatus: normalizedStatus,
    reconciledBy,
    reconcileNote: cleanNote,
    acceptedCount,
    rejectedCount,
    nowIso: params.nowIso,
  });

  return toAdminEmailAuditSummaryDto(updated);
}

/**
 * Validates an optional `centerCode` request value (returns configured default if omitted).
 */
export function resolveAdminEmailCenterCode(rawCenterCode: unknown): string {
  if (
    rawCenterCode !== undefined &&
    rawCenterCode !== null &&
    typeof rawCenterCode !== "string"
  ) {
    throw new AdminEmailServiceError("centerCode phải là chuỗi hợp lệ.", {
      code: "INVALID_CENTER_CODE",
      statusCode: 400,
    });
  }
  return resolveCenterCodeOrThrow(
    typeof rawCenterCode === "string" ? rawCenterCode : undefined
  );
}

/**
 * Maps any thrown error from email operations into a strictly redacted JSON payload + HTTP status
 * (guarantees 0 raw SMTP passwords and 0 raw email addresses in API error responses).
 */
export function toAdminEmailErrorResponsePayload(err: unknown): {
  status: number;
  body: Record<string, unknown>;
} {
  const smtpCfg = getDynamicSmtpAndEmailConfig();
  const extraSecrets = [
    smtpCfg.rawPassword,
    smtpCfg.password,
    smtpCfg.username,
    smtpCfg.fromAddress,
    smtpCfg.trialRecipient,
    ...smtpCfg.managerAllowlist,
  ].filter(Boolean);

  if (err instanceof AdminEmailServiceError) {
    const safeError = sanitizeEmailErrorMessage(err.message, extraSecrets);
    const safeExtra: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(err.extra || {})) {
      if (typeof v === "string") {
        safeExtra[k] = sanitizeEmailErrorMessage(v, extraSecrets);
      } else {
        safeExtra[k] = v;
      }
    }
    return {
      status: err.statusCode,
      body: {
        success: false,
        code: err.code,
        errorCode: err.code,
        error: safeError,
        ...safeExtra,
      },
    };
  }

  return {
    status: 500,
    body: {
      success: false,
      code: "INTERNAL_EMAIL_ERROR",
      errorCode: "INTERNAL_EMAIL_ERROR",
      error: sanitizeEmailErrorMessage(err, extraSecrets),
    },
  };
}

